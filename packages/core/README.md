<p align="center">
  <img src="https://raw.githubusercontent.com/logtide-dev/logtide/main/docs/images/logo.png" alt="LogTide Logo" width="400">
</p>

<h1 align="center">@logtide/core</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@logtide/core"><img src="https://img.shields.io/npm/v/@logtide/core?color=blue" alt="npm"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://github.com/logtide-dev/logtide-javascript/releases"><img src="https://img.shields.io/github/v/release/logtide-dev/logtide-javascript" alt="Release"></a>
</p>

<p align="center">
  Core client, hub, transports, and utilities for the <a href="https://logtide.dev">LogTide</a> JavaScript SDK ecosystem.
</p>

---

## Features

- **LogtideClient** — capture logs, errors, breadcrumbs, and spans
- **Hub** — global singleton for convenient access across your app
- **Scope** — per-request context isolation with tags, extras, and breadcrumbs
- **SpanManager** — distributed tracing with W3C Trace Context (`traceparent`)
- **BatchTransport** — automatic batching with retry logic and circuit breaker
- **Integrations** — console interception and global error handling
- **Full TypeScript support** with strict types

## Installation

```bash
npm install @logtide/core
# or
pnpm add @logtide/core
# or
yarn add @logtide/core
```

> **Note:** You typically don't need to install this package directly. Use a framework-specific package like `@logtide/nextjs`, `@logtide/hono`, etc. which include `@logtide/core` as a dependency.

---

## Quick Start

### Using the Hub (recommended)

```typescript
import { hub } from '@logtide/core';

// Initialize once
hub.init({
  dsn: 'https://lp_your_key@your-instance.com',
  // Or use apiUrl + apiKey instead of dsn:
  // apiUrl: 'https://your-instance.com',
  // apiKey: 'lp_your_key',
  service: 'my-app',
});

// Log messages
hub.captureLog('info', 'Server started', { port: 3000 });

// Capture errors
try {
  dangerousOperation();
} catch (error) {
  hub.captureError(error, { context: 'startup' });
}

// Add breadcrumbs
hub.addBreadcrumb({
  type: 'http',
  category: 'request',
  message: 'GET /api/users',
  timestamp: Date.now(),
});

// Graceful shutdown
process.on('SIGTERM', () => hub.close());
```

### Using the Client directly

```typescript
import { LogtideClient } from '@logtide/core';

const client = new LogtideClient({
  dsn: 'https://lp_your_key@your-instance.com',
  // Or use apiUrl + apiKey instead of dsn:
  // apiUrl: 'https://your-instance.com',
  // apiKey: 'lp_your_key',
  service: 'my-app',
});

// Create isolated scopes per request
const scope = client.createScope();
scope.setTag('userId', '123');

client.captureLog('info', 'Request handled', {}, scope);
client.captureError(new Error('oops'), {}, scope);

// The end user: logs carry it as metadata.user, and a server span copies it
// to enduser.id (plus user.email / user.name when set) when it finishes.
// Tags set on the scope are copied to the server span too, without overriding
// attributes already set on it.
scope.setUser({ id: 'u_123', email: 'a@b.c', username: 'alice' });

await client.close();
```

---

## Configuration

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `dsn` | `string` | **required** | DSN string: `https://lp_KEY@host/PROJECT` |
| `service` | `string` | **required** | Service name for log attribution |
| `environment` | `string` | — | Environment (e.g. `production`, `staging`) |
| `release` | `string` | — | Release / version identifier |
| `hostname` | `string` | `os.hostname()` on Node | Host name sent as the top-level `hostname` and as `metadata.hostname` of every log (a `hostname` you put in the log metadata wins there), and as `host.name` on exported spans. Browsers and edge runtimes send none unless you set it; `''` sends none anywhere |
| `batchSize` | `number` | `100` | Logs to batch before sending |
| `flushInterval` | `number` | `5000` | Auto-flush interval in ms |
| `maxBufferSize` | `number` | `20000` | Entries held while they cannot be sent; the oldest are dropped |
| `maxBufferBytes` | `number` | `16777216` | The same limit in bytes of JSON |
| `maxBatchBytes` | `number` | `5242880` | Most bytes of JSON in one request (never more than 1000 entries) |
| `requestTimeoutMs` | `number` | `30000` | A request with no answer after this long counts as failed |
| `flushTimeoutMs` | `number` | `10000` | Longest `flush()` and `close()` wait for the server |
| `maxRetries` | `number` | `30` | Attempts to send a batch again before dropping it |
| `retryDelayMs` | `number` | `1000` | Initial retry delay, doubled each time up to 10 s |
| `circuitBreakerThreshold` | `number` | `5` | Failures before opening circuit |
| `circuitBreakerResetMs` | `number` | `10000` | Time before retrying after circuit opens |
| `debug` | `boolean` | `false` | Enable debug logging |
| `transport` | `Transport` | — | Custom transport (overrides default) |
| `integrations` | `Integration[]` | — | Integrations to install |
| `maxBreadcrumbs` | `number` | `100` | Max breadcrumbs to keep |
| `tracesSampleRate` | `number` | `1.0` | Fraction of traces to keep (0.0 to 1.0). Applied once per trace, at the root, by trace id; children and requests with an inbound `traceparent` follow their parent |

