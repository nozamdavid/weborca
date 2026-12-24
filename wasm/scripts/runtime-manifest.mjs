import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// The one Emscripten release everything is built with.
export const emscripten = '6.0.11';

// Every compiled module the app ships. The name decides everything else: build_orca.sh asks here for the
// architecture, the folders and the CMake options, and the app build takes the finished files from `dir`.
// Each has its own receipt and manifest, so one can never pass for another.
export const runtimes = {
  engine: { kind: 'engine', architecture: '64', maximumMemory: '4GB', buildDir: 'wasm/build/orca-wasm64', dir: 'wasm/build/orca-wasm64/wasm/engine' },
  'engine-memory64': { kind: 'engine', architecture: '64', maximumMemory: '8GB', buildDir: 'wasm/build/orca-wasm64-8gb', dir: 'wasm/build/orca-wasm64-8gb/wasm/engine' },
  'engine-wasm32': { kind: 'engine', architecture: '32', maximumMemory: '4GB', buildDir: 'wasm/build/orca-wasm32', dir: 'wasm/build/orca-wasm32/wasm/engine' },
  preview: { kind: 'preview', architecture: '64', buildDir: 'wasm/build/orca-wasm64-preview', dir: 'wasm/build/orca-wasm64-preview/wasm/preview' },
  'preview-wasm32': { kind: 'preview', architecture: '32', buildDir: 'wasm/build/orca-wasm32-preview', dir: 'wasm/build/orca-wasm32-preview/wasm/preview' },
  step: { kind: 'step', architecture: '64', buildDir: 'wasm/build/step-module-build', dir: 'wasm/build/step-module' }
};
// The parity tests run this one. The app does not ship it.
const modules = {
  ...runtimes,
  'parity-driver': { kind: 'driver', architecture: '64', maximumMemory: '4GB', buildDir: 'wasm/build/orca-wasm64', dir: 'wasm/build/orca-wasm64/wasm/spike' }
};

const slicerOptions = [
  'CMAKE_BUILD_TYPE=Release', 'SLIC3R_GUI=OFF', 'SLIC3R_CAD=OFF', 'SLIC3R_PCH=OFF', 'SLIC3R_STATIC=ON',
  'SLIC3R_WITH_OCCT=OFF', 'SLIC3R_WITH_OPENCV=OFF', 'SLIC3R_WITH_ASSIMP=OFF', 'SLIC3R_WITH_DRACO=OFF',
  'SLIC3R_WITH_OPENSSL=OFF', 'SLIC3R_WITH_FREETYPE=OFF',
  'ORCA_WASM_SIZE_TIERS=ON', 'ORCA_WASM_HOT_O2=ON', 'ORCA_WASM_NOLOG=ON', 'ORCA_WASM_MESH_BOOLEAN_OPTIMIZATION='
];
// `files` is the exact list of what a module consists of. Anything else in its folder is ignored and never published.
const kinds = {
  engine: { target: 'orca_engine', files: ['orca_engine.mjs', 'orca_engine.wasm'], options: [...slicerOptions, 'ORCA_WASM_PREVIEW=OFF'] },
  driver: { target: 'orca_slice_driver', files: ['orca_slice_driver.js', 'orca_slice_driver.wasm'], options: [...slicerOptions, 'ORCA_WASM_PREVIEW=OFF'] },
  preview: { target: 'orca_preview', files: ['orca_preview.js', 'orca_preview.wasm'], options: [...slicerOptions, 'ORCA_WASM_PREVIEW=ON'] },
  step: {
    target: 'step_tessellate', files: ['step_tessellate.mjs', 'step_tessellate.wasm', 'LICENSE_LGPL_21.txt', 'OCCT_LGPL_EXCEPTION.txt'],
    options: ['CMAKE_BUILD_TYPE=Release', 'STEP_STUB_CJK_TABLES=ON'], flags: ' -UOCC_CONVERT_SIGNALS', dependencies: ['base', 'occt']
  }
};
export const moduleFiles = name => kinds[modules[name].kind].files;
const rebuild = 'run wasm/scripts/build_all.sh';

