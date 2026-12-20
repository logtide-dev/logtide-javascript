/**
 * Crawlers, prerenderers and headless browsers.
 *
 * Their renderers often have a deterministic `crypto.getRandomValues` (the
 * Googlebot renderer is the known case), so "random" trace ids repeat and one
 * trace id ends up reused for weeks. Tracing is switched off for them; error
 * capture is not.
 */
const BOT_USER_AGENT = new RegExp(
  [
    // Google: search crawlers, the smartphone renderer, inspection, ads, and the unversioned renderer UA
    'Googlebot', 'Google-InspectionTool', 'GoogleOther', 'Storebot-Google', 'AdsBot-Google',
    'Mediapartners-Google', 'APIs-Google', 'FeedFetcher-Google', 'Google-Read-Aloud', 'Google-Site-Verification',
    'Nexus 5X Build/MMB29P', 'Chrome/W\\.X\\.Y\\.Z',
    // Other search engines
    'bingbot', 'BingPreview', 'adidxbot', 'msnbot', 'YandexBot', 'YandexMobileBot', 'YandexImages',
    'DuckDuckBot', 'DuckDuckGo-Favicons-Bot', 'Baiduspider', 'Sogou', 'Exabot', 'Applebot', 'PetalBot',
    'SeznamBot', 'Qwantify', 'coccocbot',
    // Link previews and social crawlers
    'facebookexternalhit', 'facebot', 'Twitterbot', 'LinkedInBot', 'Slackbot', 'TelegramBot',
    'WhatsApp', 'Discordbot', 'Pinterestbot', 'redditbot',
    // SEO tools
    'SemrushBot', 'AhrefsBot', 'MJ12bot', 'DotBot', 'Screaming Frog',
    // Performance and uptime checkers
    'Chrome-Lighthouse', 'Lighthouse', 'PageSpeed', 'Speed Insights', 'GTmetrix', 'Pingdom', 'PTST/',
    // Headless and prerender browsers
    'HeadlessChrome', 'PhantomJS', 'Prerender', 'SlimerJS',
    // Generic
    '\\bbot\\b', '[-_a-z]bot/', 'crawler', 'spider',
  ].join('|'),
  'i',
);

/** True when a `User-Agent` string belongs to a known crawler, renderer or headless browser. */
export function isBotUserAgent(userAgent: string | null | undefined): boolean {
  return typeof userAgent === 'string' && userAgent !== '' && BOT_USER_AGENT.test(userAgent);
}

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
