/**
 * Shared plumbing for the HTTP server integrations (Express, Fastify, Hono,
 * Elysia, SvelteKit, Nuxt, Next.js): read the inbound trace context, start the
 * request span, and finish it with the right name, status, events and
 * exception. The framework packages only say how to read their request and
 * where the route template lives.
 */
import type { Breadcrumb, Span, SpanAttributes, SpanEvent } from '@logtide/types';
import { hub } from './hub';
import type { LogtideClient } from './client';
import { Scope } from './scope';
import { getActiveSpanContext, type ActiveSpanContext } from './active-span';
import { parseTraceparent, createTraceparent } from './utils/w3c-trace-context';
import { generateTraceId, generateSpanId } from './utils/trace-id';
import { nowMs } from './utils/clock';
import { exceptionMessage } from './utils/exception';
import { isBotUserAgent } from './utils/bots';

/** Anything headers can be read from: a `Headers` object, a plain object, or a getter. */
export type HeaderSource =
  | { get(name: string): string | null | undefined }
  | Record<string, string | string[] | undefined | null>
  | ((name: string) => string | string[] | undefined | null);

function readHeader(source: HeaderSource, name: string): string | undefined {
  let value: unknown;
  if (typeof source === 'function') {
    value = source(name);
  } else if (typeof (source as { get?: unknown }).get === 'function') {
    value = (source as { get(n: string): unknown }).get(name);
  } else {
    const record = source as Record<string, unknown>;
    value = record[name] ?? record[name.toLowerCase()];
  }
  if (Array.isArray(value)) value = value.join(',');
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export interface InboundContext {
  traceId: string;
  /** Span id of the caller; only set for a valid inbound traceparent. */
  parentSpanId?: string;
  /** The caller's sampling flag; undefined when there is no valid inbound traceparent. */
  sampled?: boolean;
  /** The caller's tracestate, as received. */
  traceState?: string;
}

/**
 * Read `traceparent` and `tracestate`. Malformed values and all-zero ids are
 * rejected and start a new trace.
 */
export function extractInboundContext(headers: HeaderSource): InboundContext {
  const raw = readHeader(headers, 'traceparent');
  const parsed = raw ? parseTraceparent(raw) : null;
  if (!parsed) return { traceId: generateTraceId() };
  const traceState = readHeader(headers, 'tracestate');
  return {
    traceId: parsed.traceId,
    parentSpanId: parsed.parentSpanId,
    sampled: parsed.sampled,
    ...(traceState ? { traceState } : {}),
  };
}

/**
 * Headers to send on an outgoing request made inside `scope`: the active span's
 * id and true sampled flag, plus the trace's tracestate. Empty when the scope
 * has no valid span id, so an all-zero id is never sent.
 */
export function traceHeadersFor(scope: {
  traceId: string;
  spanId?: string;
  sampled?: boolean;
  traceState?: string;
}): Record<string, string> {
  if (!scope.traceId || !scope.spanId || /^0+$/.test(scope.spanId) || /^0+$/.test(scope.traceId)) return {};
  return {
    traceparent: createTraceparent(scope.traceId, scope.spanId, scope.sampled !== false),
    ...(scope.traceState ? { tracestate: scope.traceState } : {}),
  };
}

/** Breadcrumbs as span events. */
export function breadcrumbsToEvents(breadcrumbs: Breadcrumb[] | Scope): SpanEvent[] {
  const list = Array.isArray(breadcrumbs) ? breadcrumbs : breadcrumbs.getBreadcrumbs();
  return list.map((b) => ({
    name: b.message,
    timestamp: b.timestamp,
    attributes: {
      'breadcrumb.type': b.type,
      ...(b.category ? { 'breadcrumb.category': b.category } : {}),
      ...(b.level ? { 'breadcrumb.level': b.level } : {}),
      ...Object.fromEntries(Object.entries(b.data ?? {}).map(([k, v]) => [`data.${k}`, String(v)])),
    },
  }));
}

const ID_SEGMENT =
  /^(?:\d+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}|[0-9a-fA-F]{16,})$/;

/**
 * Replace the segments of a mount prefix that are clearly an id (all digits,
 * UUID, ULID, ObjectId, 16+ hex digits) with `:id`. For frameworks that only
 * expose the matched value of a parametrised mount path, never its template.
 */
