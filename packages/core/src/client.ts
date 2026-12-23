import { SDK_NAME, SDK_VERSION } from './version';
import type {
  Breadcrumb,
  Client as IClient,
  ClientOptions,
  InternalLogEntry,
  Integration,
  LogLevel,
  Span,
  SpanAttributes,
  SpanEvent,
  SpanKind,
  SpanLink,
  SpanStatus,
  Transport,
} from '@logtide/types';
import { resolveDSN } from './dsn';
import { Scope } from './scope';
import { SpanManager, type FinishSpanOptions, type StartSpanOptions } from './span-manager';
import { getActiveSpanContext } from './active-span';
import { rateTraceState, shouldSampleTrace } from './utils/sampling';
import { BreadcrumbBuffer } from './breadcrumb-buffer';
import { serializeError } from './utils/error-serializer';
import { fitMetadata, snapshot } from './utils/snapshot';
import { generateTraceId } from './utils/trace-id';
import { detectHostname } from './utils/hostname';
import { LogtideHttpTransport } from './transport/logtide-http';
import { OtlpHttpTransport } from './transport/otlp-http';
import { BatchTransport } from './transport/batch';
import type { LogtideMetrics } from './metrics';

/** Share of the browser's 64 KiB keepalive allowance given to spans on unload; logs get the rest. */
const UNLOAD_SPAN_BYTES = 30_000;

/**
 * Composite transport that sends logs via LogTide HTTP and spans via OTLP.
 */
class DefaultTransport implements Transport {
  private logTransport: BatchTransport;
  private spanTransport: BatchTransport;
  private spanExporter: OtlpHttpTransport;
  private beaconed = 0;

  constructor(options: ClientOptions) {
    const dsn = resolveDSN(options);
    const notices = { auth: false };

    this.logTransport = new BatchTransport({
      inner: new LogtideHttpTransport(dsn, { timeoutMs: options.requestTimeoutMs }),
      batchSize: options.batchSize,
      flushInterval: options.flushInterval,
      maxBufferSize: options.maxBufferSize,
      maxBufferBytes: options.maxBufferBytes,
      maxBatchBytes: options.maxBatchBytes,
      flushTimeoutMs: options.flushTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs,
      notices,
      maxRetries: options.maxRetries,
      retryDelayMs: options.retryDelayMs,
      circuitBreakerThreshold: options.circuitBreakerThreshold,
      circuitBreakerResetMs: options.circuitBreakerResetMs,
      debug: options.debug,
    });

    this.spanExporter = new OtlpHttpTransport(dsn, options.service || 'unknown', {
      environment: options.environment,
      release: options.release,
      hostname: options.hostname ?? detectHostname(),
      timeoutMs: options.requestTimeoutMs,
    });
    this.spanTransport = new BatchTransport({
      inner: this.spanExporter,
      batchSize: options.batchSize,
      flushInterval: options.flushInterval,
      maxBufferSize: options.maxBufferSize,
      maxBufferBytes: options.maxBufferBytes,
      maxBatchBytes: options.maxBatchBytes,
      flushTimeoutMs: options.flushTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs,
      notices,
      maxRetries: options.maxRetries,
      retryDelayMs: options.retryDelayMs,
      circuitBreakerThreshold: options.circuitBreakerThreshold,
      circuitBreakerResetMs: options.circuitBreakerResetMs,
      debug: options.debug,
    });
  }

  async sendLogs(logs: InternalLogEntry[]): Promise<void> {
    await this.logTransport.sendLogs(logs);
  }

  async sendSpans(spans: Span[]): Promise<void> {
    await this.spanTransport.sendSpans(spans);
  }

  async flush(): Promise<void> {
    await Promise.all([this.logTransport.flush(), this.spanTransport.flush()]);
  }

  getMetrics(): LogtideMetrics {
    const { logs } = this.logTransport.getStats();
    const { spans } = this.spanTransport.getStats();
    return {
      logsSent: logs.sent,
      logsDropped: logs.dropped,
      logsBeaconed: this.beaconed,
      spansSent: spans.sent,
      spansDropped: spans.dropped,
      errors: logs.errors + spans.errors,
      retries: logs.retries + spans.retries,
      circuitBreakerTrips: logs.circuitBreakerTrips + spans.circuitBreakerTrips,
    };
  }

  drainPendingLogs(): InternalLogEntry[] {
    return this.logTransport.drainPendingLogs();
  }

  keepUnsentLogs(logs: InternalLogEntry[]): void {
    this.logTransport.keepUnsentLogs(logs);
  }

  serverUnreachable(): boolean {
    return this.logTransport.isFailing() || this.spanTransport.isFailing();
  }