// Same flags as wasm/scripts/env.sh.
const compilerFlags = architecture => `${architecture === '64' ? '-sMEMORY64=1 ' : ''}-pthread -fwasm-exceptions -O2`;
function buildSettings(name) {
  const { kind, architecture, maximumMemory } = modules[name];
  const { options, flags = '' } = kinds[kind];
  return {
    architecture,
    toolchain: emscripten,
    flags: compilerFlags(architecture) + flags,
    options: maximumMemory ? [...options, `ORCA_WASM_MAXIMUM_MEMORY=${maximumMemory}`] : options
  };
}

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const roots = ['CMakeLists.txt', 'version.inc', 'cmake', 'deps', 'deps_src', 'src', 'wasm/CMakeLists.txt', 'wasm/engine', 'wasm/preview', 'wasm/step', 'wasm/deps', 'wasm/scripts', 'wasm/spike/CMakeLists.txt', 'wasm/spike/slice_driver.cpp'];
// Build outputs, downloads and private or leftover files of one checkout are not source. The demo holds a copy of
// the preview module and its own page. wasm/deploy/Dockerfile.dockerignore has to leave out the same files.
const skippedFile = /\.(?:o|log|orig|rej|token|env)$|(?:^|\/)(?:\.DS_Store|\.npmrc|\.env[^/]*)$/;
const skippedFolder = /(?:^|\/)(?:node_modules|dist|build_[^/]*|install_[^/]*)$|^deps\/(?:build|DL_CACHE)$|^wasm\/preview\/demo$/;
/** The hash of every source file. What is compared or stamped together comes from one such scan, passed on as `files`. */
function scanSource(root) {
  const files = {};
  const add = entry => {
    const full = path.join(root, entry);
    const info = fs.statSync(full, { throwIfNoEntry: false });
    if (!info || (info.isDirectory() ? skippedFolder : skippedFile).test(entry)) return;
    if (info.isDirectory()) for (const name of fs.readdirSync(full).sort()) add(`${entry}/${name}`);
    else files[entry] = hash(fs.readFileSync(full));
  };
  roots.forEach(add);
  return files;
}
// Only the parity driver is built from wasm/spike, which the image context leaves out.
export const sourceFingerprint = (root, name = 'engine', files = scanSource(root)) =>
  hash(JSON.stringify(Object.entries(files).filter(([file]) => name === 'parity-driver' || !file.startsWith('wasm/spike/'))));

