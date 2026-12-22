import { afterEach, describe, expect, it } from 'vitest';
import { hub } from '@logtide/core';

describe('browser logs outside any span', () => {
  afterEach(() => hub.close());

  it('carry a session but no trace id', () => {
    const logs: any[] = [];
    hub.init({ service: 's', transport: { sendLogs: async (l) => void logs.push(...l), flush: async () => {} } });
    hub.getScope().setSessionId('session-1');
    hub.captureLog('info', 'a');
    expect([logs[0].session_id, logs[0].trace_id]).toEqual(['session-1', undefined]);
  });
});
