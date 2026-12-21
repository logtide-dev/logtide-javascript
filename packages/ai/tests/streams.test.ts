// A03 abandoned and A04 failing midway
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hub } from '@logtide/core';
import OpenAI from 'openai';
import { wrapAnthropic, wrapOpenAI } from '../src';
import {
  chunk, hi, messageEvents, openSse, responseEvents, sseData, startFake, tick, type Fake,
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

/** Sends the first events and leaves the connection open. */
const partial = (events: any[], named: boolean) =>
  fake.reply((_b, res) => {
    openSse(res);
    for (const e of events) res.write(sseData(e, named ? e.type : undefined));
  });
const chatPartial = () => partial([chunk({ role: 'assistant', content: 'Hel' }), chunk({ content: 'lo' })], false);

const abandoned = async () => {
  await tick();
  const spans = await fake.spans();
  expect(spans).toHaveLength(1);
  expect(spans[0].status.code).toBe(1);
  expect(spans[0].attrs).not.toHaveProperty('error.type');
  expect(spans[0].events).toEqual([]);
  return spans[0];
};
const create = () => wrapOpenAI(fake.openai()).chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true });

describe('A03 streaming abandoned', () => {
  it('break out of a chat stream', async () => {
    chatPartial();
    const stream = await create();
    for await (const _ of stream) break;
    expect(stream.controller.signal.aborted).toBe(true);
    expect((await abandoned()).attrs['gen_ai.response.id']).toBe('chatcmpl-1');
  });

  it('abort without ever reading', async () => {
    chatPartial();
    (await create()).controller.abort();
    await abandoned();
  });

  it('abort while waiting for the next chunk', async () => {
    chatPartial();
    const stream = await create();
    setTimeout(() => stream.controller.abort(), 50);
    let n = 0;
    for await (const _ of stream) n++;
    expect(n).toBe(2);
    await abandoned();
  });

  it('cancel a readable stream', async () => {
    chatPartial();
    const reader = (await create()).toReadableStream().getReader();
    await reader.read();
    await reader.cancel();
    await abandoned();
  });

  it('delivers a chunk as soon as it arrives', async () => {
    chatPartial();
    const stream = await create();
    const it = stream[Symbol.asyncIterator]();
    expect((await it.next()).value.choices[0].delta.content).toBe('Hel');
    await it.return!();
    await abandoned();
  });

  it('break out of the stream() helpers', async () => {
    chatPartial();
    for await (const _ of wrapOpenAI(fake.openai()).chat.completions.stream({ model: 'gpt-4o', messages: hi })) break;
    await abandoned();
    fake.reset();
    partial(responseEvents().slice(0, 4), true);
    for await (const e of wrapOpenAI(fake.openai()).responses.stream({ model: 'gpt-5', input: 'hi' })) {
      if (e.type === 'response.output_text.delta') break;
    }
    expect((await abandoned()).attrs['gen_ai.response.id']).toBe('resp_1');
    fake.reset();
    partial(messageEvents().slice(0, 3), true);
    for await (const e of wrapAnthropic(fake.anthropic()).messages.stream({ model: 'claude-x', max_tokens: 9, messages: hi })) {
      if (e.type === 'content_block_delta') break;
    }
    expect((await abandoned()).attrs['gen_ai.usage.input_tokens']).toBe(10);
  });

  it('abort before the response has arrived', async () => {
    fake.reply(() => {});
    const controller = new AbortController();
    const pending = wrapOpenAI(fake.openai()).chat.completions.create(
      { model: 'gpt-4o', messages: hi, stream: true },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toBeInstanceOf(OpenAI.APIUserAbortError);
    await abandoned();
    fake.reset();
    const stream = wrapAnthropic(fake.anthropic()).messages.stream({ model: 'claude-x', max_tokens: 9, messages: hi });
    setTimeout(() => stream.abort(), 30);
    await expect(stream.done()).rejects.toThrow();
    await abandoned();
  });

  it('break out of an Anthropic raw stream', async () => {
    partial(messageEvents().slice(0, 3), true);
    const stream = await wrapAnthropic(fake.anthropic()).messages.create({ model: 'claude-x', max_tokens: 9, messages: hi, stream: true });
    for await (const _ of stream) break;
    await abandoned();
  });
});

describe('A04 stream that fails midway', () => {
  const failing = (events: any[], named: boolean, how: 'error event' | 'cut') =>
    fake.reply(async (_b, res) => {
      openSse(res);
      for (const e of events) res.write(sseData(e, named ? e.type : undefined));
      await tick();
      if (how === 'cut') res.destroy();
      else res.end(sseData({ type: 'error', error: { type: 'server_error', message: 'boom' } }, 'error'));
    });
  const consume = async (stream: AsyncIterable<unknown>) => {
    let n = 0;
    try {
      for await (const _ of stream) n++;
    } catch (error) {
      return { n, error: error as Error };
    }
    return { n, error: undefined };
  };
  const failed = async (error: Error | undefined) => {
    const spans = await fake.spans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(2);
    expect(spans[0].attrs['error.type']).toBe(error!.constructor.name);
  };

  for (const how of ['error event', 'cut'] as const) {
    it(`OpenAI chat, ${how}: same error as without the wrapper`, async () => {
      failing([chunk({ content: 'Hel' })], false, how);
      const raw = async (client: OpenAI) => consume(await client.chat.completions.create({ model: 'gpt-4o', messages: hi, stream: true }));
      const plain = await raw(fake.openai());
      const wrapped = await raw(wrapOpenAI(fake.openai()));
      expect(wrapped.n).toBe(plain.n);
      expect(wrapped.error?.constructor).toBe(plain.error?.constructor);
      expect(wrapped.error?.message).toBe(plain.error?.message);
      await failed(wrapped.error);
    });

    it(`Anthropic, ${how}`, async () => {
      failing(messageEvents().slice(0, 3), true, how);
      const stream = await wrapAnthropic(fake.anthropic()).messages.create({ model: 'claude-x', max_tokens: 9, messages: hi, stream: true });
      const { error } = await consume(stream);
      expect(error).toBeDefined();
      await failed(error);
    });
  }

  it('a failed response in a Responses stream is an error', async () => {
    const [created] = responseEvents();
    fake.reply((_b, res) => {
      openSse(res);
      res.write(sseData(created, created.type));
      res.end(sseData({ type: 'response.failed', sequence_number: 1, response: { ...(created as any).response, status: 'failed', error: { code: 'server_error', message: 'boom' } } }, 'response.failed'));
    });
    const stream = await wrapOpenAI(fake.openai()).responses.create({ model: 'gpt-5', input: 'hi', stream: true });
    expect((await consume(stream)).error).toBeUndefined();
    const [span] = await fake.spans();
    expect(span.status.code).toBe(2);
    expect(span.attrs['error.type']).toBe('server_error');
  });
});
