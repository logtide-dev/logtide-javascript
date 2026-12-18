import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LogtideClient } from '../src/client';
import type { Transport, InternalLogEntry, Span } from '@logtide/types';

function createMockTransport(): Transport & {
  logs: InternalLogEntry[];
  spans: Span[];
} {
  const transport = {
    logs: [] as InternalLogEntry[],
    spans: [] as Span[],
    async sendLogs(logs: InternalLogEntry[]) {
      transport.logs.push(...logs);
    },
    async sendSpans(spans: Span[]) {
      transport.spans.push(...spans);
    },
    async flush() {},
  };
  return transport;
}

describe('LogtideClient', () => {
  let client: LogtideClient;
  let transport: ReturnType<typeof createMockTransport>;

  beforeEach(() => {
    transport = createMockTransport();
    client = new LogtideClient({
      dsn: 'https://lp_key@api.logtide.dev/proj',
      service: 'test-service',
      environment: 'test',
      release: '1.0.0',
      transport,
    });
  });

  afterEach(async () => {
    await client.close();
  });

  it('should initialize correctly', () => {
    expect(client.isInitialized).toBe(true);
    expect(client.service).toBe('test-service');
    expect(client.environment).toBe('test');
    expect(client.release).toBe('1.0.0');
  });

  it('should capture a log', () => {
    client.captureLog('info', 'hello world', { key: 'value' });

    expect(transport.logs).toHaveLength(1);
    expect(transport.logs[0].service).toBe('test-service');
    expect(transport.logs[0].level).toBe('info');
    expect(transport.logs[0].message).toBe('hello world');
    expect(transport.logs[0].metadata?.key).toBe('value');
    expect(transport.logs[0].metadata?.environment).toBe('test');
    expect(transport.logs[0].metadata?.release).toBe('1.0.0');
    expect(transport.logs[0].time).toBeDefined();
  });

  it('should capture an error from Error instance', () => {
    const err = new Error('boom');
    client.captureError(err, { extra: 'data' });

    expect(transport.logs).toHaveLength(1);
    expect(transport.logs[0].level).toBe('error');
    expect(transport.logs[0].message).toBe('boom');
    expect(transport.logs[0].metadata?.exception).toBeDefined();
    expect(transport.logs[0].metadata?.extra).toBe('data');
  });

  it('should capture an error from string', () => {
    client.captureError('string error');

    expect(transport.logs).toHaveLength(1);
    expect(transport.logs[0].message).toBe('string error');
  });

  it('should add and retrieve breadcrumbs', () => {
    client.addBreadcrumb({ type: 'http', message: 'request', timestamp: 1 });
    client.addBreadcrumb({ type: 'console', message: 'log', timestamp: 2 });

    const bcs = client.getBreadcrumbs();
    expect(bcs).toHaveLength(2);
  });

  it('should attach breadcrumbs to logs when no scope', () => {
    client.addBreadcrumb({ type: 'http', message: 'GET /api', timestamp: 1 });
    client.captureLog('info', 'test');

    const metadata = transport.logs[0].metadata as Record<string, unknown>;
    const breadcrumbs = metadata.breadcrumbs as Array<{ message: string }>;
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0].message).toBe('GET /api');
  });

  it('should use scope breadcrumbs (not the global buffer) when a scope is provided', () => {
    client.addBreadcrumb({ type: 'console', message: 'global crumb', timestamp: 1 });
    const scope = client.createScope('scoped-trace');
    scope.addBreadcrumb({ type: 'http', message: 'scoped crumb', timestamp: 2 });

    client.captureLog('info', 'scoped log', {}, scope);

    const metadata = transport.logs[0].metadata as Record<string, unknown>;
    const breadcrumbs = metadata.breadcrumbs as Array<{ message: string }>;
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0].message).toBe('scoped crumb');
  });

  it('should not install duplicate integrations with the same name', () => {
    let setupCount = 0;
    const makeIntegration = () => ({
      name: 'dup',
      setup: () => {
        setupCount++;
      },
      teardown: () => {},
    });

    client.addIntegration(makeIntegration());
    client.addIntegration(makeIntegration());

    expect(setupCount).toBe(1);
  });

  it('should start and finish spans', () => {
    const span = client.startSpan({ name: 'test-span' });

    expect(span.name).toBe('test-span');
    expect(span.traceId).toBeDefined();
    expect(span.spanId).toBeDefined();

    client.finishSpan(span.spanId, 'ok');

    expect(transport.spans).toHaveLength(1);
    expect(transport.spans[0].status).toBe('ok');
    expect(transport.spans[0].endTime).toBeDefined();
  });

  it('should finish a span with extraAttributes and events', () => {
    const span = client.startSpan({ name: 'enriched-span', attributes: { 'http.method': 'POST' } });

    client.finishSpan(span.spanId, 'ok', {
      extraAttributes: { 'http.status_code': 201 },
      events: [{ name: 'breadcrumb', timestamp: 1234567890, attributes: { type: 'http' } }],
    });

    expect(transport.spans).toHaveLength(1);
    const finished = transport.spans[0];
    expect(finished.status).toBe('ok');
    expect(finished.attributes['http.method']).toBe('POST');
    expect(finished.attributes['http.status_code']).toBe(201);
    expect(finished.events).toHaveLength(1);
    expect(finished.events![0].name).toBe('breadcrumb');
    expect(finished.events![0].timestamp).toBe(1234567890);
  });

  it('should start and finish child spans', () => {
    const scope = client.createScope('parent-trace');
    scope.spanId = 'parent-span';

    const child = client.startChildSpan('child-span', scope, { 'db.system': 'postgresql' });

    expect(child.name).toBe('child-span');
    expect(child.traceId).toBe('parent-trace');
    expect(child.parentSpanId).toBe('parent-span');
    expect(child.attributes['db.system']).toBe('postgresql');

    client.finishChildSpan(child.spanId, 'ok');

    expect(transport.spans).toHaveLength(1);
    expect(transport.spans[0].spanId).toBe(child.spanId);
    expect(transport.spans[0].status).toBe('ok');
  });

  it('should create a scope with traceId', () => {
    const scope = client.createScope('my-trace');
    expect(scope.traceId).toBe('my-trace');
  });

  it('should create a scope with auto traceId', () => {
    const scope = client.createScope();
    expect(scope.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('should use scope traceId in logs', () => {
    const scope = client.createScope('scope-trace-123');
    client.captureLog('info', 'scoped log', {}, scope);

    expect(transport.logs[0].trace_id).toBe('scope-trace-123');
  });

  it('should flush transport', async () => {
    const flushSpy = vi.spyOn(transport, 'flush');
    await client.flush();
    expect(flushSpy).toHaveBeenCalled();
  });

  it('should close and uninitialize', async () => {
    await client.close();
    expect(client.isInitialized).toBe(false);
  });

  it('should handle tracesSampleRate = 0', () => {
    const c = new LogtideClient({
      dsn: 'https://lp_key@api.logtide.dev/proj',
      service: 'test',
      transport,
      tracesSampleRate: 0,
    });

    const span = c.startSpan({ name: 'sampled-out' });
    // A root at rate 0 is not exported, but it keeps a real id so it can propagate
    expect(span.sampled).toBe(false);
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(span.spanId).not.toBe('0000000000000000');
  });
});
