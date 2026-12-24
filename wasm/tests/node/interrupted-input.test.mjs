/** Escape in fields that save when they are left, and a layer height stroke that ends without the pointer. */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';

let browser;
before(async () => { browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] }); });
after(() => browser?.close());

/** Renders `element` in a page. `stubs` replace modules by the last part of their path; what they log ends up in `window.saved`. */
async function render(imports, element, stubs) {
  const { outputFiles } = await build({
    stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; ${imports}
      window.saved = []; window.root = createRoot(document.getElementById('root')); window.root.render(${element});`,
    loader: 'tsx', resolveDir: new URL('../../app/', import.meta.url).pathname },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    plugins: [{ name: 'boundaries', setup(b) {
      const all = { i18n: `export const useTranslation = () => ({ t: key => key });`, toastStore: 'export const showToast = () => {};', ...stubs };
      b.onResolve({ filter: /^\./ }, args => {
        const path = args.path.split('/').at(-1);
        return path in all ? { path, namespace: 'stub' } : undefined;
      });
      b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({ contents: all[path], resolveDir: new URL('../../app/src/', import.meta.url).pathname }));
    } }],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: outputFiles[0].text });
  return { page, saved: () => page.evaluate(() => window.saved.splice(0)) };
}

/** Escape shows the stored text again and saves nothing. The same text without Escape is saved. */
async function checkEscape({ page, saved }, selector, typed) {
  const field = page.locator(selector);
  const stored = await field.inputValue();
  await field.fill(typed);
  await field.press('Escape');
  assert.equal(await field.inputValue(), stored, selector);
  await field.blur();
  assert.deepEqual(await saved(), [], selector);
  await field.fill(typed);
  await field.blur();
  assert.equal((await saved()).length, 1, selector);
}

test('Escape in the bounds of a height range keeps the stored range', async () => {
  const editor = await render(`import { ObjectSettingsEditor } from './src/objectlist/ObjectSettingsEditor';`, '<ObjectSettingsEditor />', {
    appStore: 'export const useAppStore = () => ({ configDefs: {}, currentConfig: {} });',
    objectListStore: `const state = { selectedObjectId: 1, selectedVolumeId: null, selectedRangeIndex: 0,
        objects: [{ id: 1, name: 'cube', volumes: [], config: {}, layerRanges: [{ minZ: 1.234, maxZ: 5, config: {} }] }],
        editLayerRange: async (...args) => { window.saved.push(args); } };
      export const useObjectListStore = () => state;`,
  });
  // Passing through a field does not round the stored bounds.
  await editor.page.focus('#range-min-z-input');
  await editor.page.focus('#range-max-z-input');
  assert.deepEqual(await editor.saved(), []);
  await checkEscape(editor, '#range-min-z-input', '2');
  await checkEscape(editor, '#range-max-z-input', '9');
});

test('Escape in the phone settings that save when they are left', async () => {
  const setting = key => render(`import { MobileSetting } from './src/mobile/MobileSetting';`, `<MobileSetting optionKey="${key}" onValidityChange={() => {}} />`, {
    appStore: `const state = { currentConfig: { extruder_printable_height: '300,300', printable_area: '0x0,200x0,200x200,0x200' },
        configDefs: { extruder_printable_height: { type: 'floats', label: 'Height', min: 0, max: 1000 }, printable_area: { type: 'points', label: 'Bed shape' } },
        layout: null, rulesState: { fields: {} },
        activeFilamentSlot: 0, selectedFilaments: ['PLA'], selectedPrinter: 'Printer',
        applyOptionChange: async (...args) => { window.saved.push(args); } };
      export const useAppStore = (select = state => state) => select(state); useAppStore.getState = () => state;`,
    orcaEngine: `export const getOption = async ({ layoutIndex }) => { if (layoutIndex > 1) throw new Error('Invalid layout index'); return { value: '300' }; };`,
    SettingInput: 'export const SettingInput = () => null;',
    MobileContextSetting: 'export const contextKeys = []; export const MobileContextSetting = () => null;',
  });
  await checkEscape(await setting('extruder_printable_height'), '#mobile-height-1', '250');
  await checkEscape(await setting('printable_area'), 'textarea', '0x0,100x0,100x100,0x100');
});

test('a layer height stroke ends when its bar goes or the pointer is taken away', async () => {
  const bar = () => render(`import { LayerHeightBar } from './src/layers/LayerHeightBar';`, '<LayerHeightBar />', {
    layersStore: `const state = { isLayersActive: true, isLoading: false, quality: 0.5, radius: 5, keepMin: false, bandWidth: 2, cursorZ: null, error: null,
        profileData: { objectId: 1, objectHeight: 20, layerHeight: 0.2, minLayerHeight: 0.08, maxLayerHeight: 0.3, profile: [0, 0.2, 20, 0.2], layers: [], ranges: [] },
        setCursorZ() {}, setBandWidth() {}, applyAdjust: () => { window.saved.push('adjust'); }, endStroke: async () => { window.saved.push('end'); } };
      export const useLayersStore = select => select(state); useLayersStore.getState = () => state;`,
    objectListStore: 'export const useObjectListStore = { getState: () => ({ objects: [] }) };',
  });
  const press = async page => {
    const { x, y } = await page.locator('#layer-profile-canvas').boundingBox();
    await page.mouse.move(x + 50, y + 100);
    await page.mouse.down();
  };

  const removed = await bar();
  await press(removed.page);
  assert.deepEqual(await removed.saved(), ['adjust']);
  await removed.page.evaluate(() => window.root.unmount());
  await removed.page.waitForFunction(() => window.saved.includes('end'));

  const canceled = await bar();
  await press(canceled.page);
  await canceled.saved();
  // A browser that never captured the pointer sends no `lostpointercapture`.
  await canceled.page.locator('#layer-profile-canvas').dispatchEvent('pointercancel');
  assert.deepEqual(await canceled.saved(), ['end']);
});