export function maskIdSegments(prefix: string): string {
  return prefix
    .split('/')
    .map((segment) => (ID_SEGMENT.test(segment) ? ':id' : segment))
    .join('/');
}

/** Join a router mount prefix and a route path into one route template. */
export function joinRoutePath(prefix: string | undefined, path: string | undefined): string {
  const base = (prefix ?? '').replace(/\/+$/, '');
  let tail = path ?? '';
  if (tail === '/' || tail === '') tail = '';
  else if (!tail.startsWith('/')) tail = `/${tail}`;
  return `${base}${tail}` || '/';
}

/** What a `trustIncomingTraceContext` predicate gets to look at. */
export interface IncomingRequestInfo {
  method: string;
  /** Path without the query string. */
  path: string;
  headers: HeaderSource;
  /** Read one request header, whatever shape `headers` has. */
  header(name: string): string | undefined;
}

/** Options every server integration accepts and hands to `startServerSpan`. */
export interface ServerSpanOptions {
  /**
   * Paths that get no server span and no request log, such as health checks.
   * A string matches the path exactly (query string excluded); a RegExp is
   * tested against the path. Default: none. Handlers of an ignored request still
   * get a scope, so `logtideScope` and `logtideTraceId` stay available; its
   * trace is unsampled, so nothing under it is exported either.
   */
  ignorePaths?: (string | RegExp)[];
  /**
   * Whether an incoming `traceparent` / `tracestate` joins this request to the
   * caller's trace. `false` always starts a new trace; a function decides per
   * request. `'ignore-bots'` trusts it unless the `User-Agent` is a known crawler
   * or headless browser (see `isBotUserAgent`). Default: `true`.
   */
  trustIncomingTraceContext?: boolean | 'ignore-bots' | ((request: IncomingRequestInfo) => boolean);
}

/** True when `path` matches one of the `ignorePaths` patterns. */
export function isIgnoredPath(path: string, patterns: (string | RegExp)[] | undefined): boolean {
  if (!patterns) return false;
  for (const pattern of patterns) {
    if (typeof pattern === 'string') {
      if (pattern === path) return true;
    } else {
      // a /g or /y RegExp keeps state between calls
      pattern.lastIndex = 0;
      if (pattern.test(path)) return true;
    }
  }
  return false;
}

function trustsIncoming(init: ServerSpanInit): boolean {
  const trust = init.trustIncomingTraceContext;
  if (trust === undefined || trust === true) return true;
  if (trust === false) return false;
  if (trust === 'ignore-bots') return !isBotUserAgent(init.userAgent ?? readHeader(init.headers, 'user-agent'));
  if (typeof trust !== 'function') return true;
  try {
    return (
      trust({
        method: init.method,
        path: init.path,
        headers: init.headers,
        header: (name) => readHeader(init.headers, name),
      }) !== false
    );
  } catch {
    // a throwing predicate must not break the request: keep the default
    return true;
  }
}

export interface ServerSpanInit extends ServerSpanOptions {
  method: string;
  /** Path without the query string. */
  path: string;
  /** URL recorded as `http.url`. */
  url: string;
  /** Query string with its leading `?`. Recorded as an attribute, never in the name. */
  query?: string;
  headers: HeaderSource;
  userAgent?: string;
  clientIp?: string;
  /** Extra start attributes. */
  attributes?: SpanAttributes;
}

export interface ServerSpanFinish {
  status: number;
  /** Route template, full path including router mount prefixes. */
  route?: string;
  /** A value that escaped the request: recorded as an `exception` event, status ERROR. */
  error?: unknown;
  /** The client went away before the response was complete. */
  aborted?: boolean;
  attributes?: SpanAttributes;
  /** Also capture an error log for 5xx responses. */
  logServerError?: boolean;
}

const registry = new WeakMap<Scope, ServerSpan>();

/** The server span a scope belongs to, if the scope came from `startServerSpan`. */
export function getServerSpan(scope: Scope | undefined): ServerSpan | undefined {
  return scope ? registry.get(scope) : undefined;
}

export class ServerSpan {
  readonly scope: Scope;
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
  readonly traceState?: string;
  readonly startTime: number;
  /** True when the request is traced by an external tracer and this SDK started no span. */
  readonly external: boolean;
  /** True for a request matched by `ignorePaths`: no span is recorded for it. */
  readonly ignored: boolean;
  private route?: string;
  private pendingError?: unknown;
  private done = false;

