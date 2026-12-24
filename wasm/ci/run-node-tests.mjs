// Runs the suites in wasm/tests/node from the repository root.
//   (no option)  every suite that starts no browser; needs the compiled modules
//   --source     only those that need no compiled module either
//   --browser    only the suites that launch Chromium
//   --list       print the selection without running it
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const dir = 'wasm/tests/node';
const option = name => process.argv.includes(name);
const selected = fs.readdirSync(dir).filter(file => file.endsWith('.test.mjs')).filter(file => {
  const text = fs.readFileSync(`${dir}/${file}`, 'utf8');
  const browser = /chromium\.launch\(/.test(text);
  const engine = /ORCA_ENGINE_MODULE|lib\/storeHarness/.test(text);
  return browser === option('--browser') && !(option('--source') && engine);
});
console.log('Selected suites:', selected.join(', '));
if (option('--list')) process.exit(0);
// The suites read packed profiles and repack them only when they are missing.
for (const out of ['wasm/build/tests-node', 'wasm/build/web']) {
  const packed = spawnSync(process.execPath, ['wasm/web/tools/pack_profiles.mjs', '.', out], { stdio: 'inherit' });
  if (packed.status !== 0) process.exit(packed.status ?? 1);
}
// Engines and browsers take up to several GB each; the source suites are small.
const concurrency = option('--source') ? 4 : 1;
const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', `--test-concurrency=${concurrency}`, ...selected.map(name => `${dir}/${name}`)], { stdio: 'inherit', env: process.env });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
