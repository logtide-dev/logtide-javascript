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
import Elysia from 'elysia-next';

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

function expectedClientStatus(error: unknown): number | undefined {
  if (error instanceof Response) {
    return error.status >= 400 && error.status < 500 ? error.status : undefined;
  }

  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return undefined;
  }

  const { status } = error as { status: unknown };
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500
    ? status
    : undefined;
}

function isExpectedClientStatus(error: unknown): boolean {
  return expectedClientStatus(error) !== undefined;
}

function isWebSocketUpgrade(request: Request): boolean {
  return request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket';
}

function withTraceparent(response: Response, traceparent: string): Response {
  try {
    response.headers.set('traceparent', traceparent);
    return response;
  } catch {
    if (response.status < 200 || response.status > 599) return response;

    const headers = new Headers(response.headers);
    headers.set('traceparent', traceparent);

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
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
    method: string;
    pathname: string;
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

    const { scope, spanId, startTime, method, pathname } = ctx;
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

  function startRequest(request: Request) {
    if (spanMap.has(request)) return;

    const client = hub.getClient();
    if (!client) return;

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
    const userAgent = request.headers.get('user-agent');
    const forwardedFor = request.headers.get('x-forwarded-for');
    const queryString = url.search;

    const startAttributes: Record<string, string | number | boolean | undefined> = {
      'http.method': method,
      'http.url': request.url,
      'http.target': pathname,
    };
    if (userAgent) startAttributes['http.user_agent'] = userAgent;
    if (forwardedFor) startAttributes['net.peer.ip'] = forwardedFor;
    if (queryString) startAttributes['http.query_string'] = queryString;

    const span = client.startSpan({
      name: `${method} ${pathname}`,
      traceId,
      parentSpanId,
      attributes: startAttributes,
    });
    scope.spanId = span.spanId;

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
      method,
      pathname,
      finalized: false,
      errored: false,
    };
    ctx.abortHandler = () => finalizeRequest(request, 499, true);

    spanMap.set(request, ctx);
    request.signal.addEventListener('abort', ctx.abortHandler, { once: true });
    if (request.signal.aborted) ctx.abortHandler();
  }

  return new Elysia({ name: '@logtide/elysia/next' })
    .error(({ request, error }) => {
      const client = hub.getClient();
      const ctx = spanMap.get(request);
      if (!client || !ctx || ctx.finalized || isExpectedClientStatus(error)) return;

      if (ctx) {
        ctx.errored = true;
        client.captureError(error, {
          'http.url': request.url,
          'http.method': request.method,
        }, ctx.scope);
      }
    })
    .wrap((next) => async (request, ...args) => {
      startRequest(request);

      try {
        const response = await next(request, ...args) as Response | undefined;
        const ctx = spanMap.get(request);

        if (response === undefined) {
          if (isWebSocketUpgrade(request)) {
            finalizeRequest(request, 101);
          } else if (ctx) {
            ctx.errored = true;
            finalizeRequest(request, 500);
          }
          return response as unknown as Response;
        }

        const tracedResponse = ctx
          ? withTraceparent(response, createTraceparent(ctx.traceId, ctx.spanId, true))
          : response;
        finalizeRequest(request, response.status);
        return tracedResponse;
      } catch (error) {
        const clientStatus = expectedClientStatus(error);
        const ctx = spanMap.get(request);
        if (clientStatus !== undefined) {
          finalizeRequest(request, clientStatus);
          throw error;
        }

        if (ctx && !ctx.finalized) {
          ctx.errored = true;
          hub.getClient()?.captureError(error, {
            'http.url': request.url,
            'http.method': request.method,
          }, ctx.scope);
        }
        finalizeRequest(request, 500);
        throw error;
      }
    })
    .as('global');
}
