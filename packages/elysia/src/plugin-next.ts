import type { ClientOptions } from '@logtide/types';
import type { Scope, SpanEvent } from '@logtide/core';
import {
  hub,
  ConsoleIntegration,
  GlobalErrorIntegration,
  generateTraceId,
  parseTraceparent,
  createTraceparent,
} from '@logtide/core';
import Elysia, { ElysiaStatus, StatusMap } from 'elysia-next';

export interface LogtideElysiaOptions extends ClientOptions {}

function breadcrumbsToEvents(scope: Scope): SpanEvent[] {
  return scope.getBreadcrumbs().map((b) => ({
    name: b.message,
    timestamp: b.timestamp,
    attributes: {
      'breadcrumb.type': b.type,
      ...(b.category ? { 'breadcrumb.category': b.category } : {}),
      ...(b.level ? { 'breadcrumb.level': b.level } : {}),
      ...Object.fromEntries(
        Object.entries(b.data ?? {}).map(([k, v]) => [`data.${k}`, String(v)])
      ),
    },
  }));
}

function statusFrom(value: unknown): number | undefined {
  if (typeof value === 'number') return value;

  if (typeof value === 'string' && value in StatusMap) {
    return StatusMap[value as keyof typeof StatusMap];
  }

  if (value instanceof Response || value instanceof ElysiaStatus) {
    return value.status;
  }

  return undefined;
}

/**
 * Elysia 2 plugin for LogTide — request tracing, error capture, breadcrumbs.
 *
 * @example
 * ```ts
 * import { Elysia } from 'elysia';
 * import { logtide } from '@logtide/elysia/next';
 *
 * const app = new Elysia()
 *   .use(logtide({ dsn: '...', service: 'my-api' }))
 *   .get('/', () => 'Hello');
 * ```
 */
export function logtide(options: LogtideElysiaOptions) {
  hub.init({
    service: 'elysia',
    ...options,
    integrations: [
      new ConsoleIntegration(),
      new GlobalErrorIntegration(),
      ...(options.integrations ?? []),
    ],
  });

  type ActiveSpan = {
    spanId: string;
    scope: Scope;
    traceId: string;
    startTime: number;
    finalized: boolean;
    errored: boolean;
    abortHandler?: () => void;
  };

  const spanMap = new WeakMap<Request, ActiveSpan>();

  function finalizeRequest(request: Request, status: number, aborted = false) {
    const ctx = spanMap.get(request);
    if (!ctx || ctx.finalized) return;

    ctx.finalized = true;
    if (ctx.abortHandler) {
      request.signal.removeEventListener('abort', ctx.abortHandler);
    }

    const client = hub.getClient();
    if (!client) return;

    const { scope, spanId, startTime } = ctx;
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method;
    const durationMs = Date.now() - startTime;

    scope.addBreadcrumb({
      type: 'http',
      category: 'response',
      message: `${status} ${method} ${pathname}`,
      level: aborted || ctx.errored || status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
      timestamp: Date.now(),
      data: { status, duration_ms: durationMs, ...(aborted ? { aborted: true } : {}) },
    });

    const events: SpanEvent[] = breadcrumbsToEvents(scope);
    const spanStatus = aborted || ctx.errored || status >= 500 ? 'error' : 'ok';

    client.finishSpan(spanId, spanStatus, {
      extraAttributes: {
        'http.status_code': status,
        'duration_ms': durationMs,
        ...(aborted ? { 'http.request.aborted': true } : {}),
      },
      events,
    });
  }

  return new Elysia({ name: '@logtide/elysia/next' })
    .request(({ request }) => {
      const client = hub.getClient();
      if (!client) return;

      // Extract trace context
      const traceparent = request.headers.get('traceparent');
      let traceId: string;
      let parentSpanId: string | undefined;

      if (traceparent) {
        const ctx = parseTraceparent(traceparent);
        if (ctx) {
          traceId = ctx.traceId;
          parentSpanId = ctx.parentSpanId;
        } else {
          traceId = generateTraceId();
        }
      } else {
        traceId = generateTraceId();
      }

      const scope = client.createScope(traceId);
      const url = new URL(request.url);
      const method = request.method;
      const pathname = url.pathname;

      // Collect start-time attributes
      const userAgent = request.headers.get('user-agent');
      const forwardedFor = request.headers.get('x-forwarded-for');
      const queryString = url.search;

      const startAttributes: Record<string, string | number | boolean | undefined> = {
        'http.method': method,
        'http.url': request.url,
        'http.target': pathname,
      };
      if (userAgent) {
        startAttributes['http.user_agent'] = userAgent;
      }
      if (forwardedFor) {
        startAttributes['net.peer.ip'] = forwardedFor;
      }
      if (queryString) {
        startAttributes['http.query_string'] = queryString;
      }

      const span = client.startSpan({
        name: `${method} ${pathname}`,
        traceId,
        parentSpanId,
        attributes: startAttributes,
      });

      scope.spanId = span.spanId;

      // Capture startTime BEFORE adding the breadcrumb
      const startTime = Date.now();

      scope.addBreadcrumb({
        type: 'http',
        category: 'request',
        message: `${method} ${pathname}`,
        timestamp: Date.now(),
        data: {
          method,
          url: request.url,
          ...(userAgent ? { userAgent } : {}),
        },
      });

      const ctx: ActiveSpan = {
        spanId: span.spanId,
        scope,
        traceId,
        startTime,
        finalized: false,
        errored: false,
      };
      ctx.abortHandler = () => finalizeRequest(request, 499, true);

      spanMap.set(request, ctx);
      request.signal.addEventListener('abort', ctx.abortHandler, { once: true });
      if (request.signal.aborted) ctx.abortHandler();
    })
    .afterHandle(({ request, set }) => {
      const ctx = spanMap.get(request);
      if (!ctx) return;

      set.headers.traceparent = createTraceparent(ctx.traceId, ctx.spanId, true);
    })
    .mapResponse(({ request, set }) => {
      const ctx = spanMap.get(request);
      if (!ctx) return;

      // Early returns from request hooks skip afterHandle but pass through mapResponse.
      set.headers.traceparent = createTraceparent(ctx.traceId, ctx.spanId, true);
    })
    .error(({ request, error, set }) => {
      const client = hub.getClient();
      const ctx = spanMap.get(request);
      if (!client) return;

      if (ctx) {
        ctx.errored = true;
        set.headers.traceparent = createTraceparent(ctx.traceId, ctx.spanId, true);

        client.captureError(error, {
          'http.url': request.url,
          'http.method': request.method,
        }, ctx.scope);
      } else {
        client.captureError(error, {
          'http.url': request.url,
          'http.method': request.method,
        });
      }
    })
    .afterResponse(({ request, responseValue, set }) => {
      const status = statusFrom(set.status) ?? statusFrom(responseValue) ?? 200;
      finalizeRequest(request, status);
    })
    .as('global');
}
