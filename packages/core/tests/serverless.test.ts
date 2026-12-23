// Runtimes that freeze, have no working timers, or drop the I/O of a finished request
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchTransport } from '../src/transport/batch';
import type { InternalLogEntry } from '@logtide/types';

const log = (message: string): InternalLogEntry => ({ service: 's', level: 'info', message, time: new Date(0).toISOString() });
const many = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => log(`m${from + i}`));

afterEach(() => vi.useRealTimers());

/** An inner transport whose requests are settled by hand. */
function manual() {
  const requests: Array<{ messages: string[]; ok: () => void; fail: (e: Error) => void }> = [];
  return {
    requests,
    inner: {
      sendLogs: (logs: InternalLogEntry[]) =>
        new Promise<void>((ok, fail) => requests.push({ messages: logs.map((l) => l.message), ok, fail })),
      flush: async () => {},
    },
  };
}
const turn = () => new Promise((r) => setTimeout(r, 0));

describe('flush before a function freezes', () => {
  it('waits for what was queued behind the request already in flight', async () => {
    const { inner, requests } = manual();
    const t = new BatchTransport({ inner, batchSize: 2, flushInterval: 1e9 });
    void t.sendLogs(many(0, 2));
    void t.sendLogs(many(2, 3));
    let flushed = false;
    const flushing = t.flush().then(() => (flushed = true));
    requests[0].ok();
    await turn();
    expect(flushed).toBe(false);
    expect(requests.map((r) => r.messages)).toEqual([['m0', 'm1'], ['m2']]);
    requests[1].ok();
    await flushing;
    t.destroy();
  });
});

describe('a request or a timer that never comes back', () => {
  it('a request that never settles is given up on, without any timer firing', async () => {
    vi.useFakeTimers();
    const { inner, requests } = manual();
    const t = new BatchTransport({ inner, batchSize: 2, flushInterval: 1e9 });
    void t.sendLogs(many(0, 2)); // its promise is dropped by the runtime
    await t.sendLogs(many(2, 3));
    expect(requests).toHaveLength(1);
    vi.setSystemTime(Date.now() + 40_000);
    void t.sendLogs(many(3, 4));
    expect(requests.map((r) => r.messages)).toEqual([['m0', 'm1'], ['m0', 'm1']]);
    requests[1].ok();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests[2].messages).toEqual(['m2', 'm3']);
    // the answer of the abandoned request no longer counts
    requests[0].fail(new Error('late'));
    requests[2].ok();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.getStats().logs).toMatchObject({ sent: 4, dropped: 0, errors: 1 });
    expect(requests).toHaveLength(3);
    t.destroy();
  });

  it('flush() does not wait on a request that is long dead', async () => {
    vi.useFakeTimers();
    const { inner, requests } = manual();
    const t = new BatchTransport({ inner, batchSize: 1, flushInterval: 1e9 });
    void t.sendLogs(many(0, 1));
    vi.setSystemTime(Date.now() + 40_000);
    const flushing = t.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(2);
    requests[1].ok();
    await flushing;
    t.destroy();
  });

  it('a retry pause whose timer never fires does not stop delivery', async () => {
    vi.useFakeTimers();
    const { inner, requests } = manual();
    const t = new BatchTransport({ inner, batchSize: 1, flushInterval: 1e9 });
    void t.sendLogs(many(0, 1));
    requests[0].fail(new Error('down'));
    await vi.advanceTimersByTimeAsync(0);
    void t.sendLogs(many(1, 2));
    expect(requests).toHaveLength(1); // still pausing
    vi.setSystemTime(Date.now() + 60_000); // time passes, the timer does not
    void t.sendLogs(many(2, 3));
    expect(requests).toHaveLength(2);
    expect(requests[1].messages).toEqual(['m0']);
    t.destroy();
  });
});

describe('a runtime without process, TextEncoder or AbortSignal.timeout', () => {
  it('still sends', async () => {
    const encoder = globalThis.TextEncoder;
    const timeout = AbortSignal.timeout;
    const processRef = globalThis.process;
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: any) => {
      sent.push(...JSON.parse(init.body).logs);
      return { ok: true, status: 200 }; // not `new Response`: it needs TextEncoder here
    });
    try {
      vi.resetModules();
      vi.stubGlobal('TextEncoder', undefined);
      (AbortSignal as any).timeout = undefined;
      vi.stubGlobal('process', undefined);
      const { LogtideClient } = await import('../src/client');
      const client = new LogtideClient({ apiUrl: 'http://x', apiKey: 'k', service: 's' });
      client.captureLog('info', 'edge');
      await client.close();
    } finally {
      vi.stubGlobal('process', processRef);
      (AbortSignal as any).timeout = timeout;
      vi.stubGlobal('TextEncoder', encoder);
      vi.unstubAllGlobals();
    }
    expect(sent.map((l: any) => l.message)).toEqual(['edge']);
  });
});
