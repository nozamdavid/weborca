import { printerGatewayPlugin } from './printerGateway';
import { DEFAULT_COEP } from '../scripts/coep-policy.mjs';
/**
 * vite.config.ts - OrcaSlicer Web App Configuration
 *
 * Architecture & Asset Serving Strategy:
 * ---------------------------------------
 * 1. Cross-Origin Isolation (COOP / COEP):
 *    WebAssembly multi-threaded slicing utilizes SharedArrayBuffer and pthreads.
 *    Browsers mandate Cross-Origin Opener Policy ('same-origin') and
 *    Cross-Origin Embedder Policy ('require-corp') headers to enable SharedArrayBuffer.
 *    Both `server.headers` (dev) and `preview.headers` (vite preview) inject these headers.
 *
 * 2. Development Mode Asset Serving:
 *    During development (`npm run dev`), we do not duplicate heavy artifacts. The profiles and the
 *    settings layout are generated from the source when the server starts. A custom Vite middleware
 *    plugin maps:
 *      - `/engine/*`, `/preview/*` and the variants below them -> the directories in `compiledModules`
 *      - `/profiles/*` -> `wasm/build/web/profiles/*` (packed vendor profiles and index.json)
 *      - `/web/*`      -> `wasm/web/*` (orca-engine.js, engine-worker.js, engine-core.js)
 *      - `/resources/calib/*` -> `resources/calib/*` (Draco calibration models)
 *      - `/settings/*` -> `wasm/build/settings/*` (layout.json)
 *      - Root worker   -> `/engine-worker.js`, `/engine-core.js`, `/orca-engine.js` from `wasm/web/*`
 *      - Root preview  -> `/orca_preview.js`, `/orca_preview.wasm`
 *    Correct MIME types (application/wasm, application/javascript, application/json) and
 *    COOP/COEP headers are applied directly to all served responses.
 *
 * 3. Production Build (`vite build`):
 *    To ensure `dist/` is a completely self-contained static site that can be hosted on
 *    any static web server (or tested via `vite preview`), a custom `closeBundle` plugin hook
 *    checks the compiled modules (wasm/scripts/build_all.sh) against the source, fails when one is
 *    missing or old, and writes:
 *      - the compiled modules, under the same paths as above; the 64-bit preview also in root `dist/`
 *      - the vendor profiles, packed from `resources/profiles` -> `dist/profiles`
 *      - the settings layout, read from `src/slic3r/GUI/Tab.cpp` -> `dist/settings/layout.json` and `dist/layout.json`
 *      - `wasm/web` (worker & client libs)   -> `dist/web` and root `dist/`
 *      - `resources/calib` (.drc models only) -> `dist/resources/calib`
 *    This allows zero-config deployment without runtime backend proxying.
 */

import { defineConfig, loadEnv } from 'vite';

const coep = process.env.VITE_COEP || DEFAULT_COEP;
function compatibleCoep(server: any) {
  server.middlewares.use((req: any, res: any, next: () => void) => {
    const ua = req.headers['user-agent'] || '';
    const chrome = ua.match(/(?:Chrome|Chromium)\/(\d+)/);
    res.setHeader('Cross-Origin-Embedder-Policy', coep === 'credentialless' && chrome && Number(chrome[1]) >= 110 && !/EdgiOS|CriOS|Firefox|; wv\)/.test(ua) ? 'credentialless' : 'require-corp');
    res.setHeader('Vary', 'User-Agent, Accept-Encoding');
    next();
  });
}
if (!['require-corp', 'credentialless'].includes(coep)) throw new Error('Invalid VITE_COEP');
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { buildSync } from 'esbuild';
import { createOctoEverywhereGateway } from './gateway/octoEverywhere';
import { createAlphaAccess } from './gateway/alphaAccess';
import { moduleFiles, runtimes, verifyManifests } from '../scripts/runtime-manifest.mjs';

const repoRoot = path.resolve(__dirname, '../..');
// The main engine is built without OpenCASCADE (SLIC3R_WITH_OCCT=OFF). STEP import lazily loads the
// separate tessellation module "step" in its own worker and hands the packed mesh to the engine's
// loadStepMesh op.
// Explicit directories bind dev serving and production packaging to the same inputs.
const moduleDir = (name: keyof typeof runtimes, override?: string) =>
  override ? path.resolve(override) : path.resolve(repoRoot, runtimes[name].dir);
