#!/usr/bin/env node
/**
 * Browser checks of project recovery with real IndexedDB, Web Locks and workers: several tabs, a killed tab,
 * full and blocked browser storage, and an engine worker that dies. Each check starts in a clean profile.
 * RECOVERY_CHECK=<text> runs only the checks whose name contains it.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from './lib/browser.mjs';
import { startServer, stopServer } from './lib/dist.mjs';
import { selectAddedPrinter } from './lib/printer.mjs';

const PORT = Number(process.env.PORT || 5294);
const URL = `http://127.0.0.1:${PORT}`;
const data = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../tests/data');
const cube = path.join(data, '20mm_cube.obj');
const bar = path.join(data, '2x20x10.obj');

/** Opens the app in a new tab. `page.dialogs` collects the browser's own dialogs, such as the question before leaving. */
async function open(context) {
  const page = await context.newPage();
  page.dialogs = [];
  page.on('dialog', async (dialog) => { page.dialogs.push(dialog.type()); await dialog.accept().catch(() => {}); });
  page.on('pageerror', (err) => console.error('[pageerror]', err.message));
  await page.goto(URL);
  await ready(page);
  return page;
}
async function ready(page) {
  await page.waitForFunction(() => window.__appStore?.getState().isEngineReady, null, { timeout: 90000 });
  const welcome = page.locator('#welcome-continue');
  if (await welcome.isVisible()) await welcome.click();
}
async function importModel(page, file) {
  const count = await page.evaluate(() => window.__plateStore.getState().objects.length);
  await page.setInputFiles('#model-file', file);
  await page.waitForFunction((n) => window.__plateStore.getState().objects.length > n && !window.__appStore.getState().isModelLoading, count, { timeout: 60000 });
}
const objects = (page) => page.evaluate(() => window.__plateStore.getState().objects.map((object) => object.name));
/** How many objects each backed up project has, newest first, read past the app. */
const backups = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open('orca_autosave_db');
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const all = db.transaction('autosave').objectStore('autosave').getAll();
    all.onsuccess = () => { db.close(); resolve(all.result.sort((a, b) => b.savedAt - a.savedAt).map((record) => record.objects)); };
  };
}));
async function waitForBackups(page, expected) {
  const deadline = Date.now() + 20000;
  let found;
  do {
    found = (await backups(page)).sort();
    if (JSON.stringify(found) === JSON.stringify(expected)) return;
    await page.waitForTimeout(100);
  } while (Date.now() < deadline);
  assert.deepEqual(found, expected);
}
const offer = (page) => page.locator('#recovery-dialog');
async function restore(page) {
  await offer(page).waitFor({ timeout: 10000 });
  await page.click('#recovery-restore');
  await offer(page).waitFor({ state: 'detached', timeout: 60000 });
}
/** A new tab gets no offer. The lookup waits half a second for tabs that are just closing. */
async function expectNoOffer(page) {
  await page.waitForTimeout(1500);
  assert.equal(await offer(page).count(), 0);
}

