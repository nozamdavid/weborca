/**
 * @file previewStore.ts
 * Zustand state store for G-code preview controls, sliders, and legend.
 */

import { create } from 'zustand';
import type { PreviewStatistics, LegendData, PreviewViewType } from './types';
import * as previewModule from './orcaPreviewModule';
import { translate } from '../i18n';

export const PREVIEW_VIEW_TYPE_STORAGE_KEY = 'orcaslicer_preview_view_type_v1';
const VIEW_TYPES: readonly PreviewViewType[] = [
  'FeatureType', 'Speed', 'ActualSpeed', 'Acceleration', 'Jerk', 'Height', 'Width',
  'VolumetricFlowRate', 'ActualVolumetricFlowRate', 'LayerTimeLinear', 'LayerTimeLogarithmic',
  'FanSpeed', 'Temperature', 'PressureAdvance', 'Tool', 'ColorPrint', 'Summary'
];
let loadSequence = 0;
// The input of the load in progress.
let pendingSource: unknown = null;

/** Release the prepared packet retained for a re-slice. */
export function dropRetainedPreviewPrepared(): void {
  previewModule.dropRetainedPrepared();
}

/** The input of the load still on its way, if any, e.g. an import being parsed. */
export function pendingLoadSource(): unknown {
  return pendingSource;
}

/** A load of `keep` goes on: the result the app has, which stays on screen when the next file cannot be opened. */
export function cancelPendingPreviewLoad(keep?: Uint8Array): void {
  if (keep && pendingSource === keep) return;
  const cancelled = pendingSource !== null;
  ++loadSequence;
  pendingSource = null;
  previewModule.dropRetainedPrepared();
  previewModule.cancelPendingGcodeLoad();
  usePreviewStore.setState(state => ({ isLoading: false, cancelledLoads: state.cancelledLoads + Number(cancelled) }));
}

function loadStoredViewType(): PreviewViewType {
  try {
    const value = window.localStorage.getItem(PREVIEW_VIEW_TYPE_STORAGE_KEY);
    if (VIEW_TYPES.includes(value as PreviewViewType)) return value as PreviewViewType;
  } catch { /* Preview still works when browser storage is unavailable. */ }
  return 'FeatureType';
}

/** What the store shows when the viewer holds no toolpaths. */
const noToolpaths = () => ({
  stats: null, layersCount: 0, layersZs: [], minLayer: 0, maxLayer: 0,
  minMove: 0, maxMove: 0, currentMove: 0, showGcodeWindow: false,
  legend: previewModule.getLegendData()
});

export interface PreviewStoreState {
  isInitialized: boolean;
  isLoading: boolean;
  stats: PreviewStatistics | null;
  layersCount: number;
  layersZs: number[];
  minLayer: number;
  maxLayer: number;
  minMove: number;
  maxMove: number;
  currentMove: number;
  viewType: PreviewViewType;
  legend: LegendData;
  showStatsPanel: boolean;
  showGcodeWindow: boolean;
  resetVersion: number;
  /** Bumped when the native viewer has to be created again. */
  viewerEpoch: number;
  /** Bumped when the latest load fails, so a view waiting for it can show what it had. */
  failedLoads: number;
  /** Bumped when a load in progress is cancelled. The canceller may bring no file, so the view loads the open one. */
  cancelledLoads: number;

  rebuildViewerAction: () => void;
  releaseViewerAction: () => void;
  clearToolpathsAction: () => void;
  setInitialized: (val: boolean) => void;
  loadGcodeBytes: (data: Uint8Array | ArrayBuffer | string, name?: string) => Promise<PreviewStatistics>;
  setLayerRangeAction: (min: number, max: number) => void;
  setMoveAction: (move: number) => void;
  setViewTypeAction: (viewType: PreviewViewType) => void;
  toggleExtrusionRoleAction: (roleId: number) => void;
  toggleOptionAction: (optId: number) => void;
  resetLayersAction: () => void;
  resetCameraAction: () => void;
  resetGcodeAction: () => void;
  retainPreparedForResliceAction: () => void;
  toggleStatsPanelAction: () => void;
  toggleGcodeWindowAction: () => void;
  setShowGcodeWindowAction: (val: boolean) => void;
}

