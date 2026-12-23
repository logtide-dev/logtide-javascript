import type { FastifyRequest, FastifyReply, FastifyPluginCallback } from 'fastify';
import type { LogTideClient } from '../index.js';
import fp from 'fastify-plugin';
import { resolveInboundTraceId } from './trace-context.js';

export interface FastifyMiddlewareOptions {
  client: LogTideClient;
  serviceName: string;
  logRequests?: boolean;
  logResponses?: boolean;
  logErrors?: boolean;
  includeHeaders?: boolean;
  includeBody?: boolean;
  skipPaths?: string[];
  skipHealthCheck?: boolean;
}

const logTidePlugin: FastifyPluginCallback<FastifyMiddlewareOptions> = (
  fastify,
  options,
  done,
) => {
  const {
    client,
    serviceName,
    logRequests = true,
    logResponses = true,
    logErrors = true,
    includeHeaders = false,
    includeBody = false,
    skipPaths = [],
    skipHealthCheck = true,
  } = options;

  // each request's own trace: never left behind on the client
  const traces = new WeakMap<FastifyRequest, { traceId: string | null }>();
  const inRequest = <T>(request: FastifyRequest, fn: () => T): T => {
    let trace = traces.get(request);
    if (!trace) traces.set(request, (trace = { traceId: client.getTraceId() }));
    return client.runInRequest(trace, fn);
  };

  // Request hook - log incoming requests
  const onRequest = (request: FastifyRequest) => {
    // Skip paths
    if (skipHealthCheck && (request.url === '/health' || request.url === '/healthz')) {
      return;
    }

    if (skipPaths.includes(request.url)) {
      return;
    }

    // Trace ID from traceparent, then X-Trace-ID
    const traceId = resolveInboundTraceId(request.headers);

    if (traceId) {
      client.setTraceId(traceId);
    }

    // Store start time for duration calculation
    (request as any).startTime = Date.now();

    if (logRequests) {
      const metadata: Record<string, unknown> = {
        method: request.method,
        path: request.url,
        query: request.query,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
      };

      if (includeHeaders) {
        metadata.headers = request.headers;
      }

      if (includeBody && request.body) {
        metadata.body = request.body;
      }

      client.info(serviceName, `${request.method} ${request.url}`, metadata);
    }
  };

  // hooks with `done`, so that what follows runs inside the request's context
  fastify.addHook('onRequest', (request, _reply, done) => {
    inRequest(request, () => {
      onRequest(request);
      done();
    });
  });
  // and again after the body has been read, which loses the context
  fastify.addHook('preHandler', (request, _reply, done) => {
    inRequest(request, () => done());
  });

  // Response hook - log responses
  fastify.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    if (skipHealthCheck && (request.url === '/health' || request.url === '/healthz')) {
      return;
    }

    if (skipPaths.includes(request.url)) {
      return;
    }

    if (logResponses) {
      const startTime = (request as any).startTime || Date.now();
      const duration = Date.now() - startTime;

      const level = reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'warn' : 'info';

      const metadata: Record<string, unknown> = {
        method: request.method,
        path: request.url,
        statusCode: reply.statusCode,
        duration_ms: duration,
      };

      if (includeHeaders) {
        metadata.responseHeaders = reply.getHeaders();
      }

      inRequest(request, () =>
        client.log({
          service: serviceName,
          level,
          message: `${request.method} ${request.url} ${reply.statusCode} (${duration}ms)`,
          metadata,
        }),
      );
    }
  });

  // Error hook - log errors
  fastify.addHook('onError', async (request: FastifyRequest, _reply: FastifyReply, error: Error) => {
    if (logErrors) {
      inRequest(request, () => client.error(serviceName, `Request error: ${error.message}`, error));
    }
  });

  done();
};

export const logTideFastifyPlugin = fp(logTidePlugin, {
  fastify: '>=4.0.0',
  name: '@logtide/fastify-plugin',
});

export default logTideFastifyPlugin;
