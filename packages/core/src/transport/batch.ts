import type { InternalLogEntry, Span, Transport } from '@logtide/types';
import { SendQueue, type QueueOptions, type QueueStats } from './queue';

export interface BatchTransportOptions {
  /** Underlying transport to delegate to */
  inner: Transport;
  /** Batch size before auto-flush (default: 100, at most 1000) */
  batchSize?: number;
  /** Flush interval in ms (default: 5000) */
  flushInterval?: number;
  /** Most entries held while they cannot be sent; the oldest are dropped (default: 20000) */
  maxBufferSize?: number;
  /** Most bytes of JSON held, with the same rule (default: 16 MiB) */
  maxBufferBytes?: number;
  /** Most bytes of JSON in one request (default: 5 MiB) */
  maxBatchBytes?: number;
  /** Attempts to send a batch again before dropping it (default: 30, about five minutes) */
  maxRetries?: number;
  /** Base retry delay in ms, doubled each time up to 10 s (default: 1000) */
  retryDelayMs?: number;
  /** Consecutive failures that open the circuit breaker, 0 to disable (default: 5) */
  circuitBreakerThreshold?: number;
  /** Circuit breaker reset time in ms (default: 10000) */
  circuitBreakerResetMs?: number;
  /** The timeout of one request of `inner`, past which it is given up on (default: 30000) */
  requestTimeoutMs?: number;
  /** Longest `flush()` waits (default: 10000) */
  flushTimeoutMs?: number;
  /** Debug mode (default: false) */
  debug?: boolean;
  /** Shared between transports of one client, so a refused key is warned about once. */
  notices?: { auth: boolean };
}

export type BatchStats = Record<'logs' | 'spans', QueueStats>;

/** An OTLP span is this much longer than the span object it is made from. */
const OTLP_GROWTH = 2.5;

export class BatchTransport implements Transport {
  private logs: SendQueue<InternalLogEntry>;
  private spans: SendQueue<Span>;
  /** Runs only while something is waiting: an idle client holds nothing open. */
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private interval: number;
  private destroyed = false;
  private flushTimeoutMs: number;

  constructor(options: BatchTransportOptions) {
    const { inner } = options;
    const maxBatchBytes = options.maxBatchBytes ?? 5 * 1024 * 1024;
    const queue: QueueOptions = {
      maxEntries: options.maxBufferSize ?? 20000,
      maxBytes: options.maxBufferBytes ?? 16 * 1024 * 1024,
      maxBatchBytes,
      batchSize: Math.min(options.batchSize ?? 100, 1000),
      maxRetries: options.maxRetries ?? 30,
      retryDelayMs: options.retryDelayMs ?? 1000,
      circuitBreakerThreshold: options.circuitBreakerThreshold ?? 5,
      circuitBreakerResetMs: options.circuitBreakerResetMs ?? 10000,
      debug: options.debug ?? false,
      // a little after the transport's own timeout, which normally acts first
      staleAfterMs: (options.requestTimeoutMs ?? 30000) + 5000,
    };
    this.flushTimeoutMs = options.flushTimeoutMs ?? 10000;
    const notices = options.notices ?? { auth: false };
    this.logs = new SendQueue((entries) => inner.sendLogs(entries), queue, 'logs', notices);
    this.spans = new SendQueue(
      (spans) => inner.sendSpans?.(spans) ?? Promise.resolve(),
      { ...queue, maxBatchBytes: maxBatchBytes / OTLP_GROWTH },
      'spans',
      notices,
    );

    this.interval = options.flushInterval ?? 5000;
  }

  private arm(): void {
    if (this.destroyed) return;
    // a runtime can drop a timer without a word: judge by when it last fired
    if (this.timer && Date.now() - this.lastTick <= 2 * this.interval) return;
    this.disarm();
    this.lastTick = Date.now();
    try {
      this.timer = setInterval(() => this.tick(), this.interval);
    } catch {
      // some edge runtimes refuse timers outside a request: full batches and flush() still send
    }
  }

  private disarm(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    this.lastTick = Date.now();
    if (this.logs.idle && this.spans.idle) {
      this.disarm();
      return;
    }
    void this.logs.kick();
    void this.spans.kick();
  }

  async sendLogs(logs: InternalLogEntry[]): Promise<void> {
    this.logs.push(logs);
    this.arm();
    if (this.logs.full) await this.logs.kick();
  }

  async sendSpans(spans: Span[]): Promise<void> {
    this.spans.push(spans);
    this.arm();
    if (this.spans.full) await this.spans.kick();
  }

  /**
   * Hand back everything buffered without sending it. Wrappers call this on
   * page teardown to push the pending batch through sendBeacon — the regular
   * flush() cannot be awaited there, and one flush interval of logs would
   * otherwise die with the page.
   */
  drainPendingLogs(): InternalLogEntry[] {
    return this.logs.drain();
  }

  /** Hand back the buffered spans without sending them; see `drainPendingLogs`. */
  drainPendingSpans(): Span[] {
    return this.spans.drain();
  }

  /** Take back drained logs, ahead of anything captured since. */
  keepUnsentLogs(logs: InternalLogEntry[]): void {
    this.logs.push(logs);
    this.arm();
    void this.logs.kick();
  }

  /** The same for spans. */
  keepUnsentSpans(spans: Span[]): void {
    this.spans.push(spans);
    this.arm();
    void this.spans.kick();
  }

  /** True while the last requests have failed. */
  isFailing(): boolean {
    return this.logs.failing || this.spans.failing;
  }

  /** `CLOSED`, `OPEN` or `HALF_OPEN`, for the log requests. */
  getCircuitState(): string {
    return this.logs.circuitState;
  }

  /** Count logs lost outside this transport. */
  countDroppedLogs(n: number): void {
    this.logs.stats.dropped += n;
  }

  async flush(): Promise<void> {
    await Promise.all([this.logs.flush(this.flushTimeoutMs), this.spans.flush(this.flushTimeoutMs)]);
  }

  getStats(): BatchStats {
    return { logs: { ...this.logs.stats }, spans: { ...this.spans.stats } };
  }

  destroy(): void {
    this.destroyed = true;
    this.disarm();
    this.logs.destroy();
    this.spans.destroy();
  }
}
