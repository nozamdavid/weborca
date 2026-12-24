import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import OrcaEngine from '../../web/orca-engine.js';
import { createEngineCore } from '../../web/engine-core.js';
import { prepareEngineAssets } from '../../web/engine-assets.js';

function fakeWorker() {
  return {
    messages: [], terminated: 0,
    postMessage(message) { this.messages.push(message); },
    terminate() { this.terminated++; }
  };
}

function workerDispatcher(core, reply, globals = {}) {
  const source = fs.readFileSync(new URL('../../web/engine-worker.js', import.meta.url), 'utf8')
    .replace("import { createEngineCore } from './engine-core.js';", '')
    .replace("import { prepareEngineAssets } from './engine-assets.js';", '')
    .replace('let core = null;', 'let core = injectedCore;');
  const context = { injectedCore: core, prepareEngineAssets, self: {}, Uint8Array, AbortController, postMessage: reply, console, ...globals };
  context.self.navigator ??= { locks: { request: async () => {} } };
  vm.runInNewContext(source, context);
  return context.self.onmessage;
}

test('writeFile transfers a byte subview without another worker allocation', async () => {
  const backing = new Uint8Array([90, 91, 12, 13, 14, 92]);
  const view = backing.subarray(2, 5);
  let received;
  const dispatch = workerDispatcher({ writeFile(path, bytes) {
    assert.equal(path, '/models/subview.bin');
    assert.strictEqual(bytes, received.args.bytes);
    assert.equal(bytes.byteOffset, 2);
    assert.equal(bytes.buffer.byteLength, 6);
    assert.deepEqual([...bytes], [12, 13, 14]);
  } }, message => worker.onmessage({ data: message }));
  const worker = fakeWorker();
  worker.postMessage = (message, transfer) => {
    received = structuredClone(message, { transfer });
    void dispatch({ data: received });
  };
  const engine = new OrcaEngine(worker, {});
  await engine.writeFile('/models/subview.bin', view);
  assert.equal(backing.buffer.byteLength, 0, 'Public writeFile transfers ownership');
  engine.dispose();
});

// Delayed native consumption exposes writes made before a queued import executes.
async function delayedCore() {
  const files = new Map(), jobs = [], results = new Map(), nativeQueue = [], readableAt = new Map();
  let nextId = 0, active = null, canceled = null;
  function startNext() {
    if (active !== null || !nativeQueue.length) return;
    nativeQueue.shift()();
  }
  class Engine {
    submit(op, json) {
      const id = ++nextId, args = JSON.parse(json);
      jobs.push({ op, args });
      readableAt.set(id, Date.now() + 35);
      nativeQueue.push(() => {
        active = id;
        setTimeout(() => {
          let result = {};
          if (op === 'loadModel' || op === 'addModel' || op === 'loadStepMesh') {
            result = { bytes: [...files.get(args.path)], name: args.name || args.path.split('/').pop() };
            if (op === 'loadStepMesh') files.delete(args.path);
          }
          if (op === 'slice') {
            if (args.marker !== -1) files.set(args.outPath, new Uint8Array([args.marker || 1]));
            result = { gcodePath: args.outPath };
          }
          results.set(id, JSON.stringify(id === canceled
            ? { ok: false, canceled: true, error: 'canceled' } : { ok: true, result }));
          active = null;
          startNext();
        }, 10);
      });
      startNext();
      return id;
    }
    poll(id) {
      if (Date.now() < readableAt.get(id)) return '';
      const result = results.get(id); results.delete(id); return result || '';
    }
    progress() { return ''; }
    cancel() { canceled = active; }
    delete() {}
  }
  const core = await createEngineCore({ moduleFactory: async () => ({ Engine, FS: {
    analyzePath(path) { return { exists: files.has(path) }; }, unlink(path) { files.delete(path); },
    mkdir() {}, writeFile(path, bytes) { files.set(path, bytes.slice()); },
    readFile(path) { if (!files.has(path)) throw new Error('missing output'); return files.get(path).slice(); }
  } }) });
  await core.call('init');
  return { core, jobs };
}

