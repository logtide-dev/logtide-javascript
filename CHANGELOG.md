# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.15.1] - 2026-12-23

### Fixed

- **`@logtide/nextjs` accepts `@logtide/opentelemetry` 0.15.** Its peer range stopped at 0.14, so npm installed the older version, without the delivery fixes of 0.15.0, next to it.

## [0.15.0] - 2026-12-23

### Fixed

- **Every log outside a span carried the same trace id for the whole process** (behaviour change). Such a log now has none, and each span or AI call started without a parent is a trace of its own. `hub.getScope().traceId` is empty.
- **`@logtide/sdk-node` middleware** left an incoming trace id on the client, so it stuck to later logs of other requests. It now belongs to its request only.
- **Logs are copied when captured**: tags, user, extras, metadata and breadcrumbs changed afterwards no longer show on earlier logs. Maps and sets are written as their contents, functions and binary data are described, and a metadata field over 10 KiB (or an entry over 100 KiB) is trimmed and marked `_truncated`.
- Exceptions are reported with language `nodejs` (was `javascript`). Stack frames keep their order, the throwing line first; only the first 100 are sent, with at most 10 causes.
- Console capture records breadcrumbs, not logs; those breadcrumbs now also appear on logs sent through `hub`. A `console` call with a circular object or a bigint no longer throws.
- A refused API key is warned about once, not once for logs and once for spans.
- **A server outage could stop log delivery for good.** After the circuit breaker opened, the whole backlog went out in one request, LogTide refused more than 1000 logs with a 400, the batch was lost and the breaker opened again. Requests now carry at most 1000 logs or spans and 5 MiB, one at a time and in order.
- **A batch refused with 400 or 413 is split** to find what the server will not take, and only that is dropped. After two batches (of 10 entries or more) in a row refused in full, the next are sent once and dropped whole until one is accepted. A rejected API key is warned about once. A log whose metadata cannot be written as JSON no longer takes its batch with it.
- Failed span exports are now told apart by status, honouring `Retry-After`, and every export request times out after 30 seconds (`requestTimeoutMs`).
- In runtimes that freeze or drop the I/O of a finished request (serverless, edge), a request or a retry timer that never comes back no longer holds up delivery: it is judged by the clock. `flush()` also waits for what is queued behind the request already under way.
- **`@logtide/sdk-node`** had the same outage bug. It now sends through the transport of `@logtide/core` (a new dependency), with the same limits and defaults and no change to its API. `maxRetries: 0` and `circuitBreakerThreshold: 0` are now honoured instead of being read as the default, `circuitBreakerTrips` counts the times the breaker opened, and `close()` waits for what is still being sent.
- **`@logtide/browser`**: a page hidden or closed with a backlog sent all of it to `sendBeacon`, which takes about 64 KiB. Now only the newest logs and spans that fit go that way and the rest stays in memory in case the page lives on; while the server is unreachable the beaconed logs are kept too. The offline buffer drops the oldest logs when full (it dropped the newest), and `getMetrics()` has `logsBeaconed`.

### Changed

- **An outage is carried over instead of losing what was on its way** (behaviour change). A batch that cannot be sent stays first in line. The defaults are now `maxRetries` 30 (was 3), retry delays up to 10 s, `circuitBreakerResetMs` 10000 (was 30000) and `maxBufferSize` 20000 (was 10000), with a new `maxBufferBytes` of 16 MiB. A full buffer now drops the **oldest** entries (it dropped the newest).
- **The flush timer runs only while something is waiting.** An idle client keeps nothing open, so a script can end without `close()` once its data has gone. Calling `init` again for the same target from a reloaded module sends what the old client held and removes its hooks. Nothing random is drawn when `@logtide/core` is imported, which Cloudflare Workers refuses.
- `flush()` and `close()` wait at most `flushTimeoutMs` (10 s), and try once even with the breaker open.

### Added

- **`client.getMetrics()`** in `@logtide/core`: logs and spans sent and dropped, errors, retries and circuit breaker trips.
- New options `maxBufferBytes`, `maxBatchBytes` and `flushTimeoutMs`.

- **`@logtide/ai`**, a new package that records calls to language models as spans, so LogTide shows them as conversations with their tokens.
- **`wrapOpenAI()` and `wrapAnthropic()`** return a client that behaves like the original and records OpenAI chat completions, responses and embeddings, and Anthropic messages (stable and beta), including the clients' `parse`, `stream`, `runTools`, `toolRunner` and `thread` helpers. Streams and runners keep the conversation and parent span of the moment you called for them. Results, errors and streams reach your code as before, and nothing is added to your requests. `openai` and `@anthropic-ai/sdk` are optional peer dependencies.
- Cached input tokens are sent as `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_write.input_tokens`. So that calls are not counted twice, `wrapAnthropic` turns off the Anthropic client's own OpenTelemetry spans on the client it returns (`keepClientTelemetry: true` leaves them on).
- Streams still open at `hub.close()` are exported with what they had received. `finishSpan` of `@logtide/core` takes an optional `endTime`.
- **`startAiCall()`** records a call to any other provider, or a tool your code runs, and **`withConversation(id, fn)`** puts a conversation id on every call made inside `fn`.
- **Content capture is off by default**: no prompts, answers, tool arguments or provider error messages leave the process unless `captureContent` is true. With it on, images and files are replaced by their type and size, and each attribute stays under 10 240 characters.

