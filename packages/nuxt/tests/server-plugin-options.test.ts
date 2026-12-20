import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { InternalLogEntry, Span } from '@logtide/types';

vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: (fn: unknown) => fn,
  useRuntimeConfig: () => (globalThis as any).__rc,
}));

vi.mock('h3', () => ({
  getRequestURL: (event: any) => new URL(event.url),
  getRequestHeaders: (event: any) => event.headers,
  getRequestIP: () => '10.0.0.1',
}));

const T = 'a'.repeat(32);
const P = 'b'.repeat(16);

describe('@logtide/nuxt server plugin options', () => {
  let hub: typeof import('@logtide/core').hub;
  let spans: Span[];
  let logs: InternalLogEntry[];
  let hooks: Record<string, (...args: any[]) => void>;

  async function load(extra: Record<string, unknown>) {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    spans = [];
    logs = [];
    hooks = {};
    const transport = {
      async sendLogs(l: InternalLogEntry[]) { logs.push(...l); },
      async sendSpans(s: Span[]) { spans.push(...s); },
      async flush() {},
    };
    vi.resetModules();
    (globalThis as any).__rc = { logtide: { dsn: 'https://lp_key@api.logtide.dev/proj', service: 'nuxt-test', ...extra } };
    const real = await import('@logtide/core');
    hub = real.hub;
    const original = real.hub.init.bind(real.hub);
    vi.spyOn(real.hub, 'init').mockImplementation((o: any) => original({ ...o, transport }));
    const plugin = (await import('../src/runtime/server-plugin')).default as unknown as (n: unknown) => void;
    plugin({ hooks: { hook: (name: string, fn: any) => { hooks[name] = fn; } } });
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    delete (globalThis as any).__rc;
    await hub?.close();
  });

  const event = (path: string, headers: Record<string, string> = {}) => ({
    method: 'GET',
    url: `http://localhost${path}`,
    headers,
    node: { req: new EventEmitter(), res: Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false }) },
    context: {},
  }) as any;

  it('ignorePaths from the runtime config: no span, no log', async () => {
    await load({ ignorePaths: ['/api/health'] });
    const e = event('/api/health');
    hooks.request(e);
    hooks.afterResponse(e);
    expect(spans).toHaveLength(0);
    expect(logs).toHaveLength(0);

    const real = event('/api/real');
    hooks.request(real);
    hooks.afterResponse(real);
    expect(spans).toHaveLength(1);
  });

  it('trustIncomingTraceContext false starts a new trace; a stray empty string is ignored', async () => {
    await load({ trustIncomingTraceContext: false });
    const e = event('/a', { traceparent: `00-${T}-${P}-01` });
    hooks.request(e);
    hooks.afterResponse(e);
    expect(spans[0].traceId).not.toBe(T);

    await load({ trustIncomingTraceContext: '', ignorePaths: '' });
    const f = event('/a', { traceparent: `00-${T}-${P}-01` });
    hooks.request(f);
    hooks.afterResponse(f);
    expect(spans[0].traceId).toBe(T);
  });

  it("trustIncomingTraceContext 'ignore-bots' survives the runtime config", async () => {
    await load({ trustIncomingTraceContext: 'ignore-bots' });
    const bot = event('/a', { traceparent: `00-${T}-${P}-01`, 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
    hooks.request(bot);
    hooks.afterResponse(bot);
    expect(spans[0].traceId).not.toBe(T);

    const human = event('/a', { traceparent: `00-${T}-${P}-01`, 'user-agent': 'Mozilla/5.0 Firefox/121.0' });
    hooks.request(human);
    hooks.afterResponse(human);
    expect(spans[1].traceId).toBe(T);
  });

  it('hostname from the runtime config is sent with logs', async () => {
    await load({ hostname: 'nuxt-host' });
    hub.getClient()!.captureLog('info', 'x');
    expect(logs[0].hostname).toBe('nuxt-host');
  });
});
