/**
 * @file orcaPreviewModule.ts
 * Lazy-loaded WebAssembly wrapper for OrcaSlicer's libvgcode WebGL2 preview renderer.
 */

import type { PreviewStatistics, LegendData } from './types';
import { preparePreview, cancelPreviewWorker } from './previewWorkerClient';
import { previewRuntimeDir } from './previewRuntime';

let previewModulePromise: Promise<any> | null = null;
let previewModule: any = null;
let previewInstance: any = null;
let previewGeneration = 0;
let pendingFrame: number | null = null;
let lowQuality = false;
let lightingEnabled = true;
let cameraMoving = false;

export interface PreviewPerformance {
  idle: boolean;
  fps: number | null;
  cpuMs: number | null;
}
const performanceListeners = new Set<(sample: PreviewPerformance) => void>();
let performanceSample: PreviewPerformance = { idle: true, fps: null, cpuMs: null };
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let burstStart = 0;
let lastDraw: number | null = null;
let drawCount = 0;
let cpuTotal = 0;
let lastPublication = 0;
const idleDelay = 1200;

function publishPerformance(sample: PreviewPerformance): void {
  performanceSample = sample;
  performanceListeners.forEach(listener => listener(sample));
}

function resetPerformance(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = null;
  lastDraw = null;
  drawCount = 0;
  cpuTotal = 0;
  publishPerformance({ idle: true, fps: null, cpuMs: null });
}

/** Observation only: subscribing never requests a draw. The last observer owns cleanup. */
export function subscribePerformance(listener: (sample: PreviewPerformance) => void): () => void {
  performanceListeners.add(listener);
  listener(performanceSample);
  return () => {
    performanceListeners.delete(listener);
    if (!performanceListeners.size) resetPerformance();
  };
}

export function getPerformanceSnapshot(): PreviewPerformance {
  return performanceSample;
}

function settlePerformance(): void {
  idleTimer = null;
  if (lastDraw === null) return;
  const remaining = idleDelay - (performance.now() - lastDraw);
  if (remaining > 0) {
    idleTimer = setTimeout(settlePerformance, remaining);
    return;
  }
  lastDraw = null;
  publishPerformance({ idle: true, fps: null, cpuMs: drawCount ? cpuTotal / drawCount : performanceSample.cpuMs });
}

function completedDraw(start: number, end: number): void {
  // A gap above one second starts a fresh burst; sparse draws must not suggest peak refresh.
  if (lastDraw === null || end - lastDraw > 1000) {
    burstStart = end;
    drawCount = 0;
    cpuTotal = 0;
  }
  lastDraw = end;
  drawCount++;
  cpuTotal += end - start;
  if (performanceSample.idle || end - lastPublication >= 1000) {
    publishPerformance({ idle: false,
      fps: drawCount > 1 && end > burstStart ? (drawCount - 1) * 1000 / (end - burstStart) : null,
      cpuMs: cpuTotal / drawCount });
    lastPublication = end;
    // Keep both metrics local to the latest publication window.
    burstStart = end;
    drawCount = 1;
    cpuTotal = end - start;
  }
  if (idleTimer === null) idleTimer = setTimeout(settlePerformance, idleDelay);
}
// This is a parse identity marker, not an owner of the potentially large source.
let loadedGcode: WeakRef<Uint8Array> | null = null;
let bedPolygon: [number, number][] | null = null;
// Pin the source only during a same-plate re-slice so the next result can be
// compared byte-for-byte. Otherwise the cache holds only a weak source identity.
let prepared: { source: WeakRef<Uint8Array>; pinnedSource?: Uint8Array; packet: Uint8Array; stats: PreviewStatistics } | null = null;
let pendingPrepare: { source: WeakRef<Uint8Array>; promise: Promise<{ stats: PreviewStatistics; packet: Uint8Array }> } | null = null;
let appliedViewType: string | null = null;
let loadGeneration = 0;
// The largest packet this module instance has loaded; its heap stays grown to fit it.
let largestPacket = 0;
// Up to here the packet and the grown module are kept, so that switching plates stays quick. One Benchy
// makes a 26 MiB packet in a 53 MiB heap, four make 106 MiB in 168 MiB, twenty 532 MiB in 878 MiB.
const LARGE_PACKET_BYTES = 64 * 1024 * 1024;

/**
 * Compare the complete source views, including unaligned views and tail bytes.
 */
function sourcesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const lanes = a.length >>> 2;
  if (lanes > 0) {
    const viewA = new DataView(a.buffer, a.byteOffset, lanes * 4);
    const viewB = new DataView(b.buffer, b.byteOffset, lanes * 4);
    for (let i = 0; i < lanes; i++) if (viewA.getUint32(i * 4, true) !== viewB.getUint32(i * 4, true)) return false;
  }
  for (let i = lanes * 4; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A list of strings as Config.cpp splits it (unescape_strings_cstyle): empty slots keep their place. */
function configStrings(value: string): string[] {
  const item = /[ \t]*(?:"((?:\\.|[^"\\])*)"[ \t]*|([^;]*))(;|$)/y;
  const strings: string[] = [];
  for (let match; value && (match = item.exec(value));) {
    strings.push(match[1]?.replace(/\\(.)/g, (_, c) => c === 'n' ? '\n' : c === 'r' ? '\r' : c) ?? match[2].trim());
    if (!match[3]) break;
  }
  return strings;
}

const hexColor = (color = '') => /^#?[\da-f]{6}([\da-f]{2})?$/i.test(color) ? `#${color.replace(/^#/, '').slice(0, 6)}` : '';

/**
 * The text at either end of a G-code file. Orca writes its filament totals near the end, and its
 * settings there too, or at the start for Bambu printers.
 */
function fileEnds(bytes: Uint8Array): string {
  const decoder = new TextDecoder();
  return `${decoder.decode(bytes.subarray(0, 131072))}\n${decoder.decode(bytes.subarray(Math.max(0, bytes.length - 65536)))}`;
}

/**
 * The filament the whole print takes. The module counts what the features of the print extrude, which
 * leaves out purged filament; the footer has the use of each slot with it.
 */
function readFilamentTotals(text: string, counted: PreviewStatistics): Partial<PreviewStatistics> {
  const total = (unit: 'mm' | 'g') => {
    const line = [...text.matchAll(new RegExp(`^;[ \\t]*filament used \\[${unit}\\][ \\t]*=(.*)$`, 'gm'))].at(-1)?.[1];
    return line?.split(',').reduce((sum, value) => sum + (parseFloat(value) || 0), 0) || 0;
  };
  const mm = total('mm'), g = total('g');
  // In an Orca file the two counts differ by the purged filament, apart from the footer's rounding.
  const purged = mm - counted.filamentMm > 1 && /^; generated by OrcaSlicer/m.test(text);
  return {
    ...(mm > 0 && { filamentMm: mm }),
    ...(g > 0 && { filamentG: g }),
    ...(purged && { flushedMm: mm - counted.filamentMm, flushedG: Math.max(0, g - counted.filamentG) }),
  };
}

/**
 * The filament names and colours the file was sliced with, by slot. The module's G-code reader has
 * them for Orca and Bambu files; other files are searched for the same settings.
 */
function readFileFilaments(text: string, read?: PreviewStatistics['fileFilaments']): NonNullable<PreviewStatistics['fileFilaments']> {
  const list = (key: string): string[] => {
    // The last line wins: the settings block at the end over text at the start.
    const value = [...text.matchAll(new RegExp(`^;[ \\t]*${key}[ \\t]*=(.*)$`, 'gm'))].at(-1)?.[1];
    return configStrings(value?.trim() ?? '');
  };
  const own = list('filament_colour'), extruder = list('extruder_colour');
  const colors = Array.from({ length: Math.max(own.length, extruder.length, read?.colors.length ?? 0) }, (_, slot) => {
    const found = hexColor(read?.colors[slot]);
    // The G-code reader gives a slot without a colour its orange.
    return (found.toUpperCase() !== '#FF8000' && found) || hexColor(own[slot]) || hexColor(extruder[slot]) || found;
  });
  return { names: read?.names.length ? read.names : list('filament_settings_id'), colors };
}

/**
 * Release the source pin and cached packet when the slice result is invalidated,
 * without touching the renderer or pending loads.
 */
export function dropRetainedPrepared(): void {
  prepared = null;
}

