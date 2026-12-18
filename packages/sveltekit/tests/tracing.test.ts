import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logtideHandle, logtideHandleError, logtideHandleFetch } from '../src/server/index';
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

describe('@logtide/sveltekit tracing contract', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });
  afterEach(async () => { await hub.close(); });

  const handler = (rate?: number) =>
    logtideHandle({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'x', transport, tracesSampleRate: rate });

  const ev = (path: string, route: string | null, headers: Record<string, string> = {}) => ({
    request: new Request(`http://localhost${path}`, { headers }),
    url: new URL(`http://localhost${path}`),
    route: { id: route },
    locals: {} as Record<string, unknown>,
  });

  it('names the span with the SvelteKit route id and marks it as a server span', async () => {
    const e = ev('/blog/hello-world?page=2', '/blog/[slug]');
    await handler()({ event: e, resolve: vi.fn().mockResolvedValue(new Response('ok')) });
    const s = transport.spans[0];
    expect(s.name).toBe('GET /blog/[slug]');
    expect(s.kind).toBe('server');
    expect(s.attributes['http.route']).toBe('/blog/[slug]');
    expect(s.attributes['http.target']).toBe('/blog/hello-world');
    expect(s.attributes['http.query_string']).toBe('?page=2');
  });

  it('uses just the method when no route matched', async () => {
    const e = ev('/nothing/here', null);
    await handler()({ event: e, resolve: vi.fn().mockResolvedValue(new Response('nf', { status: 404 })) });
    expect(transport.spans[0].name).toBe('GET');
    expect(transport.spans[0].attributes['http.route']).toBeUndefined();
  });

  it('records a thrown error as an exception event with ERROR status', async () => {
    const e = ev('/x', '/x');
    await expect(
      handler()({ event: e, resolve: vi.fn().mockRejectedValue(new TypeError('broken')) }),
    ).rejects.toThrow('broken');
    const s = transport.spans[0];
    expect(s).toMatchObject({ status: 'error', statusMessage: 'broken', name: 'GET /x' });
    expect(s.events!.find((x) => x.name === 'exception')!.attributes).toMatchObject({ 'exception.type': 'TypeError' });
  });

  it('an error SvelteKit turns into a 500 response still lands on the span as an exception', async () => {
    const e = ev('/api/fail', '/api/fail');
    const onError = logtideHandleError();
    const resolve = vi.fn().mockImplementation(async () => {
      onError({ error: new RangeError('handled by kit'), event: e as any, status: 500, message: 'Internal Error' });
      return new Response('Internal Error', { status: 500 });
    });
    await handler()({ event: e, resolve });
    const s = transport.spans[0];
    expect(s).toMatchObject({ status: 'error', statusMessage: 'handled by kit', name: 'GET /api/fail' });
    expect(s.events!.find((x) => x.name === 'exception')!.attributes).toMatchObject({ 'exception.type': 'RangeError' });
  });

  it('parents on a valid traceparent, keeps tracestate, answers with the span id', async () => {
    const e = ev('/x', '/x', { traceparent: `00-${T}-${P}-01`, tracestate: 'v=1' });
    const res = await handler()({ event: e, resolve: vi.fn().mockResolvedValue(new Response('ok')) });
    const s = transport.spans[0];
    expect(s).toMatchObject({ traceId: T, parentSpanId: P, traceState: 'v=1' });
    expect(res.headers.get('traceparent')).toBe(`00-${T}-${s.spanId}-01`);
  });

  it('inbound flag 00 exports nothing and answers with flag 00 and a real id', async () => {
    const e = ev('/x', '/x', { traceparent: `00-${T}-${P}-00` });
    const res = await handler()({ event: e, resolve: vi.fn().mockResolvedValue(new Response('ok')) });
    expect(transport.spans).toHaveLength(0);
    expect(res.headers.get('traceparent')).toMatch(new RegExp(`^00-${T}-[0-9a-f]{16}-00$`));
  });

  it('handleFetch forwards the request span id with the true flag and tracestate, never zeros', async () => {
    const e = ev('/x', '/x', { traceparent: `00-${T}-${P}-00`, tracestate: 'v=1' });
    let seen: Request | undefined;
    const resolve = vi.fn().mockImplementation(async () => {
      const hf = logtideHandleFetch();
      await hf({
        event: e as any,
        request: new Request('http://api.local/data'),
        fetch: (async (r: Request) => { seen = r; return new Response('ok'); }) as any,
      });
      return new Response('ok');
    });
    await handler()({ event: e, resolve });
    expect(seen!.headers.get('traceparent')).toMatch(new RegExp(`^00-${T}-[0-9a-f]{16}-00$`));
    expect(seen!.headers.get('traceparent')).not.toContain('0000000000000000');
    expect(seen!.headers.get('tracestate')).toBe('v=1');
  });

  it('handleFetch sends nothing without a request scope', async () => {
    let seen: Request | undefined;
    await logtideHandleFetch()({
      event: { locals: {} } as any,
      request: new Request('http://api.local/data'),
      fetch: (async (r: Request) => { seen = r; return new Response('ok'); }) as any,
    });
    expect(seen!.headers.get('traceparent')).toBeNull();
  });
});
