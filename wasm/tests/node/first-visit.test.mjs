import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';

const result = await build({
  entryPoints: [new URL('../../app/src/welcome/firstVisit.ts', import.meta.url).pathname],
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const { shouldShowWelcome, recordWelcomeSeen } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

test('welcome is only offered to visitors without previous activity', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  try {
    assert.equal(shouldShowWelcome(), true);
    // Unrelated origin storage must not count as a WebOrca visit.
    storage.set('unrelated', '1');
    assert.equal(shouldShowWelcome(), true);
    for (const key of ['orca.wizard', 'orca.wizard-dismissed', 'orcaslicer_preferences_v1', 'orca.lastSetup', 'orca_recent_files']) {
      storage.set(key, '{}');
      assert.equal(shouldShowWelcome(), false, key);
      storage.delete(key);
    }
    recordWelcomeSeen();
    assert.equal(shouldShowWelcome(), false, 'viewing the welcome suppresses it across visits and deployments');
  } finally {
    delete globalThis.localStorage;
  }
});

test('missing or blocked storage cannot interrupt the welcome flow', () => {
  assert.equal(shouldShowWelcome(), false);
  assert.doesNotThrow(recordWelcomeSeen);
  globalThis.localStorage = {
    getItem() { throw new Error('Storage blocked'); },
    setItem() { throw new Error('Storage blocked'); },
  };
  try {
    assert.equal(shouldShowWelcome(), false);
    assert.doesNotThrow(recordWelcomeSeen);
  } finally {
    delete globalThis.localStorage;
  }
});

test('welcome fits desktop and mobile, yields to setup, and supports keyboard dismissal', async () => {
  const resolveDir = new URL('../../app/', import.meta.url).pathname;
  const bundle = await build({
    stdin: { contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { WelcomeDialog } from './src/welcome/WelcomeDialog';
      import { useWizardStore } from './src/wizard/wizardStore';
      import './src/design/tokens.css';
      import './src/design/components.css';
      window.setWizardOpen = open => useWizardStore.getState().setOpen(open);
      function Harness() {
        const [open, setOpen] = useState(true);
        return open && <WelcomeDialog onClose={() => setOpen(false)} />;
      }
      createRoot(document.getElementById('root')).render(<Harness />);
    `, loader: 'tsx', resolveDir },
    bundle: true, write: false, outdir: '/virtual', platform: 'browser', format: 'iife',
    plugins: [{ name: 'welcome-translation', setup(b) {
      b.onResolve({ filter: /\/i18n$/ }, () => ({ path: 'i18n', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const useTranslation = () => ({ t: key => key });' }));
    } }],
  });
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 667 }]) {
      const page = await browser.newPage({ viewport });
      await page.setContent('<style>*{box-sizing:border-box}body{margin:0}</style><div id="root"></div>');
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.css')).text });
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
      const welcome = page.getByRole('dialog', { name: 'Welcome to WebOrca' });
      await welcome.waitFor();
      await page.locator('.welcome-dialog').evaluate(async dialog => {
        await Promise.all(dialog.getAnimations().map(animation => animation.finished));
      });
      assert.equal(await page.locator('#welcome-continue').evaluate(button => document.activeElement === button), true);
      const bounds = await page.locator('.welcome-dialog').boundingBox();
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height, JSON.stringify({ viewport, bounds }));
      assert.equal(await page.locator('.welcome-dialog').evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth), true);
      await page.evaluate(() => window.setWizardOpen(true));
      await welcome.waitFor({ state: 'detached' });
      await page.evaluate(() => window.setWizardOpen(false));
      await welcome.waitFor();
      await page.keyboard.press('Escape');
      await welcome.waitFor({ state: 'detached' });
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
