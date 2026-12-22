/** Delivery counters of the built-in transport. */
export interface LogtideMetrics {
  logsSent: number;
  /** Lost: the buffer was full, the server refused them, or they were still waiting at close. */
  logsDropped: number;
  spansSent: number;
  spansDropped: number;
  /** Requests that failed. */
  errors: number;
  /** Batches put back to be sent again. */
  retries: number;
  circuitBreakerTrips: number;
}