  constructor(
    private readonly init: ServerSpanInit,
    scope: Scope,
    span: { traceId: string; spanId: string; sampled: boolean; traceState?: string },
    startTime: number,
    private readonly externalSpan?: ActiveSpanContext,
    ignored = false,
  ) {
    this.ignored = ignored;
    this.scope = scope;
    this.traceId = span.traceId;
    this.spanId = span.spanId;
    this.sampled = span.sampled;
    this.traceState = span.traceState;
    this.startTime = startTime;
    this.external = externalSpan !== undefined;
  }

  get finished(): boolean {
    return this.done;
  }

  /** Value for the `traceparent` response header: this span, with its true sampled flag. */
  get traceparent(): string {
    return createTraceparent(this.traceId, this.spanId, this.sampled);
  }

  /**
   * Set the route template by hand, for example from a handler behind a router
   * mounted on a path with params. It wins over the route the framework reports.
   */
  setRoute(route: string | undefined | null): void {
    if (route) this.route = route;
  }

  /** Remember an error that escaped the request; it is recorded when the span finishes. */
  recordException(error: unknown): void {
    if (error === undefined || this.pendingError !== undefined) return;
    this.pendingError = error;
    // An external span is usually still open now and often ended by finish time
    try {
      this.externalSpan?.recordException?.(error);
    } catch {
      // the external tracer must not break the request
    }
  }

  /** Finish the span. Safe to call more than once; only the first call counts. */
  finish(opts: ServerSpanFinish): void {
    if (this.done) return;
    this.done = true;
    if (this.ignored) return;
    try {
      this.complete(opts);
    } catch {
      // telemetry must never break the host application
    }
  }

  private complete(opts: ServerSpanFinish): void {
    const client = hub.getClient();
    if (!client) return;

    const { method, path } = this.init;
    const status = opts.status;
    if (opts.error !== undefined) this.recordException(opts.error);
    const durationMs = Math.round(nowMs() - this.startTime);
    const error = opts.error ?? this.pendingError;
    // The final status decides: an error that ends in a 4xx, or a client that went away, is not a failure
    const failed = status >= 500;
    const route = this.route || opts.route;
    const name = route ? `${method} ${route}` : method;

    this.scope.addBreadcrumb({
      type: 'http',
      category: 'response',
      message: `${status} ${method} ${path}`,
      level: failed ? 'error' : status >= 400 ? 'warn' : 'info',
      timestamp: nowMs(),
      data: { status, duration_ms: durationMs, ...(opts.aborted ? { aborted: true } : {}) },
    });

    const extraAttributes: SpanAttributes = {
      'http.status_code': status,
      duration_ms: durationMs,
      ...(route ? { 'http.route': route } : {}),
      ...(opts.aborted ? { 'http.request.aborted': true } : {}),
      ...opts.attributes,
    };
    if (!this.externalSpan) this.addScopeAttributes(client, extraAttributes);

    if (this.externalSpan) {
      this.annotateExternal(this.externalSpan, name, route, extraAttributes, error, failed, status);
    } else {
      if (error !== undefined && !failed) client.recordException(this.spanId, error);
      client.finishSpan(this.spanId, failed ? 'error' : 'ok', {
        name,
        extraAttributes,
        events: this.sampled ? breadcrumbsToEvents(this.scope) : undefined,
        exception: failed ? error : undefined,
        statusMessage: error === undefined && failed ? failureMessage(status) : undefined,
      });
    }

    if (opts.logServerError && status >= 500) {
      client.captureLog(
        'error',
        `HTTP ${status} ${method} ${path}`,
        {
          'http.method': method,
          'http.url': this.init.url,
          'http.target': path,
          'http.status_code': status,
          duration_ms: durationMs,
        },
        this.scope,
      );
    }
  }

  /**
   * Copy the scope's tags and user to the span, the same way fetch spans carry
   * tags. Anything already set on the span or passed explicitly wins.
   */
  private addScopeAttributes(client: LogtideClient, target: SpanAttributes): void {
    const existing = client.getSpan(this.spanId)?.attributes ?? {};
    const add = (key: string, value: unknown): void => {
      if (value === undefined || value === null || value === '') return;
      if (key in existing || key in target) return;
      target[key] = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? value
        : String(value);
    };

    const { user, tags } = this.scope;
    if (user) {
      add('enduser.id', user.id === undefined ? undefined : String(user.id));
      add('user.email', user.email);
      add('user.name', user.username);
    }
    for (const [key, value] of Object.entries(tags)) add(key, value);
  }

