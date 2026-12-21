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
// no credentials or profile from the environment of whoever runs the test
const client = (options: object = {}) =>
  new Anthropic({ apiKey: 'sk', authToken: null, baseURL: fake.url, maxRetries: 0, ...options });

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
  const none = { logtide: 5, anthropic: 0, requests: 5 };

  it('is turned off on the wrapped client, also for clones and helpers: only our spans', async () => {
    const own = client();
    expect(await callAll(wrapAnthropic(own))).toEqual(none);
    theirs.reset();
    await hub.flush();
    fake.reset();
    expect(await callAll(wrapAnthropic(own).withOptions({ timeout: 5000 }))).toEqual(none);
    expect(theirs.getFinishedSpans()).toEqual([]);
  });

  it('stays on for the client of the caller, which is not touched', async () => {
    const own = client();
    wrapAnthropic(own);
    expect(own.openTelemetry.traces.enabled).toBe(true);
    expect(await callAll(own)).toEqual({ logtide: 0, anthropic: 5, requests: 5 });
  });

  it('keepClientTelemetry leaves theirs on: both record', async () => {
    const counts = await callAll(wrapAnthropic(client(), { keepClientTelemetry: true }));
    expect(counts).toEqual({ logtide: 5, anthropic: 5, requests: 5 });
  });

  it('is left alone when the SDK is not initialised: the client behaves as unwrapped', async () => {
    const wrapped = wrapAnthropic(client());
    vi.spyOn(hub, 'getClient').mockReturnValue(null);
    const counts = await callAll(wrapped);
    vi.restoreAllMocks();
    expect(counts).toEqual({ logtide: 0, anthropic: 5, requests: 5 });
  });

  it('what changes on the client of the caller still applies to the wrapped one', async () => {
    const own = client({ defaultHeaders: { 'x-team': 'a' } });
    const wrapped = wrapAnthropic(own);
    const headers: Array<Record<string, unknown>> = [];
    fake.reply((_b, res, req) => {
      headers.push(req.headers);
      json(res, message());
    });
    await wrapped.messages.create(request);
    own.apiKey = 'sk-rotated';
    await wrapped.messages.create(request);
    expect(headers.map((h) => [h['authorization'], h['x-team']])).toEqual([['Bearer sk', 'a'], ['Bearer sk-rotated', 'a']]);
  });

  it('a create the caller replaced on the client is still the one called', async () => {
    const own = client();
    const seen: unknown[] = [];
    const create = own.messages.create;
    own.messages.create = function (this: unknown, ...args: any[]) {
      seen.push(args[0]);
      return create.apply(own.messages, args as any);
    } as typeof create;
    answer();
    await wrapAnthropic(own).messages.create(request);
    expect(seen).toHaveLength(1);
    expect(await fake.spans()).toHaveLength(1);
  });
});

describe('retries', () => {
  it('a call the client retries is one span', async () => {
    let n = 0;
    fake.reply((_b, res) => (n++ ? json(res, message()) : json(res, { type: 'error' }, 500)));
    await wrapAnthropic(client({ maxRetries: 1 })).messages.create(request);
    expect(fake.requests).toHaveLength(2);
    const spans = await fake.spans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(1);
  });
});
