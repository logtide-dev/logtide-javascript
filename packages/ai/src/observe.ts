/**
 * Watch what a provider client returns without consuming it, delaying it or
 * replacing it. Both official clients return an `APIPromise` that reads the body
 * only when awaited, so the hooks go on its parsing steps, never on `then`.
 */
import { nowMs } from '@logtide/core';
import { safe, type Call } from './call';
import { clampText } from './content';
import { sseReader } from './sse';

/** How to read one endpoint's results. */
export interface Endpoint {
  operation: 'chat' | 'embeddings';
  /** What to record from the request; content only when `capture`. */
  request(body: any, capture: boolean): { systemInstructions?: any[]; inputMessages?: any[] };
  response(call: Call, data: any): void;
  /** Collects stream events into the shape `response` reads. */
  stream?(capture: boolean): { add(event: any): void; result(): any };
}

interface Sink {
  chunk(value: unknown): void;
  end(): void;
  fail(error: unknown): void;
  /** An error event in the stream, seen before the client turns it into an exception. */
  reject(type: string, message: unknown): void;
}

function sinkFor(call: Call, endpoint: Endpoint): Sink {
  const collected = endpoint.stream?.(call.captureContent);
  let done = false;
  let lastByte = nowMs();
  const finish = (failure?: () => void) => {
    if (done) return;
    done = true;
    // a stream that did not fail ended with its last byte, however late that is noticed
    if (!failure) call.endTime = lastByte;
    if (collected) safe(() => endpoint.response(call, collected.result()));
    if (failure) safe(failure);
    call.end();
  };
  call.abandon = () => finish();
  return {
    chunk: (value) => {
      lastByte = nowMs();
      if (!done) safe(() => collected?.add(value));
    },
    end: () => finish(),
    fail: (error) => finish(() => call.recordError(error)),
    reject: (type, message) =>
      finish(() =>
        call.fail(
          type,
          call.captureContent && typeof message === 'string' ? { 'exception.message': clampText(message) } : {},
        ),
      ),
  };
}

