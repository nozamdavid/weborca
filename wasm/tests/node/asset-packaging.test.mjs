import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createManifest, moduleFiles, runtimes } from '../../scripts/runtime-manifest.mjs';
import { loadConfigFromFile } from '../../app/node_modules/vite/dist/node/index.js';
import { tempFolder } from './lib/bundles.mjs';

const root = new URL('../../../', import.meta.url).pathname;
// Where each compiled module comes from and where the app build puts it.
const modules = [
  { name: 'engine', key: 'ORCA_ENGINE_DIR', targets: ['engine'] },
  { name: 'engine-memory64', key: 'ORCA_ENGINE_MEMORY64_8GB_DIR', targets: ['engine/memory64'] },
  { name: 'engine-wasm32', key: 'ORCA_ENGINE_WASM32_DIR', targets: ['engine/wasm32'] },
  { name: 'step', key: 'ORCA_STEP_MODULE_DIR', targets: ['engine/step'] },
  { name: 'preview', key: 'ORCA_PREVIEW_DIR', targets: ['preview', ''] },
  { name: 'preview-wasm32', key: 'ORCA_PREVIEW_WASM32_DIR', targets: ['preview/wasm32'] }
];

// What deploy/server.mjs loads from the app folder. It refuses to start when one that it needs is missing.
const bridges = {
  'orca-cloud-bridge.mjs': 'createOrcaCloudBridge', 'printer-cloud-bridge.mjs': 'createHostedPrinterCloudBridge',
  'octoeverywhere-bridge.mjs': 'createOctoEverywhereGateway', 'alpha-access.mjs': 'createAlphaAccess'
};

/** Points every module and its receipt at new, empty folders for one test. */
function moduleFolders(t) {
  const temp = tempFolder('packaging');
  const keys = [...modules.map(({ key }) => key), 'ORCA_RUNTIME_IDENTITIES'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    fs.rmSync(temp, { recursive: true, force: true });
  });
  for (const key of keys) {
    process.env[key] = path.join(temp, key);
    fs.mkdirSync(process.env[key]);
  }
  return temp;
}
async function loadPlugin(command, mode) {
  const loaded = await loadConfigFromFile({ command, mode }, path.join(root, 'wasm/app/vite.config.ts'));
  return loaded.config.plugins.find(plugin => plugin.name === 'orca-assets-plugin');
}

