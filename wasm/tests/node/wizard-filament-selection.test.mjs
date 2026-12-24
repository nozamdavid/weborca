import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';

/** The wizard in a browser. `window.actions` lists what it did to the app; `setup` prepares its store. */
async function openWizard(setup, run) {
  const resolveDir = new URL('../../app/', import.meta.url).pathname;
  const bundle = await build({
    stdin: { contents: `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {WizardDialog} from './src/wizard/WizardDialog';
      import {useWizardStore} from './src/wizard/wizardStore';
      useWizardStore.setState({open:true,...${JSON.stringify(setup)}});
      window.selection=()=>useWizardStore.getState().selectedFilaments;
      window.wizard=()=>useWizardStore.getState();
      createRoot(document.getElementById('root')).render(<WizardDialog autoOpen={false}/>);`, loader: 'tsx', resolveDir },
    bundle: true, write: false, outdir: '/virtual', platform: 'browser', format: 'iife',
    plugins: [{ name: 'wizard-boundaries', setup(b) {
      b.onResolve({ filter: /\/(orcaEngine|appStore|i18n|printerCatalog|account|MobileInput|MobileSelect|Dialog)$/ }, args => ({ path: args.path.split('/').at(-1), namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ resolveDir, loader: 'jsx', contents: {
        orcaEngine: `export const listPresets=async()=>[
          {name:'Acme PLA',vendor:'Acme'},{name:'Acme PETG',vendor:'Acme'},
          {name:'Other PLA',vendor:'Other'},{name:'Other PETG',vendor:'Other'}];
          export const getCompatiblePresets=async()=>({});export const loadVendors=async()=>{};`,
        appStore: `window.actions=[];window.answer=true;
          const app={isEngineReady:true,engineError:null,selectedPrinter:'Current',selectedVendor:'Acme',selectedFilaments:['Acme PLA','Second'],printers:[{name:'Current'}],userPresets:[],
            chooseFilament:async(name,slot)=>{window.actions.push(['filament',name,slot]);}};
          export const useAppStore=fn=>fn(app);useAppStore.getState=()=>app;
          export const cancelPrinterPick=()=>{window.actions.push(['cancel']);window.cancelPick?.();};
          export const withPrinterProfileSelection=async({printer,filaments,presets})=>{
            window.actions.push(['printer',printer,...(filaments?[filaments]:[]),...(presets?[presets.list([]).at(-1)]:[])]);return window.answer;};`,
        i18n: `export const useTranslation=()=>({t:key=>key});`,
        printerCatalog: `export const usePrinterCatalog=()=>({vendors:[],loading:false});export const loadPrinterCatalog=async()=>{};`,
        account: `export const openCloudAccount=()=>{};`,
        MobileInput: `import React from 'react';export const MobileInput=props=><input {...props}/>;`,
        MobileSelect: `import React from 'react';export const MobileSelect=props=><select {...props}/>;`,
        Dialog: `export const Dialog=({children})=>children;`
      }[path] }));
    } }]
  });
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    // The wizard saves its choices, which needs a page with storage.
    await page.route('http://wizard.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
    await page.goto('http://wizard.test/');
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
    await run(page);
  } finally {
    await browser.close();
  }
}

test('vendor Select all adds only visible vendor filaments and preserves other selections', () =>
  openWizard({ step: 2, selectedFilaments: ['Other PLA'] }, async page => {
    const acme = page.getByRole('button', { name: 'Acme: Select all', exact: true });
    await acme.click();
    assert.deepEqual(await page.evaluate(() => window.selection()), ['Other PLA', 'Acme PLA', 'Acme PETG']);
    assert.equal(await acme.isDisabled(), true);
    await page.locator('input[value="Acme PLA"]').uncheck();
    assert.equal(await acme.isEnabled(), true);
    await acme.click();
    assert.equal(await page.evaluate(() => window.selection().length), 3, 'reselection creates no duplicates');
    await page.locator('#wizard-filament-select-none').click();
    await page.locator('input[value="Other PLA"]').check();
    await page.locator('#wizard-filament-search').fill('PETG');
    await acme.click();
    assert.deepEqual(await page.evaluate(() => window.selection()), ['Other PLA', 'Acme PETG']);
    await page.locator('#wizard-filament-search').fill('no matches');
    assert.equal(await page.locator('.wizard-filament-group').count(), 0);
  }));

