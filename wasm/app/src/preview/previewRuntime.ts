import { needsWasm32Runtime } from '../../../web/orca-engine.js';

/**
 * Where the preview build for this browser is served from. The main thread decides and tells its
 * worker, which cannot see the touch points that identify an iPad.
 */
export function previewRuntimeDir(): string {
  return needsWasm32Runtime() ? '/preview/wasm32/' : '/preview/';
}
