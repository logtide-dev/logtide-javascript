<p align="center">
  <img src="https://raw.githubusercontent.com/logtide-dev/logtide/main/docs/images/logo.png" alt="LogTide Logo" width="400">
</p>

<h1 align="center">@logtide/fastify</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@logtide/fastify"><img src="https://img.shields.io/npm/v/@logtide/fastify?color=blue" alt="npm"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://fastify.dev/"><img src="https://img.shields.io/badge/Fastify-4%2F5-000000.svg" alt="Fastify"></a>
  <a href="https://github.com/logtide-dev/logtide-javascript/releases"><img src="https://img.shields.io/github/v/release/logtide-dev/logtide-javascript" alt="Release"></a>
</p>

<p align="center">
  <a href="https://logtide.dev">LogTide</a> plugin for Fastify — automatic request tracing, error capture, and breadcrumbs.
</p>

---

## Features

- **Automatic request spans** for every incoming request
- **Error capture** with full request context
- **W3C Trace Context** propagation (`traceparent` in/out)
- **Breadcrumbs** for HTTP requests
- **Scope access** via `request.logtideScope`
- **Fastify 4 and 5** support
- **Full TypeScript support** with strict types

## Installation

```bash
npm install @logtide/fastify
# or
pnpm add @logtide/fastify
# or
yarn add @logtide/fastify
```

---

## Quick Start

```typescript
import Fastify from 'fastify';
import { logtide } from '@logtide/fastify';

const app = Fastify();

await app.register(logtide, {
  dsn: 'https://lp_your_key@your-instance.com',
  // Or use apiUrl + apiKey instead of dsn:
  // apiUrl: 'https://your-instance.com',
  // apiKey: 'lp_your_key',
  service: 'my-fastify-api',
  environment: 'production',
});

app.get('/hello', async () => ({ message: 'Hello World' }));

await app.listen({ port: 3000 });
```

---

## How It Works

The plugin hooks into Fastify's request lifecycle:

1. **onRequest**: Extracts `traceparent` and `tracestate` (an invalid or all-zero value starts a new trace; flag `00` means not exported), creates a server span, stores scope on `request`
2. **onResponse**: Finishes the span with `ok` or `error` based on status and names it `{METHOD} {route template}` (e.g. `GET /api/v1/items/:id`, plugin prefixes included; just `{METHOD}` when no route matched). A connection that closes first ends the span with `http.request.aborted`. The response carries `traceparent` with the span id and the real sampled flag
3. **onError**: Captures thrown errors with full HTTP context and records them on the span as an `exception` event

---

## Accessing the Scope

Use `request.logtideScope` to access the LogTide scope inside your handlers:

```typescript
app.get('/users/:id', async (request, reply) => {
  const scope = request.logtideScope;
  const traceId = request.logtideTraceId;

  // Add custom breadcrumbs
  scope?.addBreadcrumb({
    type: 'query',
    category: 'database',
    message: 'SELECT * FROM users WHERE id = ?',
    timestamp: Date.now(),
  });

  return { id: request.params.id };
});
```

---

## Configuration

All `ClientOptions` from `@logtide/core` are supported:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `dsn` | `string` | **required** | DSN string: `https://lp_KEY@host/PROJECT` |
| `service` | `string` | **required** | Service name for log attribution |
| `environment` | `string` | — | Environment (e.g. `production`, `staging`) |
| `release` | `string` | — | Release / version identifier |
| `debug` | `boolean` | `false` | Enable debug logging |
| `tracesSampleRate` | `number` | `1.0` | Sample rate for traces (0.0 to 1.0) |
| `ignorePaths` | `(string \| RegExp)[]` | `[]` | Paths that get no span and no request log, such as health checks. A string matches the path exactly (query string excluded), a RegExp is tested against the path. The handler still gets its scope, on an unsampled trace |
| `trustIncomingTraceContext` | `boolean \| 'ignore-bots' \| (request) => boolean` | `true` | Join an incoming `traceparent` to this request's trace. `false` always starts a new trace; `'ignore-bots'` trusts it unless the `User-Agent` is a known bot (`isBotUserAgent` from `@logtide/core`); a function gets `{ method, path, headers, header(name) }` and decides per request |
| `hostname` | `string` | `os.hostname()` | Host name sent as `hostname` on every log and `host.name` on spans. `''` sends none |

Plugin-specific options:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `includeRequestBody` | `boolean` | `false` | Capture the parsed request body into span attribute `http.request_body` (see `maxBodyLength`). Only JSON (`application/json`, `+json`) and text (`text/*`) content types are captured; a Buffer body is decoded as text, streams and other types (forms, multipart, binary) are skipped. A `content-length` over `maxBodyLength` stores the marker straight away (`_size` = that length, no `_preview`) without serializing the body. No redaction is applied. |
| `includeResponseBody` | `boolean` | `false` | Capture the response payload into span attribute `http.response_body` (see `maxBodyLength`), only when it is a string or Buffer with a JSON or text content type (`text/event-stream` excluded): downloads, other binary types and streams are not captured. No redaction is applied — scope to non-sensitive routes if needed. |
| `includeRequestHeaders` | `boolean \| string[]` | `false` | Capture request headers (sensitive headers like `authorization`/`cookie` are always stripped). Pass an array to capture only specific headers. |
| `maxBodyLength` | `number` | `4096` | Largest captured body kept as is, in characters. A longer one is stored as the valid JSON marker `{"_truncated":true,"_size":<chars>,"_preview":"..."}` instead of being cut in the middle |
| `bodyPreviewLength` | `number` | `512` | Characters of an oversized body kept as `_preview` in that marker. `0` leaves the preview out. The preview is user data: keep it short |

See [`@logtide/core` README](../core/README.md) for the full list of options.

---

## Error Handling

Errors thrown by handlers are automatically captured with:
- HTTP method and URL
- Request span marked as `error`
- Error serialized with stack trace

```typescript
app.get('/boom', async () => {
  throw new Error('Something broke');
  // Automatically captured by LogTide plugin
});
```

For 5xx responses, the plugin also logs an error entry.

---

## Serverless and edge platforms

Logs and spans are sent in the background, every few seconds. A function that is frozen or stopped as soon as it has answered can lose what is still waiting, and this package does not flush at the end of a request by itself yet. Do it yourself:

```typescript
// AWS Lambda with @fastify/aws-lambda: wait before handing the answer back
import awsLambdaFastify from '@fastify/aws-lambda';
import { hub } from '@logtide/core';

const run = awsLambdaFastify(app);
export const handler = async (event, context) => {
  try {
    return await run(event, context);
  } finally {
    await hub.flush();
  }
};
```

Where the platform has `waitUntil`, pass it `hub.flush()` instead of awaiting.

`hub` comes from `@logtide/core`: add it to your dependencies if your package manager does not expose it.

---

## Exports

```typescript
import { logtide } from '@logtide/fastify';
import type { LogtideFastifyOptions } from '@logtide/fastify';
```

---

## License

MIT License - see [LICENSE](../../LICENSE) for details.

## Links

- [LogTide Website](https://logtide.dev)
- [Documentation](https://logtide.dev/docs/sdks/fastify/)
- [GitHub](https://github.com/logtide-dev/logtide-javascript)
