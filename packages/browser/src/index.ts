// Initialization
export {
  initLogtide,
  buildBrowserIntegrations,
  buildBrowserTransportWrapper,
  type InitLogtideExtraOptions,
} from './init';

// The React error boundary lives in `@logtide/browser/react`: exporting it
// from the root pulls a static `import ... from 'react'` into every consumer,
// and non-React apps cannot even resolve it in dev.

// Crawler detection
export { isBotUserAgent, isBotEnvironment, isBotTracingSuppressed } from './bots';

// Session
export { getSessionId, resetSessionId } from './session';

// Integrations
export { WebVitalsIntegration } from './integrations/web-vitals';
export { ClickBreadcrumbIntegration } from './integrations/click-breadcrumbs';
export { NetworkBreadcrumbIntegration } from './integrations/network-breadcrumbs';
export { FetchTracingIntegration } from './integrations/fetch-tracing';

// Transport
export { OfflineTransport, type OfflineTransportOptions } from './transport/offline-transport';

// Types
export type {
  BrowserClientOptions,
  BrowserOptions,
  ClickBreadcrumbOptions,
  NetworkBreadcrumbOptions,
  FetchTracingOptions,
} from './types';