const checks = {
  async 'two tabs keep their own backups'(context) {
    const [a, b] = [await open(context), await open(context)];
    await importModel(a, cube);
    await importModel(b, bar);
    await importModel(b, bar);
    await waitForBackups(b, [1, 2]);
    const c = await open(context);
    await expectNoOffer(c);

    await a.bringToFront();
    const download = a.waitForEvent('download');
    await a.keyboard.press('Control+s');
    await download;
    await waitForBackups(b, [2]);

    await b.close();
    await c.reload();
    await ready(c);
    await restore(c);
    assert.equal((await objects(c)).length, 2, "B's project survived the save in A");
  },

  async 'every closed session is offered and only an answer closes the offer'(context) {
    for (const file of [cube, bar]) {
      const page = await open(context);
      if (await offer(page).count()) assert.fail('offered while the other tab is open');
      await importModel(page, file);
      if (file === bar) await importModel(page, bar);
      await waitForBackups(page, file === cube ? [1] : [1, 2]);
    }
    const [first, second] = context.pages();
    const page = await context.newPage();
    await Promise.all([first.close(), second.close()]);
    await page.goto(URL);
    await ready(page);
    await offer(page).waitFor({ timeout: 10000 });
    const offered = (await offer(page).locator('label').allInnerTexts()).map((text) => Number(text.match(/(\d) objects?$/)[1]));
    assert.deepEqual(offered, await backups(page), 'newest first');
    assert.match(await offer(page).innerText(), /20mm_cube\.obj/);
    await page.keyboard.press('Escape');
    await page.mouse.click(5, 300);
    await page.waitForTimeout(300);
    assert.equal(await offer(page).count(), 1, 'Escape and a click outside change nothing');
    await offer(page).locator('label').nth(1).click();
    await restore(page);
    assert.equal((await objects(page)).length, offered[1]);

    // The one that was not chosen waits for the next start. Discard removes it.
    const next = await open(context);
    await offer(next).waitFor({ timeout: 10000 });
    assert.match(await offer(next).innerText(), new RegExp(`The project contains ${offered[0]} object`));
    await next.click('#recovery-discard');
    await offer(next).waitFor({ state: 'detached' });
    assert.equal((await backups(next)).length, 1);
  },

  async 'Restore asks before it replaces a project that is already open'(context) {
    const page = await open(context);
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    await page.reload();
    await ready(page);
    // The lookup of the backups can take longer than the first import.
    await offer(page).waitFor({ timeout: 10000 });
    await importModel(page, bar);
    const question = page.locator('[data-testid="confirm-dialog"]');
    await page.click('#recovery-restore');
    await question.waitFor();
    await page.click('[data-testid="confirm-cancel"]');
    await question.waitFor({ state: 'detached' });
    assert.deepEqual([await objects(page), await offer(page).count()], [['2x20x10.obj'], 1]);
    await page.click('#recovery-restore');
    await page.click('[data-testid="confirm-ok"]');
    await offer(page).waitFor({ state: 'detached', timeout: 60000 });
    assert.deepEqual([await objects(page), await backups(page)], [['20mm_cube.obj'], [1]]);
  },

  async 'a backup that cannot be restored can wait until the next start'(context) {
    const page = await open(context);
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    await page.reload();
    await ready(page);
    await offer(page).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#recovery-later').count(), 0);
    await page.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('orca_autosave_db');
      request.onsuccess = () => {
        const tx = request.result.transaction('autosave', 'readwrite');
        tx.objectStore('autosave').openCursor().onsuccess = ({ target: { result: cursor } }) => cursor.update({ ...cursor.value, bytes: new Blob(['damaged']) });
        tx.oncomplete = () => { request.result.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    }));
    await page.click('#recovery-restore');
    await offer(page).locator('[role="alert"]').waitFor();
    await page.click('#recovery-later');
    await offer(page).waitFor({ state: 'detached' });
    // The new project has a backup of its own, and the next start offers both.
    await importModel(page, bar);
    await importModel(page, bar);
    await waitForBackups(page, [1, 2]);
    await page.reload();
    await offer(page).locator('label').nth(1).waitFor({ timeout: 10000 });
    assert.match(await offer(page).locator('label').nth(1).innerText(), /20mm_cube\.obj/);
  },

  async 'a killed tab is recovered'(context) {
    const page = await open(context);
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    const crashed = page.waitForEvent('crash');
    void (await context.newCDPSession(page)).send('Page.crash').catch(() => {});
    await crashed;
    const next = await open(context);
    await restore(next);
    assert.deepEqual(await objects(next), ['20mm_cube.obj']);
  },

  async 'leaving asks until the last edit is backed up'(context) {
    const page = await open(context);
    await selectAddedPrinter(page, 'Voron');
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    await page.waitForTimeout(4000);
    await page.locator('#tab-prepare').click(); // browsers only ask after the user touched the page
    await page.evaluate(() => window.__appStore.getState().applyOptionChange('notes', 'last edit', 'print'));
    await page.reload();
    assert.deepEqual(page.dialogs.splice(0), ['beforeunload']);
    await ready(page);
    await restore(page);

    await page.locator('#tab-prepare').click();
    await page.evaluate(() => window.__appStore.getState().applyOptionChange('notes', 'calm edit', 'print'));
    await page.waitForTimeout(6000);
    await page.reload();
    assert.deepEqual(page.dialogs, []);
    await ready(page);
    await restore(page);
    assert.equal(await page.evaluate(() => window.__appStore.getState().currentConfig.notes), 'calm edit');
  },

  async 'leaving a restored project asks only after an edit'(context) {
    const page = await open(context);
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    for (const edited of [false, true]) {
      await page.reload();
      assert.deepEqual(page.dialogs, []);
      await ready(page);
      await restore(page);
      await page.evaluate(() => window.__prefsStore.getState().setGeneralPref('autosave', false));
      await page.locator('#tab-prepare').click();
      await page.waitForTimeout(1000);
      if (edited) await page.evaluate(() => window.__appStore.getState().applyOptionChange('notes', 'edited', 'print'));
    }
    await page.reload();
    assert.deepEqual(page.dialogs, ['beforeunload']);
  },

  async 'a saved project is only offered again when Recent Files has no copy'(context) {
    for (const remembered of [true, false]) {
      const page = await open(context);
      await page.evaluate((on) => window.__prefsStore.getState().setGeneralPref('rememberRecentFiles', on), remembered);
      await importModel(page, cube);
      await waitForBackups(page, [1]);
      await Promise.all([page.waitForEvent('download'), page.evaluate(() => window.__appStore.getState().saveProjectFile().then(() => {}))]);
      // Slicing backs up a project that has changes. This one has none.
      await page.evaluate(() => window.__autosave.writeAutosave());
      await waitForBackups(page, remembered ? [] : [1]);
      await page.reload();
      assert.deepEqual(page.dialogs, []);
      await ready(page);
      await (remembered ? expectNoOffer(page) : restore(page));
      await page.close();
    }
  },

  async 'Enter in a closed session offer never discards'(context) {
    const page = await open(context);
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    // Hold the engine back, so that Restore is still disabled when the offer opens.
    let start;
    const held = new Promise((resolve) => { start = resolve; });
    await context.route('**/engine-worker.js*', async (route) => { await held; await route.continue(); });
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await offer(page).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#recovery-restore').isDisabled(), true);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    assert.equal(await offer(page).count(), 1);
    start();
    await ready(page);
    await page.waitForFunction(() => document.activeElement?.id === 'recovery-restore', null, { timeout: 2000 });
    await page.keyboard.press('Enter');
    await offer(page).waitFor({ state: 'detached', timeout: 60000 });
    assert.deepEqual(await objects(page), ['20mm_cube.obj']);
  },

  async 'a live text edit stays out of the backup and a saved project holds it'(context) {
    const page = await open(context);
    await importModel(page, cube);
    await page.evaluate(async () => {
      const text = window.__textStore.getState();
      text.openForAdd(null);
      text.setText('First');
      await text.addText();
    });
    await waitForBackups(page, [2]);
    await page.waitForTimeout(4000);
    const written = () => page.evaluate(() => window.__autosave.readAutosave().then((record) => record.savedAt));
    const before = await written();
    await page.evaluate(async () => {
      window.__textStore.getState().setText('Second');
      await window.__textStore.getState().updateText();
    });
    await page.waitForTimeout(5000);
    assert.equal(await written(), before, 'the live edit was backed up');

    const { bytes, description } = await page.evaluate(async () => ({
      bytes: [...await window.__appStore.getState().saveProjectFile()],
      description: window.__historyStore.getState().currentSnapshot.description
    }));
    assert.equal(description, 'Update 3D text');
    await page.evaluate(() => window.__textStore.getState().close());
    await page.evaluate((data) => window.__appStore.getState().openProjectFile(new File([Uint8Array.from(data)], 'saved.3mf')), bytes);
    const texts = await page.evaluate(async () => {
      const { objects } = await window.__orcaEngine.call('getObjectTree', {});
      return objects.flatMap((object) => object.volumes.map((volume) => volume.name));
    });
    assert.ok(texts.some((name) => /Second/.test(name)) && !texts.some((name) => /First/.test(name)), texts.join());
  },

  async 'an engine keeps working after an uncaught error and stops when a slicing thread crashes'(context) {
    // Test hooks in the worker: an error in a timer, and empty function tables, so that the slicing threads call null functions.
    // The tables end below 1.6 MB. With the stacks and the heap empty as well, now and then the whole tab crashes.
    await context.route('**/engine-worker.js*', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `${await response.text()}
        let shared;
        WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct: (Memory, args) => (shared = new Memory(...args)) });
        self.addEventListener('message', ({ data }) => {
          if (data.testThrow) setTimeout(() => { throw new Error('harmless'); });
          if (data.testCrash) new Uint8Array(shared.buffer).fill(0, 1 << 20, 1.6e6);
        });` });
    });
    const page = await open(context);
    await selectAddedPrinter(page, 'Voron');
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    const uncaught = page.waitForEvent('console', { predicate: (message) => /uncaught error.*harmless/.test(message.text()) });
    await page.evaluate(() => window.__orcaEngine._worker.postMessage({ testThrow: true }));
    await uncaught;
    assert.equal(await page.evaluate(() => window.__orcaEngine.call('listObjects', {}).then((list) => list.length)), 1);
    assert.equal(await page.locator('#engine-stopped-banner').count(), 0);

    await page.evaluate(() => new Promise((resolve) => {
      const stop = window.__appStore.subscribe((state) => {
        if (!state.isSlicing || !(state.slicePercent > 0)) return;
        stop();
        window.__orcaEngine._worker.postMessage({ testCrash: true });
        resolve();
      });
      document.querySelector('#slice-plate-btn').click();
    }));
    await page.locator('#engine-stopped-banner').waitFor({ timeout: 10000 });
    await page.waitForFunction(() => !window.__appStore.getState().isSlicing, null, { timeout: 5000 });
    // Which thread crashes first, and on what, is up to chance, and every browser has its own words for it.
    assert.match(await page.evaluate(() => window.__orcaEngine._stopError.cause), /null function|indirect call|divide by zero|out of bounds|unreachable/);
  },

  async 'a crash of the app while slicing cancels the slice, makes a backup and lets the project be saved'(context) {
    const page = await open(context);
    await selectAddedPrinter(page, 'Voron');
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    await page.evaluate(async () => {
      const app = window.__appStore;
      window.__prefsStore.getState().setGeneralPref('autosave', false);
      await app.getState().applyOptionChange('notes', 'before the crash', 'print');
      const stop = app.subscribe(({ isSlicing, slicePercent }) => {
        if (!isSlicing || !(slicePercent > 0)) return;
        stop();
        window.__prefsStore.setState({ display: null }); // The app cannot be drawn without it.
      });
      document.querySelector('#slice-plate-btn').click();
    });
    await page.getByText('Your project was last backed up at').waitFor({ timeout: 20000 });
    assert.deepEqual(await page.evaluate(async () => {
      const { isSlicing, sliceResult, sliceStatusText } = window.__appStore.getState();
      return [isSlicing, !!sliceResult, sliceStatusText, (await window.__autosave.readAutosave()).setup.options.notes];
    }), [false, false, 'Slicing canceled', 'before the crash']);
    await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save project' }).click()]);
  },

  async 'a failed backup of settings is reported and can be tried again'(context) {
    const page = await open(context);
    const storage = await context.newCDPSession(page);
    await storage.send('Storage.overrideQuotaForOrigin', { origin: URL, quotaSize: 1 });
    await page.evaluate(() => window.__appStore.getState().applyOptionChange('notes', 'no object yet', 'print'));
    await page.locator('#autosave-failed-banner').waitFor({ timeout: 15000 });
    assert.match(await page.locator('#autosave-failed-banner').innerText(), /Changes to settings and plates are not backed up/);
    await page.click('#autosave-failed-retry-btn');
    await page.waitForTimeout(1000);
    assert.equal(await page.locator('#autosave-failed-banner').isVisible(), true, 'the disk is still full');
    await storage.send('Storage.overrideQuotaForOrigin', { origin: URL });
    await page.click('#autosave-failed-retry-btn');
    await page.locator('#autosave-failed-banner').waitFor({ state: 'detached', timeout: 5000 });
    assert.deepEqual(await backups(page), [0]);
  },

  async 'a full disk is reported until a backup works again'(context) {
    const page = await open(context);
    const storage = await context.newCDPSession(page);
    await storage.send('Storage.overrideQuotaForOrigin', { origin: URL, quotaSize: 1 });
    await importModel(page, cube);
    await page.locator('#autosave-failed-banner').waitFor({ timeout: 15000 });
    await page.locator('#tab-prepare').click();
    await page.waitForTimeout(5000);
    assert.equal(await page.locator('#autosave-failed-banner').isVisible(), true, 'the notice stays');
    await storage.send('Storage.overrideQuotaForOrigin', { origin: URL });
    await page.evaluate(() => window.__appStore.getState().applyOptionChange('notes', 'space again', 'print'));
    await page.locator('#autosave-failed-banner').waitFor({ state: 'detached', timeout: 15000 });
    await waitForBackups(page, [1]);
  },

  async 'browser storage that never answers is reported'(context) {
    const page = await open(context);
    // A pending deletion holds back every later open request until the last connection closes.
    await page.evaluate(() => new Promise((resolve) => {
      const request = indexedDB.open('orca_autosave_db');
      request.onsuccess = () => { window.__held = request.result; indexedDB.deleteDatabase('orca_autosave_db'); resolve(); };
    }));
    await importModel(page, cube);
    await page.locator('#autosave-failed-banner').waitFor({ timeout: 20000 });
    await page.click('#autosave-failed-save-btn');
    await page.waitForEvent('download');
    await page.evaluate(() => window.__held.close());
    await page.evaluate(() => window.__appStore.getState().applyOptionChange('notes', 'works again', 'print'));
    await page.locator('#autosave-failed-banner').waitFor({ state: 'detached', timeout: 30000 });
  },

  async 'an engine that dies while idle can be restarted'(context) {
    const page = await open(context);
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    await page.locator('#tab-prepare').click();
    await page.evaluate(() => window.__orcaEngine._worker.terminate());
    await page.locator('#engine-stopped-banner').waitFor({ timeout: 5000 });
    assert.match(await page.locator('#engine-stopped-banner').innerText(), /The slicing engine stopped\. Restart it to continue\. Your project was last backed up at/);
    assert.equal(await page.evaluate(() => window.__orcaEngine.call('getConfig', {}).catch((err) => err.message)), 'The slicing engine stopped');
    await page.setInputFiles('#model-file', bar);
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.__appStore.getState().isModelLoading), false, 'an import does not hang');
    assert.equal(await page.locator('[id$="-banner"]').count(), 1, 'one message');
    await page.click('#restart-engine-btn');
    await page.waitForFunction(() => !window.__orcaEngine?._stopError);
    await ready(page);
    await restore(page);
    assert.deepEqual(page.dialogs, []);
    assert.deepEqual(await objects(page), ['20mm_cube.obj']);
  },

  async 'an engine that dies while slicing can be restarted'(context) {
    const page = await open(context);
    await selectAddedPrinter(page, 'Voron');
    await importModel(page, cube);
    await waitForBackups(page, [1]);
    await page.evaluate(() => new Promise((resolve) => {
      const stop = window.__appStore.subscribe((state) => {
        if (!state.isSlicing || !(state.slicePercent > 0)) return;
        stop();
        window.__orcaEngine._worker.terminate();
        resolve();
      });
      document.querySelector('#slice-plate-btn').click();
    }));
    await page.locator('#engine-stopped-banner').waitFor({ timeout: 5000 });
    await page.waitForFunction(() => !window.__appStore.getState().isSlicing, null, { timeout: 5000 });
    assert.equal(await page.locator('[id$="-banner"]').count(), 1, 'one message');
    await page.click('#restart-engine-btn');
    await page.waitForFunction(() => !window.__orcaEngine?._stopError);
    await ready(page);
    await restore(page);
    assert.deepEqual(page.dialogs, []);
    await page.click('#slice-plate-btn');
    await page.waitForFunction(() => window.__appStore.getState().sliceResult && !window.__appStore.getState().isSlicing, null, { timeout: 90000 });
  }
};
const needsCdp = ['a killed tab is recovered', 'a full disk is reported until a backup works again',
  'a failed backup of settings is reported and can be tried again'];

let failures = 0;
async function runSuite(browserType) {
  const name = browserType.name();
  const browser = await browserType.launch(name === 'chromium' ? { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] } : {});
  try {
    for (const [title, check] of Object.entries(checks)) {
      if (!title.includes(process.env.RECOVERY_CHECK ?? '') || (name !== 'chromium' && needsCdp.includes(title))) continue;
      const context = await browser.newContext({ viewport: { width: 1400, height: 850 }, acceptDownloads: true });
      const started = Date.now();
      try {
        await check(context);
        console.log(`PASS [${name}] ${title} (${Date.now() - started} ms)`);
      } catch (err) {
        failures++;
        console.error(`FAIL [${name}] ${title}\n`, err);
        const page = context.pages().at(-1);
        console.error(await page?.evaluate(() => document.body.innerText.slice(0, 400)).catch(() => ''));
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}

await startServer(PORT, 'recovery-sessions');
try {
  await runSuite(chromium);
  if (process.env.SKIP_FIREFOX !== '1') await runSuite(firefox);
} finally { await stopServer(PORT); }
process.exitCode = failures ? 1 : 0;
