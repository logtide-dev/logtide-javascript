import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OfflineTransport } from '../src/transport/offline-transport';
import type { InternalLogEntry, Span, Transport } from '@logtide/types';

function createMockTransport(): Transport & {
  logs: InternalLogEntry[];
  spans: Span[];
  failNext: boolean;
} {
  const mock = {
    logs: [] as InternalLogEntry[],
    spans: [] as Span[],
    failNext: false,
    async sendLogs(logs: InternalLogEntry[]) {
      if (mock.failNext) {
        mock.failNext = false;
        throw new Error('Network error');
      }
      mock.logs.push(...logs);
    },
    async sendSpans(spans: Span[]) {
      if (mock.failNext) {
        mock.failNext = false;
        throw new Error('Network error');
      }
      mock.spans.push(...spans);
    },
    async flush() {},
  };
  return mock;
}

function makeLog(msg: string): InternalLogEntry {
  return {
    service: 'test',
    level: 'info',
    message: msg,
    time: new Date().toISOString(),
  };
}

function makeSpan(name: string): Span {
  return {
    traceId: 'trace-1',
    spanId: 'span-1',
    name,
    status: 'ok',
    startTime: Date.now(),
    attributes: {},
  };
}

describe('OfflineTransport', () => {
  let inner: ReturnType<typeof createMockTransport>;
  let transport: OfflineTransport;

  beforeEach(() => {
    inner = createMockTransport();
    // Mock navigator.onLine
    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true });
  });

  afterEach(() => {
    transport?.destroy();
  });

  it('forwards logs to inner transport when online', async () => {
    transport = new OfflineTransport({ inner });

    await transport.sendLogs([makeLog('hello')]);
    expect(inner.logs).toHaveLength(1);
    expect(inner.logs[0].message).toBe('hello');
  });

  it('forwards spans to inner transport when online', async () => {
    transport = new OfflineTransport({ inner });

    await transport.sendSpans([makeSpan('test-span')]);
    expect(inner.spans).toHaveLength(1);
  });

  it('buffers logs when offline', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    transport = new OfflineTransport({ inner });

    await transport.sendLogs([makeLog('offline-log')]);
    // Should not reach inner
    expect(inner.logs).toHaveLength(0);
  });

  it('buffers spans when offline', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    transport = new OfflineTransport({ inner });

    await transport.sendSpans([makeSpan('offline-span')]);
    expect(inner.spans).toHaveLength(0);
  });

  it('flushes buffers when coming back online', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    transport = new OfflineTransport({ inner });

    await transport.sendLogs([makeLog('buffered')]);
    expect(inner.logs).toHaveLength(0);

    // Simulate coming back online
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    globalThis.dispatchEvent(new Event('online'));

    // Allow async flush
    await new Promise((r) => setTimeout(r, 10));

    expect(inner.logs).toHaveLength(1);
    expect(inner.logs[0].message).toBe('buffered');
  });

  it('buffers when send fails despite navigator.onLine', async () => {
    transport = new OfflineTransport({ inner });
    inner.failNext = true;

    await transport.sendLogs([makeLog('failing')]);
    // Should be buffered, not in inner
    expect(inner.logs).toHaveLength(0);
  });

  it('respects maxBufferSize', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    transport = new OfflineTransport({ inner, maxBufferSize: 2 });

    await transport.sendLogs([makeLog('one'), makeLog('two'), makeLog('three')]);

    // Flush to see how many were buffered
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    await transport.flush();

    // the newest are kept
    expect(inner.logs).toHaveLength(2);
    expect(inner.logs[0].message).toBe('two');
    expect(inner.logs[1].message).toBe('three');
  });

  it('flush() flushes offline buffer and inner', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    transport = new OfflineTransport({ inner });

    await transport.sendLogs([makeLog('pending')]);

    const innerFlushSpy = vi.spyOn(inner, 'flush');
    await transport.flush();

    // Logs should have been flushed from buffer to inner
    expect(inner.logs).toHaveLength(1);
    expect(innerFlushSpy).toHaveBeenCalled();
  });

  it('destroy removes event listeners and calls inner destroy', () => {
    const destroyFn = vi.fn();
    const innerWithDestroy = { ...inner, destroy: destroyFn };
    transport = new OfflineTransport({ inner: innerWithDestroy });

    transport.destroy();
    expect(destroyFn).toHaveBeenCalled();
  });

  it('uses sendBeacon on pagehide when beaconUrl is set', async () => {
    const sendBeaconSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', { value: sendBeaconSpy, configurable: true });

    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    transport = new OfflineTransport({
      inner,
      beaconUrl: 'https://api.logtide.dev/api/v1/ingest',
      apiKey: 'lp_test',
    });

    await transport.sendLogs([makeLog('beacon-log')]);

    // Simulate pagehide
    globalThis.dispatchEvent(new Event('pagehide'));

    expect(sendBeaconSpy).toHaveBeenCalled();
    const [url, blob] = sendBeaconSpy.mock.calls[0];
    expect(url).toBe('https://api.logtide.dev/api/v1/ingest');
    expect(blob).toBeInstanceOf(Blob);
  });

  it('drains the inner transport pending logs into the beacon on pagehide', async () => {
    const sendBeaconSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', { value: sendBeaconSpy, configurable: true });
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });

    // Inner batch transport holding one unsent log (up to a full flush
    // interval of data sits there when the page dies).
    const pendingLog = makeLog('still-batched');
    const drainable = {
      ...inner,
      drainPendingLogs: vi.fn().mockReturnValue([pendingLog]),
    };

    transport = new OfflineTransport({
      inner: drainable,
      beaconUrl: 'https://api.logtide.dev/api/v1/ingest',
      apiKey: 'lp_test',
    });

    globalThis.dispatchEvent(new Event('pagehide'));

    expect(drainable.drainPendingLogs).toHaveBeenCalled();
    expect(sendBeaconSpy).toHaveBeenCalledTimes(1);
    const blob = sendBeaconSpy.mock.calls[0][1] as Blob;
    const payload = JSON.parse(await blob.text());
    expect(payload.logs).toHaveLength(1);
    expect(payload.logs[0].message).toBe('still-batched');
  });

  describe('spans on page teardown', () => {
    const withSpanFlush = () => ({ ...inner, flushSpansOnUnload: vi.fn() });
    const setVisibility = (state: 'hidden' | 'visible') =>
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    afterEach(() => setVisibility('visible'));

    it('flushes pending spans on pagehide', () => {
      const withFlush = withSpanFlush();
      transport = new OfflineTransport({ inner: withFlush });
      globalThis.dispatchEvent(new Event('pagehide'));
      expect(withFlush.flushSpansOnUnload).toHaveBeenCalledTimes(1);
    });

    it('flushes pending spans when the page becomes hidden, not when it becomes visible', () => {
      const withFlush = withSpanFlush();
      transport = new OfflineTransport({ inner: withFlush });
      setVisibility('visible');
      globalThis.dispatchEvent(new Event('visibilitychange'));
      expect(withFlush.flushSpansOnUnload).not.toHaveBeenCalled();
      setVisibility('hidden');
      globalThis.dispatchEvent(new Event('visibilitychange'));
      expect(withFlush.flushSpansOnUnload).toHaveBeenCalledTimes(1);
    });

    it('does not throw when the inner transport cannot flush spans or throws', () => {
      transport = new OfflineTransport({ inner });
      expect(() => globalThis.dispatchEvent(new Event('pagehide'))).not.toThrow();
      transport.destroy();
      const throwing = { ...inner, flushSpansOnUnload: () => { throw new Error('boom'); } };
      transport = new OfflineTransport({ inner: throwing });
      expect(() => globalThis.dispatchEvent(new Event('pagehide'))).not.toThrow();
    });

    it('removes its listeners on destroy, so a re-init does not flush twice', () => {
      const first = withSpanFlush();
      const a = new OfflineTransport({ inner: first });
      a.destroy();
      const second = withSpanFlush();
      transport = new OfflineTransport({ inner: second });
      setVisibility('hidden');
      globalThis.dispatchEvent(new Event('visibilitychange'));
      globalThis.dispatchEvent(new Event('pagehide'));
      expect(first.flushSpansOnUnload).not.toHaveBeenCalled();
      expect(second.flushSpansOnUnload).toHaveBeenCalledTimes(2); // one per event, each once
    });

    it('registers one listener per event per instance', () => {
      const spy = vi.spyOn(globalThis, 'addEventListener');
      transport = new OfflineTransport({ inner });
      const names = spy.mock.calls.map((c) => c[0]);
      expect(names.filter((n) => n === 'pagehide')).toHaveLength(1);
      expect(names.filter((n) => n === 'visibilitychange')).toHaveLength(1);
      spy.mockRestore();
    });
  });

  it('does not throw without window or document', () => {
    const addEventListener = globalThis.addEventListener;
    // @ts-expect-error simulate an environment without event targets
    globalThis.addEventListener = undefined;
    try {
      expect(() => { transport = new OfflineTransport({ inner }); transport.destroy(); }).not.toThrow();
    } finally {
      globalThis.addEventListener = addEventListener;
    }
  });
});