## [0.14.2] - 2026-12-20

### Added

- **`trustIncomingTraceContext: 'ignore-bots'`** on the server integrations (`express`, `fastify`, `hono`, `elysia`, `sveltekit`, `nuxt`, `nextjs`): trust an incoming `traceparent` unless the `User-Agent` is a known crawler or headless browser. Implemented once in `startServerSpan` of `@logtide/core`. The default stays `true`.
- **`isBotUserAgent()` is exported by `@logtide/core`**, so backends no longer need `@logtide/browser` for `trustIncomingTraceContext: ({ header }) => !isBotUserAgent(header('user-agent'))`. `@logtide/browser` re-exports it; `isBotEnvironment()` and the other `navigator` based helpers stay there.
- **Body capture helpers in `@logtide/core`**: `captureRequestBody()`, `captureResponseBody()`, `isCapturableContentType()` and `captureBodySize()`, shared by `@logtide/express` and `@logtide/fastify`.

### Changed

- **`@logtide/fastify` body capture now filters by content type** (behaviour change). `includeRequestBody` and `includeResponseBody` only capture JSON (`application/json`, `+json`) and text (`text/*`, except `text/event-stream`) bodies, as `@logtide/express` already did for responses. A PDF or file download sent as a Buffer, a stream, a form or a multipart body is no longer put on the span. A Buffer with a JSON or text type is decoded as UTF-8. Apps that relied on capturing other types lose that attribute.
- **`@logtide/express` `includeRequestBody` follows the same content type rule** (behaviour change): form (`application/x-www-form-urlencoded`), multipart and binary request bodies, and bodies without a content type, are no longer captured. Response capture also skips `text/event-stream` and already compressed Buffers (`content-encoding` other than `identity`).
- **Oversized request bodies are decided before serializing** in `@logtide/express` and `@logtide/fastify`: a `content-length` over `maxBodyLength` goes straight to the marker `{"_truncated":true,"_size":N}`, with `N` the byte length from the header and no `_preview`, instead of running `JSON.stringify` on a body that can be tens of MB. Bodies without a `content-length` (chunked) and strings or Buffers keep the preview as before.
- **Spans buffered in the browser are exported when the page goes away.** On `pagehide` and when the page becomes hidden, `@logtide/browser` now exports the pending spans as well as the logs, with `fetch(..., { keepalive: true })`. The batch is split into bodies under 60 KB in total; what does not fit (a single span over the limit, or the part over the budget) goes out as a normal request. Spans still in flight (not finished yet) are not touched: ending them early would record wrong durations for a tab that may come back.

### Fixed

- **Hostname never reached storage on LogTide servers up to 1.9.1**: they strip the top-level `hostname` of the ingest body and only keep `metadata.hostname`. Every log now carries both; a `hostname` already in the metadata you pass is not overridden.
- **`@logtide/express` `includeRequestBody` with `express.raw`** no longer records `{"type":"Buffer","data":[...]}`: a Buffer is decoded as text when its content type is JSON or text, and not captured otherwise.
- **`visibilitychange` listener of the browser offline transport** was never removed on `destroy()`; it is now.

## [0.14.1] - 2026-12-20

### Added

