import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FetchTracingIntegration } from '../src/integrations/fetch-tracing';
import { hub } from '@logtide/core';
import type { InternalLogEntry, Span, Transport, Client } from '@logtide/types';

function createMockClient(): Client {
  return {
    captureError: vi.fn(),
    captureLog: vi.fn(),
    addBreadcrumb: vi.fn(),
  };
}

/** Transport that records spans synchronously so assertions can read them. */
function createRecordingTransport(): Transport & { spans: Span[]; logs: InternalLogEntry[] } {
  const spans: Span[] = [];
  const logs: InternalLogEntry[] = [];
  return {
    spans,
    logs,
    async sendLogs(entries) {
      logs.push(...entries);
    },
    async sendSpans(entries) {
      spans.push(...entries);
    },
    async flush() {},
  };
}

describe('FetchTracingIntegration', () => {
  let integration: FetchTracingIntegration;
  let transport: ReturnType<typeof createRecordingTransport>;
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    transport = createRecordingTransport();
    hub.init({ service: 'test', transport, tracesSampleRate: 1.0 });
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    integration?.teardown();
    globalThis.fetch = originalFetch;
    await hub.close();
    vi.restoreAllMocks();
  });

  it('has the correct name', () => {
    integration = new FetchTracingIntegration();
    expect(integration.name).toBe('fetch-tracing');
  });

  it('injects a traceparent header on same-origin requests', async () => {
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());

    await fetch('/api/users');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  });

  it('finishes the span with status and duration on success', async () => {
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());

    await fetch('/api/users', { method: 'POST' });

    expect(transport.spans).toHaveLength(1);
    const span = transport.spans[0];
    expect(span.name).toMatch(/^POST( \S+)?$/);
    expect(span.name).not.toContain('/api/users');
    expect(span.attributes['http.target']).toBe('/api/users');
    expect(span.status).toBe('ok');
    expect(span.attributes['http.method']).toBe('POST');
    expect(span.attributes['http.status_code']).toBe(200);
    expect(span.attributes).toHaveProperty('duration_ms');
  });

  it('marks the span as error on HTTP 5xx', async () => {
    fetchMock.mockResolvedValue(new Response('boom', { status: 502 }));
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());

    await fetch('/api/users');

    expect(transport.spans[0].status).toBe('error');
    expect(transport.spans[0].attributes['http.status_code']).toBe(502);
  });

  it('marks the span as error and rethrows on network failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());

    await expect(fetch('/api/users')).rejects.toThrow('Failed to fetch');

    expect(transport.spans[0].status).toBe('error');
    expect(transport.spans[0].attributes['http.status_code']).toBe(0);
  });

  it('does not trace cross-origin requests by default', async () => {
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());

    await fetch('https://third-party.example.com/data');

    expect(transport.spans).toHaveLength(0);
    const init = fetchMock.mock.calls[0][1] as RequestInit | undefined;
    expect(init).toBeUndefined();
  });

  it('traces cross-origin requests matching propagationTargets', async () => {
    integration = new FetchTracingIntegration({
      propagationTargets: ['https://api.example.com'],
    });
    integration.setup(createMockClient());

    await fetch('https://api.example.com/v1/things');

    expect(transport.spans).toHaveLength(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get('traceparent')).toBeTruthy();
  });

  it('never traces the LogTide API itself', async () => {
    integration = new FetchTracingIntegration({
      propagationTargets: [/.*/],
      apiUrl: 'https://api.logtide.dev',
    });
    integration.setup(createMockClient());

    await fetch('https://api.logtide.dev/api/v1/ingest');

    expect(transport.spans).toHaveLength(0);
  });

  it('preserves caller headers when injecting', async () => {
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());

    await fetch('/api/users', { headers: { Authorization: 'Bearer tok' } });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer tok');
    expect(headers.get('traceparent')).toBeTruthy();
  });

  it('starts a fresh trace per request', async () => {
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());

    await fetch('/api/one');
    await fetch('/api/two');

    expect(transport.spans).toHaveLength(2);
    expect(transport.spans[0].traceId).not.toBe(transport.spans[1].traceId);
  });

  it('sends the request untouched when the hub has no client', async () => {
    await hub.close();
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());

    await fetch('/api/users');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit | undefined;
    expect(init).toBeUndefined();
  });

  it('restores the original fetch on teardown', () => {
    integration = new FetchTracingIntegration();
    integration.setup(createMockClient());
    expect(globalThis.fetch).not.toBe(fetchMock);

    integration.teardown();

    expect(globalThis.fetch).toBe(fetchMock);
  });
});

