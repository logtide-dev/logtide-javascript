<p align="center">
  <img src="https://raw.githubusercontent.com/logtide-dev/logtide/main/docs/images/logo.png" alt="LogTide Logo" width="400">
</p>

<h1 align="center">@logtide/express</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@logtide/express"><img src="https://img.shields.io/npm/v/@logtide/express?color=blue" alt="npm"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://expressjs.com/"><img src="https://img.shields.io/badge/Express-4%2F5-000000.svg" alt="Express"></a>
  <a href="https://github.com/logtide-dev/logtide-javascript/releases"><img src="https://img.shields.io/github/v/release/logtide-dev/logtide-javascript" alt="Release"></a>
</p>

<p align="center">
  <a href="https://logtide.dev">LogTide</a> middleware for Express — automatic request tracing, error capture, and breadcrumbs.
</p>

---

## Features

- **Automatic request spans** for every incoming request
- **Error capture** with full request context
- **W3C Trace Context** propagation (`traceparent` in/out)
- **Breadcrumbs** for HTTP requests
- **Scope access** via `req.logtideScope`
- **Express 4 and 5** support
- **Full TypeScript support** with strict types

## Installation

```bash
npm install @logtide/express
# or
pnpm add @logtide/express
# or
yarn add @logtide/express
```

---

## Quick Start

```typescript
import express from 'express';
import { logtide } from '@logtide/express';

const app = express();

app.use(logtide({
  dsn: 'https://lp_your_key@your-instance.com',
  // Or use apiUrl + apiKey instead of dsn:
  // apiUrl: 'https://your-instance.com',
  // apiKey: 'lp_your_key',
  service: 'my-express-api',
  environment: 'production',
}));

app.get('/hello', (req, res) => {
  res.json({ message: 'Hello World' });
});

app.listen(3000);
```

---

## How It Works

The middleware runs on every request and:

1. **Extracts** incoming `traceparent` and `tracestate` (an invalid or all-zero value starts a new trace; a sampled flag of `00` means the spans are not exported, logs still flow)
2. **Creates a server span, named `{METHOD} {route template}` once the route is known (e.g. `GET /api/users/:id`, router mount prefixes included). When no route matched the name is just `{METHOD}`; the raw path stays in `http.target` and the query string in `http.query_string`, never in the name.
3. **Stores scope** on the request object (`req.logtideScope`)
4. **Calls `next()`** to process the request
5. **Finishes the span** with `ok` or `error` based on response status, also when the client aborts the connection (`http.request.aborted`)
6. **Injects `traceparent`** into the response headers, with the span id and the real sampled flag
7. **Captures errors** for 5xx responses with full context

---

## Accessing the Scope

Use `req.logtideScope` to access the LogTide scope inside your handlers:

```typescript
app.get('/users/:id', (req, res) => {
  const scope = req.logtideScope;
  const traceId = req.logtideTraceId;

  // Add custom breadcrumbs
  scope?.addBreadcrumb({
    type: 'query',
    category: 'database',
    message: 'SELECT * FROM users WHERE id = ?',
    timestamp: Date.now(),
  });

  res.json({ id: req.params.id });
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

See [`@logtide/core` README](../core/README.md) for the full list of options.

Body and header capture, all opt-in:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `includeRequestBody` | `boolean` | `false` | Capture the parsed request body into span attribute `http.request_body` (see `maxBodyLength`). Only JSON (`application/json`, `+json`) and text (`text/*`) content types are captured; a Buffer body (`express.raw`) is decoded as text, streams and other types (forms, multipart, binary) are skipped. A `content-length` over `maxBodyLength` stores the marker straight away (`_size` = that length, no `_preview`) without serializing the body. No redaction is applied |
| `includeResponseBody` | `boolean` | `false` | Capture the body of `res.send()` / `res.json()` into `http.response_body`, only when the response content type is JSON or text (`text/event-stream` excluded). Streamed responses (`res.write`, `pipe`, `sendFile`) are not captured. No redaction is applied |
| `maxBodyLength` | `number` | `4096` | Largest captured body kept as is, in characters. A longer one is stored as the valid JSON marker `{"_truncated":true,"_size":<chars>,"_preview":"..."}` instead of being cut in the middle |
| `bodyPreviewLength` | `number` | `512` | Characters of an oversized body kept as `_preview` in that marker. `0` leaves the preview out. The preview is user data: keep it short |
| `includeRequestHeaders` | `boolean \| string[]` | `false` | Capture request headers (sensitive headers like `authorization`/`cookie` are always stripped). Pass an array to capture only specific headers |

---

## Route names and mount paths

The span name is `{METHOD} {route template}`, with router mount prefixes included. Express only exposes the matched value of a mount path with params (`app.use('/orgs/:orgId', router)`), not its template, so id-like segments of the mount prefix (all digits, UUID, ULID, ObjectId, 16+ hex digits) are masked to `:id`. For any other value use a static mount path, or set the route from the handler:

```ts
import { getServerSpan } from '@logtide/core';

router.get('/items/:id', (req, res) => {
  getServerSpan(req.logtideScope)?.setRoute('/orgs/:orgId/items/:id');
  res.send('ok');
});
```

---

## Error Handling

5xx responses are automatically captured with:
- HTTP method and URL
- Request span marked as `error`; an error passed to `logtideErrorHandler()` is recorded as an `exception` event (type, message, stacktrace) with the error message as status message
- Error log with status code

For custom error handling, use Express error middleware:

```typescript
app.use((err, req, res, next) => {
  const scope = req.logtideScope;
  if (scope) {
    const { hub } = require('@logtide/core');
    hub.getClient()?.captureError(err, {
      'http.method': req.method,
      'http.url': req.originalUrl,
    }, scope);
  }
  res.status(500).json({ error: 'Internal Server Error' });
});
```

---

## Serverless and edge platforms

Logs and spans are sent in the background, every few seconds. A function that is frozen or stopped as soon as it has answered can lose what is still waiting, and this package does not flush at the end of a request by itself yet. Do it yourself:

```typescript
// AWS Lambda with serverless-http: wait before handing the answer back
import serverless from 'serverless-http';
import { hub } from '@logtide/core';

const run = serverless(app);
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
import { logtide, logtideErrorHandler } from '@logtide/express';
import type { LogtideExpressOptions } from '@logtide/express';
```

---

## License

MIT License - see [LICENSE](../../LICENSE) for details.

## Links

- [LogTide Website](https://logtide.dev)
- [Documentation](https://logtide.dev/docs/sdks/express/)
- [GitHub](https://github.com/logtide-dev/logtide-javascript)