export async function getPreviewModule(canvas?: HTMLCanvasElement): Promise<any> {
  if (previewModule) return previewModule;
  if (previewModulePromise) return previewModulePromise;

  previewModulePromise = (async () => {
    let createOrcaPreview: any;
    const dir = previewRuntimeDir();

    try {
      const runtimeUrl = `${dir}orca_preview.js`;
      const mod = await import(/* @vite-ignore */ runtimeUrl);
      createOrcaPreview = mod.default || mod;
    } catch (error) {
      try {
        // The root copy is the memory64 build.
        if (dir !== '/preview/') throw error;
        const runtimeUrl = '/orca_preview.js';
        const mod = await import(/* @vite-ignore */ runtimeUrl);
        createOrcaPreview = mod.default || mod;
      } catch (err) {
        console.error('[OrcaPreview] Failed to import orca_preview.js:', err);
        throw err;
      }
    }

    const instance = await createOrcaPreview({
      canvas: canvas,
      locateFile: (path: string) => {
        if (path.endsWith('.wasm')) {
          return `${dir}orca_preview.wasm`;
        }
        return path;
      }
    });

    // The preview is a separate WASM filesystem from the slicing worker. Its G-code processor
    // needs the same nozzle/filament metadata, including non-default nozzle hardness values.
    try {
      const response = await fetch('/profiles/resources.json');
      if (!response.ok) throw new Error('Preview runtime resources are unavailable');
      const bundle = await response.json() as { files: Record<string, string> };
      instance.FS.mkdirTree('/resources/info');
      for (const [path, contents] of Object.entries(bundle.files)) {
        if (path.startsWith('info/') && !path.includes('..')) instance.FS.writeFile(`/resources/${path}`, contents);
      }
    } catch (error) { console.warn('[OrcaPreview] Could not load runtime resources:', error); }
    previewModule = instance;
    return instance;
  })();

  try {
    return await previewModulePromise;
  } catch (error) {
    previewModulePromise = null;
    throw error;
  }
}

export async function initPreview(canvas: HTMLCanvasElement): Promise<any> {
  const generation = ++previewGeneration;
  const mod = await getPreviewModule(canvas);
  if (generation !== previewGeneration) {
    const error = new Error('Preview initialization canceled');
    error.name = 'AbortError';
    throw error;
  }
  resetPerformance();
  mod.canvas = canvas;
  (window as any).Module = mod;

  if (previewInstance) {
    try {
      previewInstance.delete();
    } catch (_) {}
    previewInstance = null;
  }
  (window as any).preview = null;

  if (!canvas.id) {
    canvas.id = 'canvas';
  }

  loadedGcode = null;
  const instance = new mod.OrcaPreview();
  try {
    instance.setLightingEnabled(lightingEnabled && !cameraMoving);
    const selector = `#${canvas.id}`;
    if (!instance.init(selector)) {
      throw new Error('Failed to initialize WebGL2 context on preview canvas');
    }

    // Layout may size the canvas before the asynchronous native instance exists.
    instance.resize(canvas.width, canvas.height);
    instance.setLowQuality?.(lowQuality);
  } catch (error) {
    instance.delete();
    throw error;
  }
  previewInstance = instance;
  appliedViewType = 'FeatureType';

  // Also expose on window for automated verification and debugging
  (window as any).preview = previewInstance;
  (window as any).previewModule = mod;

  return previewInstance;
}

/** Delete the viewer. A parse in progress belongs to whichever viewer comes next, so it goes on. */
export function disposePreview(): void {
  ++previewGeneration;
  resetPerformance();
  if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
  pendingFrame = null;
  previewInstance?.delete();
  previewInstance = null;
  appliedViewType = null;
  cameraMoving = false;
  bedPolygon = null;
  loadedGcode = null;
  if (typeof window !== 'undefined') (window as any).preview = null;
}

export function getPreviewInstance(): any {
  return previewInstance;
}

/**
 * Invalidate an in-flight preparation at a new import's initiation. Pending
 * worker results become stale before any renderer or preview-store mutation,
 * while the currently rendered G-code and its prepared packet stay intact.
 */
export function cancelPendingGcodeLoad(): void {
  ++loadGeneration;
  pendingPrepare = null;
  prepared = null;
  cancelPreviewWorker();
}

/**
 * Discard a closed project's toolpaths. Returns true when they were large enough that the whole
 * module was released, and the viewer has to be created again.
 */
export function clearGcode(): boolean {
  ++loadGeneration;
  pendingPrepare = null;
  cancelPreviewWorker(true);
  prepared = null;
  resetPerformance();
  if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
  pendingFrame = null;
  loadedGcode = null;
  if (typeof window !== 'undefined') {
    (window as any).previewStats = null;
    (window as any).previewLoaded = false;
  }
  if (largestPacket > LARGE_PACKET_BYTES) {
    releasePreviewModule();
    return true;
  }
  previewInstance?.clearGcode();
  requestRender();
  return false;
}

/** WebAssembly memory cannot shrink, so only dropping the module returns what a large file grew. */
function releasePreviewModule(): void {
  previewInstance?.delete();
  previewInstance = null;
  appliedViewType = null;
  // The pool thread holds the shared memory, and so does the main thread's pending mailbox wait.
  // Emscripten's runtime shutdown ends both.
  previewModule?.PThread?.terminateRuntime();
  previewModule = null;
  previewModulePromise = null;
  largestPacket = 0;
  cameraMoving = false;
  if (typeof window !== 'undefined')
    (window as any).Module = (window as any).preview = (window as any).previewModule = null;
}

