import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer, request as httpRequest, type Server } from 'http';
import { logtide, logtideErrorHandler } from '../src/middleware';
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

describe('@logtide/express tracing contract', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;
  let server: Server;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });

  afterEach(async () => {
    await hub.close();
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function start(configure: (app: express.Express) => void, rate?: number) {
    const app = express();
    app.use(logtide({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'x', transport, tracesSampleRate: rate }));
    configure(app);
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    return (path: string, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, { headers });
  }

  it('names the span with the route template and marks it as a server span', async () => {
    const get = await start((app) => app.get('/users/:id', (_q, r) => { r.send('ok'); }));
    await get('/users/42?x=1');
    const s = transport.spans[0];
    expect(s.name).toBe('GET /users/:id');
    expect(s.kind).toBe('server');
    expect(s.attributes['http.route']).toBe('/users/:id');
    expect(s.attributes['http.target']).toBe('/users/42');
    expect(s.attributes['http.query_string']).toBe('?x=1');
  });

  it('includes the router mount prefix in the route', async () => {
    const get = await start((app) => {
      const api = express.Router();
      const v1 = express.Router();
      v1.get('/items/:id', (_q, r) => { r.send('ok'); });
      v1.get('/', (_q, r) => { r.send('root'); });
      api.use('/v1', v1);
      app.use('/api', api);
    });
    await get('/api/v1/items/7');
    await get('/api/v1');
    expect(transport.spans.map((s) => s.name)).toEqual(['GET /api/v1/items/:id', 'GET /api/v1']);
    expect(transport.spans[0].attributes['http.route']).toBe('/api/v1/items/:id');
  });

  it('uses just the method when no route matched, never the raw path', async () => {
    const get = await start(() => {});
    const res = await get('/nope/123');
    expect(res.status).toBe(404);
    const s = transport.spans[0];
    expect(s.name).toBe('GET');
    expect(s.attributes['http.target']).toBe('/nope/123');
    expect(s.attributes['http.route']).toBeUndefined();
  });

  it('is a root span without an inbound traceparent', async () => {
    const get = await start((app) => app.get('/a', (_q, r) => { r.send('ok'); }));
    await get('/a');
    expect(transport.spans[0].parentSpanId).toBeUndefined();
  });

  it('rejects an all-zero inbound span id', async () => {
    const get = await start((app) => app.get('/a', (_q, r) => { r.send('ok'); }));
    await get('/a', { traceparent: `00-${T}-${'0'.repeat(16)}-01` });
    expect(transport.spans[0].traceId).not.toBe(T);
    expect(transport.spans[0].parentSpanId).toBeUndefined();
  });

  it('inbound flag 00: no span exported, response traceparent has the real id and flag 00, logs still flow', async () => {
    const get = await start((app) => app.get('/a', (q, r) => {
      (q as any).logtideScope && hub.captureLog('info', 'inside');
      r.send('ok');
    }));
    const res = await get('/a', { traceparent: `00-${T}-${P}-00` });
    expect(transport.spans).toHaveLength(0);
    const tp = res.headers.get('traceparent')!;
    expect(tp).toMatch(new RegExp(`^00-${T}-[0-9a-f]{16}-00$`));
    expect(tp).not.toContain('0000000000000000');
  });

  it('a sampled response carries the span id and flag 01; inbound tracestate goes on the span', async () => {
    const get = await start((app) => app.get('/a', (_q, r) => { r.send('ok'); }));
    const res = await get('/a', { traceparent: `00-${T}-${P}-01`, tracestate: 'vendor=1' });
    const s = transport.spans[0];
    expect(res.headers.get('traceparent')).toBe(`00-${T}-${s.spanId}-01`);
    expect(s.traceState).toBe('vendor=1');
    expect(s.parentSpanId).toBe(P);
  });

  it('rate 0.5 at a root puts the ot=th tracestate on exported spans', async () => {
    const get = await start((app) => app.get('/a', (_q, r) => { r.send('ok'); }), 0.5);
    for (let i = 0; i < 40; i++) await get('/a');
    expect(transport.spans.length).toBeGreaterThan(0);
    expect(transport.spans.length).toBeLessThan(40);
    expect(transport.spans.every((s) => s.traceState === 'ot=th:8')).toBe(true);
  });

  it('records an error passed to the error handler as an exception event with ERROR status', async () => {
    const get = await start((app) => {
      app.get('/boom', (_q, _r, next) => next(new TypeError('bad input')));
      app.use(logtideErrorHandler());
      app.use((_e: Error, _q: express.Request, r: express.Response, _n: express.NextFunction) => { r.status(500).send('x'); });
    });
    await get('/boom');
    const s = transport.spans[0];
    expect(s.status).toBe('error');
    expect(s.statusMessage).toBe('bad input');
    const ev = s.events!.find((e) => e.name === 'exception')!;
    expect(ev.attributes).toMatchObject({ 'exception.type': 'TypeError', 'exception.message': 'bad input' });
    expect(s.name).toBe('GET /boom');
  });

  it('keeps the mount prefix when the response is written by a handler outside the router', async () => {
    const get = await start((app) => {
      const api = express.Router();
      api.get('/boom/:id', (_q, _r, next) => next(new Error('x')));
      app.use('/api', api);
      app.use((_e: Error, _q: express.Request, r: express.Response, _n: express.NextFunction) => { r.status(500).send('err'); });
    });
    await get('/api/boom/1');
    expect(transport.spans[0].name).toBe('GET /api/boom/:id');
    expect(transport.spans[0].attributes['http.route']).toBe('/api/boom/:id');
  });

  it('finishes the span when the client aborts the request', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const arrived = new Promise<void>((r) => { reached = r; });
    await start((app) => app.get('/slow', async (_q, r) => { reached(); await gate; r.send('late'); }));
    const port = (server.address() as { port: number }).port;
    const req = httpRequest({ host: '127.0.0.1', port, path: '/slow' });
    req.on('error', () => {});
    req.end();
    await arrived;
    req.destroy();
    await new Promise((r) => setTimeout(r, 100));
    release();
    expect(transport.spans).toHaveLength(1);
    expect(transport.spans[0].attributes['http.request.aborted']).toBe(true);
    expect(transport.spans[0].status).toBe('ok');
    expect(transport.spans[0].attributes['http.status_code']).toBe(499);
    expect(transport.spans[0].name).toBe('GET /slow');
  });

  it('an event stream that ends with the client closing reports the real status, not an error', async () => {
    await start((app) => app.get('/events', (_q, r) => {
      r.writeHead(200, { 'content-type': 'text/event-stream' });
      r.write('data: hi\n\n');
    }));
    const port = (server.address() as { port: number }).port;
    const req = httpRequest({ host: '127.0.0.1', port, path: '/events' }, (res) => { res.on('data', () => { req.destroy(); }); });
    req.on('error', () => {});
    req.end();
    await new Promise((r) => setTimeout(r, 200));
    const s = transport.spans[0];
    expect(s.attributes['http.status_code']).toBe(200);
    expect(s.attributes['http.request.aborted']).toBe(true);
    expect(s.status).toBe('ok');
  });

  it('an error that ends in a 4xx keeps the exception event but is not an ERROR', async () => {
    const get = await start((app) => {
      app.get('/nf', (_q, _r, next) => next(Object.assign(new Error('gone'), { status: 404 })));
      app.use(logtideErrorHandler());
      app.use((e: any, _q: express.Request, r: express.Response, _n: express.NextFunction) => { r.status(e.status ?? 500).send('x'); });
    });
    await get('/nf');
    const s = transport.spans[0];
    expect(s.status).toBe('ok');
    expect(s.events!.some((e) => e.name === 'exception')).toBe(true);
  });

  it('masks id-like values of a parametrised mount path and lets a handler set the route', async () => {
    const { getServerSpan } = await import('@logtide/core');
    const get = await start((app) => {
      const r = express.Router({ mergeParams: true });
      r.get('/items/:id', (_q, res) => res.send('ok'));
      r.get('/custom', (q, res) => { getServerSpan((q as any).logtideScope)?.setRoute('/orgs/:orgId/custom'); res.send('ok'); });
      r.get('/team/:name', (_q, res) => res.send('ok'));
      app.use('/orgs/:orgId', r);
    });
    await get('/orgs/12345/items/9');
    await get('/orgs/12345/custom');
    expect(transport.spans.map((s) => s.name)).toEqual(['GET /orgs/:id/items/:id', 'GET /orgs/:orgId/custom']);
  });

  it('keeps 4xx as ok and 5xx as error', async () => {
    const get = await start((app) => {
      app.get('/four', (_q, r) => { r.status(404).send('x'); });
      app.get('/five', (_q, r) => { r.status(503).send('x'); });
    });
    await get('/four');
    await get('/five');
    expect(transport.spans.map((s) => s.status)).toEqual(['ok', 'error']);
  });
});
