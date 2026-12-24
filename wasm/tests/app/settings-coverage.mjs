/**
 * Every setting of the process, filament and printer pages: the engine takes its own value back unchanged, and each
 * row on screen has a control. For each option type, one edit on screen reaches the engine and Reset undoes it.
 */
import assert from 'node:assert/strict';
import { chromium, firefox } from './lib/browser.mjs';
import { startServer, stopServer } from './lib/dist.mjs';

const port = Number(process.env.PORT || 5348);

async function suite(browserType) {
  const browser = await browserType.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const nativeValue = key => page.evaluate(async key => (await window.__orcaEngine.getConfig())[key], key);
  const settled = () => page.waitForFunction(() => !Object.keys(window.__appStore.getState().pendingOptions).length);
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await page.waitForFunction(() => window.__appStore?.getState().isEngineReady, null, { timeout: 90000 });
    await page.evaluate(() => {
      window.__prefsStore.getState().setGeneralPref('autosave', false);
      window.__prefsStore.getState().setGeneralPref('autoSliceAfterChange', false);
      window.__appStore.getState().setSettingsMode('expert');
    });

    const { count, wrong } = await page.evaluate(async () => {
      const { layout, configDefs } = window.__appStore.getState(), engine = window.__orcaEngine, wrong = [];
      const cells = /^(floats|ints|strings|percents|floatsOrPercents|bools|enums)$/;
      let count = 0, before = await engine.getConfig();
      for (const { id, pages } of layout.tabs) for (const key of new Set(pages.flatMap(p => p.groups).flatMap(g => g.lines).flatMap(l => l.options ?? [l.key]))) {
        if (!configDefs[key] || !(key in before)) continue;
        const target = { key, ...(before[key] && cells.test(configDefs[key].type) && { layoutIndex: 0 }), ...(id === 'filament' && { filamentIndex: 0 }) };
        try {
          await engine.call('setOption', { ...target, value: (await engine.call('getOption', target)).value });
          const after = await engine.getConfig();
          if (after[key] !== before[key]) wrong.push(`${key}: ${before[key]} became ${after[key]}`);
          before = after;
        } catch (error) { wrong.push(`${key}: ${error.message}`); }
        count++;
      }
      return { count, wrong };
    });
    assert.deepEqual(wrong, [], 'the engine takes its own values back unchanged');
    assert.ok(count > 400, `${count} settings`);
    console.log(`${count} settings keep their value in the engine`);

    const edited = {}, noReset = [];
    for (const kind of ['print', 'filament', 'printer']) {
      if (kind !== 'print') await page.evaluate(kind => window.__appStore.getState().openDialog(kind), kind);
      const area = page.locator(kind === 'print' ? '[data-testid="settings-panel"]' : `[data-testid="${kind}-dialog"]`);
      for (const tab of await area.locator(kind === 'print' ? '[data-testid^="page-tab-"]' : '[data-testid^="dialog-tab-"]').all()) {
        await tab.click();
        const rows = await area.locator('.setting-row').evaluateAll(nodes => nodes.map(row => ({
          label: row.textContent, controls: [...row.querySelectorAll('[data-testid^="setting-input-"]')].map(node => ({
            key: node.dataset.testid.slice('setting-input-'.length), type: window.__appStore.getState().configDefs[node.dataset.testid.slice('setting-input-'.length)]?.type,
            tag: node.tagName, input: node.type, usable: !node.disabled && node.tagName !== 'SPAN'
          }))
        })));
        assert.deepEqual(rows.filter(row => !row.controls.length).map(row => row.label), [], `${kind} / ${await tab.innerText()}: every row has a control`);
        for (const { key, type, tag, input, usable } of rows.flatMap(row => row.controls)) {
          if (!usable || !type || edited[type]) continue;
          const control = area.locator(`[data-testid="setting-input-${key}"]`).first();
          const before = await nativeValue(key);
          if (input === 'checkbox') await control.click();
          else if (tag === 'SELECT') await control.selectOption(await control.evaluate(node => [...node.options].find(o => o.value !== node.value && !o.disabled).value));
          else {
            const value = await control.inputValue(), { min = -Infinity, max = Infinity } = await page.evaluate(key => window.__appStore.getState().configDefs[key], key);
            const next = parseFloat(value) + 1 <= max ? parseFloat(value) + 1 : Math.max(min, parseFloat(value) - 1);
            await control.fill(/^string/.test(type) ? `${value} edited` : `${next}${value.endsWith('%') ? '%' : ''}`);
            await control.blur();
          }
          await settled();
          assert.equal(await page.evaluate(() => window.__appStore.getState().engineError), null, `${key}: the edit is accepted`);
          assert.notEqual(await nativeValue(key), before, `${key}: the edit reaches the engine`);
          // A recommendation for related settings keeps the entered value when it is closed.
          if (await page.getByTestId('fix-close-btn').isVisible()) await page.getByTestId('fix-close-btn').click();
          const reset = area.locator(`[data-testid="reset-btn-${key}"]`).first();
          if (await reset.waitFor({ timeout: 3000 }).then(() => true, () => false)) await reset.click();
          else {
            noReset.push(key);
            await page.evaluate(({ key, kind }) => window.__appStore.getState().resetOption(key, kind), { key, kind });
          }
          await page.waitForFunction(async ({ key, before }) => (await window.__orcaEngine.getConfig())[key] === before, { key, before }, { timeout: 10000 })
            .catch(async () => assert.equal(await nativeValue(key), before, `${key}: Reset restores the value`));
          edited[type] = key;
        }
      }
      if (kind !== 'print') await page.click('[data-testid="close-dialog-btn"]');
    }
    assert.deepEqual(noReset, [], 'every changed setting offers Reset');
    for (const type of ['float', 'int', 'bool', 'enum', 'percent', 'floatOrPercent', 'string', 'floats', 'ints', 'bools', 'strings'])
      assert.ok(edited[type], `a setting of type ${type} was edited`);
    console.log(`edited and reset on screen: ${JSON.stringify(edited)}`);
  } finally { await browser.close(); }
}

await startServer(port, 'settings-coverage');
try { await suite(chromium); if (process.env.SKIP_FIREFOX !== '1') await suite(firefox); } finally { await stopServer(port); }
