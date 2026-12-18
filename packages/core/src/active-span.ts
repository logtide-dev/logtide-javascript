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

type Suppressor = <T>(fn: () => T) => T;

/**
 * The registrations live on `globalThis`, not in module scope: bundlers and
 * dual ESM/CJS packages (Next.js bundles route handlers apart from
 * instrumentation.ts) load several copies of this module in one process, and
 * the preset registers from one copy while logs are captured in another.
 */
interface SharedState {
  provider: ActiveSpanProvider | null;
  suppressor: Suppressor | null;
}

const STATE_KEY = Symbol.for('@logtide/core.active-span');
const state: SharedState = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  provider: null,
  suppressor: null,
}) as SharedState;

/**
 * Register the lookup for the active external span. `@logtide/opentelemetry`
 * registers one that reads the active OpenTelemetry span. Pass `null` to remove it.
 */
export function registerActiveSpanProvider(next: ActiveSpanProvider | null): void {
  state.provider = next;
}

function validId(id: unknown, length: number): id is string {
  return typeof id === 'string' && id.length === length && /^[0-9a-f]+$/.test(id) && !/^0+$/.test(id);
}

/** The active external span, or undefined when there is none or it is invalid. */
export function getActiveSpanContext(): ActiveSpanContext | undefined {
  if (!state.provider) return undefined;
  try {
    const ctx = state.provider();
    if (ctx && validId(ctx.traceId, 32) && validId(ctx.spanId, 16)) return ctx;
  } catch {
    // a broken provider must never break the host
  }
  return undefined;
}

/**
 * Register a wrapper that runs a function with automatic tracing switched off
 * for everything it starts. The transports run their `fetch` calls through it,
 * so an HTTP instrumentation (Next.js patches `fetch`, OpenTelemetry patches
 * `http`) does not trace the SDK's own exports and so feed them back into the
 * next export. `@logtide/opentelemetry` registers one.
 */
export function registerTracingSuppressor(next: Suppressor | null): void {
  state.suppressor = next;
}

/** Run `fn` with automatic tracing suppressed when a suppressor is registered. */
export function withoutTracing<T>(fn: () => T): T {
  const suppressor = state.suppressor;
  if (!suppressor) return fn();
  let started = false;
  try {
    return suppressor(() => {
      started = true;
      return fn();
    });
  } catch (error) {
    // an error from fn is the caller's; a suppressor that broke before running it is not
    if (started) throw error;
    return fn();
  }
}
