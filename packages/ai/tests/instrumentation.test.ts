// The same call must not be counted twice: Anthropic's client has its own OpenTelemetry spans
import { context, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { hub } from '@logtide/core';
import { wrapAnthropic } from '../src';
import { hi, json, message, messageEvents, startFake, typedStream, type Fake } from './helpers';

const theirs = new InMemorySpanExporter();
let fake: Fake;
beforeAll(async () => {
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(theirs)] }));
  fake = await startFake();
  fake.init();
});
afterAll(async () => {
  trace.disable();
  context.disable();
  await fake.close();
});
beforeEach(async () => {
  await hub.flush();
  fake.reset();
  theirs.reset();
  vi.unstubAllEnvs();
});

const request = { model: 'claude-x', max_tokens: 9, messages: hi };
const answer = () => fake.reply((body, res) => (body.stream ? typedStream(res, messageEvents()) : json(res, message())));
const client = (options: object = {}) => new Anthropic({ apiKey: 'sk', baseURL: fake.url, maxRetries: 0, ...options });

/** Every way of calling, then how many spans each side recorded. */
const callAll = async (c: Anthropic) => {
  answer();
  await c.messages.create(request);
  for await (const _ of await c.messages.create({ ...request, stream: true }));
  await c.messages.stream(request).finalMessage();
  await c.beta.messages.toolRunner({ ...request, stream: true, tools: [] }).runUntilDone();
  await c.beta.messages.thread({ ...request, messages: [] }).send(hi[0]);
  return {
    logtide: (await fake.spans()).length,
    anthropic: theirs.getFinishedSpans().filter((s) => s.attributes['gen_ai.operation.name'] === 'chat').length,
    requests: fake.requests.length,
  };
};

describe('Anthropic built-in OpenTelemetry tracing', () => {
  it('is on by default once a tracer provider is registered: the wrapped call is then recorded twice', async () => {
    const counts = await callAll(wrapAnthropic(client()));
    expect(counts).toEqual({ logtide: 5, anthropic: 5, requests: 5 });
  });

  it('off with openTelemetry: false, also for clones and helpers: only our spans', async () => {
    const wrapped = wrapAnthropic(client({ openTelemetry: false }));
    expect(await callAll(wrapped.withOptions({ timeout: 5000 }))).toEqual({ logtide: 5, anthropic: 0, requests: 5 });
    expect(theirs.getFinishedSpans()).toEqual([]);
  });

  it('off with ANTHROPIC_OPEN_TELEMETRY=false: only our spans', async () => {
    vi.stubEnv('ANTHROPIC_OPEN_TELEMETRY', 'false');
    expect(await callAll(wrapAnthropic(client()))).toEqual({ logtide: 5, anthropic: 0, requests: 5 });
  });

  it('the other way round: an unwrapped client keeps only theirs', async () => {
    const counts = await callAll(client());
    expect(counts).toEqual({ logtide: 0, anthropic: 5, requests: 5 });
  });
});

describe('retries', () => {
  it('a call the client retries is one span', async () => {
    let n = 0;
    fake.reply((_b, res) => (n++ ? json(res, message()) : json(res, { type: 'error' }, 500)));
    await wrapAnthropic(client({ maxRetries: 1, openTelemetry: false })).messages.create(request);
    expect(fake.requests).toHaveLength(2);
    const spans = await fake.spans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(1);
  });
});
