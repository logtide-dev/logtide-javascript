import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { ClientOptions } from '@logtide/types';
import type { Scope, ServerSpan, ServerSpanOptions, SpanAttributes } from '@logtide/core';
import {
  hub,
  ConsoleIntegration,
  GlobalErrorIntegration,
  startServerSpan,
  captureBody,
} from '@logtide/core';
import fp from 'fastify-plugin';

export interface LogtideFastifyOptions extends ClientOptions, ServerSpanOptions {
  includeRequestBody?: boolean;
  includeResponseBody?: boolean;
  /**
   * Largest captured body kept as is, in characters (default 4096). A longer one
   * is stored as a valid JSON marker `{"_truncated":true,"_size":N,"_preview":"…"}`
   * instead of being cut in the middle.
   */
  maxBodyLength?: number;
  /**
   * Characters of an oversized body kept as `_preview` in that marker (default 512,
   * 0 keeps none). The preview is user data: keep it short.
   */
  bodyPreviewLength?: number;

  includeRequestHeaders?: boolean | string[];
}

declare module 'fastify' {
  interface FastifyRequest {
    logtideScope?: Scope;
    logtideTraceId?: string;
  }
}

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'proxy-authorization',
]);

/** Route template of the matched route, including plugin prefixes. */
function routeTemplate(request: FastifyRequest): string | undefined {
  const route =
    (request as { routeOptions?: { url?: string } }).routeOptions?.url ??
    (request as { routerPath?: string }).routerPath;
  return typeof route === 'string' && route !== '' ? route : undefined;
}

/**
 * Fastify plugin for LogTide — auto request tracing, error capture, breadcrumbs.
 *
 * @example
 * ```ts
 * import Fastify from 'fastify';
 * import { logtide } from '@logtide/fastify';
 *
 * const app = Fastify();
 * await app.register(logtide, { dsn: '...', service: 'my-api' });
 * ```
 */
export const logtide = fp(
  (fastify: FastifyInstance, options: LogtideFastifyOptions, done: (err?: Error) => void) => {
    hub.init({
      service: 'fastify',
      ...options,
      integrations: [
        new ConsoleIntegration(),
        new GlobalErrorIntegration(),
        ...(options.integrations ?? []),
      ],
    });

    // Server span per request, shared by the lifecycle hooks
    const requestSpans = new WeakMap<FastifyRequest, ServerSpan>();

    fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
      const queryIndex = request.url.indexOf('?');
      const handle = startServerSpan({
        method: request.method,
        path: queryIndex >= 0 ? request.url.slice(0, queryIndex) : request.url,
        url: request.url,
        query: queryIndex >= 0 ? request.url.slice(queryIndex) : undefined,
        headers: request.headers,
        clientIp: request.ip,
        ignorePaths: options.ignorePaths,
        trustIncomingTraceContext: options.trustIncomingTraceContext,
      });
      if (!handle) return;

      // Make scope available on the request
      request.logtideScope = handle.scope;
      request.logtideTraceId = handle.traceId;

      // Inject traceparent into response eagerly (headers must be set before response is sent)
      reply.header('traceparent', handle.traceparent);

      requestSpans.set(request, handle);

      // A client that goes away never reaches onResponse; end the span then
      reply.raw.once('close', () => {
        if (handle.finished) return;
        handle.finish({
          status: reply.raw.headersSent ? reply.raw.statusCode : 499,
          aborted: true,
          route: routeTemplate(request),
        });
      });
    });

    // Capture the (already serialized) response payload before it is sent.
    // onSend runs before onResponse, so the captured value is available when
    // the span is finished. No redaction is applied here — gate behind the
    // option and scope to specific routes if payloads are sensitive.
    if (options.includeResponseBody) {
      fastify.addHook('onSend', async (request: FastifyRequest, _reply: FastifyReply, payload: unknown) => {
        try {
          if (typeof payload === 'string') {
            (request as { __logtideResponseBody?: string }).__logtideResponseBody = captureBody(payload, options);
          } else if (Buffer.isBuffer(payload)) {
            (request as { __logtideResponseBody?: string }).__logtideResponseBody = captureBody(payload, options);
          }
        } catch {
          // Ignore capture errors (e.g. streams) — never break the response.
        }
        return payload;
      });
    }

    fastify.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
      const handle = requestSpans.get(request);
      if (!handle) return;

      const extraAttributes: SpanAttributes = {};

      // Opt-in request body capture
      if (options.includeRequestBody && (request as unknown as { body?: unknown }).body != null) {
        try {
          const bodyStr = JSON.stringify((request as unknown as { body?: unknown }).body);
          if (bodyStr && bodyStr !== '{}' && bodyStr !== 'null') {
            extraAttributes['http.request_body'] = captureBody(bodyStr, options)!;
          }
        } catch {
          // Ignore stringification errors for circular structures
        }
      }

      // Opt-in response body capture (populated by the onSend hook above)
      const responseBody = (request as { __logtideResponseBody?: string }).__logtideResponseBody;
      if (responseBody != null && responseBody !== '') {
        extraAttributes['http.response_body'] = responseBody;
      }

      // Opt-in request headers capture
      if (options.includeRequestHeaders) {
        let headersToCapture: Record<string, string>;

        if (Array.isArray(options.includeRequestHeaders)) {
          const specifiedHeaders = options.includeRequestHeaders;
          headersToCapture = {};
          for (const headerName of specifiedHeaders) {
            const val = request.headers[headerName.toLowerCase()];
            if (val !== undefined) {
              headersToCapture[headerName.toLowerCase()] = Array.isArray(val) ? val.join(', ') : val;
            }
          }
        } else {
          headersToCapture = {};
          for (const [key, val] of Object.entries(request.headers)) {
            if (!SENSITIVE_HEADERS.has(key.toLowerCase()) && val !== undefined) {
              headersToCapture[key] = Array.isArray(val) ? val.join(', ') : val;
            }
          }
        }

        const headersStr = JSON.stringify(headersToCapture);
        if (headersStr && headersStr !== '{}') {
          extraAttributes['http.request_headers'] = headersStr.slice(0, 4096);
        }
      }

      handle.finish({
        status: reply.statusCode,
        route: routeTemplate(request),
        attributes: extraAttributes,
        logServerError: true,
      });
    });

    // onError runs before onResponse in Fastify's lifecycle, so only capture
    // the error here — span finishing is handled by onResponse to avoid double-finish.
    fastify.addHook('onError', async (request: FastifyRequest, reply: FastifyReply, error: Error) => {
      const client = hub.getClient();
      const handle = requestSpans.get(request);
      if (!client || !handle) return;

      handle.recordException(error);
      client.captureError(error, {
        'http.method': request.method,
        'http.url': request.url,
        'http.target': request.url.split('?')[0],
      }, request.logtideScope);
    });

    done();
  },
  {
    fastify: '>=4.0.0',
    name: '@logtide/fastify',
  },
);
