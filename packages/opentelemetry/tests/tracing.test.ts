import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http, { type Server } from 'node:http';
import { trace, context, SpanKind, propagation } from '@opentelemetry/api';
import { hub, withoutTracing } from '@logtide/core';
import type { InternalLogEntry } from '@logtide/types';
import { configureTracing, TraceIdThresholdSampler, createSampler } from '../src/index';
import { SamplingDecision } from '@opentelemetry/sdk-trace-base';
import { ROOT_CONTEXT } from '@opentelemetry/api';

interface Captured { url: string; headers: http.IncomingHttpHeaders; body: any }

let server: Server;
let captured: Captured[];
let apiUrl: string;

beforeEach(async () => {
  captured = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body: any;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { body = null; }
      captured.push({ url: req.url ?? '', headers: req.headers, body });
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  trace.disable();
  context.disable();
  propagation.disable();
  await new Promise<void>((r) => server.close(() => r()));
});

const spansOf = () => captured.flatMap((c) => c.body.resourceSpans.flatMap((rs: any) => rs.scopeSpans.flatMap((ss: any) => ss.spans)));

describe('configureTracing', () => {
  it('exports spans to /v1/otlp/traces with the API key and the service identity', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'lp_test', service: 'checkout', environment: 'prod', release: '1.2.3' });
    const tracer = trace.getTracer('t');
    tracer.startSpan('GET /users/:id', { kind: SpanKind.SERVER, attributes: { 'http.route': '/users/:id', n: 3, f: 0.5 } }).end();
    await provider.shutdown();

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('/v1/otlp/traces');
    expect(captured[0].headers['x-api-key']).toBe('lp_test');
    const res = captured[0].body.resourceSpans[0].resource.attributes;
    const byKey = Object.fromEntries(res.map((a: any) => [a.key, a.value.stringValue]));
    expect(byKey['service.name']).toBe('checkout');
    expect(byKey['deployment.environment']).toBe('prod');
    expect(byKey['service.version']).toBe('1.2.3');
    const span = spansOf()[0];
    expect(span.name).toBe('GET /users/:id');
    expect(span.kind).toBe(2);
    expect(span.traceState).toBeUndefined();
  });

  it('accepts a dsn', async () => {
    const dsn = apiUrl.replace('http://', 'http://lp_dsnkey@');
    const provider = configureTracing({ dsn, service: 's' });
    trace.getTracer('t').startSpan('x').end();
    await provider.shutdown();
    expect(captured[0].headers['x-api-key']).toBe('lp_dsnkey');
  });

  it('rejects a missing destination and a bad rate', () => {
    expect(() => configureTracing({ service: 's' })).toThrow();
    expect(() => configureTracing({ apiUrl, apiKey: 'k', service: 's', tracesSampleRate: 2 })).toThrow();
  });

  it('registers the W3C propagator and the provider globally', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 's' });
    const span = trace.getTracer('t').startSpan('x');
    const carrier: Record<string, string> = {};
    propagation.inject(trace.setSpan(context.active(), span), carrier);
    expect(carrier.traceparent).toBe(`00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`);
    span.end();
    await provider.shutdown();
  });

  it('puts ot=th on kept roots when 0 < rate < 1 and keeps about that fraction', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 's', tracesSampleRate: 0.5 });
    const tracer = trace.getTracer('t');
    for (let i = 0; i < 200; i++) tracer.startSpan('root').end();
    await provider.shutdown();
    const spans = spansOf();
    expect(spans.length).toBeGreaterThan(60);
    expect(spans.length).toBeLessThan(140);
    expect(spans.every((s: any) => s.traceState === 'ot=th:8')).toBe(true);
  });

  it('children follow the root: all or none of a trace is exported', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 's', tracesSampleRate: 0.5 });
    const tracer = trace.getTracer('t');
    for (let i = 0; i < 100; i++) {
      tracer.startActiveSpan('root', (root) => {
        tracer.startSpan('child').end();
        tracer.startSpan('child2').end();
        root.end();
      });
    }
    await provider.shutdown();
    const byTrace = new Map<string, number>();
    for (const s of spansOf()) byTrace.set(s.traceId, (byTrace.get(s.traceId) ?? 0) + 1);
    expect(byTrace.size).toBeGreaterThan(20);
    expect([...byTrace.values()].every((n) => n === 3)).toBe(true);
  });

  it('honours the flag of a remote parent and keeps its tracestate', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 's', tracesSampleRate: 0 });
    const tracer = trace.getTracer('t');
    const T = '4bf92f3577b34da6a3ce929d0e0e4736';
    const carrier = { traceparent: `00-${T}-00f067aa0ba902b7-01`, tracestate: 'vendor=1' };
    const ctx = propagation.extract(ROOT_CONTEXT, carrier);
    tracer.startSpan('in', {}, ctx).end();
    const off = propagation.extract(ROOT_CONTEXT, { traceparent: `00-${T}-00f067aa0ba902b7-00` });
    tracer.startSpan('dropped', {}, off).end();
    await provider.shutdown();
    const spans = spansOf();
    expect(spans.map((s: any) => s.name)).toEqual(['in']);
    expect(spans[0].parentSpanId).toBe('00f067aa0ba902b7');
    expect(spans[0].traceState).toBe('vendor=1');
  });

  it('rate 0 exports nothing for roots', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 's', tracesSampleRate: 0 });
    trace.getTracer('t').startSpan('x').end();
    await provider.shutdown();
    expect(captured).toHaveLength(0);
  });
});

