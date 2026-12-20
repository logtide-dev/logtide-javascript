import type { Integration, Client } from '@logtide/types';
import { hub, generateTraceId, traceHeadersFor, httpClientSpanName } from '@logtide/core';
import type { FetchTracingOptions } from '../types';
import { isBotEnvironment } from '../bots';

/**
 * Creates a client span for each matching `fetch` call and injects the W3C
 * `traceparent` header, so server middlewares (`@logtide/fastify`,
 * `@logtide/sveltekit`, ...) attach their request span as a child and the
 * trace reads browser → server end-to-end.
 *
 * Opt-in (`browser.fetchTracing`), because the injected header must be
 * allowed by the target's CORS policy: an API that does not accept a
 * `traceparent` request header would start failing preflights. By default
 * only same-origin requests are traced; use `propagationTargets` to add the
 * cross-origin APIs you control.
 *
 * Each request starts a NEW trace (fresh traceId) with the client span as
 * root — a long-lived SPA session as a single trace would collapse hours of
 * usage into one unreadable tree. Session-level grouping is what
 * `session_id` is for.
 *
 * Requests to the LogTide API itself are never traced.
 */
export class FetchTracingIntegration implements Integration {
  name = 'fetch-tracing';

  private propagationTargets: (string | RegExp)[] | undefined;
  private denyUrls: (string | RegExp)[];
  private sanitizeUrl: ((url: URL) => string | URL) | undefined;
  private ignoreBots: boolean;
  private originalFetch: typeof fetch | null = null;

  constructor(options?: FetchTracingOptions & { apiUrl?: string }) {
    this.propagationTargets = options?.propagationTargets;
    this.denyUrls = [...(options?.denyUrls ?? [])];
    this.sanitizeUrl = options?.sanitizeUrl;
    this.ignoreBots = options?.ignoreBots !== false;
    if (options?.apiUrl) {
      this.denyUrls.push(options.apiUrl);
    }
  }

  // The Integration contract hands over the narrow Client (capture + breadcrumbs
  // only); spans need the full client, which lives on the hub. Resolving it per
  // request also keeps the patch inert until the hub is initialised.
  setup(_client: Client): void {
    if (typeof globalThis.fetch !== 'function') return;
    // A crawler's renderer has deterministic ids: no spans, and no traceparent on its requests
    if (this.ignoreBots && isBotEnvironment()) return;

    this.originalFetch = globalThis.fetch;
    const original = this.originalFetch;
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;

    globalThis.fetch = function tracedFetch(
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      const absolute = self.toAbsolute(self.extractUrl(input));
      if (!absolute || !self.shouldTrace(absolute)) {
        return original.call(globalThis, input, init);
      }

      const client = hub.getClient();
      if (!client) {
        return original.call(globalThis, input, init);
      }

      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      const { url: recordedUrl, target } = self.recordedUrl(absolute);
      const traceId = generateTraceId();
      const startTime = Date.now();

      const span = client.startSpan({
        name: httpClientSpanName(method, absolute),
        traceId,
        kind: 'client',
        attributes: {
          'http.method': method,
          'http.url': recordedUrl,
          'http.target': target,
          // Scope tags travel on spans the same way they travel on logs.
          ...hub.getScope().tags,
        },
      });

      // The span id is always valid, also when the trace is not sampled: the
      // downstream service gets the real id and the true sampled flag.
      const patched = self.injectHeaders(
        input,
        init,
        traceHeadersFor({
          traceId: span.traceId,
          spanId: span.spanId,
          sampled: span.sampled !== false,
          traceState: span.traceState,
        }),
      );

      const finish = (status: number | null, error?: unknown): void => {
        client.finishSpan(span.spanId, status === null || status >= 500 ? 'error' : 'ok', {
          extraAttributes: {
            'http.status_code': status ?? 0,
            duration_ms: Date.now() - startTime,
          },
          exception: error,
        });
      };

      return original.call(globalThis, patched.input, patched.init).then(
        (response) => {
          finish(response.status);
          return response;
        },
        (error) => {
          finish(null, error);
          throw error;
        },
      );
    };
  }

  teardown(): void {
    if (this.originalFetch && typeof globalThis.fetch !== 'undefined') {
      globalThis.fetch = this.originalFetch;
      this.originalFetch = null;
    }
  }

  // ─── Helpers ────────────────────────────────────────────

  private extractUrl(input: RequestInfo | URL): string {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.toString();
    if (input instanceof Request) return input.url;
    return String(input);
  }

  /** Resolve against the page origin; null when it cannot be parsed. */
  private toAbsolute(url: string): string | null {
    try {
      const base = typeof location !== 'undefined' ? location.href : undefined;
      return new URL(url, base).toString();
    } catch {
      return null;
    }
  }

  private pathOf(absoluteUrl: string): string {
    try {
      return new URL(absoluteUrl).pathname;
    } catch {
      return absoluteUrl;
    }
  }

  /** What goes into `http.url` and `http.target`: the URL, run through `sanitizeUrl` when set. */
  private recordedUrl(absoluteUrl: string): { url: string; target: string } {
    if (!this.sanitizeUrl) return { url: absoluteUrl, target: this.pathOf(absoluteUrl) };
    try {
      const result = this.sanitizeUrl(new URL(absoluteUrl));
      const url = typeof result === 'string' ? result : result.toString();
      let target: string;
      try {
        target = new URL(url, absoluteUrl).pathname;
      } catch {
        target = url;
      }
      return { url, target };
    } catch {
      // a failing sanitizer must not leak the path it was meant to scrub
      try {
        const origin = new URL(absoluteUrl).origin;
        return { url: origin + '/', target: '/' };
      } catch {
        return { url: '', target: '' };
      }
    }
  }

  private shouldTrace(absoluteUrl: string): boolean {
    for (const pattern of this.denyUrls) {
      if (typeof pattern === 'string') {
        if (absoluteUrl.startsWith(pattern)) return false;
      } else if (pattern.test(absoluteUrl)) {
        return false;
      }
    }

    if (this.propagationTargets) {
      for (const pattern of this.propagationTargets) {
        if (typeof pattern === 'string') {
          if (absoluteUrl.startsWith(pattern)) return true;
        } else if (pattern.test(absoluteUrl)) {
          return true;
        }
      }
      return false;
    }

    // Default: same-origin only — never leak the header to third parties.
    if (typeof location === 'undefined') return false;
    try {
      return new URL(absoluteUrl).origin === location.origin;
    } catch {
      return false;
    }
  }

  /** Add the trace headers without mutating the caller's input/init. */
  private injectHeaders(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    traceHeaders: Record<string, string>,
  ): { input: RequestInfo | URL; init: RequestInit | undefined } {
    if (input instanceof Request && init === undefined) {
      const headers = new Headers(input.headers);
      for (const [name, value] of Object.entries(traceHeaders)) headers.set(name, value);
      return { input: new Request(input, { headers }), init: undefined };
    }

    // Per the fetch spec, init.headers replaces the Request's headers when both
    // are present — mirror that when picking the base to extend.
    const base = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const headers = new Headers(base as HeadersInit | undefined);
    for (const [name, value] of Object.entries(traceHeaders)) headers.set(name, value);
    return { input, init: { ...init, headers } };
  }
}
