export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'critical';

export interface LogEntry {
  service: string;
  level: LogLevel;
  message: string;
  time?: string;
  /** Host the entry came from; the server reads this top-level field. */
  hostname?: string;
  metadata?: Record<string, unknown>;
  trace_id?: string;
  span_id?: string;
  session_id?: string;
}

export interface InternalLogEntry extends LogEntry {
  time: string;
}
