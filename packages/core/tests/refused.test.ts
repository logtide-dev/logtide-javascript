// A server that refuses everything, and the two warnings that must be said once
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchTransport } from '../src/transport/batch';
import { LogtideHttpTransport } from '../src/transport/logtide-http';
import { HttpError } from '../src/utils/http-error';
import type { InternalLogEntry, Span } from '@logtide/types';

const log = (i: number): InternalLogEntry => ({ service: 's', level: 'info', message: `m${i}`, time: new Date(0).toISOString() });
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

afterEach(() => vi.restoreAllMocks());

/** Refuses a request with 400 when `refuse` says so; keeps what it accepted. */
function server(refuse: (messages: string[]) => boolean) {
  const state = { requests: 0, accepted: [] as string[] };
  const inner = {
    sendLogs: async (logs: InternalLogEntry[]) => {
      state.requests++;
      const messages = logs.map((l) => l.message);
      if (refuse(messages)) throw new HttpError(400, 'refused');
      state.accepted.push(...messages);
    },
    flush: async () => {},
  };
  return { state, inner };
}

/** Capture one at a time, as an application does, at the default batch size. */
async function capture(t: BatchTransport, from: number, to: number) {
  for (const i of range(from, to)) await t.sendLogs([log(i)]);
}

describe('a server that refuses everything', () => {
  it('stops splitting after two batches refused in full, and starts again once one is accepted', async () => {
    let everything = true;
    const { state, inner } = server((m) => everything || m.includes('m10250'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = new BatchTransport({ inner, flushInterval: 1e9, debug: true });
    await capture(t, 0, 1000);
    // two batches of 100 looked into (at most 129 requests each), then one request per batch
    expect(state.requests).toBeLessThan(300);
    expect(t.getStats().logs).toMatchObject({ sent: 0, dropped: 1000 });
    expect(warn).toHaveBeenCalledTimes(1);

    everything = false;
    await capture(t, 10_000, 10_100); // accepted
    state.requests = 0;
    await capture(t, 10_200, 10_300); // one bad entry among good ones
    expect(state.accepted).toEqual([...range(10_000, 10_100), ...range(10_200, 10_300).filter((i) => i !== 10_250)].map((i) => `m${i}`));
    expect(t.getStats().logs.dropped).toBe(1001);
    expect(state.requests).toBeLessThan(20);
    t.destroy();
  });

  it('small refused batches do not count: two bad single entries stop nothing', async () => {
    const { state, inner } = server((m) => m.some((x) => x === 'm0' || x === 'm1' || x === 'm50'));
    const t = new BatchTransport({ inner, flushInterval: 1e9 });
    for (const i of [0, 1]) {
      await t.sendLogs([log(i)]);
      await t.flush();
    }
    await capture(t, 2, 102);
    expect(state.accepted).toEqual(range(2, 102).filter((i) => i !== 50).map((i) => `m${i}`));
    t.destroy();
  });

  it('an accepted batch of any size resets the count', async () => {
    const { state, inner } = server((m) => m.some((x) => Number(x.slice(1)) < 100 || (Number(x.slice(1)) >= 101 && Number(x.slice(1)) < 201) || x === 'm250'));
    const t = new BatchTransport({ inner, flushInterval: 1e9 });
    await capture(t, 0, 100); // refused in full
    await t.sendLogs([log(100)]); // one entry, accepted
    await t.flush();
    await capture(t, 101, 201); // refused in full: the first in a row again
    await capture(t, 201, 301);
    expect(state.accepted).toEqual(['m100', ...range(201, 301).filter((i) => i !== 250).map((i) => `m${i}`)]);
    t.destroy();
  });

  it('one refused batch between accepted ones does not stop the splitting', async () => {
    const { state, inner } = server((m) => m.some((x) => Number(x.slice(1)) < 100 || x === 'm250'));
    const t = new BatchTransport({ inner, flushInterval: 1e9 });
    await capture(t, 0, 300);
    expect(state.accepted).toEqual(range(100, 300).filter((i) => i !== 250).map((i) => `m${i}`));
    t.destroy();
  });
});

describe('401 and 403', () => {
  for (const status of [401, 403]) {
    it(`${status} is warned about once, whatever the number of batches, logs or spans`, async () => {
      const refuse = async () => {
        throw new HttpError(status, 'no');
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const t = new BatchTransport({ inner: { sendLogs: refuse, sendSpans: refuse, flush: async () => {} }, flushInterval: 1e9, batchSize: 1, debug: true });
      for (const i of range(0, 5)) await t.sendLogs([log(i)]);
      await t.sendSpans([{ traceId: 't', spanId: 's', name: 'n', status: 'ok', startTime: 1, attributes: {} } as Span]);
      expect(warn.mock.calls.filter(([m]) => /API key|401|403/.test(String(m)))).toHaveLength(1);
      t.destroy();
    });
  }
});

describe('the request timeout', () => {
  it('covers the whole request: headers arriving do not stop it', async () => {
    const s = createServer((_req, res) => {
      res.writeHead(503);
      res.write('{'); // and never the rest
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const http = new LogtideHttpTransport({ apiUrl: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, apiKey: 'k' }, { timeoutMs: 100 });
    const started = Date.now();
    await expect(http.sendLogs([log(0)])).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
    s.closeAllConnections();
    s.close();
  });
});
