// A16 open streams, A18 unusual values, and bugs found in the other SDKs
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hub } from '@logtide/core';
import { startAiCall, wrapAnthropic, wrapOpenAI } from '../src';
import {
  chatCompletion, chatStream, chunk, hi, json, message, messageEvents, openSse, response, sseData,
  startFake, tick, typedStream, type Fake,
} from './helpers';

let fake: Fake;
beforeAll(async () => {
  fake = await startFake();
  fake.init();
});
afterAll(() => fake.close());
beforeEach(async () => {
  fake.init();
  await hub.flush();
  fake.reset();
});

const parsed = (span: any, key: string) => JSON.parse(span.attrs[`gen_ai.${key}`]);
const duration = (span: any) => Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6;
const hang = (events: any[], named: boolean) =>
  fake.reply((_b, res) => {
    openSse(res);
    for (const e of events) res.write(sseData(e, named ? e.type : undefined));
  });

/** Three kinds of stream, each read as far as the first text and then left open. */
const leaveOpen = async () => {
  const openai = wrapOpenAI(fake.openai(), { captureContent: true });
  const anthropic = wrapAnthropic(fake.anthropic(), { captureContent: true });
  hang([chunk({ role: 'assistant', content: 'Hel' })], false);
  const a = (await openai.chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true }))[Symbol.asyncIterator]();
  await a.next();
  hang(messageEvents().slice(0, 3), true);
  const stream = await anthropic.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi, stream: true });
  const b = stream[Symbol.asyncIterator]();
  for (let i = 0; i < 3; i++) await b.next();
  const threadStream = anthropic.beta.messages.thread({ model: 'claude-x', max_tokens: 9, messages: [] }).stream(hi[0]);
  await new Promise<void>((resolve) => threadStream.on('text', () => resolve()));
  return () => {
    threadStream.abort();
    threadStream.done().catch(() => {});
  };
};

const expectPartial = async () => {
  const spans = await fake.spans();
  expect(spans).toHaveLength(3);
  for (const span of spans) {
    expect(span.status.code).toBe(1);
    expect(parsed(span, 'output.messages')[0].parts).toEqual([{ type: 'text', content: 'Hel' }]);
    // the end is when the last byte came, not when somebody noticed
    expect(duration(span)).toBeLessThan(150);
  }
};

describe('A16 streams abandoned or still open', () => {
  it('are exported with what was received when the SDK is closed', async () => {
    const stop = await leaveOpen();
    await tick(300);
    await hub.close();
    await expectPartial();
    stop();
  });

  it('and when the process runs out of work', async () => {
    const stop = await leaveOpen();
    await tick(300);
    process.emit('beforeExit', 0);
    await tick();
    await expectPartial();
    stop();
    await tick();
    expect(await fake.spans()).toHaveLength(3);
  });

  it('a stream left with break ends at its last chunk', async () => {
    hang([chunk({ content: 'Hel' })], false);
    const stream = await wrapOpenAI(fake.openai()).chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true });
    for await (const _ of stream) {
      await tick(300);
      break;
    }
    const [span] = await fake.spans();
    expect(duration(span)).toBeLessThan(150);
  });
});

const MARK = 'ZXQSECRET';

describe('embedding input never leaks through errors', () => {
  it('with content on, plain and manual', async () => {
    fake.reply((_b, res) => json(res, { error: { message: `bad input: ${MARK}` } }, 400));
    await expect(wrapOpenAI(fake.openai(), { captureContent: true }).embeddings.create({ model: 'e', input: MARK })).rejects.toThrow(MARK);
    const call = startAiCall({ operation: 'embeddings', provider: 'x', model: 'e', captureContent: true, inputMessages: [{ role: 'user', parts: [{ type: 'text', content: MARK }] }] });
    call.recordError(new Error(MARK));
    call.end();
    const spans = await fake.spans();
    expect(spans.map((s) => s.status.code)).toEqual([2, 2]);
    expect(fake.exports.join('')).not.toContain(MARK);
  });
});

