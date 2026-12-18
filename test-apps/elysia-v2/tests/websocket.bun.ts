import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { websocket } from 'elysia/websocket';
// The test command creates this consumer-resolved runtime bundle before typechecking.
// @ts-expect-error Bun's generated bundle intentionally has no declaration file.
import { logtide } from '../.bun-test/next.js';
import { hub } from '@logtide/core';
import { buildMockDSN, createMockServer, waitForSpans } from 'logtide-mock-server/test-utils';

let mockServer: ReturnType<typeof createMockServer>;
let mockUrl: string;
let app: { server?: { port?: number }; stop(): unknown };

afterAll(async () => {
  await hub.close();
  app.stop();
  await mockServer.stop();
});

beforeAll(async () => {
  mockServer = createMockServer();
  const mock = await mockServer.start();
  mockUrl = mock.url;

  app = new Elysia()
    .use(logtide({
      dsn: buildMockDSN(mockUrl),
      service: 'test-elysia-v2-websocket',
      batchSize: 1,
      flushInterval: 500,
    }))
    .use(websocket())
    .ws('/ws', {
      open() {},
    })
    .listen(0);
});

test('finishes the WebSocket upgrade as an HTTP 101 span before any message', async () => {
  const port = app.server?.port;
  expect(port).toBeNumber();

  const socket = await new Promise<WebSocket>((resolve, reject) => {
    const connection = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    connection.addEventListener('open', () => resolve(connection), { once: true });
    connection.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true });
  });

  const spans = await waitForSpans(mockUrl, 1);
  // An upgrade reports no route template, so the span is named by the method only
  const span = spans.find((entry) => entry.name === 'GET');

  expect(span).toBeDefined();
  expect(span?.status?.code).toBe(1);
  expect(span?.attributes).toContainEqual({ key: 'http.status_code', value: { intValue: '101' } });
  expect(span?.attributes).toContainEqual({ key: 'http.target', value: { stringValue: '/ws' } });

  socket.close();
});
