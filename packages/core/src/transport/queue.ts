/**
 * One ordered backlog (logs, or spans) and the single request at a time that
 * drains it. Batches the server cannot take right now stay at the front and
 * are sent again; only the buffer limits and a definitive refusal drop them.
 */
import { CircuitBreaker } from '../utils/circuit-breaker';
import { HttpError } from '../utils/http-error';

/** What one request may carry; the ingest API refuses more. */
export const MAX_BATCH_ENTRIES = 1000;
/** Longest pause between two attempts, unless the server asks for more. */
const MAX_RETRY_DELAY_MS = 10_000;
/** A `Retry-After` longer than this is not believed. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** Requests one refused batch may cost while looking for what is wrong in it. */
const MAX_SPLITS = 64;
/** Batches refused in full, one after the other, before the next are no longer split. */
const MAX_REFUSED_IN_A_ROW = 2;
/** Smaller batches do not count towards that: a refused single entry says little. */
const COUNTS_AS_REFUSED_FROM = 10;

export interface QueueOptions {
  maxEntries: number;
  maxBytes: number;
  maxBatchBytes: number;
  batchSize: number;
  maxRetries: number;
  retryDelayMs: number;
  circuitBreakerThreshold: number;
  circuitBreakerResetMs: number;
  debug: boolean;
  /** A request unanswered for this long is given up on, whatever became of its promise. */
  staleAfterMs: number;
}

export interface QueueStats {
  sent: number;
  dropped: number;
  errors: number;
  retries: number;
  circuitBreakerTrips: number;
}

interface Item<T> {
  value: T;
  bytes: number;
}

interface Batch<T> {
  items: Item<T>[];
  attempts: number;
  /** Shared by the halves of a refused batch. */
  whole: { size: number; splits: number; pieces: number; accepted: number };
}

const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : undefined;

/** A copy `JSON.stringify` accepts: cycles and bigints are replaced. */
function jsonSafe(value: unknown, above = new Set<object>()): unknown {
  if (typeof value === 'bigint') return String(value);
  if (!value || typeof value !== 'object') return value;
  if (above.has(value)) return '[circular]';
  above.add(value);
  try {
    const json = (value as { toJSON?: unknown }).toJSON;
    if (typeof json === 'function') return jsonSafe(json.call(value), above);
    if (Array.isArray(value)) return value.map((v) => jsonSafe(v, above));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      try {
        out[key] = jsonSafe((value as Record<string, unknown>)[key], above);
      } catch {
        out[key] = '[unreadable]';
      }
    }
    return out;
  } catch {
    return '[unreadable]';
  } finally {
    above.delete(value);
  }
}

/** The entry as it can be sent, and its size. One bad entry must not cost a batch. */
function measure<T>(value: T): Item<T> {
  let json: string;
  try {
    json = JSON.stringify(value) ?? '';
  } catch {
    value = jsonSafe(value) as T;
    json = JSON.stringify(value) ?? '';
  }
  return { value, bytes: encoder ? encoder.encode(json).length : json.length };
}

export class SendQueue<T> {
  private queue: Item<T>[] = [];
  /** Batches to send again, older than everything in `queue`. */
  private again: Batch<T>[] = [];
  private count = 0;
  private bytes = 0;
  private sending: Promise<void> | null = null;
  /** The batch of the request under way, and since when. */
  private inflight: { batch: Batch<T>; since: number } | null = null;
  /** Moves on when a request is abandoned: its late answer then counts for nothing. */
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryAt = 0;
  private failures = 0;
  private stopped = false;
  private warned = false;
  /** Batches of which the server took nothing, since the last thing it accepted. */
  private refused = 0;
  private breaker: CircuitBreaker;
  readonly stats: QueueStats = { sent: 0, dropped: 0, errors: 0, retries: 0, circuitBreakerTrips: 0 };

  constructor(
    private send: (values: T[]) => Promise<void>,
    private options: QueueOptions,
    private label: string,
    /** Shared with the other queue, so the key is complained about once. */
    private notices: { auth: boolean } = { auth: false },
  ) {
    this.breaker = new CircuitBreaker(options.circuitBreakerThreshold, options.circuitBreakerResetMs);
  }

  push(values: T[]): void {
    if (this.stopped) {
      this.stats.dropped += values.length;
      return;
    }
    for (const value of values) {
      const item = measure(value);
      this.queue.push(item);
      this.count++;
      this.bytes += item.bytes;
    }
    this.trim();
  }

  /** Nothing waiting and nothing under way. */
  get idle(): boolean {
    return this.count === 0 && !this.inflight;
  }