test('overlapping imports with the same filename retain each request\'s geometry and operation order', async () => {
  const { core, jobs } = await delayedCore();
  const dispatch = workerDispatcher(core, message => replies.push(message));
  const replies = [];
  await Promise.all([
    dispatch({ data: { id: 1, method: 'loadModel', args: { fileName: 'same.obj', bytes: new Uint8Array([1]) } } }),
    dispatch({ data: { id: 2, method: 'setOptions', args: { options: { layer_height: '0.3' } } } }),
    dispatch({ data: { id: 3, method: 'addModel', args: { fileName: 'same.obj', bytes: new Uint8Array([2]) } } })
  ]);
  assert.deepEqual(replies.map(x => x.result.bytes).filter(Boolean), [[1], [2]]);
  assert.deepEqual(replies.filter(x => x.result.name).map(x => x.result.name), ['same.obj', 'same.obj']);
  assert.deepEqual(jobs.slice(1).map(x => x.op), ['loadModel', 'setOptions', 'addModel']);
  const packed = await Promise.all([core.loadStepMesh('same.step', new Uint8Array([3])), core.loadStepMesh('same.step', new Uint8Array([4]))]);
  assert.deepEqual(packed.map(x => x.bytes), [[3], [4]]);
  assert.deepEqual(packed.map(x => x.name), ['same.step', 'same.step']);
  core.dispose();
});

test('aborting a queued slice leaves the active slice running and prevents the queued slice from starting', async () => {
  const { core, jobs } = await delayedCore();
  const replies = [];
  const dispatch = workerDispatcher(core, message => replies.push(message));
  const a = dispatch({ data: { id: 1, method: 'slice', args: { marker: 1 } } });
  await new Promise(resolve => setTimeout(resolve, 2));
  const b = dispatch({ data: { id: 2, method: 'slice', args: { marker: 2 } } });
  const config = dispatch({ data: { id: 3, method: 'getConfig' } });
  await dispatch({ data: { method: 'abort', args: { targetId: 2 } } });
  await Promise.all([a, b, config]);
  assert.equal(replies.find(x => x.id === 1 && x.ok)?.result.gcode[0], 1);
  assert.equal(replies.find(x => x.id === 2)?.canceled, true);
  assert.deepEqual(jobs.slice(1).map(x => x.op), ['slice', 'getConfig']);
  const controller = new AbortController();
  const active = core.slice({ signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 2));
  controller.abort();
  await assert.rejects(active, error => error.name === 'AbortError');
  core.dispose();
});

test('overlapping slices snapshot shared-path G-code before starting the next slice', async () => {
  const { core } = await delayedCore();
  const results = await Promise.all([core.slice({ marker: 5 }), core.slice({ marker: 9 })]);
  assert.deepEqual(results.map(x => [...x.gcode]), [[5], [9]]);
  await assert.rejects(core.slice({ marker: -1, outPath: '/out/missing.gcode' }), /missing output/);
  core.dispose();
});

test('overlapping public packed STEP imports transfer bytes as one transaction per request', async () => {
  const { core } = await delayedCore();
  const worker = fakeWorker();
  const dispatch = workerDispatcher(core, message => worker.onmessage({ data: message }));
  worker.postMessage = (message, transfer) => {
    void dispatch({ data: structuredClone(message, { transfer }) });
  };
  const engine = new OrcaEngine(worker, {});
  const a = new Uint8Array([7]), b = new Uint8Array([8]);
  const results = await Promise.all([engine.loadStepMesh('same.step', a, { replace: true }), engine.loadStepMesh('same.step', b)]);
  assert.deepEqual(results.map(x => x.bytes), [[7], [8]]);
  assert.deepEqual(results.map(x => x.name), ['same.step', 'same.step']);
  assert.equal(a.byteLength, 0);
  assert.equal(b.byteLength, 0);
  engine.dispose();
  core.dispose();
});

test('worker writeFile converts a raw ArrayBuffer to a byte view', async () => {
  const buffer = new Uint8Array([7, 8, 9]).buffer;
  let reply;
  const dispatch = workerDispatcher({ writeFile(path, bytes) {
    assert.equal(path, '/models/raw.bin');
    assert.ok(bytes instanceof Uint8Array);
    assert.strictEqual(bytes.buffer, buffer);
    assert.deepEqual([...bytes], [7, 8, 9]);
  } }, message => { reply = message; });
  await dispatch({ data: { id: 1, method: 'writeFile', args: { path: '/models/raw.bin', bytes: buffer } } });
  assert.equal(reply.ok, true, reply.error);
});

test('dispose rejects outstanding calls and removes abort listeners', async () => {
  const worker = fakeWorker();
  const engine = new OrcaEngine(worker, {});
  const controller = new AbortController();
  const pending = [engine.slice({ signal: controller.signal }), engine.call('getConfig', {})];
  const outcomes = Promise.all(pending.map(promise => promise.then(() => 'resolved', error => error.message)));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  engine.dispose();
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(worker.terminated, 1);
  assert.deepEqual(worker.messages.map(message => message.method), ['slice', 'getConfig']);
  assert.deepEqual(await outcomes, ['Engine has been disposed', 'Engine has been disposed']);
  controller.abort();
  assert.equal(worker.messages.length, 2);
});

