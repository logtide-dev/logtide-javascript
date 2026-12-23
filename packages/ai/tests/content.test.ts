// A06 tool calls, A07 cached tokens, A08 content off, A09 content on
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hub } from '@logtide/core';
import { wrapAnthropic, wrapOpenAI, startAiCall, withConversation } from '../src';
import {
  chatCompletion, chatStream, chunk, hi, json, message, openSse, response, sseData, startFake,
  typedStream, usageChunk, messageEvents, responseEvents, type Fake,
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

const inputs = (s: any) => JSON.parse(s.attrs['gen_ai.input.messages']);
const outputs = (s: any) => JSON.parse(s.attrs['gen_ai.output.messages']);
const tool = { type: 'function' as const, function: { name: 'get_order', parameters: { type: 'object' as const, properties: {} } } };

const toolChat = () =>
  chatCompletion({
    choices: [{ index: 0, finish_reason: 'tool_calls', logprobs: null, message: { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_order', arguments: '{"id":7}' } }] } }],
  });

describe('A06 tool calls', () => {
  it('OpenAI chat, plain and streamed', async () => {
    fake.reply((_b, res) => json(res, toolChat()));
    const client = wrapOpenAI(fake.openai(), { captureContent: true });
    await client.chat.completions.create({ model: 'gpt-4o', messages: hi, tools: [tool] });
    fake.reply((_b, res) =>
      chatStream(res, [
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'get_order', arguments: '{"id"' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: ':7}' } }] }),
        chunk({}, 'tool_calls'),
      ]),
    );
    for await (const _ of await client.chat.completions.create({ model: 'gpt-4o', messages: hi, tools: [tool], stream: true }));
    const expected = [{ role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'get_order', arguments: { id: 7 } }], finish_reason: 'tool_calls' }];
    const spans = await fake.spans();
    expect(outputs(spans[0])).toEqual(expected);
    expect(outputs(spans[1])).toEqual(expected);
    expect(spans[0].attrs['gen_ai.response.finish_reasons']).toEqual(['tool_calls']);
  });

  it('OpenAI runTools records each model call', async () => {
    let n = 0;
    fake.reply((_b, res) => json(res, n++ ? chatCompletion() : toolChat()));
    const runner = wrapOpenAI(fake.openai(), { captureContent: true }).chat.completions.runTools({
      model: 'gpt-4o',
      messages: hi,
      tools: [{ type: 'function', function: { name: 'get_order', description: 'Order status', parameters: { type: 'object', properties: {} }, parse: JSON.parse, function: async () => 'shipped' } }],
    });
    expect(await runner.finalContent()).toBe('Hello');
    const spans = await fake.spans();
    expect(spans).toHaveLength(2);
    expect(inputs(spans[0])).toHaveLength(1);
    expect(inputs(spans[1]).slice(1)).toEqual([
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'get_order', arguments: { id: 7 } }] },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c1', response: 'shipped' }] },
    ]);
  });

  it('Anthropic, plain, streamed and toolRunner', async () => {
    const use = { type: 'tool_use', id: 't1', name: 'get_order', input: { id: 7 } };
    fake.reply((_b, res) => json(res, message({ content: [use], stop_reason: 'tool_use' })));
    const client = wrapAnthropic(fake.anthropic(), { captureContent: true });
    await client.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi });
    fake.reply((_b, res) =>
      typedStream(res, [
        { type: 'message_start', message: message({ content: [], stop_reason: null }) },
        { type: 'content_block_start', index: 0, content_block: { ...use, input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"id":' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '7}' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ]),
    );
    const final = await client.messages.stream({ model: 'claude-x', max_tokens: 9, messages: hi }).finalMessage();
    expect(final.content[0]).toMatchObject({ input: { id: 7 } });
    const expected = [{ role: 'assistant', parts: [{ type: 'tool_call', id: 't1', name: 'get_order', arguments: { id: 7 } }], finish_reason: 'tool_use' }];
    let spans = await fake.spans();
    expect(outputs(spans[0])).toEqual(expected);
    expect(outputs(spans[1])).toEqual(expected);

    fake.reset();
    let n = 0;
    fake.reply((_b, res) => json(res, n++ ? message() : message({ content: [use], stop_reason: 'tool_use' })));
    await client.beta.messages.toolRunner({
      model: 'claude-x',
      max_tokens: 9,
      messages: hi,
      tools: [{ type: 'custom', name: 'get_order', input_schema: { type: 'object' }, parse: (x: unknown) => x, run: () => 'shipped' }],
    } as any);
    spans = await fake.spans();
    expect(spans).toHaveLength(2);
    expect(inputs(spans[1]).at(-1)).toEqual({ role: 'user', parts: [{ type: 'tool_call_response', id: 't1', response: 'shipped' }] });
  });

  it('OpenAI responses function calls', async () => {
    fake.reply((_b, res) => json(res, response({ output: [{ type: 'function_call', id: 'f', call_id: 'c1', name: 'get_order', arguments: '{"id":7}', status: 'completed' }] })));
    await wrapOpenAI(fake.openai(), { captureContent: true }).responses.create({
      model: 'gpt-5',
      instructions: 'Be short.',
      input: [
        { role: 'user', content: 'where?' },
        { type: 'function_call', call_id: 'c0', name: 'find', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c0', output: 'found' },
      ],
    });
    const [span] = await fake.spans();
    expect(JSON.parse(span.attrs['gen_ai.system_instructions'])).toEqual([{ type: 'text', content: 'Be short.' }]);
    expect(inputs(span)).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'where?' }] },
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c0', name: 'find', arguments: {} }] },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c0', response: 'found' }] },
    ]);
    expect(outputs(span)).toEqual([{ role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'get_order', arguments: { id: 7 } }], finish_reason: 'completed' }]);
  });
});

