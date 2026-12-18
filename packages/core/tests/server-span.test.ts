import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { hub } from '../src/hub';
import { registerActiveSpanProvider } from '../src/active-span';
import {
  extractInboundContext,
  startServerSpan,
  traceHeadersFor,
  breadcrumbsToEvents,
  joinRoutePath,
  maskIdSegments,
} from '../src/server-span';
import type { Transport, Span, InternalLogEntry } from '@logtide/types';

const T = 'a'.repeat(32);
const P = 'b'.repeat(16);

let spans: Span[];
let logs: InternalLogEntry[];

function init(rate?: number) {
  spans = [];
  logs = [];
  const transport: Transport = {
    async sendLogs(l) { logs.push(...l); },
    async sendSpans(s) { spans.push(...s); },
    async flush() {},
  };
  hub.init({ dsn: 'https://lp_k@api.logtide.dev', service: 'svc', transport, tracesSampleRate: rate });
}

beforeEach(() => init());
afterEach(async () => {
  registerActiveSpanProvider(null);
  await hub.close();
});

const req = (headers: Record<string, string> = {}, extra: Record<string, unknown> = {}) => ({
  method: 'GET',
  path: '/users/42',
  url: 'http://localhost/users/42?x=1',
  query: '?x=1',
  headers: (n: string) => headers[n.toLowerCase()],
  ...extra,
});

