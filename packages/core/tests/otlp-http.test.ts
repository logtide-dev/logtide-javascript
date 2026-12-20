import { describe, it, expect, vi, afterEach } from 'vitest';
import { OtlpHttpTransport, toOtlpTracePayload } from '../src/transport/otlp-http';
import { SDK_VERSION } from '../src/version';
import type { Span } from '@logtide/types';

function span(overrides: Partial<Span> = {}): Span {
  return {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'GET /users/:id',
    status: 'ok',
    startTime: 1_700_000_000_123.456,
    endTime: 1_700_000_000_223.5,
    attributes: {},
    ...overrides,
  };
}

function payloadOf(s: Span, opts?: { environment?: string; release?: string }) {
  return toOtlpTracePayload([s], 'svc', opts);
}

function firstSpan(s: Span) {
  return payloadOf(s).resourceSpans[0].scopeSpans[0].spans[0] as any;
}

describe('OTLP/JSON payload', () => {
  it('reports the real SDK version in the scope', () => {
    const scope = payloadOf(span()).resourceSpans[0].scopeSpans[0].scope;
    expect(scope).toEqual({ name: '@logtide/core', version: SDK_VERSION });
  });

  it('maps span kinds, defaulting to internal', () => {
    expect(firstSpan(span()).kind).toBe(1);
    expect(firstSpan(span({ kind: 'internal' })).kind).toBe(1);
    expect(firstSpan(span({ kind: 'server' })).kind).toBe(2);
    expect(firstSpan(span({ kind: 'client' })).kind).toBe(3);
    expect(firstSpan(span({ kind: 'producer' })).kind).toBe(4);
    expect(firstSpan(span({ kind: 'consumer' })).kind).toBe(5);
  });

  it('sends integers as intValue and other numbers as doubleValue', () => {
    const s = firstSpan(
      span({ attributes: { count: 3, ratio: 0.25, big: 1e21, neg: -2, ok: true, name: 'x' } }),
    );
    const byKey = Object.fromEntries(s.attributes.map((a: any) => [a.key, a.value]));
    expect(byKey.count).toEqual({ intValue: '3' });
    expect(byKey.ratio).toEqual({ doubleValue: 0.25 });
    expect(byKey.big).toEqual({ doubleValue: 1e21 });
    expect(byKey.neg).toEqual({ intValue: '-2' });
    expect(byKey.ok).toEqual({ boolValue: true });
    expect(byKey.name).toEqual({ stringValue: 'x' });
  });

  it('sends non-finite numbers as strings instead of invalid JSON', () => {
    const s = firstSpan(span({ attributes: { nan: NaN, inf: Infinity } }));
    const byKey = Object.fromEntries(s.attributes.map((a: any) => [a.key, a.value]));
    expect(byKey.nan).toEqual({ stringValue: 'NaN' });
    expect(byKey.inf).toEqual({ stringValue: 'Infinity' });
  });

  it('serializes array attributes as arrayValue', () => {
    const s = firstSpan(span({ attributes: { tags: ['a', 'b'], nums: [1, 2.5] } }));
    const byKey = Object.fromEntries(s.attributes.map((a: any) => [a.key, a.value]));
    expect(byKey.tags).toEqual({ arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } });
    expect(byKey.nums).toEqual({ arrayValue: { values: [{ intValue: '1' }, { doubleValue: 2.5 }] } });
  });

  it('writes timestamps as 19 digit nanosecond strings with sub-millisecond precision', () => {
    const s = firstSpan(span());
    expect(s.startTimeUnixNano).toMatch(/^\d{19}$/);
    expect(s.startTimeUnixNano).toBe('1700000000123456000');
    expect(s.endTimeUnixNano).toBe('1700000000223500000');
  });

  it('omits parentSpanId for roots and includes it otherwise', () => {
    expect(firstSpan(span()).parentSpanId).toBeUndefined();
    expect(firstSpan(span({ parentSpanId: 'c'.repeat(16) })).parentSpanId).toBe('c'.repeat(16));
  });

  it('writes events and links with list-shaped attributes', () => {
    const s = firstSpan(
      span({
        events: [{ name: 'e', timestamp: 1_700_000_000_150, attributes: { n: 1 } }, { name: 'bare', timestamp: 1_700_000_000_160 }],
        links: [{ traceId: 'd'.repeat(32), spanId: 'e'.repeat(16), attributes: { k: 'v' } }, { traceId: 'f'.repeat(32), spanId: '1'.repeat(16) }],
      }),
    );
    expect(s.events[0].attributes).toEqual([{ key: 'n', value: { intValue: '1' } }]);
    expect(s.events[1].attributes).toEqual([]);
    expect(s.links[0]).toEqual({
      traceId: 'd'.repeat(32),
      spanId: 'e'.repeat(16),
      attributes: [{ key: 'k', value: { stringValue: 'v' } }],
    });
    expect(s.links[1].attributes).toEqual([]);
  });

  it('carries traceState and the status message', () => {
    const s = firstSpan(span({ status: 'error', statusMessage: 'boom', traceState: 'ot=th:8' }));
    expect(s.traceState).toBe('ot=th:8');
    expect(s.status).toEqual({ code: 2, message: 'boom' });
    expect(firstSpan(span()).status).toEqual({ code: 1 });
    expect(firstSpan(span()).traceState).toBeUndefined();
  });

  it('puts service, version and environment on the resource', () => {
    const p = payloadOf(span(), { environment: 'prod', release: '1.2.3' });
    const attrs = p.resourceSpans[0].resource.attributes;
    expect(attrs).toEqual([
      { key: 'service.name', value: { stringValue: 'svc' } },
      { key: 'deployment.environment', value: { stringValue: 'prod' } },
      { key: 'service.version', value: { stringValue: '1.2.3' } },
    ]);
  });
});

