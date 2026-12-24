// Playwright's browsers for the suites in this folder. Every page belongs to a returning visitor, so the first
// visit welcome does not cover it. tests/node/first-visit.test.mjs covers the welcome itself.
import * as playwright from '../../node_modules/playwright/index.mjs';

function prepared(type) {
  const launch = type.launch.bind(type);
  type.launch = async options => {
    // The `args` of the suites are Chromium's.
    const browser = await launch(type.name() === 'chromium' ? options : { ...options, args: undefined });
    const newContext = browser.newContext.bind(browser), close = browser.close.bind(browser);
    browser.newContext = async contextOptions => {
      const context = await newContext(contextOptions);
      await context.addInitScript(() => { try { localStorage.setItem('weborca.welcome-seen', '1'); } catch { /* no storage on this page */ } });
      // A slice of generic PLA on a 55 °C plate opens the warnings window. slicing-warnings.mjs covers it, here it would only be in the way.
      if (process.env.APP_TEST_KEEP_WARNINGS !== '1') await context.addInitScript(() => {
        new MutationObserver(() => document.getElementById('slicing-warnings-close')?.click()).observe(document, { childList: true, subtree: true });
      });
      context.on('weberror', error => console.error('[page error]', error.error()));
      return context;
    };
    // run-all.mjs keeps the last screen of every suite beside its log.
    browser.close = async () => {
      const page = process.env.APP_TEST_LAST_SCREEN && browser.contexts().flatMap(context => context.pages()).at(-1);
      if (page) await page.screenshot({ path: process.env.APP_TEST_LAST_SCREEN, timeout: 5000 }).catch(() => {});
      return close();
    };
    return browser;
  };
  return type;
}

export const chromium = prepared(playwright.chromium);
export const firefox = prepared(playwright.firefox);