test('finishing selects a printer only when a new one was ticked', async () => {
  const setup = { step: 3, addedPrinters: ['First', 'Current'], selectedFilaments: ['Other PLA'] };
  for (const [ticked, actions] of [
    [['First', 'Current'], []],
    [['First', 'Current', 'New'], [['printer', 'New']]],
  ]) {
    await openWizard({ ...setup, selectedPrinters: ticked }, async page => {
      await page.getByRole('button', { name: 'Finish' }).click();
      await page.waitForFunction(() => !window.wizard().open);
      assert.deepEqual(await page.evaluate(() => window.actions), actions);
      assert.deepEqual(await page.evaluate(() => window.wizard().addedPrinters), ticked);
    });
  }
  // Keeping the unsaved changes keeps the wizard open too.
  await openWizard({ ...setup, selectedPrinters: ['New'] }, async page => {
    await page.evaluate(() => { window.answer = false; });
    await page.getByRole('button', { name: 'Finish' }).click();
    await page.waitForFunction(() => window.actions.length);
    await page.getByRole('button', { name: 'Finish' }).waitFor();
    assert.equal(await page.evaluate(() => window.wizard().open), true);
    assert.deepEqual(await page.evaluate(() => window.wizard().addedPrinters), setup.addedPrinters);
  });
});

test('closing the wizard while it switches the printer ends the switch and adds nothing', () =>
  openWizard({ step: 3, addedPrinters: ['Current'], selectedPrinters: ['Current', 'New'] }, async page => {
    await page.evaluate(() => { window.answer = new Promise(resolve => { window.cancelPick = () => resolve(false); }); });
    await page.locator('#wizard-finish-btn').click();
    await page.waitForFunction(() => window.actions.length);
    await page.locator('#wizard-close-x').click();
    await page.waitForFunction(() => !window.wizard().open);
    assert.deepEqual(await page.evaluate(() => window.actions), [['printer', 'New'], ['cancel']]);
    assert.deepEqual(await page.evaluate(() => window.wizard().addedPrinters), ['Current']);
  }));

test('on the first run the ticked filament is part of the switch to the printer', () =>
  openWizard({ step: 2, addedPrinters: [], selectedPrinters: ['New'], selectedFilaments: ['Gone PLA', 'Other PLA'] }, async page => {
    await page.locator('input[value="Other PLA"]').waitFor();
    await page.locator('#wizard-next-btn').click();
    await page.locator('#wizard-finish-btn').click();
    await page.waitForFunction(() => !window.wizard().open);
    assert.deepEqual(await page.evaluate(() => window.actions), [['printer', 'New', ['Other PLA', 'Second']]]);
  }));

test('a custom printer is one switch to a new preset, and its name must be free', () =>
  openWizard({ step: 1, addedPrinters: ['Current'], selectedPrinters: ['Current', 'New'] }, async page => {
    await page.locator('#wizard-custom-printer').check();
    const finish = async name => {
      await page.locator('#wizard-custom-name').fill(name);
      for (let i = 0; i < 2; i++) await page.locator('#wizard-next-btn').click();
      await page.locator('#wizard-finish-btn').click();
    };
    await finish('Current');
    assert.match(await page.locator('#wizard-error').innerText(), /already exists/);
    assert.deepEqual(await page.evaluate(() => window.actions), []);
    await page.evaluate(() => window.wizard().setStep(1));
    await finish('Mine');
    await page.waitForFunction(() => !window.wizard().open);
    assert.deepEqual(await page.evaluate(() => window.actions), [['printer', 'Mine', { kind: 'printer', name: 'Mine', inherits: 'New',
      values: { printable_area: '0x0,220x0,220x220,0x220', printable_height: '250', nozzle_diameter: '0.4', gcode_flavor: 'klipper' } }]]);
  }));
