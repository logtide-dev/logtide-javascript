import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createMockServer, waitForLogs, waitForSpans, buildMockDSN } from 'logtide-mock-server/test-utils';
import { hub } from '@logtide/core';
import Elysia from 'elysia';
import { createApp } from '../src/app.js';
import { logtide } from '@logtide/elysia/next';

describe('Elysia 2 + @logtide/elysia/next smoke test', () => {
  let mockServer: ReturnType<typeof createMockServer>;
  let mockUrl: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    mockServer = createMockServer();
    const mock = await mockServer.start();
    mockUrl = mock.url;
    app = createApp(buildMockDSN(mockUrl));
  });

  afterAll(async () => {
    await hub.close();
    await mockServer.stop();
  });

  beforeEach(() => {
    mockServer.reset();
  });

  it('should resolve the app Elysia 2 peer for the built next export', () => {
    const plugin = logtide({
      dsn: buildMockDSN(mockUrl),
      service: 'test-elysia-v2-peer-resolution',
    });

    expect(typeof Elysia.prototype.request).toBe('function');
    expect(plugin).toBeInstanceOf(Elysia);

    // logtide() initializes the global hub, so restore the app's test client for later cases.
    app = createApp(buildMockDSN(mockUrl));
  });

  it('should send logs on incoming HTTP requests', async () => {
    const response = await app.handle(new Request('http://localhost/test-log'));
    expect(response.status).toBe(200);

    const logs = await waitForLogs(mockUrl, 1);
    const log = logs.find((entry) => entry.message === 'manual log from elysia v2');
    expect(log).toBeDefined();
    expect(log!.service).toBe('test-elysia-v2');
    expect(log!.metadata?.route).toBe('/test-log');
  });

  it('should capture errors with trace context', async () => {
    const response = await app.handle(new Request('http://localhost/test-error'));
    expect(response.status).toBe(500);

    const logs = await waitForLogs(mockUrl, 1);
    const errorLog = logs.find((entry) => entry.level === 'error');
    expect(errorLog).toBeDefined();
    expect(errorLog!.service).toBe('test-elysia-v2');
    expect(errorLog!.trace_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('should send request spans', async () => {
    await app.handle(new Request('http://localhost/test-log'));

    const spans = await waitForSpans(mockUrl, 1);
    const span = spans.find((entry) => entry.name?.includes('GET /test-log'));
    expect(span).toBeDefined();
    expect(span!.serviceName).toBe('test-elysia-v2');
    expect(span!.status?.code).toBe(1);
  });
});
