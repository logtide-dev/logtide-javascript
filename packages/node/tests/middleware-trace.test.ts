import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import Fastify from 'fastify';
import type { Server } from 'node:http';
import { logTideMiddleware } from '../src/middleware/express.js';
import { logTideFastifyPlugin } from '../src/middleware/fastify.js';
import { resolveInboundTraceId } from '../src/middleware/trace-context.js';

const T = '4bf92f3577b34da6a3ce929d0e0e4736';
const P = '00f067aa0ba902b7';

function fakeClient() {
  const calls: string[] = [];
  return {
    calls,
    client: {
      setTraceId: (id: string | null) => calls.push(String(id)),
      getTraceId: () => null,
      info() {}, log() {}, error() {},
    } as any,
  };
}

describe('resolveInboundTraceId', () => {
  it('prefers a valid traceparent', () => {
    expect(resolveInboundTraceId({ traceparent: `00-${T}-${P}-01`, 'x-trace-id': 'legacy' })).toBe(T);
  });
  it('falls back to X-Trace-ID when traceparent is missing, malformed or all-zero', () => {
    expect(resolveInboundTraceId({ 'x-trace-id': 'legacy' })).toBe('legacy');
    expect(resolveInboundTraceId({ traceparent: 'nope', 'x-trace-id': 'legacy' })).toBe('legacy');
    expect(resolveInboundTraceId({ traceparent: `00-${'0'.repeat(32)}-${P}-01`, 'x-trace-id': 'legacy' })).toBe('legacy');
    expect(resolveInboundTraceId({ traceparent: `00-${T}-${'0'.repeat(16)}-01`, 'x-trace-id': 'legacy' })).toBe('legacy');
  });
  it('is undefined without either header', () => {
    expect(resolveInboundTraceId({})).toBeUndefined();
  });
});

describe('legacy middleware inbound trace context', () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server?.listening) { server.closeAllConnections?.(); await new Promise<void>((r) => server!.close(() => r())); }
  });

  it('express: traceparent sets the trace id, X-Trace-ID is the fallback', async () => {
    const { client, calls } = fakeClient();
    const app = express();
    app.use(logTideMiddleware({ client, serviceName: 's' }));
    app.get('/a', (_q, r) => { r.send('ok'); });
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
    await (await fetch(`${base}/a`, { headers: { traceparent: `00-${T}-${P}-01` } })).text();
    await (await fetch(`${base}/a`, { headers: { 'x-trace-id': 'legacy-1' } })).text();
    expect(calls).toEqual([T, 'legacy-1']);
  });

  it('fastify: traceparent sets the trace id, X-Trace-ID is the fallback', async () => {
    const { client, calls } = fakeClient();
    const app = Fastify();
    await app.register(logTideFastifyPlugin, { client, serviceName: 's' });
    app.get('/a', async () => 'ok');
    await app.inject({ url: '/a', headers: { traceparent: `00-${T}-${P}-01` } });
    await app.inject({ url: '/a', headers: { 'x-trace-id': 'legacy-2' } });
    expect(calls).toEqual([T, 'legacy-2']);
    await app.close();
  });
});