describe('A07 cached tokens', () => {
  const usage = async () => {
    const [span] = await fake.spans();
    fake.reset();
    return Object.fromEntries(Object.entries(span.attrs).filter(([k]) => k.startsWith('gen_ai.usage.')).map(([k, v]) => [k.slice(13), v]));
  };

  it('Anthropic: input includes cache read and cache creation, plain and streamed', async () => {
    const cached = { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 };
    const expected = { input_tokens: 125, output_tokens: 3, 'cache_read.input_tokens': 100, 'cache_write.input_tokens': 20 };
    const client = wrapAnthropic(fake.anthropic());
    fake.reply((_b, res) => json(res, message({ usage: { ...cached, output_tokens: 3 } })));
    await client.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi });
    expect(await usage()).toEqual(expected);
    fake.reply((_b, res) =>
      typedStream(res, [
        { type: 'message_start', message: message({ content: [], usage: { ...cached, output_tokens: 1 } }) },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3, input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null } },
        { type: 'message_stop' },
      ]),
    );
    for await (const _ of await client.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi, stream: true }));
    expect(await usage()).toEqual(expected);
  });

  it('OpenAI: input already includes the cache, nothing is added', async () => {
    const client = wrapOpenAI(fake.openai());
    const details = { cached_tokens: 100, cache_write_tokens: 20 };
    const expected = { input_tokens: 125, output_tokens: 3, 'cache_read.input_tokens': 100, 'cache_write.input_tokens': 20 };
    fake.reply((_b, res) => json(res, chatCompletion({ usage: { prompt_tokens: 125, completion_tokens: 3, prompt_tokens_details: details } })));
    await client.chat.completions.create({ model: 'gpt-4o', messages: hi });
    expect(await usage()).toEqual(expected);
    fake.reply((_b, res) => chatStream(res, [usageChunk({ prompt_tokens: 125, completion_tokens: 3, prompt_tokens_details: details })]));
    for await (const _ of await client.chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true }));
    expect(await usage()).toEqual(expected);
    fake.reply((_b, res) => json(res, response({ usage: { input_tokens: 125, output_tokens: 3, input_tokens_details: details } })));
    await client.responses.create({ model: 'gpt-5', input: 'hi' });
    expect(await usage()).toEqual(expected);
  });

  it('values the provider did not send are left out', async () => {
    fake.reply((_b, res) => json(res, chatCompletion({ usage: undefined, id: undefined })));
    await wrapOpenAI(fake.openai()).chat.completions.create({ model: 'gpt-4o', messages: hi });
    expect(await usage()).toEqual({});
  });
});

const MARK = 'ZXQMARKER';

