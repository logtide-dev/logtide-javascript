import { isBotUserAgent } from '@logtide/core';

// The pure user-agent detector lives in @logtide/core; re-exported so existing imports keep working.
export { isBotUserAgent };

/**
 * True when the current browser is a known crawler or renderer, or is driven by
 * automation (`navigator.webdriver`). Pass a navigator-like object to check
 * another environment; the default is the global `navigator`.
 */
export function isBotEnvironment(
  nav: { userAgent?: string; webdriver?: boolean } | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): boolean {
  if (!nav) return false;
  try {
    return nav.webdriver === true || isBotUserAgent(nav.userAgent);
  } catch {
    return false;
  }
}

let suppressed = false;

/** Called by `initLogtide`; wrappers read the verdict with `isBotTracingSuppressed`. */
export function setBotTracingSuppressed(value: boolean): void {
  suppressed = value;
}

/**
 * True after `initLogtide` found a bot and `browser.ignoreBots` is not false:
 * span creation and trace-header propagation must stay off. For framework
 * wrappers that create spans of their own (the Angular interceptor does).
 */
export function isBotTracingSuppressed(): boolean {
  return suppressed;
}
