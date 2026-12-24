import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

test('every suite runs in one job, and only the browser job starts a browser', () => {
  const list = (...args) => execFileSync(process.execPath, ['wasm/ci/run-node-tests.mjs', '--list', ...args], { encoding: 'utf8' })
    .replace('Selected suites: ', '').trim().split(', ');
  const node = list(), browser = list('--browser'), source = list('--source');
  assert.deepEqual([...node, ...browser].sort(), fs.readdirSync('wasm/tests/node').filter(name => name.endsWith('.test.mjs')).sort());
  assert.ok(browser.includes('first-visit.test.mjs'));
  assert.ok(source.length > 50 && source.every(file => node.includes(file)));
  assert.ok(node.includes('engine.test.mjs') && !source.includes('engine.test.mjs'));

  const [, afterNode] = fs.readFileSync('.github/workflows/wasm.yml', 'utf8').split('  test-node:');
  const [testNode, testBrowser] = afterNode.split('  test-browser:');
  assert.match(testNode, /run-node-tests\.mjs$/m);
  assert.match(testBrowser, /playwright install[^]*run-node-tests\.mjs --browser/);
  assert.match(fs.readFileSync('.github/workflows/weborca-check.yml', 'utf8'), /run-node-tests\.mjs --source/);
});