describe('A08 content off: the marker appears nowhere in the export', () => {
  const clean = async (count: number) => {
    const spans = await fake.spans();
    expect(spans).toHaveLength(count);
    const all = fake.exports.join('\n');
    expect(all).toContain('gen_ai.operation.name');
    expect(all).not.toContain(MARK);
  };

  it('prompt, system prompt, answer, tool arguments and results, both providers', async () => {
    const openai = wrapOpenAI(fake.openai());
    const anthropic = wrapAnthropic(fake.anthropic());
    const messages = [{ role: 'system' as const, content: MARK }, { role: 'user' as const, content: MARK }];
    const call = { id: 'c1', type: 'function', function: { name: 'f', arguments: `{"q":"${MARK}"}` } };
    fake.reply((_b, res) => json(res, chatCompletion({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: MARK, tool_calls: [call] } }] })));
    await openai.chat.completions.create({ model: 'gpt-4o', messages });
    fake.reply((_b, res) => chatStream(res, [chunk({ role: 'assistant', content: MARK, tool_calls: [{ index: 0, ...call }] }, 'stop')]));
    await openai.chat.completions.stream({ model: 'gpt-4o', messages }).done();
    fake.reply((_b, res) => json(res, response({ instructions: MARK, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: MARK, annotations: [] }] }] })));
    await openai.responses.create({ model: 'gpt-5', instructions: MARK, input: MARK });
    fake.reply((_b, res) => json(res, { data: [], model: 'e', usage: { prompt_tokens: 1 } }));
    await openai.embeddings.create({ model: 'e', input: MARK, encoding_format: 'float' });
    fake.reply((_b, res) => json(res, message({ content: [{ type: 'text', text: MARK }, { type: 'tool_use', id: 't', name: 'f', input: { q: MARK } }] })));
    await anthropic.messages.create({
      model: 'claude-x',
      max_tokens: 9,
      system: MARK,
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: MARK }] }],
    });
    const manual = startAiCall({ provider: 'x', model: 'm', inputMessages: [{ role: 'user', parts: [{ type: 'text', content: MARK }] }], systemInstructions: [{ type: 'text', content: MARK }] });
    manual.recordResponse({ outputMessages: [{ role: 'assistant', parts: [{ type: 'text', content: MARK }] }] });
    manual.recordError(new Error(MARK));
    manual.end();
    await clean(6);
  });

  it('provider error messages, plain and midway through a stream', async () => {
    const openai = wrapOpenAI(fake.openai());
    const error = { message: `bad prompt: ${MARK}`, type: MARK, code: MARK, param: MARK };
    fake.reply((_b, res) => json(res, { error }, 400));
    await expect(openai.chat.completions.create({ model: 'gpt-4o', messages: hi })).rejects.toThrow(MARK);
    await expect(wrapAnthropic(fake.anthropic()).messages.create({ model: 'claude-x', max_tokens: 9, messages: hi })).rejects.toThrow(MARK);
    fake.reply((_b, res) => {
      openSse(res);
      res.end(sseData({ error }, 'error'));
    });
    await expect(openai.chat.completions.stream({ model: 'gpt-4o', messages: hi }).done()).rejects.toThrow(MARK);
    fake.reply((_b, res) => json(res, response({ status: 'failed', output: [], error: { code: `${MARK} x`, message: MARK } })));
    await openai.responses.create({ model: 'gpt-5', input: 'hi' });
    await clean(4);
  });
});