---

## Distributed Tracing

```typescript
import { hub, parseTraceparent, createTraceparent, generateTraceId } from '@logtide/core';

const client = hub.getClient()!;

// Parse incoming traceparent header
const ctx = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
// => { traceId: '4bf92f...', parentSpanId: '00f067...', sampled: true }

// Start a span (kind defaults to 'internal'; links are optional)
const span = client.startSpan({
  name: 'GET /api/users/:id',
  kind: 'server',
  traceId: ctx?.traceId ?? generateTraceId(),
  parentSpanId: ctx?.parentSpanId,
  sampled: ctx?.sampled,
  attributes: { 'http.method': 'GET' },
  links: [{ traceId: '...', spanId: '...', attributes: { reason: 'retry' } }],
});

// While it is open
client.setSpanAttribute(span.spanId, 'user.plan', 'pro');
client.addSpanEvent(span.spanId, 'cache.miss', { key: 'user:42' });
client.recordException(span.spanId, new Error('upstream timeout'));

// Finish the span. `exception` records the error and sets the status to error with its message
client.finishSpan(span.spanId, 'ok', { name: 'GET /api/users/:id', extraAttributes: { 'http.status_code': 200 } });

// Create traceparent header for outgoing requests (the active span id and its real sampled flag)
const header = createTraceparent(span.traceId, span.spanId, span.sampled !== false);
// => '00-4bf92f...-abcdef...-01'
```

Spans of a trace that is not sampled still get real ids, so they can be propagated and logs stay correlated, but they are never exported. A root is kept when the last 14 hex digits of its trace id, read as an integer, are at least `ceil((1 - rate) * 2^56)`; with a rate between 0 and 1 the exported spans carry `traceState: "ot=th:<threshold>"` so LogTide scales counts back up.

### Child spans and `withSpan`

```typescript
import { withSpan, startChildSpan, finishChildSpan } from '@logtide/core';

const rows = await withSpan('db.query', scope, async (span) => {
  return db.query('select 1');
}, { kind: 'client', attributes: { 'db.system': 'postgresql' } });
```

`withSpan` makes the span the scope's active span while the function runs (logs carry its id), records an error thrown or rejected by the function, and restores the previous active span afterwards. `startChildSpan(name, scope, attributes?, { kind, links })` and `finishChildSpan(spanId, status?, options?)` do the same by hand without changing the active span, which suits parallel work.

### Writing an HTTP server integration

`startServerSpan()` is what the framework packages use (`trustIncomingTraceContext` accepts `true`, `false`, `'ignore-bots'` or a predicate): it reads `traceparent`/`tracestate`, starts the server span, and returns a handle with `traceparent` for the response, `setRoute()`, `recordException()` and `finish({ status, route, error, aborted })`. `finish` names the span `{METHOD} {route}`, marks 5xx and escaped errors as `error`, turns breadcrumbs into events, and is safe to call twice. `traceHeadersFor(scope)` returns the headers for an outgoing request, and `httpClientSpanName(method, url)` names client spans (`GET api.example.com`).

### OpenTelemetry

`registerActiveSpanProvider(fn)` lets another tracer say which span is active: logs captured inside it carry its trace id and span id, and the framework middleware uses it instead of starting a second server span. `@logtide/opentelemetry` registers one for OpenTelemetry; core itself has no OpenTelemetry dependency.

---

## Integrations

### ConsoleIntegration

Intercepts `console.log/warn/error` and records breadcrumbs:

```typescript
import { hub, ConsoleIntegration } from '@logtide/core';

hub.init({
  dsn: '...',
  service: 'my-app',
  integrations: [new ConsoleIntegration()],
});
```

### GlobalErrorIntegration

Captures `unhandledrejection` and `uncaughtException` events:

```typescript
import { hub, GlobalErrorIntegration } from '@logtide/core';

hub.init({
  dsn: '...',
  service: 'my-app',
  integrations: [new GlobalErrorIntegration()],
});
```

---

## Exports

```typescript
// Core classes
export { LogtideClient, hub, Scope, SpanManager, BreadcrumbBuffer } from '@logtide/core';
export { startChildSpan, finishChildSpan, withSpan } from '@logtide/core';
export { startServerSpan, extractInboundContext, traceHeadersFor, httpClientSpanName } from '@logtide/core';
export { registerActiveSpanProvider, getActiveSpanContext } from '@logtide/core';

// DSN
export { parseDSN } from '@logtide/core';

// Transports
export { LogtideHttpTransport, OtlpHttpTransport, BatchTransport } from '@logtide/core';

// Utils
export { serializeError, generateTraceId, generateSpanId, CircuitBreaker } from '@logtide/core';
export { isBotUserAgent } from '@logtide/core'; // crawler and headless-browser user agents
export { captureBody, captureRequestBody, captureResponseBody, isCapturableContentType } from '@logtide/core';
export { parseTraceparent, createTraceparent } from '@logtide/core';

// Integrations
export { ConsoleIntegration, GlobalErrorIntegration } from '@logtide/core';
```

---

## License

MIT License - see [LICENSE](../../LICENSE) for details.

## Links

- [LogTide Website](https://logtide.dev)
- [Documentation](https://logtide.dev/docs)
- [GitHub](https://github.com/logtide-dev/logtide-javascript)
