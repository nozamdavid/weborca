#!/usr/bin/env node
// Runs the browser suites in this folder, several at a time, and prints one line for each.
//   node wasm/tests/app/run-all.mjs [--jobs N] [suite ...]
// Without APP_TEST_DIST it builds the app once first. Logs and the last screen of each suite go to wasm/build/tests-app/logs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { firefox } from '../node_modules/playwright/index.mjs';
import { assertCurrentDist, buildApp } from './lib/dist.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '../../..');
// Started by hand: smoke has its own step in the workflow, preview-performance measures.
const byHand = ['smoke', 'preview-performance'];
const LIMIT_S = 600;

const args = process.argv.slice(2);
const jobsAt = args.indexOf('--jobs');
// A suite with its browser takes up to about 2 GB and keeps two processor threads busy.
const jobs = jobsAt >= 0 ? Number(args.splice(jobsAt, 2)[1])
  : Math.max(1, Math.floor(Math.min(process.availableMemory() / 2 ** 31, os.availableParallelism() / 2)));
const all = fs.readdirSync(dir).filter(file => file.endsWith('.mjs') && /from '\.\/lib\/browser\.mjs'/.test(fs.readFileSync(path.join(dir, file), 'utf8')))
  .map(file => file.slice(0, -4));
const unknown = args.filter(name => !all.includes(name));
if (unknown.length || !(jobs >= 1)) { console.error(unknown.length ? `No such suite: ${unknown.join(', ')}` : '--jobs needs a number'); process.exit(2); }
const selected = args.length ? args : all.filter(name => !byHand.includes(name));

const env = { ...process.env, APP_TEST_FROZEN_DIST: '1' };
if (!fs.existsSync(firefox.executablePath())) env.SKIP_FIREFOX = '1';
if (!env.APP_TEST_DIST) {
  env.APP_TEST_DIST = path.join(root, 'wasm/build/tests-app/dist');
  buildApp(env.APP_TEST_DIST);
} else if (process.env.APP_TEST_FROZEN_DIST !== '1') assertCurrentDist(path.resolve(env.APP_TEST_DIST));
const logs = path.join(root, 'wasm/build/tests-app/logs');
fs.mkdirSync(logs, { recursive: true });
console.log(`${selected.length} suites, ${jobs} at a time, Chromium${env.SKIP_FIREFOX === '1' ? '' : ' and Firefox'}`);

const failed = [];
function run(name, port) {
  const log = path.join(logs, `${name}.log`), start = Date.now(), out = fs.openSync(log, 'w');
  const child = spawn(process.execPath, [path.join(dir, `${name}.mjs`)], {
    cwd: root, env: { ...env, PORT: String(port), APP_TEST_LAST_SCREEN: log.replace(/log$/, 'png') }, detached: true, stdio: ['ignore', out, out]
  });
  const timer = setTimeout(() => { fs.appendFileSync(log, `\nError: stopped after ${LIMIT_S} s\n`); stop(child); }, LIMIT_S * 1000);
  fs.closeSync(out);
  return new Promise(resolve => child.on('exit', code => {
    clearTimeout(timer);
    stop(child); // The browser of a suite that ended early.
    const seconds = `${Math.round((Date.now() - start) / 1000)} s`;
    if (code === 0) console.log(`PASS ${name} (${seconds})`);
    else {
      failed.push(name);
      const reason = fs.readFileSync(log, 'utf8').split('\n').find(line => /Error\b.*: |: .*(exceeded|Error)/.test(line) && !/^\s*(name|let) /.test(line)) ?? `exit code ${code}`;
      console.log(`FAIL ${name} (${seconds}) ${reason.trim().slice(0, 200)}`);
    }
    resolve();
  }));
}
function stop(child) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }

let nextPort = 5600;
/** The next port that no other program listens on. */
async function freePort() {
  for (;;) {
    const port = nextPort++, server = net.createServer();
    if (await new Promise(resolve => server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => server.close(() => resolve(true))))) return port;
  }
}

const queue = [...selected];
await Promise.all(Array.from({ length: jobs }, async () => { while (queue.length) await run(queue.shift(), await freePort()); }));
console.log(failed.length ? `${failed.length} of ${selected.length} failed: ${failed.join(' ')}\nLogs: ${logs}` : `All ${selected.length} passed`);
process.exit(failed.length ? 1 : 0);
