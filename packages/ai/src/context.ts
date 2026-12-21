import { AsyncLocalStorage } from 'node:async_hooks';

// Kept on `globalThis`: the ESM and CJS builds of this package (or a bundled
// second copy) must see the same conversation.
const KEY = Symbol.for('@logtide/ai.conversation');
const storage: AsyncLocalStorage<string> = ((globalThis as Record<symbol, unknown>)[KEY] ??=
  new AsyncLocalStorage<string>()) as AsyncLocalStorage<string>;

/**
 * Run `fn` so that every AI call started inside it, however deep and however
 * concurrent, carries `id` as `gen_ai.conversation.id`. Returns what `fn` returns.
 */
export function withConversation<T>(id: string, fn: () => T): T {
  return storage.run(id, fn);
}

export function currentConversation(): string | undefined {
  return storage.getStore();
}