- **`ignorePaths`** for the server integrations (`@logtide/express`, `fastify`, `hono`, `elysia`, `sveltekit`, `nuxt` and `instrumentRequest` of `@logtide/nextjs`; the check lives in `startServerSpan` of `@logtide/core`). Strings match the path exactly, RegExps are tested against it; nothing is ignored by default. An ignored request gets no span and no request log, and the handler still gets its scope (`logtideScope`, `logtideTraceId`) on an unsampled trace, so logs correlate and outgoing calls carry `traceparent` flag `00`. Nuxt takes strings only, as the module options are serialized.
- **`trustIncomingTraceContext`** on the same integrations: `true` (default) keeps today's behaviour, `false` starts a new trace and ignores an incoming `traceparent` and `tracestate`, a function gets `{ method, path, headers, header(name) }` and decides per request.
- **Body marker** in `@logtide/fastify` and `@logtide/express`: a captured body over the limit is stored as the valid JSON `{"_truncated":true,"_size":<chars>,"_preview":"<first chars>"}` instead of being cut in the middle (the cut text was not JSON and the server redacted it whole). New options `maxBodyLength` (default 4096, the old limit) and `bodyPreviewLength` (default 512, 0 leaves the preview out; it is user data). Bodies under the limit are unchanged. `captureBody()` in `@logtide/core` is the shared helper.
- **`includeResponseBody`** for `@logtide/express`, as in Fastify: reads the body of `res.send()` / `res.json()` when the response is JSON or text, with no extra copy. Streamed responses are not captured.
- **`scope.setUser({ id, email?, username?, ... })`** in `@logtide/core`. Logs carry it as `metadata.user`; a server span copies it to `enduser.id` (plus `user.email` and `user.name` when set) when it finishes, and also copies the scope tags, without overriding attributes already set on the span.
- **Host name**: on Node runtimes every log carries a top-level `hostname` and exported spans a `host.name` resource attribute, from `os.hostname()` (read at runtime, so browser and edge bundles are unaffected; Node before 20.16 falls back to `HOSTNAME` / `COMPUTERNAME`). The `hostname` init option overrides it, `''` sends none.
- **`browser.ignoreBots`** (default `true`) in `@logtide/browser`: no fetch spans and no `traceparent` header for crawlers, prerenderers and headless browsers (Googlebot including its smartphone renderer, Google-InspectionTool, bingbot, AdsBot, YandexBot, DuckDuckBot, Baiduspider, facebookexternalhit, HeadlessChrome, Lighthouse and more) or when `navigator.webdriver` is true, because the Googlebot renderer has deterministic random ids and reuses one trace id for weeks. Error capture and breadcrumbs stay on. `isBotUserAgent()`, `isBotEnvironment()` and `isBotTracingSuppressed()` are exported, and the Angular interceptor honours it.
- **`fetchTracing.sanitizeUrl`** in `@logtide/browser`: `(url: URL) => string | URL` applied to `http.url` and `http.target` of fetch spans, to strip tokens in paths. The request itself is not changed; if the function throws only the origin is recorded. Default: unchanged.

## [0.14.0] - 2026-12-17

Spans now follow the OTLP/JSON and trace explorer contract of LogTide 1.9: operations are grouped by a low cardinality name, sampling is decided once per trace, and errors travel with the span. Several fixes are behaviour changes, listed under Changed.

### Added

- **`@logtide/opentelemetry`** (Node.js): `configureTracing()` sets up the OpenTelemetry Node SDK to export to LogTide. It takes a DSN or `apiUrl` and `apiKey`, `service`, `environment`, `release`, `tracesSampleRate` and an `instrumentations` list, registers the global provider and the W3C propagator, samples roots by trace id (`ot=th` tracestate on kept roots) and follows the parent for everything else, and correlates LogTide logs with the active span. The framework middleware uses the active OpenTelemetry span instead of starting a second server span. `@opentelemetry/api` is a peer dependency of this package only; `@logtide/core` has no OpenTelemetry dependency.
- **Span API in `@logtide/core`**: `startSpan` takes `kind` (`internal` by default, or `server`, `client`, `producer`, `consumer`), `links`, `traceState` and `sampled`; `setSpanAttribute(s)`, `addSpanEvent` and `recordException` work on an open span; `finishSpan` takes `name`, `statusMessage` and `exception` (adds an `exception` event with `exception.type`, `exception.message` and `exception.stacktrace` and sets the status to error); `startChildSpan` takes `kind` and `links`; `withSpan` runs a function in a child span, makes it the active span of the scope and restores the previous one. Existing signatures are unchanged.
- **Shared server helpers in `@logtide/core`** (`startServerSpan`, `extractInboundContext`, `traceHeadersFor`, `breadcrumbsToEvents`, `joinRoutePath`, `httpClientSpanName`) replace the copy of the same logic that each framework package carried.
- **`registerActiveSpanProvider()`** and `registerTracingSuppressor()` in `@logtide/core`, the small hooks `@logtide/opentelemetry` registers.
- **`@logtide/nextjs`: `registerLogtide({ tracing: true })`** exports the spans Next.js produces through its built-in OpenTelemetry instrumentation (needs `@logtide/opentelemetry`).
- **`@logtide/sdk-node`**: the Express and Fastify middleware read an incoming W3C `traceparent` and fall back to `X-Trace-ID`.

### Changed

