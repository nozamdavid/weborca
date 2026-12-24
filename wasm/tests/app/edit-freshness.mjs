#!/usr/bin/env node
/**
 * @file edit-freshness.mjs
 * Browser checks that an edit never leaves old G-code behind, and of the plate, object and
 * height range editing around it. Each check starts in a clean profile.
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { startServer, stopServer } from './lib/dist.mjs';
import { selectAddedPrinter } from './lib/printer.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
import { chromium } from './lib/browser.mjs';
const { strFromU8, unzipSync } = await import('../../app/node_modules/fflate/esm/index.mjs');
const PORT = Number(process.env.PORT || 5193);
const cube = path.join(root, 'tests/data/20mm_cube.obj');
const step = fs.readFileSync(path.join(root, 'tests/data/utf8_part_names.step'));

const app = (page, expression) => page.evaluate(expression);
const objectCount = page => app(page, () => window.__plateStore.getState().objects.length);
const sliced = page => app(page, () => !!window.__appStore.getState().sliceResult);
const layers = page => app(page, () => window.__appStore.getState().sliceResult?.layers);
const idle = page => page.waitForFunction(() => {
  const s = window.__appStore.getState();
  return !s.isSlicing && !s.isModelLoading && !s.isSelectingPreset && !Object.keys(s.pendingOptions).length
    && !window.__historyStore.getState().isRestoring && !window.__plateStore.getState().isLoading
    && !window.__platesStore.getState().isLoading;
}, null, { timeout: 90000 });
const settle = async page => { await page.waitForTimeout(300); await idle(page); };

/** `#tab-preview` slices when nothing is sliced yet, through the same action as the sidebar. */
async function slice(page, button = '#slice-plate-btn') {
  await idle(page);
  if (button === '#slice-current-plate-btn' || button === '#slice-all-plates-btn') await page.click('#slice-menu-toggle-btn');
  await page.click(button);
  await page.waitForFunction(() => window.__appStore.getState().sliceResult && !window.__appStore.getState().isSlicing, null, { timeout: 90000 });
  // A fresh result opens Preview; edits are made in Prepare.
  await page.click('#tab-prepare');
}

async function open(page) {
  await page.goto(`http://127.0.0.1:${PORT}`, { waitUntil: 'load' });
  await selectAddedPrinter(page, 'Voron');
  await page.setInputFiles('#model-file', cube);
  await page.waitForFunction(() => window.__plateStore.getState().objects.length === 1, null, { timeout: 30000 });
  await settle(page);
}

async function openLayerTool(page) {
  // Narrow canvases move the last tools into the toolbar's "More" menu.
  if (!await page.locator('#tool-varlayer-btn').isVisible()) await page.click('#tool-more-btn');
  await page.click('#tool-varlayer-btn');
  await page.waitForSelector('#layer-height-tool');
}

const select = (page, index = 0, instance = 0) =>page.evaluate(([i, n]) => {
  const object = window.__plateStore.getState().objects[i];
  window.__plateStore.getState().selectObject(object.id, object.instances[n].id);
}, [index, instance]);

