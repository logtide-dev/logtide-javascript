import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import Elysia, { NotFound, status, t } from 'elysia-next';
import { logtide } from '../src/plugin-next';
import { createMockTransport } from './helpers';

describe('@logtide/elysia/next plugin', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;

  // The first route with a schema loads and compiles the validation machinery
  // lazily (seconds when the machine is busy running other packages' tests).
  // Pay for it once here, with a generous timeout, instead of inside a test.
  beforeAll(async () => {
    await new Elysia()
      .post('/warmup', { body: t.Object({ id: t.Number() }) }, () => 'ok')
      .handle(new Request('http://localhost/warmup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1 }),
      }));
  }, 60_000);

  beforeEach(async () => {
    const core = await import('@logtide/core');
    hub = core.hub;
    await hub.close();
    transport = createMockTransport();
  });

  afterEach(async () => {
    await hub.close();
  });

  it('should create spans for requests', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/hello', () => 'world');

    const res = await app.handle(new Request('http://localhost/hello'));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('world');

    // Elysia should have recorded a span
    expect(transport.spans.length).toBeGreaterThanOrEqual(1);
    const span = transport.spans.find(s => s.name.includes('/hello'));
    expect(span).toBeDefined();
    expect(span!.status).toBe('ok');
  });

  it('should finalize spans for routes registered before the plugin', async () => {
    const app = new Elysia()
      .get('/before-plugin', () => 'ok')
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }));

    const response = await app.handle(new Request('http://localhost/before-plugin'));

    expect(response.status).toBe(200);
    expect(response.headers.get('traceparent')).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
    );
    const spans = transport.spans.filter((span) => String(span.attributes['http.target']).includes('/before-plugin'));
    expect(spans).toHaveLength(1);
    expect(spans[0].status).toBe('ok');
    expect(spans[0].attributes['http.status_code']).toBe(200);
  });

  it('should trace early responses from request hooks registered before the plugin', async () => {
    const app = new Elysia()
      .request(() => status(202, 'accepted'))
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }));

    const response = await app.handle(new Request('http://localhost/pre-plugin-early'));

    expect(response.status).toBe(202);
    expect(response.headers.get('traceparent')).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
    );
    const spans = transport.spans.filter((span) => span.name.includes('/pre-plugin-early'));
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes['http.status_code']).toBe(202);
  });

  it('should extract incoming traceparent', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/traced', () => 'ok');

    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const res = await app.handle(new Request('http://localhost/traced', {
      headers: {
        traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
      },
    }));

    expect(res.status).toBe(200);
    const span = transport.spans.find(s => s.name.includes('/traced'));
    expect(span?.traceId).toBe(traceId);
  });

  it('should trace an early response from a later request hook', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .request(() => status(429, 'rate limited'))
      .get('/limited', () => 'ok');

    const response = await app.handle(new Request('http://localhost/limited'));

    expect(response.status).toBe(429);
    expect(response.headers.get('traceparent')).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
    );
    const span = transport.spans.find(s => s.name.includes('/limited'));
    expect(span?.attributes['http.status_code']).toBe(429);
  });

  it('should capture errors from handlers', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/error', () => {
        throw new Error('elysia boom');
      });

    const res = await app.handle(new Request('http://localhost/error'));
    // Elysia returns 500 for errors
    expect(res.status).toBe(500);

    // Should have captured the error
    expect(transport.logs.length).toBeGreaterThanOrEqual(1);
    const errLog = transport.logs.find(l => l.level === 'error');
    expect(errLog).toBeDefined();
  });

  // ─── Richer traces tests ─────────────────────────────────────────────────────

  it('should set http.status_code attribute on span for 200', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/status-200', () => 'ok');

    await app.handle(new Request('http://localhost/status-200'));

    const span = transport.spans.find(s => s.name.includes('/status-200'));
    expect(span).toBeDefined();
    expect(span!.attributes['http.status_code']).toBe(200);
  });

  it('should read status() response wrappers from the Elysia 2 contract', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/status-wrapper', () => status(404, 'missing'));

    const response = await app.handle(new Request('http://localhost/status-wrapper'));

    expect(response.status).toBe(404);
    const span = transport.spans.find(s => s.name.includes('/status-wrapper'));
    expect(span?.attributes['http.status_code']).toBe(404);
  });

  it('should read status from a Web Response', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/web-response', () => new Response('accepted', { status: 202 }));

    const response = await app.handle(new Request('http://localhost/web-response'));

    expect(response.status).toBe(202);
    const span = transport.spans.find(s => s.name.includes('/web-response'));
    expect(span?.attributes['http.status_code']).toBe(202);
  });

  it.each([
    ['number body', 503],
    ['string body', 'Unauthorized'],
    ['prototype-named string body', 'toString'],
  ])('should not treat a $s as an HTTP status', async (_name, body) => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/status-payload', () => body);

    const response = await app.handle(new Request('http://localhost/status-payload'));

    expect(response.status).toBe(200);
    const span = transport.spans.find(s => s.name.includes('/status-payload'));
    expect(span?.attributes['http.status_code']).toBe(200);
    expect(span?.status).toBe('ok');
  });

  it.each([
    ['return', () => status(401, 'unauthorized')],
    ['throw', () => { throw status(401, 'unauthorized'); }],
  ])('should not report $s status(401) as an error', async (_mode, handler) => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/controlled-401', handler);

    const response = await app.handle(new Request('http://localhost/controlled-401'));

    expect(response.status).toBe(401);
    expect(transport.logs.some(log => log.level === 'error')).toBe(false);
    const span = transport.spans.find(s => s.name.includes('/controlled-401'));
    expect(span?.attributes['http.status_code']).toBe(401);
    expect(span?.status).toBe('ok');
  });

  it('should report a thrown status(503) as an error', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/controlled-503', () => { throw status(503, 'unavailable'); });

    const response = await app.handle(new Request('http://localhost/controlled-503'));

    expect(response.status).toBe(503);
    expect(transport.logs.some(log => log.level === 'error')).toBe(true);
    const span = transport.spans.find(s => s.name.includes('/controlled-503'));
    expect(span?.attributes['http.status_code']).toBe(503);
    expect(span?.status).toBe('error');
  });

  it('should let set.status override a default Web Response status', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/response-override', ({ set }) => {
        set.status = 'Created';
        return new Response('created');
      });

    const response = await app.handle(new Request('http://localhost/response-override'));

    expect(response.status).toBe(201);
    const span = transport.spans.find(s => s.name.includes('/response-override'));
    expect(span?.attributes['http.status_code']).toBe(201);
  });

  it('should finalize from the response produced by later afterHandle hooks', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .afterHandle(() => status(418, 'teapot'))
      .get('/later-after-handle', () => 'ok');

    const response = await app.handle(new Request('http://localhost/later-after-handle'));

    expect(response.status).toBe(418);
    const span = transport.spans.find(s => s.name.includes('/later-after-handle'));
    expect(span?.attributes['http.status_code']).toBe(418);
  });

  it('should normalize named set.status values', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/named-status', ({ set }) => {
        set.status = 'Created';
        return 'created';
      });

    const response = await app.handle(new Request('http://localhost/named-status'));

    expect(response.status).toBe(201);
    const span = transport.spans.find(s => s.name.includes('/named-status'));
    expect(span?.attributes['http.status_code']).toBe(201);
  });

  it('should not report Elysia 2 NotFound errors', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/not-found-error', () => {
        throw new NotFound();
      });

    const response = await app.handle(new Request('http://localhost/not-found-error'));

    expect(response.status).toBe(404);
    expect(response.headers.get('traceparent')).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
    );
    expect(transport.logs.some(log => log.level === 'error')).toBe(false);
    const spans = transport.spans.filter(s => String(s.attributes['http.target']).includes('/not-found-error'));
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes['http.status_code']).toBe(404);
    expect(spans[0].status).toBe('ok');
  });

  it('should not report unmatched routes as errors', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }));

    const response = await app.handle(new Request('http://localhost/missing'));

    expect(response.status).toBe(404);
    expect(transport.logs.some(log => log.level === 'error')).toBe(false);
    const span = transport.spans.find(s => String(s.attributes['http.target']).includes('/missing'));
    expect(span?.attributes['http.status_code']).toBe(404);
    expect(span?.status).toBe('ok');
  });

  it('should not report validation errors as errors', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .post('/validated', { body: t.Object({ id: t.Number() }) }, () => 'ok');

    const response = await app.handle(new Request('http://localhost/validated', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'not-a-number' }),
    }));

    expect(response.status).toBe(422);
    expect(transport.logs.some(log => log.level === 'error')).toBe(false);
    const span = transport.spans.find(s => s.name.includes('/validated'));
    expect(span?.attributes['http.status_code']).toBe(422);
    expect(span?.status).toBe('ok');
  });

  it('should not report unsupported methods as errors', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/get-only', () => 'ok');

    const response = await app.handle(new Request('http://localhost/get-only', { method: 'POST' }));

    expect(response.status).toBe(404);
    expect(transport.logs.some(log => log.level === 'error')).toBe(false);
    const span = transport.spans.find(s => String(s.attributes['http.target']).includes('/get-only'));
    expect(span?.attributes['http.status_code']).toBe(404);
    expect(span?.status).toBe('ok');
  });

  it('should capture application errors that carry an http status field', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/downstream', () => {
        const error = new Error('upstream rejected the token') as Error & { status: number };
        error.status = 403;
        throw error;
      });

    await app.handle(new Request('http://localhost/downstream'));

    const errorLog = transport.logs.find(log => log.level === 'error');
    expect(errorLog).toBeDefined();
    expect(errorLog!.message).toContain('upstream rejected the token');
  });

  it('should not fail the request when span delivery throws', async () => {
    const failingTransport = {
      ...createMockTransport(),
      sendSpans(): Promise<void> { throw new Error('span delivery exploded'); },
    };

    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport: failingTransport,
      }))
      .get('/healthy', () => 'still here');

    const response = await app.handle(new Request('http://localhost/healthy'));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('still here');
  });

  it('should preserve immutable error responses', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/response-error', () => Response.error());

    await expect(app.handle(new Request('http://localhost/response-error'))).resolves.toBeInstanceOf(Response);
  });

  it('should add traceparent to immutable redirect responses', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/redirect', () => Response.redirect('http://localhost/destination', 302));

    const response = await app.handle(new Request('http://localhost/redirect'));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('http://localhost/destination');
    expect(response.headers.get('traceparent')).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
    );
  });

  it('should capture errors thrown by later wrappers', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .wrap((next) => async (request, ...args) => {
        await next(request, ...args);
        throw new Error('wrapper failure');
      })
      .get('/wrapper-error', () => 'ok');

    await expect(app.handle(new Request('http://localhost/wrapper-error'))).rejects.toThrow('wrapper failure');

    expect(transport.logs.some(log => log.level === 'error')).toBe(true);
    const span = transport.spans.find(s => s.name.includes('/wrapper-error'));
    expect(span?.status).toBe('error');
  });

  it('should not report expected client errors thrown by later wrappers', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .wrap((next) => async (request, ...args) => {
        await next(request, ...args);
        throw status(401, 'unauthorized');
      })
      .get('/wrapper-401', () => 'ok');

    await expect(app.handle(new Request('http://localhost/wrapper-401'))).rejects.toBeDefined();

    expect(transport.logs.some(log => log.level === 'error')).toBe(false);
    const span = transport.spans.find(s => s.name.includes('/wrapper-401'));
    expect(span?.attributes['http.status_code']).toBe(401);
    expect(span?.status).toBe('ok');
  });

  it('should capture errors thrown by later afterHandle hooks', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .afterHandle(() => {
        throw new Error('late failure');
      })
      .get('/late-error', () => 'ok');

    const response = await app.handle(new Request('http://localhost/late-error'));

    expect(response.status).toBe(500);
    expect(response.headers.get('traceparent')).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
    );
    const spans = transport.spans.filter(s => s.name.includes('/late-error'));
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes['http.status_code']).toBe(500);
    expect(spans[0].status).toBe('error');
  });

  it('should keep the exception when a later error hook maps the response to a 4xx, without an error status', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .error(() => status(418, 'handled'))
      .get('/mapped-error', () => {
        throw new Error('mapped failure');
      });

    const response = await app.handle(new Request('http://localhost/mapped-error'));

    expect(response.status).toBe(418);
    expect(response.headers.get('traceparent')).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
    );
    const spans = transport.spans.filter(s => s.name.includes('/mapped-error'));
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes['http.status_code']).toBe(418);
    expect(spans[0].status).toBe('ok');
    expect(spans[0].events!.some(e => e.name === 'exception')).toBe(true);
  });

  it('should inject traceparent into the response', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/response-trace', () => 'ok');

    const response = await app.handle(new Request('http://localhost/response-trace'));

    expect(response.headers.get('traceparent')).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
    );
  });

  it('should set http.user_agent when User-Agent header is provided', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/ua', () => 'ok');

    await app.handle(new Request('http://localhost/ua', {
      headers: { 'user-agent': 'TestAgent/1.0' },
    }));

    const span = transport.spans.find(s => s.name.includes('/ua'));
    expect(span).toBeDefined();
    expect(span!.attributes['http.user_agent']).toBe('TestAgent/1.0');
  });

  it('should set duration_ms in span attributes', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/duration', () => 'ok');

    await app.handle(new Request('http://localhost/duration'));

    const span = transport.spans.find(s => s.name.includes('/duration'));
    expect(span).toBeDefined();
    expect(span!.attributes['duration_ms']).toBeGreaterThanOrEqual(0);
    expect(typeof span!.attributes['duration_ms']).toBe('number');
  });

  it('should include breadcrumbs as span events (at least request + response)', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/events', () => 'ok');

    await app.handle(new Request('http://localhost/events'));

    const span = transport.spans.find(s => s.name.includes('/events'));
    expect(span).toBeDefined();
    expect(span!.events).toBeDefined();
    expect(span!.events!.length).toBeGreaterThanOrEqual(2);

    // Should have a request event
    const requestEvent = span!.events!.find(e => e.name.includes('GET /events'));
    expect(requestEvent).toBeDefined();

    // Should also have a response event
    const responseEvent = span!.events!.find(e => e.name.match(/^\d{3} GET \/events$/));
    expect(responseEvent).toBeDefined();
  });

  it('should set http.query_string on span when query params are present', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/search', () => 'ok');

    await app.handle(new Request('http://localhost/search?q=hello&page=1'));

    const span = transport.spans.find(s => s.name.includes('/search'));
    expect(span).toBeDefined();
    expect(span!.attributes['http.query_string']).toBe('?q=hello&page=1');
  });

  it('should set net.peer.ip from x-forwarded-for header', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/ip', () => 'ok');

    await app.handle(new Request('http://localhost/ip', {
      headers: { 'x-forwarded-for': '1.2.3.4' },
    }));

    const span = transport.spans.find(s => s.name.includes('/ip'));
    expect(span).toBeDefined();
    expect(span!.attributes['net.peer.ip']).toBe('1.2.3.4');
  });

  it('should include request breadcrumb data field with method and url', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/data-check', () => 'ok');

    await app.handle(new Request('http://localhost/data-check'));

    const span = transport.spans.find(s => s.name.includes('/data-check'));
    expect(span).toBeDefined();
    expect(span!.events).toBeDefined();
    const requestEvent = span!.events!.find(e => e.name.includes('GET /data-check'));
    expect(requestEvent).toBeDefined();
    expect(requestEvent!.attributes?.['data.method']).toBe('GET');
    expect(requestEvent!.attributes?.['data.url']).toBeDefined();
  });

  it('should mark span as error on unhandled exceptions', async () => {
    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/boom', () => {
        throw new Error('unexpected');
      });

    const res = await app.handle(new Request('http://localhost/boom'));
    expect(res.status).toBe(500);

    const span = transport.spans.find(s => s.name.includes('/boom'));
    expect(span).toBeDefined();
    expect(span!.status).toBe('error');
  });

  it('should not report abort errors after the span has finished', async () => {
    const controller = new AbortController();
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });

    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/abort-error', async ({ request }) => {
        handlerStarted();
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('request aborted');
      });

    const responsePromise = app.handle(new Request('http://localhost/abort-error', {
      signal: controller.signal,
    }));
    await started;
    controller.abort();
    await responsePromise;

    expect(transport.logs.some(log => log.level === 'error')).toBe(false);
    const span = transport.spans.find((entry) => String(entry.attributes['http.target']).includes('/abort-error'));
    expect(span?.attributes['http.status_code']).toBe(499);
    // a client that went away is not a server failure
    expect(span?.status).toBe('ok');
  });

  it('should finish exactly one span when the client aborts', async () => {
    const controller = new AbortController();
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });

    const app = new Elysia()
      .use(logtide({
        dsn: 'https://lp_key@api.logtide.dev/proj',
        service: 'elysia-test',
        transport,
      }))
      .get('/abort', async ({ request }) => {
        handlerStarted();
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return 'unreachable';
      });

    const responsePromise = app.handle(new Request('http://localhost/abort', {
      signal: controller.signal,
    }));
    await started;
    controller.abort();
    await responsePromise;

    const spans = transport.spans.filter((span) => String(span.attributes['http.target']).includes('/abort'));
    expect(spans).toHaveLength(1);
    expect(spans[0].status).toBe('ok');
    expect(spans[0].attributes['http.request.aborted']).toBe(true);
  });
});