- **Span names**: HTTP server spans are `{METHOD} {route template}` in every framework package (`GET /api/users/:id`, with router mount prefixes), also in `http.route`, and just `{METHOD}` when no route matched. The raw path was in the name before; it stays in `http.target`, and the query string stays in `http.query_string`. Dashboards or alerts that matched the old names need the new ones. Express, Hono, Fastify, Elysia, SvelteKit, Nuxt and Next.js (`finishRequest(..., route)`) are affected.
- **Browser fetch spans and the Angular interceptor** are named `{METHOD} {host}` instead of the path or the full URL with its query. The Angular interceptor now starts a trace per request (like the browser fetch tracing) instead of putting every request of the page in one trace.
- **Span kind** is no longer `server` for everything: HTTP server spans are `server`, fetch and Angular spans `client`, manual spans `internal`.
- **Sampling**: `tracesSampleRate` is applied once per trace, at the root, by trace id, instead of per span with `Math.random()`. Child spans and requests with an inbound `traceparent` follow the parent; an inbound flag of `00` means the spans are not exported (logs still flow) and the response `traceparent` carries flag `00`. A span of an unsampled trace now has a real span id instead of all zeros, so the all-zero id no longer ends up in scopes, child spans or `traceparent` headers. Exported spans of a sampled trace carry `tracestate: ot=th:<threshold>` when the rate is between 0 and 1. An inbound `tracestate` is kept on the spans and forwarded with outgoing `traceparent` headers.
- **Inbound `traceparent`** with all-zero ids, version `ff` or extra fields on version `00` is rejected and starts a new trace.
- **Span export** is strict OTLP/JSON: the scope reports the real SDK version (it was `0.1.0`), integers are `intValue` and other numbers `doubleValue` (everything was `intValue`), timestamps keep sub-millisecond precision, arrays are `arrayValue`, and spans with a parent set `parentSpanId` only when there is one.
- **Express** finishes spans on `close` as well as `finish`, so an aborted request no longer leaks a span in memory. Client aborts carry `http.request.aborted` and are not errors: the real status is reported when headers were already sent (200 for an event stream), 499 only when no response had started. Elysia `/next` aborts used to be error spans and now follow this too. Routers mounted on a path with params (`app.use('/orgs/:orgId', router)`) show the matched value, since Express has no template for it: all-digit, UUID, ULID, ObjectId and 16+ hex segments of the mount prefix are masked to `:id`; for other values use a static mount path or call `getServerSpan(req.logtideScope)?.setRoute('/orgs/:orgId/items/:id')` from the handler. Fastify, Elysia 1.4 and Nuxt end the span on a client abort too, and the Angular interceptor ends it on unsubscribe (`http.request.cancelled`).
- **Errors**: an error that escapes a request is recorded as an `exception` event (Express through `logtideErrorHandler`, Hono through `c.error`, Fastify `onError`, Elysia, SvelteKit through `handleError`, Nuxt, fetch and Angular). The final response status decides the span status: 5xx is error, with the error message as status message; below 500 (a Fastify validation error, an Express 404 from `http-errors`, a Hono `HTTPException(403)`) the event stays but the status is not error, so they do not count in the error rate. Elysia `/next` follows the same rule: a 4xx mapped by an error hook is no longer an error span.
- **`@logtide/sveltekit` `handleFetch`** sends the id of the request span with its true sampled flag, plus `tracestate`, and nothing when there is no span (it sent an all-zero id).
- **`startChildSpan` without a client** returns a never-exported span with a valid id instead of an all-zero one.
- **SDK requests** to LogTide are no longer traced by an HTTP instrumentation when `@logtide/opentelemetry` is on.

### Security

- **`@logtide/opentelemetry`** depends on `@opentelemetry/core`, `resources`, `sdk-trace-base` and `sdk-trace-node` `~2.12.2` and on `exporter-trace-otlp-http` and `instrumentation` `~0.223.3` (the first build used `~2.5.1` and `~0.212.0`). The older exporter pulled `protobufjs` 8.0.0 through `otlp-transformer`, which has known advisories (one critical), and `@opentelemetry/core` below 2.8.0 has one too. The new exporter no longer depends on `protobufjs`. The package is new in this release, so no published version carried the old pins. The peer range of `@opentelemetry/api` is unchanged (`>=1.9.0 <1.10.0`) and so is the Node.js range (`^18.19.0 || >=20.6.0` from OpenTelemetry). `commander` (`@logtide/cli`) and `fastify-plugin` (`@logtide/fastify`) have no known advisories. The rest of the dependency updates in this release touch development, test and example dependencies only and change nothing users install.

### Fixed

- **`@logtide/sveltekit` `logtideHandleError` on SvelteKit 3**: SvelteKit 3 runs the hook for expected errors too (its own 404s, `error(...)` thrown by the app, invalid input), which would have been logged as errors. Only unexpected errors and 5xx generated by SvelteKit are captured, with their status and message. Nothing changes on SvelteKit 2.
- **`@logtide/nuxt` could not work as published** (0.8.0 to 0.13.0): `dist/module.js` resolves `./runtime/server-plugin`, `client-plugin` and `composables`, but the package shipped no `dist/runtime`. The runtime files are now built (`dist/runtime/*.js`, imports left as they are for Nuxt and Nitro to resolve) and exposed as `@logtide/nuxt/runtime/*`. Also fixed once they could load: the client plugin was registered for both client and server, which made every server render fail on its timers (now `mode: 'client'`); Nuxt fills unset module options with empty strings, which read as a trace sample rate of 0 and dropped every span (empty values are now ignored); the server plugin imported `defineNitroPlugin` from `h3`, which does not export it; `batchSize` and `flushInterval` reach the runtime. `h3` (`^1.8.0`) and `nitropack` (`^2.0.0`) are now peer dependencies, as the runtime imports them. `pnpm check:packages` (run in CI) packs every package and fails when a path in `main`/`module`/`types`/`exports`, or a file a built entry resolves, is missing from the tarball. The Nuxt test app now uses the real module instead of a copy of the plugin.
- **`@logtide/nextjs`**: a comment and the README said `registerLogtide` creates request spans; it did not. It is corrected, `tracing: true` now provides them, and the README `finishRequest` example has the right arguments.
- **`@logtide/nuxt`**: the server plugin imported `defineNitroPlugin` from `h3`, which does not export it, so it failed to load. It now imports the Nitro runtime helpers.
- Elysia 1.4 reported the response status of an error span as 200; it now reports the real one.

