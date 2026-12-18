import { describe, it, expect, vi } from 'vitest';
import { LogtideClient } from '../src/client';
import { Scope } from '../src/scope';
import { registerActiveSpanProvider } from '../src/active-span';
import type { Transport, Span, InternalLogEntry } from '@logtide/types';

function mockTransport() {
  const t = {
    spans: [] as Span[],
    logs: [] as InternalLogEntry[],
    async sendLogs(l: InternalLogEntry[]) { t.logs.push(...l); },
    async sendSpans(s: Span[]) { t.spans.push(...s); },
    async flush() {},
  };
  return t;
}

function client(rate?: number) {
  const transport = mockTransport();
  const c = new LogtideClient({ dsn: 'https://lp_k@api.logtide.dev', service: 'svc', transport, tracesSampleRate: rate });
  return { c, transport };
}

const tid = (tail: string) => 'a'.repeat(32 - tail.length) + tail;

describe('startSpan sampling', () => {
  it('decides by trace id at a root, not per span', () => {
    const { c, transport } = client(0.5);
    const kept = c.startSpan({ name: 'root', traceId: tid('ffffffffffffff') });
    const dropped = c.startSpan({ name: 'root', traceId: tid('00000000000000') });
    expect(kept.sampled).not.toBe(false);
    expect(dropped.sampled).toBe(false);
    c.finishSpan(kept.spanId);
    c.finishSpan(dropped.spanId);
    expect(transport.spans.map((s) => s.traceId)).toEqual([kept.traceId]);
  });

  it('children follow the parent whatever the rate', () => {
    const { c, transport } = client(0.5);
    const root = c.startSpan({ name: 'root', traceId: tid('ffffffffffffff') });
    for (let i = 0; i < 50; i++) {
      const child = c.startSpan({ name: 'child', traceId: root.traceId, parentSpanId: root.spanId });
      expect(child.sampled).not.toBe(false);
      c.finishSpan(child.spanId);
    }
    expect(transport.spans).toHaveLength(50);
  });

  it('children of an unsampled root are not exported', () => {
    const { c, transport } = client(0.5);
    const root = c.startSpan({ name: 'root', traceId: tid('00000000000000') });
    const child = c.startSpan({ name: 'child', traceId: root.traceId, parentSpanId: root.spanId });
    expect(child.sampled).toBe(false);
    c.finishSpan(child.spanId);
    c.finishSpan(root.spanId);
    expect(transport.spans).toHaveLength(0);
  });

  it('an unsampled span has a real id and the parent id of its children is valid', () => {
    const { c } = client(0);
    const root = c.startSpan({ name: 'root' });
    expect(root.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(root.spanId).not.toBe('0000000000000000');
    const child = c.startSpan({ name: 'child', traceId: root.traceId, parentSpanId: root.spanId });
    expect(child.parentSpanId).toBe(root.spanId);
  });

  it('an explicit sampled flag from an inbound traceparent wins over the rate', () => {
    const { c, transport } = client(0);
    const yes = c.startSpan({ name: 'in', traceId: tid('00000000000000'), parentSpanId: 'b'.repeat(16), sampled: true });
    const no = c.startSpan({ name: 'in', traceId: tid('ffffffffffffff'), parentSpanId: 'b'.repeat(16), sampled: false });
    c.finishSpan(yes.spanId);
    c.finishSpan(no.spanId);
    expect(transport.spans.map((s) => s.spanId)).toEqual([yes.spanId]);
  });

  it('a parent that is not known follows the parent (assumed sampled)', () => {
    const { c } = client(0);
    const s = c.startSpan({ name: 'remote child', parentSpanId: 'b'.repeat(16) });
    expect(s.sampled).not.toBe(false);
  });

  it('sets the ot=th tracestate on sampled roots when 0 < rate < 1, inherited by children', () => {
    const { c, transport } = client(0.5);
    const root = c.startSpan({ name: 'root', traceId: tid('ffffffffffffff') });
    const child = c.startSpan({ name: 'child', traceId: root.traceId, parentSpanId: root.spanId });
    c.finishSpan(child.spanId);
    c.finishSpan(root.spanId);
    expect(transport.spans.every((s) => s.traceState === 'ot=th:8')).toBe(true);
  });

  it('adds no tracestate at rate 1', () => {
    const { c, transport } = client(1);
    const s = c.startSpan({ name: 'root' });
    c.finishSpan(s.spanId);
    expect(transport.spans[0].traceState).toBeUndefined();
  });

  it('keeps an inbound tracestate as is, without adding ours', () => {
    const { c, transport } = client(0.5);
    const s = c.startSpan({ name: 'in', parentSpanId: 'b'.repeat(16), sampled: true, traceState: 'vendor=1' });
    c.finishSpan(s.spanId);
    expect(transport.spans[0].traceState).toBe('vendor=1');
  });
});

describe('span api', () => {
  it('lets the caller pick the kind and links', () => {
    const { c, transport } = client();
    const s = c.startSpan({ name: 'job', kind: 'consumer', links: [{ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), attributes: { k: 'v' } }] });
    c.finishSpan(s.spanId);
    expect(transport.spans[0].kind).toBe('consumer');
    expect(transport.spans[0].links).toEqual([{ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), attributes: { k: 'v' } }]);
  });

  it('sets attributes, adds events and records exceptions on an open span', () => {
    const { c, transport } = client();
    const s = c.startSpan({ name: 'work' });
    c.setSpanAttributes(s.spanId, { a: 1 });
    c.addSpanEvent(s.spanId, 'cache.miss', { key: 'x' });
    c.recordException(s.spanId, new TypeError('bad'));
    c.finishSpan(s.spanId, 'error');
    const out = transport.spans[0];
    expect(out.attributes.a).toBe(1);
    expect(out.events![0]).toMatchObject({ name: 'cache.miss', attributes: { key: 'x' } });
    const ex = out.events![1];
    expect(ex.name).toBe('exception');
    expect(ex.attributes).toMatchObject({ 'exception.type': 'TypeError', 'exception.message': 'bad' });
    expect(String(ex.attributes!['exception.stacktrace'])).toContain('TypeError');
  });

  it('finishSpan with an exception records the event and sets error status with the message', () => {
    const { c, transport } = client();
    const s = c.startSpan({ name: 'work' });
    c.finishSpan(s.spanId, 'ok', { exception: new Error('kaput') });
    expect(transport.spans[0].status).toBe('error');
    expect(transport.spans[0].statusMessage).toBe('kaput');
    expect(transport.spans[0].events!.some((e) => e.name === 'exception')).toBe(true);
  });

  it('finishSpan can rename the span', () => {
    const { c, transport } = client();
    const s = c.startSpan({ name: 'GET' });
    c.finishSpan(s.spanId, 'ok', { name: 'GET /users/:id' });
    expect(transport.spans[0].name).toBe('GET /users/:id');
  });

  it('startChildSpan takes the parent from the scope and optional kind and links', () => {
    const { c, transport } = client();
    const scope = c.createScope('a'.repeat(32));
    scope.spanId = 'b'.repeat(16);
    const child = c.startChildSpan('db.query', scope, { 'db.system': 'pg' }, { kind: 'client' });
    c.finishChildSpan(child.spanId);
    expect(transport.spans[0]).toMatchObject({ parentSpanId: 'b'.repeat(16), kind: 'client', traceId: 'a'.repeat(32) });
  });

  it('startChildSpan inherits the sampling verdict of the scope', () => {
    const { c, transport } = client(1);
    const scope = c.createScope('a'.repeat(32));
    scope.spanId = 'b'.repeat(16);
    scope.sampled = false;
    const child = c.startChildSpan('x', scope);
    expect(child.sampled).toBe(false);
    c.finishChildSpan(child.spanId);
    expect(transport.spans).toHaveLength(0);
  });

  it('withSpan restores the previous active span and records thrown errors', async () => {
    const { c, transport } = client();
    const scope = c.createScope();
    scope.spanId = 'b'.repeat(16);
    let inside: string | undefined;
    await expect(
      c.withSpan('job', scope, async () => {
        inside = scope.spanId;
        throw new Error('nope');
      }),
    ).rejects.toThrow('nope');
    expect(inside).not.toBe('b'.repeat(16));
    expect(scope.spanId).toBe('b'.repeat(16));
    expect(transport.spans[0].status).toBe('error');
    expect(transport.spans[0].events!.some((e) => e.name === 'exception')).toBe(true);
  });

  it('a transport that throws never breaks finishSpan', () => {
    const transport = { ...mockTransport(), sendSpans: () => { throw new Error('down'); } } as any;
    const c = new LogtideClient({ dsn: 'https://lp_k@api.logtide.dev', transport });
    const s = c.startSpan({ name: 'x' });
    expect(() => c.finishSpan(s.spanId)).not.toThrow();
  });
});