describe('extractInboundContext', () => {
  it('reads a valid traceparent and tracestate', () => {
    const ctx = extractInboundContext({ traceparent: `00-${T}-${P}-01`, tracestate: 'v=1' });
    expect(ctx).toEqual({ traceId: T, parentSpanId: P, sampled: true, traceState: 'v=1' });
  });

  it('reads flag 00 as not sampled', () => {
    expect(extractInboundContext({ traceparent: `00-${T}-${P}-00` }).sampled).toBe(false);
  });

  it('accepts Headers, getter functions and plain objects with array values', () => {
    const h = new Headers({ traceparent: `00-${T}-${P}-01` });
    expect(extractInboundContext(h).traceId).toBe(T);
    expect(extractInboundContext((n) => (n === 'traceparent' ? `00-${T}-${P}-01` : undefined)).traceId).toBe(T);
    expect(extractInboundContext({ traceparent: [`00-${T}-${P}-01`] }).traceId).toBe(T);
  });

  it('starts a fresh root for missing, malformed and all-zero values', () => {
    for (const tp of [undefined, 'garbage', `00-${'0'.repeat(32)}-${P}-01`, `00-${T}-${'0'.repeat(16)}-01`]) {
      const ctx = extractInboundContext(tp ? { traceparent: tp, tracestate: 'v=1' } : {});
      expect(ctx.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(ctx.parentSpanId).toBeUndefined();
      expect(ctx.sampled).toBeUndefined();
      expect(ctx.traceState).toBeUndefined();
    }
  });
});

describe('startServerSpan', () => {
  it('makes the inbound span the parent and exports a server span', () => {
    const s = startServerSpan(req({ traceparent: `00-${T}-${P}-01`, tracestate: 'v=1' }))!;
    s.finish({ status: 200, route: '/users/:id' });
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ traceId: T, parentSpanId: P, kind: 'server', name: 'GET /users/:id', traceState: 'v=1', status: 'ok' });
    expect(spans[0].attributes).toMatchObject({ 'http.method': 'GET', 'http.target': '/users/42', 'http.query_string': '?x=1', 'http.route': '/users/:id', 'http.status_code': 200 });
  });

  it('is a root without a parent id when there is no inbound traceparent', () => {
    const s = startServerSpan(req())!;
    s.finish({ status: 200 });
    expect(spans[0].parentSpanId).toBeUndefined();
  });

  it('names the span with just the method when no route is known, never the raw path', () => {
    const s = startServerSpan(req())!;
    s.finish({ status: 404 });
    expect(spans[0].name).toBe('GET');
    expect(spans[0].attributes['http.target']).toBe('/users/42');
    expect(spans[0].attributes['http.route']).toBeUndefined();
  });

  it('never puts the query string in the name', () => {
    const s = startServerSpan(req())!;
    s.finish({ status: 200, route: '/users/:id' });
    expect(spans[0].name).not.toContain('?');
  });

  it('inbound flag 00 means not exported, but logs and ids still flow', () => {
    const s = startServerSpan(req({ traceparent: `00-${T}-${P}-00` }))!;
    expect(s.sampled).toBe(false);
    expect(s.scope.traceId).toBe(T);
    expect(s.scope.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(s.scope.spanId).not.toBe('0'.repeat(16));
    expect(s.traceparent).toBe(`00-${T}-${s.spanId}-00`);
    hub.getClient()!.captureLog('info', 'inside', {}, s.scope);
    s.finish({ status: 200 });
    expect(spans).toHaveLength(0);
    expect(logs[0]).toMatchObject({ trace_id: T, span_id: s.spanId });
  });

  it('inbound flag 01 wins over a rate of 0', async () => {
    await hub.close();
    init(0);
    const s = startServerSpan(req({ traceparent: `00-${T}-${P}-01` }))!;
    expect(s.traceparent.endsWith('-01')).toBe(true);
    s.finish({ status: 200 });
    expect(spans).toHaveLength(1);
  });

  it('applies the rate at a root and reports the true flag in the traceparent', async () => {
    await hub.close();
    init(0);
    const s = startServerSpan(req())!;
    expect(s.traceparent.endsWith('-00')).toBe(true);
    expect(s.traceparent).toContain(s.spanId);
    s.finish({ status: 200 });
    expect(spans).toHaveLength(0);
  });

  it('child spans started from the scope follow the request verdict', () => {
    const s = startServerSpan(req({ traceparent: `00-${T}-${P}-00` }))!;
    const child = hub.getClient()!.startChildSpan('db', s.scope);
    expect(child.sampled).toBe(false);
    expect(child.parentSpanId).toBe(s.spanId);
  });

  it('marks 5xx as ERROR and leaves other statuses alone', () => {
    startServerSpan(req())!.finish({ status: 500 });
    startServerSpan(req())!.finish({ status: 404 });
    startServerSpan(req())!.finish({ status: 302 });
    expect(spans.map((x) => x.status)).toEqual(['error', 'ok', 'ok']);
  });

  it('records an escaping error as an exception event with ERROR status and message', () => {
    const s = startServerSpan(req())!;
    s.finish({ status: 500, error: new RangeError('too far') });
    const ev = spans[0].events!.find((e) => e.name === 'exception')!;
    expect(ev.attributes).toMatchObject({ 'exception.type': 'RangeError', 'exception.message': 'too far' });
    expect(ev.attributes!['exception.stacktrace']).toBeTruthy();
    expect(spans[0]).toMatchObject({ status: 'error', statusMessage: 'too far' });
  });

  it('an exception recorded earlier is used at finish and not duplicated', () => {
    const s = startServerSpan(req())!;
    const err = new Error('early');
    s.recordException(err);
    s.recordException(err);
    s.finish({ status: 500, error: err });
    expect(spans[0].events!.filter((e) => e.name === 'exception')).toHaveLength(1);
  });

  it('finish is idempotent', () => {
    const s = startServerSpan(req())!;
    s.finish({ status: 200 });
    s.finish({ status: 500 });
    expect(spans).toHaveLength(1);
    expect(spans[0].status).toBe('ok');
  });

  it('an error that ends in a 4xx keeps the exception event but is not an ERROR', () => {
    const s = startServerSpan(req())!;
    s.finish({ status: 404, error: new Error('not found') });
    expect(spans[0].status).toBe('ok');
    expect(spans[0].statusMessage).toBeUndefined();
    expect(spans[0].events!.some((e) => e.name === 'exception')).toBe(true);
  });

  it('a manually set route wins over the one the framework reports', () => {
    const s = startServerSpan(req())!;
    s.setRoute('/orgs/:orgId/items/:id');
    s.finish({ status: 200, route: '/orgs/7/items/:id' });
    expect(spans[0].name).toBe('GET /orgs/:orgId/items/:id');
  });

  it('an aborted request is not an error and keeps the aborted attribute', () => {
    const s = startServerSpan(req())!;
    s.finish({ status: 499, aborted: true });
    expect(spans[0].status).toBe('ok');
    expect(spans[0].attributes['http.request.aborted']).toBe(true);
  });

  it('turns breadcrumbs into events and adds request and response breadcrumbs', () => {
    const s = startServerSpan(req())!;
    s.scope.addBreadcrumb({ type: 'custom', message: 'mid', timestamp: 1, data: { a: 1 } });
    s.finish({ status: 200 });
    const names = spans[0].events!.map((e) => e.name);
    expect(names).toEqual(['GET /users/42', 'mid', '200 GET /users/42']);
    expect(spans[0].events![1].attributes).toMatchObject({ 'breadcrumb.type': 'custom', 'data.a': '1' });
  });

  it('logs 5xx when asked', () => {
    startServerSpan(req())!.finish({ status: 503, logServerError: true });
    expect(logs.some((l) => l.level === 'error' && l.message.includes('503'))).toBe(true);
  });

  it('uses the active external span instead of creating a second one', () => {
    const calls: unknown[] = [];
    registerActiveSpanProvider(() => ({
      traceId: 'c'.repeat(32),
      spanId: 'd'.repeat(16),
      sampled: true,
      traceState: 'ot=th:8',
      setAttributes: (a) => calls.push(['attrs', a]),
      updateName: (n) => calls.push(['name', n]),
    }));
    const s = startServerSpan(req())!;
    expect(s.scope.traceId).toBe('c'.repeat(32));
    expect(s.scope.spanId).toBe('d'.repeat(16));
    expect(s.traceparent).toBe(`00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`);
    s.finish({ status: 200, route: '/users/:id' });
    expect(spans).toHaveLength(0);
    expect(calls).toContainEqual(['name', 'GET /users/:id']);
    expect(calls.find((c: any) => c[0] === 'attrs')).toBeTruthy();
  });

  it('never throws when the client is missing', async () => {
    await hub.close();
    expect(startServerSpan(req())).toBeUndefined();
  });
});

