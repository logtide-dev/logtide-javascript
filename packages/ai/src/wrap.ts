import { hub, type Scope } from '@logtide/core';
import * as anthropic from './anthropic';
import { beginCall, safe, type Call } from './call';
import { currentConversation } from './context';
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

function recorded(
  resource: unknown,
  create: (...args: any[]) => any,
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
      call = beginCall({
        operation: endpoint.operation,
        provider: options.provider ?? provider,
        model: body?.model,
        captureContent: options.captureContent,
        scope: options.scope,
        ...content,
        // `withConversation` is the narrower setting, so it wins over the client's option
        conversationId: currentConversation() ?? options.conversationId,
      });
    });
    if (!call) return create.apply(resource, args);

    let result: any;
    try {
      result = create.apply(resource, args);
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

function wrapClient<T extends object>(client: T, surface: Surface, provider: string, options: WrapOptions): T {
  const target: any = (client as any)[RAW] ?? client;
  let root: any;

  const proxy = (node: any, tree: Surface, isRoot: boolean): any => {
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
        const value = Reflect.get(obj, key, obj);
        const sub = typeof key === 'string' && Object.prototype.hasOwnProperty.call(tree, key) ? tree[key] : undefined;
        if (sub) {
          if (isEndpoint(sub)) {
            if (typeof value !== 'function') return value;
            return cached(key, value, () => recorded(obj, value, sub, provider, options));
          }
          return value && typeof value === 'object' ? cached(key, value, () => proxy(value, sub, false)) : value;
        }
        if (typeof value !== 'function' || key === 'constructor') return value;
        if (!isRoot) return cached(key, value, () => value.bind(receiver));
        // client methods may use private fields, so they run on the client itself
        return cached(key, value, () =>
          key === 'withOptions'
            ? (...args: unknown[]) => wrapClient(value.apply(obj, args), surface, provider, options)
            : value.bind(obj),
        );
      },
    });
  };

  root = proxy(target, surface, true);
  return root;
}

/**
 * An OpenAI client that behaves like `client` and records chat completions,
 * responses and embeddings calls as spans. `client` itself is not changed.
 */
export function wrapOpenAI<T extends object>(client: T, options: WrapOptions = {}): T {
  return wrapClient(client, OPENAI, 'openai', options);
}

/** The same for an Anthropic client and its messages API. */
export function wrapAnthropic<T extends object>(client: T, options: WrapOptions = {}): T {
  return wrapClient(client, ANTHROPIC, 'anthropic', options);
}
