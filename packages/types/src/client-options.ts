import type { Integration } from './integration';
import type { Transport } from './transport';

export interface DSN {
  apiUrl: string;
  apiKey: string;
}

export interface ClientOptions {
  /** DSN string: https://lp_APIKEY@api.logtide.dev */
  dsn?: string;
  /** API base URL (alternative to DSN, e.g. 'http://localhost:8080') */
  apiUrl?: string;
  /** API key (alternative to DSN, e.g. 'lp_your_api_key_here') */
  apiKey?: string;
  /** Service name for log attribution (optional, defaults to framework name) */
  service?: string;
  /** Environment (e.g. production, staging) */
  environment?: string;
  /** Release / version identifier */
  release?: string;
  /**
   * Host name sent as `hostname` on every log and `host.name` on spans. On
   * Node runtimes it defaults to `os.hostname()`; other runtimes send none.
   * Pass an empty string to send no host name at all.
   */
  hostname?: string;
  /** Batch size before flushing (default: 100) */
  batchSize?: number;
  /** Flush interval in ms (default: 5000) */
  flushInterval?: number;
  /** Most bytes of JSON held while they cannot be sent; the oldest are dropped (default: 16 MiB) */
  maxBufferBytes?: number;
  /** Most bytes of JSON in one request (default: 5 MiB) */
  maxBatchBytes?: number;
  /** A request with no answer after this long counts as failed (default: 30000 ms) */
  requestTimeoutMs?: number;
  /** Longest `flush()` and `close()` wait for the server (default: 10000 ms) */
  flushTimeoutMs?: number;
  /** Most entries held while they cannot be sent; the oldest are dropped (default: 20000) */
  maxBufferSize?: number;
  /** Attempts to send a batch again before dropping it (default: 30, about five minutes) */
  maxRetries?: number;
  /** Retry delay base in ms (default: 1000) */
  retryDelayMs?: number;
  /** Circuit breaker failure threshold (default: 5) */
  circuitBreakerThreshold?: number;
  /** Circuit breaker reset time in ms (default: 10000) */
  circuitBreakerResetMs?: number;
  /** Enable debug logging (default: false) */
  debug?: boolean;
  /** Custom transport (overrides default) */
  transport?: Transport;
  /** Wrap the auto-created transport (e.g. with OfflineTransport) */
  transportWrapper?: (transport: Transport) => Transport;
  /** Integrations to install */
  integrations?: Integration[];
  /** Max breadcrumbs to keep (default: 100) */
  maxBreadcrumbs?: number;
  /** Sample rate for traces (0.0 to 1.0, default: 1.0) */
  tracesSampleRate?: number;
}