describe('log correlation with an external active span', () => {
  it('uses the provider span when one is active', () => {
    const { c, transport } = client();
    registerActiveSpanProvider(() => ({ traceId: 'e'.repeat(32), spanId: 'f'.repeat(16) }));
    try {
      c.captureLog('info', 'hi');
      expect(transport.logs[0]).toMatchObject({ trace_id: 'e'.repeat(32), span_id: 'f'.repeat(16) });
    } finally {
      registerActiveSpanProvider(null);
    }
  });

  it('falls back to the scope when the provider has nothing or throws', () => {
    const { c, transport } = client();
    const scope = new Scope('1'.repeat(32));
    scope.spanId = '2'.repeat(16);
    registerActiveSpanProvider(() => { throw new Error('x'); });
    try {
      c.captureLog('info', 'hi', undefined, scope);
      expect(transport.logs[0]).toMatchObject({ trace_id: '1'.repeat(32), span_id: '2'.repeat(16) });
    } finally {
      registerActiveSpanProvider(null);
    }
  });

  it('ignores an all-zero provider span', () => {
    const { c, transport } = client();
    const scope = new Scope('1'.repeat(32));
    registerActiveSpanProvider(() => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16) }));
    try {
      c.captureLog('info', 'hi', undefined, scope);
      expect(transport.logs[0].trace_id).toBe('1'.repeat(32));
    } finally {
      registerActiveSpanProvider(null);
    }
  });
});

