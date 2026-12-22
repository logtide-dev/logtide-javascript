import type { Breadcrumb, ClientOptions } from '@logtide/types';
import { LogtideClient } from './client';
import { Scope } from './scope';
import { generateTraceId } from './utils/trace-id';
import { resolveDSN } from './dsn';

/**
 * The client of each target in this process, across copies of this module: a
 * hot reload evaluates the module again while the old client still exists.
 */
function clients(): Map<string, LogtideClient> {
  const holder = globalThis as Record<symbol, unknown>;
  return (holder[Symbol.for('@logtide/core.clients')] ??= new Map()) as Map<string, LogtideClient>;
}

/** Where the built-in transport would send; undefined with a custom one. */
function targetOf(options: ClientOptions): string | undefined {
  if (options.transport) return undefined;
  try {
    const { apiUrl, apiKey } = resolveDSN(options);
    return JSON.stringify([apiUrl, apiKey, options.service]);
  } catch {
    return undefined;
  }
}

/**
 * Global Hub singleton.
 * Stores the active client and provides a convenience API.
 */
class Hub {
  private client: LogtideClient | null = null;
  private target: string | undefined;
  private scope: Scope | undefined;

  /**
   * Created at first use, not when the module is imported: some runtimes
   * (Cloudflare Workers) refuse to draw random values outside a request.
   */
  private get globalScope(): Scope {
    return (this.scope ??= new Scope(generateTraceId()));
  }

  init(options: ClientOptions): LogtideClient {
    if (this.client) {
      if (options.debug) {
        console.warn('[LogTide] Hub already initialised – returning existing client');
      }
      return this.client;
    }
    this.target = targetOf(options);
    // before the new one installs its hooks, so the old one does not undo them
    if (this.target) clients().get(this.target)?.retire?.();
    this.client = new LogtideClient(options);
    if (this.target) clients().set(this.target, this.client);
    return this.client;
  }

  getClient(): LogtideClient | null {
    return this.client;
  }

  getScope(): Scope {
    return this.globalScope;
  }

  captureError(error: unknown, metadata?: Record<string, unknown>): void {
    this.client?.captureError(error, metadata, this.globalScope);
  }

  captureLog(level: string, message: string, metadata?: Record<string, unknown>): void {
    this.client?.captureLog(level, message, metadata, this.globalScope);
  }

  addBreadcrumb(breadcrumb: Breadcrumb): void {
    this.globalScope.addBreadcrumb(breadcrumb);
    this.client?.addBreadcrumb(breadcrumb);
  }

  async flush(): Promise<void> {
    await this.client?.flush();
  }

  async close(): Promise<void> {
    if (this.target && clients().get(this.target) === this.client) clients().delete(this.target);
    await this.client?.close();
    this.client = null;
  }
}

/** The global hub singleton. */
export const hub = new Hub();
