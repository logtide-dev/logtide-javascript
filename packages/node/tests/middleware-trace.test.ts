import { describe, it, expect, afterEach, vi } from 'vitest';
import { LogTideClient } from '../src/index.js';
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
      runInRequest: <T>(_request: unknown, fn: () => T) => fn(),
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

describe('one request\'s trace id stays with that request', () => {
  const inbound = '4bf92f3577b34da6a3ce929d0e0e4736';
  const run = async (serve: (client: LogTideClient) => Promise<(headers: Record<string, string>, tag: string) => Promise<unknown>>) => {
    const logs: any[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: any) => {
      logs.push(...JSON.parse(init.body).logs);
      return new Response('{}');
    });
    const client = new LogTideClient({ apiUrl: 'http://x', apiKey: 'k' });
    const request = await serve(client);
    await Promise.all([
      request({ traceparent: `00-${inbound}-00f067aa0ba902b7-01` }, 'traced'),
      request({}, 'plain'),
    ]);
    await request({}, 'later');
    client.info('s', 'outside');
    await client.close();
    vi.unstubAllGlobals();
    return Object.fromEntries(logs.filter((l) => l.message.startsWith('in ') || l.message === 'outside').map((l) => [l.message, l.trace_id]));
  };
  const expected = { 'in traced': inbound, 'in plain': undefined, 'in later': undefined, outside: undefined };

  it('express', async () => {
    const got = await run(async (client) => {
      const handler = logTideMiddleware({ client, serviceName: 's' });
      return (headers, tag) =>
        new Promise<void>((resolve) => {
          const req: any = { path: '/', method: 'GET', query: {}, headers, socket: {}, get: () => undefined };
          const res: any = { statusCode: 200, end() { resolve(); return this; }, getHeaders: () => ({}), on() {} };
          handler(req, res, () => {
            setTimeout(() => {
              client.info('s', `in ${tag}`);
              res.end();
            }, 5);
          });
        });
    });
    expect(got).toEqual(expected);
  });

  it('fastify', async () => {
    const got = await run(async (client) => {
      const app = Fastify();
      await app.register(logTideFastifyPlugin, { client, serviceName: 's' });
      app.all('/:tag', async (req: any) => {
        await new Promise((r) => setTimeout(r, 5));
        client.info('s', `in ${req.params.tag}`);
        return 'ok';
      });
      await app.ready();
      // with a body too: reading it is where the context is easily lost
      return (headers, tag) => app.inject({ method: 'POST', url: `/${tag}`, headers, payload: { a: 1 } });
    });
    expect(got).toEqual(expected);
  });
});
