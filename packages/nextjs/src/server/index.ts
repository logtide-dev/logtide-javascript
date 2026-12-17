import type { ClientOptions } from '@logtide/types';
import { hub, ConsoleIntegration, GlobalErrorIntegration } from '@logtide/core';

export { captureRequestError } from './error-handler';
export { instrumentRequest, finishRequest } from './request-handler';

export interface RegisterLogtideOptions extends ClientOptions {
  /**
   * Export the spans Next.js produces itself (one server span per request,
   * named `GET /users/[id]`, plus its render and fetch spans) to LogTide, and
   * correlate logs with them. Needs `@logtide/opentelemetry` and its
   * `@opentelemetry/api` peer installed; only runs on the Node.js runtime.
   */
  tracing?: boolean;
}

interface Preset {
  configureTracing(options: Record<string, unknown>): unknown;
}

/** Internal hook, used by tests to replace the dynamic import of the preset. */
interface RegisterInternals {
  loadPreset?: () => Promise<Preset>;
}

const defaultLoadPreset = (): Promise<Preset> =>
  // webpackIgnore: load it at runtime from node_modules, never bundle it into the
  // instrumentation entry (which is also compiled for the Edge runtime)
  import(/* webpackIgnore: true */ '@logtide/opentelemetry') as unknown as Promise<Preset>;

/**
 * Initialize LogTide in a Next.js instrumentation.ts `register()` function.
 *
 * Installs log and error capture. It does not start request spans by itself:
 * pass `tracing: true` to export the request spans Next.js emits through its
 * built-in OpenTelemetry instrumentation.
 *
 * @example
 * ```ts
 * // instrumentation.ts
 * import { registerLogtide, captureRequestError } from '@logtide/nextjs/server';
 *
 * export async function register() {
 *   await registerLogtide({ dsn: '...', service: 'my-app', tracing: true });
 * }
 *
 * export const onRequestError = captureRequestError;
 * ```
 */
export async function registerLogtide(
  options: RegisterLogtideOptions,
  internals: RegisterInternals = {},
): Promise<void> {
  const { tracing, ...clientOptions } = options;

  hub.init({
    service: 'nextjs',
    ...clientOptions,
    integrations: [
      new ConsoleIntegration(),
      new GlobalErrorIntegration(),
      ...(clientOptions.integrations ?? []),
    ],
  });

  if (!tracing) return;
  // register() runs on every runtime; the OpenTelemetry Node SDK only fits Node.js
  const runtime = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.NEXT_RUNTIME;
  if (runtime && runtime !== 'nodejs') return;

  try {
    const preset = await (internals.loadPreset ?? defaultLoadPreset)();
    preset.configureTracing({
      dsn: clientOptions.dsn,
      apiUrl: clientOptions.apiUrl,
      apiKey: clientOptions.apiKey,
      service: clientOptions.service ?? 'nextjs',
      environment: clientOptions.environment,
      release: clientOptions.release,
      tracesSampleRate: clientOptions.tracesSampleRate,
    });
  } catch (error) {
    console.warn(
      '[LogTide] tracing: true needs @logtide/opentelemetry and @opentelemetry/api installed:',
      error instanceof Error ? error.message : error,
    );
  }
}