describe('A09 content on', () => {
  it('messages and system instructions in the OpenTelemetry shape, files replaced by type and size', async () => {
    const data = Buffer.alloc(3000, 7).toString('base64');
    fake.reply((_b, res) => json(res, chatCompletion()));
    await wrapOpenAI(fake.openai(), { captureContent: true }).chat.completions.create({
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'Be short.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } },
            { type: 'image_url', image_url: { url: 'https://example.com/secret.png?token=abc' } },
            { type: 'input_audio', input_audio: { data, format: 'wav' } },
            { type: 'file', file: { file_data: `data:application/pdf;base64,${data}`, filename: 'x.pdf' } },
          ],
        },
      ],
    });
    fake.reply((_b, res) => json(res, message()));
    await wrapAnthropic(fake.anthropic(), { captureContent: true }).messages.create({
      model: 'claude-x',
      max_tokens: 9,
      system: [{ type: 'text', text: 'Be kind.' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
            { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'private file text' } },
            { type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] },
          ],
        },
      ],
    });
    const [chat, claude] = await fake.spans();
    expect(inputs(chat)).toEqual([
      { role: 'system', parts: [{ type: 'text', content: 'Be short.' }] },
      {
        role: 'user',
        parts: [
          { type: 'text', content: 'what is this?' },
          { type: 'blob', modality: 'image', mime_type: 'image/png', size: 3000 },
          { type: 'uri', modality: 'image' },
          { type: 'blob', modality: 'audio', mime_type: 'audio/wav', size: 3000 },
          { type: 'blob', modality: 'file', mime_type: 'application/pdf', size: 3000 },
        ],
      },
    ]);
    expect(outputs(chat)).toEqual([{ role: 'assistant', parts: [{ type: 'text', content: 'Hello' }], finish_reason: 'stop' }]);
    expect(JSON.parse(claude.attrs['gen_ai.system_instructions'])).toEqual([{ type: 'text', content: 'Be kind.' }]);
    expect(inputs(claude)[0].parts).toEqual([
      { type: 'blob', modality: 'image', mime_type: 'image/jpeg', size: 3000 },
      { type: 'blob', modality: 'document', mime_type: 'text/plain', size: 17 },
      { type: 'tool_call_response', id: 't', response: [{ type: 'blob', modality: 'image', mime_type: 'image/png', size: 3000 }] },
    ]);
    const all = fake.exports.join('');
    expect(all).not.toContain(data.slice(0, 40));
    expect(all).not.toContain('token=abc');
    expect(all).not.toContain('private file text');
  });

  it('manual messages lose file bytes and links too', async () => {
    const call = startAiCall({
      captureContent: true,
      inputMessages: [
        {
          role: 'user',
          parts: [
            { type: 'blob', modality: 'image', mime_type: 'image/png', content: 'QUJDRA==' },
            { type: 'uri', modality: 'image', uri: 'https://example.com/a?token=abc' },
          ],
        },
      ],
    });
    call.end();
    const [span] = await fake.spans();
    expect(inputs(span)[0].parts).toEqual([
      { type: 'blob', modality: 'image', mime_type: 'image/png', size: 4 },
      { type: 'uri', modality: 'image' },
    ]);
  });

  it('an abandoned stream records what was received', async () => {
    const [created, ...rest] = responseEvents();
    const open = (events: any[], named: boolean) =>
      fake.reply((_b, res) => {
        openSse(res);
        for (const e of events) res.write(sseData(e, named ? e.type : undefined));
      });
    const take = async (stream: AsyncIterable<unknown>, count: number) => {
      let n = 0;
      for await (const _ of stream) if (++n === count) break;
    };
    const openai = wrapOpenAI(fake.openai(), { captureContent: true });
    open([chunk({ role: 'assistant', content: 'Hel' })], false);
    await take(await openai.chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true }), 1);
    open([created, ...rest.slice(0, 3)], true);
    await take(await openai.responses.create({ model: 'gpt-5', input: 'hi', stream: true }), 4);
    open(messageEvents().slice(0, 3), true);
    await take(await wrapAnthropic(fake.anthropic(), { captureContent: true }).messages.create({ model: 'claude-x', max_tokens: 9, messages: hi, stream: true }), 3);
    const partial = [{ role: 'assistant', parts: [{ type: 'text', content: 'Hel' }] }];
    expect((await fake.spans()).map(outputs)).toEqual([partial, partial, partial]);
  });

  it('stays under the size limit and stays readable JSON', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const history = Array.from({ length: 50 }, (_, i) => ({ role: 'user' as const, content: `${i} ${'x'.repeat(1000)}` }));
    const client = wrapOpenAI(fake.openai(), { captureContent: true });
    await client.chat.completions.create({ model: 'gpt-4o', messages: history });
    await client.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: '"'.repeat(100_000) }] });
    const [many, huge] = await fake.spans();
    expect(many.attrs['gen_ai.input.messages'].length).toBeLessThanOrEqual(10_240);
    expect(inputs(many).at(-1).parts[0].content).toMatch(/^49 x/);
    expect(inputs(many)[0].parts[0].content).toMatch(/earlier messages omitted/);
    expect(huge.attrs['gen_ai.input.messages'].length).toBeLessThanOrEqual(10_240);
    expect(inputs(huge)[0].parts[0].content).toMatch(/truncated/);
  });

  it('error message and stack are recorded with content on', async () => {
    fake.reply((_b, res) => json(res, { error: { message: 'bad thing' } }, 400));
    await expect(wrapOpenAI(fake.openai(), { captureContent: true }).chat.completions.create({ model: 'gpt-4o', messages: hi })).rejects.toThrow();
    const [span] = await fake.spans();
    expect(span.status.message).toBe('400 bad thing');
    expect(span.events[0].attrs['exception.message']).toBe('400 bad thing');
  });
});