test('the development server names missing modules and answers 404 for their files', async t => {
  moduleFolders(t);
  for (const file of moduleFiles('preview')) fs.writeFileSync(path.join(process.env.ORCA_PREVIEW_DIR, file), 'built');
  // As in the folder of an earlier app build. It must not stand in for the missing variant.
  fs.mkdirSync(path.join(process.env.ORCA_PREVIEW_DIR, 'wasm32'));
  fs.writeFileSync(path.join(process.env.ORCA_PREVIEW_DIR, 'wasm32/orca_preview.js'), 'earlier build');
  const warnings = [];
  let handler;
  (await loadPlugin('serve', 'development')).configureServer({
    config: { logger: { warn: message => warnings.push(message) } },
    middlewares: { use: added => { handler = added; } }
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /build_all\.sh engine-memory64 engine-wasm32 step engine preview-wasm32$/);
  const answer = url => {
    let result;
    const res = { setHeader() {}, end() { result = res.statusCode; } };
    handler({ url }, res, () => { result = 'the page'; });
    return result;
  };
  for (const url of ['/engine/orca_engine.mjs', '/engine/step/step_tessellate.wasm', '/preview/wasm32/orca_preview.js?v=1', '/preview/old.js']) assert.equal(answer(url), 404, url);
  for (const url of ['/', '/preview', '/preview/', '/src/main.tsx']) assert.equal(answer(url), 'the page', url);
});

test('the app build packages every current module and the current profiles and layout', async t => {
  const temp = moduleFolders(t);
  assert.deepEqual(modules.map(({ name }) => name).sort(), Object.keys(runtimes).sort(), 'Every runtime is packaged');

  // Synthetic modules with the manifests a real build leaves behind, and a file from an older build.
  for (const { name, key } of modules) {
    const dir = process.env[key];
    for (const file of moduleFiles(name)) {
      fs.writeFileSync(path.join(dir, file), file.endsWith('.wasm') ? Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]) : `${name} fixture`);
    }
    fs.writeFileSync(path.join(dir, 'orca_old.js'), 'left behind');
    createManifest(root, dir, name);
  }

  const plugin = await loadPlugin('build', 'production');
  const pack = (name, gated = false) => {
    const out = path.join(temp, name);
    fs.mkdirSync(out);
    plugin.configResolved({ root: temp, build: { outDir: out }, env: { VITE_ALPHA_GATE_ENABLED: gated ? '1' : '0' } });
    plugin.closeBundle();
    return out;
  };
  const vendors = fs.readdirSync(path.join(root, 'resources/profiles'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  const tab = fs.readFileSync(path.join(root, 'src/slic3r/GUI/Tab.cpp'));
  for (const gated of [false, true]) {
    const out = pack(gated ? 'gated' : 'off', gated);
    for (const { name, key, targets } of modules) {
      for (const target of targets) for (const file of moduleFiles(name)) {
        assert.deepEqual(fs.readFileSync(path.join(out, target, file)), fs.readFileSync(path.join(process.env[key], file)), `${target}/${file}`);
      }
      const packaged = fs.readdirSync(path.join(out, targets[0]), { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
      assert.deepEqual(packaged.sort(), [...moduleFiles(name), 'runtime-manifest.json'].sort(), `Only the files of ${name}`);
      assert.equal(JSON.parse(fs.readFileSync(path.join(out, targets[0], 'runtime-manifest.json'))).runtime, name);
    }
    const packed = JSON.parse(fs.readFileSync(path.join(out, 'profiles/index.json')));
    assert.deepEqual(packed.map(vendor => vendor.name).sort(), vendors, 'Every vendor in the source is packed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'settings/layout.json'))).source.gitBlob,
      crypto.createHash('sha1').update(`blob ${tab.length}\0`).update(tab).digest('hex'), 'The layout comes from the current Tab.cpp');
    assert.deepEqual(fs.readFileSync(path.join(out, 'layout.json')), fs.readFileSync(path.join(out, 'settings/layout.json')));
    for (const [file, create] of Object.entries(bridges)) assert.equal(typeof (await import(path.join(out, file)))[create], 'function', file);
    assert.equal(fs.existsSync(path.join(out, 'alpha-public/bootstrap.js')), gated);
    assert.equal(fs.existsSync(path.join(out, 'alpha-bootstrap.html')), gated);
  }

  // A file or folder that the source lacks stops the build.
  const { existsSync } = fs;
  for (const file of ['wasm/web/engine-core.js', 'resources/calib', 'resources/handy_models']) {
    const stub = t.mock.method(fs, 'existsSync', target => target !== path.join(root, file) && existsSync(target));
    assert.throws(() => pack(`without-${path.basename(file)}`), new RegExp(`not in the source: \\S*${file}$`), file);
    stub.mock.restore();
  }

  // So does an old or swapped file in any one of the modules.
  for (const [name, key] of modules.map(({ name, key }) => [name, key])) {
    const file = path.join(process.env[key], 'runtime-manifest.json');
    const manifest = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(manifest), source: '0'.repeat(64) }));
    assert.throws(() => pack(`stale-${name}`), new RegExp(`Stale ${name} runtime.*build_all\\.sh`), name);
    fs.writeFileSync(file, manifest);
  }
  fs.copyFileSync(path.join(process.env.ORCA_PREVIEW_DIR, 'orca_preview.js'), path.join(process.env.ORCA_PREVIEW_WASM32_DIR, 'orca_preview.js'));
  assert.throws(() => pack('swapped'), /Mismatched preview-wasm32 runtime bytes/);
});
