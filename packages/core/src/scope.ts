import type { Breadcrumb, Span } from '@logtide/types';
import { BreadcrumbBuffer } from './breadcrumb-buffer';

/** The end user a scope belongs to. Extra keys are kept and sent with logs. */
export interface ScopeUser {
  id?: string | number;
  email?: string;
  username?: string;
  ip?: string;
  [key: string]: unknown;
}

/** Request-scoped context carrying trace_id, breadcrumbs, tags, and spans. */
export class Scope {
  /** Empty on a scope with no trace of its own (the hub's global scope). */
  traceId: string;
  spanId?: string;
  /** The one scope shared by the whole process: it sees the client's own breadcrumbs. */
  ambient?: boolean;
  /** Sampling verdict of the trace this scope belongs to; children follow it. */
  sampled?: boolean;
  /** W3C tracestate carried by the trace. */
  traceState?: string;
  sessionId?: string;
  service?: string;
  tags: Record<string, string> = {};
  user?: ScopeUser;
  extras: Record<string, unknown> = {};
  private breadcrumbs: BreadcrumbBuffer;
  private spans: Span[] = [];

  constructor(traceId: string, maxBreadcrumbs = 100) {
    this.traceId = traceId;
    this.breadcrumbs = new BreadcrumbBuffer(maxBreadcrumbs);
  }

  setService(service: string): this {
    this.service = service;
    return this;
  }

  setSessionId(id: string): this {
    this.sessionId = id;
    return this;
  }

  setTag(key: string, value: string): this {
    this.tags[key] = value;
    return this;
  }

  /**
   * Set the end user. Logs carry it as `metadata.user`, and a server span copies
   * it to `enduser.id` (plus `user.email` / `user.name` when set) as it finishes.
   * Pass null or undefined to clear it.
   */
  setUser(user: ScopeUser | null | undefined): this {
    this.user = user ? { ...user } : undefined;
    return this;
  }

  setExtra(key: string, value: unknown): this {
    this.extras[key] = value;
    return this;
  }

  addBreadcrumb(breadcrumb: Breadcrumb): void {
    this.breadcrumbs.add(breadcrumb);
  }

  getBreadcrumbs(): Breadcrumb[] {
    return this.breadcrumbs.getAll();
  }

  addSpan(span: Span): void {
    this.spans.push(span);
  }

  getSpans(): Span[] {
    return [...this.spans];
  }

  clear(): void {
    this.breadcrumbs.clear();
    this.spans = [];
    this.tags = {};
    this.user = undefined;
    this.extras = {};
  }

  clone(): Scope {
    const scope = new Scope(this.traceId);
    scope.spanId = this.spanId;
    scope.sampled = this.sampled;
    scope.traceState = this.traceState;
    scope.sessionId = this.sessionId;
    scope.service = this.service;
    scope.tags = { ...this.tags };
    scope.user = this.user ? { ...this.user } : undefined;
    scope.extras = { ...this.extras };
    for (const bc of this.breadcrumbs.getAll()) {
      scope.addBreadcrumb(bc);
    }
    return scope;
  }
}
