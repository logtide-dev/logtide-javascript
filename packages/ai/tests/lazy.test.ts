// A15: every lazy helper of the clients, with success, provider error and conversation id
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hub } from '@logtide/core';
import { startAiCall, withConversation, wrapAnthropic, wrapOpenAI } from '../src';
import {
  chatCompletion, chatStream, chunk, hi, json, message, messageEvents, openSse, response,
  responseEvents, sseData, startFake, tick, typedStream, type Fake,
} from './helpers';

let fake: Fake;
beforeAll(async () => {
  fake = await startFake();
  fake.init();
});
afterAll(() => fake.close());
beforeEach(async () => {
  await hub.flush();
  fake.reset();
});

const openSpans = () => (hub.getClient() as any).spanManager.getActiveSpans().length;

const claude = { model: 'claude-x', max_tokens: 9, messages: hi };
const thread = { model: 'claude-x', max_tokens: 9, messages: [] as any[] };
const turn = { role: 'user' as const, content: 'hi' };
const tool = { name: 'get_order', input_schema: { type: 'object' as const }, parse: (x: unknown) => x, run: () => 'shipped' };
const toolUse = { type: 'tool_use', id: 't1', name: 'get_order', input: {} };
const chatTool = {
  type: 'function' as const,
  function: { name: 'get_order', description: 'd', parameters: { type: 'object' as const, properties: {} }, function: async () => 'shipped' },
};

const drain = async (runner: AsyncIterable<any>) => {
  for await (const item of runner) if (item?.[Symbol.asyncIterator]) for await (const _ of item);
};

/** Each entry builds the helper (inside the context) and returns how to consume it (outside). */
const anthropicHelpers: Record<string, { streams: boolean; make: (c: any) => () => Promise<unknown> }> = {
  'messages.stream()': { streams: true, make: (c) => { const s = c.messages.stream(claude); return () => s.finalMessage(); } },
  'beta.messages.stream()': { streams: true, make: (c) => { const s = c.beta.messages.stream(claude); return () => s.done(); } },
  'toolRunner': { streams: false, make: (c) => { const r = c.beta.messages.toolRunner({ ...claude, tools: [tool] }); return async () => await r; } },
  'toolRunner stream': { streams: true, make: (c) => { const r = c.beta.messages.toolRunner({ ...claude, stream: true, tools: [tool] }); return () => r.runUntilDone(); } },
  'toolRunner stream, iterated': { streams: true, make: (c) => { const r = c.beta.messages.toolRunner({ ...claude, stream: true, tools: [tool] }); return () => drain(r); } },
  'thread.send()': { streams: false, make: (c) => { const p = c.beta.messages.thread(thread).send(turn); return () => p; } },
  'thread.parse()': { streams: false, make: (c) => { const p = c.beta.messages.thread(thread).parse(turn); return () => p; } },
  'thread.stream()': { streams: true, make: (c) => { const s = c.beta.messages.thread(thread).stream(turn); return () => s.finalMessage(); } },
  'thread.fork().send()': { streams: false, make: (c) => { const p = c.beta.messages.thread(thread).fork().send(turn); return () => p; } },
  'thread.toolRunner': { streams: false, make: (c) => { const r = c.beta.messages.thread({ ...thread, messages: hi, tools: [tool] }).toolRunner(); return async () => await r; } },
  'thread.toolRunner stream': { streams: true, make: (c) => { const r = c.beta.messages.thread({ ...thread, messages: hi, tools: [tool] }).toolRunner({ stream: true }); return () => r.runUntilDone(); } },
};

/** Answers a tool call first, then a final message, in whichever form was asked. */
const anthropicTalks = (withTool: boolean) => {
  let n = 0;
  fake.reply((body, res) => {
    const first = withTool && n++ === 0;
    if (!body.stream) return json(res, message(first ? { content: [toolUse], stop_reason: 'tool_use' } : {}));
    if (!first) return typedStream(res, messageEvents());
    typedStream(res, [
      { type: 'message_start', message: message({ content: [], stop_reason: null }) },
      { type: 'content_block_start', index: 0, content_block: toolUse },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]);
  });
};

const spansPerRequest = async () => {
  const spans = await fake.spans();
  expect(openSpans()).toBe(0);
  expect(spans).toHaveLength(fake.requests.length);
  return spans;
};

