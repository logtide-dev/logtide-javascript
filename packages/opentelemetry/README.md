<p align="center">
  <img src="https://raw.githubusercontent.com/logtide-dev/logtide/main/docs/images/logo.png" alt="LogTide Logo" width="400">
</p>

<h1 align="center">@logtide/opentelemetry</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@logtide/opentelemetry"><img src="https://img.shields.io/npm/v/@logtide/opentelemetry?color=blue" alt="npm"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://github.com/logtide-dev/logtide-javascript/releases"><img src="https://img.shields.io/github/v/release/logtide-dev/logtide-javascript" alt="Release"></a>
</p>

<p align="center">
  One call that sets up the OpenTelemetry Node SDK to export traces to <a href="https://logtide.dev">LogTide</a>.
</p>

---

## Installation

```bash
npm install @logtide/opentelemetry @opentelemetry/api
```

Node.js only. `@opentelemetry/api` is a peer dependency, so your application and LogTide share one API instance. `@logtide/core` and the other LogTide packages have no OpenTelemetry dependency; only this package does.

## Usage

```typescript
import { configureTracing } from '@logtide/opentelemetry';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';

const provider = configureTracing({
  dsn: 'https://lp_your_key@your-instance.com',
  service: 'checkout',
  environment: 'production',
  release: '1.4.2',
  tracesSampleRate: 0.25,
  instrumentations: [new HttpInstrumentation(), new ExpressInstrumentation()],
});

// on shutdown
await provider.shutdown();
```

Call it before the instrumented modules (`http`, `express`, ...) are imported, as with any OpenTelemetry setup.

### `configureTracing(options)`

```typescript
function configureTracing(options: ConfigureTracingOptions): NodeTracerProvider;

interface ConfigureTracingOptions {
  dsn?: string;            // https://lp_KEY@host, or apiUrl + apiKey below
  apiUrl?: string;
  apiKey?: string;
  service: string;         // resource service.name
  environment?: string;    // resource deployment.environment
  release?: string;        // resource service.version
  tracesSampleRate?: number;   // 0 to 1, default 1
  instrumentations?: Instrumentations;  // what registerInstrumentations() accepts
  setGlobal?: boolean;     // register provider, context manager and propagator globally, default true
  spanProcessors?: SpanProcessor[];     // extra processors, e.g. a console exporter
  resourceAttributes?: Record<string, string>;
}
```

It builds a `NodeTracerProvider` with:

- a batching OTLP/HTTP exporter posting to `{api}/v1/otlp/traces` with the `X-API-Key` header,
- the global provider, the async context manager and the W3C trace context propagator registered,
- a parent based sampler: a root is kept or dropped by its trace id (the last 14 hex digits, read as an integer, must be at least `ceil((1 - rate) * 2^56)`), so every service using the same rule keeps the same traces; kept roots carry `tracestate: ot=th:<threshold>` when `0 < rate < 1` so LogTide scales counts back up; other spans follow their parent, including a remote parent's sampled flag,
- log correlation: logs captured by LogTide while an OpenTelemetry span is active carry its `trace_id` and `span_id`.

`createSampler(rate)` and `TraceIdThresholdSampler` are exported if you build the provider yourself, and `enableLogCorrelation()` turns on the log correlation alone.

## With the LogTide framework packages

The Express, Fastify, Hono, Elysia, SvelteKit and Nuxt integrations check for an active OpenTelemetry span. When there is one (an HTTP instrumentation started it) they use it and do not start a second server span: logs and the `traceparent` response header carry its ids, and the route template is set on it. When there is none, they trace the request themselves as usual.

## Next.js

Next.js emits its own OpenTelemetry spans once a provider is registered. With `@logtide/nextjs`, `registerLogtide({ ..., tracing: true })` calls `configureTracing` for you; see the [`@logtide/nextjs` README](../nextjs).

## The SDK's own requests

The LogTide transports run their `fetch` calls with tracing suppressed, so an HTTP instrumentation does not trace the export of spans and logs.