describe('OtlpHttpTransport', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('never exports spans of an unsampled trace', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const t = new OtlpHttpTransport({ apiUrl: 'http://x', apiKey: 'k' }, 'svc');
    await t.sendSpans([span({ sampled: false })]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('OtlpHttpTransport keepalive', () => {
  afterEach(() => vi.unstubAllGlobals());
  const dsn = { apiUrl: 'http://x', apiKey: 'k' };
  const setup = () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('does not set keepalive by default', async () => {
    const fetchMock = setup();
    await new OtlpHttpTransport(dsn, 'svc').sendSpans([span()]);
    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('keepalive');
  });

  it('sends one keepalive request for a small batch', async () => {
    const fetchMock = setup();
    await new OtlpHttpTransport(dsn, 'svc').sendSpans([span(), span({ spanId: 'c'.repeat(16) })], { keepalive: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].keepalive).toBe(true);
    expect(fetchMock.mock.calls[0][1].headers['X-API-Key']).toBe('k');
  });

  it('splits a large batch into keepalive bodies under 60 KB, with a normal request for what is over budget', async () => {
    const fetchMock = setup();
    const spans = Array.from({ length: 40 }, (_, i) =>
      span({ spanId: i.toString(16).padStart(16, '0'), attributes: { blob: 'x'.repeat(5000) } }));
    await new OtlpHttpTransport(dsn, 'svc').sendSpans(spans, { keepalive: true });

    const calls = fetchMock.mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    const keepaliveBytes = calls.filter((c) => c[1].keepalive).reduce((n, c) => n + Buffer.byteLength(c[1].body), 0);
    expect(keepaliveBytes).toBeLessThanOrEqual(60_000);
    expect(calls.some((c) => c[1].keepalive)).toBe(true);
    expect(calls.some((c) => !c[1].keepalive)).toBe(true);
    // every span is exported exactly once
    const ids = calls.flatMap((c) => JSON.parse(c[1].body).resourceSpans[0].scopeSpans[0].spans.map((x: any) => x.spanId));
    expect(ids.sort()).toEqual(spans.map((x) => x.spanId).sort());
  });

  it('uses a normal request for a single span over the limit', async () => {
    const fetchMock = setup();
    await new OtlpHttpTransport(dsn, 'svc').sendSpans([span({ attributes: { blob: 'x'.repeat(70_000) } })], { keepalive: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('keepalive');
  });

  it('rejects when an export fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'no' }));
    await expect(new OtlpHttpTransport(dsn, 'svc').sendSpans([span()], { keepalive: true })).rejects.toThrow(/HTTP 500/);
  });
});

describe('host.name resource attribute', () => {
  it('is added when a hostname is given and absent otherwise', () => {
    const attrs = (o?: { hostname?: string }) =>
      toOtlpTracePayload([span()], 'svc', o).resourceSpans[0].resource.attributes;
    expect(attrs({ hostname: 'web-1' })).toContainEqual({ key: 'host.name', value: { stringValue: 'web-1' } });
    expect(attrs().some((a) => a.key === 'host.name')).toBe(false);
  });
});
