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

describe('@logtide/nuxt server plugin tracing contract', () => {
  let hub: typeof import('@logtide/core').hub;
  let transport: ReturnType<typeof createMockTransport>;
  let hooks: Record<string, (...args: any[]) => void>;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
    hooks = {};
    vi.resetModules();
    (globalThis as any).__rc = { logtide: { dsn: 'https://lp_key@api.logtide.dev/proj', service: 'nuxt-test' } };
    const real = await import('@logtide/core');
    // route the plugin's client at the mock transport
    const original = real.hub.init.bind(real.hub);
    vi.spyOn(real.hub, 'init').mockImplementation((o: any) => original({ ...o, transport }));
    const plugin = (await import('../src/runtime/server-plugin')).default as unknown as (n: unknown) => void;
    plugin({ hooks: { hook: (name: string, fn: any) => { hooks[name] = fn; } } });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    delete (globalThis as any).__rc;
    await hub.close();
  });

  function makeEvent(path: string, opts: { headers?: Record<string, string>; matched?: string; status?: number } = {}) {
    const req = new EventEmitter();
    const res: any = Object.assign(new EventEmitter(), { statusCode: opts.status ?? 200, writableFinished: false });
    return {
      method: 'GET',
      url: `http://localhost${path}`,
      headers: opts.headers ?? {},
      node: { req, res },
      context: opts.matched ? { matchedRoute: { path: opts.matched } } : {},
    } as any;
  }

  it('names the span with the matched route template and marks it as a server span', async () => {
    const e = makeEvent('/api/users/42?x=1', { matched: '/api/users/:id' });
    hooks.request(e);
    hooks.afterResponse(e);
    const s = transport.spans[0];
    expect(s).toMatchObject({ name: 'GET /api/users/:id', kind: 'server', status: 'ok' });
    expect(s.attributes['http.route']).toBe('/api/users/:id');
    expect(s.attributes['http.target']).toBe('/api/users/42');
    expect(s.attributes['http.query_string']).toBe('?x=1');
  });

  it('uses just the method for catch-all matches and unmatched requests', async () => {
    const a = makeEvent('/pages/about', { matched: '/**' });
    const b = makeEvent('/nothing');
    hooks.request(a); hooks.afterResponse(a);
    hooks.request(b); hooks.afterResponse(b);
    expect(transport.spans.map((s) => s.name)).toEqual(['GET', 'GET']);
  });

  it('records an error as an exception event with ERROR status, also when afterResponse never fires', async () => {
    const e = makeEvent('/api/x', { matched: '/api/x', status: 500 });
    hooks.request(e);
    hooks.error(new TypeError('bad'), { event: e });
    e.node.res.writableFinished = true;
    e.node.res.emit('close');
    const s = transport.spans[0];
    expect(s).toMatchObject({ status: 'error', statusMessage: 'bad', name: 'GET /api/x' });
    expect(s.attributes['http.status_code']).toBe(500);
    expect(s.events!.find((x) => x.name === 'exception')!.attributes).toMatchObject({ 'exception.type': 'TypeError' });
  });

  it('parents on a valid traceparent and honours flag 00', async () => {
    const yes = makeEvent('/a', { headers: { traceparent: `00-${T}-${P}-01`, tracestate: 'v=1' }, matched: '/a' });
    const no = makeEvent('/b', { headers: { traceparent: `00-${T}-${P}-00` }, matched: '/b' });
    hooks.request(yes); hooks.afterResponse(yes);
    hooks.request(no); hooks.afterResponse(no);
    expect(transport.spans).toHaveLength(1);
    expect(transport.spans[0]).toMatchObject({ traceId: T, parentSpanId: P, traceState: 'v=1' });
  });

  it('treats the empty strings Nuxt puts in unset options as unset', async () => {
    // (the plugin was already set up with a clean config in beforeEach; set up again with Nuxt's shape)
    await hub.close();
    vi.resetModules();
    (globalThis as any).__rc = { logtide: { dsn: 'https://lp_key@api.logtide.dev/proj', service: 'nuxt-test', apiUrl: '', apiKey: '', release: '', debug: '', tracesSampleRate: '' } };
    const real = await import('@logtide/core');
    const original = real.hub.init.bind(real.hub);
    vi.spyOn(real.hub, 'init').mockImplementation((o: any) => original({ ...o, transport }));
    const plugin = (await import('../src/runtime/server-plugin')).default as unknown as (n: unknown) => void;
    plugin({ hooks: { hook: (name: string, fn: any) => { hooks[name] = fn; } } });
    const e = makeEvent('/a', { matched: '/a' });
    hooks.request(e); hooks.afterResponse(e);
    expect(transport.spans).toHaveLength(1);
  });

  it('is a root with no inbound traceparent', async () => {
    const e = makeEvent('/a', { matched: '/a' });
    hooks.request(e); hooks.afterResponse(e);
    expect(transport.spans[0].parentSpanId).toBeUndefined();
  });

  it('ends the span when the connection closes before the response', async () => {
    const e = makeEvent('/slow', { matched: '/slow' });
    hooks.request(e);
    e.node.res.emit('close');
    expect(transport.spans).toHaveLength(1);
    expect(transport.spans[0].attributes['http.request.aborted']).toBe(true);
    hooks.afterResponse(e);
    expect(transport.spans).toHaveLength(1);
  });
});
