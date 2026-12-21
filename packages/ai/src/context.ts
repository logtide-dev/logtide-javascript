import { AsyncLocalStorage } from 'node:async_hooks';

/** Where a span goes: under another span, or (empty) in a new trace. */
export interface Parent {
  traceId?: string;
  parentSpanId?: string;
  sampled?: boolean;
  traceState?: string;
}

export interface CallContext {
  conversationId?: string;
  /** Set when a client helper was called: the requests it sends later belong there. */
  parent?: Parent;
}

// Kept on `globalThis`: the ESM and CJS builds of this package (or a bundled
// second copy) must see the same context.
const KEY = Symbol.for('@logtide/ai.context');
const storage: AsyncLocalStorage<CallContext> = ((globalThis as Record<symbol, unknown>)[KEY] ??=
  new AsyncLocalStorage<CallContext>()) as AsyncLocalStorage<CallContext>;

/**
 * Run `fn` so that every AI call started inside it, however deep and however
 * concurrent, carries `id` as `gen_ai.conversation.id`. Returns what `fn` returns.
 */
export function withConversation<T>(id: string, fn: () => T): T {
  return storage.run({ ...storage.getStore(), conversationId: id }, fn);
}

export function currentContext(): CallContext | undefined {
  return storage.getStore();
}

export function runInContext<T>(context: CallContext, fn: () => T): T {
  return storage.run(context, fn);
}