export const usePreviewStore = create<PreviewStoreState>((set, get) => ({
  isInitialized: false,
  isLoading: false,
  stats: null,
  layersCount: 0,
  layersZs: [],
  minLayer: 0,
  maxLayer: 0,
  minMove: 0,
  maxMove: 0,
  currentMove: 0,
  viewType: loadStoredViewType(),
  legend: { viewType: 'FeatureType', title: 'Line Type', type: 'features', items: [], options: [] },
  showStatsPanel: true,
  showGcodeWindow: false,
  resetVersion: 0,
  viewerEpoch: 0,
  failedLoads: 0,
  cancelledLoads: 0,

  rebuildViewerAction: () => set({ isInitialized: false, viewerEpoch: get().viewerEpoch + 1 }),

  // The viewer is being replaced or removed. A load in progress carries on for the next one:
  // only a newer load or a reset cancels it.
  releaseViewerAction: () => {
    previewModule.disposePreview();
    set({ ...noToolpaths(), isInitialized: false, resetVersion: get().resetVersion + 1 });
  },

  // The viewer lost what it showed and nothing brought it back.
  clearToolpathsAction: () => set(noToolpaths()),

  resetGcodeAction: () => {
    ++loadSequence;
    pendingSource = null;
    const released = previewModule.clearGcode();
    set({ ...noToolpaths(), isLoading: false, resetVersion: get().resetVersion + 1 });
    if (released) get().rebuildViewerAction();
  },

  // Reset visible state while retaining the packet for an exact re-slice match.
  retainPreparedForResliceAction: () => {
    ++loadSequence;
    pendingSource = null;
    previewModule.retainPreparedAcrossSliceStart();
    set({ ...noToolpaths(), isLoading: false, resetVersion: get().resetVersion + 1 });
  },

  setInitialized: (val: boolean) => {
    if (val) previewModule.setViewType(get().viewType);
    set({ isInitialized: val, ...(val ? { legend: previewModule.getLegendData() } : {}) });
  },

  loadGcodeBytes: async (data, name = 'print.gcode') => {
    const sequence = ++loadSequence;
    pendingSource = data;
    set({ isLoading: true });
    try {
      const stats = await previewModule.loadGcode(data, name);
      // The module was dropped, viewer and all, to free what a larger file grew: the view makes new ones.
      if (get().isInitialized && !previewModule.getPreviewInstance()) get().rebuildViewerAction();
      if (sequence !== loadSequence) { const error = new Error('Preview load canceled'); error.name = 'AbortError'; throw error; }
      pendingSource = null;
      // Loading G-code can reset the native viewer's color scheme.
      previewModule.setViewType(get().viewType);
      const zs = previewModule.getLayersZs();
      const moveRange = previewModule.getMoveRange();
      const legend = previewModule.getLegendData();

      const layers = stats.layers;
      set({
        stats,
        layersCount: layers,
        layersZs: zs,
        minLayer: 0,
        maxLayer: Math.max(0, layers - 1),
        minMove: moveRange.min,
        maxMove: moveRange.max,
        currentMove: moveRange.max,
        legend,
        isLoading: false
      });

      previewModule.requestRender();
      return stats;
    } catch (err) {
      if (sequence === loadSequence) {
        pendingSource = null;
        set({ isLoading: false, failedLoads: get().failedLoads + 1 });
      }
      // A failed allocation, in the native preview or in the browser, says nothing against the file.
      if (/out of memory|allocation failed|could not allocate|bad_alloc/i.test(String((err as Error)?.message ?? err)))
        throw new Error(translate('The preview ran out of memory. The G-code file may be fine, but it is too large to preview here.'));
      throw err;
    }
  },

  setLayerRangeAction: (min: number, max: number) => {
    const { layersCount } = get();
    if (layersCount === 0) return;
    const clMin = Math.max(0, Math.min(min, layersCount - 1));
    const clMax = Math.max(clMin, Math.min(max, layersCount - 1));

    // Selecting the current layers again restores the full top layer after move scrubbing.
    if (clMin === get().minLayer && clMax === get().maxLayer && get().currentMove === get().maxMove) return;
    previewModule.setLayerRange(clMin, clMax);
    const moveRange = previewModule.getMoveRange();

    set({
      minLayer: clMin,
      maxLayer: clMax,
      minMove: moveRange.min,
      maxMove: moveRange.max,
      currentMove: moveRange.max
    });

    previewModule.requestRender();
  },

  setMoveAction: (move: number) => {
    const { minMove, maxMove } = get();
    const clMove = Math.max(minMove, Math.min(move, maxMove));
    if (clMove === get().currentMove) return;
    previewModule.setMove(clMove);
    set({ currentMove: clMove });
    previewModule.requestRender();
  },

  setViewTypeAction: (viewType: PreviewViewType) => {
    if (!VIEW_TYPES.includes(viewType) || viewType === get().viewType) return;
    try { window.localStorage.setItem(PREVIEW_VIEW_TYPE_STORAGE_KEY, viewType); }
    catch { /* Keep the selection for this session even if persistence is unavailable. */ }
    previewModule.setViewType(viewType);
    const legend = previewModule.getLegendData();
    set({ viewType, legend });
    previewModule.requestRender();
  },

  toggleExtrusionRoleAction: (roleId: number) => {
    previewModule.toggleExtrusionRole(roleId);
    const legend = previewModule.getLegendData();
    set({ legend });
    previewModule.requestRender();
  },

  toggleOptionAction: (optId: number) => {
    previewModule.toggleOption(optId);
    const legend = previewModule.getLegendData();
    set({ legend });
    previewModule.requestRender();
  },

  resetLayersAction: () => {
    const { layersCount } = get();
    const max = Math.max(0, layersCount - 1);
    previewModule.setLayerRange(0, max);
    const moveRange = previewModule.getMoveRange();
    set({
      minLayer: 0,
      maxLayer: max,
      minMove: moveRange.min,
      maxMove: moveRange.max,
      currentMove: moveRange.max
    });
    previewModule.requestRender();
  },

  resetCameraAction: () => {
    previewModule.resetCamera();
    previewModule.requestRender();
  },

  toggleStatsPanelAction: () => {
    set((state) => ({ showStatsPanel: !state.showStatsPanel }));
  },

  toggleGcodeWindowAction: () => {
    set((state) => ({ showGcodeWindow: !state.showGcodeWindow }));
  },

  setShowGcodeWindowAction: (val: boolean) => {
    set({ showGcodeWindow: val });
  }
}));

(window as any).__previewStore = usePreviewStore;
