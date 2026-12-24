import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let root;

/** A new folder for this process. It is removed when the process ends, also after a failed test and when the run is stopped. */
export function tempFolder(name) {
  if (!root) {
    root = mkdtempSync(path.join(tmpdir(), 'orca-node-test-'));
    process.on('exit', () => rmSync(root, { recursive: true, force: true }));
    // Without a handler, these end the process without its exit event.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));
  }
  return mkdtempSync(path.join(root, `${name}-`));
}

/** esbuild plugin: leaves out the translations, which are 30 MB. English stays. */
export const englishOnly = { name: 'english-only', setup(build) {
  build.onLoad({ filter: /\/locales\/\w+\.json$/ }, ({ path: file }) => file.endsWith('/en.json') ? undefined : { contents: '{}', loader: 'json' });
} };
