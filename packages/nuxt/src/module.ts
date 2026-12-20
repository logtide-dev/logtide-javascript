import { defineNuxtModule, addServerPlugin, addPlugin, addImports, createResolver } from '@nuxt/kit';
import type { NuxtModule } from '@nuxt/schema';
import type { ClientOptions } from '@logtide/types';

export interface ModuleOptions extends Omit<ClientOptions, 'integrations' | 'transport'> {
  /**
   * Paths that get no server span and no request log (health checks). Exact
   * match on the path, query string excluded. Strings only: the module options
   * travel through the serialized runtime config, so RegExp is not available.
   */
  ignorePaths?: string[];
  /**
   * Join an incoming `traceparent` to this request's trace (default: true).
   * `false` always starts a new trace; `'ignore-bots'` trusts it unless the user
   * agent is a known bot. A predicate cannot travel through the serialized runtime
   * config.
   */
  trustIncomingTraceContext?: boolean | 'ignore-bots';
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: '@logtide/nuxt',
    configKey: 'logtide',
    compatibility: { nuxt: '>=3.0.0' },
  },
  defaults: {
    dsn: '',
    service: 'nuxt',
  },
  setup(options, nuxt) {
    if (!options.dsn && !options.apiUrl) {
      console.warn('[LogTide] No DSN (or apiUrl) provided — skipping initialization');
      return;
    }

    const { resolve } = createResolver(import.meta.url);

    const shared = {
      dsn: options.dsn,
      apiUrl: options.apiUrl,
      apiKey: options.apiKey,
      service: options.service,
      environment: options.environment,
      release: options.release,
      debug: options.debug,
      tracesSampleRate: options.tracesSampleRate,
      batchSize: options.batchSize,
      flushInterval: options.flushInterval,
    };

    // Inject runtime config so plugins can read it
    // Server-only settings stay out of the public config
    nuxt.options.runtimeConfig.logtide = {
      ...shared,
      hostname: options.hostname,
      ignorePaths: options.ignorePaths,
      trustIncomingTraceContext: options.trustIncomingTraceContext,
    };
    nuxt.options.runtimeConfig.public.logtide = { ...shared };

    // Register server plugin (Nitro hooks)
    addServerPlugin(resolve('./runtime/server-plugin'));

    // Register client plugin (Vue error handler)
    addPlugin({ src: resolve('./runtime/client-plugin'), mode: 'client' });

    // Auto-import the useLogtide() composable for manual capture
    addImports({ name: 'useLogtide', from: resolve('./runtime/composables') });
  },
}) as NuxtModule<ModuleOptions>;
