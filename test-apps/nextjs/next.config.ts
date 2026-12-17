import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: ['@logtide/core', '@logtide/nextjs', '@logtide/opentelemetry', '@opentelemetry/api'],
};

export default nextConfig;
