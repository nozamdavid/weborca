// Runs the real build scripts on a tiny source tree. CMake, Ninja, patch and tar are the real ones. The compiler is
// a stand-in: compiling and linking copy the source file into the .o and the .js, and sample.wasm into the .wasm.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';

const repo = new URL('../../', import.meta.url).pathname;
const wasm = extra => Buffer.concat([Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]), Buffer.from(extra)]);
const cmakeLists = `cmake_minimum_required(VERSION 3.18)
project(fixture NONE)
option(ORCA_WASM_HOT_O2 "test" ON)
function(add_module target folder extension)
  set(out "\${CMAKE_BINARY_DIR}/wasm/\${folder}/\${target}")
  set(source "\${CMAKE_SOURCE_DIR}/wasm/\${folder}/source.cpp")
  add_custom_command(OUTPUT "\${out}.o"
    COMMAND /bin/bash "\${CMAKE_SOURCE_DIR}/compile.sh" "\${source}" "\${out}.o"
    DEPENDS "\${source}" VERBATIM)
  add_custom_command(OUTPUT "\${out}.\${extension}"
    COMMAND /bin/bash "\${CMAKE_SOURCE_DIR}/link.sh" \${target} "\${out}.o" "\${out}.\${extension}" "\${out}.wasm" \${ORCA_WASM_HOT_O2} "\${CMAKE_C_FLAGS}"
    DEPENDS "\${out}.o" VERBATIM)
  add_custom_target(\${target} DEPENDS "\${out}.\${extension}")
endfunction()
add_module(orca_preview preview js)
add_module(orca_engine engine mjs)
add_module(orca_slice_driver spike js)
`;
// WHILE_COMPILING is what someone else does in the source tree at that moment.
const compile = `set -e
(cd "$(dirname "$0")" && eval "\${WHILE_COMPILING:-}")
cp "$1" "$2"
echo "$2" >> "$(dirname "$0")/compiles.log"
`;
// Two links of one build folder at the same time would write the same files.
const link = `set -e
mkdir linking-$1 || { echo "$1 is already being linked" >&2; exit 2; }
sleep \${LINK_SECONDS:-0}
cp "$2" "$3"
cp "$(dirname "$0")/sample.wasm" "$4"
echo "$1 $5 $6" >> "$(dirname "$0")/links.log"
rmdir linking-$1
`;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-build-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = file => path.join(root, file);
  const write = (file, text, mode) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text, { mode });
  };
  fs.cpSync(path.join(repo, 'wasm/scripts'), at('wasm/scripts'), { recursive: true });
  if (fs.existsSync(path.join(repo, 'wasm/deps/common.sh'))) fs.cpSync(path.join(repo, 'wasm/deps/common.sh'), at('wasm/deps/common.sh'));
  for (const name of ['zlib', 'png', 'jpeg', 'expat', 'eigen', 'cereal', 'nlopt', 'libnoise', 'gmp', 'mpfr', 'boost', 'cgal', 'tbb']) {
    write(`wasm/deps/build_${name}.sh`, 'mkdir -p "$WASM_PREFIX"; touch "$WASM_PREFIX/ok"\n');
  }
  for (const file of ['deps/ZLIB/0001-Respect-BUILD_SHARED_LIBS.patch', 'deps/Boost/0001-Boost-fix.patch', 'deps/EXPAT/expat/xmlparse.c', 'home/emsdk/emsdk_env.sh',
    'wasm/web/tools/pack_profiles.mjs', 'wasm/settings/extract_tab_layout.mjs', 'wasm/spike/CMakeLists.txt']) write(file, '');
  write('bin/emcc', '#!/bin/sh\necho "emcc (stand-in) 6.0.11 (0123456789)"\n', 0o755);
  write('bin/emcmake', '#!/bin/sh\nexec "$@" -Wno-dev --no-warn-unused-cli\n', 0o755);
  write('CMakeLists.txt', cmakeLists);
  write('compile.sh', compile);
  write('link.sh', link);
  write('sample.wasm', wasm('built'));
  for (const file of ['wasm/preview/source.cpp', 'wasm/engine/source.cpp', 'wasm/spike/source.cpp', 'wasm/spike/slice_driver.cpp']) write(file, 'original');

  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WASM_|ORCA_|OCCT_|EMSDK|EM_|BUILD_DIR|CMAKE_|NODE_)/.test(key)));
  const env = { ...inherited, HOME: at('home'), PATH: `${at('bin')}:${path.dirname(process.execPath)}:${process.env.PATH}`, WASM_JOBS: '2' };
  const run = (command, extra = {}) => new Promise(resolve => {
    const child = spawn('bash', ['-c', command], { cwd: root, env: { ...env, ...extra } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    child.on('close', code => resolve({ code, output }));
  });
  const ok = async (command, extra) => {
    const { code, output } = await run(command, extra);
    assert.equal(code, 0, `${command}\n${output}`);
    return output;
  };
  const fails = async (command, extra) => {
    const { code, output } = await run(command, extra);
    assert.notEqual(code, 0, `${command} should fail\n${output}`);
    return output;
  };
  const lines = file => fs.existsSync(at(file)) ? fs.readFileSync(at(file), 'utf8').trim().split('\n') : [];
  return {
    root, at, write, run, ok, fails,
    read: file => fs.readFileSync(at(file), 'utf8'),
    exists: file => fs.existsSync(at(file)),
    links: () => lines('links.log'),
    compiles: () => lines('compiles.log')
  };
}
const buildPreview = 'wasm/scripts/build_all.sh preview';
const verifyPreview = 'node wasm/scripts/runtime-manifest.mjs verify preview';
const source = 'wasm/preview/source.cpp';
const out = 'wasm/build/orca-wasm64-preview/wasm/preview';
const receipt = 'wasm/build/runtime-identities/preview.json';

describe('build scripts', { concurrency: 4 }, () => {
  test('a current module is not built again', async t => {
    const { ok, links } = fixture(t);
    assert.match(await ok(buildPreview), /Current: preview$/m);
    assert.match(await ok(buildPreview), /preview: already current/);
    assert.equal(links().length, 1);
  });

  test('only the folder of the dependencies is emptied', async t => {
    const { root, write, ok, fails, read, exists } = fixture(t);
    write('notes/keep', '');
    for (const prefix of [`${root}/wasm/build/prefix-a/../../../notes`, `${root}/notes`, root, `${root}/wasm`]) {
      await fails('wasm/scripts/build_deps.sh', { WASM_PREFIX: prefix });
    }
    fs.mkdirSync(path.join(root, 'wasm/build'), { recursive: true });
    fs.symlinkSync(path.join(root, 'notes'), path.join(root, 'wasm/build/prefix-link'));
    await fails('wasm/scripts/build_deps.sh', { WASM_PREFIX: `${root}/wasm/build/prefix-link` });
    write('elsewhere/notes/keep', '');
    fs.rmSync(path.join(root, 'wasm/build/src'), { recursive: true, force: true });
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'wasm/build/src'));
    await fails('wasm/scripts/build_deps.sh');
    assert.ok(exists('notes/keep') && exists('elsewhere/notes/keep') && exists('wasm/scripts/build_deps.sh'));
    // Folders that someone else put beside the archives stay.
    fs.unlinkSync(path.join(root, 'wasm/build/src'));
    write('wasm/build/src/mine/keep', '');
    fs.symlinkSync(path.join(root, 'notes/locked'), path.join(root, 'wasm/build/prefix-wasm64.lock'));
    write('notes/locked', 'text');
    await ok('wasm/scripts/build_deps.sh');
    assert.ok(exists('wasm/build/src/mine/keep'));
    assert.equal(read('notes/locked'), 'text', 'Taking a lock empties no file');
    // A recipe that someone runs without build_deps.sh deletes nothing.
    write('wasm/deps/build_expat.sh', fs.readFileSync(path.join(repo, 'wasm/deps/build_expat.sh')));
    write('mine-work/expat/keep', '');
    await fails('bash wasm/deps/build_expat.sh', { WASM_PREFIX: `${root}/mine` });
    assert.ok(exists('mine-work/expat/keep'));
  });

  test('files that the last build did not finish are linked again', async t => {
    const { at, write, ok, read } = fixture(t);
    await ok(buildPreview);
    const expected = fs.readFileSync(at(`${out}/orca_preview.wasm`));
    for (const damage of [
      () => write(`${out}/orca_preview.wasm`, wasm('from another build')),
      () => write(`${out}/orca_preview.wasm`, expected.subarray(0, 9)),
      () => fs.rmSync(at(`${out}/orca_preview.wasm`)),
      () => write(`${out}/orca_preview.js`, 'from another build')
    ]) {
      damage();
      await ok(buildPreview);
      assert.deepEqual(fs.readFileSync(at(`${out}/orca_preview.wasm`)), expected);
      assert.equal(read(`${out}/orca_preview.js`), 'original');
      await ok(verifyPreview);
    }
  });

  test('a module put back from an earlier build is linked again', async t => {
    const { at, write, ok, read } = fixture(t);
    await ok(buildPreview);
    const earlier = [receipt, `${out}/runtime-manifest.json`, `${out}/orca_preview.js`, `${out}/orca_preview.wasm`].map(file => [file, fs.readFileSync(at(file))]);
    write(source, 'new release');
    await ok(buildPreview);
    for (const [file, bytes] of earlier) write(file, bytes);
    await ok(buildPreview);
    assert.equal(read(`${out}/orca_preview.js`), 'new release');
  });

  test('a changed source file is compiled whatever its date is', async t => {
    const { at, write, ok, read } = fixture(t);
    await ok(buildPreview);
    const time = file => fs.statSync(at(file)).mtimeMs;
    // Long ago, and between the start of the last build and its first object.
    for (const chooseDate of [() => Date.parse('2020-06-11'), () => (time('wasm/build/orca-wasm64-preview/build-inputs.json') + time(`${out}/orca_preview.o`)) / 2]) {
      const date = chooseDate();
      write(source, `changed ${date}`);
      fs.utimesSync(at(source), new Date(date), new Date(date));
      const kept = time(source);
      await ok(buildPreview);
      assert.equal(read(`${out}/orca_preview.js`), `changed ${date}`);
      assert.equal(time(source), kept, 'A new date would disturb a module that another shell is building');
    }
  });

  test('source that changes during the build gets no receipt', async t => {
    const { at, write, ok, fails, read, exists } = fixture(t);
    const extra = 'wasm/preview/extra.cpp';
    for (const change of [`echo added > ${extra}`, `echo changed > ${extra}`, `rm ${extra}`]) {
      write(source, `during ${change}`);
      assert.match(await fails(buildPreview, { WHILE_COMPILING: change }), /Source changed during the build: wasm\/preview\/extra\.cpp;/, change);
      assert.equal(exists(receipt), false);
    }
    // The object holds what the file held for a moment, so the file is compiled again when it is back with its old date.
    write(source, 'first');
    await fails(buildPreview, { WHILE_COMPILING: `echo other > ${source}` });
    write(source, 'first');
    fs.utimesSync(at(source), new Date('2020-06-11'), new Date('2020-06-11'));
    await ok(buildPreview);
    assert.equal(read(`${out}/orca_preview.js`), 'first');
    // An edit after the last look at the source leaves a module that is old at once.
    write('bin/ninja', `#!/bin/bash\nPATH="\${PATH#*:}" ninja "$@" || exit\ncase " $* " in *" -n "*) echo edited > ${source} ;; esac\n`, 0o755);
    write(source, 'second');
    assert.match(await fails(buildPreview), /Stale preview runtime/);
  });

  test('changed dependencies compile everything again', async t => {
    const { write, ok, compiles } = fixture(t);
    const buildBoth = `${buildPreview} preview-wasm32`;
    await ok(buildBoth);
    write('wasm/deps/build_zlib.sh', 'mkdir -p "$WASM_PREFIX"; touch "$WASM_PREFIX/newer"\n');
    await ok(buildBoth);
    assert.equal(compiles().length, 4);
    // A changed source file is compiled once for each module, and a script that is not a dependency recipe changes no object.
    write(source, 'changed');
    await ok(buildBoth);
    write('wasm/scripts/memcap.sh', 'changed');
    await ok(buildBoth);
    assert.equal(compiles().length, 6);
  });

  test('a failed build leaves nothing that passes for a finished module', async t => {
    const { at, write, ok, fails, exists } = fixture(t);
    await ok(buildPreview);
    fs.rmSync(at(receipt));
    const emcmake = fs.readFileSync(at('bin/emcmake'));
    write('bin/emcmake', '#!/bin/sh\necho "no configure"; exit 16\n', 0o755);
    await fails(buildPreview);
    assert.equal(exists(receipt), false);
    await fails(verifyPreview);
    write('bin/emcmake', emcmake, 0o755);
    await ok(buildPreview);
  });

  test('the name of a module decides its architecture, folder and options', async t => {
    const { root, write, ok, fails, read, exists, links } = fixture(t);
    await ok(buildPreview);
    write('wasm/build/prefix-wasm64/marker', '');
    const prefix64 = `${root}/wasm/build/prefix-wasm64`;
    await fails('wasm/scripts/build_deps.sh', { WASM_ARCH: '32', WASM_PREFIX: prefix64 });
    assert.ok(exists('wasm/build/prefix-wasm64/marker'));
    // A shell set up for the other architecture changes nothing.
    write('wasm/preview/source.cpp', 'changed');
    await ok('wasm/scripts/build_orca.sh preview', { WASM_ARCH: '32', WASM_PREFIX: prefix64, WASM_CFLAGS: '-O0' });
    assert.equal(JSON.parse(read(`${out}/runtime-manifest.json`)).build.architecture, '64');
    assert.match(links().at(-1), /MEMORY64=1/);
    await ok(verifyPreview);
    await ok('wasm/scripts/build_all.sh preview-wasm32', { WASM_ARCH: '64', WASM_PREFIX: prefix64 });
    assert.doesNotMatch(links().at(-1), /MEMORY64/);
    // Neither does an option that someone changed in the CMake cache or in a toolchain file of the calling shell.
    await ok('cmake -S . -B wasm/build/orca-wasm64-preview -DORCA_WASM_HOT_O2=OFF');
    write('mine.cmake', 'set(ORCA_WASM_HOT_O2 OFF CACHE BOOL "" FORCE)\n');
    write(source, 'changed again');
    await ok(buildPreview, { CMAKE_TOOLCHAIN_FILE: `${root}/mine.cmake` });
    assert.match(links().at(-1), /orca_preview ON/);
  });

  test('settings of the calling shell reach neither the compiler nor the receipt', async t => {
    const { root, ok, read, exists } = fixture(t);
    const settings = Object.fromEntries(['CFLAGS', 'EM_CONFIG', 'CMAKE_C_COMPILER_LAUNCHER', 'CMAKE_CXX_COMPILER_LAUNCHER'].map(name => [name, 'mine']));
    await ok('wasm/scripts/build_all.sh preview && wasm/scripts/build_orca.sh preview-wasm32',
      { ...settings, ORCA_RUNTIME_IDENTITIES: `${root}/mine`, WHILE_COMPILING: `printenv ${Object.keys(settings).join(' ')} >> inherited || true` });
    assert.equal(read('inherited'), '');
    assert.equal(exists('mine'), false);
    await ok(`${verifyPreview} && ${verifyPreview}-wasm32`);
  });

  test('another compiler release is refused', async t => {
    const { write, ok, fails, exists } = fixture(t);
    write('bin/emcc', '#!/bin/sh\necho "emcc (stand-in) 7.0.21 (6.0.11-git)"\n', 0o755);
    assert.match(await fails(buildPreview, { ORCA_EMSCRIPTEN_VERSION: '7.0.21' }), /Unexpected Emscripten.*expected 6\.0\.11/);
    assert.equal(exists(receipt), false);
    write('bin/emcc', '#!/bin/sh\necho "emcc (stand-in) 6.0.11 (0123456789)"\n', 0o755);
    await ok(buildPreview);
  });

  test('two shells building the same module take turns', async t => {
    const { run, links } = fixture(t);
    const results = await Promise.all([1, 2].map(() => run(buildPreview, { LINK_SECONDS: '0.5' })));
    for (const { code, output } of results) assert.equal(code, 0, output);
    assert.equal(links().length, 1, 'The second shell finds the module finished');
  });

  test('the engine brings the parity driver, which has its own check', async t => {
    const { write, ok, fails } = fixture(t);
    await ok('wasm/scripts/build_all.sh engine');
    await ok('node wasm/scripts/runtime-manifest.mjs verify parity-driver');
    write('wasm/spike/slice_driver.cpp', 'changed');
    await ok('node wasm/scripts/runtime-manifest.mjs verify engine');
    assert.match(await fails('node wasm/scripts/runtime-manifest.mjs verify parity-driver'), /Stale parity-driver runtime/);
  });

  // The real NLopt recipe with a tiny archive instead of the pinned one.
  const nlopt = ({ root, at, write }, algorithms = 'all\n') => {
    write('make/nlopt-2.5.0/CMakeLists.txt', 'cmake_minimum_required(VERSION 3.18)\nproject(nlopt NONE)\ninstall(FILES algorithms DESTINATION include)\n');
    write('make/nlopt-2.5.0/algorithms', algorithms);
    execFileSync('tar', ['-czf', at('nlopt.tar.gz'), '-C', at('make'), 'nlopt-2.5.0']);
    write('wasm/deps/nlopt-prune-algorithms.patch', '--- a/algorithms\n+++ b/algorithms\n@@ -1 +1 @@\n-all\n+few\n');
    const checksum = crypto.createHash('sha256').update(fs.readFileSync(at('nlopt.tar.gz'))).digest('hex');
    write('wasm/deps/build_nlopt.sh', fs.readFileSync(path.join(repo, 'wasm/deps/build_nlopt.sh'), 'utf8').replace(/\b[0-9a-f]{64}\b/, checksum));
    // The last argument of curl is the output file.
    write('bin/curl', `#!/bin/bash\ncp "${root}/nlopt.tar.gz" "\${@: -1}"\n`, 0o755);
  };
  const stamp = 'wasm/build/prefix-wasm64/base-recipe.sha256';

  test('a patch that does not fit or is missing stops the build', async t => {
    const tree = fixture(t);
    nlopt(tree, 'some other release\n');
    await tree.fails('wasm/scripts/build_deps.sh');
    await tree.fails('wasm/scripts/build_deps.sh');
    assert.equal(tree.exists(stamp), false);
    nlopt(tree);
    const patch = tree.read('wasm/deps/nlopt-prune-algorithms.patch');
    fs.rmSync(tree.at('wasm/deps/nlopt-prune-algorithms.patch'));
    await tree.fails('wasm/scripts/build_deps.sh');
    assert.equal(tree.exists(stamp), false);
    tree.write('wasm/deps/nlopt-prune-algorithms.patch', patch);
    await tree.ok('wasm/scripts/build_deps.sh');
    assert.equal(tree.read('wasm/build/prefix-wasm64/include/algorithms'), 'few\n');
  });

  test('an interrupted or damaged download is replaced', async t => {
    const tree = fixture(t);
    nlopt(tree);
    const curl = tree.read('bin/curl');
    tree.write('bin/curl', '#!/bin/bash\necho partial > "${@: -1}"\nexit 18\n', 0o755);
    await tree.fails('wasm/scripts/build_deps.sh');
    tree.write('bin/curl', curl, 0o755);
    await tree.ok('wasm/scripts/build_deps.sh');
    tree.write('wasm/build/src/nlopt-2.5.0.tar.gz', 'damaged');
    fs.rmSync(tree.at(stamp));
    await tree.ok('wasm/scripts/build_deps.sh');
    // Nothing that is not the pinned archive is ever used.
    tree.write('wasm/build/src/nlopt-2.5.0.tar.gz', 'damaged');
    fs.rmSync(tree.at(stamp));
    tree.write('nlopt.tar.gz', 'something else');
    await tree.fails('wasm/scripts/build_deps.sh');
    assert.equal(tree.exists(stamp), false);
  });

  test('the profile packer never writes into the source profiles', async t => {
    const { root, write, ok, fails, read } = fixture(t);
    const pack = fs.readFileSync(path.join(repo, 'wasm/web/tools/pack_profiles.mjs'));
    write('pack.mjs', pack);
    write('tree/profiles/repo/resources/profiles/Vendor.json', '{"name":"Vendor"}');
    write('tree/profiles/repo/resources/profiles/Vendor/machine/a.json', '{"name":"a"}');
    const source = path.join(root, 'tree/profiles/repo');
    fs.mkdirSync(path.join(root, 'linked'));
    fs.symlinkSync(path.join(source, 'resources/profiles'), path.join(root, 'linked/profiles'));
    for (const target of ['tree/profiles/repo/resources', 'tree/profiles/repo/resources/profiles', 'linked', 'tree']) {
      assert.match(await fails(`node pack.mjs "${source}" "${target}"`), /overlaps the source profiles/, target);
    }
    for (const vendor of ['../../tree/profiles/repo/resources/profiles/Vendor', '..', 'Vendor/machine']) {
      assert.match(await fails(`node pack.mjs "${source}" out "${vendor}"`), /without a path/, vendor);
    }
    assert.equal(read('tree/profiles/repo/resources/profiles/Vendor.json'), '{"name":"Vendor"}');
    assert.equal(read('tree/profiles/repo/resources/profiles/Vendor/machine/a.json'), '{"name":"a"}');
    await ok(`node pack.mjs "${source}" tree/profiles/repo/wasm/build/web`);
    assert.equal(JSON.parse(read('tree/profiles/repo/wasm/build/web/profiles/Vendor.json')).files['Vendor/machine/a.json'], '{"name":"a"}');
  });

  test('the profile packer only removes what an earlier pack wrote', async t => {
    const { root, write, ok, fails, read, exists } = fixture(t);
    write('pack.mjs', fs.readFileSync(path.join(repo, 'wasm/web/tools/pack_profiles.mjs')));
    for (const vendor of ['Kept', 'Gone']) {
      write(`resources/profiles/${vendor}.json`, '{}');
      write(`resources/profiles/${vendor}/a_cover.png`, 'cover');
      write(`resources/profiles/${vendor}/bed.png`, 'picture');
    }
    await ok('node pack.mjs . out');
    await ok('node pack.mjs . out Kept');
    assert.deepEqual(JSON.parse(read('out/profiles/index.json')).map(({ name }) => name), ['Gone', 'Kept'], 'A pack of one vendor keeps the others');
    write('out/profiles/notes.txt', 'mine');
    for (const file of ['Gone.json', 'Gone', 'Kept/bed.png']) fs.rmSync(path.join(root, 'resources/profiles', file), { recursive: true });
    await ok('node pack.mjs . out');
    assert.deepEqual(['Gone.json', 'covers/Gone/a_cover.png', 'assets/Gone/bed.png', 'assets/Kept/bed.png'].filter(file => exists(`out/profiles/${file}`)), []);
    assert.ok(exists('out/profiles/notes.txt') && exists('out/profiles/covers/Kept/a_cover.png'));
    // An output that is a link or contains one leads to files of someone else.
    write('elsewhere/Kept/a_cover.png', 'mine');
    fs.rmSync(path.join(root, 'out/profiles/covers'), { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'out/profiles/covers'));
    fs.mkdirSync(path.join(root, 'other'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'other/profiles'));
    for (const target of ['out', 'other']) assert.match(await fails(`node pack.mjs . ${target}`), /is a link or contains one/, target);
    assert.equal(read('elsewhere/Kept/a_cover.png'), 'mine');
  });
});