  countUnload(beaconed: number, dropped: number): void {
    this.beaconed += beaconed;
    this.logTransport.countDroppedLogs(dropped);
  }

  /**
   * Export the newest buffered spans now with `keepalive`, for a page that may
   * be going away. What does not fit, or cannot be sent, stays buffered.
   * Returns about how many bytes of the browser's keepalive allowance it used.
   */
  flushSpansOnUnload(): number {
    const spans = this.spanTransport.drainPendingSpans();
    let first = spans.length;
    let bytes = 0;
    while (first > 0 && spans.length - first < 1000) {
      // an OTLP span is about this much longer than the span object
      const size = JSON.stringify(spans[first - 1]).length * 2.5;
      if (bytes + size > UNLOAD_SPAN_BYTES) break;
      bytes += size;
      first--;
    }
    const now = spans.slice(first);
    if (first > 0) this.spanTransport.keepUnsentSpans(spans.slice(0, first));
    if (now.length > 0) {
      this.spanExporter.sendSpans(now, { keepalive: true }).catch(() => {
        // if the page lives on, they go again the normal way
        this.spanTransport.keepUnsentSpans(now);
      });
    }
    return Math.round(bytes);
  }

  destroy(): void {
    this.logTransport.destroy();
    this.spanTransport.destroy();
  }
}

export class LogtideClient implements IClient {
  private options: ClientOptions;
  private transport: Transport & { destroy?: () => void };
  /** The built-in transport, under any wrapper; absent with a custom one. */
  private builtIn?: DefaultTransport;
  private spanManager = new SpanManager();
  private globalBreadcrumbs: BreadcrumbBuffer;
  private integrations: Integration[] = [];
  /** Spans run by `withSpan` that are still open, per scope, and what the scope had before. */
  private running = new WeakMap<Scope, { traceId: string; spanId?: string; open: Span[] }>();
  private _isInitialized = false;
  private readonly _hostname: string | undefined;

  constructor(options: ClientOptions) {
    this.options = options;
    this._hostname = options.hostname ?? detectHostname();
    this.globalBreadcrumbs = new BreadcrumbBuffer(options.maxBreadcrumbs ?? 100);

    let transport: Transport & { destroy?: () => void };
    if (options.transport) {
      transport = options.transport;
    } else {
      transport = this.builtIn = new DefaultTransport(options);
    }
    if (options.transportWrapper) {
      transport = options.transportWrapper(transport) as Transport & { destroy?: () => void };
    }
    this.transport = transport;

    // Install integrations
    if (options.integrations) {
      for (const integration of options.integrations) {
        this.addIntegration(integration);
      }
    }

    this._isInitialized = true;
  }

  get isInitialized(): boolean {
    return this._isInitialized;
  }

  get service(): string | undefined {
    return this.options.service;
  }

  get environment(): string | undefined {
    return this.options.environment;
  }

  get release(): string | undefined {
    return this.options.release;
  }

  get hostname(): string | undefined {
    return this._hostname || undefined;
  }

  private resolveService(scope?: Scope): string {
    return scope?.service || this.options.service || 'unknown';
  }

  // ─── Logging ───────────────────────────────────────────

  captureLog(
    level: LogLevel | string,
    message: string,
    metadata?: Record<string, unknown>,
    scope?: Scope,
  ): void {
    // When a scope is provided, its breadcrumbs are request/run-local and are
    // the meaningful set for that log — using them avoids leaking the global
    // (app-wide, accumulated) breadcrumb buffer into per-request logs. Without
    // a scope (e.g. fire-and-forget logs), or a scope that can't supply
    // breadcrumbs (it crosses framework boundaries via casts, e.g. SvelteKit's
    // `event.locals`), fall back to the global buffer that integrations write
    // to via client.addBreadcrumb().
    const breadcrumbs = this.breadcrumbsFor(scope);

    // A span from an external tracer (OpenTelemetry) that is active right now
    // is the most precise correlation target.
    const active = getActiveSpanContext();

    // copied now: what the application changes later does not belong to this log
    const copy = (value: unknown): Record<string, unknown> => {
      const taken = snapshot(value);
      return taken && typeof taken === 'object' ? (taken as Record<string, unknown>) : {};
    };
    const entry: InternalLogEntry = {
      service: this.resolveService(scope),
      level: level as LogLevel,
      message,
      time: new Date().toISOString(),
      ...(this._hostname ? { hostname: this._hostname } : {}),
      metadata: fitMetadata({
        // SDK identity stamp (spec 003 §3); caller-provided `sdk` wins
        sdk: { name: SDK_NAME, version: SDK_VERSION },
        // End user of the scope (spec 003 §6); a `user` the caller passes wins
        ...(scope?.user ? { user: copy(scope.user) } : {}),
        // Servers up to 1.9.1 strip the top-level `hostname` from the ingest body and
        // only keep `metadata.hostname`; a `hostname` the caller passes wins
        ...(this._hostname ? { hostname: this._hostname } : {}),
        ...copy(metadata),
        ...(this.options.environment ? { environment: this.options.environment } : {}),
        ...(this.options.release ? { release: this.options.release } : {}),
        ...(scope ? { tags: copy(scope.tags), ...copy(scope.extras) } : {}),
        ...(breadcrumbs.length > 0 ? { breadcrumbs: snapshot(breadcrumbs) } : {}),
      }),
      // outside any span there is no trace: none is made up
      trace_id: active?.traceId ?? (scope?.traceId || undefined),
      span_id: active?.spanId ?? scope?.spanId,
      session_id: scope?.sessionId,
    };

    this.transport.sendLogs([entry]);
  }

