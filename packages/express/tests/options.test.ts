import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'http';
import { logtide } from '../src/middleware';
import type { LogtideExpressOptions } from '../src/middleware';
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

const T = 'a'.repeat(32);
const P = 'b'.repeat(16);

describe('@logtide/express options', () => {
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
    if (server?.listening) await new Promise<void>((r) => server.close(() => r()));
  });

  async function start(options: Partial<LogtideExpressOptions>, setup: (app: express.Express) => void) {
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use(logtide({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'express-test', transport, ...options }));
    setup(app);
    await new Promise<void>((resolve) => {
      server = createServer(app);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as { port: number }).port;
    return (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
  }

  describe('ignorePaths', () => {
    it('creates no span and no request log for an ignored path, and keeps the scope', async () => {
      let scopeSeen: unknown;
      const call = await start({ ignorePaths: ['/health', /^\/internal\//] }, (app) => {
        app.get('/health', (req, res) => { scopeSeen = req.logtideScope; res.status(500).send('down'); });
        app.get('/internal/x', (_req, res) => { res.send('x'); });
        app.get('/real', (_req, res) => { res.send('ok'); });
      });

      await call('/health');
      await call('/internal/x');
      expect(transport.spans).toHaveLength(0);
      expect(transport.logs).toHaveLength(0);
      expect(scopeSeen).toBeDefined();

      await call('/real');
      expect(transport.spans).toHaveLength(1);
      expect(transport.spans[0].attributes['http.target']).toBe('/real');
    });

    it('ignores nothing by default', async () => {
      const call = await start({}, (app) => { app.get('/health', (_req, res) => { res.send('ok'); }); });
      await call('/health');
      expect(transport.spans).toHaveLength(1);
    });
  });

  describe('trustIncomingTraceContext', () => {
    const headers = { traceparent: `00-${T}-${P}-01` };

    it('joins the incoming trace by default', async () => {
      const call = await start({}, (app) => { app.get('/a', (_req, res) => { res.send('ok'); }); });
      await call('/a', { headers });
      expect(transport.spans[0]).toMatchObject({ traceId: T, parentSpanId: P });
    });

    it('false starts a new trace', async () => {
      const call = await start({ trustIncomingTraceContext: false }, (app) => { app.get('/a', (_req, res) => { res.send('ok'); }); });
      await call('/a', { headers });
      expect(transport.spans[0].traceId).not.toBe(T);
      expect(transport.spans[0].parentSpanId).toBeUndefined();
    });

    it('a predicate decides per request', async () => {
      const call = await start(
        { trustIncomingTraceContext: (r) => r.header('x-internal') === '1' },
        (app) => { app.get('/a', (_req, res) => { res.send('ok'); }); },
      );
      await call('/a', { headers });
      await call('/a', { headers: { ...headers, 'x-internal': '1' } });
      expect(transport.spans[0].traceId).not.toBe(T);
      expect(transport.spans[1].traceId).toBe(T);
    });
  });

  describe('body capture', () => {
    const post = (call: Awaited<ReturnType<typeof start>>, path: string, body: unknown) =>
      call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    it('keeps a request body under the limit as is', async () => {
      const call = await start({ includeRequestBody: true }, (app) => { app.post('/b', (_req, res) => { res.send('ok'); }); });
      await post(call, '/b', { a: 1 });
      expect(transport.spans[0].attributes['http.request_body']).toBe('{"a":1}');
    });

    it('stores a marker from content-length for an oversized JSON request body, without serializing it', async () => {
      const call = await start({ includeRequestBody: true }, (app) => { app.post('/b', (_req, res) => { res.send('ok'); }); });
      const payload = { blob: 'x'.repeat(10_000) };
      await post(call, '/b', payload);
      const parsed = JSON.parse(transport.spans[0].attributes['http.request_body'] as string);
      expect(parsed).toEqual({ _truncated: true, _size: Buffer.byteLength(JSON.stringify(payload)) });
    });

    it('keeps a preview for an oversized text request body', async () => {
      const call = await start({ includeRequestBody: true }, (app) => { app.post('/t', express.text(), (_req, res) => { res.send('ok'); }); });
      await call('/t', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'z'.repeat(10_000) });
      const parsed = JSON.parse(transport.spans[0].attributes['http.request_body'] as string);
      expect(parsed).toEqual({ _truncated: true, _size: 10_000, _preview: 'z'.repeat(512) });
    });

    it('does not serialize a raw Buffer body as JSON', async () => {
      const call = await start({ includeRequestBody: true }, (app) => {
        app.post('/raw', express.raw({ type: '*/*' }), (_req, res) => { res.send('ok'); });
      });
      await call('/raw', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello' });
      await call('/raw', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'hello' });
      expect(transport.spans[0].attributes['http.request_body']).toBe('hello');
      expect(transport.spans[1].attributes['http.request_body']).toBeUndefined();
    });

    it('does not capture form or multipart request bodies', async () => {
      const call = await start({ includeRequestBody: true }, (app) => {
        app.post('/f', express.urlencoded({ extended: false }), (_req, res) => { res.send('ok'); });
      });
      await call('/f', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' });
      expect(transport.spans[0].attributes['http.request_body']).toBeUndefined();
    });

    it('maxBodyLength and bodyPreviewLength are configurable, 0 drops the preview', async () => {
      const call = await start({ includeRequestBody: true, maxBodyLength: 20, bodyPreviewLength: 0 }, (app) => { app.post('/b', (_req, res) => { res.send('ok'); }); });
      await post(call, '/b', { blob: 'x'.repeat(100) });
      const parsed = JSON.parse(transport.spans[0].attributes['http.request_body'] as string);
      expect(parsed).toEqual({ _truncated: true, _size: JSON.stringify({ blob: 'x'.repeat(100) }).length });
    });

    it('captures a res.json response body with includeResponseBody', async () => {
      const call = await start({ includeResponseBody: true }, (app) => { app.get('/j', (_req, res) => { res.json({ ok: true, n: 1 }); }); });
      await call('/j');
      expect(JSON.parse(transport.spans[0].attributes['http.response_body'] as string)).toEqual({ ok: true, n: 1 });
    });

    it('wraps an oversized response body in the marker', async () => {
      const call = await start({ includeResponseBody: true, maxBodyLength: 50, bodyPreviewLength: 10 }, (app) => {
        app.get('/big', (_req, res) => { res.json({ blob: 'y'.repeat(500) }); });
      });
      await call('/big');
      const parsed = JSON.parse(transport.spans[0].attributes['http.response_body'] as string);
      expect(parsed._truncated).toBe(true);
      expect(parsed._preview).toBe('{"blob":"y');
    });

    it('captures text but not binary responses', async () => {
      const call = await start({ includeResponseBody: true }, (app) => {
        app.get('/t', (_req, res) => { res.send('plain'); });
        app.get('/bin', (_req, res) => { res.type('application/octet-stream').send(Buffer.from('secret')); });
      });
      await call('/t');
      await call('/bin');
      expect(transport.spans[0].attributes['http.response_body']).toBe('plain');
      expect(transport.spans[1].attributes['http.response_body']).toBeUndefined();
    });

    it('does not capture event streams or PDFs sent as a Buffer', async () => {
      const call = await start({ includeResponseBody: true }, (app) => {
        app.get('/sse', (_req, res) => { res.type('text/event-stream').send('data: x\n\n'); });
        app.get('/pdf', (_req, res) => { res.type('application/pdf').send(Buffer.from('%PDF-1.4')); });
        app.get('/vnd', (_req, res) => { res.type('application/vnd.api+json').send(Buffer.from('{"a":1}')); });
      });
      await call('/sse');
      await call('/pdf');
      await call('/vnd');
      expect(transport.spans[0].attributes['http.response_body']).toBeUndefined();
      expect(transport.spans[1].attributes['http.response_body']).toBeUndefined();
      expect(transport.spans[2].attributes['http.response_body']).toBe('{"a":1}');
    });

    it('does not capture responses unless asked', async () => {
      const call = await start({}, (app) => { app.get('/j', (_req, res) => { res.json({ secret: 1 }); }); });
      await call('/j');
      expect(transport.spans[0].attributes['http.response_body']).toBeUndefined();
    });

    it('leaves streamed responses alone', async () => {
      const call = await start({ includeResponseBody: true }, (app) => {
        app.get('/s', (_req, res) => { res.type('text/plain'); res.write('a'); res.end('b'); });
      });
      const res = await call('/s');
      expect(await res.text()).toBe('ab');
      expect(transport.spans[0].attributes['http.response_body']).toBeUndefined();
    });
  });

  it('puts the scope user on the span and in logs', async () => {
    const call = await start({}, (app) => {
      app.get('/u', (req, res) => {
        req.logtideScope!.setUser({ id: 'u1', email: 'a@b.c' });
        hub.getClient()!.captureLog('info', 'inside', undefined, req.logtideScope);
        res.send('ok');
      });
    });
    await call('/u');
    expect(transport.spans[0].attributes).toMatchObject({ 'enduser.id': 'u1', 'user.email': 'a@b.c' });
    expect(transport.logs.find((l) => l.message === 'inside')?.metadata?.user).toEqual({ id: 'u1', email: 'a@b.c' });
    expect(transport.logs[0].hostname).toBeTruthy();
  });
});
