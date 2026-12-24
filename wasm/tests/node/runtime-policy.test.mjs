import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import {
  isAppleMobile,
  selectEngineModuleUrls,
  supportsMemory64
} from '../../web/orca-engine.js';

test('the G-code preview picks its build by the same rule as the engine', async () => {
  const { outputFiles } = await build({
    entryPoints: [new URL('../../app/src/preview/previewRuntime.ts', import.meta.url).pathname],
    bundle: true, write: false, format: 'esm'
  });
  const { previewRuntimeDir } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const as = value => Object.defineProperty(globalThis, 'navigator', { configurable: true, value });
  try {
    as({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' });
    assert.equal(previewRuntimeDir(), '/preview/wasm32/');
    as({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 5 });
    assert.equal(previewRuntimeDir(), '/preview/wasm32/');
    as({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', maxTouchPoints: 0 });
    assert.equal(previewRuntimeDir(), supportsMemory64() ? '/preview/' : '/preview/wasm32/');
  } finally {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved); else delete globalThis.navigator;
  }
});

test('Apple mobile user agents use the wasm32 runtime', () => {
  assert.equal(isAppleMobile({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), true);
  assert.equal(isAppleMobile({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 5 }), true);
  assert.equal(isAppleMobile({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', maxTouchPoints: 0 }), false);

  const urls = selectEngineModuleUrls({
    navigatorLike: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
    memory64Supported: true
  });
  assert.equal(urls.length, 1);
  assert.equal(urls[0].endsWith('/engine/wasm32/orca_engine.mjs'), true);
});

test('browsers without memory64 use the wasm32 runtime', () => {
  const urls = selectEngineModuleUrls({
    navigatorLike: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
    memory64Supported: false
  });
  assert.deepEqual(urls.map(url => url.split('/').slice(-2).join('/')), ['wasm32/orca_engine.mjs']);
});

test('memory64 browsers try the 8 GB runtime before the 4 GB runtime', () => {
  const urls = selectEngineModuleUrls({
    navigatorLike: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
    memory64Supported: true
  });
  assert.deepEqual(urls.map(url => url.split('/').slice(-2).join('/')), [
    'memory64/orca_engine.mjs',
    'engine/orca_engine.mjs'
  ]);
});

test('the capability probe reports a boolean', () => {
  assert.equal(typeof supportsMemory64(), 'boolean');
});
