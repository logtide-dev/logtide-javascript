import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { hub } from '@logtide/core';

export type Reply = (body: any, res: ServerResponse, req: IncomingMessage) => void | Promise<void>;

export interface ExportedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  status: { code: number; message?: string };
  attrs: Record<string, any>;
  events: Array<{ name: string; attrs: Record<string, any> }>;
}

function value(v: any): any {
  if ('stringValue' in v) return v.stringValue;
  if ('intValue' in v) return Number(v.intValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('boolValue' in v) return v.boolValue;
  return v.arrayValue.values.map(value);
}
const attrs = (list: any[]) => Object.fromEntries(list.map((a) => [a.key, value(a.value)]));

/** A fake provider and a fake LogTide in one server. */
export async function startFake() {
  const exports: string[] = [];
  const requests: Array<{ path: string; body: any }> = [];
  let reply: Reply = (_b, res) => json(res, {}, 500);

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url!.startsWith('/v1/otlp') || req.url!.startsWith('/api/')) {
        exports.push(raw);
        return json(res, {});
      }
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ path: req.url!, body });
      void reply(body, res, req);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    requests,
    exports,
    reply(fn: Reply) {
      reply = fn;
    },
    init() {
      hub.init({ apiUrl: url, apiKey: 'lp_test', service: 'ai-test', flushInterval: 60_000 });
    },
    openai: () => new OpenAI({ apiKey: 'sk-test', baseURL: `${url}/v1`, maxRetries: 0 }),
    anthropic: () => new Anthropic({ apiKey: 'sk-test', authToken: null, baseURL: url, maxRetries: 0 }),
    /** Flush the SDK and return every span exported so far. */
    async spans(): Promise<ExportedSpan[]> {
      await hub.flush();
      return exports.flatMap((raw) =>
        (JSON.parse(raw).resourceSpans ?? []).flatMap((r: any) =>
          r.scopeSpans.flatMap((s: any) =>
            s.spans.map((span: any) => ({
              ...span,
              attrs: attrs(span.attributes),
              events: span.events.map((e: any) => ({ name: e.name, attrs: attrs(e.attributes) })),
            })),
          ),
        ),
      );
    },
    reset() {
      exports.length = 0;
      requests.length = 0;
    },
    async close() {
      await hub.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
export type Fake = Awaited<ReturnType<typeof startFake>>;

export function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_1', 'request-id': 'req_1' });
  res.end(JSON.stringify(data));
}

export function openSse(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'req_1', 'request-id': 'req_1' });
}
export const sseData = (data: unknown, event?: string) =>
  `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

/** Whole OpenAI chat stream. */
export function chatStream(res: ServerResponse, chunks: unknown[]) {
  openSse(res);
  for (const c of chunks) res.write(sseData(c));
  res.end(sseData('[DONE]'));
}
/** Anthropic and Responses streams name each event after its `type`. */
export function typedStream(res: ServerResponse, events: any[]) {
  openSse(res);
  for (const e of events) res.write(sseData(e, e.type));
  res.end();
}

export const chatCompletion = (over: Record<string, unknown> = {}) => ({
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'gpt-4o-2024',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Hello', refusal: null }, finish_reason: 'stop', logprobs: null }],
  usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  ...over,
});

export const chunk = (delta: unknown, finish: string | null = null) => ({
  id: 'chatcmpl-1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-4o-2024',
  choices: [{ index: 0, delta, finish_reason: finish }],
});
export const usageChunk = (usage: unknown) => ({
  id: 'chatcmpl-1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-4o-2024',
  choices: [],
  usage,
});

export const message = (over: Record<string, unknown> = {}) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-x-2026',
  content: [{ type: 'text', text: 'Hello' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 3 },
  ...over,
});

export const messageEvents = (text: string[] = ['Hel', 'lo'], usage: Record<string, unknown> = {}) => [
  { type: 'message_start', message: message({ content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1, ...usage } }) },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ...text.map((t) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
];

export const response = (over: Record<string, unknown> = {}) => ({
  id: 'resp_1',
  object: 'response',
  created_at: 1,
  model: 'gpt-5-2026',
  status: 'completed',
  output: [
    { id: 'm1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hello', annotations: [] }] },
  ],
  usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13, input_tokens_details: { cached_tokens: 0 } },
  ...over,
});

export const responseEvents = () => {
  const done = response();
  const open = response({ status: 'in_progress', output: [], usage: null });
  const item = (done.output as any[])[0];
  return [
    { type: 'response.created', response: open, sequence_number: 0 },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] }, sequence_number: 1 },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'm1', part: { type: 'output_text', text: '', annotations: [] }, sequence_number: 2 },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'm1', delta: 'Hel', logprobs: [], sequence_number: 3 },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'm1', delta: 'lo', logprobs: [], sequence_number: 4 },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: 'm1', text: 'Hello', logprobs: [], sequence_number: 5 },
    { type: 'response.content_part.done', output_index: 0, content_index: 0, item_id: 'm1', part: item.content[0], sequence_number: 6 },
    { type: 'response.output_item.done', output_index: 0, item, sequence_number: 7 },
    { type: 'response.completed', response: done, sequence_number: 8 },
  ];
};

export const hi = [{ role: 'user' as const, content: 'hi' }];
export const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
