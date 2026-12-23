<p align="center">
  <img src="https://raw.githubusercontent.com/logtide-dev/logtide/main/docs/images/logo.png" alt="LogTide Logo" width="400">
</p>

<h1 align="center">@logtide/elysia</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@logtide/elysia"><img src="https://img.shields.io/npm/v/@logtide/elysia?color=blue" alt="npm"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://elysiajs.com/"><img src="https://img.shields.io/badge/Elysia-1.4%20%7C%202.x-7C6AEF.svg" alt="Elysia"></a>
  <a href="https://github.com/logtide-dev/logtide-javascript/releases"><img src="https://img.shields.io/github/v/release/logtide-dev/logtide-javascript" alt="Release"></a>
</p>

<p align="center">
  <a href="https://logtide.dev">LogTide</a> plugin for Elysia — automatic request tracing, error capture, and breadcrumbs via lifecycle hooks.
</p>

---

## Features

- **Automatic request spans** via version-specific Elysia lifecycle hooks
- **Error capture** with full request context
- **W3C Trace Context** propagation (`traceparent` in/out)
- **Breadcrumbs** for HTTP requests
- **Global plugin** — traces all routes automatically
- **Designed for Bun** — works with Elysia's native runtime
- **Full TypeScript support** with strict types

## Installation

```bash
npm install @logtide/elysia
# or
pnpm add @logtide/elysia
# or
bun add @logtide/elysia
```

---

## Quick Start

Use the root export with Elysia 1.x:

```typescript
import { Elysia } from 'elysia';
import { logtide } from '@logtide/elysia';

const app = new Elysia()
  .use(logtide({
    dsn: 'https://lp_your_key@your-instance.com',
    // Or use apiUrl + apiKey instead of dsn:
    // apiUrl: 'https://your-instance.com',
    // apiKey: 'lp_your_key',
    service: 'my-elysia-api',
    environment: 'production',
  }))
  .get('/hello', () => 'Hello World')
  .listen(3000);
```

Use the isolated `next` export with Elysia 2.x:

```typescript
import { Elysia } from 'elysia';
import { logtide } from '@logtide/elysia/next';

const app = new Elysia()
  .use(logtide({
    dsn: 'https://lp_your_key@your-instance.com',
    service: 'my-elysia-api',
    environment: 'production',
  }))
  .get('/hello', () => 'Hello World')
  .listen(3000);
```

Do not mix the root and `next` exports: they intentionally target the incompatible Elysia 1.4 and 2.x contracts respectively.

## Version support

| Elysia version | Import | Support |
| --- | --- | --- |
| 1.0 to 1.4 | `@logtide/elysia` | Supported |
| 2.0.0 prereleases from `beta.4` | `@logtide/elysia/next` | Supported |
| Stable 2.x | `@logtide/elysia/next` | Supported |
| 3.x | — | Not supported |

npm semver can only match a prerelease when a range names its exact `major.minor.patch` tuple. The `2.0.0-beta.4` range therefore accepts later `2.0.0` prereleases, but not a prerelease on a future 2.x patch or minor. We add support for a new prerelease line after validating it.

---

## How It Works

The two plugins hook into the Elysia app differently, because Elysia 2 replaced the lifecycle contract the 1.4 plugin was built on:

| | Elysia 1.4 (`@logtide/elysia`) | Elysia 2 (`@logtide/elysia/next`) |
|-------|---------------------------------|-------------------------------------|
| Span start | `onRequest` | `wrap` |
| Span finish and `traceparent` | `onAfterHandle` | `wrap` |
| Error capture | `onError` | `error` |

On Elysia 1.4 the request hook extracts an incoming `traceparent` and creates a span, and the response hook injects `traceparent` and finishes the span using the final mapped status. A client abort ends the span too.

On Elysia 2 both ends live in a single `wrap` around the app's fetch handler. Wrapping is what makes the span survive paths the hooks never see: client aborts, responses returned early by other plugins, WebSocket upgrades, and routes registered before the plugin. The error hook captures failures with HTTP context, while responses Elysia produced deliberately (`status()`, `NotFound`, validation failures, tagged `HTTPError`s) with a 4xx status stay normal request telemetry. The 1.4 plugin reports every error, 4xx included.

Both plugins name the span `{METHOD} {route template}` (e.g. `GET /api/items/:id`, group prefixes included) and use just `{METHOD}` when no route matched; the raw path stays in `http.target`. A thrown error is recorded as an `exception` event with the error message as status message. An incoming `traceparent` sampled flag of `00` means the spans are not exported, and the response `traceparent` carries the span id with the real sampled flag.

Instrumentation failures are swallowed on both plugins: a broken transport or integration leaves a request untraced, it never breaks the response.

Each plugin is registered with `.as('global')` so it applies to all routes.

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

Errors thrown by handlers are automatically captured:

```typescript
const app = new Elysia()
  .use(logtide({ dsn: '...', service: 'my-api' }))
  .get('/boom', () => {
    throw new Error('Something broke');
    // Automatically captured with:
    // - http.url, http.method
    // - Error message and stack trace
    // - Span marked as 'error'
  });
```

---

## Distributed Tracing

Incoming `traceparent` headers are extracted and used as parent context:

```bash
# Client sends a traced request
curl -H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" \
  http://localhost:3000/api/data
```

The span created by the plugin will use the same trace ID, enabling end-to-end distributed tracing across services.

Outgoing responses include a `traceparent` header with the span's context.

---

## Serverless and edge platforms

Logs and spans are sent in the background, every few seconds. A function that is frozen or stopped as soon as it has answered can lose what is still waiting, and this package does not flush at the end of a request by itself yet. Do it yourself:

```typescript
import { waitUntil } from 'cloudflare:workers'; // on Vercel: from '@vercel/functions'
import { hub } from '@logtide/core';

app.onAfterResponse(() => waitUntil(hub.flush()));
```

`hub` comes from `@logtide/core`: add it to your dependencies if your package manager does not expose it.

---

## Exports

```typescript
// Elysia 1.4
import { logtide } from '@logtide/elysia';
import type { LogtideElysiaOptions } from '@logtide/elysia';

// Elysia 2.x
import { logtide } from '@logtide/elysia/next';
import type { LogtideElysiaOptions } from '@logtide/elysia/next';
```

---

## License

MIT License - see [LICENSE](../../LICENSE) for details.

## Links

- [LogTide Website](https://logtide.dev)
- [Documentation](https://logtide.dev/docs/sdks/elysia/)
- [GitHub](https://github.com/logtide-dev/logtide-javascript)
