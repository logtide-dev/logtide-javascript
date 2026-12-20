import type { ServerSpan } from '@logtide/core';
import { hub, startServerSpan } from '@logtide/core';
import Elysia from 'elysia';
import { initializeLogtideElysia, type LogtideElysiaOptions } from './shared';

export type { LogtideElysiaOptions } from './shared';

/**
 * Elysia plugin for LogTide — request tracing, error capture, breadcrumbs.
 *
 * @example
 * ```ts
 * import { Elysia } from 'elysia';
 * import { logtide } from '@logtide/elysia';
 *
 * const app = new Elysia()
 *   .use(logtide({ dsn: '...', service: 'my-api' }))
 *   .get('/', () => 'Hello');
 * ```
 */
export function logtide(options: LogtideElysiaOptions) {
  initializeLogtideElysia(options);

  const spanMap = new WeakMap<Request, ServerSpan>();

  function finish(request: Request, status: number, route: string | null | undefined, error?: unknown, aborted = false) {
    const handle = spanMap.get(request);
    if (!handle) return;
    handle.finish({ status, route: route || undefined, error, aborted });
  }

  return new Elysia({ name: '@logtide/elysia' })
    .onRequest(({ request }) => {
      const url = new URL(request.url);
      const handle = startServerSpan({
        method: request.method,
        path: url.pathname,
        url: request.url,
        query: url.search || undefined,
        headers: request.headers,
        clientIp: request.headers.get('x-forwarded-for') ?? undefined,
        ignorePaths: options.ignorePaths,
        trustIncomingTraceContext: options.trustIncomingTraceContext,
      });
      if (!handle) return;

      spanMap.set(request, handle);

      // A client that goes away never reaches a lifecycle hook; end the span then
      const onAbort = () => finish(request, 499, undefined, undefined, true);
      request.signal?.addEventListener('abort', onAbort, { once: true });
    })
    .onAfterHandle(({ request, set, route }) => {
      const handle = spanMap.get(request);
      if (!handle) return;

      const status = typeof set.status === 'number' ? set.status : 200;

      // Inject traceparent
      if (typeof set.headers === 'object' && set.headers !== null) {
        (set.headers as Record<string, string>)['traceparent'] = handle.traceparent;
      }

      finish(request, status, route);
    })
    .onError(({ request, error, set, route, code }) => {
      const client = hub.getClient();
      if (!client) return;

      const handle = spanMap.get(request);
      if (handle) {
        // set.status still holds its default (200) when Elysia maps the error later
        const errorStatus = (error as { status?: unknown })?.status;
        const status =
          typeof set?.status === 'number' && set.status >= 400
            ? set.status
            : typeof errorStatus === 'number' && errorStatus >= 400
              ? errorStatus
              : code === 'NOT_FOUND'
                ? 404
                : code === 'VALIDATION'
                  ? 422
                  : 500;
        handle.recordException(error);
        finish(request, status, route, error);
        client.captureError(error, {
          'http.url': request.url,
          'http.method': request.method,
        }, handle.scope);
      } else {
        client.captureError(error, {
          'http.url': request.url,
          'http.method': request.method,
        });
      }
    })
    // Responses that skip afterHandle (early returns from beforeHandle) end here
    .onAfterResponse(({ request, set, route }) => {
      finish(request, typeof set.status === 'number' ? set.status : 200, route);
    })
    .as('global');
}
