// A server that goes away and comes back
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LogtideClient } from '../src/client';
import { hub } from '../src/hub';
import type { ClientOptions } from '@logtide/types';

interface Fake {
  url: string;
  logBatches: string[][];
  spanBatches: string[][];
  bytes: number[];
  concurrent: number;
  down(): void;
  up(): void;
  close(): Promise<void>;
}

/** `answer` returns a status for a log request that would otherwise be accepted. */
async function fake(answer?: (messages: string[]) => number | undefined): Promise<Fake> {
  let isDown = false;
  let open = 0;
  const state = { logBatches: [] as string[][], spanBatches: [] as string[][], bytes: [] as number[], concurrent: 0 };
  const server: Server = createServer((req, res) => {
    if (isDown) return void req.socket.destroy();
    state.concurrent = Math.max(state.concurrent, ++open);
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      open--;
      const body = JSON.parse(raw);
      const reply = (status: number) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end('{}');
      };
      if (req.url === '/api/v1/ingest') {
        const messages = body.logs.map((l: any) => l.message);
        const status = messages.length > 1000 ? 400 : answer?.(messages);
        if (status) return reply(status);
        state.logBatches.push(messages);
        state.bytes.push(Buffer.byteLength(raw));
      } else {
        const names = body.resourceSpans[0].scopeSpans[0].spans.map((s: any) => s.name);
        if (names.length > 1000) return reply(400);
        state.spanBatches.push(names);
        state.bytes.push(Buffer.byteLength(raw));
      }
      reply(200);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return Object.assign(state, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    down: () => void (isDown = true),
    up: () => void (isDown = false),
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  }) as Fake;
}

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
  await hub.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup(options: Partial<ClientOptions> = {}, answer?: (m: string[]) => number | undefined) {
  const server = await fake(answer);
  const client = new LogtideClient({
    apiUrl: server.url,
    apiKey: 'lp_test',
    service: 's',
    flushInterval: 20,
    retryDelayMs: 10,
    circuitBreakerResetMs: 50,
    ...options,
  });
  open.push(server, client);
  return { server, client };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (condition: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await wait(10);
};
const logs = (client: LogtideClient, from: number, to: number, metadata?: Record<string, unknown>) => {
  for (let i = from; i < to; i++) client.captureLog('info', `m${i}`, metadata);
};
const expected = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `m${from + i}`);

