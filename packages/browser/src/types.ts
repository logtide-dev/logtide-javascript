import type { ClientOptions } from '@logtide/types';

/** ClientOptions extended with browser-specific settings */
export interface BrowserClientOptions extends ClientOptions {
  /** Browser-specific options */
  browser?: BrowserOptions;
}

export interface BrowserOptions {
  /** Enable session context (default: true) */
  sessionTracking?: boolean;

  /** Enable Core Web Vitals collection (default: false, requires web-vitals peer dep) */
  webVitals?: boolean;

  /** Sample rate for Web Vitals (0.0-1.0, default: 1.0) */
  webVitalsSampleRate?: number;

  /** Enable click/input breadcrumbs (default: true) */
  clickBreadcrumbs?: boolean | ClickBreadcrumbOptions;

  /** Enable network breadcrumbs (default: true) */
  networkBreadcrumbs?: boolean | NetworkBreadcrumbOptions;

  /** Enable offline resilience (default: true) */
  offlineResilience?: boolean;

  /**
   * Trace outgoing fetch calls: a client span per matching request, with the
   * `traceparent` header injected so the server joins the same trace.
   * Opt-in — the target's CORS policy must allow a `traceparent` request
   * header. Default scope: same-origin requests only.
   */
  fetchTracing?: boolean | FetchTracingOptions;
}

export interface FetchTracingOptions {
  /**
   * URLs that get a span + traceparent header (string prefix or RegExp).
   * Replaces the same-origin default — list the APIs you control.
   */
  propagationTargets?: (string | RegExp)[];
  /** URL patterns never traced (the LogTide API is always excluded). */
  denyUrls?: (string | RegExp)[];
}

export interface ClickBreadcrumbOptions {
  /** Max length for element text content (default: 200) */
  maxTextLength?: number;
}

export interface NetworkBreadcrumbOptions {
  /** Include query params in captured URLs (default: false) */
  captureQueryParams?: boolean;
  /** URL patterns to ignore (default: [logtide API URL]) */
  denyUrls?: (string | RegExp)[];
}
