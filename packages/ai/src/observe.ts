/**
 * Watch what a provider client returns without consuming it, delaying it or
 * replacing it. Both official clients return an `APIPromise` that reads the body
 * only when awaited, so the hooks go on its parsing steps, never on `then`.
 */
import { safe, type Call } from './call';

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
}

function sinkFor(call: Call, endpoint: Endpoint): Sink {
  const collected = endpoint.stream?.(call.captureContent);
  let done = false;
  const finish = (failure?: { error: unknown }) => {
    if (done) return;
    done = true;
    if (collected) safe(() => endpoint.response(call, collected.result()));
    if (failure) call.recordError(failure.error);
    call.end();
  };
  return {
    chunk: (value) => {
      if (!done) safe(() => collected?.add(value));
    },
    end: () => finish(),
    fail: (error) => finish({ error }),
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

  // abandoned with `stream.controller.abort()` while nobody is reading; a pending
  // read settles the call itself, and may still turn out to be a failure
  stream.controller?.signal?.addEventListener(
    'abort',
    () => {
      setTimeout(() => {
        if (reading === 0) sink.end();
      }, 0);
    },
    { once: true },
  );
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

/** Where the parsed body of one call ends up; only the first time counts. */
function receiver(call: Call, endpoint: Endpoint, streaming: boolean) {
  let seen = false;
  return (data: unknown, stream = streaming) => {
    if (seen) return;
    seen = true;
    if (stream && isStream(data)) {
      safe(() => observeStream(data, sinkFor(call, endpoint)));
      return;
    }
    safe(() => endpoint.response(call, data));
    call.end();
  };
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
  received: (data: unknown, stream?: boolean) => void,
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
    safe(() => received(data, !!props?.options?.stream));
    return data;
  };

  const follow = (p: any) => {
    const { parse, asResponse, _thenUnwrap } = p;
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
    if (typeof _thenUnwrap === 'function') {
      // the `parse()` helpers: record the body before their transform runs
      p._thenUnwrap = function (this: unknown, transform: (...args: any[]) => unknown) {
        const derived = _thenUnwrap.call(this, (data: unknown, props: any) => {
          safe(() => received(data, !!props?.options?.stream));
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
        safe(() => received(data));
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