// What each dependency prefix is built from. build_deps.sh leaves this hash in the finished prefix, so nothing can
// be stamped from dependencies built by another compiler, by an older recipe or without a patch.
const occtScript = 'wasm/deps/build_occt.sh';
const prefixInputs = {
  base: ['wasm/scripts/build_deps.sh', 'wasm/deps', 'deps/EXPAT/expat', 'deps/ZLIB/0001-Respect-BUILD_SHARED_LIBS.patch'],
  occt: ['wasm/scripts/build_deps.sh', occtScript, 'wasm/deps/common.sh', 'deps/OCCT/0001-BRepMesh-seam-pcurve-at-edge-parameter.patch']
};
export function prefixRecipe(root, set, architecture, files = scanSource(root)) {
  const inputs = prefixInputs[set].map(entry => {
    const found = Object.entries(files).filter(([file]) => (file === entry || file.startsWith(`${entry}/`)) && (set === 'occt' || file !== occtScript));
    if (!found.length) throw new Error(`The ${set} dependency recipe names files that do not exist: ${entry}`);
    return found;
  });
  return hash(JSON.stringify([emscripten, compilerFlags(architecture), inputs]));
}
// OpenCASCADE is only built for the 64-bit STEP module.
const prefixes = { base64: 'wasm/build/prefix-wasm64', base32: 'wasm/build/prefix-wasm32', occt64: 'wasm/build/prefix-occt-step' };
const dependencySets = name => kinds[modules[name].kind].dependencies ?? ['base'];
export function checkDependencies(root, name, files = scanSource(root)) {
  const { architecture } = modules[name];
  for (const set of dependencySets(name)) {
    const prefix = prefixes[set + architecture], stamp = path.join(root, prefix, `${set}-recipe.sha256`);
    if (!fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8').trim() !== prefixRecipe(root, set, architecture, files))
      throw new Error(`Dependencies in ${prefix} were not built by the current ${set} recipe and patches; ${rebuild}`);
  }
}

/** The build empties and fills these folders, so none of them may lead out of the checkout. */
function refuseLinks(root, ...folders) {
  for (const folder of folders) {
    let at = root;
    for (const part of folder.split('/')) {
      at = path.join(at, part);
      if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${at} is a link; the build scripts need a real folder there`);
    }
  }
}
/** build_deps.sh deletes the prefix it builds, so this accepts only a plain folder that belongs to these dependencies. */
export function checkPrefix(root, prefix = '', set, architecture) {
  const folder = `wasm/build/${path.basename(prefix)}`;
  if (prefix !== path.join(root, folder) || !/^wasm\/build\/prefix-[\w.-]+$/.test(folder))
    throw new Error(`WASM_PREFIX is ${prefix}, but it must be ${path.join(root, 'wasm/build')}/prefix-<name>`);
  if (folder !== prefixes[set + architecture] && Object.values(prefixes).includes(folder))
    throw new Error(`WASM_PREFIX is ${prefix}, which belongs to other dependencies than ${architecture}-bit ${set}`);
  refuseLinks(root, folder, `${folder}-work`, 'wasm/build/src');
}

function receiptPath(root, name) {
  return path.join(process.env.ORCA_RUNTIME_IDENTITIES ?? path.join(root, 'wasm/build/runtime-identities'), `${name}.json`);
}
function readJson(file, what) {
  if (!fs.existsSync(file)) throw new Error(`Missing ${what}: ${file}; ${rebuild}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function identity(root, name, files) {
  const { architecture } = modules[name];
  return {
    version: 3,
    runtime: name,
    source: sourceFingerprint(root, name, files),
    dependencies: Object.fromEntries(dependencySets(name).map(set => [set, prefixRecipe(root, set, architecture, files)])),
    build: buildSettings(name)
  };
}
function hashArtifacts(dir, name) {
  return Object.fromEntries(moduleFiles(name).map(file => {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) throw new Error(`Missing ${name} runtime file ${target}; ${rebuild}`);
    const bytes = fs.readFileSync(target);
    if (!bytes.length) throw new Error(`Empty ${name} runtime file ${target}; ${rebuild}`);
    if (file.endsWith('.wasm') && !bytes.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))) throw new Error(`Invalid WASM: ${target}`);
    return [file, hash(bytes)];
  }));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Describes a finished module twice: in its folder, and in the receipt that marks it as built here. */
export function createManifest(root, dir, name, files = scanSource(root)) {
  const text = JSON.stringify({ ...identity(root, name, files), artifacts: hashArtifacts(dir, name) }, null, 2) + '\n';
  fs.writeFileSync(path.join(dir, 'runtime-manifest.json'), text);
  fs.mkdirSync(path.dirname(receiptPath(root, name)), { recursive: true });
  fs.writeFileSync(receiptPath(root, name), text);
}
export function verifyManifest(root, dir, name, files = scanSource(root)) {
  const receipt = readJson(receiptPath(root, name), `${name} build receipt`);
  const manifest = readJson(path.join(dir, 'runtime-manifest.json'), `${name} manifest`);
  const { artifacts, ...built } = manifest;
  const expected = identity(root, name, files);
  if (built.version !== expected.version || built.runtime !== name) throw new Error(`Invalid ${name} manifest in ${dir}; ${rebuild}`);
  if (built.source !== expected.source) throw new Error(`Stale ${name} runtime: source/build inputs changed; ${rebuild}`);
  if (!same(built, expected) || !same(manifest, receipt)) throw new Error(`Mismatched ${name} dependency/build identity; ${rebuild}`);
  if (!same(artifacts, hashArtifacts(dir, name))) throw new Error(`Mismatched ${name} runtime bytes in ${dir}; ${rebuild}`);
}
/** Verifies several runtimes ([name, directory] pairs) and reports every problem at once. */
export function verifyManifests(root, entries) {
  const files = scanSource(root);
  const problems = entries.flatMap(([name, dir]) => {
    try { verifyManifest(root, dir, name, files); return []; } catch (error) { return [error.message]; }
  });
  if (problems.length) throw new Error(problems.join('\n'));
}

// The dependencies and the source that the objects in a build folder come from.
const recordPath = (root, name) => path.join(root, modules[name].buildDir, 'build-inputs.json');

/** Makes sure that Ninja, which only compares dates and command lines, redoes what does not come from the current source. */
function beginBuild(root, name) {
  const { buildDir, dir } = modules[name];
  // The module is always linked again, so files copied into its folder never get a receipt. That is written last.
  fs.rmSync(receiptPath(root, name), { force: true });
  for (const file of ['runtime-manifest.json', ...moduleFiles(name)]) fs.rmSync(path.join(root, dir, file), { force: true });
  // Options cached by an earlier configure do not count.
  fs.rmSync(path.join(root, buildDir, 'CMakeCache.txt'), { force: true });

  const files = scanSource(root), { dependencies } = identity(root, name, files), log = path.join(root, buildDir, '.ninja_log');
  let last;
  try { last = JSON.parse(fs.readFileSync(recordPath(root, name), 'utf8')); } catch { /* first build here */ }
  // Ninja writes its log after every object, so it compiles a changed file that is newer than the log. Without its log
  // it builds everything again. An older date needs that, and so do a new compiler or new headers in the prefix.
  const lastObject = fs.statSync(log, { throwIfNoEntry: false })?.mtime;
  const noticed = file => files[file] === last.files[file] || fs.statSync(path.join(root, file)).mtime > lastObject;
  if (!last || !same(last.dependencies, dependencies) || !Object.keys(files).every(noticed)) fs.rmSync(log, { force: true });
  fs.mkdirSync(path.join(root, buildDir), { recursive: true });
  fs.writeFileSync(recordPath(root, name), JSON.stringify({ dependencies, files }));
}
function finishBuild(root, name) {
  const { kind, buildDir, dir } = modules[name];
  const record = readJson(recordPath(root, name), 'build record'), files = scanSource(root);
  const changed = Object.keys({ ...record.files, ...files }).filter(file => files[file] !== record.files[file]);
  if (changed.length) {
    // Which version was compiled is unknown, so the next build compiles these again whatever they hold then.
    for (const file of changed) delete record.files[file];
    fs.writeFileSync(recordPath(root, name), JSON.stringify(record));
    throw new Error(`Source changed during the build: ${changed.join(', ')}; ${rebuild} again`);
  }
  checkDependencies(root, name, files);
  // A file that was changed and changed back while Ninja ran.
  const pending = execFileSync('ninja', ['-C', path.join(root, buildDir), '-n', kinds[kind].target], { encoding: 'utf8' });
  if (!pending.includes('ninja: no work to do.')) throw new Error(`${kinds[kind].target} in ${buildDir} is older than the source; ${rebuild}`);
  createManifest(root, path.join(root, dir), name, files);
}

function checkToolchain() {
  const version = execFileSync('emcc', ['--version'], { encoding: 'utf8' }).split('\n')[0];
  if (!version.split(' ').includes(emscripten)) throw new Error(`Unexpected Emscripten: ${version}; expected ${emscripten}`);
}
const usage = `Usage: runtime-manifest.mjs verify [MODULE [DIR]]    compare with the source; without a name everything the app ships
Called by the build scripts:
       runtime-manifest.mjs settings MODULE         print how to build it
       runtime-manifest.mjs recipe base|occt        check WASM_PREFIX and print the hash its dependencies must carry
       runtime-manifest.mjs begin MODULE            before the build
       runtime-manifest.mjs create MODULE           after the build
       runtime-manifest.mjs fingerprint             print the hash of the source
Modules: ${Object.keys(modules).join(', ')}`;
function main([command, name, dir]) {
  const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  if (command === 'fingerprint') return console.log(sourceFingerprint(root));
  if (command === 'recipe' && prefixInputs[name]) {
    const { WASM_ARCH, WASM_PREFIX, WASM_CFLAGS } = process.env;
    checkToolchain();
    checkPrefix(root, WASM_PREFIX, name, WASM_ARCH);
    if (WASM_CFLAGS !== compilerFlags(WASM_ARCH)) throw new Error(`WASM_CFLAGS is "${WASM_CFLAGS}", expected "${compilerFlags(WASM_ARCH)}"`);
    return console.log(prefixRecipe(root, name, WASM_ARCH));
  }
  if (command === 'verify' && !name) {
    verifyManifests(root, Object.entries(runtimes).map(([runtime, entry]) => [runtime, path.join(root, entry.dir)]));
    return console.log(`Current: ${Object.keys(runtimes).join(', ')}`);
  }
  if (!modules[name]) throw new Error(usage);
  const module = modules[name];
  if (command === 'verify') verifyManifest(root, dir ?? path.join(root, module.dir), name);
  else if (command === 'begin') beginBuild(root, name);
  else if (command === 'create') finishBuild(root, name);
  else if (command === 'settings') {
    refuseLinks(root, module.buildDir, module.dir);
    const { flags, options } = buildSettings(name);
    console.log([
      `KIND=${module.kind}`, `TARGET=${kinds[module.kind].target}`, `BUILD_DIR=${module.buildDir}`, `OUT_DIR=${module.dir}`,
      `WASM_ARCH=${module.architecture}`, `WASM_PREFIX=${path.join(root, prefixes[`base${module.architecture}`])}`,
      `OCCT_PREFIX=${path.join(root, prefixes.occt64)}`, `FLAGS=${flags}`, `OPTIONS=${options.map(option => `-D${option}`).join(' ')}`
    ].join('\n'));
  } else throw new Error(usage);
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(1); }
}
