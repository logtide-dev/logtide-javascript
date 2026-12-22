<p align="center">
  <img src="https://raw.githubusercontent.com/logtide-dev/logtide/main/docs/images/logo.png" alt="LogTide Logo" width="400">
</p>

<h1 align="center">@logtide/ai</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@logtide/ai"><img src="https://img.shields.io/npm/v/@logtide/ai?color=blue" alt="npm"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://github.com/logtide-dev/logtide-javascript/releases"><img src="https://img.shields.io/github/v/release/logtide-dev/logtide-javascript" alt="Release"></a>
</p>

<p align="center">
  Record calls to language models as spans in <a href="https://logtide.dev">LogTide</a>: conversations, tokens and errors.
</p>

---

## Installation

```bash
npm install @logtide/ai @logtide/core
```

`openai` (5 or newer) and `@anthropic-ai/sdk` (0.60 or newer) are optional peer dependencies: install the one you use. Importing `@logtide/ai` loads neither. It runs on server runtimes with `AsyncLocalStorage` (Node.js, Bun, Deno, Workers with `nodejs_compat`).

## Quick start

```typescript
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { hub } from '@logtide/core';
import { wrapOpenAI, wrapAnthropic, withConversation } from '@logtide/ai';

hub.init({ dsn: process.env.LOGTIDE_DSN, service: 'support-bot' });

const openai = wrapOpenAI(new OpenAI());
const anthropic = wrapAnthropic(new Anthropic());

await withConversation(ticket.id, async () => {
  const stream = openai.chat.completions.stream({ model: 'gpt-4o', messages });
  console.log(await stream.finalContent());
});
```

The wrapped client behaves like the original one, which is left untouched: same results, errors, promise methods (`withResponse()`, `asResponse()`) and streams. Without `hub.init` it does nothing.

Recorded calls:

- OpenAI: `chat.completions.create` (also through `parse`, `stream` and `runTools`), `responses.create` (also through `parse` and `stream`), `embeddings.create`
- Anthropic: `messages.create` (also through `parse` and `stream`) and the same under `beta.messages` (also `toolRunner` and `thread`)

Streams and tool runners often send their requests later. They keep the conversation and the parent span that were current when you called the method that made them. An object you keep and use again, such as a thread or `client.beta.messages`, takes them from each call, never from when it was made.

## Options

```typescript
wrapOpenAI(client, {
  captureContent: false, // default: no prompts, answers, tool arguments or error messages
  conversationId: 'abc', // for every call of this client; withConversation() wins over it
                         // without either, the `conversation` of a Responses request is used
  provider: 'groq',      // for OpenAI or Anthropic compatible providers
  scope: req.logtideScope, // parent span, when you use a LogTide server integration
  keepClientTelemetry: false, // Anthropic only, see below
});
```

A call is a child of the active OpenTelemetry span, or of the span of `scope`, or of the span active on the global scope. Otherwise it starts its own trace.

## Content

Content is off by default. The input of an embedding is never recorded, and neither is the error message of a failed embeddings call, which can quote it. With content off, a failed call records the error type and the HTTP status, never the provider's message, which can quote the prompt.

With `captureContent: true` messages and system instructions are recorded in the OpenTelemetry GenAI shape. Images, audio and documents are replaced by their type and size, and links to them are left out, also inside tool results. That is about images, files and links given as message or tool result parts: a URL written inside ordinary text is kept, and so are tool arguments, except a value that is a whole `data:` URL. Each attribute is kept under 10 240 characters: the oldest messages are dropped first, then long strings are shortened.

## Tokens

`gen_ai.usage.input_tokens` is always all input tokens, cached ones included, also for Anthropic, which counts them apart. Values the provider does not send are left out, and so are the output tokens of an Anthropic stream stopped before they were reported. When Anthropic reports `usage.iterations` (compaction, fallback, advisor), its entries are added up, also those of other models. Streaming options are never added for you: to get token counts on OpenAI chat streams pass `stream_options: { include_usage: true }`.

## The Anthropic client's own tracing

`@anthropic-ai/sdk` 1.x has OpenTelemetry spans of its own, on by default and live as soon as your app registers a tracer provider (for example through `@logtide/opentelemetry`). So that a call is not counted twice, `wrapAnthropic` turns them off on the client it returns. Your own client keeps them, and so does the wrapped one before `hub.init`.

```typescript
wrapAnthropic(client, { keepClientTelemetry: true }); // both record: every call shows twice
```

If you replaced `messages.create` on your client instance, the wrapper calls your function and leaves tracing as it is: create that client with `openTelemetry: false`. The `openai` client has no tracing of its own; if you add an OpenTelemetry instrumentation for it, or for Anthropic, pick one of the two yourself.

## Other providers and tools

```typescript
import { startAiCall } from '@logtide/ai';

const call = startAiCall({ provider: 'mistral', model: 'mistral-large-latest' });
try {
  const answer = await askMistral(question);
  call.recordResponse({ model: answer.model, id: answer.id, finishReasons: ['stop'] });
  call.recordUsage({ inputTokens: answer.promptTokens, outputTokens: answer.completionTokens });
} catch (error) {
  call.recordError(error);
  throw error;
} finally {
  call.end();
}

// a tool your code runs for the model
const tool = startAiCall({ operation: 'execute_tool', toolName: 'get_order', toolArguments: args, captureContent: true });
tool.recordResponse({ toolResult: await getOrder(args) });
tool.end();
```

`inputTokens` must include cached tokens. With `captureContent: true` you can pass `inputMessages` and `systemInstructions`, and `outputMessages` to `recordResponse`.

## Limits

- A stream span ends when the stream is read to the end, fails, is left with `break`, or its controller is aborted. A stream still open when the SDK is closed (`hub.close()`), or when Node runs out of work (`beforeExit`), is exported with what it had received, ending at its last chunk.
- Nothing can be sent after `process.exit()` or an unhandled signal. Call `await hub.close()` before leaving, as for any span or log.
- A call whose promise is never awaited records nothing.
- `asResponse()` hands you the raw body, so the span has no usage or response details, also if you then `await` the same promise. Use `withResponse()` to get both.
- At most 1000 calls can be open at once. Past that the oldest one is dropped without being exported, so calls that are never finished cannot pile up.
- Not recorded: the legacy `completions` endpoint, the Assistants and Realtime APIs, batches, and reading back a background response.

## Serverless and edge platforms

Logs and spans are sent in the background, every few seconds. A function that is frozen or stopped as soon as it has answered can lose what is still waiting, and this package does not flush at the end of a request by itself yet. Do it yourself:

```typescript
import { hub } from '@logtide/core';

context.waitUntil(hub.flush()); // or `await hub.flush()` before returning, without waitUntil
```

For a streamed answer, call it after the stream has been read to the end, or the span is not finished yet.

`hub` comes from `@logtide/core`: add it to your dependencies if your package manager does not expose it.

---

## License

MIT