## [0.13.0] - 2026-08-22

### Added

- **`@logtide/elysia/next`** — an isolated Elysia 2.x integration built on the new `wrap` and `error` lifecycle contracts. Wrapping the fetch handler keeps spans correct on paths the lifecycle hooks never reach: client aborts, responses returned early by other plugins, WebSocket upgrades, and routes registered before the plugin. The existing `@logtide/elysia` export remains on the Elysia 1.4 contract.

### Fixed

- **`@logtide/elysia`: `typebox` is no longer a required peer.** Elysia 1.x depends on `@sinclair/typebox`, so every existing consumer saw an unmet peer warning, and installs failed outright under `strict-peer-dependencies`. It is now declared optional and only needed by the `/next` export.
- **`@logtide/elysia/next` no longer drops real application errors.** Any thrown object carrying a 4xx `status` field was treated as a deliberate client response, so errors from HTTP and database clients (which routinely attach one) never reached LogTide. Only responses Elysia produced on purpose — `status()`, `NotFound`, validation failures, tagged `HTTPError`s, raw `Response`s — are now exempt.
- **`@logtide/elysia/next` instrumentation failures no longer break requests.** A throwing transport or integration propagated out of the fetch wrapper and turned a delivered response into a failed request. Span bookkeeping is now best-effort: a failure leaves the request untraced instead.

## [0.12.0] - 2026-08-06

### Added

- **`@logtide/browser`: `FetchTracingIntegration`** (opt-in via `browser.fetchTracing`) — a client span per matching `fetch` call, with the W3C `traceparent` header injected so server middlewares join the same trace (browser → server end-to-end). Each request starts a fresh trace (session grouping stays on `session_id`). Defaults to same-origin requests only — the injected header must be allowed by the target's CORS — with `propagationTargets` to opt in the cross-origin APIs you control; the LogTide API itself is never traced.
- **`Transport.drainPendingLogs?()`** (`@logtide/types`, implemented by `BatchTransport` and the default transport) — hands back buffered-but-unsent logs for last-resort delivery paths.

### Fixed

- **`@logtide/browser` no longer requires `react` to be importable.** 0.11.0 exported the React error boundary from the package root, which put a static `import React from 'react'` in the entry module: every non-React consumer (Svelte, Vue, vanilla) failed with *Could not resolve "react"* in bundler dev servers, where the unused export is not tree-shaken. The boundary moved to **`@logtide/browser/react`** — React users must update the import (`@logtide/nextjs/client` keeps re-exporting it and needs no change).
- **Logs no longer die with the page**: on `pagehide`/hidden, `OfflineTransport` now drains the inner batch transport's pending logs into the `sendBeacon` payload. Previously the beacon only carried the offline buffer, so up to one flush interval (default 5s) of logs was lost every time a tab was closed or a mobile WebView was killed in background.
- **`metadata.sdk.version` no longer lies**: `SDK_VERSION` sat at `0.8.0` for three releases because only the package.json files were bumped. `scripts/version.mjs` now rewrites `packages/core/src/version.ts` on every bump.

## [0.11.0] - 2026-06-30

Audit of every package's public exports against the documentation, fixing all
import/usage mismatches found (the same class of bug as the missing
`initLogtide` export in 0.10.0).

### Added

- **`@logtide/browser`: `LogtideErrorBoundary` export** — the React error boundary documented at logtide.dev/integrations/react (`import { LogtideErrorBoundary } from '@logtide/browser'`) is now actually exported. `react` is declared as an **optional** peer dependency. `@logtide/nextjs/client` now re-exports this single shared implementation instead of its own copy.
- **`@logtide/nuxt`: `useLogtide()` composable** — auto-imported composable (`const { captureLog, captureError, addBreadcrumb } = useLogtide()`) for manual capture, as shown in the docs. Previously documented but not implemented.
- **`@logtide/cli`: `--path` option and `--apiKey` / `--apiUrl` aliases** for `sourcemaps upload` — the documented invocation `logtide sourcemaps upload --path ./dist --release 1.0.0 --apiKey KEY` now works. The directory may be passed either positionally or via `--path`; the canonical `--api-key` / `--api-url` forms continue to work.

