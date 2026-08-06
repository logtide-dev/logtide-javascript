/**
 * React-only entry point (`@logtide/browser/react`).
 *
 * Kept OUT of the package root on purpose: a static `import React from 'react'`
 * in the root entry made every non-React consumer fail to resolve 'react' —
 * bundler dev servers do not tree-shake the unused export away the way a
 * production build does, so a Svelte/Vue/vanilla app broke on import.
 */
export { LogtideErrorBoundary } from './error-boundary';
