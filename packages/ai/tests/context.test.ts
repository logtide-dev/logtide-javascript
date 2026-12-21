// A10 conversation id, A11 not initialised, A12 internal failure, A14 manual helper
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hub } from '@logtide/core';
import { startAiCall, withConversation, wrapAnthropic, wrapOpenAI } from '../src';
import { startSpan } from './span';
import { chatCompletion, chatStream, chunk, hi, json, message, startFake, tick, type Fake } from './helpers';

let fake: Fake;
beforeAll(async () => {
  fake = await startFake();
});
afterAll(() => fake.close());
beforeEach(async () => {
  await hub.flush();
  fake.reset();
});
afterEach(() => vi.restoreAllMocks());

describe('A11 SDK not initialised', () => {
  it('the wrapped client returns exactly what the client would', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const client = fake.openai();
    const create = vi.spyOn(client.chat.completions, 'create');
    const promise = wrapOpenAI(client).chat.completions.create({ model: 'gpt-4o', messages: hi });
    expect(promise).toBe(create.mock.results[0].value);
    expect(Object.keys(promise)).not.toContain('parse');
    expect((await promise).id).toBe('chatcmpl-1');
    fake.reply((_b, res) => chatStream(res, [chunk({ content: 'x' })]));
    for await (const _ of await wrapOpenAI(client).chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true }));
    const call = startAiCall({ provider: 'x' });
    call.recordUsage({ inputTokens: 1 });
    call.recordError(new Error('x'));
    call.end();
    expect(withConversation('c', () => 5)).toBe(5);
    expect(fake.exports).toEqual([]);
  });
});

describe('initialised', () => {
  beforeAll(() => fake.init());

  it('A10 conversation id across concurrent calls', async () => {
    fake.reply(async (body, res) => {
      await tick(Math.random() * 20);
      if (body.stream) chatStream(res, [chunk({ role: 'assistant', content: 'x' }, 'stop')]);
      else json(res, chatCompletion());
    });
    const client = wrapOpenAI(fake.openai(), { conversationId: 'default' });
    const call = (id: string) => client.chat.completions.create({ model: `m-${id}`, messages: hi });
    await Promise.all([
      withConversation('a', async () => {
        await tick(5);
        await call('a');
      }),
      withConversation('b', () => call('b')),
      withConversation('c', () => client.chat.completions.stream({ model: 'm-c', messages: hi }).done()),
      withConversation('d', () => withConversation('e', () => call('e'))),
      call('default'),
    ]);
    await wrapOpenAI(fake.openai()).chat.completions.create({ model: 'm-none', messages: hi });
    const ids = Object.fromEntries((await fake.spans()).map((s) => [s.attrs['gen_ai.request.model'].slice(2), s.attrs['gen_ai.conversation.id']]));
    expect(ids).toEqual({ a: 'a', b: 'b', c: 'c', e: 'e', default: 'default', none: undefined });
  });

  it('A12 a failing helper does not change the call', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const client = wrapOpenAI(fake.openai(), { captureContent: true });
    const sdk = hub.getClient()!;
    const boom = () => {
      throw new Error('helper bug');
    };
    for (const method of ['startSpan', 'finishSpan', 'setSpanAttributes'] as const) {
      vi.spyOn(sdk, method).mockImplementation(boom);
      expect((await client.chat.completions.create({ model: 'gpt-4o', messages: hi })).id).toBe('chatcmpl-1');
      vi.restoreAllMocks();
    }
    vi.spyOn(hub, 'getClient').mockImplementation(boom);
    expect((await client.chat.completions.create({ model: 'gpt-4o', messages: hi })).id).toBe('chatcmpl-1');
    const call = startAiCall({ provider: 'x' });
    call.end();
    vi.restoreAllMocks();

    // a response shape the helper cannot read, a scope option that throws, a stream
    fake.reply((_b, res) => json(res, { id: 'odd', choices: 5, usage: 'no' }));
    expect(await client.chat.completions.create({ model: 'gpt-4o', messages: null as any })).toMatchObject({ id: 'odd' });
    fake.reply((_b, res) => chatStream(res, [{ choices: 1 }, {}, chunk({ content: 'x' })]));
    let n = 0;
    for await (const _ of await client.chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true })) n++;
    expect(n).toBe(3);
    fake.reply((_b, res) => json(res, message()));
    vi.spyOn(sdk, 'startSpan').mockImplementation(boom);
    expect((await wrapAnthropic(fake.anthropic()).messages.create({ model: 'claude-x', max_tokens: 9, messages: hi })).id).toBe('msg_1');
  });

  it('A14 manual helper', async () => {
    const parent = startSpan('request');
    const call = startAiCall({
      provider: 'mistral',
      model: 'large',
      conversationId: 'c1',
      scope: parent.scope,
      captureContent: true,
      inputMessages: [{ role: 'user', parts: [{ type: 'text', content: 'hi' }] }],
    });
    call.recordResponse({ model: 'large-2', id: 'r1', finishReasons: ['stop'], outputMessages: [{ role: 'assistant', parts: [{ type: 'text', content: 'yo' }] }] });
    call.recordUsage({ inputTokens: 7, outputTokens: 0 });
    call.end();
    call.recordUsage({ inputTokens: 99 });
    call.recordError(new Error('late'));
    call.end();

    withConversation('c2', () => {
      const tool = startAiCall({ operation: 'execute_tool', toolName: 'get_order' });
      tool.recordError(new TypeError('secret'));
      tool.end();
    });
    parent.end();
    const [chat, tool, root] = await fake.spans();
    expect(chat.name).toBe('chat large');
    expect(chat.parentSpanId).toBe(root.spanId);
    expect(chat.status.code).toBe(1);
    expect(chat.attrs).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'mistral',
      'gen_ai.response.model': 'large-2',
      'gen_ai.response.id': 'r1',
      'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.conversation.id': 'c1',
      'gen_ai.usage.input_tokens': 7,
      'gen_ai.usage.output_tokens': 0,
    });
    expect(JSON.parse(chat.attrs['gen_ai.output.messages'])[0].parts[0].content).toBe('yo');
    expect(tool.name).toBe('execute_tool get_order');
    expect(tool.kind).toBe(1);
    expect(tool.attrs).toEqual({
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'get_order',
      'gen_ai.conversation.id': 'c2',
      'error.type': 'TypeError',
    });
    expect(tool.status.code).toBe(2);
    expect(fake.exports.join('')).not.toContain('secret');
  });
});

