import { hub, type Scope } from '@logtide/core';
import * as anthropic from './anthropic';
import { beginCall, parentOf, safe, type AiCallInfo, type Call } from './call';
import { currentContext, runInContext, type CallContext } from './context';
import { observeResult, type Endpoint } from './observe';
import * as openai from './openai';

export interface WrapOptions {
  /** Record messages, system instructions and error messages. Default false. */
  captureContent?: boolean;
  /** Conversation of every call of this client; `withConversation` wins over it. */
  conversationId?: string;
  /** `gen_ai.provider.name`, for OpenAI- or Anthropic-compatible providers. */
  provider?: string;
  /** Make the calls children of this scope's span (for example `req.logtideScope`). */
  scope?: Scope;
  /**
   * The Anthropic client records OpenTelemetry spans of its own, which the
   * wrapper turns off so that a call is not counted twice. Default false.
   */
  keepClientTelemetry?: boolean;
}

/** The methods to record, at their place in the client. */
interface Surface {
  [key: string]: Surface | Endpoint;
}

const OPENAI: Surface = {
  chat: { completions: { create: openai.chatCompletions } },
  responses: { create: openai.responses },
  embeddings: { create: openai.embeddings },
};

const ANTHROPIC: Surface = {
  messages: { create: anthropic.messages },
  beta: { messages: { create: anthropic.messages } },
};

const RAW = Symbol.for('@logtide/ai.raw');

const isEndpoint = (node: Surface | Endpoint): node is Endpoint => typeof (node as Endpoint).response === 'function';

/** What a copy of the client takes from it when made, and the application may change later. */
const COPIED = ['apiKey', 'authToken', 'baseURL', 'timeout', 'maxRetries'];

/**
 * A copy of `client` with its own tracing off, when that tracing would record
 * something: `@anthropic-ai/sdk` has it on by default, live as soon as the
 * application registers a tracer provider. The client itself is not touched.
 */
function quietCopy(client: any): () => any {
  let copy: any;
  let from: unknown[] = [];
  return () => {
    if (!hub.getClient()) return undefined;
    const settled = client.openTelemetry;
    if (!settled?.traces?.enabled || typeof client.withOptions !== 'function') return undefined;
    const registered = (globalThis as any)[Symbol.for('opentelemetry.js.api.1')];
    if (!settled.tracerProvider && !registered?.trace) return undefined;
    const now = COPIED.map((key) => client[key]);
    if (!copy || now.some((value, i) => value !== from[i])) {
      from = now;
      copy = client.withOptions({ openTelemetry: false });
    }
    return copy;
  };
}

/** `quiet`'s version of a resource method, unless the application replaced it on its own client. */
function silenced(quiet: () => any, path: string[], resource: any, create: unknown): any {
  let found: any;
  safe(() => {
    let other = quiet();
    for (const key of path) other = other?.[key];
    if (other && other.create === create) found = other;
  });
  return found ?? resource;
}

function recorded(
  resource: unknown,
  create: (...args: any[]) => any,
  quiet: () => any,
  path: string[],
  endpoint: Endpoint,
  provider: string,
  options: WrapOptions,
) {
  return (...args: any[]) => {
    let call: Call | undefined;
    let streaming = false;
    safe(() => {
      if (!hub.getClient()) return;
      const body = args[0];
      streaming = !!body?.stream;
      let content: ReturnType<Endpoint['request']> = {};
      // content is read now: the caller may change the request afterwards
      if (options.captureContent) safe(() => (content = endpoint.request(body, true)));
      const context = currentContext();
      const info: AiCallInfo = {
        operation: endpoint.operation,
        provider: options.provider ?? provider,
        model: body?.model,
        captureContent: options.captureContent,
        ...content,
        // `withConversation` is the narrower setting, so it wins over the client's option
        conversationId: context?.conversationId ?? options.conversationId ?? providerConversation(body),
      };
      call = beginCall(info, context?.parent ?? parentOf(options.scope));
    });
    if (!call) return create.apply(resource, args);

    let result: any;
    const target = options.keepClientTelemetry ? resource : silenced(quiet, path, resource, create);
    try {
      result = create.apply(target, args);
    } catch (error) {
      call.recordError(error);
      call.end();
      throw error;
    }
    let observed = result;
    safe(() => (observed = observeResult(result, call!, endpoint, streaming)));
    return observed;
  };
}

