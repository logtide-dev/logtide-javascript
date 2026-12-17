import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http, { type Server } from 'node:http';
import express from 'express';
import { trace, context, SpanKind, propagation } from '@opentelemetry/api';
import { hub } from '@logtide/core';
import { logtide } from '@logtide/express';
import type { InternalLogEntry, Span } from '@logtide/types';
import { configureTracing } from '../src/index';

let sink: Server;
let exported: any[];
let apiUrl: string;
let app: Server;

beforeEach(async () => {
  exported = [];
  sink = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        for (const rs of body.resourceSpans) for (const ss of rs.scopeSpans) exported.push(...ss.spans);
      } catch { /* ignore */ }
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
  });
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', () => r()));
  apiUrl = `http://127.0.0.1:${(sink.address() as { port: number }).port}`;
  await hub.close();
});
afterEach(async () => {
  await hub.close();
  trace.disable(); context.disable(); propagation.disable();
  await new Promise<void>((r) => sink.close(() => r()));
  if (app?.listening) { app.closeAllConnections?.(); await new Promise<void>((r) => app.close(() => r())); }
});

describe('SDK middleware with the OpenTelemetry preset', () => {
  it('uses the active OpenTelemetry span instead of starting a second server span', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 'svc' });
    const own: Span[] = [];
    const logs: InternalLogEntry[] = [];
    const tracer = trace.getTracer('test-http');

    const a = express();
    // stands in for the http instrumentation: a server span active for the whole request
    a.use((req, res, next) => {
      const span = tracer.startSpan(`${req.method}`, { kind: SpanKind.SERVER });
      res.on('close', () => span.end());
      context.with(trace.setSpan(context.active(), span), next);
    });
    a.use(logtide({
      dsn: 'https://lp_k@api.logtide.dev', service: 'svc',
      transport: { async sendLogs(l) { logs.push(...l); }, async sendSpans(s) { own.push(...s); }, async flush() {} },
    }));
    a.get('/users/:id', (req, res) => {
      hub.getClient()!.captureLog('info', 'in handler', {}, (req as any).logtideScope);
      res.send('ok');
    });
    app = http.createServer(a);
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    const res = await fetch(`http://127.0.0.1:${(app.address() as { port: number }).port}/users/7`);
    await res.text();
    await new Promise((r) => setTimeout(r, 50));
    await provider.shutdown();

    expect(own).toHaveLength(0);
    expect(exported).toHaveLength(1);
    const span = exported[0];
    expect(res.headers.get('traceparent')).toBe(`00-${span.traceId}-${span.spanId}-01`);
    expect(logs.find((l) => l.message === 'in handler')).toMatchObject({ trace_id: span.traceId, span_id: span.spanId });
  });

  it('without an active OpenTelemetry span the middleware still traces the request itself', async () => {
    const provider = configureTracing({ apiUrl, apiKey: 'k', service: 'svc' });
    const own: Span[] = [];
    const a = express();
    a.use(logtide({
      dsn: 'https://lp_k@api.logtide.dev', service: 'svc',
      transport: { async sendLogs() {}, async sendSpans(s) { own.push(...s); }, async flush() {} },
    }));
    a.get('/a', (_req, res) => { res.send('ok'); });
    app = http.createServer(a);
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    await (await fetch(`http://127.0.0.1:${(app.address() as { port: number }).port}/a`)).text();
    await new Promise((r) => setTimeout(r, 30));
    await provider.shutdown();
    expect(own).toHaveLength(1);
    expect(own[0].kind).toBe('server');
  });
});