describe('calls that never end', () => {
  it('cannot pile up in the SDK: the oldest open ones are dropped unexported', async () => {
    fake.init();
    const open = () => (hub.getClient() as any).spanManager.getActiveSpans().length;
    const before = open();
    const own = hub.getClient()!.startSpan({ name: 'mine' });
    const calls = Array.from({ length: 1200 }, (_, i) => startAiCall({ provider: 'x', model: `m${i}` }));
    expect(open() - before).toBeLessThanOrEqual(1001);
    expect((hub.getClient() as any).getSpan(own.spanId)).toBeDefined();
    calls[0].end();
    calls[1199].end();
    hub.getClient()!.finishSpan(own.spanId);
    expect((await fake.spans()).map((s) => s.name)).toEqual(['chat m1199', 'mine']);
    for (const call of calls) call.end();
    await hub.flush();
  });
});

describe('rejections stay as they were', () => {
  const unhandled = async (fn: () => unknown) => {
    const saved = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    let count = 0;
    process.on('unhandledRejection', () => count++);
    try {
      fn();
      await tick(150);
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const listener of saved) process.on('unhandledRejection', listener);
    }
    return count;
  };

  it('an ignored failed call is unhandled only as often as without the wrapper; a caught one never', async () => {
    fake.reply((_b, res) => json(res, { error: { message: 'no' } }, 400));
    const args = { model: 'gpt-4o', messages: hi };
    const plain = fake.openai();
    const wrapped = wrapOpenAI(fake.openai());
    expect(await unhandled(() => wrapped.chat.completions.create(args))).toBe(
      await unhandled(() => plain.chat.completions.create(args)),
    );
    expect(
      await unhandled(() => {
        wrapped.chat.completions.create(args).catch(() => {});
        wrapped.chat.completions.create(args).asResponse().catch(() => {});
        wrapped.chat.completions.create(args).withResponse().catch(() => {});
        wrapped.chat.completions.parse(args).catch(() => {});
      }),
    ).toBe(0);
  });
});

describe('optional peers', () => {
  it('no source file imports a provider client', () => {
    const dir = new URL('../src/', import.meta.url);
    for (const file of readdirSync(dir)) {
      expect(readFileSync(new URL(file, dir), 'utf8')).not.toMatch(/(from|import|require)\s*\(?\s*['"](openai|@anthropic-ai)/);
    }
  });
});