test('dispose is idempotent and subsequent calls reject without enqueueing', async () => {
  const worker = fakeWorker();
  const engine = new OrcaEngine(worker, {});
  engine.dispose();
  engine.dispose();
  assert.equal(worker.terminated, 1);
  await assert.rejects(engine.call('getConfig', {}), /disposed/);
  assert.equal(worker.messages.length, 0);
});

for (const [event, die] of [
  ['a crashed module', async worker => worker.onmessage({ data: { crashed: 'memory access out of bounds' } })],
  ['a worker that does not start', async (worker, engine) => { engine._ready = false; worker.onerror({ message: 'Failed to fetch' }); }],
  ['a worker that disappears without a word', async worker => {
    let vanish;
    const lifeLock = `test-${Math.random()}`;
    const held = new Promise(resolve => {
      void navigator.locks.request(lifeLock, () => { resolve(); return new Promise(end => { vanish = end; }); });
    });
    await held;
    worker.onmessage({ data: { lifeLock } });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(worker.terminated, 0, 'a living worker keeps its lock');
    vanish();
    await new Promise(resolve => setTimeout(resolve, 5));
  }]
]) {
  test(`${event} rejects pending and later calls and is reported once`, async t => {
    t.mock.method(console, 'error', () => {});
    const worker = fakeWorker();
    const engine = new OrcaEngine(worker, {});
    engine._ready = true;
    let reports = 0;
    engine._onStopped = () => { reports++; };
    const controller = new AbortController();
    const pending = Promise.allSettled([engine.slice({ signal: controller.signal }), engine.call('getConfig', {})]);
    await die(worker, engine);
    for (const { reason } of await pending) assert.match(reason.message, /^The slicing engine stopped$/);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    await assert.rejects(engine.call('getConfig', {}), /^Error: The slicing engine stopped$/);
    assert.equal(worker.messages.length, 2);
    worker.onmessage({ data: { crashed: 'again' } });
    assert.equal(reports, 1);
    assert.equal(worker.terminated, 1);
  });
}

test('a worker that says nothing for 30 seconds has not started', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  const start = () => {
    const worker = fakeWorker();
    return { worker, init: new OrcaEngine(worker, {}).call('init', {}) };
  };
  const silent = start(), slow = start();
  t.mock.timers.tick(29_000);
  slow.worker.onmessage({ data: { lifeLock: null } });
  t.mock.timers.tick(60_000);
  assert.deepEqual([silent.worker.terminated, slow.worker.terminated], [1, 0]);
  await assert.rejects(silent.init, /^Error: The slicing engine stopped$/);
  slow.worker.onmessage({ data: { id: 1, ok: true, result: 'ready' } });
  assert.equal(await slow.init, 'ready');
});

test('a worker that never starts is not waited for a second time with the other runtime', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  const workers = [];
  const original = globalThis.Worker;
  globalThis.Worker = class { constructor() { const worker = fakeWorker(); workers.push(worker); return worker; } };
  t.after(() => { globalThis.Worker = original; });
  const created = OrcaEngine.create().then(() => 'started', error => error.message);
  t.mock.timers.tick(30_000);
  assert.equal(await Promise.race([created, new Promise(resolve => setImmediate(resolve, 'still waiting'))]), 'The slicing engine stopped');
  assert.equal(workers.length, 1);
});

test('a browser that refuses the lock of the worker still gets an engine', async t => {
  const logged = t.mock.method(console, 'warn', () => {});
  const refuse = async () => { throw new DOMException('denied', 'SecurityError'); };
  const replies = [];
  workerDispatcher({}, message => replies.push(message), { self: { navigator: { locks: { request: refuse } } } });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(replies.map(({ lifeLock }) => lifeLock), [null]);

  t.mock.method(navigator.locks, 'request', refuse);
  const worker = fakeWorker();
  const engine = new OrcaEngine(worker, {});
  worker.onmessage({ data: { lifeLock: 'refused here' } });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(worker.terminated, 0);
  assert.equal(logged.mock.callCount(), 2);
  engine.dispose();
});

test('an uncaught error in the worker does not stop a working engine', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const worker = fakeWorker();
  const engine = new OrcaEngine(worker, {});
  engine._ready = true;
  engine._onStopped = () => assert.fail('reported as stopped');
  const pending = engine.call('getConfig', {});
  worker.onerror({ message: 'Uncaught Error: harmless' });
  worker.onmessage({ data: { id: 1, ok: true, result: { layer_height: '0.2' } } });
  assert.deepEqual(await pending, { layer_height: '0.2' });
  assert.equal(worker.terminated, 0);
  assert.equal(logged.mock.callCount(), 1);
  engine.dispose();
});