describe('usage and contract details', () => {
  const attrs = async () => {
    const [span] = await fake.spans();
    fake.reset();
    return span.attrs;
  };

  it('the output_tokens of message_start is a placeholder: recorded only once confirmed', async () => {
    fake.reply((_b, res) => {
      openSse(res);
      for (const e of messageEvents().slice(0, 3)) res.write(sseData(e, e.type));
    });
    const stream = await wrapAnthropic(fake.anthropic()).messages.create({ model: 'claude-x', max_tokens: 9, messages: hi, stream: true });
    let n = 0;
    for await (const _ of stream) if (++n === 3) break;
    const span = await attrs();
    expect(span['gen_ai.usage.input_tokens']).toBe(10);
    expect(span).not.toHaveProperty('gen_ai.usage.output_tokens');
  });

  it('usage.iterations, when present, is the total: every entry is added', async () => {
    const iterations = [
      { type: 'compaction', input_tokens: 180, output_tokens: 35, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 },
      { type: 'message', input_tokens: 23, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 2 },
    ];
    const usage = { input_tokens: 23, output_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 0, iterations };
    const expected = {
      'gen_ai.usage.input_tokens': 210,
      'gen_ai.usage.output_tokens': 45,
      'gen_ai.usage.cache_read.input_tokens': 5,
      'gen_ai.usage.cache_write.input_tokens': 2,
    };
    const client = wrapAnthropic(fake.anthropic());
    fake.reply((_b, res) => json(res, message({ usage })));
    await client.beta.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi });
    expect(await attrs()).toMatchObject(expected);
    fake.reply((_b, res) =>
      typedStream(res, [
        { type: 'message_start', message: message({ content: [], usage: { input_tokens: 23, output_tokens: 1 } }) },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
        { type: 'message_stop' },
      ]),
    );
    for await (const _ of await client.beta.messages.create({ model: 'claude-x', max_tokens: 9, messages: hi, stream: true }));
    expect(await attrs()).toMatchObject(expected);
  });

  it('the conversation id of the provider request is the last resort', async () => {
    fake.reply((_b, res) => json(res, response()));
    const client = wrapOpenAI(fake.openai());
    const call = (over: object) => client.responses.create({ model: 'gpt-5', input: 'hi', ...over });
    await call({ conversation: 'conv_1' });
    expect((await attrs())['gen_ai.conversation.id']).toBe('conv_1');
    await call({ conversation: { id: 'conv_2' } });
    expect((await attrs())['gen_ai.conversation.id']).toBe('conv_2');
    await withConversation('mine', () => call({ conversation: 'conv_1' }));
    expect((await attrs())['gen_ai.conversation.id']).toBe('mine');
    await wrapOpenAI(fake.openai(), { conversationId: 'opt' }).responses.create({ model: 'gpt-5', input: 'hi', conversation: 'conv_1' });
    expect((await attrs())['gen_ai.conversation.id']).toBe('opt');
  });

  it('manual tool span: internal, with arguments and result only with content on', async () => {
    const record = (captureContent: boolean) => {
      const call = startAiCall({ operation: 'execute_tool', toolName: 'get_order', captureContent, toolArguments: { id: 7, note: MARK } });
      call.recordResponse({ toolResult: `shipped ${MARK}` });
      call.end();
    };
    record(false);
    const [off] = await fake.spans();
    expect(off.kind).toBe(1);
    expect(fake.exports.join('')).not.toContain(MARK);
    fake.reset();
    record(true);
    const on = await attrs();
    expect(JSON.parse(on['gen_ai.tool.call.arguments'])).toEqual({ id: 7, note: MARK });
    expect(on['gen_ai.tool.call.result']).toBe(`shipped ${MARK}`);
    const big = startAiCall({ operation: 'execute_tool', toolName: 'f', captureContent: true, toolArguments: { a: 'x'.repeat(50_000) } });
    big.recordResponse({ toolResult: 'y'.repeat(50_000) });
    big.end();
    const cut = await attrs();
    expect(cut['gen_ai.tool.call.arguments'].length).toBeLessThanOrEqual(10_240);
    expect(JSON.parse(cut['gen_ai.tool.call.arguments']).a).toMatch(/truncated/);
    expect(cut['gen_ai.tool.call.result'].length).toBeLessThanOrEqual(10_240);
  });

  it('files and links are removed at any depth', async () => {
    const nested = [
      { type: 'blob', modality: 'image', content: 'QUJD'.repeat(10) },
      { more: [{ type: 'uri', modality: 'image', uri: 'https://x.test/?token=abc' }] },
    ];
    const call = startAiCall({
      captureContent: true,
      inputMessages: [{ role: 'tool', parts: [{ type: 'tool_call_response', id: '1', response: nested }] }],
    });
    call.end();
    const tool = startAiCall({ operation: 'execute_tool', toolName: 'f', captureContent: true });
    tool.recordResponse({ toolResult: { images: nested } });
    tool.end();
    await fake.spans();
    const all = fake.exports.join('');
    expect(all).not.toContain('QUJDQUJD');
    expect(all).not.toContain('token=abc');
  });
});

