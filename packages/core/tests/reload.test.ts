// Import time, idle timers, and a module reloaded in the same process
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InternalLogEntry } from '@logtide/types';

let sent: Array<{ key: string; message: string }>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  delete (globalThis as any)[Symbol.for('@logtide/core.clients')];
  sent = [];
  vi.stubGlobal('fetch', async (_url: string, init: any) => {
    const logs: InternalLogEntry[] = JSON.parse(init.body).logs ?? [];
    sent.push(...logs.map((l) => ({ key: init.headers['X-API-Key'], message: l.message })));
    return new Response('{}');
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const load = async () => {
  vi.resetModules();
  return (await import('../src/hub')).hub;
};
const options = { apiUrl: 'http://x', apiKey: 'k', service: 's' };
const messages = () => sent.map((s) => s.message);

describe('nothing is done when the module is imported', () => {
  it('draws no random value and starts no timer, until first use', async () => {
    const random = vi.spyOn(crypto, 'getRandomValues');
    const math = vi.spyOn(Math, 'random');
    const hub = await load();
    hub.init(options);
    expect(random).not.toHaveBeenCalled();
    expect(math).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    // the global scope has no trace of its own
    expect(hub.getScope().traceId).toBe('');
    expect(random).not.toHaveBeenCalled();
    await hub.close();
  });
});

describe('the flush timer', () => {
  it('runs only while something is waiting', async () => {
    const hub = await load();
    const client = hub.init(options);
    for (const round of [1, 2]) {
      client.captureLog('info', `m${round}`);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(messages()).toHaveLength(round);
      expect(vi.getTimerCount()).toBe(0);
    }
    await hub.close();
  });

  it('is started again when the runtime dropped it without a word', async () => {
    const hub = await load();
    const client = hub.init(options);
    client.captureLog('info', 'm1');
    vi.clearAllTimers(); // as an edge runtime does with the timers of a finished request
    vi.setSystemTime(Date.now() + 60_000);
    client.captureLog('info', 'm2');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages()).toEqual(['m1', 'm2']);
    await hub.close();
  });
});

describe('a new init in the same process (hot reload)', () => {
  it('sends what the previous client held and removes its hooks, leaving it able to send', async () => {
    const { ConsoleIntegration } = await import('../src/integrations/console');
    const original = console.log;
    const first = await load();
    const old = first.init({ ...options, integrations: [new ConsoleIntegration()] });
    old.captureLog('info', 'held');
    const wrapped = console.log;
    expect(wrapped).not.toBe(original);

    const second = await load();
    const next = second.init(options);
    expect(next).not.toBe(old);
    await vi.advanceTimersByTimeAsync(0);
    expect(messages()).toEqual(['held']);
    expect(console.log).not.toBe(wrapped);
    // another bundled copy of the SDK may still be logging through the first client
    old.captureLog('info', 'late');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages()).toEqual(['held', 'late']);
    expect(vi.getTimerCount()).toBe(0);
    await second.close();
  });

  it('does not touch a client with another key or service', async () => {
    const { ConsoleIntegration } = await import('../src/integrations/console');
    const first = await load();
    const old = first.init({ ...options, integrations: [new ConsoleIntegration()] });
    const wrapped = console.log;
    const second = await load();
    second.init({ ...options, apiKey: 'other' });
    expect(console.log).toBe(wrapped);
    await old.close();
    await second.close();
  });
});
