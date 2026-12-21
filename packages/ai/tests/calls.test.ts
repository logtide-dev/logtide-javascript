// A01, A02, A05, A13 and the shape of what the clients hand back
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hub } from '@logtide/core';
import OpenAI from 'openai';
import { startSpan } from './span';
import { wrapAnthropic, wrapOpenAI } from '../src';
import {
  chatCompletion, chatStream, chunk, hi, json, message, messageEvents, response, responseEvents,
  startFake, typedStream, usageChunk, type Fake,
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

const only = async () => {
  const spans = await fake.spans();
  expect(spans).toHaveLength(1);
  return spans[0];
};

describe('A01 plain call', () => {
  it('OpenAI chat: same result, one client span', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const plain = await fake.openai().chat.completions.create({ model: 'gpt-4o', messages: hi });
    const result = await wrapOpenAI(fake.openai()).chat.completions.create({ model: 'gpt-4o', messages: hi });
    expect(result).toEqual(plain);
    expect(result._request_id).toBe('req_1');
    const span = await only();
    expect(span.name).toBe('chat gpt-4o');
    expect(span.kind).toBe(3);
    expect(span.status.code).toBe(1);
    expect(span.parentSpanId).toBeUndefined();
    expect(span.attrs).toEqual({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'gpt-4o',
      'gen_ai.response.model': 'gpt-4o-2024',
      'gen_ai.response.id': 'chatcmpl-1',
      'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.usage.input_tokens': 10,
      'gen_ai.usage.output_tokens': 3,
    });
    expect(fake.requests[0].body).toEqual(fake.requests[1].body);
  });

  it('keeps withResponse() and asResponse(), and never reads a body the caller wants raw', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const client = wrapOpenAI(fake.openai());
    const { data, response: raw, request_id } = await client.chat.completions.create({ model: 'gpt-4o', messages: hi }).withResponse();
    expect(data.id).toBe('chatcmpl-1');
    expect(raw.status).toBe(200);
    expect(request_id).toBe('req_1');
    const only_raw = await client.chat.completions.create({ model: 'gpt-4o', messages: hi }).asResponse();
    expect(((await only_raw.json()) as any).id).toBe('chatcmpl-1');
    const spans = await fake.spans();
    expect(spans).toHaveLength(2);
    expect(spans[1].attrs['gen_ai.response.id']).toBeUndefined();
  });

  it('OpenAI responses', async () => {
    fake.reply((_b, res) => json(res, response()));
    const result = await wrapOpenAI(fake.openai()).responses.create({ model: 'gpt-5', input: 'hi' });
    expect(result.output_text).toBe('Hello');
    const span = await only();
    expect(span.name).toBe('chat gpt-5');
    expect(span.attrs).toMatchObject({
      'gen_ai.response.id': 'resp_1',
      'gen_ai.response.finish_reasons': ['completed'],
      'gen_ai.usage.input_tokens': 10,
      'gen_ai.usage.output_tokens': 3,
      'gen_ai.usage.cache_read.input_tokens': 0,
    });
  });

  it('Anthropic messages, create and beta create', async () => {
    fake.reply((_b, res) => json(res, message()));
    const client = wrapAnthropic(fake.anthropic());
    const result = await client.messages.create({ model: 'claude-x', max_tokens: 10, messages: hi });
    expect(result).toMatchObject({ id: 'msg_1' });
    await client.beta.messages.create({ model: 'claude-x', max_tokens: 10, messages: hi });
    const spans = await fake.spans();
    expect(spans).toHaveLength(2);
    expect(spans[0].attrs).toEqual({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-x',
      'gen_ai.response.model': 'claude-x-2026',
      'gen_ai.response.id': 'msg_1',
      'gen_ai.response.finish_reasons': ['end_turn'],
      'gen_ai.usage.input_tokens': 10,
      'gen_ai.usage.output_tokens': 3,
    });
  });

  it('the parse() helpers return the parsed result', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const chat = await wrapOpenAI(fake.openai()).chat.completions.parse({ model: 'gpt-4o', messages: hi });
    expect(chat.choices[0].message.parsed).toBeNull();
    fake.reply((_b, res) => json(res, response()));
    const resp = await wrapOpenAI(fake.openai()).responses.parse({ model: 'gpt-5', input: 'hi' });
    expect(resp.output_parsed).toBeNull();
    fake.reply((_b, res) => json(res, message()));
    const msg = await wrapAnthropic(fake.anthropic()).messages.parse({ model: 'claude-x', max_tokens: 10, messages: hi });
    expect(msg.parsed_output).toBeNull();
    const spans = await fake.spans();
    expect(spans.map((s) => s.attrs['gen_ai.usage.output_tokens'])).toEqual([3, 3, 3]);
  });

  it('keeps the client class, wraps clones, and does not double a wrapped client', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const client = wrapOpenAI(wrapOpenAI(fake.openai()), { provider: 'groq' });
    expect(client).toBeInstanceOf(OpenAI);
    await client.withOptions({ timeout: 5000 }).chat.completions.create({ model: 'gpt-4o', messages: hi });
    expect((await only()).attrs['gen_ai.provider.name']).toBe('groq');
  });

  it('is a child of the active span', async () => {
    fake.reply((_b, res) => json(res, chatCompletion()));
    const parent = startSpan('parent');
    await wrapOpenAI(fake.openai(), { scope: parent.scope }).chat.completions.create({ model: 'gpt-4o', messages: hi });
    parent.end();
    const [child, root] = await fake.spans();
    expect(child.parentSpanId).toBe(root.spanId);
    expect(child.traceId).toBe(root.traceId);
  });
});