describe('embedded MCP resources', () => {
  const resource = { type: 'resource', resource: { uri: `file:///${MARK}`, mimeType: 'text/plain', text: MARK, blob: 'QUJD'.repeat(10) } };
  const textOnly = { type: 'resource', resource: { uri: `https://x.test/${MARK}`, text: MARK } };

  it('are replaced by type and size wherever a tool result carries them', async () => {
    fake.reply((_b, res) => json(res, message()));
    await wrapAnthropic(fake.anthropic(), { captureContent: true }).messages.create({
      model: 'claude-x',
      max_tokens: 9,
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [resource as any, textOnly as any] }] }],
    });
    fake.reply((_b, res) => json(res, chatCompletion()));
    await wrapOpenAI(fake.openai(), { captureContent: true }).chat.completions.create({
      model: 'gpt-4o',
      messages: [{ role: 'tool', tool_call_id: 't', content: [resource as any, textOnly as any] }],
    });
    fake.reply((_b, res) => json(res, response()));
    await wrapOpenAI(fake.openai(), { captureContent: true }).responses.create({
      model: 'gpt-5',
      input: [{ type: 'function_call_output', call_id: 't', output: [resource, textOnly] as any }],
    });
    for (const toolResult of [{ content: [resource, textOnly] }, JSON.stringify([resource, textOnly])]) {
      const call = startAiCall({ operation: 'execute_tool', toolName: 'f', captureContent: true });
      call.recordResponse({ toolResult });
      call.end();
    }
    expect(await fake.spans()).toHaveLength(5);
    const all = fake.exports.join('');
    expect(all).not.toContain(MARK);
    expect(all).not.toContain('QUJDQUJD');
  });
});

