import type { Integration, Transport } from '@logtide/types';
import { hub, GlobalErrorIntegration, resolveDSN } from '@logtide/core';
import {
  getSessionId,
  WebVitalsIntegration,
  ClickBreadcrumbIntegration,
  NetworkBreadcrumbIntegration,
  OfflineTransport,
} from '@logtide/browser';
import type { ClickBreadcrumbOptions, NetworkBreadcrumbOptions } from '@logtide/browser';
import { defineNuxtPlugin, useRuntimeConfig } from '#app';


/**
 * Nuxt turns every unset option of the module config into an empty string
 * (`tracesSampleRate: ""`, `debug: ""`), which would read as a sample rate of 0.
 * Drop empty strings and values of the wrong type.
 */
function cleanConfig<T extends Record<string, unknown>>(config: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (value === '' || value === null) continue;
    out[key] = value;
  }
  for (const key of ['tracesSampleRate', 'batchSize', 'flushInterval']) {
    if (key in out && typeof out[key] !== 'number') delete out[key];
  }
  if ('debug' in out && typeof out.debug !== 'boolean') delete out.debug;
  return out as T;
}

/**
 * Nuxt client plugin — captures Vue errors and navigation breadcrumbs.
 */
export default defineNuxtPlugin((nuxtApp) => {
  const config = cleanConfig((useRuntimeConfig().public.logtide ?? {}) as Record<string, unknown>) as {
    dsn?: string;
    apiUrl?: string;
    apiKey?: string;
    service?: string;
    environment?: string;
    release?: string;
    debug?: boolean;
    tracesSampleRate?: number;
    browser?: {
      webVitals?: boolean;
      webVitalsSampleRate?: number;
      clickBreadcrumbs?: boolean | ClickBreadcrumbOptions;
      networkBreadcrumbs?: boolean | NetworkBreadcrumbOptions;
    };
  };

  if (!config?.dsn && !config?.apiUrl) return;

  const dsnSource = { dsn: config.dsn, apiUrl: config.apiUrl, apiKey: config.apiKey };
  const browserOpts = config.browser ?? {};
  const browserIntegrations: Integration[] = [];
  const apiUrl = resolveDSN(dsnSource).apiUrl;

  if (browserOpts.webVitals) {
    browserIntegrations.push(
      new WebVitalsIntegration({
        sampleRate: browserOpts.webVitalsSampleRate,
      }),
    );
  }

  if (browserOpts.clickBreadcrumbs !== false) {
    const clickOpts = typeof browserOpts.clickBreadcrumbs === 'object'
      ? browserOpts.clickBreadcrumbs
      : undefined;
    browserIntegrations.push(new ClickBreadcrumbIntegration(clickOpts));
  }

  if (browserOpts.networkBreadcrumbs !== false) {
    const netOpts = typeof browserOpts.networkBreadcrumbs === 'object'
      ? browserOpts.networkBreadcrumbs
      : {};
    browserIntegrations.push(
      new NetworkBreadcrumbIntegration({ ...netOpts, apiUrl }),
    );
  }

  const offlineResilience = (browserOpts as any).offlineResilience !== false;
  const transportWrapper = offlineResilience
    ? (inner: Transport) => new OfflineTransport({
        inner,
        beaconUrl: `${apiUrl}/api/v1/ingest`,
        apiKey: resolveDSN(dsnSource).apiKey,
        debug: config.debug,
      })
    : undefined;

  hub.init({
    dsn: config.dsn,
    apiUrl: config.apiUrl,
    apiKey: config.apiKey,
    service: config.service ?? 'nuxt',
    environment: config.environment,
    release: config.release,
    debug: config.debug,
    tracesSampleRate: config.tracesSampleRate,
    transportWrapper,
    integrations: [
      new GlobalErrorIntegration(),
      ...browserIntegrations,
    ],
  });

  hub.getScope().setSessionId(getSessionId());

  // Capture Vue errors
  nuxtApp.vueApp.config.errorHandler = (error, instance, info) => {
    hub.captureError(error, {
      mechanism: 'vue.errorHandler',
      componentInfo: info,
    });
  };

  // Track client-side navigation as breadcrumbs
  nuxtApp.hook('page:start', () => {
    hub.addBreadcrumb({
      type: 'navigation',
      category: 'navigation',
      message: 'Page navigation started',
      timestamp: Date.now(),
    });
  });

  nuxtApp.hook('page:finish', () => {
    hub.addBreadcrumb({
      type: 'navigation',
      category: 'navigation',
      message: `Navigated to ${window.location.pathname}`,
      timestamp: Date.now(),
      data: { url: window.location.href },
    });
  });
});
