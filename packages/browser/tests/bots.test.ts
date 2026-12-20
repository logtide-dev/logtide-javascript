import { describe, it, expect, afterEach } from 'vitest';
import {
  isBotUserAgent,
  isBotEnvironment,
  isBotTracingSuppressed,
  setBotTracingSuppressed,
} from '../src/bots';

const BOTS = [
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/W.X.Y.Z Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (compatible; Google-InspectionTool/1.0)',
  'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  'AdsBot-Google (+http://www.google.com/adsbot.html)',
  'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)',
  'DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)',
  'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse',
  'Mozilla/5.0 (compatible; SomeNewThing/1.0; +https://x.example/bot)',
  'MyCrawler/2.1',
];

const HUMANS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 13; Cubot X50) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:121.0) Gecko/20100101 Firefox/121.0',
];

describe('isBotUserAgent', () => {
  it.each(BOTS)('detects %s', (ua) => {
    expect(isBotUserAgent(ua)).toBe(true);
  });

  it.each(HUMANS)('lets %s through', (ua) => {
    expect(isBotUserAgent(ua)).toBe(false);
  });

  it('handles missing values', () => {
    expect(isBotUserAgent(undefined)).toBe(false);
    expect(isBotUserAgent(null)).toBe(false);
    expect(isBotUserAgent('')).toBe(false);
  });
});

describe('isBotEnvironment', () => {
  it('is true for navigator.webdriver, whatever the user agent', () => {
    expect(isBotEnvironment({ userAgent: HUMANS[0], webdriver: true })).toBe(true);
  });

  it('checks the given navigator-like object', () => {
    expect(isBotEnvironment({ userAgent: BOTS[0] })).toBe(true);
    expect(isBotEnvironment({ userAgent: HUMANS[0], webdriver: false })).toBe(false);
  });

  it('reads the global navigator by default', () => {
    expect(typeof isBotEnvironment()).toBe('boolean');
  });
});

describe('suppression state', () => {
  afterEach(() => setBotTracingSuppressed(false));
  it('is off until initLogtide sets it', () => {
    expect(isBotTracingSuppressed()).toBe(false);
    setBotTracingSuppressed(true);
    expect(isBotTracingSuppressed()).toBe(true);
  });
});