describe('a server that goes away and comes back', () => {
  it('gets the backlog in order, in requests of at most 1000 logs, one at a time', async () => {
    const { server, client } = await setup();
    server.down();
    logs(client, 0, 1500);
    await wait(300); // long enough for the breaker to open
    logs(client, 1500, 3500);
    server.up();
    // the client counts them a moment after the server has them
    await until(() => client.getMetrics().logsSent >= 3500);
    expect(server.logBatches.flat()).toEqual(expected(0, 3500));
    expect(Math.max(...server.logBatches.map((b) => b.length))).toBeLessThanOrEqual(1000);
    expect(server.concurrent).toBe(1);
    expect(client.getMetrics()).toMatchObject({ logsSent: 3500, logsDropped: 0 });
  });

  it('keeps requests under the byte limit', async () => {
    const { server, client } = await setup({ maxBatchBytes: 200_000 });
    server.down();
    logs(client, 0, 300, { blob: 'é'.repeat(2000) });
    server.up();
    await until(() => server.logBatches.flat().length >= 300);
    expect(server.logBatches.flat()).toEqual(expected(0, 300));
    expect(Math.max(...server.bytes)).toBeLessThanOrEqual(200_100);
  });

  it('gets the spans too, at most 1000 per request', async () => {
    const { server, client } = await setup();
    server.down();
    for (let i = 0; i < 2500; i++) client.finishSpan(client.startSpan({ name: `s${i}` }).spanId);
    await wait(200);
    server.up();
    await until(() => client.getMetrics().spansSent >= 2500);
    expect(server.spanBatches.flat()).toEqual(expected(0, 2500).map((m) => `s${m.slice(1)}`));
    expect(Math.max(...server.spanBatches.map((b) => b.length))).toBeLessThanOrEqual(1000);
    expect(client.getMetrics()).toMatchObject({ spansSent: 2500, spansDropped: 0 });
  });

  it('drops the oldest past the buffer limit, and counts them', async () => {
    const { server, client } = await setup({ maxBufferSize: 500 });
    server.down();
    logs(client, 0, 2000);
    await wait(100);
    server.up();
    await until(() => server.logBatches.flat().includes('m1999'));
    const received = server.logBatches.flat();
    // the batch that was on its way when the server went may come back or be pushed out
    expect(received.slice(-500)).toEqual(expected(1500, 2000));
    expect(client.getMetrics().logsDropped).toBe(2000 - received.length);
    expect(received.length).toBeLessThanOrEqual(600);
  });

  it('bounds the buffer by bytes too', async () => {
    const { server, client } = await setup({ maxBufferBytes: 100_000 });
    server.down();
    logs(client, 0, 1000, { blob: 'x'.repeat(1000) });
    server.up();
    await until(() => server.logBatches.flat().includes('m999'));
    expect(client.getMetrics().logsDropped).toBeGreaterThan(800);
  });

  it('flush and close do not hang while the server is away, and close delivers once it is back', async () => {
    const { server, client } = await setup({ circuitBreakerResetMs: 60_000, flushTimeoutMs: 200 });
    server.down();
    logs(client, 0, 50);
    let started = Date.now();
    await client.flush();
    await wait(200);
    await client.flush();
    expect(Date.now() - started).toBeLessThan(1500);
    server.up();
    // the breaker is still open: an explicit flush tries anyway
    started = Date.now();
    await client.close();
    expect(server.logBatches.flat()).toEqual(expected(0, 50));
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('a batch the server refuses', () => {
  for (const status of [400, 413]) {
    it(`is split on ${status}, so only what cannot be taken is dropped`, async () => {
      let requests = 0;
      const { server, client } = await setup({}, (m) => (requests++, m.includes('m700') ? status : undefined));
      logs(client, 0, 1000);
      await client.flush();
      expect(server.logBatches.flat().sort()).toEqual(expected(0, 1000).filter((m) => m !== 'm700').sort());
      expect(server.logBatches.flat()).toEqual(expected(0, 1000).filter((m) => m !== 'm700'));
      expect(client.getMetrics()).toMatchObject({ logsSent: 999, logsDropped: 1 });
      expect(requests).toBeLessThan(30);
    });
  }

  it('costs a bounded number of requests when everything is refused', async () => {
    let requests = 0;
    const { client } = await setup({ batchSize: 1000 }, () => (requests++, 400));
    logs(client, 0, 1000);
    await client.flush();
    expect(requests).toBeLessThan(150);
    expect(client.getMetrics()).toMatchObject({ logsSent: 0, logsDropped: 1000 });
  });

  it('is dropped, not split, on 401', async () => {
    let requests = 0;
    const { client } = await setup({}, () => (requests++, 401));
    logs(client, 0, 50);
    await client.flush();
    expect(requests).toBe(1);
    expect(client.getMetrics().logsDropped).toBe(50);
  });

  it('metadata that cannot be written as JSON costs nothing else', async () => {
    const { server, client } = await setup();
    const circular: any = { n: 10n };
    circular.self = circular;
    client.captureLog('info', 'm0', circular);
    logs(client, 1, 3);
    await client.flush();
    expect(server.logBatches.flat()).toEqual(expected(0, 3));
  });
});

describe('with the default settings', () => {
  for (const seconds of [20, 60]) {
    it(`an outage of ${seconds} s loses nothing at 100 logs a second`, async () => {
      vi.useFakeTimers();
      const start = Date.now();
      const got: string[] = [];
      let biggest = 0;
      vi.stubGlobal('fetch', async (_url: string, init: any) => {
        const at = (Date.now() - start) / 1000;
        if (at >= 5 && at < 5 + seconds) throw new TypeError('fetch failed');
        const batch = JSON.parse(init.body).logs;
        biggest = Math.max(biggest, batch.length);
        got.push(...batch.map((l: any) => l.message));
        return new Response('{}');
      });
      const client = new LogtideClient({ apiUrl: 'http://x', apiKey: 'k', service: 's' });
      const total = (seconds + 10) * 100;
      for (let i = 0; i < total; i++) {
        client.captureLog('info', `m${i}`);
        await vi.advanceTimersByTimeAsync(10);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      const closing = client.close();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      expect(got).toEqual(expected(0, total));
      expect(biggest).toBeLessThanOrEqual(1000);
    }, 60_000);
  }

  it('waits as long as Retry-After says', async () => {
    vi.useFakeTimers();
    const times: number[] = [];
    vi.stubGlobal('fetch', async () => {
      times.push(Date.now());
      return times.length === 1
        ? new Response('', { status: 429, headers: { 'retry-after': '40' } })
        : new Response('{}');
    });
    const client = new LogtideClient({ apiUrl: 'http://x', apiKey: 'k', service: 's' });
    client.captureLog('info', 'm0');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(times).toHaveLength(2);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(40_000);
    expect(times[1] - times[0]).toBeLessThan(46_000);
  });
});

describe('refused and failing span exports', () => {
  const answer = async (statuses: number[]) => {
    let requests = 0;
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: any) => {
      const names = JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans.map((s: any) => s.name);
      const status = statuses[requests++] ?? (names.includes('s7') ? 400 : 200);
      if (status === 200) sent.push(...names);
      return new Response('', { status });
    });
    const client = new LogtideClient({ apiUrl: 'http://x', apiKey: 'k', service: 's', retryDelayMs: 1 });
    for (let i = 0; i < 20; i++) client.finishSpan(client.startSpan({ name: `s${i}` }).spanId);
    await client.flush();
    const metrics = client.getMetrics();
    await client.close();
    return { sent, metrics, requests };
  };

  it('are retried on 503 and split on 400', async () => {
    const { sent, metrics } = await answer([503]);
    expect(sent).toEqual(expected(0, 20).map((m) => `s${m.slice(1)}`).filter((n) => n !== 's7'));
    expect(metrics).toMatchObject({ spansSent: 19, spansDropped: 1 });
  });

  it('are dropped after one request on 401', async () => {
    const { requests, metrics } = await answer([401]);
    expect(requests).toBe(1);
    expect(metrics.spansDropped).toBe(20);
  });
});

describe('a server that accepts connections and never answers', () => {
  it('is given up on after the timeout, the buffer stays bounded, and it all arrives once it answers', async () => {
    let silent = true;
    let requests = 0;
    const got: string[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        requests++;
        if (silent) return;
        got.push(...JSON.parse(raw).logs.map((l: any) => l.message));
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const client = new LogtideClient({
      apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      apiKey: 'k',
      service: 's',
      flushInterval: 20,
      retryDelayMs: 10,
      circuitBreakerResetMs: 50,
      requestTimeoutMs: 100,
      maxBufferSize: 500,
      flushTimeoutMs: 400,
    });
    logs(client, 0, 100);
    await wait(150);
    logs(client, 100, 800);
    let started = Date.now();
    await client.flush();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(requests).toBeGreaterThan(1);
    silent = false;
    await until(() => got.includes('m799'));
    expect(got.slice(-500)).toEqual(expected(300, 800));
    expect(client.getMetrics().logsDropped).toBe(800 - got.length);
    await client.close();
    server.closeAllConnections();
    server.close();
  });
});

describe('after close', () => {
  it('capture makes no request and is counted', async () => {
    const { server, client } = await setup({ batchSize: 2 });
    await client.close();
    logs(client, 0, 5);
    await wait(50);
    expect(server.logBatches).toEqual([]);
    expect(client.getMetrics().logsDropped).toBe(5);
  });

  it('a refused batch counts as a failed request', async () => {
    const { client } = await setup({}, () => 400);
    logs(client, 0, 1);
    await client.flush();
    expect(client.getMetrics()).toMatchObject({ errors: 1, logsDropped: 1 });
  });
});
