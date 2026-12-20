import type { ClientOptions } from '@logtide/types';
import type { ServerSpanOptions } from '@logtide/core';
import {
  hub,
  ConsoleIntegration,
  GlobalErrorIntegration,
  startServerSpan,
} from '@logtide/core';
import { createMiddleware } from 'hono/factory';

export interface LogtideHonoOptions extends ClientOptions, ServerSpanOptions {}

/** Route template matched by Hono, or undefined when only catch-all middleware matched. */
function routeTemplate(c: { req: { routePath?: unknown } }): string | undefined {
  const route = c.req.routePath;
  if (typeof route !== 'string' || route === '' || route === '*' || route === '/*') return undefined;
  return route;
}

/**
 * Hono middleware for LogTide — auto request tracing, error capture, breadcrumbs.
 *
 * @example
 * ```ts
 * import { Hono } from 'hono';
 * import { logtide } from '@logtide/hono';
 *
 * const app = new Hono();
 * app.use('*', logtide({ dsn: '...', service: 'my-api' }));
 * ```
 */
export function logtide(options: LogtideHonoOptions) {
  hub.init({
    service: 'hono',
    ...options,
    integrations: [
      new ConsoleIntegration(),
      new GlobalErrorIntegration(),
      ...(options.integrations ?? []),
    ],
  });

  return createMiddleware(async (c, next) => {
    const client = hub.getClient();
    if (!client) {
      await next();
      return;
    }

    const url = new URL(c.req.url);
    const method = c.req.method;

    const handle = startServerSpan({
      method,
      path: url.pathname,
      url: c.req.url,
      query: url.search || undefined,
      headers: c.req.raw.headers,
      clientIp: c.req.header('x-forwarded-for'),
      ignorePaths: options.ignorePaths,
      trustIncomingTraceContext: options.trustIncomingTraceContext,
    });
    if (!handle) {
      await next();
      return;
    }

    // Make scope available via c.set()
    c.set('logtideScope', handle.scope);
    c.set('logtideTraceId', handle.traceId);

    try {
      await next();

      // Hono turns handler errors into 500 responses and leaves them on c.error
      if (c.error) handle.recordException(c.error);

      handle.finish({
        status: c.res.status,
        route: routeTemplate(c),
        logServerError: true,
      });

      // Inject traceparent into response
      try {
        c.res.headers.set('traceparent', handle.traceparent);
      } catch {
        // immutable headers (e.g. a proxied Response): leave the response alone
      }
    } catch (error) {
      handle.finish({ status: 500, route: routeTemplate(c), error });

      const client = hub.getClient();
      client?.captureError(error, {
        'http.method': method,
        'http.url': c.req.url,
        'http.target': url.pathname,
      }, handle.scope);
      throw error;
    }
  });
}
