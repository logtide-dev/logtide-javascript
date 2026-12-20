import { describe, it, expect, afterEach, vi } from 'vitest';
import os from 'node:os';
import { detectHostname } from '../src/utils/hostname';
import { LogtideClient } from '../src/client';
import type { InternalLogEntry, Transport } from '@logtide/types';

function transport() {
  const logs: InternalLogEntry[] = [];
  const t: Transport = {
    async sendLogs(l) { logs.push(...l); },
    async sendSpans() {},
    async flush() {},
  };
  return { t, logs };
}

afterEach(() => vi.unstubAllGlobals());

describe('detectHostname', () => {
  it('reads os.hostname() on Node', () => {
    expect(detectHostname()).toBe(os.hostname());
  });

  it('falls back to the environment when getBuiltinModule is missing', () => {
    vi.stubGlobal('process', { versions: { node: '20.0.0' }, env: { HOSTNAME: 'from-env' } });
    expect(detectHostname()).toBe('from-env');
  });

  it('returns undefined without a Node process (browser, edge)', () => {
    vi.stubGlobal('process', undefined);
    expect(detectHostname()).toBeUndefined();
    vi.stubGlobal('process', { env: { HOSTNAME: 'x' } });
    expect(detectHostname()).toBeUndefined();
  });

  it('never throws', () => {
    vi.stubGlobal('process', { versions: { node: '20' }, getBuiltinModule: () => { throw new Error('no'); } });
    expect(detectHostname()).toBeUndefined();
  });
});

describe('hostname on log entries', () => {
  it('is sent top-level and in metadata, from os.hostname() by default', async () => {
    const { t, logs } = transport();
    const client = new LogtideClient({ dsn: 'https://lp_k@api.logtide.dev', service: 's', transport: t });
    client.captureLog('info', 'x');
    expect(logs[0].hostname).toBe(os.hostname());
    expect(logs[0].metadata.hostname).toBe(os.hostname());
    await client.close();
  });

  it('the init option overrides it', async () => {
    const { t, logs } = transport();
    const client = new LogtideClient({ dsn: 'https://lp_k@api.logtide.dev', service: 's', transport: t, hostname: 'custom' });
    client.captureLog('info', 'x');
    expect(logs[0].hostname).toBe('custom');
    expect(logs[0].metadata.hostname).toBe('custom');
    await client.close();
  });

  it('does not override a hostname the caller put in the metadata', async () => {
    const { t, logs } = transport();
    const client = new LogtideClient({ dsn: 'https://lp_k@api.logtide.dev', service: 's', transport: t, hostname: 'custom' });
    client.captureLog('info', 'x', { hostname: 'caller' });
    expect(logs[0].hostname).toBe('custom');
    expect(logs[0].metadata.hostname).toBe('caller');
    await client.close();
  });

  it('an empty string sends none', async () => {
    const { t, logs } = transport();
    const client = new LogtideClient({ dsn: 'https://lp_k@api.logtide.dev', service: 's', transport: t, hostname: '' });
    client.captureLog('info', 'x');
    expect(logs[0]).not.toHaveProperty('hostname');
    expect(logs[0].metadata).not.toHaveProperty('hostname');
    await client.close();
  });

  it('sends none without a Node process', async () => {
    vi.stubGlobal('process', undefined);
    const { t, logs } = transport();
    const client = new LogtideClient({ dsn: 'https://lp_k@api.logtide.dev', service: 's', transport: t });
    client.captureLog('info', 'x');
    expect(logs[0]).not.toHaveProperty('hostname');
    expect(logs[0].metadata).not.toHaveProperty('hostname');
    vi.unstubAllGlobals();
    await client.close();
  });
});