describe('A18 unusual values drop at most themselves', () => {
  const list = ['a', 'b'];
  const bare = Object.create(null);
  const circular: any = { keep: 'kept-circular' };
  circular.self = circular;
  const throwing = { toJSON: () => { throw new Error('no'); } };

  it('in requests and answers of both providers', async () => {
    fake.reply((_b, res) =>
      json(res, chatCompletion({ choices: [{ index: 0, finish_reason: list, message: { role: list, content: [{ type: list, text: 'x' }, { type: 'text', text: 'kept-answer' }], tool_calls: 'no' } }] })),
    );
    await wrapOpenAI(fake.openai(), { captureContent: true }).chat.completions.create({
      model: 'gpt-4o',
      messages: [
        { role: list, content: [{ type: list }, { type: 'text', text: list }, null, 7, { type: 'input_audio', input_audio: list }, { type: 'text', text: 'kept-question' }] } as any,
        { role: 'assistant', tool_calls: [{ id: list, function: { name: list, arguments: list } }, 5] } as any,
      ],
    });
    fake.reply((_b, res) => json(res, message({ model: list, content: [{ type: list }, { type: 'text', text: 'kept-answer' }] })));
    await wrapAnthropic(fake.anthropic(), { captureContent: true }).messages.create({
      model: 'claude-x',
      max_tokens: 9,
      system: [{ type: list } as any, { type: 'text', text: 'kept-system' }],
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'text', data: list } } as any, { type: 'text', text: 'kept-question' }] }],
    });
    const [chat, claude] = await fake.spans();
    for (const span of [chat, claude]) {
      expect(span.attrs['gen_ai.input.messages']).toContain('kept-question');
      expect(span.attrs['gen_ai.output.messages']).toContain('kept-answer');
      expect(span.attrs['gen_ai.response.id']).toBeDefined();
    }
    expect(claude.attrs['gen_ai.system_instructions']).toContain('kept-system');
  });

  it('a value that cannot be read drops that block only', async () => {
    fake.reply((_b, res) => json(res, message()));
    await wrapAnthropic(fake.anthropic(), { captureContent: true }).messages.create({
      model: 'claude-x',
      max_tokens: 9,
      messages: [{ role: 'user', content: [{ get type(): string { throw new Error('no'); } } as any, { type: 'text', text: 'kept-question' }] }],
    } as any).catch(() => {});
    // (the client itself may refuse to send it; then there is nothing to check)
    for (const span of await fake.spans()) {
      if (span.status.code === 1) expect(span.attrs['gen_ai.input.messages']).toContain('kept-question');
    }
  });

  it('in streamed deltas', async () => {
    fake.reply((_b, res) =>
      chatStream(res, [chunk({ role: 'assistant', content: 'kept' }), chunk({ content: [{ type: 'x' }] }), chunk({ tool_calls: [{ index: list, function: { name: list, arguments: list } }] }), chunk({}, 'stop')]),
    );
    for await (const _ of await wrapOpenAI(fake.openai(), { captureContent: true }).chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true }));
    fake.reply((_b, res) => {
      const events = messageEvents(['kept']);
      events.splice(3, 0, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: list } } as any);
      typedStream(res, events);
    });
    for await (const _ of await wrapAnthropic(fake.anthropic(), { captureContent: true }).messages.create({ model: 'claude-x', max_tokens: 9, messages: hi, stream: true }));
    for (const span of await fake.spans()) {
      expect(parsed(span, 'output.messages')[0].parts[0]).toEqual({ type: 'text', content: 'kept' });
    }
  });

  it('in the manual helper', async () => {
    const call = startAiCall({
      provider: list as any,
      model: list as any,
      conversationId: list as any,
      captureContent: true,
      systemInstructions: [{ type: 'text', content: 'kept-system' }, { type: 'blob', modality: bare, content: 'AAAA' }],
      inputMessages: [null as any, { role: 'user', parts: [{ type: 'text', content: 'kept-question' }, circular, { type: 'x', n: 10n }, throwing, { type: list }] }],
    });
    call.recordResponse({ model: list as any, id: 'r1', finishReasons: 'stop' as any, outputMessages: [{ role: 'assistant', parts: [{ type: 'text', content: 'kept-answer' }] }] });
    call.end();
    const tool = startAiCall({ operation: 'execute_tool', toolName: 'f', captureContent: true, toolArguments: circular });
    tool.recordResponse({ toolResult: { a: 10n, b: 'kept-result', c: throwing } });
    tool.end();
    const [chat, run] = await fake.spans();
    expect(chat.attrs['gen_ai.system_instructions']).toContain('kept-system');
    expect(chat.attrs['gen_ai.input.messages']).toContain('kept-question');
    expect(chat.attrs['gen_ai.input.messages']).toContain('kept-circular');
    expect(chat.attrs['gen_ai.output.messages']).toContain('kept-answer');
    expect(chat.attrs['gen_ai.response.id']).toBe('r1');
    expect(run.attrs['gen_ai.tool.call.arguments']).toContain('kept-circular');
    expect(run.attrs['gen_ai.tool.call.result']).toContain('kept-result');
  });
});

describe('one options object for two clients', () => {
  it('is read when each client is wrapped', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const options = { captureContent: false, conversationId: 'first', provider: 'a' };
    const first = wrapOpenAI(fake.openai(), options);
    Object.assign(options, { captureContent: true, conversationId: 'second', provider: 'b' });
    const second = wrapOpenAI(fake.openai(), options);
    await first.chat.completions.create({ model: 'gpt-4o', messages: hi });
    await second.chat.completions.create({ model: 'gpt-4o', messages: hi });
    const spans = await fake.spans();
    expect(spans.map((s) => [s.attrs['gen_ai.provider.name'], s.attrs['gen_ai.conversation.id'], !!s.attrs['gen_ai.input.messages']])).toEqual([
      ['a', 'first', false],
      ['b', 'second', true],
    ]);
    expect(options).toEqual({ captureContent: true, conversationId: 'second', provider: 'b' });
  });
});
