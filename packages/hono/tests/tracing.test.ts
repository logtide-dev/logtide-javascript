import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { logtide } from '../src/middleware';
import type { InternalLogEntry, Span } from '@logtide/types';

function createMockTransport() {
  return {
    logs: [] as InternalLogEntry[],
    spans: [] as Span[],
    async sendLogs(logs: InternalLogEntry[]) { this.logs.push(...logs); },
    async sendSpans(spans: Span[]) { this.spans.push(...spans); },
    async flush() {},
  };
}

const T = '4bf92f3577b34da6a3ce929d0e0e4736';
const P = '00f067aa0ba902b7';

describe('@logtide/hono tracing contract', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });
  afterEach(async () => { await hub.close(); });

  function app(configure: (a: Hono) => void, rate?: number) {
    const a = new Hono();
    a.use('*', logtide({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'x', transport, tracesSampleRate: rate }));
    configure(a);
    return a;
  }

  it('names the span with the full route template, including mounted apps', async () => {
    const a = app((h) => {
      const sub = new Hono();
      sub.get('/items/:id', (c) => c.text('ok'));
      h.route('/api', sub);
      h.get('/users/:id', (c) => c.text('ok'));
    });
    await a.request('/users/5?x=1');
    await a.request('/api/items/9');
    expect(transport.spans.map((s) => s.name)).toEqual(['GET /users/:id', 'GET /api/items/:id']);
    expect(transport.spans[0].kind).toBe('server');
    expect(transport.spans[0].attributes['http.route']).toBe('/users/:id');
    expect(transport.spans[0].attributes['http.query_string']).toBe('?x=1');
  });

  it('uses just the method when nothing but the middleware matched', async () => {
    const a = app(() => {});
    const res = await a.request('/missing/77');
    expect(res.status).toBe(404);
    expect(transport.spans[0].name).toBe('GET');
    expect(transport.spans[0].attributes['http.target']).toBe('/missing/77');
    expect(transport.spans[0].attributes['http.route']).toBeUndefined();
  });

  it('records an error caught by Hono as an exception event with ERROR status', async () => {
    const a = app((h) => h.get('/boom', () => { throw new RangeError('out of range'); }));
    const res = await a.request('/boom');
    expect(res.status).toBe(500);
    const s = transport.spans[0];
    expect(s.status).toBe('error');
    expect(s.statusMessage).toBe('out of range');
    expect(s.name).toBe('GET /boom');
    const ev = s.events!.find((e) => e.name === 'exception')!;
    expect(ev.attributes).toMatchObject({ 'exception.type': 'RangeError', 'exception.message': 'out of range' });
  });

  it('parents the span on a valid inbound traceparent and keeps tracestate', async () => {
    const a = app((h) => h.get('/a', (c) => c.text('ok')));
    const res = await a.request('/a', { headers: { traceparent: `00-${T}-${P}-01`, tracestate: 'v=1' } });
    const s = transport.spans[0];
    expect(s).toMatchObject({ traceId: T, parentSpanId: P, traceState: 'v=1' });
    expect(res.headers.get('traceparent')).toBe(`00-${T}-${s.spanId}-01`);
  });

  it('inbound flag 00 exports nothing and answers with flag 00 and a real id', async () => {
    const a = app((h) => h.get('/a', (c) => c.text('ok')));
    const res = await a.request('/a', { headers: { traceparent: `00-${T}-${P}-00` } });
    expect(transport.spans).toHaveLength(0);
    expect(res.headers.get('traceparent')).toMatch(new RegExp(`^00-${T}-[0-9a-f]{16}-00$`));
  });

  it('no inbound traceparent: root span, and an all-zero parent is rejected', async () => {
    const a = app((h) => h.get('/a', (c) => c.text('ok')));
    await a.request('/a');
    await a.request('/a', { headers: { traceparent: `00-${T}-${'0'.repeat(16)}-01` } });
    expect(transport.spans.every((s) => s.parentSpanId === undefined)).toBe(true);
    expect(transport.spans[1].traceId).not.toBe(T);
  });

  it('an HTTPException(403) keeps the exception event but is not an ERROR', async () => {
    const { HTTPException } = await import('hono/http-exception');
    const a = app((h) => h.get('/forbidden', () => { throw new HTTPException(403, { message: 'no' }); }));
    const res = await a.request('/forbidden');
    expect(res.status).toBe(403);
    expect(transport.spans[0].status).toBe('ok');
    expect(transport.spans[0].events!.some((e) => e.name === 'exception')).toBe(true);
  });

  it('keeps 4xx ok and 5xx error', async () => {
    const a = app((h) => {
      h.get('/four', (c) => c.text('x', 404));
      h.get('/five', (c) => c.text('x', 503));
    });
    await a.request('/four');
    await a.request('/five');
    expect(transport.spans.map((s) => s.status)).toEqual(['ok', 'error']);
  });
});