### Fixed

- **`@logtide/nuxt`: `tracesSampleRate`, `apiUrl` and `apiKey` options are now honored.** The module previously dropped `tracesSampleRate` and ignored `apiUrl`/`apiKey` (it bailed out unless a `dsn` was set), contradicting the README. Configuration via `apiUrl` + `apiKey` (instead of `dsn`) now works on both client and server.
- **`@logtide/sdk-node` README**: the Express/Fastify middleware examples now import from `@logtide/sdk-node/middleware` (where `logTideMiddleware` / `logTideFastifyPlugin` actually live) instead of the package root.
- **`@logtide/nuxt` README**: corrected the documented default `service` value to `'nuxt'`.

## [0.10.0] - 2026-06-28

### Added

- **`@logtide/browser`: `initLogtide` export** — the browser SDK now exposes `initLogtide(options)` directly, matching the React integration docs (`import { initLogtide } from '@logtide/browser'`). It wires up the global error handler, the default browser integrations (click/network breadcrumbs, optional Web Vitals) and offline resilience, then binds the session id to the global scope. Resolves [#9](https://github.com/logtide-dev/logtide-javascript/issues/9).
- **`@logtide/browser`: `buildBrowserIntegrations` / `buildBrowserTransportWrapper` helpers** — exported building blocks used by `initLogtide` and the framework wrappers.

### Changed

- **Framework client init now delegates to `@logtide/browser`** (`@logtide/nextjs`, `@logtide/sveltekit`, `@logtide/angular`): the previously duplicated browser-init logic in each package is gone — all three call the shared `initLogtide`, passing their own `defaultService`. Behaviour is unchanged except for the SvelteKit default below.
- **`@logtide/sveltekit`: default service is now `'sveltekit'`** when `service` is not provided in the options. Previously the SvelteKit client init set no default, so logs fell back to `'unknown'`; it now matches the Next.js (`'nextjs'`) and Angular (`'angular'`) behaviour. An explicit `service` still wins.

## [0.9.0] - 2026-06-22

### Added

- **`@logtide/fastify`: `includeResponseBody` option** — captures the serialized response payload (truncated to 4096 chars) into the span attribute `http.response_body`. Opt-in; no redaction is applied, so gate it to non-sensitive routes if needed.

### Fixed

- **Duplicate integrations are now ignored** (`@logtide/core`): `Client.addIntegration` skips an integration whose `name` is already installed. Previously a caller that re-passed the framework defaults (e.g. registering `@logtide/fastify` with `integrations: [new ConsoleIntegration(), new GlobalErrorIntegration()]`) double-wrapped `console.*` — every log produced two identical breadcrumbs — and double-bound the global error handler.
- **Per-request breadcrumbs in logs** (`@logtide/core`): `captureLog`/`captureError` now attach the breadcrumbs of the provided `Scope` instead of the app-wide global buffer. This stops the global, accumulated console history from leaking into a single request's log metadata. Logs emitted without a scope still use the global buffer as before.

## [0.8.0] - 2026-06-11

### Added

- Every entry now carries `metadata.sdk = {"name": "logtide-javascript", "version": ...}` (caller-provided `sdk` key wins)
- `Retry-After` header on `429` responses now overrides the computed backoff delay
- `HttpError` (exported from `@logtide/core` utils) carrying the response status and parsed `Retry-After`

### Changed

- **Client errors (4xx except 408/429) are no longer retried**: the batch is dropped after the first attempt instead of burning the full retry budget
- **DSN paths are now preserved as a base-path prefix** (`https://lp_key@host/logtide` → ingest at `https://host/logtide/api/v1/ingest`) for reverse-proxied installs. Previously the path was ignored

## [0.7.2] - 2026-04-07

### Fixed
- **Smoke test regression**: Upgraded `express` to v5 in `test-app-node-express` — the `path-to-regexp >=8.4.0` security override broke express 4.x, which calls the `pathRegexp` named export removed in 8.4.0. Express 5 uses path-to-regexp 8.4+ natively.

### Changed
- **Security hardening**: Patched all 54 Dependabot security alerts via `pnpm.overrides` in the root `package.json`. Affected packages include: `tar`, `esbuild`, `webpack`, `cookie`, `minimatch`, `rollup`, `ajv`, `qs`, `devalue`, `hono`, `@angular/core`, `@angular/compiler`, `@sveltejs/kit`, `svelte`, `nanotar`, `simple-git`, `@hono/node-server`, `defu`, `elysia`, `h3`, `immutable`, `lodash`, `node-forge`, `path-to-regexp`, `picomatch`, `serialize-javascript`, `svgo`, `undici`, `vite`, `brace-expansion`, `fastify`, `file-type`, `next`, `srvx`, `unhead`, and `yaml`. `pnpm audit` reports no known vulnerabilities.

## [0.7.1] - 2026-04-07

### Fixed
- **Broken 0.7.0 release**: All `@logtide/*@0.7.0` packages were published with `workspace:*` literals in their `dependencies`, causing `ERR_PNPM_WORKSPACE_PKG_NOT_FOUND` on `pnpm add` and equivalent failures on npm. Republished with proper version specifiers ([#189](https://github.com/logtide-dev/logtide/issues/189)).

### Changed
- **CI hardening**: `publish.yml` now fails fast if any `package.json` still contains the `workspace:` protocol after the version-rewrite step, preventing future broken releases.
- **CI completeness**: `publish.yml` now also publishes `@logtide/browser` and `@logtide/cli`, which were previously missing from the publish job.

## [0.7.0] - 2026-03-09

### Added

#### Browser SDK (`@logtide/browser`)
- New `@logtide/browser` package with session context, anonymous session ID, and page URL tracking
- `WebVitalsIntegration` — captures Core Web Vitals (LCP, FID, CLS, INP, TTFB), wired into all framework packages
- Click breadcrumb integration — automatic tracking of user clicks with element selector
- Network breadcrumb integration — tracks fetch/XHR requests with method, URL, status, and duration
- `OfflineTransport` with `navigator.sendBeacon` support for reliable delivery on page unload

#### CLI (`@logtide/cli`)
- New `@logtide/cli` package — `logtide` command-line tool
- `logtide sourcemaps upload` command for uploading source maps to LogTide server
- Built with `commander` for CLI argument parsing

#### Framework Improvements
- Framework-specific improvements across all packages (phase 6)

### Fixed
- Fixed CLI typecheck: typed `response.json()` as `Record`

## [0.6.1] - 2026-02-28

### Fixed
- **Security Updates**: Addressed multiple security vulnerabilities across the workspace:
  - Updated `minimatch` to `>=10.2.3` (fixes several ReDoS vulnerabilities).
  - Updated `rollup` to `>=4.59.0` (fixes Arbitrary File Write via Path Traversal).
  - Updated `tar` to `>=7.5.8` (fixes Hardlink Target Escape).
  - Updated `nanotar` to `^0.2.1` (fixes Path Traversal).
  - Updated `@angular/core` to `^19.2.19` (fixes XSS in i18n).
  - Updated `@sveltejs/kit` to `^2.52.2` and `svelte` to `^5.53.5` (fixes XSS and Resource Exhaustion).
  - Updated `ajv` to `>=8.18.0` (fixes ReDoS).
  - Updated `qs` to `>=6.14.2` (fixes DoS).
  - Updated `hono` to `^4.11.10` (Timing attack hardening).
  - Updated `devalue` to `>=5.6.3` (fixes Prototype Pollution and Resource Exhaustion).

## [0.6.0] - 2026-02-28

### Added
- **OTLP Span Events**: Breadcrumbs are now automatically converted to OTLP Span Events, providing a detailed timeline of events within the trace viewer.
- **Child Spans API**: New `startChildSpan()` and `finishChildSpan()` APIs in `@logtide/core` to create hierarchical spans for operations like DB queries or external API calls.
- **Rich Span Attributes**: Added standardized attributes to request spans across all frameworks:
  - `http.user_agent`, `net.peer.ip`, `http.query_string` (at start)
  - `http.status_code`, `duration_ms`, `http.route` (at finish)
- **Express Error Handler**: Exported `logtideErrorHandler` to capture unhandled errors and associate them with the current request scope.

### Changed
- **Enriched Breadcrumbs**: Request/Response breadcrumbs now include more metadata (`method`, `url`, `status`, `duration_ms`) by default.
- **Improved Nuxt Tracing**: Nitro plugin now accurately captures response status codes and durations.
- **Improved Angular Tracing**: `LogtideHttpInterceptor` now captures status codes for both successful and failed outgoing requests.

### Fixed
- Fixed a bug in Nuxt Nitro plugin where spans were always marked as 'ok' regardless of the actual response status.

## [0.5.6] - 2026-02-08

### Changed

#### DSN Simplified
- Removed redundant `projectId` from DSN format — the API key already embeds the project ID
- New DSN format: `https://lp_APIKEY@host` (legacy format with path still accepted for backward compatibility)
- Added `apiUrl` + `apiKey` as alternative to DSN string (backward compatible with `@logtide/sdk-node` config format)
- Added `resolveDSN()` helper that accepts either `dsn` or `apiUrl` + `apiKey`
- Removed `projectId` field from `DSN` interface (`@logtide/types`)
- Removed `X-Project-Id` header from `LogtideHttpTransport` and `OtlpHttpTransport` (`@logtide/core`)

#### Dynamic Service Name
- `service` in `ClientOptions` is now **optional** — each framework package defaults to its own name (`'express'`, `'fastify'`, `'hono'`, `'elysia'`, `'nextjs'`, `'sveltekit'`, `'nuxt'`, `'angular'`)
- Added `service?: string` field and `setService()` method to `Scope` — allows overriding service name per-request or per-module
- Service resolution chain: `scope.service` → `options.service` → framework default → `'unknown'`

#### Mock Server
- Removed `X-Project-Id` from CORS headers and request tracking

#### Documentation
- Updated DSN format examples across all package READMEs

## [0.5.5] - 2026-02-07

### Added

#### Monorepo Structure
- Restructured as pnpm monorepo with 9 packages under `packages/*`
- Unified versioning across all packages (0.5.5)
- Version bump script (`pnpm version:set <version>`)

#### Core (`@logtide/core`)
- `LogtideClient` — capture logs, errors, breadcrumbs, and spans
- `Hub` — global singleton for convenient access
- `Scope` — per-request context isolation with tags, extras, and breadcrumbs
- `SpanManager` — distributed tracing with W3C Trace Context (`traceparent`)
- `BatchTransport` — automatic batching with retry logic and circuit breaker
- `LogtideHttpTransport` and `OtlpHttpTransport` for log and span delivery
- `ConsoleIntegration` — intercepts console methods, records breadcrumbs
- `GlobalErrorIntegration` — captures unhandled rejections and uncaught exceptions
- DSN parsing, error serialization, trace ID generation

#### Types (`@logtide/types`)
- Shared TypeScript interfaces: `LogEntry`, `Span`, `Breadcrumb`, `Transport`, `Integration`, `ClientOptions`

#### Node.js SDK (`@logtide/sdk-node`)
- Standalone Node.js client with batching, retry, circuit breaker, query API, live streaming
- Express middleware and Fastify plugin for auto-logging HTTP requests

#### Next.js (`@logtide/nextjs`)
- Server-side: `registerLogtide()` for `instrumentation.ts`, `captureRequestError` for `onRequestError`
- Client-side: `initLogtide()`, `trackNavigation()` for SPA breadcrumbs
- `instrumentRequest()` / `finishRequest()` for manual request tracing
- App Router and Pages Router support

#### Nuxt (`@logtide/nuxt`)
- Nuxt 3 module with zero-config setup via `nuxt.config.ts`
- Nitro server plugin: request tracing, error capture via lifecycle hooks
- Vue client plugin: `errorHandler`, navigation breadcrumbs
- Runtime config injection (server + public)

#### SvelteKit (`@logtide/sveltekit`)
- `logtideHandle()` — request spans, trace context propagation, scope in `event.locals`
- `logtideHandleError()` — unexpected error capture
- `logtideHandleFetch()` — `traceparent` propagation on server-side fetches
- `initLogtide()` for client-side error handling

#### Hono (`@logtide/hono`)
- Middleware for automatic request tracing, error capture, breadcrumbs
- Scope accessible via `c.get('logtideScope')`
- Works on Node.js, Bun, Deno, Cloudflare Workers

#### Angular (`@logtide/angular`)
- `LogtideErrorHandler` — captures all uncaught Angular errors
- `LogtideHttpInterceptor` — traces outgoing HTTP, injects `traceparent`, captures HTTP errors
- `provideLogtide()` for standalone apps (Angular 17+)
- `getLogtideProviders()` for NgModule-based apps

#### Elysia (`@logtide/elysia`)
- Plugin with `onRequest`, `onAfterHandle`, `onError` lifecycle hooks
- Automatic request spans, error capture, `traceparent` propagation
- Registered as global plugin (`.as('global')`)

#### CI/CD
- GitHub Actions CI: build, typecheck, test on push/PR to `main`/`develop`
- GitHub Actions publish: npm publish on tag `v*.*.*`, GitHub Release, or manual dispatch
- Publish order: types → core → all framework packages
- Branch model: `develop` → `main`, hotfix directly to `main`

#### Documentation
- README for every package with badges, quick start, API reference
- Root README with package table, architecture diagram, development guide
- Branch protection documentation (`.github/BRANCH_PROTECTION.md`)

[0.7.2]: https://github.com/logtide-dev/logtide-javascript/releases/tag/v0.7.2
[0.7.1]: https://github.com/logtide-dev/logtide-javascript/releases/tag/v0.7.1
[0.7.0]: https://github.com/logtide-dev/logtide-javascript/releases/tag/v0.7.0
[0.6.1]: https://github.com/logtide-dev/logtide-javascript/releases/tag/v0.6.1
[0.6.0]: https://github.com/logtide-dev/logtide-javascript/releases/tag/v0.6.0
[0.5.6]: https://github.com/logtide-dev/logtide-javascript/releases/tag/v0.5.6
[0.5.5]: https://github.com/logtide-dev/logtide-javascript/releases/tag/v0.5.5