/** Follow the first iteration of a client `Stream`; each event is handed on as it arrives. */
function observeStream(stream: any, sink: Sink): void {
  // OpenAI chat streams carry their own iterator; its Responses helper relies on
  // the others not having one, so those are followed through `iterator`
  const key: any =
    Object.prototype.hasOwnProperty.call(stream, Symbol.asyncIterator) || typeof stream.iterator !== 'function'
      ? Symbol.asyncIterator
      : 'iterator';
  const original = stream[key];
  let claimed = false;
  let reading = 0;

  stream[key] = function (this: unknown, ...args: unknown[]) {
    const source = original.apply(this ?? stream, args);
    // a second iteration only gets the client's "already consumed" error
    if (claimed) return source;
    claimed = true;
    const observed: any = {
      next(...a: unknown[]) {
        reading++;
        return source.next(...a).then(
          (result: IteratorResult<unknown>) => {
            reading--;
            if (result.done) sink.end();
            else sink.chunk(result.value);
            return result;
          },
          (error: unknown) => {
            reading--;
            sink.fail(error);
            throw error;
          },
        );
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    if (source.return) {
      observed.return = (...a: unknown[]) => {
        sink.end();
        return source.return(...a);
      };
    }
    if (source.throw) {
      observed.throw = (...a: unknown[]) => {
        sink.end();
        return source.throw(...a);
      };
    }
    return observed;
  };

  watchAbort(stream.controller?.signal, () => reading > 0, sink);
}

/**
 * Abandoned with `controller.abort()` while nobody is reading; a pending read
 * settles the call itself, and may still turn out to be a failure.
 */
function watchAbort(signal: AbortSignal | undefined, reading: () => boolean, sink: Sink): void {
  signal?.addEventListener(
    'abort',
    () => {
      setTimeout(() => {
        if (!reading()) sink.end();
      }, 0);
    },
    { once: true },
  );
}

/**
 * For the helpers that take the raw response and parse it on their own (message
 * threads, streaming tool runners): follow the bytes as they are read. The body
 * is only touched when they are, and a response of an unknown shape ends the call.
 */
function observeBody(call: Call, endpoint: Endpoint, props: any): void {
  const response = props?.response;
  const body = response?.body;
  if (typeof body?.getReader !== 'function') {
    call.end();
    return;
  }
  const sink = sinkFor(call, endpoint);
  const signal: AbortSignal | undefined = props.controller?.signal;
  const feed = sseReader((event, data: any) => {
    if (event === 'error') sink.reject('APIError', data?.error?.message);
    else sink.chunk(data);
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let reading = false;
  const observed = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
        reading = true;
        try {
          const { done, value } = await reader.read();
          if (done) {
            sink.end();
            controller.close();
          } else {
            safe(() => feed(value));
            controller.enqueue(value);
          }
        } catch (error) {
          if (signal?.aborted) sink.end();
          else sink.fail(error);
          throw error;
        } finally {
          reading = false;
        }
      },
      cancel(reason) {
        sink.end();
        return reader ? reader.cancel(reason) : body.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  // the same response object, so the caller's is untouched
  Object.defineProperty(response, 'body', { configurable: true, get: () => observed });
  watchAbort(signal, () => reading, sink);
}

function isStream(data: any): boolean {
  return typeof data?.[Symbol.asyncIterator] === 'function';
}

/** Records what a call rejected with, and ends it. */
function failed(call: Call, error: unknown, streaming: boolean): void {
  safe(() => {
    // a stream the caller gave up on before the answer started is abandoned, not failed
    const aborted = (error as { constructor?: { name?: string } } | null)?.constructor?.name === 'APIUserAbortError';
    if (!(streaming && aborted)) call.recordError(error);
  });
  call.end();
}

/** Where the body of one call ends up; only the first taker counts. */
function receiver(call: Call, endpoint: Endpoint, streaming: boolean) {
  let seen = false;
  const claim = () => !seen && (seen = true);
  const parsed = (data: unknown, stream = streaming) => {
    if (!claim()) return;
    if (stream && isStream(data)) {
      safe(() => observeStream(data, sinkFor(call, endpoint)));
      return;
    }
    safe(() => endpoint.response(call, data));
    call.end();
  };
  /** The raw response was taken to be parsed elsewhere. */
  const raw = (props: any) => {
    if (!props?.options?.stream || !claim()) return;
    try {
      observeBody(call, endpoint, props);
    } catch {
      call.end();
    }
  };
  return { parsed, raw };
}

const isApiPromise = (p: any): boolean =>
  typeof p?.parse === 'function' &&
  typeof p.parseResponse === 'function' &&
  typeof p.responsePromise?.then === 'function';

/**
 * Hook the places where an `APIPromise` is consumed. Nothing is subscribed here:
 * a promise nobody reads keeps its behaviour, unhandled rejection included.
 */
function observeApiPromise(
  promise: any,
  received: ReturnType<typeof receiver>,
  call: Call,
  streaming: boolean,
): void {
  let parsing = false;
  const fail = (error: unknown): never => {
    failed(call, error, streaming);
    throw error;
  };

  // the body, as the client parsed it
  const parseResponse = promise.parseResponse;
  promise.parseResponse = async function (this: unknown, client: unknown, props: any) {
    const data = await parseResponse.call(this, client, props);
    safe(() => received.parsed(data, !!props?.options?.stream));
    return data;
  };

  const follow = (p: any) => {
    const { parse, asResponse, _thenUnwrap, _responseProps } = p;
    // `then`, `catch`, `finally` and `withResponse` all go through here
    p.parse = function (this: any) {
      parsing = true;
      const first = !this.parsedPromise;
      const parsed = parse.call(this);
      if (!first) return parsed;
      return (this.parsedPromise = parsed.then((data: unknown) => data, fail));
    };
    p.asResponse = function (this: unknown) {
      return asResponse.call(this).then((response: unknown) => {
        // the caller takes the raw body: nothing else will ever be known
        if (!parsing) call.end();
        return response;
      }, fail);
    };
    // Anthropic's message threads wait here, and parse the response themselves
    if (typeof _responseProps === 'function') {
      p._responseProps = function (this: unknown) {
        return _responseProps.call(this).then((props: unknown) => {
          safe(() => received.raw(props));
          return props;
        }, fail);
      };
    }
    if (typeof _thenUnwrap === 'function') {
      // the `parse()` helpers: record the body before their transform runs
      p._thenUnwrap = function (this: unknown, transform: (...args: any[]) => unknown) {
        const derived = _thenUnwrap.call(this, (data: unknown, props: any) => {
          safe(() => received.parsed(data, !!props?.options?.stream));
          return transform(data, props);
        });
        safe(() => follow(derived));
        return derived;
      };
    }
  };
  follow(promise);
}

/** Watch the value a `create` call returned, and give back what the caller gets. */
export function observeResult(result: any, call: Call, endpoint: Endpoint, streaming: boolean): any {
  const received = receiver(call, endpoint, streaming);
  if (isApiPromise(result)) {
    observeApiPromise(result, received, call, streaming);
    return result;
  }
  if (result instanceof Promise && result.constructor === Promise) {
    return result.then(
      (data) => {
        safe(() => received.parsed(data));
        return data;
      },
      (error) => {
        failed(call, error, streaming);
        throw error;
      },
    );
  }
  // an unknown thenable: touching it could consume it
  call.end();
  return result;
}