  private annotateExternal(
    ext: ActiveSpanContext,
    name: string,
    route: string | undefined,
    attributes: SpanAttributes,
    error: unknown,
    failed: boolean,
    status: number,
  ): void {
    const flat: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(attributes)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') flat[k] = v;
    }
    try {
      ext.setAttributes?.(flat);
      if (route) ext.updateName?.(name);
      if (failed) {
        ext.setStatus?.('error', error !== undefined ? exceptionMessage(error) : failureMessage(status));
      }
    } catch {
      // the external tracer must not break the request either
    }
  }
}

function failureMessage(status: number): string {
  return `HTTP ${status}`;
}

/**
 * Start the server span for an incoming request. Returns undefined when no
 * client is initialised or anything goes wrong, in which case the request just
 * runs untraced.
 *
 * - A valid inbound `traceparent` makes its span the parent and its flag the
 *   verdict; without one the span is a root and `tracesSampleRate` decides.
 * - When an external tracer (OpenTelemetry) already has an active span, that
 *   span is used and no second server span is started.
 */
export function startServerSpan(init: ServerSpanInit): ServerSpan | undefined {
  try {
    const client = hub.getClient();
    if (!client) return undefined;

    const { method, path, url, query } = init;
    const userAgent = init.userAgent ?? readHeader(init.headers, 'user-agent');
    const startTime = nowMs();

    let scope: Scope;
    let handle: ServerSpan;
    const external = getActiveSpanContext();

    if (isIgnoredPath(path, init.ignorePaths)) {
      // No span, no request log. The handlers still get a scope with real ids on
      // an unsampled trace: logs correlate, outgoing calls carry sampled=00, and
      // no child span of it is exported.
      const traceId = trustsIncoming(init) ? extractInboundContext(init.headers).traceId : generateTraceId();
      scope = client.createScope(traceId);
      scope.spanId = generateSpanId();
      scope.sampled = false;
      handle = new ServerSpan(
        init,
        scope,
        { traceId, spanId: scope.spanId, sampled: false },
        startTime,
        undefined,
        true,
      );
      registry.set(scope, handle);
      return handle;
    }

    if (external) {
      scope = client.createScope(external.traceId);
      scope.spanId = external.spanId;
      scope.sampled = external.sampled !== false;
      scope.traceState = external.traceState;
      handle = new ServerSpan(
        init,
        scope,
        {
          traceId: external.traceId,
          spanId: external.spanId,
          sampled: external.sampled !== false,
          traceState: external.traceState,
        },
        startTime,
        external,
      );
    } else {
      const inbound = trustsIncoming(init)
        ? extractInboundContext(init.headers)
        : { traceId: generateTraceId() };
      scope = client.createScope(inbound.traceId);

      const startAttributes: SpanAttributes = {
        'http.method': method,
        'http.url': url,
        'http.target': path,
      };
      if (userAgent) startAttributes['http.user_agent'] = userAgent;
      if (init.clientIp) startAttributes['net.peer.ip'] = init.clientIp;
      if (query) startAttributes['http.query_string'] = query;
      if (init.attributes) Object.assign(startAttributes, init.attributes);

      const span: Span = client.startSpan({
        name: method,
        traceId: inbound.traceId,
        parentSpanId: inbound.parentSpanId,
        attributes: startAttributes,
        kind: 'server',
        sampled: inbound.sampled,
        traceState: inbound.traceState,
      });

      scope.spanId = span.spanId;
      scope.sampled = span.sampled !== false;
      scope.traceState = span.traceState;
      handle = new ServerSpan(
        init,
        scope,
        {
          traceId: span.traceId,
          spanId: span.spanId,
          sampled: span.sampled !== false,
          traceState: span.traceState,
        },
        startTime,
      );
    }

    scope.addBreadcrumb({
      type: 'http',
      category: 'request',
      message: `${method} ${path}`,
      timestamp: nowMs(),
      data: { method, url, ...(userAgent ? { userAgent } : {}) },
    });

    registry.set(scope, handle);
    return handle;
  } catch {
    return undefined;
  }
}
