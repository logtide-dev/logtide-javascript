import type { ClientOptions } from '@logtide/types';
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