/**
 * Clear the viewer for a same-plate re-slice while retaining one prepared packet
 * and pinning its source until the result can be compared or the attempt ends.
 */
export function retainPreparedAcrossSliceStart(): void {
  if (prepared) prepared.pinnedSource = prepared.source.deref() ?? prepared.pinnedSource;
  ++loadGeneration;
  pendingPrepare = null;
  cancelPreviewWorker();
  resetPerformance();
  if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
  pendingFrame = null;
  previewInstance?.clearGcode();
  loadedGcode = null;
  requestRender();
}

export async function loadGcode(data: Uint8Array | ArrayBuffer | string, _name = 'print.gcode'): Promise<PreviewStatistics> {
  let bytes: Uint8Array;
  if (typeof data === 'string') {
    bytes = new TextEncoder().encode(data);
  } else if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else {
    bytes = data;
  }

  const generation = ++loadGeneration;
  let result = prepared?.source.deref() === bytes ? prepared : null;
  if (!result) {
    // Re-slicing returns a fresh array. Reuse only byte-identical output and
    // release a mismatched entry before preparing the new packet.
    const pinnedSource = prepared?.pinnedSource;
    if (pinnedSource && sourcesEqual(pinnedSource, bytes)) {
      result = { ...prepared!, source: new WeakRef(bytes), pinnedSource: undefined };
    } else if (prepared) {
      prepared = null;
    }
  }
  if (!result) {
    // A parse of another file is of no use any more, and this one would wait behind it.
    if (pendingPrepare && pendingPrepare.source.deref() !== bytes) cancelPreviewWorker();
    const entry = pendingPrepare?.source.deref() === bytes
      ? pendingPrepare
      : (pendingPrepare = { source: new WeakRef(bytes), promise: preparePreview(bytes) });
    let converted: { stats: PreviewStatistics; packet: Uint8Array };
    try {
      converted = await entry.promise;
    } finally {
      if (pendingPrepare === entry) pendingPrepare = null;
    }
    if (generation !== loadGeneration) {
      const error = new Error('Preview preparation canceled'); error.name = 'AbortError'; throw error;
    }
    result = { source: new WeakRef(bytes), ...converted };
  }
  const text = fileEnds(bytes);
  const fileFilaments = readFileFilaments(text, result.stats.fileFilaments);
  const fromFile = { fileFilaments, ...readFilamentTotals(text, result.stats) };
  // WebAssembly memory cannot shrink, so a small file opened over a large one gets a new module. The view
  // creates it with its next viewer, as it did the first one.
  if (largestPacket > LARGE_PACKET_BYTES && result.packet.byteLength <= LARGE_PACKET_BYTES) releasePreviewModule();
  if (!previewInstance || !previewModule) {
    // For the viewer to load once it is there. There may never be one, so a large packet is not kept.
    prepared = result.packet.byteLength <= LARGE_PACKET_BYTES ? result : null;
    return { ...result.stats, ...fromFile };
  }
  const previousGcode = loadedGcode;
  const vfsPath = `/preview_${Date.now()}.packet`;

  try {
    // MEMFS borrows the cached packet during the synchronous, read-only load.
    previewModule.FS.writeFile(vfsPath, result.packet, { canOwn: true });
    loadedGcode = null;
    const resStr = previewInstance.loadParsedGcode(vfsPath);
    const stats: PreviewStatistics = JSON.parse(resStr);
    if (stats.error) {
      // Native JSON errors are reported before replacing the old viewer, unless they say otherwise.
      // A thrown native trap or malformed response may follow mutation, so keep those invalidated.
      if (!stats.replaced) loadedGcode = previousGcode;
      throw new Error(stats.error);
    }

    // The processor may fall back to default tool colors even though the file's
    // settings contain the actual filament palette. Keep physical slot indices.
    Object.assign(stats, fromFile);
    if (fileFilaments.colors.some(Boolean)) previewInstance.setToolColors(fileFilaments.colors);

    // G-code metadata describes the printable area, not the decorative bed outline.
    if (bedPolygon) previewInstance.setBedPolygon(bedPolygon);

    loadedGcode = new WeakRef(bytes);
    prepared = result.packet.byteLength <= LARGE_PACKET_BYTES ? result : null;
    largestPacket = Math.max(largestPacket, result.packet.byteLength);

    // Expose stats globally for tests
    (window as any).previewStats = stats;
    (window as any).previewLoaded = true;

    return stats;
  } finally {
    try {
      previewModule.FS.unlink(vfsPath);
    } catch (_) {}
  }
}