describe('A15 Anthropic lazy helpers', () => {
  for (const [name, { streams, make }] of Object.entries(anthropicHelpers)) {
    it(`${name}: success, one span per request, conversation of the call to the helper`, async () => {
      anthropicTalks(name.includes('toolRunner'));
      const consume = withConversation('lazy', () => make(wrapAnthropic(fake.anthropic(), { captureContent: true })));
      await consume();
      const spans = await spansPerRequest();
      expect(spans).toHaveLength(name.includes('toolRunner') ? 2 : 1);
      for (const span of spans) {
        expect(span.status.code).toBe(1);
        expect(span.attrs['gen_ai.conversation.id']).toBe('lazy');
        expect(span.attrs['gen_ai.usage.input_tokens']).toBe(10);
        expect(span.attrs['gen_ai.usage.output_tokens']).toBe(3);
        expect(span.attrs['gen_ai.output.messages']).toBeDefined();
        expect(fake.requests[0].body.stream ?? false).toBe(streams);
      }
    });

    it(`${name}: provider error`, async () => {
      fake.reply((_b, res) => json(res, { type: 'error', error: { type: 'invalid_request_error', message: 'no' } }, 400));
      const consume = withConversation('lazy', () => make(wrapAnthropic(fake.anthropic())));
      const error = await consume().then(() => undefined, (e) => e);
      expect(error.status).toBe(400);
      const [span] = await spansPerRequest();
      expect(span.status.code).toBe(2);
      expect(span.attrs['error.type']).toBe('BadRequestError');
      expect(span.attrs['http.response.status_code']).toBe(400);
      expect(span.attrs['gen_ai.conversation.id']).toBe('lazy');
    });
  }

  const failingStream = (how: 'error event' | 'cut') =>
    fake.reply(async (_b, res) => {
      openSse(res);
      for (const e of messageEvents().slice(0, 3)) res.write(sseData(e, e.type));
      await tick();
      if (how === 'cut') res.destroy();
      else res.end(sseData({ type: 'error', error: { type: 'overloaded_error', message: 'SECRET' } }, 'error'));
    });

  for (const how of ['error event', 'cut'] as const) {
    it(`thread.stream() failing midway (${how})`, async () => {
      failingStream(how);
      const t = wrapAnthropic(fake.anthropic()).beta.messages.thread(thread);
      await expect(t.stream(turn).finalMessage()).rejects.toThrow();
      const [span] = await spansPerRequest();
      expect(span.status.code).toBe(2);
      expect(span.attrs['gen_ai.usage.input_tokens']).toBe(10);
      expect(fake.exports.join('')).not.toContain('SECRET');
    });
  }

  it('thread.stream() and toolRunner streams: left with break, aborted, or aborted before the answer', async () => {
    fake.reply((_b, res) => {
      openSse(res);
      for (const e of messageEvents().slice(0, 3)) res.write(sseData(e, e.type));
    });
    const client = wrapAnthropic(fake.anthropic());
    for await (const _ of client.beta.messages.thread(thread).stream(turn)) break;
    for await (const s of client.beta.messages.toolRunner({ ...claude, stream: true, tools: [] })) {
      for await (const _ of s) break;
      break;
    }
    const stream = client.beta.messages.thread(thread).stream(turn);
    stream.on('streamEvent', () => stream.abort());
    await stream.done().catch(() => {});
    fake.reply(() => {});
    const early = client.beta.messages.thread(thread).stream(turn);
    setTimeout(() => early.abort(), 30);
    await early.done().catch(() => {});
    await tick();
    const spans = await spansPerRequest();
    expect(spans.map((s) => s.status.code)).toEqual([1, 1, 1, 1]);
  });

  it('A17 objects the application keeps never carry an old conversation or parent', async () => {
    anthropicTalks(false);
    const sdk = hub.getClient()!;
    const scope = sdk.createScope();
    const client = wrapAnthropic(fake.anthropic(), { scope });
    // everything is made, and used once, inside a first request
    const kept = await withConversation('old', () =>
      sdk.withSpan('request', scope, async () => {
        const beta = client.beta.messages;
        const t = beta.thread(thread);
        await t.send(turn);
        await beta.create(claude);
        await beta.stream(claude).done();
        return { beta, t, send: t.send, stream: beta.stream, fork: t.fork() };
      }),
    );
    await fake.spans();
    fake.reset();
    await kept.t.send(turn);
    await kept.fork.send(turn);
    await kept.t.stream(turn).done();
    await kept.beta.create(claude);
    await kept.beta.stream(claude).done();
    await kept.beta.toolRunner({ ...claude, tools: [] });
    const spans = await spansPerRequest();
    expect(spans.map((s) => s.attrs['gen_ai.conversation.id'])).toEqual(Array(6).fill(undefined));
    expect(spans.map((s) => s.parentSpanId)).toEqual(Array(6).fill(undefined));
    fake.reset();
    await withConversation('new', () => kept.t.send(turn));
    expect((await spansPerRequest())[0].attrs['gen_ai.conversation.id']).toBe('new');
  });

  it('a client whose internals changed: the call is unaffected and no span stays open', async () => {
    const props = { options: { stream: true }, response: { nothing: true } };
    const promise = Object.assign(Promise.resolve('x'), {
      parse: () => Promise.resolve('x'),
      parseResponse: () => 'x',
      responsePromise: Promise.resolve(props),
      _responseProps: () => Promise.resolve(props),
    });
    const client = wrapAnthropic({ beta: { messages: { create: (_body: unknown) => promise } } });
    const request = client.beta.messages.create({ model: 'm', stream: true });
    expect(await request._responseProps()).toBe(props);
    expect(openSpans()).toBe(0);
  });
});

