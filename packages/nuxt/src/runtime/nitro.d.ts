// Nitro provides this module when it bundles the server; it is not a dependency of this package
declare module 'nitropack/runtime' {
  export function defineNitroPlugin(plugin: (nitroApp: any) => void): unknown;
  export function useRuntimeConfig(): Record<string, unknown>;
}
