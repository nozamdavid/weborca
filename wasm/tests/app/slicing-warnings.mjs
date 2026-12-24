import assert from 'node:assert/strict';
import { chromium, firefox } from './lib/browser.mjs';
import { startServer, stopServer } from './lib/dist.mjs';

const port = Number(process.env.PORT || 5268);
async function suite(browserType) {
  const browser = await browserType.launch({
    headless: process.env.APP_TEST_HEADED !== '1',
    args: browserType === chromium ? ['--enable-unsafe-swiftshader'] : []
  });
  const page = await browser.newPage();
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await page.waitForFunction(() => window.__appStore?.getState().isEngineReady, null, { timeout: 90000 });
    await page.evaluate(() => window.__appStore.setState({ sliceResult: {
      plateIndex: 0, layers: 1, printTimeS: 0, filamentMm: 0, filamentG: 0,
      warnings: ['bed_temperature_too_high_than_filament', 'not_support_traditional_timelapse',
        'not_support_traditional_timelapse', 'An unknown engine warning.']
    } }));
    const dialog = page.getByRole('dialog', { name: 'Slicing warnings' });
    await dialog.waitFor();
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      const markerInset = await dialog.getByRole('list').evaluate(list =>
        list.firstElementChild.getBoundingClientRect().left - list.getBoundingClientRect().left);
      assert.ok(markerInset >= 12, `reserve space for the bullet at ${width}px`);
    }
    const text = await dialog.innerText();
    assert.doesNotMatch(text, /bed_temperature_too_high_than_filament|softening temperature/, 'the statistics show the softening warning');
    assert.doesNotMatch(text, /not_support_traditional_timelapse/);
    assert.equal(await dialog.getByRole('listitem').filter({ hasText: /traditional timelapse photography/ }).count(), 1);
    assert.match(text, /An unknown engine warning\./);
    await page.evaluate(() => window.__prefsStore.getState().setGeneralPref('language', 'es'));
    await page.getByText(/time-?lapse tradicional/i).waitFor();
    await page.click('#slicing-warnings-close');
    await dialog.waitFor({ state: 'detached' });

    // Generic PLA on a 55 °C plate: the statistics say it, no window opens.
    await page.evaluate(() => window.__prefsStore.getState().setGeneralPref('language', 'en'));
    await page.setInputFiles('#model-file', 'tests/data/20mm_cube.obj');
    await page.waitForFunction(() => !document.querySelector('#slice-plate-btn').disabled);
    await page.click('#slice-plate-btn');
    await page.locator('#stat-softening-warning').filter({ hasText: /softening temperature/ }).waitFor({ timeout: 90000 });
    assert.deepEqual(await page.evaluate(() => window.__appStore.getState().sliceResult.warnings), ['bed_temperature_too_high_than_filament']);
    await page.waitForTimeout(500);
    assert.equal(await dialog.count(), 0);
    console.log(`${browserType.name()}: engine warning codes show readable explanations; unknown messages preserved`);
  } finally { await browser.close(); }
}
await startServer(port, 'slicing-warnings');
try { await suite(chromium); if (process.env.SKIP_FIREFOX !== '1') await suite(firefox); } finally { await stopServer(port); }
