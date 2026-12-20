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
 * Nuxt turns every unset option of the module config into an empty string
 * (`tracesSampleRate: ""`, `debug: ""`), which would read as a sample rate of 0.
 * Drop empty strings and values of the wrong type.
 */
function cleanConfig<T extends Record<string, unknown>>(config: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (value === '' || value === null) continue;
    out[key] = value;
  }
  for (const key of ['tracesSampleRate', 'batchSize', 'flushInterval']) {
    if (key in out && typeof out[key] !== 'number') delete out[key];
  }
  if ('debug' in out && typeof out.debug !== 'boolean') delete out.debug;
  if ('trustIncomingTraceContext' in out && typeof out.trustIncomingTraceContext !== 'boolean' && out.trustIncomingTraceContext !== 'ignore-bots') {
    delete out.trustIncomingTraceContext;
  }
  if ('ignorePaths' in out) {
    out.ignorePaths = Array.isArray(out.ignorePaths)
      ? out.ignorePaths.filter((p) => typeof p === 'string')
      : undefined;
  }
  return out as T;
}

/**
 * Nitro server plugin — hooks into request, afterResponse, and error lifecycle.
 */
export default defineNitroPlugin((nitroApp) => {
  const config = cleanConfig((useRuntimeConfig().logtide ?? {}) as Record<string, unknown>) as {
    dsn?: string;
    apiUrl?: string;
    apiKey?: string;
    service?: string;
    environment?: string;
    release?: string;
    debug?: boolean;
    tracesSampleRate?: number;
    batchSize?: number;
    flushInterval?: number;
    hostname?: string;
    ignorePaths?: string[];
    trustIncomingTraceContext?: boolean | 'ignore-bots';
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
    hostname: config.hostname,
    batchSize: config.batchSize,
    flushInterval: config.flushInterval,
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
      ignorePaths: config.ignorePaths,
      trustIncomingTraceContext: config.trustIncomingTraceContext,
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

