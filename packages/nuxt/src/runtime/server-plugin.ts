import {
  hub,
  ConsoleIntegration,
  GlobalErrorIntegration,
  startServerSpan,
} from '@logtide/core';
import type { ServerSpan } from '@logtide/core';
import { getRequestURL, getRequestHeaders, getRequestIP } from 'h3';
import { defineNitroPlugin, useRuntimeConfig } from 'nitropack/runtime';

/**
 * Route template matched by the Nitro router. The page renderer and other
 * catch-alls (`/**`) say nothing about which route it was, so they count as
 * no route.
 */
function routeTemplate(event: { context: Record<string, unknown> }): string | undefined {
  const matched = event.context.matchedRoute as { path?: unknown } | undefined;
  const path = matched?.path;
  if (typeof path !== 'string' || path === '' || /(^|\/)\*+$/.test(path)) return undefined;
  return path;
}

/**
 * Nitro server plugin — hooks into request, afterResponse, and error lifecycle.
 */
export default defineNitroPlugin((nitroApp) => {
  const config = useRuntimeConfig().logtide as {
    dsn?: string;
    apiUrl?: string;
    apiKey?: string;
    service?: string;
    environment?: string;
    release?: string;
    debug?: boolean;
    tracesSampleRate?: number;
  };

  if (!config?.dsn && !config?.apiUrl) return;

  hub.init({
    dsn: config.dsn,
    apiUrl: config.apiUrl,
    apiKey: config.apiKey,
    service: config.service ?? 'nuxt',
    environment: config.environment,
    release: config.release,
    debug: config.debug,
    tracesSampleRate: config.tracesSampleRate,
    integrations: [new ConsoleIntegration(), new GlobalErrorIntegration()],
  });

  const client = hub.getClient();
  if (!client) return;

  const spans = new WeakMap<object, ServerSpan>();

  const finish = (event: Parameters<typeof getRequestURL>[0], aborted: boolean, error?: unknown) => {
    const handle = spans.get(event);
    if (!handle || handle.finished) return;
    handle.finish({
      status: aborted && !event.node.res.headersSent ? 499 : event.node.res.statusCode || 200,
      route: routeTemplate(event),
      aborted,
      error,
    });
  };

  // Track request spans
  nitroApp.hooks.hook('request', (event) => {
    const url = getRequestURL(event);
    const handle = startServerSpan({
      method: event.method ?? 'GET',
      path: url.pathname,
      url: url.href,
      query: url.search || undefined,
      headers: getRequestHeaders(event),
      clientIp: getRequestIP(event) ?? undefined,
    });
    if (!handle) return;

    spans.set(event, handle);

    // Store on event context so other code can reach the request scope
    (event.context as Record<string, unknown>).__logtide = { scope: handle.scope, spanId: handle.spanId };

    // Nitro does not call afterResponse for a response produced from a thrown
    // error, and a client that goes away never reaches it either. The response
    // closing is the last word: end the span then if nothing did.
    event.node.res.once('close', () => {
      finish(event, !event.node.res.writableFinished, (event.context as Record<string, unknown>).__logtideError);
    });
  });

  nitroApp.hooks.hook('afterResponse', (event) => {
    // An error seen by the error hook is recorded on the span and reported as ERROR
    finish(event, false, (event.context as Record<string, unknown>).__logtideError);
  });

  nitroApp.hooks.hook('error', (error, { event }) => {
    const handle = event ? spans.get(event) : undefined;

    if (handle && event) {
      (event.context as Record<string, unknown>).__logtideError = error;
      handle.recordException(error);
      client.captureError(error, {}, handle.scope);
    } else {
      client.captureError(error);
    }
  });
});

