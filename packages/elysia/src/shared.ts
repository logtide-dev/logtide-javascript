import type { ClientOptions } from '@logtide/types';
import type { Scope, SpanEvent } from '@logtide/core';
import { hub, ConsoleIntegration, GlobalErrorIntegration } from '@logtide/core';

export interface LogtideElysiaOptions extends ClientOptions {}

export function initializeLogtideElysia(options: LogtideElysiaOptions) {
  hub.init({
    service: 'elysia',
    ...options,
    integrations: [
      new ConsoleIntegration(),
      new GlobalErrorIntegration(),
      ...(options.integrations ?? []),
    ],
  });
}

export function breadcrumbsToEvents(scope: Scope): SpanEvent[] {
  return scope.getBreadcrumbs().map((breadcrumb) => ({
    name: breadcrumb.message,
    timestamp: breadcrumb.timestamp,
    attributes: {
      'breadcrumb.type': breadcrumb.type,
      ...(breadcrumb.category ? { 'breadcrumb.category': breadcrumb.category } : {}),
      ...(breadcrumb.level ? { 'breadcrumb.level': breadcrumb.level } : {}),
      ...Object.fromEntries(
        Object.entries(breadcrumb.data ?? {}).map(([key, value]) => [`data.${key}`, String(value)])
      ),
    },
  }));
}
