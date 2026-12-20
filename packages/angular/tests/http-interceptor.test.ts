import '@angular/compiler';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { HttpRequest, HttpResponse, HttpErrorResponse, type HttpEvent, type HttpHandler } from '@angular/common/http';
import { Subject, type Observable } from 'rxjs';
import type { InternalLogEntry, Span } from '@logtide/types';
import { LogtideHttpInterceptor } from '../src/http-interceptor';

function createMockTransport() {
  return {
    logs: [] as InternalLogEntry[],
    spans: [] as Span[],
    async sendLogs(logs: InternalLogEntry[]) { this.logs.push(...logs); },
    async sendSpans(spans: Span[]) { this.spans.push(...spans); },
    async flush() {},
  };
}

describe('LogtideHttpInterceptor tracing contract', () => {
  let hub: typeof import('@logtide/core').hub;
  let transport: ReturnType<typeof createMockTransport>;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });
  afterEach(async () => { await hub.close(); });

  const init = (rate = 1) =>
    hub.init({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'ng', transport, tracesSampleRate: rate });

  function run(req: HttpRequest<unknown>) {
    const upstream = new Subject<HttpEvent<unknown>>();
    let sent: HttpRequest<unknown> | undefined;
    const handler: HttpHandler = { handle: (r) => { sent = r; return upstream as Observable<HttpEvent<unknown>>; } };
    const events: HttpEvent<unknown>[] = [];
    const sub = new LogtideHttpInterceptor().intercept(req, handler).subscribe({ next: (e) => events.push(e), error: () => {} });
    return { upstream, sub, sent: () => sent! };
  }

  it('records a client span named with the method and host, without path or query', async () => {
    init();
    const { upstream, sub } = run(new HttpRequest('GET', 'https://api.example.com/users/42?token=abc'));
    upstream.next(new HttpResponse({ status: 200 }));
    upstream.complete();
    sub.unsubscribe();
    const s = transport.spans[0];
    expect(s.name).toBe('GET api.example.com');
    expect(s.kind).toBe('client');
    expect(s.status).toBe('ok');
    expect(s.attributes['http.url']).toBe('https://api.example.com/users/42?token=abc');
    expect(s.attributes['http.status_code']).toBe(200);
  });

  it('starts a fresh trace per request and parents on nothing', async () => {
    init();
    for (let i = 0; i < 2; i++) {
      const { upstream } = run(new HttpRequest('GET', 'https://api.example.com/a'));
      upstream.next(new HttpResponse({ status: 200 }));
    }
    expect(transport.spans[0].traceId).not.toBe(transport.spans[1].traceId);
    expect(transport.spans.every((s) => s.parentSpanId === undefined)).toBe(true);
  });

  it('injects the traceparent of its own span with the true flag', async () => {
    init();
    const { upstream, sent } = run(new HttpRequest('GET', 'https://api.example.com/a'));
    upstream.next(new HttpResponse({ status: 200 }));
    expect(sent().headers.get('traceparent')).toBe(`00-${transport.spans[0].traceId}-${transport.spans[0].spanId}-01`);
  });

  it('an unsampled request sends flag 00 with a real span id and exports nothing', async () => {
    init(0);
    const { upstream, sent } = run(new HttpRequest('GET', 'https://api.example.com/a'));
    upstream.next(new HttpResponse({ status: 200 }));
    expect(sent().headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
    expect(sent().headers.get('traceparent')).not.toContain('0000000000000000');
    expect(transport.spans).toHaveLength(0);
  });

  it('finishes the span as an error with an exception event when the request fails', async () => {
    init();
    const { upstream } = run(new HttpRequest('GET', 'https://api.example.com/a'));
    upstream.error(new HttpErrorResponse({ status: 503, statusText: 'Unavailable', url: 'https://api.example.com/a' }));
    const s = transport.spans[0];
    expect(s.status).toBe('error');
    expect(s.attributes['http.status_code']).toBe(503);
    expect(s.events!.some((e) => e.name === 'exception')).toBe(true);
  });

  it('finishes the span when the caller unsubscribes before the response', async () => {
    init();
    const { sub } = run(new HttpRequest('GET', 'https://api.example.com/slow'));
    expect(transport.spans).toHaveLength(0);
    sub.unsubscribe();
    expect(transport.spans).toHaveLength(1);
    expect(transport.spans[0].attributes['http.request.cancelled']).toBe(true);
    expect(transport.spans[0].status).toBe('unset');
  });
});

describe('LogtideHttpInterceptor and crawlers', () => {
  let hub: typeof import('@logtide/core').hub;

  afterEach(async () => { await hub?.close(); });

  it('sends no traceparent and starts no span once initLogtide found a bot', async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    const transport = createMockTransport();
    const { initLogtide } = await import('@logtide/browser');
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
    try {
      initLogtide({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'ng', transport, browser: { offlineResilience: false } });

      let sent: HttpRequest<unknown> | undefined;
      const upstream = new Subject<HttpEvent<unknown>>();
      const handler: HttpHandler = { handle: (r) => { sent = r; return upstream as Observable<HttpEvent<unknown>>; } };
      new LogtideHttpInterceptor().intercept(new HttpRequest('GET', '/api/x'), handler).subscribe({ error: () => {} });
      upstream.next(new HttpResponse({ status: 200 }));

      expect(sent!.headers.has('traceparent')).toBe(false);
      expect(transport.spans).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
