import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkDependencies, checkPrefix, createManifest, moduleFiles, prefixRecipe, runtimes, sourceFingerprint, verifyManifest, verifyManifests } from '../scripts/runtime-manifest.mjs';

const seamPatch = 'deps/OCCT/0001-BRepMesh-seam-pcurve-at-edge-parameter.patch';
const zlibPatch = 'deps/ZLIB/0001-Respect-BUILD_SHARED_LIBS.patch';

/** A small source tree. */
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-manifest-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write('src/engine.cpp', 'original');
  for (const recipe of ['scripts/build_deps.sh', 'deps/build_occt.sh', 'deps/build_zlib.sh', 'deps/common.sh']) write(`wasm/${recipe}`, 'recipe');
  for (const file of [seamPatch, zlibPatch, 'deps/EXPAT/expat/xmlparse.c']) write(file, 'original');
  const finishPrefixes = () => {
    for (const architecture of ['64', '32']) write(`wasm/build/prefix-wasm${architecture}/base-recipe.sha256`, prefixRecipe(root, 'base', architecture));
    write('wasm/build/prefix-occt-step/occt-recipe.sha256', prefixRecipe(root, 'occt', '64'));
  };
  finishPrefixes();
  const build = name => {
    for (const file of moduleFiles(name)) write(`${runtimes[name].dir}/${file}`, file.endsWith('.wasm') ? Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]) : `${name} ${file}`);
    createManifest(root, path.join(root, runtimes[name].dir), name);
    return path.join(root, runtimes[name].dir);
  };
  return { root, write, finishPrefixes, build };
}

test('accept a current module; reject changed source, dependencies, settings and bytes', t => {
  const { root, write, build } = fixture(t);
  const dir = build('engine');
  verifyManifest(root, dir, 'engine');
  const manifest = path.join(dir, 'runtime-manifest.json');
  const original = fs.readFileSync(manifest, 'utf8');
  for (const [key, value] of [['architecture', '32'], ['flags', '-O0'], ['options', ['ORCA_WASM_HOT_O2=OFF']], ['toolchain', '6.0.10']]) {
    const altered = JSON.parse(original);
    altered.build[key] = value;
    fs.writeFileSync(manifest, JSON.stringify(altered));
    assert.throws(() => verifyManifest(root, dir, 'engine'), /identity/, key);
  }
  fs.writeFileSync(manifest, original);
  fs.appendFileSync(path.join(dir, 'orca_engine.mjs'), 'changed');
  assert.throws(() => verifyManifest(root, dir, 'engine'), /Mismatched engine runtime bytes/);
  build('engine');
  write('src/engine.cpp', 'changed');
  assert.throws(() => verifyManifest(root, dir, 'engine'), /Stale engine runtime.*build_all\.sh/);
});

test('build outputs, downloads and private files are not source', t => {
  const { root, write } = fixture(t);
  const before = sourceFingerprint(root);
  for (const file of ['src/generated.o', 'src/generated.log', 'src/engine.cpp.orig', 'src/engine.cpp.rej', 'wasm/scripts/.npmrc', 'wasm/scripts/upload.token',
    'wasm/deps/local.env', 'deps/.env', 'deps/.env.local', 'wasm/preview/demo/orca_preview.js', 'wasm/preview/demo/index.html', 'deps/DL_CACHE/Boost/boost.zip', 'deps/build/x.h']) write(file, 'generated');
  assert.equal(sourceFingerprint(root), before);
  write('wasm/scripts/build_all.sh', 'changed');
  assert.notEqual(sourceFingerprint(root), before);
});

test('no variant passes for another', t => {
  const { root, build } = fixture(t);
  const dirs = Object.fromEntries(Object.keys(runtimes).map(name => [name, build(name)]));
  verifyManifests(root, Object.entries(dirs));
  for (const [name, other] of [['engine-wasm32', 'engine'], ['engine-memory64', 'engine'], ['engine', 'engine-memory64'], ['preview-wasm32', 'preview'], ['preview', 'preview-wasm32']]) {
    assert.throws(() => verifyManifest(root, dirs[other], name), new RegExp(`Invalid ${name} manifest`));
  }
  // Swapped files behind a correct manifest.
  fs.copyFileSync(path.join(dirs.preview, 'orca_preview.js'), path.join(dirs['preview-wasm32'], 'orca_preview.js'));
  assert.throws(() => verifyManifest(root, dirs['preview-wasm32'], 'preview-wasm32'), /Mismatched preview-wasm32 runtime bytes/);
  // Every problem is reported at once.
  fs.rmSync(dirs['engine-wasm32'], { recursive: true });
  assert.throws(() => verifyManifests(root, Object.entries(dirs)), /Missing engine-wasm32 manifest[^]*Mismatched preview-wasm32/);
});

