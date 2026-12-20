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