  private breadcrumbsFor(scope?: Scope): Breadcrumb[] {
    const own = typeof scope?.getBreadcrumbs === 'function' ? scope.getBreadcrumbs() : undefined;
    if (!own) return this.globalBreadcrumbs.getAll();
    if (!scope!.ambient) return own;
    // integrations (console) write to the client; `hub.addBreadcrumb` writes to both
    const all = new Set([...this.globalBreadcrumbs.getAll(), ...own]);
    return [...all].sort((a, b) => a.timestamp - b.timestamp).slice(-(this.options.maxBreadcrumbs ?? 100));
  }

  captureError(
    error: unknown,
    metadata?: Record<string, unknown>,
    scope?: Scope,
  ): void {
    const serialized = serializeError(error);

    this.captureLog(
      'error',
      serialized.message,
      { exception: serialized, ...metadata },
      scope,
    );
  }

  // ─── Breadcrumbs ───────────────────────────────────────

  addBreadcrumb(breadcrumb: Breadcrumb): void {
    this.globalBreadcrumbs.add(breadcrumb);
  }

  getBreadcrumbs(): Breadcrumb[] {
    return this.globalBreadcrumbs.getAll();
  }

  // ─── Spans ─────────────────────────────────────────────

  /**
   * Start a span. The sampling verdict is made once per trace: a root span is
   * kept or dropped by `tracesSampleRate` applied to its trace id, and every
   * other span follows its parent (or the explicit `sampled` option, which is
   * how an inbound `traceparent` flag is honoured). A span of an unsampled
   * trace still gets a real id, so ids propagate and logs correlate, but it is
   * never exported.
   */
  startSpan(options: StartSpanOptions): Span {
    const parent = options.parentSpanId ? this.spanManager.getSpan(options.parentSpanId) : undefined;
    const traceId = options.traceId ?? parent?.traceId ?? generateTraceId();
    const rate = this.options.tracesSampleRate ?? 1.0;

    let sampled: boolean;
    let traceState = options.traceState ?? parent?.traceState;
    if (options.sampled !== undefined) {
      sampled = options.sampled;
    } else if (parent) {
      sampled = parent.sampled !== false;
    } else if (options.parentSpanId) {
      // Parent started elsewhere (or already finished): follow it.
      sampled = true;
    } else {
      sampled = shouldSampleTrace(traceId, rate);
      if (sampled && traceState === undefined) traceState = rateTraceState(rate);
    }

    return this.spanManager.startSpan({
      ...options,
      traceId,
      traceState,
      sampled,
    });
  }

  finishSpan(spanId: string, status: SpanStatus = 'ok', options?: FinishSpanOptions): void {
    try {
      const span = this.spanManager.finishSpan(spanId, status, options);
      if (span && span.sampled !== false && this.transport.sendSpans) {
        const result = this.transport.sendSpans([span]) as Promise<void> | undefined;
        if (result && typeof result.catch === 'function') result.catch(() => {});
      }
    } catch {
      // telemetry must never break the host application
    }
  }

  /** A span that has been started and not finished yet. */
  getSpan(spanId: string): Span | undefined {
    return this.spanManager.getSpan(spanId);
  }

  /** Set attributes on a span that has not finished yet. */
  setSpanAttributes(spanId: string, attributes: SpanAttributes): void {
    this.spanManager.setAttributes(spanId, attributes);
  }

  /** Set one attribute on a span that has not finished yet. */
  setSpanAttribute(spanId: string, key: string, value: string | number | boolean): void {
    this.spanManager.setAttributes(spanId, { [key]: value });
  }

  /** Add a named event, with optional attributes, to a span that has not finished yet. */
  addSpanEvent(spanId: string, name: string, attributes?: SpanAttributes): void {
    this.spanManager.addEvent(spanId, name, attributes);
  }

