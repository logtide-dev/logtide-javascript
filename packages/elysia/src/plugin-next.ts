import type { ServerSpan } from '@logtide/core';
import { hub, startServerSpan } from '@logtide/core';
import Elysia, { ElysiaError, ElysiaStatus, HTTPError } from 'elysia-next';
import { initializeLogtideElysia, type LogtideElysiaOptions } from './shared';

export type { LogtideElysiaOptions } from './shared';

/**
 * Status of a response Elysia produced deliberately — `status()`, the built-in
 * errors (`NotFound`, `ParseError`, `ValidationError`), a tagged `HTTPError`,
 * or a raw `Response` — and `undefined` for anything else.
 *
 * A plain application error is not controlled even when it carries a `status`
 * field: HTTP and database clients routinely attach one, and treating those as
 * deliberate would drop real failures from telemetry.
 *
 * Branding is checked structurally as well as by `instanceof`, because a
 * consumer with two Elysia copies in its tree has classes that fail identity
 * checks against the ones bundled here.
 */
function controlledStatus(error: unknown): number | undefined {
  if (error instanceof Response) return error.status;
  if (typeof error !== 'object' || error === null) return undefined;

  const controlled =
    error instanceof ElysiaStatus ||
    error instanceof ElysiaError ||
    error instanceof HTTPError ||
    typeof (error as { problemType?: unknown }).problemType === 'string' ||
    error.constructor?.name === 'ElysiaStatus';
  if (!controlled) return undefined;

  const { status } = error as { status?: unknown };
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function expectedClientStatus(error: unknown): number | undefined {
  const status = controlledStatus(error);
  return status !== undefined && status >= 400 && status < 500 ? status : undefined;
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
  initializeLogtideElysia(options);

  type ActiveSpan = {
    handle: ServerSpan;
    finalized: boolean;
    errored: boolean;
    error?: unknown;
    route?: string;
    abortHandler?: () => void;
  };

  const spanMap = new WeakMap<Request, ActiveSpan>();

  function finalizeRequest(request: Request, status: number, aborted = false) {
    const ctx = spanMap.get(request);
    if (!ctx || ctx.finalized) return;

    ctx.finalized = true;

    // Telemetry is best-effort. A throw here would escape into the request
    // pipeline and turn a delivered response into a failed request.
    try {
      if (ctx.abortHandler) {
        request.signal.removeEventListener('abort', ctx.abortHandler);
      }

      ctx.handle.finish({
        status,
        route: ctx.route,
        aborted,
        // an error was seen but the response may still be a 4xx the app chose
        error: ctx.errored ? (ctx.error ?? new Error(`HTTP ${status}`)) : undefined,
      });
    } catch {
      // Swallowed: the span is already marked finalized, so nothing retries.
    }
  }

  function startRequest(request: Request) {
    // Telemetry is best-effort. A throw here runs before the handler does, so
    // it would fail the request outright rather than leaving it untraced.
    try {
      beginSpan(request);
    } catch {
      // Swallowed: the request proceeds without a span.
    }
  }

  function beginSpan(request: Request) {
    if (spanMap.has(request)) return;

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

    const ctx: ActiveSpan = { handle, finalized: false, errored: false };
    ctx.abortHandler = () => finalizeRequest(request, 499, true);

    spanMap.set(request, ctx);
    request.signal.addEventListener('abort', ctx.abortHandler, { once: true });
    if (request.signal.aborted) ctx.abortHandler();
  }

  return new Elysia({ name: '@logtide/elysia/next' })
    // A handler ran, so a route matched: static routes have no `route`, but
    // their path is the template.
    .afterHandle((context: { request: Request; route?: string | null; path?: string }) => {
      const ctx = spanMap.get(context.request);
      if (ctx) ctx.route = context.route ?? context.path;
    })
    // Responses that skip afterHandle (status() results, early returns) end
    // here. A static route reports no `route`, and its path is only a template
    // when something matched: 404 and 405 mean nothing did.
    .afterResponse((context: { request: Request; route?: string | null; path?: string; set?: { status?: unknown } }) => {
      const ctx = spanMap.get(context.request);
      if (!ctx || ctx.route) return;
      const status = typeof context.set?.status === 'number' ? context.set.status : undefined;
      ctx.route = context.route ?? (status === 404 || status === 405 ? undefined : context.path);
    })
    .error((context: { request: Request; error: unknown; route?: string | null; path?: string }) => {
      const { request, error } = context;
      const client = hub.getClient();
      const ctx = spanMap.get(request);
      if (!client || !ctx || ctx.finalized || isExpectedClientStatus(error)) return;

      // Dynamic routes report their template; a static route's path is its
      // template, unless nothing matched at all.
      ctx.route ??= context.route ?? (controlledStatus(error) === 404 ? undefined : context.path);
      ctx.errored = true;
      ctx.error = error;
      ctx.handle.recordException(error);
      client.captureError(error, {
        'http.url': request.url,
        'http.method': request.method,
      }, ctx.handle.scope);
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
          ? withTraceparent(response, ctx.handle.traceparent)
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
          ctx.error = error;
          ctx.handle.recordException(error);
          hub.getClient()?.captureError(error, {
            'http.url': request.url,
            'http.method': request.method,
          }, ctx.handle.scope);
        }
        finalizeRequest(request, 500);
        throw error;
      }
    })
    .as('global');
}
