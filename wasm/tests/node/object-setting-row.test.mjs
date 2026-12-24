/** A setting of one object: what is typed reaches the engine once, as a whole. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';

test('typed values are applied on Enter or when leaving the field, and percents are shown', async () => {
  const resolveDir = new URL('../../app/', import.meta.url).pathname;
  const bundle = await build({
    stdin: { contents: `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ObjectSettingRow} from './src/objectlist/ObjectSettingRow';
      window.changes=[];
      const stored={outer_wall_speed:'120',sparse_infill_density:'15%'};
      createRoot(document.getElementById('root')).render(Object.entries(stored).map(([key,value])=><ObjectSettingRow key={key} optionKey={key} value={value}
        onChange={next=>window.changes.push([key,next])} onRemove={()=>{}}/>));`, loader: 'tsx', resolveDir },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    plugins: [{ name: 'row-boundaries', setup(b) {
      b.onResolve({ filter: /\/(appStore|i18n)$/ }, args => ({ path: args.path.split('/').at(-1), namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: {
        appStore: `const app={configDefs:{outer_wall_speed:{type:'float'},sparse_infill_density:{type:'percent'}}};
          export const useAppStore=fn=>fn(app);useAppStore.getState=()=>app;`,
        i18n: `export const useTranslation=()=>({t:key=>key});`
      }[path] }));
    } }]
  });
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const changes = () => page.evaluate(() => window.changes.splice(0));
    const density = page.locator('#override-input-sparse_infill_density');
    const speed = page.locator('#override-input-outer_wall_speed');
    assert.equal(await density.inputValue(), '15%');
    await density.fill('');
    await density.pressSequentially('25%');
    assert.deepEqual(await changes(), [], 'half-typed text is not a value');
    await density.press('Enter');
    assert.deepEqual(await changes(), [['sparse_infill_density', '25%']]);
    await speed.fill('90');
    await speed.blur();
    assert.deepEqual(await changes(), [['outer_wall_speed', '90']]);
    await speed.fill('120');
    await speed.blur();
    assert.deepEqual(await changes(), [], 'the stored value is no change');
    for (const field of [speed, density]) {
      const stored = await field.inputValue();
      await field.fill('94');
      await field.press('Escape');
      assert.equal(await field.inputValue(), stored, 'Escape shows the stored value again');
      await field.blur();
      assert.deepEqual(await changes(), [], 'leaving the field after Escape applies nothing');
    }
    await speed.fill('95');
    await speed.blur();
    assert.deepEqual(await changes(), [['outer_wall_speed', '95']], 'typing after Escape works as before');
  } finally {
    await browser.close();
  }
});
