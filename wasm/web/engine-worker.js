/**
 * @file engine-worker.js
 * Dedicated Web Worker for the OrcaSlicer WebAssembly engine.
 * Receives RPC messages, fetches vendor bundles directly, and runs engine-core.
 */

import { createEngineCore } from './engine-core.js';
import { prepareEngineAssets } from './engine-assets.js';

let core = null;
let profilesUrl = '/wasm/build/web/profiles/';
let resourcesLoaded = false;
const loadedVendors = new Set();
const activeControllers = new Map();

// The browser frees this lock when the worker dies. That is how the page finds out, see orca-engine.js.
const lifeLock = `orca-engine-${Date.now()}-${Math.random()}`;
const holdLifeLock = async () => self.navigator.locks.request(lifeLock, () => {
  postMessage({ lifeLock });
  return new Promise(() => {});
});
holdLifeLock().catch(err => {
  // The engine works all the same. The page waits for this first message.
  console.warn('[engine] the page cannot notice when this worker dies:', err);
  postMessage({ lifeLock: null });
});

/** Tells the page that the module crashed. A crash while it starts already rejects `init`. */
function reportCrash(reason) {
  if (core) postMessage({ crashed: String(reason || 'The WebAssembly module crashed') });
}

// A slicing thread that crashes never finishes its job. The generated loader then throws the ErrorEvent of that
// thread's worker here. Other uncaught errors do not touch the module.
self.addEventListener?.('error', ({ error }) => {
  if (error instanceof WebAssembly.RuntimeError || error instanceof ErrorEvent) reportCrash(error.message);
});

/**
 * Handles incoming RPC messages from the main thread.
 */
