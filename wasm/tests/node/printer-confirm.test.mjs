import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';

const resolveDir = new URL('../../app', import.meta.url).pathname;
let browser, server, origin;

// The real Device panel, send dialog, confirmations and saved printers, with a printer adapter that only records.
before(async () => {
  const stubs = {
    session: `import {usePrinterConnectionStore as store} from '${resolveDir}/src/printers/connectionStore';
      export const getCurrentPrinterApi=()=>store.getState().activeApi; export const reconnectPrinterSession=()=>{};`,
    api: 'export const createPrinterApi=printer=>({upload:options=>window.fixture.upload(printer,options)});',
    i18n: `export const translate=(s,v={})=>s.replace(/{{(\\w+)}}/g,(_,k)=>v[k]); export const useTranslation=()=>({t:translate,language:'en'});`,
    appStore: `import {create} from 'zustand';
      export const useAppStore=create(()=>({selectedPrinter:'',isEngineReady:true,isSelectingPreset:false,userPresets:[],selectedUserPresets:{filaments:[]},presetConfig:{},currentConfig:{},modelFile:null,sliceResult:null}));`,
    exportGcode: 'export const getExportGcodePayload=async()=>{ await window.fixture.preparing?.(); return {gcode:window.fixture.gcode}; };',
    history: `export const OUT_OF_STEP='The last change failed halfway. Open your project again.'; export const isInStep=()=>!window.fixture.outOfStep;`,
    orcaEngine: "import {create} from 'zustand'; export const useEngineStatus=create(()=>({stopped:false}));",
    useMobile: 'export const useMobile=()=>false;',
  };
  const result = await build({ stdin: { contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {DevicePanel} from './src/printers/DevicePanel';
    import {SendToPrinterDialog} from './src/printers/SendToPrinterDialog';
    import {usePrinterConnectionStore as store} from './src/printers/connectionStore';
    import {useAppStore} from './src/store/appStore';
    import {useEngineStatus} from './src/engine/orcaEngine';
    import {ConfirmHost} from './src/components/ModalBackdrop';
    const calls = [];
    const printer = id => ({ id, name: 'Printer ' + id, host_type: 'moonraker', print_host: id + '.invalid', use_gateway: true });
    const printing = { state: 'printing', heaters: [{ id: 'extruder', kind: 'extruder', label: 'Nozzle', current: 20, target: 0 }], fans: [] };
    const record = name => async (...args) => { calls.push([name, ...args.filter(arg => typeof arg !== "function")]); };
    const api = { connect: () => () => {}, pausePrint: record('pause'), cancelPrint: record('cancel'), setTemperature: record('heat') };
    let root, view, layout = 0;
    window.fixture = {
      calls, store, app: useAppStore, engine: useEngineStatus, api, printing, gcode: new Uint8Array([71]),
      // Tests hold a transfer here: while the file is prepared, or while it is uploaded.
      preparing: undefined, uploading: undefined,
      hold(step) { this[step] = () => new Promise(resolve => { this.release = resolve; }); },
      async upload(to, options) {
        calls.push(['upload', to.print_host, options.filename, options.print]);
        await this.uploading?.();
        if (this.failure) throw Object.assign(new Error(this.failure.text), this.failure);
        if (!options.print || this.outcome) return this.outcome;
        options.beforeStart?.();
        calls.push(['start', to.print_host]);
      },
      outcome: undefined,
      show(next) {
        view = next;
        store.setState({ printers: [printer('a'), printer('b')], selectedPrinterId: 'a', activeApi: api, status: 'online',
          monitoringPaused: false, liveState: printing, cachedState: printing, sendDialogOpen: view === 'send' });
        root = createRoot(document.getElementById('root'));
        this.changeLayout();
      },
      /** Another layout has its own copy of the panel and the dialog. */
      changeLayout() {
        root.render(<React.Fragment key={++layout}><ConfirmHost/>{view === 'send'
          ? <SendToPrinterDialog getGcode={() => window.fixture.gcode} defaultFilename="cube.gcode"/> : <DevicePanel active={true}/>}</React.Fragment>);
      },
      /** Changes the saved printer 'a'. */
      change(fields) { store.setState(s => ({ printers: s.printers.map(p => p.id === 'a' ? { ...p, ...fields } : p) })); },
      /** Another tab removes the printer 'a'. */
      removeElsewhere() {
        const printers = store.getState().printers.filter(p => p.id !== 'a');
        localStorage.setItem('orca-printers', JSON.stringify({ version: 2, state: { printers, selectedPrinterId: 'b' } }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'orca-printers' }));
      }
    };`, resolveDir, loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', write: false, outdir: 'out',
    external: ['/fonts/*', '/icons/*'], define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /\// }, args => { const name = args.path.split('/').at(-1); if (name in stubs) return { path: name, namespace: 'stub' }; });
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], resolveDir, loader: 'tsx' }));
    } }] });
  const js = result.outputFiles.find(file => file.path.endsWith('.js')).text;
  server = http.createServer((req, res) => {
    if (req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<div id="root"></div><script>${js}</script>`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); server?.closeAllConnections(); server?.close(); });

async function open(t, view, context) {
  if (!context) {
    context = await browser.newContext();
    context.setDefaultTimeout(4000);
    t.after(() => context.close());
  }
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(view => window.fixture.show(view), view);
  return page;
}
const calls = page => page.evaluate(() => window.fixture.calls);
const shows = (page, text) => page.getByText(text).first().waitFor();
/** What the printer reports now; null for a lost connection. */
const reports = (page, state) => page.evaluate(state => window.fixture.store.setState(
  { status: state ? 'online' : 'error', liveState: state && { ...window.fixture.printing, ...state } }), state);
const change = (page, fields) => page.evaluate(fields => window.fixture.change(fields), fields);
const hold = (page, step) => page.evaluate(step => window.fixture.hold(step), step);
const release = async page => {
  await page.waitForFunction(() => window.fixture.release);
  await page.evaluate(() => { window.fixture.release(); window.fixture.release = undefined; });
};
const sent = (page, text) => page.locator('#send-result', { hasText: text }).waitFor();
const uploading = page => page.getByText('Uploading', { exact: true }).waitFor();

test('a question about a control is withdrawn as soon as it no longer fits the printer', async t => {
  const page = await open(t, 'device');
  const question = page.getByTestId('confirm-dialog');
  const ask = async () => { await page.locator('#control-cancel').click(); await question.waitFor(); };
  await ask();
  await reports(page, null);
  await question.waitFor({ state: 'detached' });
  await shows(page, 'The printer is not connected. Nothing was sent.');

  // The print finished while the question was open.
  await reports(page, {});
  await ask();
  await reports(page, { state: 'ready' });
  await question.waitFor({ state: 'detached' });
  await shows(page, 'The printer state changed. Nothing was sent.');

  // The next job is already running.
  await reports(page, { file: 'one.gcode' });
  await ask();
  await reports(page, { file: 'two.gcode' });
  await question.waitFor({ state: 'detached' });
  await shows(page, 'The printer state changed. Nothing was sent.');

  // The same file again is another job, where the printer numbers them.
  await reports(page, { file: 'two.gcode', jobId: 41 });
  await ask();
  await reports(page, { file: 'two.gcode', jobId: 42 });
  await question.waitFor({ state: 'detached' });
  await reports(page, { file: 'two.gcode' });

  await page.locator('#control-temp-nozzle-input').fill('280');
  await page.locator('#control-temp-nozzle-set').click();
  await question.waitFor();
  await reports(page, null);
  await question.waitFor({ state: 'detached' });
  assert.deepEqual(await calls(page), []);

  // A paused print is still the same one.
  await reports(page, { file: 'two.gcode' });
  await ask();
  await reports(page, { file: 'two.gcode', state: 'paused' });
  await page.getByTestId('confirm-ok').click();
  await question.waitFor({ state: 'detached' });
  assert.deepEqual(await calls(page), [['cancel']]);
});

test('a control waits for a fresh state where the driver asks for one, and has to fit it', async t => {
  const page = await open(t, 'device');
  await page.evaluate(() => {
    window.fixture.api.refreshState = async () => {
      window.fixture.calls.push(['refresh']);
      if (!window.fixture.answer) throw new Error('The printer did not answer.');
      window.fixture.store.setState({ liveState: { ...window.fixture.printing, ...window.fixture.answer } });
    };
    window.fixture.answer = { file: 'next.gcode' };
  });
  await page.locator('#control-pause').click();
  await shows(page, 'The printer state changed. Nothing was sent.');
  await page.locator('#control-cancel').click();
  await page.evaluate(() => { window.fixture.answer = undefined; });
  await page.getByTestId('confirm-ok').click();
  await shows(page, 'The printer did not answer.');
  assert.deepEqual(await calls(page), [['refresh'], ['refresh']]);

  await page.evaluate(() => { window.fixture.answer = { file: 'next.gcode' }; });
  await page.locator('#control-pause').click();
  await page.waitForFunction(() => window.fixture.calls.length === 4);
  assert.deepEqual((await calls(page)).slice(2), [['refresh'], ['pause']]);
});

test('the controls send one command at a time; Cancel print goes ahead of a waiting one, and only once', async t => {
  const page = await open(t, 'device');
  await page.evaluate(() => {
    const { api, calls } = window.fixture;
    window.fixture.answers = [];
    api.refreshState = () => { calls.push(['refresh']); return new Promise(resolve => window.fixture.answers.push(resolve)); };
  });
  const heat = async degrees => {
    await page.locator('#control-temp-nozzle-input').fill(degrees);
    await page.locator('#control-temp-nozzle-set').click();
  };
  const answer = index => page.evaluate(index => window.fixture.answers[index](), index);
  await heat('200');
  await shows(page, 'Waiting for the printer...');
  await page.locator('#control-pause').click();
  await heat('200');
  await heat('280');
  assert.equal(await page.getByTestId('confirm-dialog').count(), 0);
  assert.deepEqual(await calls(page), [['refresh']]);

  await page.locator('#control-cancel').click();
  await page.getByTestId('confirm-ok').click();
  await page.waitForFunction(() => window.fixture.answers.length === 2);
  // The stop is on its way: another click on it does nothing.
  await page.locator('#control-cancel').click();
  assert.equal(await page.getByTestId('confirm-dialog').count(), 0);
  // The printer answers the command that waited before, and the stop.
  await answer(0);
  await answer(1);
  await page.getByText('Waiting for the printer...').waitFor({ state: 'detached' });
  assert.deepEqual(await calls(page), [['refresh'], ['refresh'], ['cancel']]);
  assert.equal(await page.locator('#device-control-error').count(), 0);

  await heat('200');
  await page.waitForFunction(() => window.fixture.answers.length === 3);
  await answer(2);
  await page.waitForFunction(() => window.fixture.calls.length === 5);
  assert.equal((await calls(page))[4][0], 'heat');
});

test('a control is checked again before each request of a driver that sends it twice', async t => {
  const page = await open(t, 'device');
  await page.evaluate(() => {
    // As Prusa Connect does when the first request needs a new sign-in: the next job starts meanwhile.
    window.fixture.api.cancelPrint = async beforeSend => {
      beforeSend();
      window.fixture.store.setState({ liveState: { ...window.fixture.printing, file: 'next.gcode' } });
      beforeSend();
      window.fixture.calls.push(['cancel']);
    };
  });
  await page.locator('#control-cancel').click();
  await page.getByTestId('confirm-ok').click();
  await shows(page, 'The printer state changed. Nothing was sent.');
  assert.deepEqual(await calls(page), []);
});

test('a print confirmation belongs to one printer record and one G-code', async t => {
  const page = await open(t, 'send');
  const confirm = page.locator('#send-print-confirm');
  const ask = async () => { await page.locator('#send-print').click(); await confirm.waitFor(); };

  await ask();
  await change(page, { print_host: 'moved.invalid' });
  await confirm.waitFor({ state: 'detached' });

  await ask();
  await page.evaluate(() => { window.fixture.gcode = new Uint8Array([72]); window.fixture.app.setState({ sliceResult: {} }); });
  await confirm.waitFor({ state: 'detached' });

  await ask();
  // The dialog must not move on to the next printer by itself.
  await page.evaluate(() => window.fixture.removeElsewhere());
  await confirm.waitFor({ state: 'detached' });
  await page.locator('#send-printer-gone').waitFor();
  assert.equal(await page.locator('#send-printer').inputValue(), 'a');
  assert.equal(await page.locator('#send-upload').isDisabled(), true);
  assert.equal(await page.locator('#send-print').isDisabled(), true);
  assert.deepEqual(await calls(page), []);
});

test('a confirmation is used once, and an unclear failure says the print may have started', async t => {
  const page = await open(t, 'send');
  const confirm = page.locator('#send-print-confirm');
  await page.evaluate(() => { window.fixture.failure = { text: 'The printer gateway did not answer.' }; });
  await page.locator('#send-print').click();
  await confirm.click();
  await shows(page, 'The print may already have started. Check the printer before choosing Print again.');
  assert.equal(await confirm.count(), 0);
  assert.deepEqual(await calls(page), [['upload', 'a.invalid', 'cube.gcode', true]]);

  // A definite refusal says only that.
  await page.evaluate(() => { window.fixture.failure = { text: 'Refused by the printer.', status: 409 }; });
  await page.locator('#send-print').click();
  await confirm.click();
  await page.locator('#send-result', { hasText: 'Refused by the printer.' }).waitFor();
  assert.doesNotMatch(await page.locator('#send-result').innerText(), /may already have started/);
  assert.equal((await calls(page)).length, 2);
});

test('the dialog tells a queued, a stored and an unknown print from a started one', async t => {
  const page = await open(t, 'send');
  for (const [outcome, text, ok] of [['queued', 'The print waits in the queue of the printer.', 'true'], ['stored', 'but the print did not start.', 'false'],
    ['unknown', 'The printer did not say whether the print started.', null], [undefined, 'The print is starting.', 'true']]) {
    await page.evaluate(outcome => { window.fixture.outcome = outcome; }, outcome);
    await page.locator('#send-print').click();
    await page.locator('#send-print-confirm').click();
    await sent(page, text);
    assert.equal(await page.locator('#send-result').getAttribute('data-ok'), ok);
  }
});

test('removing the last printer during a transfer hides neither the transfer nor its result', async t => {
  const page = await open(t, 'send');
  await change(page, { octoeverywhere: { mode: 'remote', connection: { connectionId: 'one', printerId: 'garage' } } });
  await page.evaluate(() => window.fixture.store.setState(s => ({ printers: s.printers.slice(0, 1) })));
  await hold(page, 'uploading');
  const remove = () => page.evaluate(() => window.fixture.store.getState().deletePrinter('a'));
  await page.locator('#send-upload').click();
  await page.waitForFunction(() => window.fixture.calls.length === 1);
  await remove();
  await uploading(page);
  assert.equal(await page.locator('#send-add-printer').count(), 0);
  assert.equal(await page.locator('#send-close').isDisabled(), true);
  // It still belongs to the remote printer that it was started for.
  assert.equal(await page.getByRole('button', { name: 'Cancel upload' }).count(), 1);
  await page.evaluate(() => { window.fixture.failure = { text: 'The printer gateway did not answer.' }; });
  await release(page);
  await sent(page, 'The printer gateway did not answer.');
  await page.locator('#send-close').click();
  await page.evaluate(() => window.fixture.store.setState({ sendDialogOpen: true }));
  await page.locator('#send-add-printer').waitFor();
});

test('a running transfer survives a change of layout, and no second one starts for that printer in any tab', async t => {
  const page = await open(t, 'send');
  await hold(page, 'uploading');
  await page.locator('#send-filename').fill('my part (2).gcode');
  await page.locator('#send-upload').click();
  await page.waitForFunction(() => window.fixture.calls.length === 1);
  await page.evaluate(() => window.fixture.changeLayout());
  await uploading(page);
  assert.equal(await page.locator('#send-filename').inputValue(), 'my part (2).gcode');
  assert.equal(await page.locator('#send-upload').isDisabled(), true);
  assert.equal(await page.locator('#send-print').isDisabled(), true);

  const other = await open(t, 'send', page.context());
  await other.locator('#send-upload').click();
  await sent(other, 'A file is already being sent to this printer, here or in another tab. Nothing was sent.');
  assert.deepEqual(await calls(other), []);
  await other.locator('#send-printer').selectOption('b');
  await other.locator('#send-upload').click();
  await sent(other, 'Sent to Printer b.');

  await release(page);
  await sent(page, 'Sent to Printer a.');
  assert.deepEqual(await calls(page), [['upload', 'a.invalid', 'my part (2).gcode', false]]);
  await other.locator('#send-printer').selectOption('a');
  await other.locator('#send-upload').click();
  await sent(other, 'Sent to Printer a.');
});

test('a print does not start on a printer that was changed or removed during the upload', async t => {
  const page = await open(t, 'send');
  await hold(page, 'uploading');
  for (const [i, meanwhile] of [() => change(page, { print_host: 'moved.invalid' }), () => page.evaluate(() => window.fixture.removeElsewhere())].entries()) {
    await page.locator('#send-print').click();
    await page.locator('#send-print-confirm').click();
    await page.waitForFunction(count => window.fixture.calls.length === count, i + 1);
    await meanwhile();
    await release(page);
    await sent(page, 'The printer was changed or removed meanwhile. Nothing was started.');
    assert.doesNotMatch(await page.locator('#send-result').innerText(), /may already have started/);
  }
  assert.deepEqual((await calls(page)).map(([name]) => name), ['upload', 'upload']);
});

test('a file for a remote printer is not sent once the record points to another connection', async t => {
  const page = await open(t, 'send');
  const connection = { connectionId: 'one', printerId: 'garage' };
  await change(page, { octoeverywhere: { mode: 'remote', connection } });
  await hold(page, 'preparing');
  for (const next of [{ ...connection, connectionId: 'two' }, { ...connection, connectionId: 'two', printerId: 'office' }]) {
    await page.locator('#send-upload').click();
    await uploading(page);
    await change(page, { octoeverywhere: { mode: 'remote', connection: next } });
    await release(page);
    await sent(page, 'The printer or the G-code changed. Nothing was sent.');
  }
  assert.deepEqual(await calls(page), []);
});

test('G-code goes only to a printer whose profile is the one it was sliced for', async t => {
  const page = await open(t, 'send');
  const confirm = page.locator('#send-print-confirm');
  const wrong = page.locator('#send-wrong-profile');
  const ask = async () => { await page.locator('#send-print').click(); await confirm.waitFor(); };
  await page.evaluate(() => {
    const profile = (name, values) => ({ kind: 'printer', name, inherits: 'Voron 300', values });
    window.fixture.app.setState({ selectedPrinter: 'Voron 350', selectedUserPresets: { filaments: [], printer: { id: '1', system: 'Voron 300', values: { nozzle_type: 'brass', printable_area: '350' } } },
      userPresets: [profile('Voron 350', { printable_area: '350', nozzle_type: 'brass' }),
      profile('Voron 350 garage', { nozzle_type: 'brass', printable_area: '350', print_host: 'garage.invalid', printer_notes: 'In the garage' })] });
    window.fixture.change({ preset: 'Voron 350' });
  });

  // The stock profile is the parent of the one in use, with a smaller bed.
  await ask();
  await change(page, { preset: 'Voron 300' });
  await confirm.waitFor({ state: 'detached' });
  await wrong.filter({ hasText: 'The G-code was sliced for Voron 350, but Printer a uses Voron 300.' }).waitFor();
  assert.equal(await page.locator('#send-upload').isDisabled(), true);
  assert.equal(await page.locator('#send-print').isDisabled(), true);

  // Another name, address and note leave the G-code as it is.
  await change(page, { preset: 'Voron 350 garage' });
  await wrong.waitFor({ state: 'detached' });
  await ask();
  await page.evaluate(() => window.fixture.app.setState(s => ({ userPresets: s.userPresets.map(p =>
    p.name === 'Voron 350 garage' ? { ...p, values: { ...p.values, printable_area: '250' } } : p) })));
  await confirm.waitFor({ state: 'detached' });
  await wrong.waitFor();

  // Checked again right before sending.
  await change(page, { preset: 'Voron 350' });
  await hold(page, 'preparing');
  await page.locator('#send-upload').click();
  await uploading(page);
  await change(page, { preset: 'Voron 300' });
  await release(page);
  await sent(page, 'The printer or the G-code changed. Nothing was sent.');
  assert.deepEqual(await calls(page), []);
});

test('G-code is compared with the profile as it is now, also under the same name', async t => {
  const page = await open(t, 'send');
  const wrong = page.locator('#send-wrong-profile').filter({ hasText: 'The G-code was sliced with other printer settings than the profile Mine has now.' });
  const print = page.locator('#send-print');
  const app = state => page.evaluate(state => window.fixture.app.setState(state), state);
  const mine = (inherits, values = {}) => ({ userPresets: [{ kind: 'printer', id: '1', name: 'Mine', inherits, values }] });
  const sliced = { nozzle_diameter: '0.4', printable_area: '0x0,300x0,300x300,0x300', printable_height: '300', machine_start_gcode: 'G28' };
  await app({ selectedPrinter: 'Mine', selectedUserPresets: { printer: { id: '1', system: 'Voron 0.4', values: { nozzle_type: 'brass' } }, filaments: [] },
    presetConfig: sliced, currentConfig: { ...sliced, machine_start_gcode: 'G28 ; mine' }, ...mine('Voron 0.4', { nozzle_type: 'brass', printer_notes: 'In the garage' }) });
  await change(page, { preset: 'Mine' });
  await print.click();
  await page.locator('#send-print-confirm').waitFor();

  // Another tab puts the profile on a machine with a smaller nozzle, or changes a value in it.
  for (const other of [mine('Voron 0.2', { nozzle_type: 'brass' }), mine('Voron 0.4', { nozzle_type: 'brass', printable_area: '0x0,120x0,120x120,0x120' })]) {
    await app(other);
    await wrong.waitFor();
    assert.equal(await page.locator('#send-print-confirm').count(), 0);
    assert.equal(await print.isDisabled(), true);
    assert.equal(await page.locator('#send-upload').isDisabled(), true);
    await app(mine('Voron 0.4', { nozzle_type: 'brass' }));
    await wrong.waitFor({ state: 'detached' });
  }
  // The machine was changed for this project only.
  for (const change of [{ nozzle_diameter: '0.6' }, { printable_area: '0x0,350x0,350x350,0x350' }, { printable_height: '350' }]) {
    await app({ currentConfig: { ...sliced, ...change } });
    await wrong.waitFor();
    await app({ currentConfig: sliced });
    await wrong.waitFor({ state: 'detached' });
  }
  // An opened G-code file does not say what it was sliced with.
  await app({ ...mine('Voron 0.2'), modelFile: { name: 'opened.gcode' } });
  await wrong.waitFor({ state: 'detached' });
});

test('choosing another profile in the app during the upload does not stop the print', async t => {
  const page = await open(t, 'send');
  const profile = name => page.evaluate(name => window.fixture.app.setState({ selectedPrinter: name }), name);
  await change(page, { preset: 'Voron 350' });
  await profile('Voron 350');
  await hold(page, 'uploading');
  await page.locator('#send-print').click();
  await page.locator('#send-print-confirm').click();
  await page.waitForFunction(() => window.fixture.calls.length === 1);
  await profile('Voron 300');
  await release(page);
  await sent(page, 'Sent to Printer a. The print is starting.');
  assert.deepEqual((await calls(page)).map(([name]) => name), ['upload', 'start']);
});

test('nothing is sent once the slicing engine has stopped', async t => {
  const page = await open(t, 'send');
  await hold(page, 'preparing');
  await page.locator('#send-upload').click();
  await uploading(page);
  await page.evaluate(() => window.fixture.engine.setState({ stopped: true }));
  await release(page);
  await sent(page, 'The slicing engine stopped. Restart it to continue.');
  await page.locator('#send-engine-stopped').waitFor();
  assert.equal(await page.locator('#send-upload').isDisabled(), true);
  assert.equal(await page.locator('#send-print').isDisabled(), true);
  assert.deepEqual(await calls(page), []);
});

test('nothing is sent when a change failed halfway while the file was prepared', async t => {
  const page = await open(t, 'send');
  await hold(page, 'preparing');
  await page.locator('#send-upload').click();
  await uploading(page);
  await page.evaluate(() => { window.fixture.outOfStep = true; });
  await release(page);
  await sent(page, 'The last change failed halfway. Open your project again.');
  assert.deepEqual(await calls(page), []);
});
