import type { ClientOptions } from '@logtide/types';
import type { ServerSpanOptions } from '@logtide/core';
import { hub, ConsoleIntegration, GlobalErrorIntegration } from '@logtide/core';

export interface LogtideElysiaOptions extends ClientOptions, ServerSpanOptions {}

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