describe('A02 streaming to the end', () => {
  const check = async (input = 10, output = 3) => {
    const span = await only();
    expect(span.status.code).toBe(1);
    expect(span.attrs['gen_ai.usage.input_tokens']).toBe(input);
    expect(span.attrs['gen_ai.usage.output_tokens']).toBe(output);
    return span;
  };
  const chatReply = () =>
    fake.reply((_b, res) =>
      chatStream(res, [
        chunk({ role: 'assistant', content: 'Hel' }),
        chunk({ content: 'lo' }),
        chunk({}, 'stop'),
        usageChunk({ prompt_tokens: 10, completion_tokens: 3 }),
      ]),
    );

  it('OpenAI chat with stream: true, without adding stream options', async () => {
    chatReply();
    const stream = await wrapOpenAI(fake.openai()).chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true });
    let text = '';
    for await (const c of stream) text += c.choices[0]?.delta.content ?? '';
    expect(text).toBe('Hello');
    const span = await check();
    expect(span.attrs['gen_ai.response.finish_reasons']).toEqual(['stop']);
    expect(span.attrs['gen_ai.response.model']).toBe('gpt-4o-2024');
    expect(fake.requests[0].body).toEqual({ model: 'gpt-4o', messages: hi, stream: true });
  });

  it('OpenAI chat without usage from the provider records none', async () => {
    fake.reply((_b, res) => chatStream(res, [chunk({ content: 'x' }, 'stop')]));
    const stream = await wrapOpenAI(fake.openai()).chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true });
    for await (const _ of stream);
    const span = await only();
    expect(span.attrs).not.toHaveProperty('gen_ai.usage.input_tokens');
    expect(span.attrs).not.toHaveProperty('gen_ai.usage.output_tokens');
  });

  it('OpenAI chat.completions.stream()', async () => {
    chatReply();
    const runner = wrapOpenAI(fake.openai()).chat.completions.stream({ model: 'gpt-4o', messages: hi });
    expect(await runner.finalContent()).toBe('Hello');
    await check();
  });

  it('tee() and toReadableStream() still record', async () => {
    chatReply();
    const client = wrapOpenAI(fake.openai());
    const stream = await client.chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true });
    const [left, right] = stream.tee();
    let n = 0;
    for await (const _ of left) n++;
    for await (const _ of right) n++;
    expect(n).toBe(8);
    await check();
    fake.reset();
    const other = await client.chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true });
    expect((await new Response(other.toReadableStream() as any).text()).split('\n')).toHaveLength(5);
    await check();
  });

  it('OpenAI responses with stream: true', async () => {
    fake.reply((_b, res) => typedStream(res, responseEvents()));
    const stream = await wrapOpenAI(fake.openai()).responses.create({ model: 'gpt-5', input: 'hi', stream: true });
    let n = 0;
    for await (const _ of stream) n++;
    expect(n).toBe(responseEvents().length);
    const span = await check();
    expect(span.attrs['gen_ai.response.id']).toBe('resp_1');
  });

  it('OpenAI responses.stream()', async () => {
    fake.reply((_b, res) => typedStream(res, responseEvents()));
    const final = await wrapOpenAI(fake.openai()).responses.stream({ model: 'gpt-5', input: 'hi' }).finalResponse();
    expect(final.output_text).toBe('Hello');
    await check();
  });

  it('Anthropic messages with stream: true', async () => {
    fake.reply((_b, res) => typedStream(res, messageEvents()));
    const stream = await wrapAnthropic(fake.anthropic()).messages.create({ model: 'claude-x', max_tokens: 10, messages: hi, stream: true });
    let n = 0;
    for await (const _ of stream) n++;
    expect(n).toBe(messageEvents().length);
    const span = await check();
    expect(span.attrs['gen_ai.response.finish_reasons']).toEqual(['end_turn']);
    expect(span.attrs['gen_ai.response.id']).toBe('msg_1');
  });

  it('Anthropic messages.stream() and beta.messages.stream()', async () => {
    fake.reply((_b, res) => typedStream(res, messageEvents()));
    const client = wrapAnthropic(fake.anthropic());
    expect(await client.messages.stream({ model: 'claude-x', max_tokens: 10, messages: hi }).finalText()).toBe('Hello');
    await check();
    fake.reset();
    expect(await client.beta.messages.stream({ model: 'claude-x', max_tokens: 10, messages: hi }).finalText()).toBe('Hello');
    await check();
  });
});