// Names from wasm/scripts/runtime-manifest.mjs with the path each module is served from. A variant comes
// before the main engine or preview, whose path is a prefix of its own.
const compiledModules = [
  { name: 'engine-memory64', route: 'engine/memory64', dir: moduleDir('engine-memory64', process.env.ORCA_ENGINE_MEMORY64_8GB_DIR) },
  { name: 'engine-wasm32', route: 'engine/wasm32', dir: moduleDir('engine-wasm32', process.env.ORCA_ENGINE_WASM32_DIR) },
  { name: 'step', route: 'engine/step', dir: moduleDir('step', process.env.ORCA_STEP_MODULE_DIR) },
  { name: 'engine', route: 'engine', dir: moduleDir('engine', process.env.ORCA_ENGINE_DIR) },
  { name: 'preview-wasm32', route: 'preview/wasm32', dir: moduleDir('preview-wasm32', process.env.ORCA_PREVIEW_WASM32_DIR) },
  { name: 'preview', route: 'preview', dir: moduleDir('preview', process.env.ORCA_PREVIEW_DIR) }
];
const previewBuildDir = compiledModules.find(({ name }) => name === 'preview')!.dir;

// Profiles and the settings layout take a fraction of a second to generate, so neither is ever reused.
function packProfiles(outDir: string) {
  execFileSync(process.execPath, [path.resolve(repoRoot, 'wasm/web/tools/pack_profiles.mjs'), repoRoot, outDir], { stdio: 'inherit' });
}
function extractSettingsLayout(file: string) {
  execFileSync(process.execPath, [path.resolve(repoRoot, 'wasm/settings/extract_tab_layout.mjs'), repoRoot, file], { stdio: 'inherit' });
}
const devProfilesDir = path.resolve(repoRoot, 'wasm/build/web/profiles');
const devSettingsDir = path.resolve(repoRoot, 'wasm/build/settings');
const webDir = path.resolve(repoRoot, 'wasm/web');
const calibBuildDir = path.resolve(repoRoot, 'resources/calib');
const handyModelsDir = path.resolve(repoRoot, 'resources/handy_models');
const webFiles = ['engine-worker.js', 'step-worker.js', 'engine-core.js', 'engine-assets.js', 'orca-engine.js', 'orca-engine.d.ts'];

function buildAlphaBootstrap(outfile: string, write = true) {
  return buildSync({
    entryPoints: [path.resolve(__dirname, 'src/alpha/bootstrap.ts')], outfile, write,
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'warning',
    define: { 'import.meta.env.VITE_ALPHA_GATE_ENABLED': '"1"', 'process.env.NODE_ENV': '"production"' }
  });
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.wasm':
      return 'application/wasm';
    case '.mjs':
    case '.js':
      return 'application/javascript';
    case '.json':
      return 'application/json';
    case '.html':
      return 'text/html';
    case '.css':
      return 'text/css';
    case '.png':
      return 'image/png';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}

function serveStaticFile(reqPath: string, baseDir: string, res: any): boolean {
  const safePath = path.normalize(reqPath).replace(/^(\.\.[\/\\])+/, '');
  const targetPath = path.join(baseDir, safePath);

  if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
    const mime = getMimeType(targetPath);
    res.setHeader('Content-Type', mime);
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    // The first middleware selects the compatible policy for all responses.
    fs.createReadStream(targetPath).pipe(res);
    return true;
  }
  return false;
}

