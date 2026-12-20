import { hub, Scope, startServerSpan, getServerSpan } from '@logtide/core';
import type { ServerSpanOptions } from '@logtide/core';

/**
 * Start a server span for a request you handle yourself (a custom server, a
 * route handler wrapper, a middleware). Next.js does not start LogTide spans
 * on its own: for automatic request spans set `tracing: true` in
 * `registerLogtide()`, which exports the spans Next.js itself produces.
 *
 * The span is named when it finishes, so pass the route template to
 * `finishRequest`. `options.ignorePaths` and `options.trustIncomingTraceContext`
 * work as in the other server integrations.
 */
export function instrumentRequest(
  request: { headers: Headers; method: string; url: string },
  options: ServerSpanOptions = {},
): { traceId: string; spanId: string; scope: Scope; startTime: number } | null {
  const url = new URL(request.url, 'http://localhost');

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
  if (!handle) return null;

  return { traceId: handle.traceId, spanId: handle.spanId, scope: handle.scope, startTime: handle.startTime };
}

/**
 * Finish the request span and record response metadata.
 *
 * @param route Route template such as `/users/[id]`; becomes `http.route` and the span name (`GET /users/[id]`).
 * @param options.error An error that escaped the request: recorded as an `exception` event, status ERROR.
 */
export function finishRequest(
  spanId: string,
  statusCode: number,
  scope: Scope,
  startTime: number,
  route?: string,
  options?: { error?: unknown; aborted?: boolean },
): void {
  const handle = getServerSpan(scope);
  if (!handle || handle.spanId !== spanId) {
    // A scope that did not come from instrumentRequest: end the bare span
    hub.getClient()?.finishSpan(spanId, statusCode >= 500 ? 'error' : 'ok', {
      extraAttributes: {
        'http.status_code': statusCode,
        duration_ms: Math.round(Date.now() - startTime),
        ...(route ? { 'http.route': route } : {}),
      },
      name: route ? `${route}` : undefined,
    });
    return;
  }

  handle.finish({ status: statusCode, route, error: options?.error, aborted: options?.aborted });
}