describe('OfflineTransport: a page hidden or closed with a backlog', () => {
  const big = (i: number) => ({ service: 's', level: 'info' as const, message: `m${i}`, time: new Date().toISOString(), metadata: { pad: 'x'.repeat(1000) } });

  const setup = (backlog: number, over: Record<string, unknown> = {}, accepted = true) => {
    const beacons: string[][] = [];
    const sizes: number[] = [];
    const blobs: Blob[] = [];
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: vi.fn((_url: string, blob: Blob) => {
        blobs.push(blob);
        sizes.push(blob.size);
        return accepted;
      }),
    });
    let queue = Array.from({ length: backlog }, (_, i) => big(i));
    const counted = { beaconed: 0, dropped: 0 };
    const inner = {
      sendLogs: vi.fn(async () => {}),
      flush: async () => {},
      drainPendingLogs: () => queue.splice(0),
      keepUnsentLogs: (logs: any[]) => void queue.push(...logs),
      countUnload: (beaconed: number, dropped: number) => {
        counted.beaconed += beaconed;
        counted.dropped += dropped;
      },
      ...over,
    };
    const transport = new OfflineTransport({ inner, beaconUrl: 'https://x/api/v1/ingest' });
    const messages = async () => {
      for (const blob of blobs.splice(0)) beacons.push(JSON.parse(await blob.text()).logs.map((l: any) => l.message));
      return beacons;
    };
    return { transport, beacons: messages, sizes, counted, queue: () => queue.map((l) => l.message) };
  };
  const hide = () => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    globalThis.dispatchEvent(new Event('visibilitychange'));
  };
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `m${from + i}`);

  it('beacons only what fits, newest first, and keeps the rest', async () => {
    const page = setup(500);
    hide();
    const [beacon, ...more] = await page.beacons();
    expect(more).toEqual([]);
    expect(page.sizes[0]).toBeLessThanOrEqual(61_000);
    expect(beacon.length).toBeGreaterThan(30);
    expect(beacon).toEqual(range(500 - beacon.length, 500));
    expect(page.queue()).toEqual(range(0, 500 - beacon.length));
    expect(page.counted).toEqual({ beaconed: beacon.length, dropped: 0 });
    page.transport.destroy();
  });

  it('keeps everything when the server is down, and does not beacon the same entries twice', async () => {
    const page = setup(500, { serverUnreachable: () => true });
    hide();
    hide();
    const all = (await page.beacons()).flat();
    expect(new Set(all).size).toBe(all.length);
    expect(page.queue()).toEqual(range(0, 500));
    page.transport.destroy();
  });

  it('counts what stays behind when the page is closed for good', async () => {
    const page = setup(500);
    globalThis.dispatchEvent(new Event('pagehide'));
    const [beacon] = await page.beacons();
    expect(page.counted).toEqual({ beaconed: beacon.length, dropped: 500 - beacon.length });
    page.transport.destroy();
  });

  it('keeps what the browser refuses to take', async () => {
    const page = setup(10, {}, false);
    hide();
    expect(page.queue()).toEqual(range(0, 10));
    expect(page.counted.beaconed).toBe(0);
    page.transport.destroy();
  });
});
