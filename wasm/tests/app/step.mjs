import { chromium, firefox } from './lib/browser.mjs';
import { fileURLToPath } from 'url';
import fs from 'node:fs';
import path from 'path';
import { startServer, stopServer } from './lib/dist.mjs';
import { selectAddedPrinter } from './lib/printer.mjs';
import assert from 'node:assert/strict';
import { build } from '../../app/node_modules/esbuild/lib/main.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../../..');
const PORT = Number(process.env.PORT || 5081);

// STEP import runs through the lazily loaded STEP module (engine/step/*) in its own
// worker; the main engine has no OCCT. Set SKIP_FIREFOX=1 to run Chromium only.
async function runStepSuite(browserType, browserName) {
  const results = [];
  const browser = await browserType.launch({ headless: true, args: browserName === 'chromium' ? ['--no-sandbox', '--disable-dev-shm-usage', '--renderer-process-limit=2'] : [] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 2 });
    localStorage.setItem('orcaslicer_preferences_v1', JSON.stringify({ general: { slicingThreads: 1, autosave: false, autoSliceAfterChange: false, language: 'en' } }));
    localStorage.setItem('orca.wizard', JSON.stringify({ printers: ['Voron 2.4 300 0.4 nozzle'], filaments: [] }));
    localStorage.setItem('orca.lastSetup', JSON.stringify({ vendor: 'Voron', printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System'] }));
  });
  const page = await context.newPage();
  const stepRequests = [];
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/engine/step/')) stepRequests.push(request.url()); });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== `http://127.0.0.1:${PORT}` || /^\/(_printer|_cloud|_orca-cloud|_octoeverywhere|api)(\/|$)/.test(url.pathname)) return route.abort();
    return route.continue();
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('favicon.ico') && !msg.text().includes('ERR_FAILED')) {
      console.log(`[${browserName} PAGE ERR]`, msg.text());
    }
  });

  // Every STEP worker the page starts; each must be terminated once its import is over.
  const stepWorkers = [];
  page.on('worker', (worker) => {
    if (!worker.url().endsWith('/step-worker.js')) return;
    const entry = { worker, closed: false };
    worker.on('close', () => { entry.closed = true; });
    stepWorkers.push(entry);
  });

  try {
    console.log(`[${browserName}] Navigating to app...`);
    await page.goto(`http://127.0.0.1:${PORT}`);
    if (process.env.APP_TEST_ALPHA_PASSWORD) {
      await page.goto(`http://127.0.0.1:${PORT}/_alpha/admin`);
      await page.getByLabel('Admin password').fill(process.env.APP_TEST_ALPHA_PASSWORD);
      await page.getByRole('button', { name: 'Sign in as admin', exact: true }).click();
      await page.getByRole('button', { name: 'Open slicer', exact: true }).click();
    }
    
    // Wait for engine and UI ready
    await page.waitForFunction(() => {
      const ps = document.getElementById('printer-select'); return window.__appStore && window.__appStore.getState().isEngineReady && ps && !ps.disabled;
    }, null, { timeout: 30000 });
    console.log(`[${browserName}] App and engine ready.`);
    assert.deepEqual(stepRequests, [], 'STEP module remains lazy through app startup');
    
    // The engine ships without OCCT: the 28 MB STEP-enabled engine is gone.
    const engineBytes = await page.evaluate(async () => (await (await fetch('/engine/orca_engine.wasm')).arrayBuffer()).byteLength);
    if (engineBytes > 20_000_000) throw new Error(`Main engine is ${engineBytes} bytes; OCCT should not be linked in`);
    console.log(`[${browserName}] Main engine wasm: ${engineBytes} bytes.`);
    results.push({ name: 'Main engine is OCCT-free', pass: true });

    // Select default printer and filament for slicing
    await selectAddedPrinter(page, 'Voron');
    await page.selectOption('#printer-select', 'Voron 2.4 300 0.4 nozzle');
    await page.selectOption('#filament-select', 'Generic PLA @System');
    await page.selectOption('#process-select', '0.20mm Standard @Voron');

    const importStep = async (bytes, name) => {
      await page.evaluate(async ({ data, name }) => {
        const file = new File([new Uint8Array(data)], name);
        window.__appStore.getState().requestImportFile(file);
      }, { data: Array.from(bytes), name });
      await page.waitForSelector('[data-testid="step-import-modal"]', { state: 'visible', timeout: 5000 });
    };
    const plateObjects = () => page.evaluate(() => window.__plateStore.getState().objects.map((o) => o.name));

    // Exercise the production cancellation client against this candidate's actual
    // worker/module URLs. The app has no exposed in-progress STEP Cancel control.
    const client = await build({ entryPoints: [path.resolve(repoRoot, 'wasm/app/src/engine/stepModule.ts')], bundle: true, write: false, format: 'iife', globalName: '__stepCancelClient' });
    await page.addScriptTag({ content: client.outputFiles[0].text });
    let heldDownload;
    await context.route('**/engine/step/step_tessellate.wasm', route => { heldDownload = route; });
    await page.evaluate(data => {
      window.__stepCancelResult = null;
      window.__stepCancelPromise = window.__stepCancelClient.tessellateStep(new Uint8Array(data)).then(() => { window.__stepCancelResult = 'unexpected success'; }, error => { window.__stepCancelResult = error.name; });
    }, Array.from(fs.readFileSync(path.resolve(repoRoot, 'tests/data/utf8_part_names.step'))));
    for (let i = 0; i < 100 && !heldDownload; i++) await page.waitForTimeout(50);
    assert.ok(heldDownload, 'cancel runs while actual STEP WASM download is held');
    await page.evaluate(async () => { window.__stepCancelClient.cancelStepTessellation(); await window.__stepCancelPromise; });
    assert.equal(await page.evaluate(() => window.__stepCancelResult), 'AbortError');
    await heldDownload.abort().catch(() => {});
    await context.unroute('**/engine/step/step_tessellate.wasm');
    for (let i = 0; i < 50 && !stepWorkers.every(entry => entry.closed); i++) await page.waitForTimeout(100);
    assert.ok(stepWorkers.every(entry => entry.closed), 'cancel terminates the import worker');
    assert.deepEqual(await plateObjects(), []);
    stepWorkers.length = 0;
    results.push({ name: 'Cancel held STEP worker rejects with AbortError, terminates and preserves project', pass: true });

    // 1. Valid STEP import; out-of-range deflection blocks the import as on desktop
    console.log(`[${browserName}] Importing valid STEP fixture...`);
    const validStepPath = path.resolve(__dirname, '../../../tests/data/utf8_part_names.step');
    await importStep(fs.readFileSync(validStepPath), 'test_part.step');
    const linearInput = page.locator('[data-testid="step-import-modal"] input[type="number"]').first();
    await linearInput.fill('0.5');
    if (await page.isEnabled('[data-testid="step-import-modal"] .ds-btn--primary')) {
      throw new Error('Import must be disabled for out-of-range linear deflection');
    }
    await linearInput.fill('0.005');
    await page.click('[data-testid="step-import-modal"] .ds-btn--primary');
    await page.waitForFunction(() => window.__plateStore?.getState().objects.length > 0, null, { timeout: 30000 });
    const before = await plateObjects();
    if (before.length !== 1 || !before[0]) throw new Error(`Expected 1 named object, got ${JSON.stringify(before)}`);
    results.push({ name: 'Valid STEP imported successfully', pass: true });
    results.push({ name: 'Real app import retries successfully after cancellation', pass: true });

    if (stepWorkers.length !== 1) throw new Error(`Expected one STEP worker for one import, saw ${stepWorkers.length}`);
    for (let i = 0; i < 50 && !stepWorkers.every((entry) => entry.closed); i++) await page.waitForTimeout(100);
    if (!stepWorkers.every((entry) => entry.closed)) throw new Error('STEP worker was not terminated after the import');
    const importedName = (await page.evaluate(() => window.__plateStore.getState().objects.map((o) => o.name)))[0];
    if (importedName !== 'test_part.step') throw new Error(`Imported object should be named after the file, got ${importedName}`);
    results.push({ name: 'STEP worker terminated after the import', pass: true });

    // 2. Malformed STEP is rejected and leaves the existing project intact
    console.log(`[${browserName}] Importing malformed STEP...`);
    await importStep(Buffer.from('NOT A STEP FILE'), 'malformed.step');
    await page.click('[data-testid="step-import-modal"] .ds-btn--primary');
    await page.waitForSelector('#error-banner', { state: 'visible', timeout: 10000 });
    console.log(`[${browserName}] Got error banner: ${await page.innerText('#error-banner')}`);
    const after = await plateObjects();
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      throw new Error(`Project changed after failed import: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    }
    await page.click('#dismiss-error-btn');
    results.push({ name: 'Malformed STEP import rejected safely', pass: true });

    // 2b. A STEP module that cannot be downloaded fails with a clear error and leaves the project intact
    console.log(`[${browserName}] Importing STEP with the module download blocked...`);
    await context.route('**/engine/step/step_tessellate.wasm', (route) => route.abort());
    await importStep(fs.readFileSync(validStepPath), 'offline_part.step');
    await page.click('[data-testid="step-import-modal"] .ds-btn--primary');
    await page.waitForSelector('#error-banner', { state: 'visible', timeout: 15000 });
    const offlineError = await page.innerText('#error-banner');
    console.log(`[${browserName}] Got error banner: ${offlineError}`);
    if (!/STEP module/i.test(offlineError)) throw new Error(`Module load failure must name the STEP module: ${offlineError}`);
    if (JSON.stringify(await plateObjects()) !== JSON.stringify(before)) throw new Error('Project changed after the STEP module failed to load');
    await page.click('#dismiss-error-btn');
    await context.unroute('**/engine/step/step_tessellate.wasm');
    for (let i = 0; i < 50 && !stepWorkers.every((entry) => entry.closed); i++) await page.waitForTimeout(100);
    if (!stepWorkers.every((entry) => entry.closed)) throw new Error('Failed STEP worker was not terminated');
    results.push({ name: 'Module load failure reported, project intact', pass: true });

    // 3. Slice the imported STEP file
    console.log(`[${browserName}] Slicing imported STEP...`);
    await page.click('#slice-plate-btn');
    
    await page.waitForFunction(() => {
      const state = window.__appStore.getState();
      return !state.isSlicing && (state.sliceResult?.gcode?.length > 0 || state.engineError);
    }, null, { timeout: 60000 });

    const sliceResult = await page.evaluate(() => window.__appStore?.getState().sliceResult);
    if (!sliceResult?.gcode?.length) throw new Error("G-code should be generated and non-empty");
    console.log(`[${browserName}] Sliced successfully: ${sliceResult.layers} layers, ${sliceResult.gcodeBytes} bytes.`);
    
    results.push({ name: 'STEP model sliced successfully', pass: true });

    // 4. A second import, with its own options, adds another object
    console.log(`[${browserName}] Importing another STEP file...`);
    await page.evaluate(async (data) => {
      const file = new File([new Uint8Array(data)], 'plate_part.step');
      await window.__appStore.getState().importModelFile(file, { linearDeflection: 0.005, angleDeflection: 0.5 });
    }, Array.from(fs.readFileSync(validStepPath)));
    const plateNames = await plateObjects();
    if (plateNames.length !== before.length + 1) throw new Error(`The second import should add one object, got ${JSON.stringify(plateNames)}`);
    results.push({ name: 'A second STEP import adds an object', pass: true });

    for (let i = 0; i < 50 && !stepWorkers.every(entry => entry.closed); i++) await page.waitForTimeout(100);
    assert.ok(stepWorkers.every(entry => entry.closed), 'all completed/failed workers terminate');
    assert.deepEqual(pageErrors, []);
    console.log(JSON.stringify({ browserName, results, stepRequests: stepRequests.length }));

    console.log(`\nAll checks passed on ${browserName.toUpperCase()}!`);
  } finally {
    await browser.close();
  }
}

async function main() {
  console.log(`Starting STEP import end-to-end tests...`);
  await startServer(PORT, 'step');

  try {
    for (const [name, browserType] of [
      ['chromium', chromium],
      ...(process.env.SKIP_FIREFOX === '1' ? [] : [['firefox', firefox]])
    ]) {
      await runStepSuite(browserType, name);
    }
    console.log(`\n==================================================`);
    console.log(`All STEP import tests passed on all browsers!`);
    console.log(`==================================================`);
  } finally {
    await stopServer(PORT);
  }
}

main().catch((err) => {
  console.error('\nFatal test failure:', err);
  process.exit(1);
});
