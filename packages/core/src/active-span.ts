/**
 * A span that lives outside this SDK (for example an OpenTelemetry span) and is
 * currently active. The SDK reads it to correlate logs and to avoid starting a
 * second server span for a request that is already traced.
 */
export interface ActiveSpanContext {
  traceId: string;
  spanId: string;
  /** Defaults to true. */
  sampled?: boolean;
  traceState?: string;
  /** Optional hooks used when a framework integration annotates the external span. */
  setAttributes?(attributes: Record<string, string | number | boolean>): void;
  updateName?(name: string): void;
  recordException?(error: unknown): void;
  setStatus?(status: 'ok' | 'error', message?: string): void;
}

export type ActiveSpanProvider = () => ActiveSpanContext | undefined | null;

let provider: ActiveSpanProvider | null = null;

/**
 * Register the lookup for the active external span. `@logtide/opentelemetry`
 * registers one that reads the active OpenTelemetry span. Pass `null` to remove it.
 */
export function registerActiveSpanProvider(next: ActiveSpanProvider | null): void {
  provider = next;
}

function validId(id: unknown, length: number): id is string {
  return typeof id === 'string' && id.length === length && /^[0-9a-f]+$/.test(id) && !/^0+$/.test(id);
}

/** The active external span, or undefined when there is none or it is invalid. */
export function getActiveSpanContext(): ActiveSpanContext | undefined {
  if (!provider) return undefined;
  try {
    const ctx = provider();
    if (ctx && validId(ctx.traceId, 32) && validId(ctx.spanId, 16)) return ctx;
  } catch {
    // a broken provider must never break the host
  }
  return undefined;
}
