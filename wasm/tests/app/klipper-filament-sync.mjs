/**
 * What Prepare offers for the chosen printer, which is only monitored on the Device page: Sync reads the
 * printer and takes over its filaments, and Send to printer is the main action after a slice. The printer
 * is a mock Moonraker.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium, firefox } from './lib/browser.mjs';
import { startMockMoonraker } from '../node/lib/mockPrinters.mjs';
import { startServer, stopServer } from './lib/dist.mjs';

const port = Number(process.env.PORT || 5275);
// The gateway of the app server reaches the mock printer.
process.env.ORCA_PRINTER_PROXY = 'private';
async function suite(browserType) {
  const mock = await startMockMoonraker({ filamentStatus: {
    filament_detect: { info: [{ MAIN_TYPE: 'NONE' }, { MAIN_TYPE: 'PLA', ARGB_COLOR: 0xff119944 }, { MAIN_TYPE: 'NONE' }, { MAIN_TYPE: 'NONE' }] },
    print_task_config: { filament_type: ['NONE', 'PLA', 'NONE', 'PETG'], filament_color: [0xffffffff, 0xff119944, 0xffffffff, 0xffaa0000], filament_exist: [false, true, false, true] },
    'filament_feed left': { extruder0: { filament_detected: false }, extruder1: { filament_detected: true } },
    'filament_feed right': { extruder2: { filament_detected: false }, extruder3: { filament_detected: true } }
  } });
  // Another printer, with the materials the other way round.
  const second = await startMockMoonraker({ filamentStatus: {
    print_task_config: { filament_type: ['NONE', 'PETG', 'NONE', 'PLA'], filament_color: [0xffffffff, 0xffaa0000, 0xffffffff, 0xff119944], filament_exist: [false, true, false, true] },
    'filament_feed left': { extruder1: { filament_detected: true } }, 'filament_feed right': { extruder3: { filament_detected: true } }
  } });
  const browser = await browserType.launch();
  const page = await (await browser.newContext()).newPage();
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await page.waitForFunction(() => window.__appStore?.getState().isEngineReady, null, { timeout: 90000 });
    await page.evaluate(async () => {
      await window.__appStore.getState().chooseVendor('Snapmaker');
      await window.__appStore.getState().choosePrinter('Snapmaker U1 (0.4 nozzle)');
      window.__savePrinter = port => window.__printerStore.getState().savePrinter({ id: 'sync-test', name: 'Mock U1', vendor: 'Snapmaker', preset: 'Snapmaker U1 (0.4 nozzle)', host_type: 'moonraker', print_host: `127.0.0.1:${port}`, use_gateway: true });
      window.__savePrinter(1);
    });
    const dialog = page.getByRole('dialog', { name: 'Sync printer filaments' });
    const status = expected => page.waitForFunction(expected => window.__printerStore.getState().status === expected, expected);

    // Nothing listens at the first address: the dialog says so and can try again.
    await page.click('#sync-printer-filaments');
    await dialog.getByRole('alert').waitFor();
    await page.evaluate(() => window.__printerStore.subscribe(({ status }) => { if (status === 'connecting') window.__retried = true; }));
    await page.click('#sync-filaments-retry');
    assert.equal(await page.evaluate(() => window.__retried), true, 'Retry asks the printer again');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await status('none');

    // A server without the readings of Bambu Cloud: the dialog says so, and Retry asks again.
    let asked = 0;
    await page.route('**/_printer/status', route => { asked++; return route.fulfill({ json: { enabled: true, mode: 'cloud', cloud: ['bambu-cloud'], readOnly: false, bambuMonitoring: false } }); });
    await page.evaluate(() => window.__printerStore.getState().savePrinter({ id: 'sync-test', name: 'Mock U1', vendor: 'Snapmaker', preset: 'Snapmaker U1 (0.4 nozzle)',
      host_type: 'bambu-cloud', print_host: 'fixture.invalid', printhost_user: 'u_fixture', printhost_apikey: 'fixture-token', serial: 'fixture-serial', use_gateway: true }));
    const accountOnly = dialog.getByRole('alert').filter({ hasText: 'only the account and the models' });
    await page.click('#sync-printer-filaments');
    await accountOnly.waitFor();
    assert.equal(asked, 1);
    await page.click('#sync-filaments-retry');
    await page.waitForFunction(() => window.__printerStore.getState().status === 'error');
    await accountOnly.waitFor();
    assert.equal(asked, 2, 'one click, one question');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await status('none');
    await page.unroute('**/_printer/status');

    await page.evaluate(port => window.__savePrinter(port), mock.port);
    await page.click('#tab-device');
    await page.waitForFunction(() => window.__appStore.getState().isEngineReady && window.__printerStore.getState().liveState?.filaments?.length === 2);
    await page.click('#tab-prepare');
    await status('none');
    const before = await page.evaluate(() => [...window.__appStore.getState().selectedFilaments]);
    // The color changes while nobody watches the printer.
    mock.push({ print_task_config: { filament_color: [0xffffffff, 0xff119944, 0xffffffff, 0xff2244bb] } });
    await page.click('#sync-printer-filaments');
    await dialog.getByText(/T3.*PETG/).waitFor();
    assert.match(await dialog.innerText(), /T1.*PLA/);
    await page.click('#sync-filaments-apply');
    await dialog.waitFor({ state: 'detached' });
    await status('none');
    const result = await page.evaluate(() => {
      const app = window.__appStore.getState();
      return { presets: app.selectedFilaments, colors: app.currentConfig.filament_colour.split(';'), device: window.__printerStore.getState().printers[0], error: app.engineError };
    });
    assert.equal(result.error, null);
    assert.equal(result.presets[0], before[0], 'unreported T0 stays unchanged');
    if (before[2]) assert.equal(result.presets[2], before[2], 'unreported T2 stays unchanged');
    assert.equal(result.presets.length, 4, 'missing intermediate slots preserve physical tool numbering');
    assert.match(result.presets[1], /PLA/);
    assert.match(result.presets[3], /PETG/);
    assert.equal(result.colors[1], '#119944');
    assert.equal(result.colors[3], '#2244BB');
    assert.deepEqual(result.device.filamentPresets, result.presets);
    assert.deepEqual(result.device.filamentColors, result.colors);
    assert.equal(mock.rpcMethods.filter(method => method === 'server.connection.identify').length, 2, 'the Device page and the dialog read the printer once each, also while the results are saved');

    // The saved printer gets another address while the dialog is open: that one is read, and its choices start anew.
    const chosen = dialog.locator('#sync-filament-0'), wait = { timeout: 15000 };
    const moveTo = port => {
      const saved = JSON.parse(localStorage.getItem('orca-printers'));
      saved.state.printers[0].print_host = `127.0.0.1:${port}`;
      localStorage.setItem('orca-printers', JSON.stringify(saved));
    };
    await page.click('#sync-printer-filaments');
    await dialog.getByText('T1: PLA').waitFor(wait);
    await chosen.selectOption(result.presets[3]);
    const tab = await page.context().newPage();
    await tab.route('**/tab', route => route.fulfill({ contentType: 'text/html', body: '' }));
    await tab.goto(`http://127.0.0.1:${port}/tab`);
    await tab.evaluate(moveTo, second.port);
    await dialog.getByText('T1: PETG').waitFor(wait);
    await dialog.getByText('T3: PLA').waitFor(wait);
    // It moves back, and this tab has not heard of it when Sync is clicked.
    await page.evaluate(moveTo, mock.port);
    await page.click('#sync-filaments-apply');
    await dialog.getByText('T1: PLA').waitFor(wait);
    assert.match(await chosen.inputValue(), /PLA/);
    assert.deepEqual(await page.evaluate(() => window.__printerStore.getState().printers[0].filamentPresets), result.presets, 'nothing is saved from the reading of the other printer');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await status('none');

    await page.evaluate(async bytes => {
      await window.__appStore.getState().importModelFile(new File([new Uint8Array(bytes)], 'cube.obj'));
      await window.__appStore.getState().startSlice();
    }, [...fs.readFileSync(new URL('../../../tests/data/20mm_cube.obj', import.meta.url))]);
    await page.click('#tab-prepare');
    await page.locator('#send-to-printer-btn.ds-btn--primary').waitFor();
    await page.reload();
    await page.waitForFunction(() => window.__appStore?.getState().isEngineReady && window.__appStore.getState().selectedFilaments.length === 4, null, { timeout: 90000 });
    const restored = await page.evaluate(() => ({ presets: window.__appStore.getState().selectedFilaments, colors: window.__appStore.getState().currentConfig.filament_colour.split(';') }));
    assert.deepEqual(restored.presets, result.presets);
    assert.deepEqual(restored.colors, result.colors);

    // The same printer with another preset, which has two nozzles: it has no place for T3.
    await page.click('#recovery-discard');
    await page.evaluate(async port => {
      await window.__appStore.getState().choosePrinter('Snapmaker J1 (0.4 nozzle)');
      await window.__printerStore.getState().savePrinter({ id: 'sync-test', name: 'Mock J1', vendor: 'Snapmaker', preset: 'Snapmaker J1 (0.4 nozzle)', host_type: 'moonraker', print_host: `127.0.0.1:${port}`, use_gateway: true });
    }, mock.port);
    await page.click('#sync-printer-filaments');
    await dialog.getByText('T1: PLA').waitFor(wait);
    await dialog.getByText('The selected printer has no nozzle for the other filaments.').waitFor(wait);
    assert.equal(await dialog.getByText(/^T3/).count(), 0);
    await page.click('#sync-filaments-apply');
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => [window.__appStore.getState().engineError, window.__appStore.getState().selectedFilaments.length]), [null, 2]);
    await status('none');
    assert.equal(mock.uploads.length, 0);
    assert.equal(mock.started.length, 0);
    assert.ok(mock.rpcMethods.every(method => ['server.connection.identify', 'server.info', 'printer.objects.list', 'printer.objects.subscribe', 'printer.objects.query', 'server.webcams.list', 'server.files.list', 'printer.info'].includes(method)));
    console.log(`${browserType.name()}: Moonraker discovery, sparse T1/T3 sync, native config and refresh recovery pass without printer writes`);
  } finally { await browser.close(); await mock.close(); await second.close(); }
}
await startServer(port, 'klipper-filament-sync');
try { await suite(chromium); if (process.env.SKIP_FIREFOX !== '1') await suite(firefox); } finally { await stopServer(port); }
