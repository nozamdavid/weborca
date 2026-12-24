import { execSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { preview } from '../../../app/node_modules/vite/dist/node/index.js';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const appDir = path.resolve(repoRoot, 'wasm/app');

function getMaxMtime(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  const stat = fs.statSync(dirPath);
  if (stat.isFile()) return stat.mtimeMs;
  let max = stat.mtimeMs;
  for (const child of fs.readdirSync(dirPath)) {
    max = Math.max(max, getMaxMtime(path.join(dirPath, child)));
  }
  return max;
}

/** Builds the app into outDir. */
export function buildApp(outDir) {
  console.log(`[Server] Building into ${outDir} ...`);
  execSync(`npx vite build --outDir ${outDir} --emptyOutDir`, { cwd: appDir, stdio: 'inherit' });
}

/** Refuses a build that is older than the app source or the compiled modules. */
export function assertCurrentDist(outDir) {
  // Same engine and STEP module directories as wasm/app/vite.config.ts.
  const engineBuildDir = path.resolve(repoRoot, process.env.ORCA_ENGINE_DIR || 'wasm/build/orca-wasm64/wasm/engine');
  const stepModuleDir = path.resolve(repoRoot, process.env.ORCA_STEP_MODULE_DIR || 'wasm/build/step-module');
  const inputs = [...['src', 'public', 'vite.config.ts', 'index.html'].map(name => path.join(appDir, name)),
    path.resolve(repoRoot, 'wasm/web'), path.join(engineBuildDir, 'orca_engine.wasm'), path.join(stepModuleDir, 'step_tessellate.wasm')];
  if (getMaxMtime(outDir) < Math.max(...inputs.map(getMaxMtime))) {
    throw new Error(`The dist directory (${outDir}) is older than the source files. Refusing to run.`);
  }
}

let server = null;

/**
 * Serves the app on the port with Vite's preview server, inside this process so that it cannot outlive the suite.
 * APP_TEST_DIST names a finished build. APP_TEST_FROZEN_DIST=1 or frozenDist accepts it when it is older than the source.
 */
export async function startServer(port, testName, { frozenDist = false } = {}) {
  let outDir;
  if (process.env.APP_TEST_DIST) {
    outDir = path.resolve(process.env.APP_TEST_DIST);
    if (!frozenDist && process.env.APP_TEST_FROZEN_DIST !== '1') assertCurrentDist(outDir);
  } else {
    outDir = path.resolve(repoRoot, `wasm/build/tests-app/dist-${testName}`);
    buildApp(outDir);
  }
  server = await preview({ root: appDir, build: { outDir }, preview: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' });
  console.log(`[Server] Vite preview server ready at http://127.0.0.1:${port}`);
}

export async function stopServer() {
  if (!server) return;
  const { httpServer } = server;
  server = null;
  httpServer.closeAllConnections();
  await new Promise(resolve => httpServer.close(resolve));
}
