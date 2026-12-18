import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { request as httpRequest } from 'http';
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

describe('@logtide/fastify tracing contract', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;
  let app: FastifyInstance;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });
  afterEach(async () => {
    await hub.close();
    if (app) await app.close();
  });

  async function build(rate?: number) {
    app = Fastify();
    await app.register(logtide, { dsn: 'https://lp_key@api.logtide.dev/proj', service: 'x', transport, tracesSampleRate: rate });
    return app;
  }

  it('names the span with the route template including the plugin prefix', async () => {
    const a = await build();
    await a.register(async (inst) => {
      inst.get('/items/:id', async () => 'ok');
    }, { prefix: '/api/v1' });
    a.get('/users/:id', async () => 'ok');
    await a.inject({ url: '/api/v1/items/9?x=1' });
    await a.inject({ url: '/users/5' });
    expect(transport.spans.map((s) => s.name)).toEqual(['GET /api/v1/items/:id', 'GET /users/:id']);
    expect(transport.spans[0].kind).toBe('server');
    expect(transport.spans[0].attributes['http.route']).toBe('/api/v1/items/:id');
    expect(transport.spans[0].attributes['http.query_string']).toBe('?x=1');
  });

  it('uses just the method for an unmatched route, never the raw path', async () => {
    const a = await build();
    const res = await a.inject({ url: '/missing/123' });
    expect(res.statusCode).toBe(404);
    expect(transport.spans[0].name).toBe('GET');
    expect(transport.spans[0].attributes['http.target']).toBe('/missing/123');
  });

  it('records handler errors as exception events with ERROR status and message', async () => {
    const a = await build();
    a.get('/boom', async () => { throw new TypeError('bad thing'); });
    const res = await a.inject({ url: '/boom' });
    expect(res.statusCode).toBe(500);
    const s = transport.spans[0];
    expect(s.status).toBe('error');
    expect(s.statusMessage).toBe('bad thing');
    const ev = s.events!.find((e) => e.name === 'exception')!;
    expect(ev.attributes).toMatchObject({ 'exception.type': 'TypeError', 'exception.message': 'bad thing' });
    expect(s.name).toBe('GET /boom');
  });

  it('parents on a valid traceparent, keeps tracestate, answers with the span id', async () => {
    const a = await build();
    a.get('/a', async () => 'ok');
    const res = await a.inject({ url: '/a', headers: { traceparent: `00-${T}-${P}-01`, tracestate: 'v=1' } });
    const s = transport.spans[0];
    expect(s).toMatchObject({ traceId: T, parentSpanId: P, traceState: 'v=1' });
    expect(res.headers.traceparent).toBe(`00-${T}-${s.spanId}-01`);
  });

  it('inbound flag 00 exports nothing and answers with flag 00', async () => {
    const a = await build();
    a.get('/a', async () => 'ok');
    const res = await a.inject({ url: '/a', headers: { traceparent: `00-${T}-${P}-00` } });
    expect(transport.spans).toHaveLength(0);
    expect(res.headers.traceparent).toMatch(new RegExp(`^00-${T}-[0-9a-f]{16}-00$`));
  });

  it('a root has no parent id and an all-zero inbound id is rejected', async () => {
    const a = await build();
    a.get('/a', async () => 'ok');
    await a.inject({ url: '/a' });
    await a.inject({ url: '/a', headers: { traceparent: `00-${T}-${'0'.repeat(16)}-01` } });
    expect(transport.spans.every((s) => s.parentSpanId === undefined)).toBe(true);
  });

  it('finishes the span when the client aborts', async () => {
    const a = await build();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const arrived = new Promise<void>((r) => { reached = r; });
    a.get('/slow', async () => { reached(); await gate; return 'late'; });
    await a.listen({ port: 0, host: '127.0.0.1' });
    const port = (a.server.address() as { port: number }).port;
    const req = httpRequest({ host: '127.0.0.1', port, path: '/slow' });
    req.on('error', () => {});
    req.end();
    await arrived;
    req.destroy();
    await new Promise((r) => setTimeout(r, 150));
    release();
    expect(transport.spans).toHaveLength(1);
    expect(transport.spans[0].attributes['http.request.aborted']).toBe(true);
    expect(transport.spans[0].status).toBe('ok');
    expect(transport.spans[0].attributes['http.status_code']).toBe(499);
    expect(transport.spans[0].name).toBe('GET /slow');
  });

  it('a validation error answered with 400 keeps the exception event but is not an ERROR', async () => {
    const a = await build();
    a.post('/v', { schema: { body: { type: 'object', required: ['id'], properties: { id: { type: 'number' } } } } }, async () => 'ok');
    const res = await a.inject({ method: 'POST', url: '/v', payload: { id: 'x' } });
    expect(res.statusCode).toBe(400);
    expect(transport.spans[0].status).toBe('ok');
    expect(transport.spans[0].events!.some((e) => e.name === 'exception')).toBe(true);
  });

  it('keeps 4xx ok and 5xx error', async () => {
    const a = await build();
    a.get('/four', async (_q, r) => r.code(404).send('x'));
    a.get('/five', async (_q, r) => r.code(503).send('x'));
    await a.inject({ url: '/four' });
    await a.inject({ url: '/five' });
    expect(transport.spans.map((s) => s.status)).toEqual(['ok', 'error']);
  });
});
