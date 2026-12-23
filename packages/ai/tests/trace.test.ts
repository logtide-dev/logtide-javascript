// Without a span of the caller, each call is a trace of its own
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hub } from '@logtide/core';
import { startAiCall, withConversation, wrapAnthropic } from '../src';
import { hi, json, message, startFake, type Fake } from './helpers';

let fake: Fake;
beforeAll(async () => {
  fake = await startFake();
  fake.init();
});
afterAll(() => fake.close());

describe('traces of AI calls', () => {
  it('one per call without a span, one per turn with a span on the global scope', async () => {
    fake.reply((_b, res) => json(res, message()));
    const client = hub.getClient()!;
    const ai = wrapAnthropic(fake.anthropic());
    const call = () => ai.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi });
    await withConversation('c', async () => {
      await call();
      await call();
    });
    for (const turn of [1, 2]) {
      await client.withSpan(`turn-${turn}`, hub.getScope(), async () => {
        await call();
        startAiCall({ operation: 'execute_tool', toolName: 't' }).end();
      });
    }
    const scoped = wrapAnthropic(fake.anthropic(), { scope: client.createScope() });
    await scoped.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi });
    await scoped.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi });
    const spans = await fake.spans();
    const traces = (from: number, to: number) => spans.slice(from, to).map((s) => s.traceId);
    const [a, b] = traces(0, 2);
    expect(a).not.toBe(b);
    const turns = spans.filter((s) => s.name.startsWith('turn-')).map((s) => s.traceId);
    expect(new Set(turns).size).toBe(2);
    for (const trace of turns) expect(spans.filter((s) => s.traceId === trace)).toHaveLength(3);
    const own = spans.slice(-2).map((s) => s.traceId);
    expect(own[0]).not.toBe(own[1]);
  });
});
