export type SpanStatus = 'ok' | 'error' | 'unset';

/** Role of a span in a trace. Manual spans default to `internal`. */
export type SpanKind = 'internal' | 'server' | 'client' | 'producer' | 'consumer';

export type SpanAttributeValue = string | number | boolean;

export interface SpanAttributes {
  [key: string]: SpanAttributeValue | SpanAttributeValue[] | undefined;
}

export interface SpanEvent {
  name: string;
  /** Milliseconds since the epoch; fractions carry sub-millisecond precision. */
  timestamp: number;
  attributes?: SpanAttributes;
}

/** Reference to a span in the same or another trace. */
export interface SpanLink {
  traceId: string;
  spanId: string;
  attributes?: SpanAttributes;
}

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  status: SpanStatus;
  /** Milliseconds since the epoch; fractions carry sub-millisecond precision. */
  startTime: number;
  endTime?: number;
  attributes: SpanAttributes;
  events?: SpanEvent[];
  /** Defaults to `internal` when absent. */
  kind?: SpanKind;
  links?: SpanLink[];
  /** Human readable reason, sent with an `error` status. */
  statusMessage?: string;
  /** W3C `tracestate` carried by the trace (inbound value, or the sampling threshold). */
  traceState?: string;
  /**
   * `false` when the trace is not sampled: the span is tracked so ids can be
   * propagated and logs correlated, but it is never exported. Absent means sampled.
   */
  sampled?: boolean;
}
