import { Injectable } from '@angular/core';
import {
  HttpInterceptor,
  HttpRequest,
  HttpHandler,
  HttpEvent,
  HttpErrorResponse,
  HttpResponse,
} from '@angular/common/http';
import { Observable, tap, finalize } from 'rxjs';
import { isBotTracingSuppressed } from '@logtide/browser';
import { hub, generateTraceId, traceHeadersFor, httpClientSpanName } from '@logtide/core';

/**
 * Angular HTTP Interceptor that:
 * 1. Injects `traceparent` header into outgoing requests
 * 2. Records HTTP breadcrumbs
 * 3. Creates a client span per HTTP request (a trace of its own, like the
 *    browser fetch tracing, named `GET host` without path or query)
 * 4. Captures HTTP errors
 */
@Injectable()
export class LogtideHttpInterceptor implements HttpInterceptor {
  intercept(req: HttpRequest<unknown>, next: HttpHandler): Observable<HttpEvent<unknown>> {
    const client = hub.getClient();
    const scope = hub.getScope();

    let clonedReq = req;

    // Start a span for this outgoing request
    let spanId: string | undefined;
    let finished = false;
    const startTime = Date.now();

    // Crawlers get no spans and no traceparent (browser.ignoreBots)
    const traced = !isBotTracingSuppressed();

    if (client) {
      if (traced) {
        const span = client.startSpan({
          name: httpClientSpanName(
            req.method,
            req.urlWithParams,
            typeof location !== 'undefined' ? location.host : undefined,
          ),
          // A long-lived page as one trace would collapse hours of requests into one tree
          traceId: generateTraceId(),
          kind: 'client',
          attributes: {
            'http.method': req.method,
            'http.url': req.urlWithParams,
            'http.target': req.url,
          },
        });

        spanId = span.spanId;

        // Inject traceparent (and tracestate) for this span, with its true sampled flag
        clonedReq = req.clone({
          setHeaders: traceHeadersFor({
            traceId: span.traceId,
            spanId: span.spanId,
            sampled: span.sampled !== false,
            traceState: span.traceState,
          }),
        });
      }

      // Add breadcrumb for the outgoing request
      hub.addBreadcrumb({
        type: 'http',
        category: 'http.request',
        message: `${req.method} ${req.urlWithParams}`,
        timestamp: startTime,
        data: { method: req.method, url: req.urlWithParams },
      });
    }

    return next.handle(clonedReq).pipe(
      tap({
        next: (event: HttpEvent<unknown>) => {
          if (event instanceof HttpResponse) {
            // On success, finish span with status code
            if (client && spanId) {
              const durationMs = Date.now() - startTime;
              finished = true;
              client.finishSpan(spanId, event.status >= 500 ? 'error' : 'ok', {
                extraAttributes: {
                  'http.status_code': event.status,
                  'duration_ms': durationMs,
                },
              });

              hub.addBreadcrumb({
                type: 'http',
                category: 'http.response',
                message: `${req.method} ${req.urlWithParams} → ${event.status}`,
                level: event.status >= 400 ? 'warn' : 'info',
                timestamp: Date.now(),
                data: {
                  method: req.method,
                  url: req.urlWithParams,
                  status: event.status,
                  duration_ms: durationMs,
                },
              });
            }
          }
        },
        error: (error: HttpErrorResponse) => {
          const durationMs = Date.now() - startTime;
          if (client && spanId) {
            finished = true;
            client.finishSpan(spanId, 'error', {
              extraAttributes: {
                'http.status_code': error.status,
                'duration_ms': durationMs,
              },
              exception: error,
            });
          }

          hub.addBreadcrumb({
            type: 'http',
            category: 'http.error',
            message: `${req.method} ${req.urlWithParams} → ${error.status}`,
            level: 'error',
            timestamp: Date.now(),
            data: {
              method: req.method,
              url: req.urlWithParams,
              status: error.status,
              statusText: error.statusText,
              duration_ms: durationMs,
            },
          });

          hub.captureError(error, {
            'http.method': req.method,
            'http.url': req.urlWithParams,
            'http.status_code': error.status,
            'duration_ms': durationMs,
          });
        },
      }),
      // Unsubscribing before a response (navigation, switchMap, takeUntil) must
      // still end the span
      finalize(() => {
        if (client && spanId && !finished) {
          finished = true;
          client.finishSpan(spanId, 'unset', {
            extraAttributes: {
              'http.request.cancelled': true,
              'duration_ms': Date.now() - startTime,
            },
          });
        }
      }),
    );
  }
}
