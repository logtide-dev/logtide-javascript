import { describe, it, expect, vi } from 'vitest';

// Nuxt module tests are limited since the full Nuxt runtime isn't available.
// We test the module definition structure and exported API.

describe('@logtide/nuxt module', () => {
  it('should export a default module', async () => {
    const mod = await import('../src/module');
    expect(mod.default).toBeDefined();
  });

  it('should have correct meta via getMeta()', async () => {
    const mod = await import('../src/module');
    const module = mod.default;
    // @nuxt/kit v3.21+ exposes meta via getMeta() async method
    const meta = await (module as any).getMeta();
    expect(meta.name).toBe('@logtide/nuxt');
    expect(meta.configKey).toBe('logtide');
  });

  it('should have getOptions helper', async () => {
    const mod = await import('../src/module');
    const module = mod.default;
    // defineNuxtModule attaches getOptions to the returned function
    expect(typeof (module as any).getOptions).toBe('function');
  });

  it('should export ModuleOptions type', async () => {
    const mod = await import('../src/module');
    // Type-only check — if this compiles, the type exists
    const opts: import('../src/module').ModuleOptions = {
      dsn: 'https://lp_key@api.logtide.dev/proj',
      service: 'test',
    };
    expect(opts.dsn).toBeDefined();
    expect(opts.service).toBeDefined();
  });
});

describe('@logtide/nuxt module setup', () => {
  it('registers the client plugin for the client only and the server plugin for Nitro', async () => {
    vi.resetModules();
    const calls: Record<string, unknown[]> = { addPlugin: [], addServerPlugin: [], addImports: [] };
    vi.doMock('@nuxt/kit', () => ({
      defineNuxtModule: (def: any) => def,
      createResolver: () => ({ resolve: (p: string) => `/pkg/dist/${p.replace('./', '')}` }),
      addPlugin: (p: unknown) => calls.addPlugin.push(p),
      addServerPlugin: (p: unknown) => calls.addServerPlugin.push(p),
      addImports: (p: unknown) => calls.addImports.push(p),
    }));
    const mod = (await import('../src/module')).default as any;
    const nuxt = { options: { runtimeConfig: { public: {} } } };
    mod.setup({ dsn: 'https://lp_k@h', service: 's' }, nuxt);
    expect(calls.addServerPlugin).toEqual(['/pkg/dist/runtime/server-plugin']);
    expect(calls.addPlugin).toEqual([{ src: '/pkg/dist/runtime/client-plugin', mode: 'client' }]);
    vi.doUnmock('@nuxt/kit');
  });
});