self.onmessage = async (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  const { id, method, args, type } = data;

  // Handle cancellation/abort requests
  if (method === 'abort' || method === 'cancel' || type === 'abort') {
    const targetId = args?.targetId ?? data.targetId;
    if (targetId && activeControllers.has(targetId)) {
      activeControllers.get(targetId).abort();
    }
    return;
  }

  if (typeof id !== 'number') return;

  try {
    switch (method) {
      case 'init': {
        const { moduleUrl, profilesUrl: pUrl, threads } = args || {};
        if (pUrl) {
          profilesUrl = new URL(pUrl, self.location.href).href;
        } else {
          profilesUrl = new URL(profilesUrl, self.location.href).href;
        }

        const assets = await prepareEngineAssets(
          new URL(moduleUrl || '/wasm/build/orca-wasm64/wasm/engine/orca_engine.mjs', self.location.href).href,
          progress => postMessage({ id, progress })
        );
        const absModuleUrl = assets.moduleUrl;
        const mod = await import(absModuleUrl);
        const moduleFactory = mod.createOrcaEngine || mod.default;

        // Reuse the generated loader's fetch and streaming compilation.
        const originalFetch = globalThis.fetch;
        globalThis.fetch = assets.fetch;
        try {
        core = await createEngineCore({
          moduleFactory,
          locateFile: (path, prefix) => {
            if (path.endsWith('.wasm')) {
              return assets.wasmUrl;
            }
            return (prefix || '') + path;
          },
          threads,
          onAbort: reportCrash
        });
        await assets.finish();
        } finally { globalThis.fetch = originalFetch; }

        await core.call('init', { resourcesDir: '/resources', dataDir: '/data' });
        postMessage({ id, ok: true, result: {} });
        break;
      }

      case 'loadVendors': {
        if (!core) throw new Error('Engine not initialized');
        const { vendors = [] } = args || {};

        // Fetch runtime resources bundle once
        if (!resourcesLoaded) {
          const candidates = [
            new URL('resources.json', profilesUrl).href,
            new URL('../resources.json', profilesUrl).href,
            profilesUrl.replace(/\/profiles\/?$/, '') + '/resources.json',
            '/wasm/build/web/resources.json'
          ];

          let loaded = false;
          for (const url of candidates) {
            try {
              const resp = await fetch(url);
              if (resp.ok) {
                const resBundle = await resp.json();
                await core.addVendorBundle(resBundle);
                loaded = true;
                break;
              }
            } catch (_) {}
          }
          if (!loaded) {
            // Non-fatal warning if resources.json not hosted
            console.warn('[engine-worker] Note: resources.json could not be loaded from profiles directory');
          }
          resourcesLoaded = true;
        }

        // Fetch each requested vendor bundle
        for (const vendor of vendors) {
          if (!loadedVendors.has(vendor)) {
            const vendorUrl = new URL(
              `${encodeURIComponent(vendor)}.json`,
              profilesUrl.endsWith('/') ? profilesUrl : profilesUrl + '/'
            ).href;

            const resp = await fetch(vendorUrl);
            if (!resp.ok) {
              throw new Error(`Failed to fetch vendor bundle ${vendor}: ${resp.status} ${resp.statusText}`);
            }
            const bundle = await resp.json();
            await core.addVendorBundle(bundle);
            loadedVendors.add(vendor);
          }
        }

        // Notify C++ engine to reload vendors from /data/system
        const result = await core.call('loadVendors', {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'listPresets': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('listPresets', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'selectPresets': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('selectPresets', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getConfig': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('getConfig', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getConfigDef': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('getConfigDef', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'evaluateRules': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('evaluateRules', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'setOptions': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('setOptions', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'resetOptions': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('resetOptions', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'loadModel': {
        if (!core) throw new Error('Engine not initialized');
        const { fileName, bytes } = args || {};
        const result = await core.loadModel(fileName, bytes);
        postMessage({ id, ok: true, result });
        break;
      }

      case 'readFile': {
        if (!core) throw new Error('Engine not initialized');
        const { path: filePath } = args || {};
        const bytes = core.readFile(filePath);
        postMessage({ id, ok: true, result: { buffer: bytes } }, [bytes.buffer]);
        break;
      }

      case 'writeFile': {
        if (!core) throw new Error('Engine not initialized');
        const { path: filePath, bytes } = args;
        core.writeFile(filePath, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
        postMessage({ id, ok: true });
        break;
      }
      case 'addModel': {
        if (!core) throw new Error('Engine not initialized');
        let result;
        if (args && args.bytes) {
          const { fileName, bytes } = args;
          result = await core.addModel(fileName, bytes);
        } else {
          result = await core.call('addModel', args || {});
        }
        postMessage({ id, ok: true, result });
        break;
      }

      case 'loadStepMesh': {
        if (!core) throw new Error('Engine not initialized');
        const result = args?.bytes
          ? await core.loadStepMesh(args.fileName, args.bytes, { replace: args.replace })
          : await core.call('loadStepMesh', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'listObjects': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('listObjects', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getMesh': {
        if (!core) throw new Error('Engine not initialized');
        const objectId = typeof args === "number" ? args : (args?.objectId ?? args?.id);
        const meshArgs = args?.forViewer === true ? { objectId, forViewer: true } : { objectId };
        const result = await core.call('getMesh', meshArgs);
        result.buffer = core.readFile(result.path);
        postMessage({ id, ok: true, result }, [result.buffer.buffer]);
        break;
      }

      case 'setInstanceTransform': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('setInstanceTransform', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'deleteObject': {
        if (!core) throw new Error('Engine not initialized');
        const objectId = typeof args === "number" ? args : (args?.objectId ?? args?.id);
        const result = await core.call('deleteObject', { objectId });
        postMessage({ id, ok: true, result });
        break;
      }

      case 'duplicateInstance': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('duplicateInstance', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'arrange': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('arrange', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getObjectTree': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('getObjectTree', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'addVolume': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('addVolume', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'deleteVolume': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('deleteVolume', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'renameObject': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('renameObject', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'renameVolume': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('renameVolume', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'setObjectConfig': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('setObjectConfig', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'resetObjectConfig': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('resetObjectConfig', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'setVolumeExtruder': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('setVolumeExtruder', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'listPlates': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('listPlates', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'addPlate': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('addPlate', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'deletePlate': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('deletePlate', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'setPlateConfig': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('setPlateConfig', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getSupportPainting': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('getSupportPainting', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'setSupportPainting': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('setSupportPainting', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'clearSupportPainting': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('clearSupportPainting', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getSeamPainting': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('getSeamPainting', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'setSeamPainting': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('setSeamPainting', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'clearSeamPainting': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('clearSeamPainting', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'cutObject': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('cutObject', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'cutObjectWithConnectors': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call('cutObjectWithConnectors', args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getMeshHealth':
      case 'checkMeshHealth':
      case 'repairObject':
      case 'repairMesh': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call(method, args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getPaintOverlay': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call(method, args || {});
        const bytes = core.readFile(result.path);
        result.buffer = bytes;
        postMessage({ id, ok: true, result }, [bytes.buffer]);
        break;
      }

      case 'paintStroke':
      case 'getPaintData':
      case 'setPaintData':
      case 'clearPaint': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call(method, args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'getLayerHeightProfile':
      case 'setLayerHeightProfile':
      case 'adaptiveLayerHeights':
      case 'smoothLayerHeights':
      case 'adjustLayerHeights':
      case 'resetLayerHeights':
      case 'getObjectLayers': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call(method, args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'addText':
      case 'updateText':
      case 'getText':
      case 'getLayerEvents':
      case 'setLayerEvents':
      case 'clearLayerEvents': {
        if (!core) throw new Error('Engine not initialized');
        const result = await core.call(method, args || {});
        postMessage({ id, ok: true, result });
        break;
      }

      case 'slice': {
        if (!core) throw new Error('Engine not initialized');
        const controller = new AbortController();
        activeControllers.set(id, controller);

        try {
          const onProgress = (prog) => {
            postMessage({ id, progress: prog });
          };

          const sliceArgs = { ...(args || {}), outPath: (args && args.outPath) || '/out/plate_1.gcode' };
          const sliceResult = await core.slice({ ...sliceArgs,
            onProgress,
            signal: controller.signal
          });

          // Zero-copy transfer of G-code buffer to the page
          postMessage({ id, ok: true, result: sliceResult }, [sliceResult.gcode.buffer]);
        } finally {
          activeControllers.delete(id);
        }
        break;
      }

      case 'dispose': {
        if (core) {
          core.dispose();
          core = null;
        }
        postMessage({ id, ok: true, result: {} });
        break;
      }

      default: {
        if (core) {
          const result = await core.call(method, args || {});
          postMessage({ id, ok: true, result });
          break;
        }
        throw new Error(`Unknown RPC method: ${method}`);
      }
    }
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError) reportCrash(err.message);
    postMessage({
      id,
      ok: false,
      canceled: Boolean(err?.canceled || err?.name === 'AbortError' || err?.message === 'canceled'),
      error: err instanceof Error ? err.message : String(err)
    });
  }
};
