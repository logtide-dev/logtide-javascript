<p align="center">
  <img src="https://raw.githubusercontent.com/logtide-dev/logtide/main/docs/images/logo.png" alt="LogTide Logo" width="400">
</p>

<h1 align="center">@logtide/nuxt</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@logtide/nuxt"><img src="https://img.shields.io/npm/v/@logtide/nuxt?color=blue" alt="npm"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://nuxt.com/"><img src="https://img.shields.io/badge/Nuxt-3+-00DC82.svg" alt="Nuxt"></a>
  <a href="https://github.com/logtide-dev/logtide-javascript/releases"><img src="https://img.shields.io/github/v/release/logtide-dev/logtide-javascript" alt="Release"></a>
</p>

<p align="center">
  <a href="https://logtide.dev">LogTide</a> integration for Nuxt 3 — auto error capture, request tracing via Nitro hooks, and Vue error handling.
</p>

---

## Features

- **Nuxt Module** — zero-config setup via `nuxt.config.ts`
- **Server-side request tracing** via Nitro lifecycle hooks
- **Vue error handler** for client-side error capture
- **Navigation tracking** as breadcrumbs on the client
- **W3C Trace Context** propagation (`traceparent`)
- **Runtime config** injection (server + public)
- **Full TypeScript support** with strict types

## Installation

```bash
npm install @logtide/nuxt
# or
pnpm add @logtide/nuxt
# or
yarn add @logtide/nuxt
```

---

## Quick Start

Add the module to your `nuxt.config.ts`:

```typescript
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@logtide/nuxt'],

  logtide: {
    dsn: 'https://lp_your_key@your-instance.com',
    // Or use apiUrl + apiKey instead of dsn:
    // apiUrl: 'https://your-instance.com',
    // apiKey: 'lp_your_key',
    service: 'my-nuxt-app',
    environment: 'production',
    release: '1.0.0',
  },
});
```

That's it. The module automatically:
1. Registers a **Nitro server plugin** that traces every request and captures errors
2. Registers a **Vue client plugin** that captures Vue errors and tracks navigation

---

## Configuration

All options are set in `nuxt.config.ts` under the `logtide` key:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `dsn` | `string` | **required** | DSN string: `https://lp_KEY@host/PROJECT` |
| `service` | `string` | `'nuxt'` | Service name for log attribution |
| `environment` | `string` | — | Environment (e.g. `production`, `staging`) |
| `release` | `string` | — | Release / version identifier |
| `debug` | `boolean` | `false` | Enable debug logging |
| `ignorePaths` | `string[]` | `[]` | Paths that get no span and no request log, such as health checks. Exact match on the path, query string excluded. Strings only: the options travel through the serialized runtime config |
| `trustIncomingTraceContext` | `boolean \| 'ignore-bots'` | `true` | `false` always starts a new trace and ignores an incoming `traceparent`; `'ignore-bots'` trusts it unless the `User-Agent` is a known bot. A function is not supported here |
| `hostname` | `string` | `os.hostname()` | Host name sent as `hostname` on every log and `host.name` on spans |

---

## How It Works

### Server (Nitro)

The server plugin hooks into Nitro's lifecycle:

- **`request`** — creates a server span, extracts incoming `traceparent` and `tracestate`, stores context on the event
- **`afterResponse`** — finishes the span as `ok` (`error` for 5xx), named `{METHOD} {route}` from the Nitro route that matched (`GET /api/users/:id`; just `GET` for page renders and unmatched requests)
- **`error`** — records the error as an `exception` event, marks the span `error`, and captures the error with full context. The span also ends when the response closes before `afterResponse`, with `http.request.aborted` when the client went away

### Client (Vue)

The client plugin:

- Sets up `vueApp.config.errorHandler` to capture Vue component errors
- Tracks `page:start` and `page:finish` hooks as navigation breadcrumbs
- Reads configuration from Nuxt runtime config (public)

---

## Runtime Config

The module injects LogTide configuration into Nuxt's runtime config, making it available in both server and client plugins:

```typescript
// Server-side
const config = useRuntimeConfig().logtide;

// Client-side
const config = useRuntimeConfig().public.logtide;
```

---

## Type Support

```typescript
import type { ModuleOptions } from '@logtide/nuxt';
```

The `ModuleOptions` interface extends `ClientOptions` from `@logtide/types` (excluding `integrations` and `transport` which are configured automatically).

---

## Serverless and edge platforms

Logs and spans are sent in the background, every few seconds. A function that is frozen or stopped as soon as it has answered can lose what is still waiting, and this package does not flush at the end of a request by itself yet. Do it yourself:

```typescript
// server/plugins/logtide-flush.ts
import { hub } from '@logtide/core';

export default defineNitroPlugin((nitro) => {
  nitro.hooks.hook('afterResponse', (event) => event.waitUntil(hub.flush()));
});
```

`hub` comes from `@logtide/core`: add it to your dependencies if your package manager does not expose it.

---

## License

MIT License - see [LICENSE](../../LICENSE) for details.

## Links

- [LogTide Website](https://logtide.dev)
- [Documentation](https://logtide.dev/docs/sdks/nuxt/)
- [GitHub](https://github.com/logtide-dev/logtide-javascript)
