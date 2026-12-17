import type { ClientOptions } from '@logtide/types';
import {
  hub,
  ConsoleIntegration,
  GlobalErrorIntegration,
  startServerSpan,
  getServerSpan,
  traceHeadersFor,
} from '@logtide/core';

interface HandleInput {
  event: {
    request: Request;
    url: URL;
    route?: { id: string | null };
    locals: Record<string, unknown>;
  };
  resolve: (event: unknown) => Promise<Response>;
}

interface HandleErrorInput {
  error: unknown;
  event?: {
    request: Request;
    url: URL;
    route?: { id: string | null };
    locals?: Record<string, unknown>;
  };
  status?: number;
  message?: string;
}

interface HandleFetchInput {
  event: {
    request: Request;
  };
  request: Request;
  fetch: typeof globalThis.fetch;
}

/**
 * SvelteKit `handle` hook — creates a request span and propagates trace context.
 *
 * @example
 * ```ts
 * // src/hooks.server.ts
 * import { logtideHandle, logtideHandleError } from '@logtide/sveltekit/server';
 * export const handle = logtideHandle({ dsn: '...', service: 'my-app' });
 * export const handleError = logtideHandleError();
 * ```
 */
export function logtideHandle(options: ClientOptions) {
  hub.init({
    service: 'sveltekit',
    ...options,
    integrations: [
      new ConsoleIntegration(),
      new GlobalErrorIntegration(),
      ...(options.integrations ?? []),
    ],
  });

  return async ({ event, resolve }: HandleInput): Promise<Response> => {
    const client = hub.getClient();
    if (!client) return resolve(event);

    const handle = startServerSpan({
      method: event.request.method,
      path: event.url.pathname,
      url: event.url.href,
      query: event.url.search || undefined,
      headers: event.request.headers,
      clientIp: event.request.headers.get('x-forwarded-for') ?? undefined,
    });
    if (!handle) return resolve(event);

    // Make scope available in locals
    event.locals.__logtideScope = handle.scope;
    event.locals.__logtideSpanId = handle.spanId;

    try {
      const response = await resolve(event);

      handle.finish({ status: response.status, route: event.route?.id ?? undefined });

      // Inject traceparent into response
      const newResponse = new Response(response.body, response);
      newResponse.headers.set('traceparent', handle.traceparent);
      return newResponse;
    } catch (error) {
      handle.finish({ status: 500, route: event.route?.id ?? undefined, error });

      client.captureError(error, {}, handle.scope);
      throw error;
    }
  };
}

/**
 * SvelteKit `handleError` hook — captures unexpected errors with route context.
 */
export function logtideHandleError() {
  return ({ error, event, status, message }: HandleErrorInput) => {
    const client = hub.getClient();
    if (!client) return;

    const scope = event
      ? (((event as Record<string, unknown>).locals as Record<string, unknown>)?.__logtideScope as ReturnType<typeof client.createScope> | undefined)
      : undefined;

    // SvelteKit turns the error into a 500 response and resolve() returns it, so
    // this is where the request span learns about the exception
    getServerSpan(scope)?.recordException(error);

    // Extract route info
    const routeId = event?.route?.id ?? undefined;

    // Detect if this came from a server load function (scope exists in locals = request context)
    const hasRequestScope = !!event?.locals?.__logtideScope;
    const errorContext = hasRequestScope ? 'server' : 'client';

    client.captureError(error, {
      mechanism: 'sveltekit.handleError',
      'http.status_code': status,
      'error.message': message,
      'http.url': event?.url?.href,
      ...(routeId ? { 'sveltekit.route': routeId } : {}),
      'sveltekit.context': errorContext,
    }, scope);
  };
}

/**
 * SvelteKit `handleFetch` hook — propagates trace context to server-side fetches.
 */
export function logtideHandleFetch() {
  return async ({ event, request, fetch }: HandleFetchInput): Promise<Response> => {
    const locals = (event as Record<string, unknown>).locals as Record<string, unknown> | undefined;
    const scope = locals?.__logtideScope as
      | { traceId: string; spanId?: string; sampled?: boolean; traceState?: string }
      | undefined;

    if (scope) {
      // The request span's id and its true sampled flag; nothing when the scope has no span
      const traceHeaders = traceHeadersFor(scope);
      if (traceHeaders.traceparent) {
        const headers = new Headers(request.headers);
        for (const [name, value] of Object.entries(traceHeaders)) headers.set(name, value);
        request = new Request(request, { headers });
      }
    }

    const client = hub.getClient();
    if (client && scope) {
      client.addBreadcrumb({
        type: 'http',
        category: 'fetch',
        message: `${request.method} ${request.url}`,
        timestamp: Date.now(),
        data: { method: request.method, url: request.url },
      });
    }

    return fetch(request);
  };
}