describe('A05 provider error', () => {
  it('OpenAI: the same error reaches the caller, after one request', async () => {
    fake.reply((_b, res) => json(res, { error: { message: 'slow down', type: 'rate_limit_error' } }, 429));
    const fail = (c: OpenAI) => c.chat.completions.create({ model: 'gpt-4o', messages: hi }).then(() => null, (e) => e);
    const plain = await fail(fake.openai());
    const wrapped = await fail(wrapOpenAI(fake.openai()));
    expect(wrapped.constructor).toBe(plain.constructor);
    expect(wrapped.message).toBe(plain.message);
    expect(wrapped.status).toBe(429);
    expect(fake.requests).toHaveLength(2);
    const span = await only();
    expect(span.status.code).toBe(2);
    expect(span.attrs['error.type']).toBe('RateLimitError');
    expect(span.attrs['http.response.status_code']).toBe(429);
    expect(span.events).toEqual([{ name: 'exception', attrs: { 'exception.type': 'RateLimitError' } }]);
  });

  it('every way of consuming a failed call rejects and records once', async () => {
    fake.reply((_b, res) => json(res, { error: { message: 'no' } }, 400));
    const client = wrapOpenAI(fake.openai());
    const create = () => client.chat.completions.create({ model: 'gpt-4o', messages: hi });
    await expect(create().withResponse()).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    await expect(create().asResponse()).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    await expect(client.chat.completions.parse({ model: 'gpt-4o', messages: hi })).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    await expect(client.chat.completions.stream({ model: 'gpt-4o', messages: hi }).done()).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    expect((await fake.spans()).map((s) => s.status.code)).toEqual([2, 2, 2, 2]);
  });

  it('a body that does not parse is an error', async () => {
    fake.reply((_b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{nope');
    });
    await expect(wrapOpenAI(fake.openai()).chat.completions.create({ model: 'gpt-4o', messages: hi })).rejects.toThrow(SyntaxError);
    expect((await only()).status.code).toBe(2);
  });

  it('Anthropic: same error', async () => {
    fake.reply((_b, res) => json(res, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, 529));
    const error = await wrapAnthropic(fake.anthropic()).messages.create({ model: 'claude-x', max_tokens: 1, messages: hi }).then(() => null, (e) => e);
    expect(error.status).toBe(529);
    expect((await only()).attrs['error.type']).toBe(error.constructor.name);
  });
});

describe('A13 embeddings', () => {
  it('records input tokens and leaves the vectors alone', async () => {
    const floats = Buffer.from(new Float32Array([1, 2]).buffer).toString('base64');
    fake.reply((_b, res) =>
      json(res, { object: 'list', model: 'emb-3-2026', data: [{ object: 'embedding', index: 0, embedding: floats }], usage: { prompt_tokens: 4, total_tokens: 4 } }),
    );
    const result = await wrapOpenAI(fake.openai(), { captureContent: true }).embeddings.create({ model: 'emb-3', input: 'hi' });
    expect(Array.from(result.data[0].embedding)).toEqual([1, 2]);
    const span = await only();
    expect(span.name).toBe('embeddings emb-3');
    expect(span.attrs).toEqual({
      'gen_ai.operation.name': 'embeddings',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'emb-3',
      'gen_ai.response.model': 'emb-3-2026',
      'gen_ai.usage.input_tokens': 4,
    });
  });
});