/** No toolpaths at all, for example after a load that failed part way through. */
export function isViewerEmpty(): boolean {
  return loadedGcode === null;
}

/** The file-open action can load the same bytes before React receives its slice result. */
export function isGcodeLoaded(bytes: Uint8Array): boolean {
  return previewInstance !== null && loadedGcode?.deref() === bytes;
}

export function setLayerRange(minLayer: number, maxLayer: number): void {
  if (previewInstance) {
    previewInstance.setLayerRange(minLayer, maxLayer);
  }
}

export function setMove(move: number): void {
  if (previewInstance) {
    previewInstance.setMove(move);
  }
}

export function getMoveRange(): { min: number; max: number; current: number } {
  if (!previewInstance) return { min: 0, max: 0, current: 0 };
  try {
    return JSON.parse(previewInstance.getMoveRange());
  } catch {
    return { min: 0, max: 0, current: 0 };
  }
}

export function getMoveGcodeLine(move: number): number {
  return previewInstance?.getMoveGcodeLine?.(move) ?? 0;
}

export function getLayersZs(): number[] {
  if (!previewInstance) return [];
  try {
    return JSON.parse(previewInstance.getLayersZs());
  } catch {
    return [];
  }
}

export function getLayerZ(layerIdx: number): number {
  if (!previewInstance) return 0;
  return previewInstance.getLayerZ(layerIdx);
}

export function setViewType(viewType: string): void {
  if (previewInstance && appliedViewType !== viewType) {
    previewInstance.setViewType(viewType);
    appliedViewType = viewType;
  }
}

export function getLegendData(): LegendData {
  if (!previewInstance) {
    return { viewType: 'FeatureType', title: 'Line Type', type: 'features', items: [], options: [] };
  }
  try {
    return JSON.parse(previewInstance.getLegendData());
  } catch {
    return { viewType: 'FeatureType', title: 'Line Type', type: 'features', items: [], options: [] };
  }
}

export function toggleExtrusionRole(roleId: number): void {
  if (previewInstance) {
    previewInstance.toggleExtrusionRole(roleId);
  }
}

export function toggleOption(optId: number): void {
  if (previewInstance) {
    previewInstance.toggleOption(optId);
  }
}

export function setBed(minX: number, minY: number, maxX: number, maxY: number): void {
  if (previewInstance) {
    previewInstance.setBed(minX, minY, maxX, maxY);
  }
}

export function setBedPolygon(points: [number, number][]): void {
  bedPolygon = points;
  if (previewInstance) {
    previewInstance.setBedPolygon(points);
  }
}

export function resize(width: number, height: number): void {
  if (previewInstance) {
    previewInstance.resize(width, height);
  }
}

/** Coalesce pointer, slider, resize and UI changes into the next browser frame. */
export function requestRender(): void {
  if (!previewInstance || pendingFrame !== null) return;
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = null;
    render();
  });
}

export function setLowQuality(enabled: boolean): void {
  lowQuality = enabled;
  previewInstance?.setLowQuality?.(enabled);
}

export function setLightingEnabled(enabled: boolean): void {
  lightingEnabled = enabled;
  previewInstance?.setLightingEnabled(enabled && !cameraMoving);
}

/** Lighting and shadows are much of a frame on slower GPUs, so a moving camera draws without them. */
export function setCameraMoving(moving: boolean): void {
  if (cameraMoving === moving) return;
  cameraMoving = moving;
  if (!lightingEnabled) return;
  previewInstance?.setLightingEnabled(!moving);
  if (!moving) requestRender();
}

export function render(): void {
  if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
  pendingFrame = null;
  if (previewInstance) {
    previewInstance.setLightTheme?.(document.documentElement.dataset.theme === 'light');
    const measured = performanceListeners.size > 0;
    const start = measured ? performance.now() : 0;
    previewInstance.render();
    if (measured && performanceListeners.size > 0) completedDraw(start, performance.now());
  }
}

export function orbit(dx: number, dy: number): void {
  if (previewInstance) {
    previewInstance.orbit(dx, dy);
  }
}

export function pan(dx: number, dy: number): void {
  if (previewInstance) {
    previewInstance.pan(dx, dy);
  }
}

export function zoom(delta: number): void {
  if (previewInstance) {
    previewInstance.zoom(delta);
  }
}

export function resetCamera(): void {
  if (previewInstance) {
    previewInstance.resetCamera();
  }
}

export function getLayersCount(): number {
  return previewInstance ? previewInstance.getLayersCount() : 0;
}

export function getMovesCount(): number {
  return previewInstance ? previewInstance.getMovesCount() : 0;
}
