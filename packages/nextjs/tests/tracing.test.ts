import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { InternalLogEntry, Span } from '@logtide/types';

const T = '4bf92f3577b34da6a3ce929d0e0e4736';
const P = '00f067aa0ba902b7';

function createMockTransport() {
  return {
    logs: [] as InternalLogEntry[],
    spans: [] as Span[],
    async sendLogs(logs: InternalLogEntry[]) { this.logs.push(...logs); },
    async sendSpans(spans: Span[]) { this.spans.push(...spans); },
    async flush() {},
  };
}

describe('@logtide/nextjs request spans', () => {
  let hub: typeof import('@logtide/core').hub;
  let transport: ReturnType<typeof createMockTransport>;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
    hub.init({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'next-test', transport });
  });
  afterEach(async () => { await hub.close(); });

  const req = (path: string, headers: Record<string, string> = {}) => ({
    headers: new Headers(headers),
    method: 'GET',
    url: `http://localhost:3000${path}`,
  });

  it('names the span with the route passed to finishRequest, never the raw path', async () => {
    const { instrumentRequest, finishRequest } = await import('../src/server/request-handler');
    const r = instrumentRequest(req('/users/42?x=1'))!;
    finishRequest(r.spanId, 200, r.scope, r.startTime, '/users/[id]');
    const s = transport.spans[0];
    expect(s.name).toBe('GET /users/[id]');
    expect(s.kind).toBe('server');
    expect(s.attributes['http.target']).toBe('/users/42');
    expect(s.attributes['http.route']).toBe('/users/[id]');
  });

  it('is just the method when no route is passed', async () => {
    const { instrumentRequest, finishRequest } = await import('../src/server/request-handler');
    const r = instrumentRequest(req('/users/42'))!;
    finishRequest(r.spanId, 200, r.scope, r.startTime);
    expect(transport.spans[0].name).toBe('GET');
  });

  it('parents on a valid traceparent, keeps tracestate, ignores all-zero ids', async () => {
    const { instrumentRequest, finishRequest } = await import('../src/server/request-handler');
    const a = instrumentRequest(req('/a', { traceparent: `00-${T}-${P}-01`, tracestate: 'v=1' }))!;
    const b = instrumentRequest(req('/b', { traceparent: `00-${T}-${'0'.repeat(16)}-01` }))!;
    finishRequest(a.spanId, 200, a.scope, a.startTime);
    finishRequest(b.spanId, 200, b.scope, b.startTime);
    expect(transport.spans[0]).toMatchObject({ traceId: T, parentSpanId: P, traceState: 'v=1' });
    expect(transport.spans[1].parentSpanId).toBeUndefined();
    expect(transport.spans[1].traceId).not.toBe(T);
  });

  it('flag 00 means the span is not exported and the scope says so', async () => {
    const { instrumentRequest, finishRequest } = await import('../src/server/request-handler');
    const r = instrumentRequest(req('/a', { traceparent: `00-${T}-${P}-00` }))!;
    expect(r.scope.sampled).toBe(false);
    expect(r.spanId).not.toBe('0'.repeat(16));
    finishRequest(r.spanId, 200, r.scope, r.startTime);
    expect(transport.spans).toHaveLength(0);
  });

  it('records an error passed through the options as an exception event', async () => {
    const { instrumentRequest, finishRequest } = await import('../src/server/request-handler');
    const r = instrumentRequest(req('/a'))!;
    finishRequest(r.spanId, 500, r.scope, r.startTime, '/a', { error: new Error('render failed') });
    const s = transport.spans[0];
    expect(s).toMatchObject({ status: 'error', statusMessage: 'render failed' });
    expect(s.events!.some((e) => e.name === 'exception')).toBe(true);
  });
});

describe('registerLogtide', () => {
  let hub: typeof import('@logtide/core').hub;
  beforeEach(async () => { hub = (await import('@logtide/core')).hub; await hub.close(); });
  afterEach(async () => { await hub.close(); delete process.env.NEXT_RUNTIME; });

  it('initialises the client and does not touch OpenTelemetry unless tracing is asked for', async () => {
    const { registerLogtide } = await import('../src/server/index');
    await registerLogtide({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'next-test' });
    expect(hub.getClient()).not.toBeNull();
  });

  it('tracing: true on the Node.js runtime sets up the OpenTelemetry preset', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    const calls: any[] = [];
    const { registerLogtide } = await import('../src/server/index');
    await registerLogtide(
      { dsn: 'https://lp_key@api.logtide.dev/proj', service: 'next-test', environment: 'prod', release: '1', tracesSampleRate: 0.5, tracing: true },
      { loadPreset: async () => ({ configureTracing: (o: any) => { calls.push(o); return { shutdown: async () => {} }; } }) } as any,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ service: 'next-test', environment: 'prod', release: '1', tracesSampleRate: 0.5, dsn: 'https://lp_key@api.logtide.dev/proj' });
  });

  it('tracing: true on the edge runtime does nothing', async () => {
    process.env.NEXT_RUNTIME = 'edge';
    const calls: any[] = [];
    const { registerLogtide } = await import('../src/server/index');
    await registerLogtide(
      { dsn: 'https://lp_key@api.logtide.dev/proj', tracing: true },
      { loadPreset: async () => ({ configureTracing: (o: any) => { calls.push(o); } }) } as any,
    );
    expect(calls).toHaveLength(0);
  });

  it('a missing preset package warns instead of failing startup', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    const { registerLogtide } = await import('../src/server/index');
    await expect(
      registerLogtide(
        { dsn: 'https://lp_key@api.logtide.dev/proj', tracing: true },
        { loadPreset: async () => { throw new Error('Cannot find module'); } } as any,
      ),
    ).resolves.toBeUndefined();
    expect(hub.getClient()).not.toBeNull();
  });
});

describe('@logtide/nextjs instrumentRequest options', () => {
  let hub: typeof import('@logtide/core').hub;
  let transport: ReturnType<typeof createMockTransport>;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
    hub.init({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'next-test', transport });
  });
  afterEach(async () => { await hub.close(); });

  const req = (path: string, headers: Record<string, string> = {}) => ({
    headers: new Headers(headers),
    method: 'GET',
    url: `http://localhost:3000${path}`,
  });

  it('ignorePaths: no span, but the caller still gets a scope', async () => {
    const { instrumentRequest, finishRequest } = await import('../src/server/request-handler');
    const r = instrumentRequest(req('/api/health'), { ignorePaths: ['/api/health'] })!;
    expect(r.scope.traceId).toMatch(/^[0-9a-f]{32}$/);
    finishRequest(r.spanId, 500, r.scope, r.startTime, '/api/health');
    expect(transport.spans).toHaveLength(0);
    expect(transport.logs).toHaveLength(0);
  });

  it('trustIncomingTraceContext: false starts a new trace', async () => {
    const { instrumentRequest, finishRequest } = await import('../src/server/request-handler');
    const r = instrumentRequest(req('/a', { traceparent: `00-${T}-${P}-01` }), { trustIncomingTraceContext: false })!;
    finishRequest(r.spanId, 200, r.scope, r.startTime, '/a');
    expect(transport.spans[0].traceId).not.toBe(T);
  });
});
