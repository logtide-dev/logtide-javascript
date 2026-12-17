import { registerLogtide, captureRequestError } from '@logtide/nextjs/server';

export async function register() {
  const dsn = process.env.LOGTIDE_DSN ?? 'http://lp_testkey@127.0.0.1:9100';

  await registerLogtide({
    dsn,
    service: 'test-nextjs',
    environment: 'test',
    batchSize: 1,
    flushInterval: 500,
    // export the request spans Next.js itself produces
    tracing: true,
  });
}

export const onRequestError = captureRequestError;
