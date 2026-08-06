import type { Integration, Client } from '@logtide/types';
import { hub, createTraceparent, generateTraceId } from '@logtide/core';
import type { FetchTracingOptions } from '../types';

const UNSAMPLED_SPAN_ID = '0000000000000000';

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
  private originalFetch: typeof fetch | null = null;

  constructor(options?: FetchTracingOptions & { apiUrl?: string }) {
    this.propagationTargets = options?.propagationTargets;
    this.denyUrls = [...(options?.denyUrls ?? [])];
    if (options?.apiUrl) {
      this.denyUrls.push(options.apiUrl);
    }
  }

  // The Integration contract hands over the narrow Client (capture + breadcrumbs
  // only); spans need the full client, which lives on the hub. Resolving it per
  // request also keeps the patch inert until the hub is initialised.
  setup(_client: Client): void {
    if (typeof globalThis.fetch !== 'function') return;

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
      const target = self.pathOf(absolute);
      const traceId = generateTraceId();
      const startTime = Date.now();

      const span = client.startSpan({
        name: `${method} ${target}`,
        traceId,
        attributes: {
          'http.method': method,
          'http.url': absolute,
          'http.target': target,
          // Scope tags travel on spans the same way they travel on logs.
          ...hub.getScope().tags,
        },
      });

      // Not sampled: the span will never be recorded, and an all-zero span id
      // in a traceparent is invalid. Send the request untouched.
      if (span.spanId === UNSAMPLED_SPAN_ID) {
        return original.call(globalThis, input, init);
      }

      const traceparent = createTraceparent(traceId, span.spanId, true);
      const patched = self.injectHeader(input, init, traceparent);

      const finish = (status: number | null): void => {
        client.finishSpan(span.spanId, status === null || status >= 500 ? 'error' : 'ok', {
          extraAttributes: {
            'http.status_code': status ?? 0,
            duration_ms: Date.now() - startTime,
          },
        });
      };

      return original.call(globalThis, patched.input, patched.init).then(
        (response) => {
          finish(response.status);
          return response;
        },
        (error) => {
          finish(null);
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

  /** Add the traceparent header without mutating the caller's input/init. */
  private injectHeader(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    traceparent: string,
  ): { input: RequestInfo | URL; init: RequestInit | undefined } {
    if (input instanceof Request && init === undefined) {
      const headers = new Headers(input.headers);
      headers.set('traceparent', traceparent);
      return { input: new Request(input, { headers }), init: undefined };
    }

    // Per the fetch spec, init.headers replaces the Request's headers when both
    // are present — mirror that when picking the base to extend.
    const base = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const headers = new Headers(base as HeadersInit | undefined);
    headers.set('traceparent', traceparent);
    return { input, init: { ...init, headers } };
  }
}