  /** True while the last requests have failed. */
  get failing(): boolean {
    return this.failures > 0;
  }

  get circuitState(): string {
    return this.breaker.getState();
  }

  /** Whether enough is waiting to send without waiting for the timer. */
  get full(): boolean {
    return this.count >= this.options.batchSize;
  }

  /** Send what is waiting, unless a request or a pause is already under way. */
  kick(): Promise<void> {
    this.abandonStale();
    if (this.sending) return this.sending;
    // by the clock: in some runtimes the timer of a pause never fires
    return Date.now() < this.retryAt ? Promise.resolve() : this.start(false);
  }

  /**
   * Send everything waiting now, even with the breaker open or in a pause.
   * Resolves when it has gone (or been refused), when the server cannot be
   * reached, or after `timeoutMs`.
   */
  async flush(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    this.abandonStale();
    const settled = () => this.stats.sent + this.stats.dropped;
    const target = settled() + this.count + (this.inflight?.batch.items.length ?? 0);
    let timedOut = false;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      limit = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
    });
    try {
      if (this.sending) await Promise.race([this.sending, expired]);
      let force = true;
      while (!timedOut && !this.stopped && (this.sending || (this.count > 0 && settled() < target))) {
        await Promise.race([this.sending ?? this.start(force), expired]);
        force = false;
        if (this.breaker.getState() === 'OPEN') return;
        const pause = this.retryAt - Date.now();
        if (pause > 0) {
          if (Date.now() + pause >= deadline) return;
          await new Promise((resolve) => setTimeout(resolve, pause));
        }
        this.clearPause();
      }
    } finally {
      clearTimeout(limit);
    }
  }

  /** Hand back everything waiting, oldest first, without sending it. */
  drain(): T[] {
    const items = [...this.again.flatMap((batch) => batch.items), ...this.queue];
    this.again = [];
    this.queue = [];
    this.count = 0;
    this.bytes = 0;
    return items.map((item) => item.value);
  }

  destroy(): void {
    this.stopped = true;
    this.clearPause();
    this.stats.dropped += this.drain().length;
  }

  private start(force: boolean): Promise<void> {
    this.clearPause();
    const run: Promise<void> = this.run(force)
      .catch(() => {})
      .finally(() => {
        if (this.sending === run) this.sending = null;
      });
    this.sending = run;
    return run;
  }

  /**
   * A frozen function, or a runtime that drops the I/O of a finished request,
   * can leave a request that never settles. With one request at a time that
   * would stop delivery for good, so its batch is taken back.
   */
  private abandonStale(): void {
    const stale = this.inflight;
    if (!stale || Date.now() - stale.since <= this.options.staleAfterMs) return;
    this.generation++;
    this.inflight = null;
    this.sending = null;
    this.stats.errors++;
    if (++stale.batch.attempts > this.options.maxRetries) {
      this.drop(stale.batch.items.length, 'no answer');
    } else {
      this.stats.retries++;
      this.requeue(stale.batch);
    }
  }

  private async run(force: boolean): Promise<void> {
    // what was waiting goes, however little; what arrives meanwhile waits for a full batch
    let owed = this.count;
    const generation = this.generation;
    while (!this.stopped && this.count > 0 && (owed > 0 || this.again.length > 0 || this.full)) {
      const allowed = this.breaker.canAttempt();
      if (!allowed && !force) {
        this.pause(this.breaker.remainingMs());
        return;
      }
      // an attempt made against an open breaker does not use up the batch
      const counts = allowed;
      force = false;
      const batch = this.take();
      owed -= batch.items.length;
      this.inflight = { batch, since: Date.now() };
      try {
        await this.send(batch.items.map((item) => item.value));
        if (generation !== this.generation) return;
        this.inflight = null;
        this.stats.sent += batch.items.length;
        this.failures = 0;
        this.warned = false;
        this.refused = 0;
        batch.whole.accepted++;
        batch.whole.pieces--;
        this.breaker.recordSuccess();
        if (this.options.debug) console.log(`[LogTide] Sent ${batch.items.length} ${this.label}`);
      } catch (error) {
        if (generation !== this.generation) return;
        this.inflight = null;
        const status = error instanceof HttpError ? error.status : undefined;
        this.stats.errors++;
        if (status === 400 || status === 413) {
          // the server is there: find what it will not take
          this.breaker.recordSuccess();
          this.split(batch, status);
          continue;
        }
        if (status === 401 || status === 403) {
          this.stats.dropped += batch.items.length;
          if (this.options.debug && !this.notices.auth) {
            console.warn(`[LogTide] The server refused the API key (HTTP ${status}): dropping`);
            this.notices.auth = true;
          }
          continue;
        }
        if (error instanceof HttpError && !error.isRetryable) {
          this.drop(batch.items.length, `HTTP ${status}`);
          continue;
        }
        this.failed(batch, counts, error);
        return;
      }
    }
  }

  private failed(batch: Batch<T>, counts: boolean, error: unknown): void {
    if (counts) {
      batch.attempts++;
      this.failures++;
      const open = this.breaker.getState() === 'OPEN';
      this.breaker.recordFailure();
      if (!open && this.breaker.getState() === 'OPEN') this.stats.circuitBreakerTrips++;
    }
    const reason = error instanceof Error ? error.message : String(error);
    if (batch.attempts > this.options.maxRetries) {
      this.drop(batch.items.length, reason);
      return;
    }
    this.stats.retries++;
    this.requeue(batch);
    if (this.options.debug) console.warn(`[LogTide] Will send ${this.label} again: ${reason}`);
    const asked = error instanceof HttpError ? error.retryAfterMs : undefined;
    const backoff = Math.min(this.options.retryDelayMs * 2 ** Math.max(0, this.failures - 1), MAX_RETRY_DELAY_MS);
    // jitter, so that many processes do not come back at the same instant
    this.pause(asked !== undefined ? Math.min(asked, MAX_RETRY_AFTER_MS) : backoff * (0.8 + Math.random() * 0.2));
  }

  private split(batch: Batch<T>, status: number): void {
    const { whole } = batch;
    // a server that takes nothing would otherwise cost over a hundred requests per batch
    const givenUp = this.refused >= MAX_REFUSED_IN_A_ROW;
    if (givenUp || batch.items.length === 1 || whole.splits <= 0) {
      this.drop(batch.items.length, `HTTP ${status}`);
      const nothingTaken = --whole.pieces === 0 && whole.accepted === 0;
      if (nothingTaken && whole.size >= COUNTS_AS_REFUSED_FROM) this.refused++;
      return;
    }
    whole.splits--;
    whole.pieces++;
    const half = Math.ceil(batch.items.length / 2);
    this.requeue({ ...batch, items: batch.items.slice(half) });
    this.requeue({ ...batch, items: batch.items.slice(0, half) });
  }

  private take(): Batch<T> {
    let batch = this.again.shift();
    if (!batch) {
      const most = Math.min(this.queue.length, MAX_BATCH_ENTRIES);
      let size = 0;
      let n = 0;
      // always at least one, whatever its size
      while (n < most && (n === 0 || size + this.queue[n].bytes + 1 <= this.options.maxBatchBytes)) {
        size += this.queue[n++].bytes + 1;
      }
      batch = {
        items: this.queue.splice(0, n),
        attempts: 0,
        whole: { size: n, splits: MAX_SPLITS, pieces: 1, accepted: 0 },
      };
    }
    this.count -= batch.items.length;
    for (const item of batch.items) this.bytes -= item.bytes;
    return batch;
  }

  /** Put a batch back in front of the others. */
  private requeue(batch: Batch<T>): void {
    this.again.unshift(batch);
    this.count += batch.items.length;
    for (const item of batch.items) this.bytes += item.bytes;
    this.trim();
  }

  /** Keep within the limits by dropping the oldest. */
  private trim(): void {
    let dropped = 0;
    while (this.count > 0 && (this.count > this.options.maxEntries || this.bytes > this.options.maxBytes)) {
      const oldest = this.again[0];
      const item = oldest ? oldest.items.shift()! : this.queue.shift()!;
      if (oldest && oldest.items.length === 0) this.again.shift();
      this.count--;
      this.bytes -= item.bytes;
      dropped++;
    }
    if (dropped) this.drop(dropped, 'buffer full');
  }

  private drop(n: number, reason: string): void {
    this.stats.dropped += n;
    // once per episode, or a long outage would flood the console
    if (this.options.debug && !this.warned) {
      console.warn(`[LogTide] Dropping ${this.label} (${reason})`);
      this.warned = true;
    }
  }

  private pause(ms: number): void {
    this.clearPause();
    if (this.stopped) return;
    this.retryAt = Date.now() + ms;
    try {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.retryAt = 0;
        void this.kick();
      }, ms);
    } catch {
      // no timers here: the next entry or flush sends once the pause is over
    }
  }

  private clearPause(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.retryAt = 0;
  }
}
