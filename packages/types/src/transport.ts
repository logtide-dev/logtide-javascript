import type { InternalLogEntry } from './log';
import type { Span } from './span';

export interface Transport {
  sendLogs(logs: InternalLogEntry[]): Promise<void>;
  sendSpans?(spans: Span[]): Promise<void>;
  flush(): Promise<void>;
  /**
   * Optional: hand back buffered-but-unsent logs without sending them.
   * Used by wrappers with a last-resort delivery channel (sendBeacon on
   * pagehide), where the async flush() path cannot be awaited.
   */
  drainPendingLogs?(): InternalLogEntry[];
  /**
   * Optional: send the buffered-but-unsent spans right now, in a way that
   * survives the page going away (`fetch` with `keepalive`). Fire and forget;
   * wrappers call it on `pagehide` and when the page becomes hidden.
   */
  flushSpansOnUnload?(): void;
}
