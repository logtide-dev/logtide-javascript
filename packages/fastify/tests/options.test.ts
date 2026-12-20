import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { logtide } from '../src/middleware';
import type { LogtideFastifyOptions } from '../src/middleware';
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

describe('@logtide/fastify options', () => {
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
    await app?.close();
  });

  async function build(options: Partial<LogtideFastifyOptions> = {}) {
    app = Fastify();
    await app.register(logtide, { dsn: 'https://lp_key@api.logtide.dev/proj', service: 'fastify-test', transport, ...options });
    return app;
  }

  describe('ignorePaths', () => {
    it('creates no span and no request log for an ignored path, and keeps the scope', async () => {
      let scope: unknown;
      let traceId: unknown;
      const app = await build({ ignorePaths: ['/health', /^\/internal\//] });
      app.get('/health', async (req, reply) => { scope = req.logtideScope; traceId = req.logtideTraceId; reply.code(500); return 'down'; });
      app.get('/internal/x', async () => 'x');
      app.get('/real', async () => 'ok');

      const res = await app.inject({ url: '/health' });
      await app.inject({ url: '/internal/x' });
      expect(transport.spans).toHaveLength(0);
      expect(transport.logs).toHaveLength(0);
      expect(scope).toBeDefined();
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(res.headers.traceparent).toMatch(/-00$/);

      await app.inject({ url: '/real' });
      expect(transport.spans).toHaveLength(1);
    });

    it('matches the path without the query string', async () => {
      const app = await build({ ignorePaths: ['/health'] });
      app.get('/health', async () => 'ok');
      await app.inject({ url: '/health?probe=1' });
      expect(transport.spans).toHaveLength(0);
    });

    it('ignores nothing by default', async () => {
      const app = await build();
      app.get('/health', async () => 'ok');
      await app.inject({ url: '/health' });
      expect(transport.spans).toHaveLength(1);
    });
  });

  describe('trustIncomingTraceContext', () => {
    const headers = { traceparent: `00-${T}-${P}-01` };

    it('joins the incoming trace by default, starts a new one when false', async () => {
      const app = await build();
      app.get('/a', async () => 'ok');
      await app.inject({ url: '/a', headers });
      expect(transport.spans[0]).toMatchObject({ traceId: T, parentSpanId: P });
      await app.close();
      await hub.close();

      transport = createMockTransport();
      const app2 = await build({ trustIncomingTraceContext: false });
      app2.get('/a', async () => 'ok');
      await app2.inject({ url: '/a', headers });
      expect(transport.spans[0].traceId).not.toBe(T);
      expect(transport.spans[0].parentSpanId).toBeUndefined();
    });

    it('a predicate decides per request', async () => {
      const app = await build({ trustIncomingTraceContext: (r) => r.path === '/trusted' });
      app.get('/trusted', async () => 'ok');
      app.get('/other', async () => 'ok');
      await app.inject({ url: '/trusted', headers });
      await app.inject({ url: '/other', headers });
      expect(transport.spans[0].traceId).toBe(T);
      expect(transport.spans[1].traceId).not.toBe(T);
    });
  });

  describe('body capture', () => {
    it('stores a valid JSON marker for an oversized request body', async () => {
      const app = await build({ includeRequestBody: true });
      app.post('/b', async () => 'ok');
      const payload = { blob: 'x'.repeat(10_000) };
      await app.inject({ method: 'POST', url: '/b', payload });
      const parsed = JSON.parse(transport.spans[0].attributes['http.request_body'] as string);
      expect(parsed._truncated).toBe(true);
      expect(parsed._size).toBe(JSON.stringify(payload).length);
      expect(parsed._preview).toBe(JSON.stringify(payload).slice(0, 512));
    });

    it('stores a valid JSON marker for an oversized response body', async () => {
      const app = await build({ includeResponseBody: true, maxBodyLength: 100, bodyPreviewLength: 8 });
      app.get('/big', async () => ({ blob: 'y'.repeat(1000) }));
      await app.inject({ url: '/big' });
      const parsed = JSON.parse(transport.spans[0].attributes['http.response_body'] as string);
      expect(parsed).toMatchObject({ _truncated: true, _preview: '{"blob":' });
      expect(parsed._size).toBe(JSON.stringify({ blob: 'y'.repeat(1000) }).length);
    });

    it('keeps a body that fits and honours a larger limit', async () => {
      const app = await build({ includeRequestBody: true, maxBodyLength: 20_000 });
      app.post('/b', async () => 'ok');
      const payload = { blob: 'x'.repeat(10_000) };
      await app.inject({ method: 'POST', url: '/b', payload });
      expect(transport.spans[0].attributes['http.request_body']).toBe(JSON.stringify(payload));
    });

    it('bodyPreviewLength 0 leaves the preview out', async () => {
      const app = await build({ includeRequestBody: true, maxBodyLength: 10, bodyPreviewLength: 0 });
      app.post('/b', async () => 'ok');
      await app.inject({ method: 'POST', url: '/b', payload: { blob: 'x'.repeat(50) } });
      const parsed = JSON.parse(transport.spans[0].attributes['http.request_body'] as string);
      expect(Object.keys(parsed).sort()).toEqual(['_size', '_truncated']);
    });
  });

  it('puts the scope user on the span, the hostname on logs', async () => {
    const app = await build();
    app.get('/u', async (req) => {
      req.logtideScope!.setUser({ id: 7, username: 'alice' });
      hub.getClient()!.captureLog('info', 'inside', undefined, req.logtideScope);
      return 'ok';
    });
    await app.inject({ url: '/u' });
    expect(transport.spans[0].attributes).toMatchObject({ 'enduser.id': '7', 'user.name': 'alice' });
    const log = transport.logs.find((l) => l.message === 'inside')!;
    expect(log.metadata?.user).toEqual({ id: 7, username: 'alice' });
    expect(log.hostname).toBeTruthy();
  });
});
