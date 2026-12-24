// The app component and the boundary around it, with everything they use replaced by stand-ins.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';

const appDir = fileURLToPath(new URL('../../app/', import.meta.url));
let browser, script;

/** Stand-ins with behaviour. Every other import of the two components renders nothing. */
const fakes = {
  appStore: `import { create } from 'zustand';
    export const useAppStore = create(() => globalThis.app);
    globalThis.setApp = useAppStore.setState;
    export const stopAppStartup = () => calls.push('stop');`,
  orcaEngine: `export const useEngineStatus = selector => selector({ stopped: !!globalThis.engineStopped });`,
  autosave: `import { useAutosaveStatus } from './src/shell/AutosaveStatus';
    export const writeAutosave = async () => {
      calls.push('backup');
      if (globalThis.storageFull) throw new Error('the disk is full');
      useAutosaveStatus.setState({ savedAt: Date.now() });
      return true;
    };`,
  AutosaveStatus: `export * from './src/shell/AutosaveStatus';`,
  changes: `import * as changes from './src/store/changes';
    export const changesSettled = async () => { await changes.changesSettled(); calls.push('settled'); };`,
  ModalBackdrop: `export * from './src/components/ModalBackdrop';`,
  startFailed: `export * from './src/alpha/startFailed';`,
  i18n: `export const useTranslation = () => ({ t: key => key });`,
  prefs: `export const PreferencesDialog = () => null;
    export { usePrefsStore } from './src/prefs/prefsStore';`,
  prefsStore: `export const usePrefsStore = selector => selector({ display: { showSidebar: true, theme: 'dark', fontScale: 100 }, general: { autosave: false } });`,
  useMobile: `export const useMobile = () => false;`,
  firstVisit: `export const shouldShowWelcome = () => false;`,
  PlateView: `import React from 'react';
    export const PlateView = () => {
      const [broken, setBroken] = React.useState(false);
      globalThis.breakView = () => setBroken(true);
      if (broken) throw new Error('view failed', { cause: new Error('the reason') });
      return 'the 3D view';
    };`,
};

before(async () => {
  const bundle = await build({
    stdin: { contents: `import React from 'react';
      import ReactDOM from 'react-dom/client';
      import App from './src/App';
      import { AppBoundary } from './src/AppBoundary';
      import { confirmDialog } from './src/components/ModalBackdrop';
      import { afterChanges, trackChange } from './src/store/changes';
      Object.assign(globalThis, { afterChanges, trackChange });
      globalThis.ask = () => trackChange(confirmDialog({ title: 'Switch the printer?', message: 'The calibration is removed.' }));
      globalThis.mount = () => {
        const root = ReactDOM.createRoot(document.getElementById('root'));
        root.render(<React.StrictMode><AppBoundary><App /></AppBoundary></React.StrictMode>);
        return () => root.unmount();
      };`, resolveDir: appDir, loader: 'tsx' },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [{ name: 'stand-ins', setup(build) {
      build.onResolve({ filter: /^\.\.?\// }, async args => {
        // The translations are 30 MB.
        if (/\/(i18n|prefsStore)$/.test(args.path)) return { path: args.path, namespace: 'stand-in' };
        if (!/(App|AppBoundary)\.tsx$/.test(args.importer) || args.path.endsWith('.css') || args.path === './AppBoundary') return;
        const source = await readFile(args.importer, 'utf8');
        const names = [...source.matchAll(/^import (?!type)\{([^}]+)\} from '([^']+)'|^import (?!type)\{([^}]+)\} from "([^"]+)"/gm)]
          .filter(match => (match[2] ?? match[4]) === args.path)
          .flatMap(match => (match[1] ?? match[3]).split(',').map(name => name.trim()).filter(name => name && !name.startsWith('type ')));
        return { path: args.path, namespace: 'stand-in', pluginData: names };
      });
      build.onLoad({ filter: /.*/, namespace: 'stand-in' }, args => ({ resolveDir: appDir, loader: 'jsx',
        contents: fakes[path.basename(args.path)] ?? args.pluginData.map(name => `export const ${name} = () => null;`).join('\n') }));
    } }]
  });
  script = bundle.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
});
after(() => browser?.close());

async function start(viewport = { width: 800, height: 600 }, setUp = {}) {
  const page = await browser.newPage({ viewport });
  const logged = [];
  page.on('console', message => { if (message.type() === 'error') logged.push(message.text()); });
  await page.setContent('<style>body { margin: 0; overflow: hidden }</style><div id="root"></div>');
  await page.evaluate(({ engineStopped, ready }) => {
    globalThis.calls = [];
    globalThis.engineStopped = engineStopped;
    globalThis.app = { isIsolated: true, isEngineReady: ready, sessionRecovery: 'idle', sliceResult: null,
      isSlicing: false, isModelLoading: false, slicePercent: 0, sliceStatusText: '', modelFile: null,
      initApp: () => calls.push('init'), saveProjectFile: async () => { calls.push('save'); },
      cancelSlice: () => { calls.push('cancel'); setApp({ isSlicing: false }); } };
  }, { engineStopped: false, ready: true, ...setUp });
  await page.addScriptTag({ content: script });
  await page.evaluate(() => { globalThis.unmount = mount(); });
  await page.getByText('the 3D view').waitFor();
  return { page, logged };
}
const calls = page => page.evaluate(() => globalThis.calls);
const settle = page => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));

