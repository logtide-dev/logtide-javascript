import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { logtide } from '../src/middleware';
import type { LogtideHonoOptions } from '../src/middleware';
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

describe('@logtide/hono options', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });
  afterEach(async () => { await hub.close(); });

  const build = (options: Partial<LogtideHonoOptions> = {}) => {
    const app = new Hono();
    app.use('*', logtide({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'hono-test', transport, ...options }));
    return app;
  };

  it('ignorePaths: no span, no request log, scope still set', async () => {
    let scope: unknown;
    const app = build({ ignorePaths: ['/health', /^\/internal\//] });
    app.get('/health', (c) => { scope = c.get('logtideScope' as never); return c.text('down', 500); });
    app.get('/internal/x', (c) => c.text('x'));
    app.get('/real', (c) => c.text('ok'));

    await app.request('/health');
    await app.request('/internal/x');
    expect(transport.spans).toHaveLength(0);
    expect(transport.logs).toHaveLength(0);
    expect(scope).toBeDefined();

    await app.request('/real');
    expect(transport.spans).toHaveLength(1);
  });

  it('trustIncomingTraceContext: false starts a new trace, a predicate decides per request', async () => {
    const headers = { traceparent: `00-${T}-${P}-01` };
    const a = build({ trustIncomingTraceContext: false });
    a.get('/a', (c) => c.text('ok'));
    await a.request('/a', { headers });
    expect(transport.spans[0].traceId).not.toBe(T);
    expect(transport.spans[0].parentSpanId).toBeUndefined();

    await hub.close();
    transport = createMockTransport();
    const b = build({ trustIncomingTraceContext: (r) => r.path === '/trusted' });
    b.get('/trusted', (c) => c.text('ok'));
    b.get('/other', (c) => c.text('ok'));
    await b.request('/trusted', { headers });
    await b.request('/other', { headers });
    expect(transport.spans[0].traceId).toBe(T);
    expect(transport.spans[1].traceId).not.toBe(T);
  });

  it('copies the scope user to the span', async () => {
    const app = build();
    app.get('/u', (c) => {
      (c.get('logtideScope' as never) as { setUser(u: object): void }).setUser({ id: 'u1', email: 'a@b.c' });
      return c.text('ok');
    });
    await app.request('/u');
    expect(transport.spans[0].attributes).toMatchObject({ 'enduser.id': 'u1', 'user.email': 'a@b.c' });
  });
});