describe('traceHeadersFor', () => {
  it('uses the scope span id and true flag, with tracestate', () => {
    expect(traceHeadersFor({ traceId: T, spanId: P, sampled: false, traceState: 'v=1' })).toEqual({
      traceparent: `00-${T}-${P}-00`,
      tracestate: 'v=1',
    });
    expect(traceHeadersFor({ traceId: T, spanId: P })).toEqual({ traceparent: `00-${T}-${P}-01` });
  });

  it('sends nothing rather than an all-zero span id', () => {
    expect(traceHeadersFor({ traceId: T })).toEqual({});
    expect(traceHeadersFor({ traceId: T, spanId: '0'.repeat(16) })).toEqual({});
  });
});

describe('helpers', () => {
  it('masks id-like segments in a mount prefix only', () => {
    expect(maskIdSegments('/orgs/123/teams/550e8400-e29b-41d4-a716-446655440000')).toBe('/orgs/:id/teams/:id');
    expect(maskIdSegments('/x/507f1f77bcf86cd799439011/y/01ARZ3NDEKTSV4RRFFQ69G5FAV/z/0123456789abcdef')).toBe('/x/:id/y/:id/z/:id');
    expect(maskIdSegments('/api/v1/orgs/:orgId')).toBe('/api/v1/orgs/:orgId');
    expect(maskIdSegments('/api/users')).toBe('/api/users');
  });

  it('joins mount prefixes and route paths', () => {
    expect(joinRoutePath('/api', '/users/:id')).toBe('/api/users/:id');
    expect(joinRoutePath('/api/', '/')).toBe('/api');
    expect(joinRoutePath('', '/')).toBe('/');
    expect(joinRoutePath('', '/a')).toBe('/a');
    expect(joinRoutePath('/api', 'users')).toBe('/api/users');
  });

  it('breadcrumbsToEvents maps fields', () => {
    expect(breadcrumbsToEvents([{ type: 'http', category: 'c', level: 'warn', message: 'm', timestamp: 5, data: { s: 1 } }])).toEqual([
      { name: 'm', timestamp: 5, attributes: { 'breadcrumb.type': 'http', 'breadcrumb.category': 'c', 'breadcrumb.level': 'warn', 'data.s': '1' } },
    ]);
  });
});
