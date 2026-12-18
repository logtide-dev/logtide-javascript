export default defineNuxtConfig({
  // The real module, from the workspace build (dist/module.js and dist/runtime/*)
  modules: ['@logtide/nuxt'],
  logtide: {
    dsn: process.env.LOGTIDE_DSN ?? 'http://lp_testkey@127.0.0.1:9102',
    service: 'test-nuxt',
    environment: 'test',
    batchSize: 1,
    flushInterval: 500,
  },
  devtools: { enabled: false },
});