test('a reply that cannot be read fails the waiting calls, and the engine goes on', async () => {
  const worker = fakeWorker();
  const engine = new OrcaEngine(worker, {});
  engine._ready = true;
  const lost = engine.call('getConfig', {});
  worker.onmessageerror();
  await assert.rejects(lost, { name: 'LostReplyError', message: /could not be read/ });
  const next = engine.call('getConfig', {});
  worker.onmessage({ data: { id: 2, ok: true, result: {} } });
  assert.deepEqual(await next, {});
  assert.equal(worker.terminated, 0);
  engine.dispose();
});

test('the worker reports a crash of the module, and no other error', async () => {
  class ErrorEvent { constructor(message) { this.message = message; } }
  const replies = [], listeners = {};
  let failure;
  const dispatch = workerDispatcher({ async call() { throw failure; } }, message => replies.push(message), {
    self: { addEventListener: (type, listener) => { listeners[type] = listener; } }, ErrorEvent, WebAssembly
  });
  listeners.error({ message: 'Uncaught Error: harmless', error: new Error('harmless') });
  listeners.error({ message: 'Script error.', error: null });
  failure = new Error('No model loaded');
  await dispatch({ data: { id: 1, method: 'getConfig' } });
  assert.deepEqual(replies.map(({ ok, crashed }) => [ok, crashed]), [[false, undefined]]);

  // The loader throws the event of a slicing thread's worker. A crash in the worker's own thread is a RuntimeError.
  listeners.error({ message: 'Uncaught [object ErrorEvent]', error: new ErrorEvent('Uncaught RuntimeError: unreachable') });
  listeners.error({ message: 'Uncaught RuntimeError: table index', error: new WebAssembly.RuntimeError('table index') });
  failure = new WebAssembly.RuntimeError('memory access out of bounds');
  await dispatch({ data: { id: 2, method: 'getConfig' } });
  assert.deepEqual(replies.filter(({ crashed }) => crashed).map(({ crashed }) => crashed),
    ['Uncaught RuntimeError: unreachable', 'table index', 'memory access out of bounds']);
});

test('disposing an engine is not reported as a stopped engine', async () => {
  const worker = fakeWorker();
  const engine = new OrcaEngine(worker, {});
  engine._onStopped = () => assert.fail('reported');
  engine.dispose();
  worker.onmessage({ data: { lifeLock: `free-${Math.random()}` } });
  worker.onerror({ message: 'late' });
  await new Promise(resolve => setTimeout(resolve, 5));
  await assert.rejects(engine.call('getConfig', {}), /disposed/);
});

test('a mesh that cannot be read is an error, an empty one is not', async () => {
  let reply, file = new Uint8Array(0);
  const dispatch = workerDispatcher({
    call: async () => ({ path: '/out/mesh.bin' }),
    readFile() { if (!file) throw new Error('No such file'); return file; }
  }, message => { reply = message; });
  await dispatch({ data: { id: 1, method: 'getMesh', args: { objectId: 3 } } });
  assert.equal(reply.ok, true);
  file = null;
  await dispatch({ data: { id: 2, method: 'getMesh', args: { objectId: 3 } } });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /No such file/);
});

test('already aborted slice rejects without posting abort or slice', async () => {
  const worker = fakeWorker();
  const engine = new OrcaEngine(worker, {});
  const controller = new AbortController();
  controller.abort();
  const promise = engine.slice({ signal: controller.signal });
  assert.equal(worker.messages.length, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  await assert.rejects(promise, error => error.name === 'AbortError' && error.canceled === true);
  engine.dispose();
});

test('in-flight cancellation still posts abort and rejects from the worker reply', async () => {
  const worker = fakeWorker();
  const engine = new OrcaEngine(worker, {});
  const controller = new AbortController();
  const promise = engine.slice({ signal: controller.signal });
  controller.abort();
  assert.deepEqual(worker.messages.map(message => message.method), ['slice', 'abort']);
  assert.equal(worker.messages[1].args.targetId, worker.messages[0].id);
  worker.onmessage({ data: { id: worker.messages[0].id, ok: false, canceled: true, error: 'canceled' } });
  await assert.rejects(promise, error => error.name === 'AbortError' && error.canceled === true);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  engine.dispose();
});

test('a synchronous postMessage failure releases pending calls and abort listeners', async () => {
  const worker = fakeWorker();
  const failure = new DOMException('Invalid transferable', 'DataCloneError');
  worker.postMessage = () => { throw failure; };
  const engine = new OrcaEngine(worker, {});
  const controller = new AbortController();
  await assert.rejects(engine.slice({ signal: controller.signal }), error => error === failure);
  assert.equal(engine._pending.size, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort();
  engine.dispose();
});
