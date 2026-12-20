import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logtideHandle } from '../src/server/index';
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

describe('@logtide/sveltekit options', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });
  afterEach(async () => { await hub.close(); });

  const handler = (options: object = {}) =>
    logtideHandle({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'x', transport, ...options });

  const ev = (path: string, headers: Record<string, string> = {}) => ({
    request: new Request(`http://localhost${path}`, { headers }),
    url: new URL(`http://localhost${path}`),
    route: { id: path },
    locals: {} as Record<string, unknown>,
  });
  const ok = () => vi.fn().mockResolvedValue(new Response('ok'));

  it('ignorePaths: no span, no request log, locals still carry the scope', async () => {
    const e = ev('/health');
    const res = await handler({ ignorePaths: ['/health'] })({ event: e, resolve: vi.fn().mockResolvedValue(new Response('x', { status: 503 })) });
    expect(res.status).toBe(503);
    expect(transport.spans).toHaveLength(0);
    expect(transport.logs).toHaveLength(0);
    expect(e.locals.__logtideScope).toBeDefined();

    await handler({ ignorePaths: [/^\/_app\//] })({ event: ev('/_app/x.js'), resolve: ok() });
    expect(transport.spans).toHaveLength(0);
    await handler({ ignorePaths: ['/health'] })({ event: ev('/real'), resolve: ok() });
    expect(transport.spans).toHaveLength(1);
  });

  it('trustIncomingTraceContext: false starts a new trace', async () => {
    await handler({ trustIncomingTraceContext: false })({ event: ev('/a', { traceparent: `00-${T}-${P}-01` }), resolve: ok() });
    expect(transport.spans[0].traceId).not.toBe(T);
    expect(transport.spans[0].parentSpanId).toBeUndefined();
  });

  it('a predicate sees headers, method and path', async () => {
    const seen: string[] = [];
    await handler({
      trustIncomingTraceContext: (r: { method: string; path: string; header(n: string): string | undefined }) => {
        seen.push(`${r.method} ${r.path} ${r.header('x-edge')}`);
        return false;
      },
    })({ event: ev('/a', { 'x-edge': 'cdn' }), resolve: ok() });
    expect(seen).toEqual(['GET /a cdn']);
  });

  it('copies the scope user to the span', async () => {
    const e = ev('/u');
    await handler()({
      event: e,
      resolve: vi.fn().mockImplementation(async () => {
        (e.locals.__logtideScope as { setUser(u: object): void }).setUser({ id: 'u1', username: 'alice' });
        return new Response('ok');
      }),
    });
    expect(transport.spans[0].attributes).toMatchObject({ 'enduser.id': 'u1', 'user.name': 'alice' });
  });
});
