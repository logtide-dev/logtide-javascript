import type { SpanAttributes } from '@logtide/types';

/** Message of anything that was thrown. */
export function exceptionMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  // Error-like objects that do not extend Error (Angular's HttpErrorResponse, DOMException in old runtimes)
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === 'string' && message !== '') return message;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/** OpenTelemetry `exception` event attributes for a thrown value. */
export function exceptionAttributes(error: unknown): SpanAttributes {
  const attrs: SpanAttributes = {};
  if (error instanceof Error) {
    attrs['exception.type'] = error.name || error.constructor?.name || 'Error';
    attrs['exception.message'] = error.message;
    if (error.stack) attrs['exception.stacktrace'] = error.stack;
    return attrs;
  }
  const name = (error as { name?: unknown } | null)?.name;
  attrs['exception.type'] = typeof name === 'string' && name !== '' ? name : error === null ? 'null' : typeof error === 'object' ? (error as object).constructor?.name ?? 'object' : typeof error;
  attrs['exception.message'] = exceptionMessage(error);
  return attrs;
}
