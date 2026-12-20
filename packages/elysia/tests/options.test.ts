import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Elysia from 'elysia';
import { logtide } from '../src/plugin';
import { createMockTransport } from './helpers';

const T = 'a'.repeat(32);
const P = 'b'.repeat(16);

describe('@logtide/elysia options', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let hub: typeof import('@logtide/core').hub;

  beforeEach(async () => {
    hub = (await import('@logtide/core')).hub;
    await hub.close();
    transport = createMockTransport();
  });
  afterEach(async () => { await hub.close(); });

  const build = (options: object = {}) =>
    new Elysia()
      .use(logtide({ dsn: 'https://lp_key@api.logtide.dev/proj', service: 'elysia-test', transport, ...options }))
      .get('/health', () => 'ok')
      .get('/real', () => 'ok');

  it('ignorePaths: no span and no request log for an ignored path', async () => {
    const app = build({ ignorePaths: ['/health'] });
    await app.handle(new Request('http://localhost/health'));
    expect(transport.spans).toHaveLength(0);
    expect(transport.logs).toHaveLength(0);
    await app.handle(new Request('http://localhost/real'));
    expect(transport.spans).toHaveLength(1);
  });

  it('trustIncomingTraceContext: false starts a new trace', async () => {
    const app = build({ trustIncomingTraceContext: false });
    await app.handle(new Request('http://localhost/real', { headers: { traceparent: `00-${T}-${P}-01` } }));
    expect(transport.spans[0].traceId).not.toBe(T);
    expect(transport.spans[0].parentSpanId).toBeUndefined();
  });
});