const checks = {
  async 'settings and layer height edits discard the slice'(page) {
    await slice(page);
    await page.click('#quick-support');
    await settle(page);
    assert.equal(await sliced(page), false, 'a sidebar setting');
    await slice(page);
    await page.evaluate(() => window.__appStore.getState().chooseProcess('0.12mm Fine @Voron'));
    await settle(page);
    assert.equal(await sliced(page), false, 'another process');
    await slice(page);
    await select(page);
    await openLayerTool(page);
    await page.click('#layers-adaptive-btn');
    await settle(page);
    assert.equal(await sliced(page), false, 'layer height edit');
  },

  async 'height ranges reach every slice button'(page) {
    const list = action => page.evaluate(action);
    await list(() => window.__objectListStore.getState().addLayerRange(window.__objectListStore.getState().objects[0].id, 0, 10));
    await list(() => window.__objectListStore.getState().setLayerRangeConfig(window.__objectListStore.getState().objects[0].id, 0, { layer_height: '0.1' }));
    await list(() => window.__objectListStore.getState().renameObject(window.__objectListStore.getState().objects[0].id, 'Block'));
    const found = {};
    for (const [name, button] of [['preview', '#tab-preview'], ['plate', '#slice-plate-btn'], ['menu', '#slice-current-plate-btn'], ['all', '#slice-all-plates-btn']]) {
      await page.evaluate(() => window.__appStore.getState().invalidateSlicePreview());
      await slice(page, button);
      found[name] = await layers(page);
    }
    await list(() => window.__objectListStore.getState().deleteAllLayerRanges(window.__objectListStore.getState().objects[0].id));
    await settle(page);
    await slice(page);
    found.deleted = await layers(page);
    assert.deepEqual(found, { preview: 149, plate: 149, menu: 149, all: 149, deleted: 100 });
  },

  async 'all plates export and each plate keeps its result'(page) {
    await page.evaluate(() => window.__platesStore.getState().duplicatePlate(0));
    await settle(page);
    await page.getByRole('button', { name: 'File', exact: true }).click();
    const [file] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }),
      page.getByText('Export all plates sliced file...').click()]);
    assert.match(file.suggestedFilename(), /all_plates\.gcode\.3mf$/);
    const files = unzipSync(new Uint8Array(fs.readFileSync(await file.path())));
    for (const plate of [1, 2]) assert.match(strFromU8(files[`Metadata/plate_${plate}.gcode`]), /; total layer number: 100/);
    await settle(page);
    await page.click('#tab-prepare');
    for (const index of [0, 1, 0]) {
      await page.click(`#plate-tab-${index}`);
      await page.waitForTimeout(200);
      assert.equal(await app(page, () => window.__appStore.getState().sliceResult?.plateIndex), index, `plate ${index + 1}`);
      assert.equal(await app(page, () => document.querySelector('#tab-prepare').getAttribute('aria-selected')), 'true');
    }

    // The package opens here again, once the user agrees to close the project.
    await page.setInputFiles('#model-file', { name: 'cubes.gcode.3mf', mimeType: 'model/3mf', buffer: fs.readFileSync(await file.path()) });
    await page.getByTestId('confirm-ok').click({ timeout: 10000 });
    await page.getByText('Showing plate 1, the first of 2 sliced plates in cubes.gcode.3mf.').first().waitFor({ timeout: 30000 });
    await page.locator('#tab-preview[aria-selected=true]').waitFor({ timeout: 5000 });
    assert.deepEqual([await layers(page), await objectCount(page), await app(page, () => window.__appStore.getState().sliceResult.gcodePath)],
      [100, 0, 'cubes_plate_1.gcode']);
  },

  async 'plate shortcuts act only in Prepare'(page) {
    await select(page);
    await page.click('#tab-preview');
    // Opening Preview slices; the keys are only honored once that is done.
    await page.waitForFunction(() => window.__appStore.getState().sliceResult, null, { timeout: 90000 });
    await idle(page);
    await page.locator('#tab-preview').blur();
    await page.keyboard.press('Control+d');
    await page.keyboard.press('Delete');
    await page.waitForTimeout(500);
    await idle(page);
    assert.equal(await objectCount(page), 1);
    assert.equal(await app(page, () => window.__plateStore.getState().objects[0].instances.length), 1);
    await page.click('#tab-prepare');
    await select(page);
    await page.locator('#tab-prepare').blur();
    // A question is open: its buttons have the focus, and the plate behind it keeps its objects.
    await page.setInputFiles('input[accept=".gcode"]', { name: 'part.gcode', mimeType: 'text/plain', buffer: Buffer.from('G1 X10\n') });
    await page.focus('[data-testid="confirm-cancel"]', { timeout: 5000 });
    await page.keyboard.press('Control+d');
    await page.keyboard.press('Delete');
    await page.waitForTimeout(500);
    await page.click('[data-testid="confirm-cancel"]');
    assert.equal(await objectCount(page), 1);
    await select(page);
    await page.locator('#tab-prepare').blur();
    await page.keyboard.press('Delete');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 0);
  },

  async 'opening G-code over a model asks and starts a new project'(page) {
    const gcode = { name: 'part.gcode', mimeType: 'text/plain', buffer: Buffer.from('G1 Z0.2 F600\nG1 X10 Y10 E1\n') };
    await page.setInputFiles('input[accept=".gcode"]', gcode);
    await page.click('[data-testid="confirm-cancel"]', { timeout: 5000 });
    await settle(page);
    assert.equal(await objectCount(page), 1);
    await page.setInputFiles('input[accept=".gcode"]', gcode);
    await page.click('[data-testid="confirm-ok"]', { timeout: 5000 });
    await page.waitForFunction(() => window.__appStore.getState().sliceResult?.gcodePath === 'part.gcode', null, { timeout: 30000 });
    assert.equal(await objectCount(page), 0);
  },

  async 'Add Models loads every STEP file'(page) {
    const canvas = await page.locator('#plate-canvas-container canvas').first().boundingBox();
    // An empty part of the bed, clear of the cube in the middle.
    await page.mouse.click(canvas.x + canvas.width * 0.3, canvas.y + canvas.height * 0.62, { button: 'right' });
    const chooser = page.waitForEvent('filechooser', { timeout: 5000 });
    await page.click('#plate-menu-add-models');
    await (await chooser).setFiles(['one.step', 'two.step'].map(name => ({ name, mimeType: 'model/step', buffer: step })));
    for (let i = 0; i < 2; i++) {
      await page.locator('[data-testid="step-import-modal"]').getByRole('button', { name: 'Import', exact: true }).click({ timeout: 30000 });
      await page.waitForFunction(count => window.__plateStore.getState().objects.length === count, 2 + i, { timeout: 90000 });
      await settle(page);
    }
  },

  async 'Add Models puts the model on the plate that was clicked'(page) {
    await page.evaluate(() => window.__platesStore.getState().addPlate());
    await settle(page);
    await page.evaluate(() => window.__platesStore.getState().setActivePlate(0));
    const canvas = await page.locator('#plate-canvas-container canvas').first().boundingBox();
    // The view shows the new plate a moment after the store has it.
    const spot = await page.waitForFunction(({ x, y, width, height }) => {
      for (let i = 1; i < 40; i++) for (let j = 1; j < 40; j++) {
        const [cx, cy] = [x + width * i / 40, y + height * j / 40];
        if (window.__plateScene.plateAt(cx, cy) === 1 && document.elementFromPoint(cx, cy)?.tagName === 'CANVAS') return [cx, cy];
      }
    }, canvas, { timeout: 5000 });
    await page.mouse.click(...await spot.jsonValue(), { button: 'right' });
    const chooser = page.waitForEvent('filechooser', { timeout: 5000 });
    await page.click('#plate-menu-add-models');
    await (await chooser).setFiles(cube);
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 2, null, { timeout: 30000 });
    await settle(page);
    assert.deepEqual(await app(page, () => window.__platesStore.getState().plates.map(plate => plate.instances.length)), [1, 1]);
  },

  async 'Size shows and changes one copy'(page) {
    await select(page);
    await page.keyboard.press('Control+k');
    await page.waitForFunction(() => window.__plateStore.getState().objects[0]?.instances.length === 2);
    await settle(page);
    await page.evaluate(() => {
      const { objects, setInstanceTransform } = window.__plateStore.getState();
      const [first, second] = objects[0].instances;
      return setInstanceTransform(objects[0].id, second.id, { offset: [first.offset[0] + 50, first.offset[1], second.offset[2]] });
    });
    await settle(page);
    await select(page, 0, 0);
    const box = page.locator('#nt-size-x');
    await box.waitFor();
    await page.waitForTimeout(500);
    assert.equal(await box.inputValue(), '20');
    await box.fill('40');
    await box.press('Enter');
    await page.waitForFunction(() => Math.abs(window.__plateStore.getState().objects[0].instances[0].scale[0] - 2) < 0.01, null, { timeout: 5000 });

    // Turned by 45 degrees, the other copy is as wide as its diagonal, and it keeps its shape when it grows.
    await page.evaluate(() => {
      const { objects, setInstanceTransform } = window.__plateStore.getState();
      return setInstanceTransform(objects[0].id, objects[0].instances[1].id, { rotation: [0, 0, Math.PI / 4] });
    });
    await settle(page);
    await select(page, 0, 1);
    await page.waitForFunction(() => Math.abs(document.querySelector('#nt-size-x').value - 28.28) < 0.02, null, { timeout: 5000 });
    await box.fill('56.57');
    await box.press('Enter');
    await page.waitForFunction(() => window.__plateStore.getState().objects[0].instances[1].scale.every(s => Math.abs(s - 2) < 0.01), null, { timeout: 5000 });
  },

  async 'the send dialog holds G-code back that is not for the printer'(page) {
    const requests = [];
    await page.route(/127\.0\.0\.1:9/, route => { requests.push(route.request().url()); return route.abort(); });
    await slice(page);
    await page.evaluate(() => {
      const store = window.__printerStore;
      const printer = { host_type: 'moonraker', print_host: '127.0.0.1:9', use_gateway: false };
      store.getState().savePrinter({ ...printer, id: 'plain', name: 'Plain' });
      store.getState().savePrinter({ ...printer, id: 'other', name: 'Other', preset: 'Voron 2.4 350 0.4 nozzle' });
      store.setState({ selectedPrinterId: 'plain', sendDialogOpen: true });
    });
    await page.locator('#send-sliced-for').filter({ hasText: 'Voron 2.4 300 0.4 nozzle' }).waitFor({ timeout: 5000 });

    // The saved printer got another profile while the app still has the one of the slice.
    const other = 'Voron 2.4 350 0.4 nozzle';
    await page.evaluate(preset => window.__printerStore.setState(s => ({ printers: s.printers.map(p => ({ ...p, preset })) })), other);
    await page.locator('#send-wrong-profile').filter({ hasText: other }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#send-upload').isDisabled(), true);
    assert.deepEqual(requests.filter(url => /upload/.test(url)), []);

    // Choosing the other printer switches the app to its profile, so the plate has to be sliced again.
    await page.selectOption('#send-printer', 'other');
    await page.locator('#send-outdated').waitFor({ timeout: 5000 });
    await page.waitForFunction(name => window.__appStore.getState().selectedPrinter === name, other);
    await idle(page);
    assert.equal(await page.isDisabled('#send-upload'), true);
    await page.evaluate(() => window.__appStore.getState().startSlice());
    await page.waitForFunction(() => document.querySelector('#send-upload')?.disabled === false, null, { timeout: 30000 });

    // The dialog, with a transfer that may be running, does not depend on the statistics being open.
    await page.evaluate(() => window.__previewStore.getState().toggleStatsPanelAction());
    await page.waitForSelector('#stats-section[data-expanded=false]', { timeout: 5000 });
    assert.equal(await page.locator('#send-to-printer-dialog').isVisible(), true, 'the dialog stays');
  },

  async 'the send dialog compares the G-code with the profile as it is now, not only by its name'(page) {
    await page.route(/127\.0\.0\.1:9/, route => route.abort());
    const base = 'Voron 2.4 300 0.4 nozzle';
    const wrong = page.locator('#send-wrong-profile').filter({ hasText: 'other printer settings than the profile Mine has now' });
    const print = enabled => page.waitForFunction(enabled => document.querySelector('#send-print')?.disabled === !enabled, enabled, { timeout: 30000 });
    await page.evaluate(async base => {
      const app = window.__appStore.getState;
      await app().choosePrinter(base);
      await app().applyOptionChange('printable_height', '295', 'printer');
      await app().saveCurrentUserPreset('printer', 'Mine');
      await window.__printerStore.getState().savePrinter({ id: 'workshop', name: 'Workshop', preset: 'Mine', host_type: 'moonraker', print_host: '127.0.0.1:9', use_gateway: true });
    }, base);
    await idle(page);
    await slice(page);
    await page.evaluate(() => window.__printerStore.getState().openSendDialog());
    await print(true);

    // Another tab puts the profile on a printer with a smaller nozzle. The project keeps what was selected.
    const setBase = inherits => page.evaluate(inherits => {
      const { userPresets, applyUserPresets } = window.__appStore.getState();
      return applyUserPresets(userPresets.map(p => p.name === 'Mine' ? { ...p, inherits } : p));
    }, inherits);
    await setBase('Voron 2.4 300 0.2 nozzle');
    await wrong.waitFor({ timeout: 5000 });
    await print(false);
    assert.equal(await page.evaluate(() => window.__appStore.getState().currentConfig.nozzle_diameter), '0.4');
    await setBase(base);
    await print(true);

    // The same goes for another nozzle in this project, until the profile has it as well.
    await page.evaluate(async () => {
      const app = window.__appStore.getState;
      await app().applyOptionChange('nozzle_diameter', '0.6', 'printer');
      await app().startSlice();
    });
    await wrong.waitFor({ timeout: 30000 });
    await print(false);
    await page.evaluate(async () => {
      await window.__appStore.getState().saveCurrentUserPreset('printer', 'Mine');
      await window.__appStore.getState().startSlice();
    });
    await idle(page);
    await print(true);
  },

  async 'a right click on another object opens its menu, wherever the list was scrolled'(page) {
    await page.setViewportSize({ width: 1440, height: 600 });
    await page.setInputFiles('#model-file', cube);
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 2, null, { timeout: 30000 });
    await settle(page);
    const rows = page.locator('[data-testid^=object-row-]');
    const moveUp = page.locator('[data-testid=menu-action-move-up]');
    await rows.nth(0).click({ button: 'right', position: { x: 150, y: 10 } });
    assert.equal(await moveUp.getAttribute('aria-disabled'), 'true', 'the menu of the first object');
    // The first row, which gets the focus back when the menu closes, goes out of sight.
    await rows.nth(1).evaluate(row => row.scrollIntoView({ block: 'start' }));
    assert.equal(await rows.nth(0).evaluate(row => {
      const { x, y } = row.getBoundingClientRect();
      return row.contains(document.elementFromPoint(x + 60, y + 10));
    }), false, 'the list is scrolled');
    // Left of the open menu.
    await rows.nth(1).click({ button: 'right', position: { x: 60, y: 10 } });
    await page.waitForFunction(() => document.querySelector('[data-testid=menu-action-move-up]')?.getAttribute('aria-disabled') === 'false', null, { timeout: 5000 });
  },

  async 'the results panel leaves the layer tool usable'(page) {
    await slice(page);
    await select(page);
    await openLayerTool(page);
    await page.click('#layers-adaptive-btn', { trial: true, timeout: 3000 });
  },

  async 'Shift+Tab keeps keyboard navigation'(page) {
    const sidebar = () => app(page, () => document.querySelector('aside.sidebar')?.getBoundingClientRect().width ?? 0);
    const before = await sidebar();
    assert.ok(before > 0);
    await page.focus('#tab-prepare');
    await page.keyboard.press('Shift+Tab');
    await page.waitForTimeout(300);
    assert.equal(await sidebar(), before, 'the sidebar stays');
    assert.notEqual(await app(page, () => document.activeElement?.id), 'tab-prepare', 'focus moves back');
  },

  async 'a picked filament colour stays'(page) {
    await page.evaluate(() => {
      const input = document.querySelector('#filament-color-input-1');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '#ff0000');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForTimeout(1000);
    await idle(page);
    assert.equal(await app(page, () => window.__appStore.getState().currentConfig.filament_colour.toUpperCase()), '#FF0000');
  },
};

const only = process.argv.slice(2).join(' ');
let failed = 0;
await startServer(PORT, 'edit-freshness');
const browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  for (const [name, check] of Object.entries(checks)) {
    if (only && !name.includes(only)) continue;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    await context.addInitScript(() => localStorage.setItem('weborca.welcome-seen', '1'));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await open(page);
      await check(page);
      assert.deepEqual(errors, []);
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL ${name}: ${error.message.split('\n').slice(0, 12).join('\n  ')}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  await stopServer(PORT);
}
process.exit(failed ? 1 : 0);