test('after a crash the engine stays, one backup is made and the project can be saved', async () => {
  const { page, logged } = await start();
  await page.evaluate(() => breakView());
  await page.getByRole('alert').waitFor();
  await settle(page);
  const seen = await calls(page);
  assert.ok(!seen.includes('stop'), `the engine must stay: ${seen}`);
  assert.deepEqual(seen.filter(call => call === 'settled' || call === 'backup'), ['settled', 'backup']);
  assert.ok(logged.some(text => text.includes('stopped after an error') && text.includes('view failed') && text.includes('the reason')),
    'the error and its cause are logged');
  await page.getByRole('button', { name: 'Save project' }).click();
  assert.ok((await calls(page)).includes('save'));
  assert.equal(await page.getByRole('button', { name: 'Reload' }).count(), 1);
  await page.close();
});

test('a crash answers the question on screen and later ones with no, so the backup and saving do not wait for them', async () => {
  const { page } = await start();
  await page.evaluate(() => { globalThis.answers = []; void ask().then(answer => answers.push(answer)); });
  await page.getByTestId('confirm-dialog').waitFor();
  await page.evaluate(() => breakView());
  await page.getByRole('alert').waitFor();
  await page.evaluate(() => { void ask().then(answer => answers.push(answer)); });
  await settle(page);
  assert.deepEqual(await page.evaluate(() => answers), [false, false]);
  assert.deepEqual((await calls(page)).filter(call => call === 'settled' || call === 'backup'), ['settled', 'backup']);
  await page.close();
});

test('a page without the stores shows up when the crash page fails too, and the backup is still made', async () => {
  const { page } = await start();
  await page.evaluate(() => {
    Object.defineProperty(app, 'isEngineReady', { get() { throw new Error('broken store'); } });
    breakView();
  });
  await page.getByRole('alert').waitFor({ timeout: 2000 });
  assert.match(await page.getByRole('alert').innerText(), /^WebOrca stopped because of an error\. Reload the page to continue\.\s+Reload$/);
  await settle(page);
  const seen = await calls(page);
  assert.ok(seen.includes('backup') && !seen.includes('stop'), `${seen}`);
  await page.close();
});

test('a crash cancels the slice that runs and the one that waits for a change', async () => {
  const { page } = await start();
  await page.evaluate(() => {
    setApp({ isSlicing: true });
    void ask();
    void afterChanges(() => { calls.push('start'); setApp({ isSlicing: true }); });
  });
  await page.getByTestId('confirm-dialog').waitFor();
  await page.evaluate(() => breakView());
  await page.getByRole('alert').waitFor();
  await settle(page);
  assert.deepEqual((await calls(page)).filter(call => /start|cancel/.test(call)), ['cancel', 'start', 'cancel']);
  await page.close();
});

test('a change that does not end is reported after a while, and the project can be saved once it has ended', async () => {
  const { page } = await start();
  await page.clock.install();
  await page.evaluate(() => { void trackChange(new Promise(resolve => { globalThis.end = resolve; })); breakView(); });
  const alert = page.getByRole('alert');
  await alert.getByText('Auto saving...').waitFor();
  await alert.getByRole('button', { name: 'Save project' }).click();
  await alert.getByRole('button', { name: 'Saving' }).waitFor();
  await page.clock.runFor(10_000);
  await alert.getByText('Wait for the current operation to finish.').waitFor({ timeout: 2000 });
  await alert.getByText('There is no automatic backup of this project.').waitFor();
  assert.deepEqual((await calls(page)).filter(call => call !== 'init'), [], 'half a change must not be saved');
  await page.evaluate(() => end());
  await page.clock.runFor(100);
  await alert.getByText('Your project was last backed up at').waitFor();
  await alert.getByRole('button', { name: 'Save project' }).click();
  await page.clock.runFor(100);
  assert.ok((await calls(page)).includes('save'));
  await page.close();
});

test('the crash page says how its own backup went, also with automatic backups turned off', async () => {
  for (const [storageFull, text] of [[false, 'Your project was last backed up at'], [true, 'There is no automatic backup of this project.']]) {
    const { page } = await start();
    await page.evaluate(storageFull => { Object.assign(globalThis, { storageFull }); breakView(); }, storageFull);
    await page.getByRole('alert').getByText(text).waitFor({ timeout: 2000 });
    await page.close();
  }
});

test('an ordinary unmount still stops the engine, also after a crash in an earlier start', async () => {
  const { page } = await start();
  await page.evaluate(() => breakView());
  await page.getByRole('alert').waitFor();
  await page.evaluate(() => { unmount(); globalThis.unmount = mount(); });
  await page.getByText('the 3D view').waitFor();
  assert.ok(!(await calls(page)).includes('stop'));
  await page.evaluate(() => unmount());
  await settle(page);
  assert.ok((await calls(page)).includes('stop'));
  await page.close();
});

test('saving is not offered once the engine is gone', async () => {
  for (const setUp of [{ engineStopped: true }, { ready: false }]) {
    const { page } = await start(undefined, setUp);
    await page.evaluate(() => breakView());
    await page.getByRole('button', { name: 'Reload' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Save project' }).count(), 0, JSON.stringify(setUp));
    await page.close();
  }
});

test('the crash page scrolls on a short screen with large text', async () => {
  const { page } = await start({ width: 320, height: 120 });
  await page.addStyleTag({ content: 'body { font-size: 24px } button { font-size: 24px }' });
  await page.evaluate(() => breakView());
  await page.getByRole('alert').waitFor();
  const box = await page.getByRole('alert').evaluate(element => {
    const text = element.querySelector('p').getBoundingClientRect().top;
    element.scrollTop = element.scrollHeight;
    const reload = [...element.querySelectorAll('button')].at(-1).getBoundingClientRect();
    return { text, reload: reload.bottom, height: innerHeight, scrolled: element.scrollTop };
  });
  assert.ok(box.text >= 0, `the text must start on screen, at ${box.text}`);
  assert.ok(box.scrolled > 0 && box.reload <= box.height, `Reload must be reachable by scrolling, ends at ${box.reload}`);
  await page.close();
});
