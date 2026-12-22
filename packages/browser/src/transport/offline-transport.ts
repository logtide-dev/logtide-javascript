import type { InternalLogEntry, Span, Transport } from '@logtide/types';

export interface OfflineTransportOptions {
  /** The inner transport to delegate to when online */
  inner: Transport;
  /** Max buffered items when offline (default: 1000) */
  maxBufferSize?: number;
  /** Ingestion URL for sendBeacon on page unload (e.g. "https://api.logtide.dev/api/v1/ingest") */
  beaconUrl?: string;
  /** API key for sendBeacon auth header workaround */
  apiKey?: string;
  /** Enable debug logging (default: false) */
  debug?: boolean;
}

/** What one page may have in flight with `sendBeacon` and `keepalive`, with a margin. */
const BEACON_BYTES = 60_000;
const BEACON_ENTRIES = 1000;

/**
 * Transport wrapper that buffers logs/spans during connectivity loss
 * and uses sendBeacon on page unload for reliable delivery.
 *
 * - Listens to `navigator.onLine` and `online`/`offline` events
 * - When offline: buffers items in memory (bounded)
 * - When back online: flushes buffered items to inner transport
 * - On `pagehide` and when the page becomes hidden: `sendBeacon` for the newest
 *   logs that fit, and `fetch(..., { keepalive: true })` for the newest spans
 *   (when the inner transport supports it). The rest stays buffered in case the
 *   page lives on; nothing is written to browser storage. While the server is
 *   unreachable the beaconed logs stay buffered too. Spans still in flight are
 *   left alone.
 */
export class OfflineTransport implements Transport {
  private inner: Transport;
  private logBuffer: InternalLogEntry[] = [];
  private spanBuffer: Span[] = [];
  private maxBufferSize: number;
  private beaconUrl: string | undefined;
  private apiKey: string | undefined;
  private debug: boolean;
  private isOnline: boolean;
  private boundOnline: () => void;
  private boundOffline: () => void;
  private boundPageHide: (event?: Event) => void;
  /** Already given to `sendBeacon` and still buffered: not sent that way again. */
  private beaconed = new WeakSet<InternalLogEntry>();
  private boundVisibilityChange: () => void;