function orcaAssetsPlugin() {
  let resolvedDistDir = path.resolve(__dirname, 'dist');
  let alphaUiEnabled = false;

  return {
    name: 'orca-assets-plugin',

    configResolved(config: any) {
      alphaUiEnabled = config.env?.VITE_ALPHA_GATE_ENABLED === '1';
      if (config.build?.outDir) {
        resolvedDistDir = path.resolve(config.root || __dirname, config.build.outDir);
      }
    },

    configureServer(server: any) {
      packProfiles(path.dirname(devProfilesDir));
      extractSettingsLayout(path.join(devSettingsDir, 'layout.json'));
      const missing = compiledModules.filter(({ name, dir }) => moduleFiles(name).some((file) => !fs.existsSync(path.join(dir, file))));
      if (missing.length) {
        server.config.logger.warn(`Not built yet: ${missing.map(({ name }) => name).join(', ')}. Run wasm/scripts/build_all.sh ${missing.map(({ name }) => name).join(' ')}`);
      }
      server.middlewares.use((req: any, res: any, next: () => void) => {
        const url = req.url ? req.url.split('?')[0] : '';

        if (url.startsWith('/profiles/assets/')) {
          const subPath = decodeURIComponent(url.substring('/profiles/assets/'.length));
          if (serveStaticFile(subPath, path.join(repoRoot, 'resources/profiles'), res)) return;
        }

        // Serve calibration models (Draco) at /resources/calib/
        if (url.startsWith('/resources/calib/')) {
          const subPath = url.replace(/^\/resources\/calib\//, '');
          if (serveStaticFile(subPath, calibBuildDir, res)) return;
        }

        // Serve the handy example models (Draco) at /resources/handy_models/
        if (url.startsWith('/resources/handy_models/')) {
          const subPath = url.replace(/^\/resources\/handy_models\//, '');
          if (serveStaticFile(subPath, handyModelsDir, res)) return;
        }

        // Serve the engines, the lazily loaded STEP module and the previews at /engine/ and /preview/. The first
        // match decides: the folder of the main engine can hold an older copy of a variant.
        const module = compiledModules.find(({ route }) => url.startsWith(`/${route}/`));
        if (module && serveStaticFile(url.slice(module.route.length + 2), module.dir, res)) return;

        // Serve preview files directly at root if requested
        if (url === '/orca_preview.js' || url === '/orca_preview.wasm') {
          const fileName = url.substring(1);
          if (serveStaticFile(fileName, previewBuildDir, res)) return;
        }

        // Vite answers unknown paths with the page, which the browser would then try to run as a module.
        if (/^\/(?:engine|preview)\/.*\.\w+$|^\/orca_preview\.(?:js|wasm)$/.test(url)) {
          res.statusCode = 404;
          res.end('Not found. Build the compiled modules with wasm/scripts/build_all.sh');
          return;
        }

        // Serve packed profiles at /profiles/
        if (url.startsWith('/profiles/')) {
          const subPath = decodeURIComponent(url.replace(/^\/profiles\//, '').split('?')[0]);
          if (serveStaticFile(subPath, devProfilesDir, res)) return;
        }

        // Serve settings layout at /settings/layout.json or /layout.json
        if (url === '/settings/layout.json' || url === '/layout.json') {
          if (serveStaticFile('layout.json', devSettingsDir, res)) return;
        }

        // Serve worker and client files at /web/
        if (url.startsWith('/web/')) {
          const subPath = url.replace(/^\/web\//, '');
          if (serveStaticFile(subPath, webDir, res)) return;
        }

        // Serve worker / core / orca-engine directly at root if requested
        if (
          url === '/engine-worker.js' ||
          url === '/step-worker.js' ||
          url === '/engine-core.js' ||
          url === '/engine-assets.js' ||
          url === '/orca-engine.js'
        ) {
          const fileName = url.substring(1);
          if (serveStaticFile(fileName, webDir, res)) return;
        }

        next();
      });
    },

    closeBundle() {
      const distDir = resolvedDistDir;
      if (!fs.existsSync(distDir)) return;
      const missing = [...webFiles.map((file) => path.join(webDir, file)), calibBuildDir, handyModelsDir].filter((source) => !fs.existsSync(source));
      if (missing.length) throw new Error(`The app needs these files, which are not in the source: ${missing.join(', ')}`);
      verifyManifests(repoRoot, compiledModules.map(({ name, dir }) => [name, dir]));

      console.log('[orca-assets] Packaging engine, preview, profiles, and worker into dist/...');

      // 1. Copy the compiled modules with their manifests and, for STEP, the OCCT license texts.
      for (const { name, route, dir } of compiledModules) {
        for (const file of [...moduleFiles(name), 'runtime-manifest.json']) {
          fs.cpSync(path.join(dir, file), path.join(distDir, route, file));
        }
      }
      // A build running at the same time can replace a file while it is copied.
      verifyManifests(repoRoot, compiledModules.map(({ name, route }) => [name, path.join(distDir, route)]));
      // The 64-bit preview is also served from the root.
      for (const file of moduleFiles('preview')) fs.copyFileSync(path.join(distDir, 'preview', file), path.join(distDir, file));

      // 2. Pack the vendor profiles into dist/profiles
      packProfiles(distDir);

      // 3. Copy web worker & orca-engine files into dist/web and dist/ root
      const distWeb = path.join(distDir, 'web');
      fs.mkdirSync(distWeb, { recursive: true });
      for (const file of webFiles) {
        fs.copyFileSync(path.join(webDir, file), path.join(distWeb, file));
        fs.copyFileSync(path.join(webDir, file), path.join(distDir, file));
      }

      // 4. Copy the calibration models (.drc only) and the handy models into dist/resources
      fs.cpSync(calibBuildDir, path.join(distDir, 'resources/calib'), {
        recursive: true,
        filter: (src) => fs.statSync(src).isDirectory() || src.endsWith('.drc')
      });
      fs.cpSync(handyModelsDir, path.join(distDir, 'resources/handy_models'), {
        recursive: true,
        filter: (src) => fs.statSync(src).isDirectory() || src.endsWith('.drc') || src.endsWith('.3mf')
      });

      // 5. Write the settings layout to dist/settings/layout.json and dist/layout.json
      extractSettingsLayout(path.join(distDir, 'settings/layout.json'));
      fs.copyFileSync(path.join(distDir, 'settings/layout.json'), path.join(distDir, 'layout.json'));

      // The hosted server loads only this restricted cloud bridge, without printer routes.
      buildSync({
        entryPoints: [path.resolve(__dirname, 'gateway/orcaCloud.ts')],
        outfile: path.join(distDir, 'orca-cloud-bridge.mjs'),
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node20',
        logLevel: 'warning'
      });
      buildSync({
        entryPoints: [path.resolve(__dirname, 'gateway/hostedPrinterCloud.ts')],
        outfile: path.join(distDir, 'printer-cloud-bridge.mjs'),
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node20',
        external: ['bufferutil', 'utf-8-validate'],
        banner: { js: "import { createRequire as __orcaCreateRequire } from 'node:module'; const require = __orcaCreateRequire(import.meta.url);" },
        logLevel: 'warning'
      });
      buildSync({
        entryPoints: [path.resolve(__dirname, 'gateway/alphaAccess.ts')],
        outfile: path.join(distDir, 'alpha-access.mjs'),
        bundle: true, platform: 'node', format: 'esm', target: 'node20', logLevel: 'warning'
      });
      if (alphaUiEnabled) {
        // Independent entry: sharing the main app's vendor chunks would expose app code before login.
        buildAlphaBootstrap(path.join(distDir, 'alpha-public/bootstrap.js'));
        fs.copyFileSync(path.resolve(__dirname, 'alpha-bootstrap.html'), path.join(distDir, 'alpha-bootstrap.html'));
      }
      buildSync({
        entryPoints: [path.resolve(__dirname, 'gateway/octoEverywhere.ts')],
        outfile: path.join(distDir, 'octoeverywhere-bridge.mjs'),
        bundle: true, platform: 'node', format: 'esm', target: 'node20',
        external: ['bufferutil', 'utf-8-validate'],
        banner: { js: "import { createRequire as __orcaCreateRequire } from 'node:module'; const require = __orcaCreateRequire(import.meta.url);" },
        logLevel: 'warning'
      });

      console.log('[orca-assets] Assets successfully copied to dist/.');
    }
  };
}

export default defineConfig(({ mode }) => {
  const attachAlpha = (server: any, preview = false) => {
    const root = preview ? path.resolve(server.config.root, server.config.build.outDir) : __dirname;
    // Dev asset mappings include paths elsewhere in the repo, beyond the HTML root.
    const alpha = createAlphaAccess({ webRoot: root, forbiddenDataRoots: preview ? [] : [repoRoot] });
    server.middlewares.use((req: any, res: any, next: () => void) => {
      void alpha.guard(req, res, async html => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(req.method === 'HEAD' ? undefined : html);
      }).then(handled => {
        if (handled) return;
        if (!preview && alpha.enabled && /^\/alpha-public\/bootstrap\.(?:js|css)$/.test(req.url?.split('?')[0] || '')) {
          const output = buildAlphaBootstrap(path.resolve(__dirname, 'alpha-public/bootstrap.js'), false);
          const suffix = req.url.split('?')[0].endsWith('.css') ? '.css' : '.js';
          const file = output.outputFiles?.find(file => file.path.endsWith(suffix));
          if (!file) { res.statusCode = 404; res.end('Not found'); return; }
          res.setHeader('Content-Type', suffix === '.css' ? 'text/css' : 'application/javascript');
          res.end(req.method === 'HEAD' ? undefined : file.contents);
          return;
        }
        next();
      }).catch(() => {
        res.statusCode = 503; res.end('Alpha unavailable');
      });
    });
    // EventEmitter prependListener cannot stop later provider listeners. Intercept dispatch itself.
    if (alpha.enabled && server.httpServer) {
      const emit = server.httpServer.emit;
      const close = server.httpServer.close;
      server.httpServer.close = function (...args: any[]) {
        alpha.close();
        return close.apply(this, args);
      };
      server.httpServer.emit = function (event: string, ...args: any[]) {
        if (event === 'upgrade' && !alpha.authorizeUpgrade(args[0], args[1])) {
          args[1].destroy(); return false;
        }
        return emit.call(this, event, ...args);
      };
      server.httpServer.once('close', () => {
        alpha.close();
        server.httpServer.emit = emit;
        server.httpServer.close = close;
      });
    }
  };
  const attachOctoEverywhere = (server: any) => {
    const gateway = createOctoEverywhereGateway();
    server.middlewares.use((req: any, res: any, next: () => void) => {
      void gateway.handle(req, res).then(handled => { if (!handled) next(); });
    });
    // Other gateways own their upgrade listeners. Observe only this provider's route.
    server.httpServer?.prependListener('upgrade', (req: any, socket: any, head: Buffer) => {
      if (req.url?.startsWith('/_octoeverywhere/')) {
        // The HTTP server hands the socket over without an error listener; a dropped connection would stop the server.
        socket.on('error', () => socket.destroy());
        void Promise.resolve(gateway.handleUpgrade(req, socket, head)).then(handled => {
          if (!handled && !socket.destroyed) socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        }, () => { if (!socket.destroyed) socket.destroy(); });
      }
    });
    server.httpServer?.once('close', () => gateway.close());
  };
  const env = loadEnv(mode, __dirname, 'MOBILE_');
  const mobileSliceSteps = process.env.MOBILE_SLICE_STEPS ?? env.MOBILE_SLICE_STEPS ??
    'layer_height,wall_loops,sparse_infill_density,sparse_infill_pattern,enable_support,support_type';
  const mobileConfigMiddleware = (server: any) => { server.middlewares.use((req: any, res: any, next: () => void) => {
    const pathname = req.url?.split('?')[0] || '';
    if (pathname === '/orca-cloud/callback' || pathname === '/octoeverywhere/callback' || pathname.startsWith('/octoeverywhere/callback/')) {
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');
      // Vite's HTML fallback sets no-cache later; callback credentials must never
      // become cacheable, even when the fallback supplies its own header.
      const setHeader = res.setHeader.bind(res);
      res.setHeader = (name: string, value: string | number | readonly string[]) =>
        setHeader(name, name.toLowerCase() === 'cache-control' ? 'no-store' : value);
    }
    if (pathname !== '/app-config.json') return next();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({ mobileSliceSteps }));
  }); };
  const catalogProxy = {
    '/catalog-api': {
      target: process.env.ORCA_MODEL_CATALOG_UPSTREAM || 'https://models.noz.am',
      changeOrigin: true,
      rewrite: (p: string) => p.replace(/^\/catalog-api/, ''),
      configure: (proxy: any) => {
        proxy.on('proxyReq', (proxyReq: any) => {
          proxyReq.removeHeader('origin');
          proxyReq.removeHeader('cookie');
        });
      }
    }
  };
  return {
  define: {
    __ORCA_VITE_COEP__: JSON.stringify(coep),
    'import.meta.env.VITE_MOBILE_SLICE_STEPS': JSON.stringify(mobileSliceSteps)
  },
  plugins: [{ name: 'compatible-coep', enforce: 'pre', configureServer: compatibleCoep, configurePreviewServer: compatibleCoep }, { name: 'alpha-access', enforce: 'pre', configureServer: (server: any) => attachAlpha(server),
    configurePreviewServer: (server: any) => attachAlpha(server, true) },
    react(), orcaAssetsPlugin(), printerGatewayPlugin(), {
    name: 'octoeverywhere-gateway', configureServer: attachOctoEverywhere, configurePreviewServer: attachOctoEverywhere
  }, {
    name: 'mobile-app-config', configureServer: mobileConfigMiddleware, configurePreviewServer: mobileConfigMiddleware
  }],
  server: {
    allowedHosts: ['server-1.barbel-hops.ts.net', 'weborca.noz.am'],
    fs: {
      allow: [repoRoot]
    },
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin'
    },
    proxy: catalogProxy
  },
  preview: {
    port: 5058,
    allowedHosts: ['server-1.barbel-hops.ts.net', 'weborca.noz.am'],
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin'
    },
    proxy: catalogProxy
  }
  };
});
