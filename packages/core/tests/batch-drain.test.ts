import { describe, it, expect, vi, afterEach } from 'vitest';
import { BatchTransport } from '../src/transport/batch';
import type { InternalLogEntry, Transport } from '@logtide/types';

function createMockTransport(): Transport & { logs: InternalLogEntry[] } {
  const logs: InternalLogEntry[] = [];
  return {
    logs,
    async sendLogs(entries) {
      logs.push(...entries);
    },
    async sendSpans() {},
    async flush() {},
  };
}

function makeLog(msg: string): InternalLogEntry {
  return {
    service: 'test',
    level: 'info',
    message: msg,
    time: new Date().toISOString(),
  };
}

describe('BatchTransport.drainPendingLogs', () => {
  let transport: BatchTransport;

  afterEach(() => {
    transport?.destroy();
    vi.restoreAllMocks();
  });

  it('hands back buffered logs without sending them', async () => {
    const inner = createMockTransport();
    transport = new BatchTransport({ inner, batchSize: 100 });

    await transport.sendLogs([makeLog('a'), makeLog('b')]);
    expect(inner.logs).toHaveLength(0); // below batchSize, still buffered

    const drained = transport.drainPendingLogs();

    expect(drained.map((l) => l.message)).toEqual(['a', 'b']);
    expect(inner.logs).toHaveLength(0);
  });

  it('leaves nothing behind for the next flush', async () => {
    const inner = createMockTransport();
    transport = new BatchTransport({ inner, batchSize: 100 });

    await transport.sendLogs([makeLog('a')]);
    transport.drainPendingLogs();
    await transport.flush();

    expect(inner.logs).toHaveLength(0);
  });

  it('returns an empty array when the buffer is empty', () => {
    const inner = createMockTransport();
    transport = new BatchTransport({ inner });

    expect(transport.drainPendingLogs()).toEqual([]);
  });
});