  constructor(options: OfflineTransportOptions) {
    this.inner = options.inner;
    this.maxBufferSize = options.maxBufferSize ?? 1000;
    this.beaconUrl = options.beaconUrl;
    this.apiKey = options.apiKey;
    this.debug = options.debug ?? false;
    this.isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

    this.boundOnline = this.handleOnline.bind(this);
    this.boundOffline = this.handleOffline.bind(this);
    this.boundPageHide = this.handlePageHide.bind(this);
    this.boundVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this.handlePageHide();
      }
    };

    if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('online', this.boundOnline);
      globalThis.addEventListener('offline', this.boundOffline);
      // pagehide is more reliable than beforeunload for mobile browsers
      globalThis.addEventListener('pagehide', this.boundPageHide);
      globalThis.addEventListener('visibilitychange', this.boundVisibilityChange);
    }
  }

  async sendLogs(logs: InternalLogEntry[]): Promise<void> {
    if (this.isOnline) {
      try {
        await this.inner.sendLogs(logs);
        return;
      } catch {
        // Network failed despite navigator.onLine — buffer them
        if (this.debug) console.warn('[LogTide:Offline] sendLogs failed, buffering');
      }
    }

    for (const log of logs) {
      this.logBuffer.push(log);
    }
    const excess = this.logBuffer.length - this.maxBufferSize;
    if (excess > 0) {
      // the oldest go, as everywhere
      this.logBuffer.splice(0, excess);
      this.inner.countUnload?.(0, excess);
      if (this.debug) console.warn('[LogTide:Offline] Log buffer full, dropping the oldest');
    }
  }

  async sendSpans(spans: Span[]): Promise<void> {
    if (this.isOnline) {
      try {
        if (this.inner.sendSpans) {
          await this.inner.sendSpans(spans);
        }
        return;
      } catch {
        if (this.debug) console.warn('[LogTide:Offline] sendSpans failed, buffering');
      }
    }

    for (const span of spans) {
      if (this.spanBuffer.length >= this.maxBufferSize) {
        if (this.debug) console.warn('[LogTide:Offline] Span buffer full, dropping');
        break;
      }
      this.spanBuffer.push(span);
    }
  }

  async flush(): Promise<void> {
    // Flush offline buffers first
    await this.flushBuffers();
    // Then flush inner transport
    await this.inner.flush();
  }

  destroy(): void {
    if (typeof globalThis !== 'undefined' && typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('online', this.boundOnline);
      globalThis.removeEventListener('offline', this.boundOffline);
      globalThis.removeEventListener('pagehide', this.boundPageHide);
      globalThis.removeEventListener('visibilitychange', this.boundVisibilityChange);
    }
    if ('destroy' in this.inner && typeof (this.inner as any).destroy === 'function') {
      (this.inner as any).destroy();
    }
  }

  // ─── Internal ─────────────────────────────────────────

  private handleOnline(): void {
    this.isOnline = true;
    if (this.debug) console.log('[LogTide:Offline] Back online, flushing buffers');
    this.flushBuffers().catch(() => {
      // Silently fail — items stay in buffer for next attempt
    });
  }

  private handleOffline(): void {
    this.isOnline = false;
    if (this.debug) console.log('[LogTide:Offline] Gone offline, buffering');
  }

  private handlePageHide(event?: Event): void {
    // a page kept in the back/forward cache, or only hidden, may live on
    const closing = event?.type === 'pagehide' && !(event as { persisted?: boolean }).persisted;
    // Spans batched in the inner transport: export them now, with keepalive so
    // the request outlives the page
    let spanBytes = 0;
    try {
      spanBytes = this.inner.flushSpansOnUnload?.() || 0;
    } catch {
      // never throw from a page lifecycle handler
    }
    // The inner batch transport may hold up to one flush interval of logs, or
    // a whole backlog if the server is away
    const all = [...this.logBuffer.splice(0), ...(this.inner.drainPendingLogs?.() ?? [])];
    const down = !this.isOnline || !!this.inner.serverUnreachable?.();
    const taken = this.sendViaBeacon(all, BEACON_BYTES - spanBytes);
    // with the server away a beacon is a shot in the dark: the entries stay too
    const keep = down ? all : all.filter((log) => !taken.has(log));
    for (const log of taken) this.beaconed.add(log);
    const lost = closing ? keep.filter((log) => !this.beaconed.has(log)).length : 0;
    this.inner.countUnload?.(taken.size, lost);

    if (keep.length > 0 && this.inner.keepUnsentLogs) {
      this.inner.keepUnsentLogs(keep);
    } else {
      this.logBuffer.push(...keep);
    }
    if (this.isOnline && (this.logBuffer.length > 0 || this.spanBuffer.length > 0)) {
      this.flushBuffers().catch(() => {});
    }
  }

  private async flushBuffers(): Promise<void> {
    if (this.logBuffer.length > 0) {
      const logs = this.logBuffer.splice(0);
      try {
        await this.inner.sendLogs(logs);
        if (this.debug) console.log(`[LogTide:Offline] Flushed ${logs.length} buffered logs`);
      } catch {
        // Put them back at the front
        this.logBuffer.unshift(...logs);
        if (this.debug) console.warn('[LogTide:Offline] Failed to flush logs, re-buffering');
      }
    }

    if (this.spanBuffer.length > 0 && this.inner.sendSpans) {
      const spans = this.spanBuffer.splice(0);
      try {
        await this.inner.sendSpans(spans);
        if (this.debug) console.log(`[LogTide:Offline] Flushed ${spans.length} buffered spans`);
      } catch {
        this.spanBuffer.unshift(...spans);
        if (this.debug) console.warn('[LogTide:Offline] Failed to flush spans, re-buffering');
      }
    }
  }

  /** Beacon the newest entries that fit; returns those the browser accepted. */
  private sendViaBeacon(logs: InternalLogEntry[], budget: number): Set<InternalLogEntry> {
    const taken = new Set<InternalLogEntry>();
    if (typeof navigator === 'undefined' || !navigator.sendBeacon || !this.beaconUrl) return taken;

    const encoder = new TextEncoder();
    const chosen: InternalLogEntry[] = [];
    let bytes = encoder.encode(JSON.stringify({ logs: [], _apiKey: this.apiKey })).length;
    for (let i = logs.length - 1; i >= 0 && chosen.length < BEACON_ENTRIES; i--) {
      if (this.beaconed.has(logs[i])) continue;
      const size = encoder.encode(JSON.stringify(logs[i])).length + 1;
      // one that could never fit does not stop the older ones
      if (size > budget) continue;
      if (bytes + size > budget) break;
      bytes += size;
      chosen.push(logs[i]);
    }
    if (chosen.length === 0) return taken;
    chosen.reverse();

    const payload = JSON.stringify({ logs: chosen, ...(this.apiKey ? { _apiKey: this.apiKey } : {}) });
    const sent = navigator.sendBeacon(this.beaconUrl, new Blob([payload], { type: 'application/json' }));
    if (this.debug) {
      console.log(`[LogTide:Offline] sendBeacon ${sent ? 'ok' : 'failed'}: ${chosen.length} logs`);
    }
    if (sent) for (const log of chosen) taken.add(log);
    return taken;
  }
}
