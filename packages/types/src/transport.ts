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
}