describe('links in text stay, links and files given as parts do not', () => {
  const LINK = 'https://example.com/page?q=1';
  const data = 'QUJD'.repeat(20);
  const dataUrl = `data:image/png;base64,${data}`;

  it('a URL written inside ordinary text is kept', async () => {
    const text = `read ${LINK} and data:text/plain;base64,AAAA please`;
    fake.reply((_b, res) => json(res, message({ content: [{ type: 'text', text }] })));
    await wrapAnthropic(fake.anthropic(), { captureContent: true }).messages.create({
      model: 'claude-x',
      max_tokens: 9,
      system: text,
      messages: [{ role: 'user', content: [{ type: 'text', text }, { type: 'tool_result', tool_use_id: 't', content: text }] }],
    });
    const call = startAiCall({ operation: 'execute_tool', toolName: 'f', captureContent: true, toolArguments: { type: 'url', url: LINK } });
    call.recordResponse({ toolResult: { url: LINK, note: text } });
    call.end();
    const [claude, tool] = await fake.spans();
    expect(inputs(claude)[0].parts).toEqual([
      { type: 'text', content: text },
      { type: 'tool_call_response', id: 't', response: text },
    ]);
    expect(outputs(claude)[0].parts).toEqual([{ type: 'text', content: text }]);
    expect(JSON.parse(claude.attrs['gen_ai.system_instructions'])).toEqual([{ type: 'text', content: text }]);
    // arguments are data of the tool, not parts
    expect(JSON.parse(tool.attrs['gen_ai.tool.call.arguments'])).toEqual({ type: 'url', url: LINK });
    expect(JSON.parse(tool.attrs['gen_ai.tool.call.result'])).toEqual({ url: LINK, note: text });
  });

  it('parts of any spelling lose their URL and bytes, at any depth', async () => {
    const parts = [
      { type: 'uri', modality: 'image', uri: LINK },
      { type: 'uri', modality: 'image', uri: dataUrl },
      { type: 'image_url', image_url: { url: LINK } },
      { type: 'image_url', image_url: { url: dataUrl } },
      { type: 'input_image', image_url: dataUrl },
      { type: 'input_file', file_url: LINK },
      { type: 'file', file: { file_data: dataUrl, filename: 'secret.png' } },
      { type: 'image', source: { type: 'url', url: LINK } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
      { type: 'resource_link', uri: LINK, name: 'x' },
      { type: 'tool_call_response', id: '2', response: [{ deeper: { type: 'image_url', image_url: { url: LINK } } }, dataUrl] },
    ];
    const call = startAiCall({
      captureContent: true,
      inputMessages: [{ role: 'tool', parts: [{ type: 'tool_call_response', id: '1', response: parts }] }],
    });
    call.end();
    const direct = startAiCall({ captureContent: true, inputMessages: [{ role: 'user', parts: parts as any }] });
    direct.end();
    const tool = startAiCall({ operation: 'execute_tool', toolName: 'f', captureContent: true });
    tool.recordResponse({ toolResult: parts });
    tool.end();
    const spans = await fake.spans();
    const all = fake.exports.join('');
    expect(all).not.toContain('example.com');
    expect(all).not.toContain('QUJDQUJD');
    expect(all).not.toContain('secret.png');
    expect(inputs(spans[1])[0].parts.slice(3, 5)).toEqual([
      { type: 'image_url', mime_type: 'image/png', size: 60 },
      { type: 'input_image', mime_type: 'image/png', size: 60 },
    ]);
  });
});
