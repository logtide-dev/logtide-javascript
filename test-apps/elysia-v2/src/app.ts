import { Elysia } from 'elysia';
import { logtide } from '@logtide/elysia/next';
import { hub } from '@logtide/core';

export function createApp(dsn: string) {
  return new Elysia()
    .use(logtide({
      dsn,
      service: 'test-elysia-v2',
      environment: 'test',
      batchSize: 1,
      flushInterval: 500,
    }))
    .get('/test-log', () => {
      const client = hub.getClient();
      client?.captureLog('info', 'manual log from elysia v2', { route: '/test-log' });
      return { ok: true };
    })
    .get('/test-error', () => {
      throw new Error('Test error from Elysia 2');
    })
    .get('/health', () => ({ status: 'ok' }));
}