describe('FetchTracingIntegration tracing contract', () => {
  let integration: FetchTracingIntegration;
  let transport: ReturnType<typeof createRecordingTransport>;
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  const start = (rate = 1.0) => {
    transport = createRecordingTransport();
    hub.init({ service: 'test', transport, tracesSampleRate: rate });
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    integration = new FetchTracingIntegration({ propagationTargets: ['https://api.example.com'] });
    integration.setup(createMockClient());
  };

  afterEach(async () => {
    integration?.teardown();
    globalThis.fetch = originalFetch;
    await hub.close();
    vi.restoreAllMocks();
  });

  it('records a client span named with the method and host, never the path or query', async () => {
    start();
    await fetch('https://api.example.com/v1/users/42?token=abc', { method: 'POST' });
    const span = transport.spans[0];
    expect(span.kind).toBe('client');
    expect(span.name).toBe('POST api.example.com');
    expect(span.name).not.toContain('42');
    expect(span.attributes['http.target']).toBe('/v1/users/42');
    expect(span.parentSpanId).toBeUndefined();
  });

  it('an unsampled request still sends a valid traceparent: real span id, flag 00, nothing exported', async () => {
    start(0);
    await fetch('https://api.example.com/v1/things');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const tp = new Headers(init.headers).get('traceparent')!;
    expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
    expect(tp).not.toContain('0000000000000000');
    expect(transport.spans).toHaveLength(0);
  });

  it('a sampled request sends flag 01 with the id of the exported span', async () => {
    start(1);
    await fetch('https://api.example.com/v1/things');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const tp = new Headers(init.headers).get('traceparent')!;
    expect(tp).toBe(`00-${transport.spans[0].traceId}-${transport.spans[0].spanId}-01`);
  });

  it('sends the ot=th tracestate with the traceparent when the rate is below 1', async () => {
    start(0.999999);
    for (let i = 0; i < 20 && transport.spans.length === 0; i++) await fetch('https://api.example.com/x');
    const calls = fetchMock.mock.calls;
    const kept = calls.find((c) => transport.spans.some((s) => (c[1] as RequestInit).headers && new Headers((c[1] as RequestInit).headers).get('traceparent')?.includes(s.spanId)));
    expect(kept).toBeDefined();
    expect(new Headers((kept![1] as RequestInit).headers).get('tracestate')).toMatch(/^ot=th:/);
    expect(transport.spans[0].traceState).toMatch(/^ot=th:/);
  });

  it('records the failure as an exception event', async () => {
    start();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(fetch('https://api.example.com/v1/x')).rejects.toThrow();
    const span = transport.spans[0];
    expect(span).toMatchObject({ status: 'error', statusMessage: 'Failed to fetch' });
    expect(span.events!.find((e) => e.name === 'exception')!.attributes).toMatchObject({ 'exception.type': 'TypeError' });
  });
});

describe('FetchTracingIntegration: sanitizeUrl and bots', () => {
  let integration: FetchTracingIntegration;
  let transport: ReturnType<typeof createRecordingTransport>;
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  const client: Client = { captureError: vi.fn(), captureLog: vi.fn(), addBreadcrumb: vi.fn() };

  beforeEach(() => {
    transport = createRecordingTransport();
    hub.init({ service: 'test', transport, tracesSampleRate: 1.0 });
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    integration?.teardown();
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
    await hub.close();
  });

  it('records the URL as it is without sanitizeUrl', async () => {
    integration = new FetchTracingIntegration();
    integration.setup(client);
    await fetch('/api/reset/tok123?x=1');
    expect(transport.spans[0].attributes['http.url']).toContain('/api/reset/tok123?x=1');
    expect(transport.spans[0].attributes['http.target']).toBe('/api/reset/tok123');
  });

  it('applies sanitizeUrl to http.url and http.target, not to the request', async () => {
    integration = new FetchTracingIntegration({
      sanitizeUrl: (url) => {
        url.pathname = url.pathname.replace(/\/reset\/[^/]+/, '/reset/:token');
        url.search = '';
        return url;
      },
    });
    integration.setup(client);
    await fetch('/api/reset/tok123?x=1');

    const attrs = transport.spans[0].attributes;
    expect(attrs['http.url']).toMatch(/\/api\/reset\/:token$/);
    expect(attrs['http.target']).toBe('/api/reset/:token');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/reset/tok123?x=1');
  });

  it('accepts a string result', async () => {
    integration = new FetchTracingIntegration({ sanitizeUrl: (u) => `${u.origin}/redacted` });
    integration.setup(client);
    await fetch('/api/reset/tok123');
    expect(transport.spans[0].attributes['http.url']).toMatch(/\/redacted$/);
    expect(transport.spans[0].attributes['http.target']).toBe('/redacted');
  });

  it('falls back to the origin when sanitizeUrl throws', async () => {
    integration = new FetchTracingIntegration({ sanitizeUrl: () => { throw new Error('bad'); } });
    integration.setup(client);
    await fetch('/api/reset/tok123');
    const attrs = transport.spans[0].attributes;
    expect(String(attrs['http.url'])).not.toContain('tok123');
    expect(attrs['http.target']).toBe('/');
  });

  it('creates no span and sends no traceparent for a crawler by default', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
    integration = new FetchTracingIntegration();
    integration.setup(client);
    expect(globalThis.fetch).toBe(fetchMock);
    await fetch('/api/users');
    expect(transport.spans).toHaveLength(0);
    expect(fetchMock.mock.calls[0][1]).toBeUndefined();
  });

  it('treats navigator.webdriver as a bot', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/120', webdriver: true });
    integration = new FetchTracingIntegration();
    integration.setup(client);
    await fetch('/api/users');
    expect(transport.spans).toHaveLength(0);
  });

  it('traces a crawler when ignoreBots is false', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Googlebot/2.1' });
    integration = new FetchTracingIntegration({ ignoreBots: false });
    integration.setup(client);
    await fetch('/api/users');
    expect(transport.spans).toHaveLength(1);
  });
});
