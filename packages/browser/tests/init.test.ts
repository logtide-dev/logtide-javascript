import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { InternalLogEntry, Integration, Span, Transport } from '@logtide/types';
import { hub } from '@logtide/core';
import { initLogtide } from '../src/init';
import { isBotTracingSuppressed, setBotTracingSuppressed } from '../src/bots';

const DSN = 'https://lp_key@api.logtide.dev/proj';

describe('initLogtide', () => {
  beforeEach(async () => {
    await hub.close();
  });

  afterEach(async () => {
    await hub.close();
  });

  it('initializes the hub client with the given service', () => {
    initLogtide({ dsn: DSN, service: 'react-frontend' });

    const client = hub.getClient();
    expect(client).not.toBeNull();
    expect(client?.service).toBe('react-frontend');
  });

  it('sets a session id on the global scope', () => {
    initLogtide({ dsn: DSN, service: 'react-frontend' });

    expect(hub.getScope().sessionId).toBeDefined();
  });

  it('installs user-provided integrations', () => {
    const setup = vi.fn();
    const custom: Integration = { name: 'custom-test', setup };

    initLogtide({ dsn: DSN, service: 'react-frontend', integrations: [custom] });

    expect(setup).toHaveBeenCalledOnce();
  });

  it('applies a default service when none is provided in options', () => {
    initLogtide({ dsn: DSN }, { defaultService: 'nextjs' });

    expect(hub.getClient()?.service).toBe('nextjs');
  });

  it('prefers the explicit service over the default', () => {
    initLogtide({ dsn: DSN, service: 'my-app' }, { defaultService: 'nextjs' });

    expect(hub.getClient()?.service).toBe('my-app');
  });
});

describe('initLogtide ignoreBots', () => {
  const BOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  const spans: Span[] = [];
  const logs: InternalLogEntry[] = [];
  const transport: Transport = {
    async sendLogs(l) { logs.push(...l); },
    async sendSpans(s) { spans.push(...s); },
    async flush() {},
  };

  beforeEach(async () => {
    await hub.close();
    spans.length = 0;
    logs.length = 0;
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn().mockResolvedValue(new Response('ok'));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    await hub.close();
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
    setBotTracingSuppressed(false);
  });

  it('leaves fetch alone and marks tracing suppressed for a crawler, but keeps error capture', async () => {
    vi.stubGlobal('navigator', { userAgent: BOT });
    initLogtide({ dsn: DSN, service: 's', transport, browser: { fetchTracing: true, offlineResilience: false } });

    expect(isBotTracingSuppressed()).toBe(true);
    await fetch('/api/x');
    expect(spans).toHaveLength(0);
    expect(fetchMock.mock.calls[0][1]).toBeUndefined();

    hub.captureError(new Error('still captured'));
    expect(logs.some((l) => l.message === 'still captured')).toBe(true);
  });

  it('traces crawlers when browser.ignoreBots is false', async () => {
    vi.stubGlobal('navigator', { userAgent: BOT });
    initLogtide({ dsn: DSN, service: 's', transport, browser: { fetchTracing: true, ignoreBots: false, offlineResilience: false } });

    expect(isBotTracingSuppressed()).toBe(false);
    await fetch('/api/x');
    expect(spans).toHaveLength(1);
  });

  it('keeps tracing for ordinary browsers by default', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0.0.0 Safari/537.36' });
    initLogtide({ dsn: DSN, service: 's', transport, browser: { fetchTracing: true, offlineResilience: false } });

    expect(isBotTracingSuppressed()).toBe(false);
    await fetch('/api/x');
    expect(spans).toHaveLength(1);
  });
});
