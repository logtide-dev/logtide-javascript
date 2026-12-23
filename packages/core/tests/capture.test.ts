// What a log carries: no invented trace id, a copy taken at capture, contract shapes
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InternalLogEntry, Span } from '@logtide/types';
import { hub } from '../src/hub';
import { traceHeadersFor } from '../src/server-span';
import { serializeError } from '../src/utils/error-serializer';
import { ConsoleIntegration } from '../src/integrations/console';

let logs: InternalLogEntry[];
let spans: Span[];
const transport = {
  sendLogs: async (l: InternalLogEntry[]) => void logs.push(...l),
  sendSpans: async (s: Span[]) => void spans.push(...s),
  flush: async () => {},
};
const init = (over: Record<string, unknown> = {}) => hub.init({ service: 's', transport, ...over });
beforeEach(() => {
  logs = [];
  spans = [];
});
afterEach(async () => {
  await hub.close();
  hub.getScope().clear();
  vi.restoreAllMocks();
});
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('a log outside any span', () => {
  it('has no trace id and no span id, through the hub or with the global scope', () => {
    const client = init();
    hub.captureLog('info', 'a');
    client.captureLog('info', 'b', {}, hub.getScope());
    hub.captureError(new Error('c'));
    client.captureLog('info', 'd');
    expect(logs.map((l) => [l.trace_id, l.span_id])).toEqual(Array(4).fill([undefined, undefined]));
    expect(traceHeadersFor(hub.getScope())).toEqual({});
  });

  it('each span started on the global scope is a trace of its own, and its logs carry it', async () => {
    const client = init();
    const seen: string[] = [];
    for (const name of ['one', 'two']) {
      await client.withSpan(name, hub.getScope(), async (span) => {
        seen.push(span.traceId);
        hub.captureLog('info', name);
        await client.withSpan(`${name}-child`, hub.getScope(), async (child) => {
          expect(child.traceId).toBe(span.traceId);
          expect(child.parentSpanId).toBe(span.spanId);
        });
      });
      hub.captureLog('info', `after ${name}`);
    }
    expect(seen[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(seen[0]).not.toBe(seen[1]);
    expect(logs.map((l) => l.trace_id)).toEqual([seen[0], undefined, seen[1], undefined]);
  });

  it('spans that overlap on the global scope leave nothing behind', async () => {
    const client = init();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = client.withSpan('first', hub.getScope(), () => tick());
    const second = client.withSpan('second', hub.getScope(), () => gate);
    await first;
    release();
    await second;
    hub.captureLog('info', 'after');
    expect([logs[0].trace_id, logs[0].span_id, hub.getScope().spanId]).toEqual([undefined, undefined, undefined]);
  });

  it('a child span without a span to hang from starts a new trace', () => {
    const client = init();
    const a = client.startChildSpan('a', hub.getScope());
    const b = client.startChildSpan('b', hub.getScope());
    expect(a.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.traceId).not.toBe(b.traceId);
  });
});

describe('a log is a copy taken at capture', () => {
  it('what changes afterwards does not reach it: tags, user, extras, metadata, breadcrumbs', () => {
    init();
    const scope = hub.getScope();
    scope.setTag('tier', 'gold');
    scope.setUser({ id: 'u1' });
    const extra = { n: 1 };
    scope.setExtra('cart', extra);
    const meta = { nested: { list: [1] } };
    const data = { step: 1 };
    hub.addBreadcrumb({ type: 'custom', message: 'b', timestamp: 1, data });
    hub.captureLog('info', 'first', meta);
    scope.setTag('region', 'eu');
    scope.tags.tier = 'lead';
    scope.user!.id = 'u2';
    extra.n = 2;
    meta.nested.list.push(2);
    data.step = 2;
    expect(logs[0].metadata).toMatchObject({
      tags: { tier: 'gold' },
      user: { id: 'u1' },
      cart: { n: 1 },
      nested: { list: [1] },
      breadcrumbs: [{ data: { step: 1 } }],
    });
    expect((logs[0].metadata as any).tags).toEqual({ tier: 'gold' });
  });

  it('writes maps, sets, functions, binary and odd numbers as something readable', () => {
    init();
    class Thing {
      x = 1;
    }
    const circular: any = {};
    circular.self = circular;
    hub.captureLog('info', 'kinds', {
      map: new Map<unknown, unknown>([['a', 1], [2, new Set(['b'])]]),
      set: new Set([1, 2]),
      fn: function named() {},
      arrow: [() => 1],
      sym: Symbol('s'),
      big: 10n,
      nan: NaN,
      bytes: new Uint8Array([1, 2, 3]),
      err: new TypeError('bad'),
      obj: new Thing(),
      circular,
      when: new Date(0),
      broken: { get x(): string { throw new Error('no'); } },
    });
    expect(logs[0].metadata).toMatchObject({
      map: { a: 1, 2: ['b'] },
      set: [1, 2],
      fn: '[Function named]',
      arrow: ['[Function anonymous]'],
      sym: 'Symbol(s)',
      big: '10',
      nan: 'NaN',
      bytes: '[binary 3 bytes]',
      err: { type: 'TypeError', message: 'bad' },
      obj: { x: 1 },
      circular: { self: '[circular]' },
      when: '1970-01-01T00:00:00.000Z',
      broken: { x: '[unreadable]' },
    });
  });

  it('trims a metadata field over 10 KiB and says so', () => {
    init();
    hub.captureLog('info', 'huge', { blob: 'x'.repeat(200_000), deep: { a: 'y'.repeat(50_000) }, many: Array(20_000).fill(1), after: 'still here' });
    const meta = logs[0].metadata as any;
    expect(meta.after).toBe('still here');
    expect(meta._truncated).toBe(true);
    for (const key of ['blob', 'deep', 'many']) expect(JSON.stringify(meta[key]).length).toBeLessThanOrEqual(10_240);
    expect(meta.blob).toMatch(/^x{1000}/);
    expect(meta.deep.a).toMatch(/^y{1000}/);
    expect(JSON.stringify(meta).length).toBeLessThan(100 * 1024);
  });

  it('keeps an oversized exception a structured exception', () => {
    init();
    const error = new Error('m'.repeat(100));
    error.stack = `Error: m\n${Array.from({ length: 300 }, (_, i) => `    at fn${i} (/a/very/long/path/to/some/module-${i}.js:${i}:1)`).join('\n')}`;
    hub.captureError(error);
    const exception = (logs[0].metadata as any).exception;
    expect(JSON.stringify(exception).length).toBeLessThanOrEqual(10_240);
    expect(exception.message).toHaveLength(100);
    // what is dropped for size is the outermost end
    expect(exception.stacktrace[0].function).toBe('fn0');
  });
});

describe('exceptions', () => {
  /** The line that throws, more than 100 calls deep. */
  const thrownDeep = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 300;
    const throwingLine = () => {
      throw new Error('deep');
    };
    const down = (n: number): never => (n === 0 ? throwingLine() : down(n - 1));
    try {
      return down(150);
    } catch (error) {
      return error as Error;
    } finally {
      Error.stackTraceLimit = limit;
    }
  };

  it('keep the throwing line at stacktrace[0], also more than 100 calls deep', () => {
    const frames = serializeError(thrownDeep()).stacktrace!;
    expect(frames).toHaveLength(100);
    expect(frames[0].function).toContain('throwingLine');
    expect(frames[1].function).toContain('down');
  });

  it('are nodejs, frames innermost first as published, at most 100 of them', () => {
    const error = new Error('x');
    error.stack = `Error: x\n    at inner (/a.js:1:1)\n    at outer (/b.js:2:2)`;
    const out = serializeError(error);
    expect(out.language).toBe('nodejs');
    expect(out.stacktrace!.map((f) => f.function)).toEqual(['inner', 'outer']);
    expect(serializeError('s').language).toBe('nodejs');
    expect(serializeError({ message: 'o' }).language).toBe('nodejs');
    error.stack = `Error: x\n${Array.from({ length: 150 }, (_, i) => `    at f${i} (/a.js:1:1)`).join('\n')}`;
    const long = serializeError(error).stacktrace!;
    expect([long.length, long[0].function, long[99].function]).toEqual([100, 'f0', 'f99']);
  });

  it('follow at most 10 causes and stop on a cycle', () => {
    let error = new Error('0');
    for (let i = 1; i < 15; i++) error = new Error(String(i), { cause: error });
    const depth = (e: any): number => (e.cause ? 1 + depth(e.cause) : 0);
    expect(depth(serializeError(error))).toBe(10);
    const loop = new Error('loop');
    (loop as any).cause = loop;
    expect(depth(serializeError(loop))).toBe(0);
  });
});

describe('console capture', () => {
  it('leaves breadcrumbs on the logs that follow, also through the hub', () => {
    const client = init({ integrations: [new ConsoleIntegration()] });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    console.log('seen on the console');
    hub.addBreadcrumb({ type: 'custom', message: 'mine', timestamp: Date.now() });
    hub.captureLog('info', 'after');
    const crumbs = (logs[0].metadata as any).breadcrumbs.map((b: any) => b.message);
    expect(crumbs).toEqual(['seen on the console', 'mine']);
    expect(client).toBeDefined();
  });

  it('never makes console.log throw', () => {
    init({ integrations: [new ConsoleIntegration()] });
    const circular: any = {};
    circular.self = circular;
    expect(() => console.debug(circular, 10n, undefined)).not.toThrow();
  });
});

describe('a refused key', () => {
  it('is warned about once for logs and spans together', async () => {
    vi.stubGlobal('fetch', async () => new Response('no', { status: 401 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = hub.init({ apiUrl: 'http://x', apiKey: 'bad', service: 's', debug: true });
    client.captureLog('info', 'a');
    client.finishSpan(client.startSpan({ name: 'n' }).spanId);
    await client.flush();
    expect(warn.mock.calls.filter(([m]) => /401/.test(String(m)))).toHaveLength(1);
    vi.unstubAllGlobals();
  });
});
