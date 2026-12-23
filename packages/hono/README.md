<p align="center">
  <img src="https://raw.githubusercontent.com/logtide-dev/logtide/main/docs/images/logo.png" alt="LogTide Logo" width="400">
</p>

<h1 align="center">@logtide/hono</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@logtide/hono"><img src="https://img.shields.io/npm/v/@logtide/hono?color=blue" alt="npm"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://hono.dev/"><img src="https://img.shields.io/badge/Hono-4+-E36002.svg" alt="Hono"></a>
  <a href="https://github.com/logtide-dev/logtide-javascript/releases"><img src="https://img.shields.io/github/v/release/logtide-dev/logtide-javascript" alt="Release"></a>
</p>

<p align="center">
  <a href="https://logtide.dev">LogTide</a> middleware for Hono — automatic request tracing, error capture, and breadcrumbs.
</p>

---

## Features

- **Automatic request spans** for every incoming request
- **Error capture** with full request context
- **W3C Trace Context** propagation (`traceparent` in/out)
- **Breadcrumbs** for HTTP requests
- **Scope access** via `c.get('logtideScope')`
- **Works everywhere** — Node.js, Bun, Deno, Cloudflare Workers
- **Full TypeScript support** with strict types

## Installation

```bash
npm install @logtide/hono
# or
pnpm add @logtide/hono
# or
yarn add @logtide/hono
```

---

## Quick Start

```typescript
import { Hono } from 'hono';
import { logtide } from '@logtide/hono';

const app = new Hono();

app.use('*', logtide({
  dsn: 'https://lp_your_key@your-instance.com',
  // Or use apiUrl + apiKey instead of dsn:
  // apiUrl: 'https://your-instance.com',
  // apiKey: 'lp_your_key',
  service: 'my-hono-api',
  environment: 'production',
}));

app.get('/hello', (c) => c.json({ message: 'Hello World' }));

export default app;
```

---

## How It Works

The middleware runs on every request and:

1. **Extracts** incoming `traceparent` and `tracestate` (an invalid or all-zero value starts a new trace; a sampled flag of `00` means the spans are not exported, logs still flow)
2. **Creates a server span, named `{METHOD} {route template}` once the route is known (e.g. `GET /api/users/:id`, router mount prefixes included). When no route matched the name is just `{METHOD}`; the raw path stays in `http.target` and the query string in `http.query_string`, never in the name.
3. **Stores scope** on the Hono context (`c.set('logtideScope', scope)`)
4. **Calls `next()`** to process the request
5. **Finishes the span** with `ok` or `error` based on response status
6. **Injects `traceparent`** into the response headers, with the span id and the real sampled flag
7. **Captures errors** thrown by handlers with full context

---

## Accessing the Scope

Use `c.get()` to access the LogTide scope inside your handlers:

```typescript
app.get('/users/:id', (c) => {
  const scope = c.get('logtideScope');
  const traceId = c.get('logtideTraceId');

  // Add custom breadcrumbs
  scope.addBreadcrumb({
    type: 'query',
    category: 'database',
    message: 'SELECT * FROM users WHERE id = ?',
    timestamp: Date.now(),
  });

  return c.json({ id: c.req.param('id') });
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

---

## Error Handling

Errors thrown by handlers are automatically captured with:
- HTTP method and URL
- Request span marked as `error` with an `exception` event (type, message, stacktrace)
- Error serialized with stack trace

```typescript
app.get('/boom', () => {
  throw new Error('Something broke');
  // Automatically captured by LogTide middleware
});
```

For 5xx responses (e.g. from Hono's error handler), the middleware also logs an error entry.

---

## Serverless and edge platforms

Logs and spans are sent in the background, every few seconds. A function that is frozen or stopped as soon as it has answered can lose what is still waiting, and this package does not flush at the end of a request by itself yet. Do it yourself:

```typescript
import { hub } from '@logtide/core';

// register it before logtide(), so it runs after the request span has ended
app.use('*', async (c, next) => {
  await next();
  c.executionCtx.waitUntil(hub.flush()); // Cloudflare Workers, Vercel
});
app.use('*', logtide({ dsn, service: 'my-worker' }));
```

`hub` comes from `@logtide/core`: add it to your dependencies if your package manager does not expose it.

---

## Exports

```typescript
import { logtide } from '@logtide/hono';
import type { LogtideHonoOptions } from '@logtide/hono';
```

---

## License

MIT License - see [LICENSE](../../LICENSE) for details.

## Links

- [LogTide Website](https://logtide.dev)
- [Documentation](https://logtide.dev/docs/sdks/hono/)
- [GitHub](https://github.com/logtide-dev/logtide-javascript)
