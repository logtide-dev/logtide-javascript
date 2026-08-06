/**
 * SDK identity stamped on every entry as `metadata.sdk` (spec 003 §3).
 * SDK_VERSION is rewritten by scripts/version.mjs on every release bump —
 * do not edit it by hand: it drifted to 0.8.0 for three releases exactly
 * that way, stamping the wrong version on every log entry.
 */
export const SDK_NAME = 'logtide-javascript';
export const SDK_VERSION = '0.12.0';