describe('exporting never traces itself', () => {
  it('runs transport fetches inside the registered tracing suppressor', async () => {
    const { registerTracingSuppressor } = await import('../src/active-span');
    const { LogtideHttpTransport } = await import('../src/transport/logtide-http');
    const { OtlpHttpTransport } = await import('../src/transport/otlp-http');
    let depth = 0;
    const seen: number[] = [];
    registerTracingSuppressor((fn) => { depth++; try { return fn(); } finally { depth--; } });
    const fetchMock = vi.fn().mockImplementation(async () => { seen.push(depth); return { ok: true }; });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await new LogtideHttpTransport({ apiUrl: 'http://x', apiKey: 'k' }).sendLogs([]);
      await new OtlpHttpTransport({ apiUrl: 'http://x', apiKey: 'k' }, 's').sendSpans([
        { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'n', status: 'ok', startTime: 1, endTime: 2, attributes: {} },
      ]);
      expect(seen).toEqual([1, 1]);
    } finally {
      registerTracingSuppressor(null);
      vi.unstubAllGlobals();
    }
  });
});

describe('exception attributes for values that are not Error instances', () => {
  it('uses the message and name of error-like objects, not their JSON', async () => {
    const { exceptionAttributes, exceptionMessage } = await import('../src/utils/exception');
    class HttpErrorResponse { name = 'HttpErrorResponse'; message = 'Http failure response: 503'; status = 503; headers = { a: 1 }; }
    expect(exceptionMessage(new HttpErrorResponse())).toBe('Http failure response: 503');
    expect(exceptionAttributes(new HttpErrorResponse())).toMatchObject({ 'exception.type': 'HttpErrorResponse', 'exception.message': 'Http failure response: 503' });
    expect(exceptionAttributes('plain string')).toMatchObject({ 'exception.type': 'string', 'exception.message': 'plain string' });
    expect(exceptionAttributes(null)).toMatchObject({ 'exception.type': 'null' });
    expect(exceptionMessage({ code: 7 })).toBe('{"code":7}');
  });
});
