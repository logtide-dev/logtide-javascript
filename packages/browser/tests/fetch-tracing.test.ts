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
    expect(span.name).toBe('POST /api/users');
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