/** The conversation the provider itself keeps (OpenAI responses). */
function providerConversation(body: any): string | undefined {
  const conversation = body?.conversation;
  const id = typeof conversation === 'string' ? conversation : conversation?.id;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** The context of a helper call: always that of now, never of when its object was made. */
function capture(options: WrapOptions): CallContext {
  const current = currentContext();
  // a helper called by another helper stays where the first one was called
  if (current?.parent) return current;
  return { conversationId: current?.conversationId, parent: parentOf(options.scope) };
}

/**
 * A helper of the client (`stream`, `runTools`, `toolRunner`, `thread`, ...)
 * may send its requests later: conversation and parent are those of this call.
 */
function helper(fn: (...args: any[]) => any, options: WrapOptions) {
  return (...args: any[]) => {
    let context: CallContext | undefined;
    safe(() => {
      if (hub.getClient()) context = capture(options);
    });
    if (!context) return fn(...args);
    const result = runInContext(context, () => fn(...args));
    safe(() => keepContext(result, context!, options));
    return result;
  };
}

const THREAD_METHODS = ['send', 'parse', 'stream', 'toolRunner', 'fork'];

/** Objects that send requests when used, not when made. */
function keepContext(result: any, context: CallContext, options: WrapOptions): void {
  if (typeof result?.runUntilDone === 'function' && typeof result[Symbol.asyncIterator] === 'function') {
    // a tool runner sends from its iterator, which `await runner` goes through too
    const iterate = result[Symbol.asyncIterator];
    result[Symbol.asyncIterator] = function (this: unknown) {
      const source = iterate.call(this);
      const inContext: any = {
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      for (const method of ['next', 'return', 'throw']) {
        if (source[method]) inContext[method] = (...args: unknown[]) => runInContext(context, () => source[method](...args));
      }
      return inContext;
    };
  } else if (typeof result?.send === 'function' && typeof result.fork === 'function') {
    // a message thread
    for (const method of THREAD_METHODS) {
      if (typeof result[method] === 'function') result[method] = helper(result[method].bind(result), options);
    }
  }
}

function wrapClient<T extends object>(client: T, surface: Surface, provider: string, options: WrapOptions): T {
  const target: any = (client as any)[RAW] ?? client;
  let root: any;
  const quiet = quietCopy(target);

  const proxy = (node: any, tree: Surface, path: string[]): any => {
    const isRoot = path.length === 0;
    const cache = new Map<PropertyKey, { from: unknown; to: unknown }>();
    const cached = (key: PropertyKey, from: unknown, make: () => unknown) => {
      let entry = cache.get(key);
      if (!entry || entry.from !== from) cache.set(key, (entry = { from, to: make() }));
      return entry.to;
    };
    return new Proxy(node, {
      get(obj, key, receiver) {
        if (isRoot && key === RAW) return obj;
        // the client's own helpers call `this._client.….create`: keep them on the wrapper
        if (!isRoot && key === '_client') return root;
        // the client's helpers start spans of their own from this
        if (isRoot && key === '_tracer' && !options.keepClientTelemetry) {
          let off = false;
          safe(() => (off = !!quiet()));
          if (off) return undefined;
        }
        const value = Reflect.get(obj, key, obj);
        const sub = typeof key === 'string' && Object.prototype.hasOwnProperty.call(tree, key) ? tree[key] : undefined;
        if (sub) {
          if (isEndpoint(sub)) {
            if (typeof value !== 'function') return value;
            return cached(key, value, () => recorded(obj, value, quiet, path, sub, provider, options));
          }
          return value && typeof value === 'object'
            ? cached(key, value, () => proxy(value, sub, [...path, key as string]))
            : value;
        }
        if (typeof value !== 'function' || key === 'constructor') return value;
        if (!isRoot) return cached(key, value, () => helper(value.bind(receiver), options));
        // client methods may use private fields, so they run on the client itself
        return cached(key, value, () =>
          key === 'withOptions'
            ? (...args: unknown[]) => wrapClient(value.apply(obj, args), surface, provider, options)
            : value.bind(obj),
        );
      },
    });
  };

  root = proxy(target, surface, []);
  return root;
}

/**
 * An OpenAI client that behaves like `client` and records chat completions,
 * responses and embeddings calls as spans. `client` itself is not changed.
 */
export function wrapOpenAI<T extends object>(client: T, options: WrapOptions = {}): T {
  // copied: the caller may reuse and change the object for another client
  return wrapClient(client, OPENAI, 'openai', { ...options });
}

/** The same for an Anthropic client and its messages API. */
export function wrapAnthropic<T extends object>(client: T, options: WrapOptions = {}): T {
  return wrapClient(client, ANTHROPIC, 'anthropic', { ...options });
}