describe('log correlation', () => {
  let logs: InternalLogEntry[];
  beforeEach(async () => {
    await hub.close();
    logs = [];
    hub.init({
      dsn: 'https://lp_k@api.logtide.dev',
      service: 's',
      transport: { async sendLogs(l) { logs.push(...l); }, async sendSpans() {}, async flush() {} },
    });
  });
  afterEach(async () => { await hub.close(); });

  it('logs inside an OpenTelemetry span carry its trace id and span id', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 's' });
    trace.getTracer('t').startActiveSpan('work', (span) => {
      hub.getClient()!.captureLog('info', 'inside');
      expect(logs[0]).toMatchObject({ trace_id: span.spanContext().traceId, span_id: span.spanContext().spanId });
      span.end();
    });
    hub.getClient()!.captureLog('info', 'outside');
    expect(logs[1].span_id).toBeUndefined();
    await provider.shutdown();
  });

  it('shutdown removes the correlation', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 's' });
    await provider.shutdown();
    const tracer = trace.getTracer('t');
    tracer.startActiveSpan('work', (span) => {
      hub.getClient()!.captureLog('info', 'after');
      span.end();
    });
    expect(logs[0].span_id).toBeUndefined();
  });
});

describe('self tracing', () => {
  it('spans started while the SDK exports are not recorded, so exports never trace themselves', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 's' });
    const tracer = trace.getTracer('t');
    expect(tracer.startSpan('normal').isRecording()).toBe(true);
    expect(withoutTracing(() => tracer.startSpan('during export').isRecording())).toBe(false);
    await provider.shutdown();
  });
});

describe('samplers', () => {
  it('threshold sampler decides by trace id', () => {
    const s = new TraceIdThresholdSampler(0.5);
    const keep = s.shouldSample(ROOT_CONTEXT, 'a'.repeat(18) + 'ffffffffffffff');
    const drop = s.shouldSample(ROOT_CONTEXT, 'a'.repeat(18) + '00000000000000');
    expect(keep.decision).toBe(SamplingDecision.RECORD_AND_SAMPLED);
    expect(keep.traceState?.serialize()).toBe('ot=th:8');
    expect(drop.decision).toBe(SamplingDecision.NOT_RECORD);
    expect(createSampler(1).toString()).toContain('ParentBased');
  });
});
