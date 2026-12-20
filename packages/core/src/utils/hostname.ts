interface ProcessLike {
  versions?: { node?: string };
  env?: Record<string, string | undefined>;
  getBuiltinModule?: (id: string) => unknown;
}

/**
 * Host name of the machine the SDK runs on, for Node-like runtimes only.
 *
 * `node:os` is never imported statically: core is also bundled for browsers and
 * edge runtimes, where that import would break the build. `process.getBuiltinModule`
 * (Node 20.16+, 22.3+) reads it at runtime instead; older Nodes fall back to the
 * `HOSTNAME` / `COMPUTERNAME` environment variables. Browsers and edge runtimes
 * have neither and get undefined.
 */
export function detectHostname(): string | undefined {
  try {
    const proc = (globalThis as { process?: ProcessLike }).process;
    if (!proc?.versions?.node) return undefined;

    const getBuiltin = proc.getBuiltinModule;
    if (typeof getBuiltin === 'function') {
      const os = getBuiltin.call(proc, 'node:os') as { hostname?: () => string } | undefined;
      const name = os?.hostname?.();
      if (name) return name;
    }

    const env = proc.env ?? {};
    return env.HOSTNAME || env.COMPUTERNAME || undefined;
  } catch {
    return undefined;
  }
}