  /** Add an `exception` event (type, message, stacktrace) to a span that has not finished yet. */
  recordException(spanId: string, error: unknown, attributes?: SpanAttributes): void {
    this.spanManager.recordException(spanId, error, attributes);
  }

  /**
   * Start a child span under the given scope.
   */
  startChildSpan(
    name: string,
    scope: Scope,
    attributes?: SpanAttributes,
    options?: { kind?: SpanKind; links?: SpanLink[] },
  ): Span {
    return this.startSpan({
      name,
      traceId: scope.traceId || undefined,
      parentSpanId: scope.spanId,
      attributes,
      kind: options?.kind,
      links: options?.links,
      sampled: scope.sampled,
      traceState: scope.traceState,
    });
  }

  /**
   * Finish a child span by ID.
   */
  finishChildSpan(spanId: string, status: SpanStatus = 'ok', options?: FinishSpanOptions): void {
    this.finishSpan(spanId, status, options);
  }

  /**
   * Run `fn` inside a child span of `scope`. While it runs the span is the
   * scope's active span (so logs carry its id and nested spans parent under
   * it); afterwards the previous active span is restored. An error thrown by
   * `fn`, or a rejected promise, is recorded on the span and rethrown.
   */
  withSpan<T>(
    name: string,
    scope: Scope,
    fn: (span: Span) => T,
    options?: { attributes?: SpanAttributes; kind?: SpanKind; links?: SpanLink[] },
  ): T {
    let state = this.running.get(scope);
    if (!state) this.running.set(scope, (state = { traceId: scope.traceId, spanId: scope.spanId, open: [] }));
    const span = this.startChildSpan(name, scope, options?.attributes, options);
    state.open.push(span);
    scope.traceId = span.traceId;
    scope.spanId = span.spanId;

    const done = (error?: unknown, failed = false): void => {
      // spans on a shared scope can end in any order: back to what is still open
      state.open.splice(state.open.indexOf(span), 1);
      const current = state.open[state.open.length - 1];
      scope.traceId = current?.traceId ?? state.traceId;
      scope.spanId = current?.spanId ?? state.spanId;
      if (!current) this.running.delete(scope);
      if (failed) this.finishSpan(span.spanId, 'error', { exception: error });
      else this.finishSpan(span.spanId, 'ok');
    };

    let result: T;
    try {
      result = fn(span);
    } catch (error) {
      done(error, true);
      throw error;
    }
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
      return (result as unknown as Promise<unknown>).then(
        (value) => {
          done();
          return value;
        },
        (error) => {
          done(error, true);
          throw error;
        },
      ) as unknown as T;
    }
    done();
    return result;
  }

  // ─── Integrations ─────────────────────────────────────

  addIntegration(integration: Integration): void {
    // Guard against installing the same integration twice. The framework
    // plugins install default integrations (console, global-error) and then
    // append user-provided ones; without this dedup a caller that re-adds them
    // would double-wrap console (every log captured twice) and double-bind
    // global error handlers.
    if (this.integrations.some((i) => i.name === integration.name)) {
      return;
    }
    integration.setup(this);
    this.integrations.push(integration);
  }

  // ─── Scope helpers ────────────────────────────────────

  createScope(traceId?: string): Scope {
    return new Scope(traceId ?? generateTraceId(), this.options.maxBreadcrumbs ?? 100);
  }

  // ─── Lifecycle ────────────────────────────────────────

  /**
   * What has been delivered and lost since the start. All zeros with a custom
   * `transport`, which keeps its own count.
   */
  getMetrics(): LogtideMetrics {
    return (
      this.builtIn?.getMetrics() ?? {
        logsSent: 0,
        logsDropped: 0,
        logsBeaconed: 0,
        spansSent: 0,
        spansDropped: 0,
        errors: 0,
        retries: 0,
        circuitBreakerTrips: 0,
      }
    );
  }

  async flush(): Promise<void> {
    await this.transport.flush();
  }

  private removeIntegrations(): void {
    for (const integration of this.integrations) {
      integration.teardown?.();
    }
    this.integrations = [];
  }

  /**
   * A newer client for the same target has taken this one's place (hot reload):
   * remove the hooks and send what is waiting. It is not destroyed, because
   * another bundled copy of the SDK may still be logging through it; idle, it
   * holds no timer.
   */
  retire(): void {
    try {
      this.removeIntegrations();
      this.flush().catch(() => {});
    } catch {
      // the new client must start whatever happens to the old one
    }
  }

  async close(): Promise<void> {
    this.removeIntegrations();
    await this.flush();
    if ('destroy' in this.transport && typeof this.transport.destroy === 'function') {
      this.transport.destroy();
    }
    this._isInitialized = false;
  }
}
