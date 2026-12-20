import type { Request, Response, NextFunction } from 'express';
import type { ClientOptions } from '@logtide/types';
import type { Scope, ServerSpanOptions, SpanAttributes } from '@logtide/core';
import {
  hub,
  ConsoleIntegration,
  GlobalErrorIntegration,
  startServerSpan,
  getServerSpan,
  captureRequestBody,
  captureResponseBody,
  joinRoutePath,
  maskIdSegments,
} from '@logtide/core';

export interface LogtideExpressOptions extends ClientOptions, ServerSpanOptions {
  /**
   * Capture the parsed request body. Only JSON (`application/json`, `+json`) and text
   * (`text/*`) content types are captured: a Buffer body is decoded as text, a stream
   * and other content types are skipped. A `content-length` over `maxBodyLength` goes
   * straight to the truncation marker, without serializing the body. No redaction is applied.
   */
  includeRequestBody?: boolean;
  /**
   * Capture the response body of `res.send()` / `res.json()` when its content type
   * is JSON or text (`text/event-stream` excluded). Streamed responses (`res.write`,
   * `pipe`, `sendFile`) and other content types are not captured. No redaction is applied.
   */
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

declare global {
  namespace Express {
    interface Request {
      logtideScope?: Scope;
      logtideTraceId?: string;
    }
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

/** Route template of the matched route, including router mount prefixes. */
function routeTemplate(req: Request): string | undefined {
  const path = req.route?.path as unknown;
  if (typeof path !== 'string') return undefined;
  return joinRoutePath(maskIdSegments(req.baseUrl), path);
}

/**
 * Express middleware for LogTide — auto request tracing, error capture, breadcrumbs.
 *
 * @example
 * ```ts
 * import express from 'express';
 * import { logtide } from '@logtide/express';
 *
 * const app = express();
 * app.use(logtide({ dsn: '...', service: 'my-api' }));
 * ```
 */
export function logtide(options: LogtideExpressOptions) {
  hub.init({
    service: 'express',
    ...options,
    integrations: [
      new ConsoleIntegration(),
      new GlobalErrorIntegration(),
      ...(options.integrations ?? []),
    ],
  });

  return (req: Request, res: Response, next: NextFunction) => {
    const client = hub.getClient();
    if (!client) {
      next();
      return;
    }

    const method = req.method;
    const fullUrl = req.originalUrl || req.url;
    const queryIndex = fullUrl.indexOf('?');
    const pathname = queryIndex >= 0 ? fullUrl.slice(0, queryIndex) : fullUrl;

    const handle = startServerSpan({
      method,
      path: pathname,
      url: fullUrl,
      query: queryIndex >= 0 ? fullUrl.slice(queryIndex) : undefined,
      headers: req.headers,
      clientIp: req.ip,
      ignorePaths: options.ignorePaths,
      trustIncomingTraceContext: options.trustIncomingTraceContext,
    });
    if (!handle) {
      next();
      return;
    }

    // Express resets req.baseUrl when a request leaves a router, so a response
    // written by an error handler would lose the mount prefix. Remember the full
    // template at the moment the route is matched.
    let matchedRoute: string | undefined;
    let currentRoute: unknown = req.route;
    Object.defineProperty(req, 'route', {
      configurable: true,
      enumerable: true,
      get: () => currentRoute,
      set: (value: unknown) => {
        currentRoute = value;
        const path = (value as { path?: unknown } | undefined)?.path;
        if (typeof path === 'string') matchedRoute = joinRoutePath(maskIdSegments(req.baseUrl), path);
      },
    });

    // Make scope available on the request object
    req.logtideScope = handle.scope;
    req.logtideTraceId = handle.traceId;

    // Inject traceparent into response eagerly (headers must be set before response is sent)
    res.setHeader('traceparent', handle.traceparent);

    // res.send() / res.json() hand over the whole body, before any compression
    // layer sees it, so it is read from there. The body is only referenced, never
    // copied, until the response completes and it is known to be JSON or text.
    let responseBody: string | Uint8Array | undefined;
    if (options.includeResponseBody) {
      const originalSend = res.send;
      res.send = function send(this: Response, body?: unknown) {
        if (typeof body === 'string' || body instanceof Uint8Array) responseBody = body;
        return originalSend.call(this, body as never);
      } as Response['send'];
    }

    // Finish the span exactly once: when the response completes, or when the
    // connection closes before it did (client abort).
    const complete = (aborted: boolean) => {
      if (handle.finished) return;
      // An aborted response that had already started keeps its real status (200 for a stream);
      // 499 only when nothing was sent
      const status = aborted && !res.headersSent ? 499 : res.statusCode;

      const extraAttributes: SpanAttributes = {};

      // Opt-in request body capture
      if (options.includeRequestBody) {
        try {
          const captured = captureRequestBody(
            { body: req.body, contentType: req.headers['content-type'], contentLength: req.headers['content-length'] },
            options,
          );
          if (captured) extraAttributes['http.request_body'] = captured;
        } catch {
          // never break the response over a capture error
        }
      }

      // Opt-in response body capture
      if (responseBody !== undefined) {
        try {
          const captured = captureResponseBody(
            {
              body: responseBody,
              contentType: res.getHeader('content-type'),
              contentEncoding: res.getHeader('content-encoding'),
            },
            options,
          );
          if (captured) extraAttributes['http.response_body'] = captured;
        } catch {
          // never break the response over a capture error
        }
      }

      // Opt-in request headers capture
      if (options.includeRequestHeaders) {
        let headersToCapture: Record<string, string>;

        if (Array.isArray(options.includeRequestHeaders)) {
          // Capture only specified headers — no sanitization needed
          const specifiedHeaders = options.includeRequestHeaders;
          headersToCapture = {};
          for (const headerName of specifiedHeaders) {
            const val = req.headers[headerName.toLowerCase()];
            if (val !== undefined) {
              headersToCapture[headerName.toLowerCase()] = Array.isArray(val) ? val.join(', ') : val;
            }
          }
        } else {
          // Capture all headers except sensitive ones
          headersToCapture = {};
          for (const [key, val] of Object.entries(req.headers)) {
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
        status,
        route: matchedRoute ?? routeTemplate(req),
        aborted,
        attributes: extraAttributes,
        logServerError: true,
      });
    };

    res.on('finish', () => complete(false));
    res.on('close', () => complete(!res.writableFinished));

    next();
  };
}

/**
 * Express error-handling middleware for LogTide — captures unhandled errors
 * and associates them with the current request's trace scope.
 *
 * Must be registered AFTER your route handlers with four parameters so
 * Express recognises it as an error handler.
 *
 * @example
 * ```ts
 * app.use(logtideErrorHandler());
 * ```
 */
export function logtideErrorHandler() {
  return (err: Error, req: Request, res: Response, next: NextFunction) => {
    const client = hub.getClient();
    if (client && req.logtideScope) {
      getServerSpan(req.logtideScope)?.recordException(err);
      client.captureError(err, {
        'http.method': req.method,
        'http.url': req.originalUrl || req.url,
        'http.target': req.path || req.url,
      }, req.logtideScope);
    }
    next(err);
  };
}