test('dependencies built without the current recipe or patch are refused', t => {
  const { root, write, finishPrefixes } = fixture(t);
  checkDependencies(root, 'step');
  write(seamPatch, 'corrected seam patch');
  assert.throws(() => checkDependencies(root, 'step'), /not built by the current occt recipe/);
  assert.doesNotThrow(() => checkDependencies(root, 'engine'), 'OpenCASCADE is only part of the STEP module');
  finishPrefixes();
  fs.unlinkSync(path.join(root, 'wasm/build/prefix-occt-step/occt-recipe.sha256'));
  assert.throws(() => checkDependencies(root, 'step'), /not built by the current occt recipe/);
  const recipes = () => ['base', 'occt'].map(set => prefixRecipe(root, set, '64'));
  const [base, occt] = recipes();
  write('wasm/scripts/build_deps.sh', 'other dependencies');
  assert.ok(recipes()[0] !== base && recipes()[1] !== occt, 'build_deps.sh decides what a prefix holds');
  finishPrefixes();
  write('wasm/deps/build_zlib.sh', 'changed');
  assert.throws(() => checkDependencies(root, 'engine'), /not built by the current base recipe/);
  fs.unlinkSync(path.join(root, zlibPatch));
  assert.throws(() => checkDependencies(root, 'engine'), /names files that do not exist: deps\/ZLIB/);
});

test('a dependency prefix is a plain folder in wasm/build that belongs to its dependencies', t => {
  const { root } = fixture(t);
  const build = path.join(root, 'wasm/build');
  checkPrefix(root, `${build}/prefix-wasm64`, 'base', '64');
  checkPrefix(root, `${build}/prefix-occt-step`, 'occt', '64');
  checkPrefix(root, `${build}/prefix-test.2`, 'base', '32');
  for (const prefix of ['', '/', root, build, `${build}/orca-wasm64`, `${build}/prefix-`, `${build}/prefix-a/../../../src`, `${build}/prefix-a/b`, `${build}/prefix-wasm64/`, `${build}/prefix-a b`, 'wasm/build/prefix-wasm64']) {
    assert.throws(() => checkPrefix(root, prefix, 'base', '64'), /WASM_PREFIX is/, prefix);
  }
  assert.throws(() => checkPrefix(root, `${build}/prefix-wasm32`, 'base', '64'), /belongs to other dependencies/);
  assert.throws(() => checkPrefix(root, `${build}/prefix-wasm64`, 'occt', '64'), /belongs to other dependencies/);
  assert.throws(() => checkPrefix(root, `${build}/prefix-occt-step`, 'occt', '32'), /belongs to other dependencies/);
  fs.symlinkSync(path.join(root, 'src'), `${build}/prefix-link`);
  assert.throws(() => checkPrefix(root, `${build}/prefix-link`, 'base', '64'), /is a link/);
  fs.symlinkSync(path.join(root, 'src'), `${build}/src`);
  assert.throws(() => checkPrefix(root, `${build}/prefix-wasm64`, 'base', '64'), /is a link/);
});

test('the image context holds exactly the files of the modules', () => {
  const root = new URL('../../', import.meta.url).pathname;
  const lines = fs.readFileSync(path.join(root, 'wasm/deploy/Dockerfile.dockerignore'), 'utf8').split('\n');
  const expected = Object.entries(runtimes).flatMap(([name, { dir }]) =>
    [`wasm/build/runtime-identities/${name}.json`, ...[...moduleFiles(name), 'runtime-manifest.json'].map(file => `${dir}/${file}`)]);
  assert.deepEqual(lines.filter(line => line.startsWith('!wasm/build')).map(line => line.slice(1)).sort(), expected.sort());
  // Private and leftover files stay out, whatever the lines above let in.
  const last = lines.findLastIndex(line => line.startsWith('!'));
  for (const rule of ['**/.npmrc', '**/*.token', '**/*.env', '**/.env*', '**/*.orig', '**/*.rej', 'wasm/preview/demo/']) assert.ok(lines.indexOf(rule) > last, rule);
});