const openaiHelpers: Record<string, (c: any) => () => Promise<unknown>> = {
  'chat.completions.stream()': (c) => { const s = c.chat.completions.stream({ model: 'gpt-4o', messages: hi }); return () => s.done(); },
  'responses.stream()': (c) => { const s = c.responses.stream({ model: 'gpt-5', input: 'hi' }); return () => s.finalResponse(); },
  'runTools': (c) => { const r = c.chat.completions.runTools({ model: 'gpt-4o', messages: hi, tools: [chatTool] }); return () => r.done(); },
  'runTools stream': (c) => { const r = c.chat.completions.runTools({ model: 'gpt-4o', messages: hi, stream: true, tools: [chatTool] }); return () => r.done(); },
};

const openaiTalks = (name: string) => {
  let n = 0;
  const call = { id: 'c1', type: 'function', function: { name: 'get_order', arguments: '{}' } };
  fake.reply((body, res) => {
    const first = name.startsWith('runTools') && n++ === 0;
    if (name.startsWith('responses')) return typedStream(res, responseEvents());
    if (body.stream) {
      return chatStream(res, [
        first ? chunk({ role: 'assistant', tool_calls: [{ index: 0, ...call }] }, 'tool_calls') : chunk({ role: 'assistant', content: 'Hello' }, 'stop'),
      ]);
    }
    if (name.startsWith('responses')) return json(res, response());
    json(res, chatCompletion(first ? { choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }] } : {}));
  });
};

/** Run `fn` as the body of a span on `scope`, returning at once, like a handler that hands a stream back. */
const inSpan = <T>(fn: (scope: any, spanId: string) => T) => {
  const sdk = hub.getClient()!;
  const scope = sdk.createScope();
  let spanId = '';
  const value = sdk.withSpan('request', scope, (span) => fn(scope, (spanId = span.spanId)));
  return { value, spanId };
};

describe('A15 OpenAI lazy helpers', () => {
  for (const [name, make] of Object.entries(openaiHelpers)) {
    it(`${name}: success, with the conversation and parent span of the call to the helper`, async () => {
      openaiTalks(name);
      const { value: consume, spanId } = inSpan((scope) =>
        withConversation('lazy', () => make(wrapOpenAI(fake.openai(), { scope }))),
      );
      await consume();
      const spans = await fake.spans();
      expect(openSpans()).toBe(0);
      const calls = spans.filter((s) => s.name !== 'request');
      expect(calls).toHaveLength(fake.requests.length);
      expect(calls).toHaveLength(name.startsWith('runTools') ? 2 : 1);
      for (const span of calls) {
        expect(span.status.code).toBe(1);
        expect(span.attrs['gen_ai.conversation.id']).toBe('lazy');
        expect(span.parentSpanId).toBe(spanId);
      }
    });

    it(`${name}: provider error`, async () => {
      fake.reply((_b, res) => json(res, { error: { message: 'no' } }, 400));
      const consume = withConversation('lazy', () => make(wrapOpenAI(fake.openai())));
      await expect(consume()).rejects.toMatchObject({ status: 400 });
      const [span] = await spansPerRequest();
      expect(span.attrs['error.type']).toBe('BadRequestError');
      expect(span.attrs['gen_ai.conversation.id']).toBe('lazy');
    });
  }

  it('a tool runner made inside a span and awaited after it stays its child', async () => {
    anthropicTalks(true);
    const { value: runner, spanId } = inSpan((scope) => ({
      r: wrapAnthropic(fake.anthropic(), { scope }).beta.messages.toolRunner({ ...claude, tools: [tool] }),
    }));
    await runner.r;
    const calls = (await fake.spans()).filter((s) => s.name !== 'request');
    expect(calls.map((s) => s.parentSpanId)).toEqual([spanId, spanId]);
  });

  it('a tool span recorded by a tool of the runner sits beside its model calls', async () => {
    anthropicTalks(true);
    const run = () => {
      startAiCall({ operation: 'execute_tool', toolName: 'get_order' }).end();
      return 'shipped';
    };
    const { value: runner, spanId } = inSpan((scope) =>
      withConversation('lazy', () => ({
        r: wrapAnthropic(fake.anthropic(), { scope }).beta.messages.toolRunner({ ...claude, tools: [{ ...tool, run }] }),
      })),
    );
    await runner.r;
    const span = (await fake.spans()).find((s) => s.name === 'execute_tool get_order')!;
    expect(span.parentSpanId).toBe(spanId);
    expect(span.attrs['gen_ai.conversation.id']).toBe('lazy');
  });
});
