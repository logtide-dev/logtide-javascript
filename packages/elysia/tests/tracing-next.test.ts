import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Elysia from 'elysia-next';
import { logtide } from '../src/plugin-next';
import { createMockTransport } from './helpers';

const T = '4bf92f3577b34da6a3ce929d0e0e4736';
const P = '00f067aa0ba902b7';

describe('@logtide/elysia/next tracing contract', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });
  afterEach(async () => { await hub.close(); });

  const plugin = (rate?: number) =>
    logtide({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'x', transport, tracesSampleRate: rate });

  async function settle() { await new Promise((r) => setTimeout(r, 30)); }

  it('names the span with the route template, including group prefixes, and marks it as a server span', async () => {
    const app = new Elysia()
      .use(plugin())
      .get('/users/:id', ({ params }) => params.id)
      .get('/static', () => 'ok')
      .group('/api', (g) => g.get('/items/:id', () => 'x'));
    await app.handle(new Request('http://localhost/users/5?x=1'));
    await app.handle(new Request('http://localhost/static'));
    await app.handle(new Request('http://localhost/api/items/9'));
    await settle();
    expect(transport.spans.map((s) => s.name)).toEqual(['GET /users/:id', 'GET /static', 'GET /api/items/:id']);
    expect(transport.spans[0].kind).toBe('server');
    expect(transport.spans[0].attributes['http.route']).toBe('/users/:id');
    expect(transport.spans[0].attributes['http.query_string']).toBe('?x=1');
    expect(transport.spans[0].attributes['http.target']).toBe('/users/5');
  });

  it('uses just the method for an unmatched route, never the raw path', async () => {
    const app = new Elysia().use(plugin()).get('/a', () => 'a');
    const res = await app.handle(new Request('http://localhost/missing/123'));
    await settle();
    expect(res.status).toBe(404);
    expect(transport.spans[0].name).toBe('GET');
    expect(transport.spans[0].attributes['http.target']).toBe('/missing/123');
  });

  it('records a thrown error as an exception event with ERROR status, and keeps the route name', async () => {
    const app = new Elysia().use(plugin()).get('/boom/:id', () => { throw new RangeError('too far'); });
    const res = await app.handle(new Request('http://localhost/boom/3'));
    await settle();
    expect(res.status).toBe(500);
    const s = transport.spans[0];
    expect(s.name).toBe('GET /boom/:id');
    expect(s.status).toBe('error');
    expect(s.statusMessage).toBe('too far');
    expect(s.events!.find((e) => e.name === 'exception')!.attributes).toMatchObject({
      'exception.type': 'RangeError',
      'exception.message': 'too far',
    });
  });

  it('parents on a valid traceparent, keeps tracestate, answers with the span id and true flag', async () => {
    const app = new Elysia().use(plugin()).get('/a', () => 'ok');
    const res = await app.handle(new Request('http://localhost/a', { headers: { traceparent: `00-${T}-${P}-01`, tracestate: 'v=1' } }));
    await settle();
    const s = transport.spans[0];
    expect(s).toMatchObject({ traceId: T, parentSpanId: P, traceState: 'v=1' });
    expect(res.headers.get('traceparent')).toBe(`00-${T}-${s.spanId}-01`);
  });

  it('inbound flag 00 exports nothing and answers with flag 00 and a real id', async () => {
    const app = new Elysia().use(plugin()).get('/a', () => 'ok');
    const res = await app.handle(new Request('http://localhost/a', { headers: { traceparent: `00-${T}-${P}-00` } }));
    await settle();
    expect(transport.spans).toHaveLength(0);
    expect(res.headers.get('traceparent')).toMatch(new RegExp(`^00-${T}-[0-9a-f]{16}-00$`));
  });

  it('is a root without an inbound traceparent and rejects an all-zero parent id', async () => {
    const app = new Elysia().use(plugin()).get('/a', () => 'ok');
    await app.handle(new Request('http://localhost/a'));
    await app.handle(new Request('http://localhost/a', { headers: { traceparent: `00-${T}-${'0'.repeat(16)}-01` } }));
    await settle();
    expect(transport.spans.every((s) => s.parentSpanId === undefined)).toBe(true);
  });

  it('ends the span when the client aborts', async () => {
    const ac = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const arrived = new Promise<void>((r) => { reached = r; });
    const app = new Elysia().use(plugin()).get('/slow/:id', async () => { reached(); await gate; return 'late'; });
    const pending = app.handle(new Request('http://localhost/slow/1', { signal: ac.signal })).catch(() => {});
    await arrived;
    ac.abort();
    await settle();
    expect(transport.spans).toHaveLength(1);
    expect(transport.spans[0].attributes['http.request.aborted']).toBe(true);
    release();
    await pending;
  });
});
