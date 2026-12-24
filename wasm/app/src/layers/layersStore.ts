/**
 * @file layersStore.ts
 * Zustand store for Variable Layer Height & Adaptive Slicing.
 */

import { create } from 'zustand';
import {
  getLayerHeightProfile,
  adaptiveLayerHeights,
  smoothLayerHeights,
  adjustLayerHeights,
  resetLayerHeights
} from './layersClient';
import type {
  LayerHeightProfileData,
  LayerHeightOperationResult,
  LayerEditAction
} from './types';
import { useHistoryStore } from '../history';
import { useAppStore } from '../store/appStore';

export interface LayersStoreState {
  isLayersActive: boolean;
  selectedObjectId: number | null;
  profileData: LayerHeightProfileData | null;
  quality: number;
  radius: number;
  keepMin: boolean;
  bandWidth: number;
  delta: number;
  cursorZ: number | null;
  isLoading: boolean;
  error: string | null;

  startEditing: (objectId: number) => Promise<void>;
  stopEditing: () => void;
  setQuality: (quality: number) => void;
  setRadius: (radius: number) => void;
  setKeepMin: (keepMin: boolean) => void;
  setBandWidth: (bandWidth: number) => void;
  setDelta: (delta: number) => void;
  setCursorZ: (z: number | null) => void;
  applyAdaptive: (quality?: number) => Promise<void>;
  applySmooth: (radius?: number, keepMin?: boolean) => Promise<void>;
  applyAdjust: (
    z: number,
    action: LayerEditAction,
    delta?: number,
    bandWidth?: number
  ) => Promise<void>;
  /** Records the brush stroke that just ended as one undo step. */
  endStroke: () => Promise<void>;
  applyReset: () => Promise<void>;
  reloadProfile: () => Promise<void>;
}

/** Changes whenever the edited object does; replies for an earlier target are not shown. */
let session = 0;
/** The brush stroke under way. As one edit it keeps slicing and undo waiting until the pointer lets go. */
let stroke: { started: Promise<void>; end: () => void; adjustments: Promise<boolean>[]; recorded: Promise<unknown> } | null = null;

/** The slice stays until the engine has accepted a change. */
const edit = (change: () => Promise<boolean>) => useHistoryStore.getState().edit('Edit layer heights', change, { keepSlice: true });

function beginStroke(): NonNullable<typeof stroke> {
  let start!: () => void, end!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const ended = new Promise<void>(resolve => { end = resolve; });
  const adjustments: Promise<boolean>[] = [];
  const recorded = edit(async () => {
    start();
    await ended;
    return (await Promise.all(adjustments)).includes(true);
  });
  return { started, end, adjustments, recorded };
}

export const useLayersStore = create<LayersStoreState>((set, get) => {
  const show = (result: LayerHeightOperationResult, hasCustomProfile: boolean) => {
    const current = get().profileData;
    if (!current) return get().reloadProfile();
    const { profile, layerCount, layers, ranges } = result;
    set({ profileData: { ...current, profile, layerCount, layers, ranges, hasCustomProfile }, isLoading: false });
  };

  /** Changes the profile in the engine. False when that failed. */
  const change = async (
    work: () => Promise<LayerHeightOperationResult>,
    failure: string,
    target: number,
    hasCustomProfile = true
  ): Promise<boolean> => {
    try {
      const result = await work();
      useAppStore.getState().invalidateSlicePreview();
      if (target === session) await show(result, hasCustomProfile);
      return true;
    } catch (err: any) {
      if (target === session) set({ error: err?.message || failure });
      return false;
    }
  };

  const editOnce = async (work: (objectId: number) => Promise<LayerHeightOperationResult>, failure: string, hasCustomProfile?: boolean) => {
    const { selectedObjectId } = get();
    if (selectedObjectId === null) return;
    const target = session;
    set({ isLoading: true, error: null });
    await edit(() => change(() => work(selectedObjectId), failure, target, hasCustomProfile));
    if (target === session) set({ isLoading: false });
  };

  return {
    isLayersActive: false,
    selectedObjectId: null,
    profileData: null,
    quality: 0.5,
    radius: 5,
    keepMin: false,
    bandWidth: 2.0,
    delta: 0.005,
    cursorZ: null,
    isLoading: false,
    error: null,

    startEditing: async (objectId: number) => {
      void get().endStroke();
      const target = ++session;
      set(state => ({
        isLayersActive: true,
        selectedObjectId: objectId,
        // The bar maps the pointer through this height, so never keep another object's.
        profileData: state.profileData?.objectId === objectId ? state.profileData : null,
        isLoading: true,
        error: null
      }));
      try {
        const data = await getLayerHeightProfile(objectId);
        if (target === session) set({ profileData: data, isLoading: false });
      } catch (err: any) {
        if (target !== session) return;
        set({
          error: err?.message || 'Failed to load layer height profile',
          isLoading: false
        });
      }
    },

    stopEditing: () => {
      void get().endStroke();
      session++;
      set({
        isLayersActive: false,
        selectedObjectId: null,
        profileData: null,
        cursorZ: null,
        error: null
      });
    },

    setQuality: (quality: number) => {
      set({ quality: Math.max(0.0, Math.min(1.0, quality)) });
    },

    setRadius: (radius: number) => {
      set({ radius: Math.max(1, Math.round(radius)) });
    },

    setKeepMin: (keepMin: boolean) => {
      set({ keepMin });
    },

    setBandWidth: (bandWidth: number) => {
      set({ bandWidth: Math.max(0.2, Math.min(20.0, bandWidth)) });
    },

    setDelta: (delta: number) => {
      set({ delta: Math.max(0.001, delta) });
    },

    setCursorZ: (z: number | null) => {
      set({ cursorZ: z });
    },

    applyAdaptive: async (quality?: number) => {
      const q = quality !== undefined ? quality : get().quality;
      await editOnce(objectId => adaptiveLayerHeights({ objectId, quality: q }), 'Failed to calculate adaptive layers');
    },

    applySmooth: async (radius?: number, keepMin?: boolean) => {
      const r = radius !== undefined ? radius : get().radius;
      const km = keepMin !== undefined ? keepMin : get().keepMin;
      await editOnce(objectId => smoothLayerHeights({ objectId, radius: r, keepMin: km }), 'Failed to smooth layer heights');
    },

    applyAdjust: async (
      z: number,
      action: LayerEditAction,
      delta?: number,
      bandWidth?: number
    ) => {
      const { selectedObjectId: objectId } = get();
      if (objectId === null || useHistoryStore.getState().isRestoring) return;
      const d = delta !== undefined ? delta : get().delta;
      const bw = bandWidth !== undefined ? bandWidth : get().bandWidth;
      stroke ??= beginStroke();
      const target = session;
      // Until its turn in the history, the stroke before is still being recorded and would take this along.
      const adjustment = stroke.started.then(() =>
        change(() => adjustLayerHeights({ objectId, z, delta: d, bandWidth: bw, action }), 'Failed to adjust layer heights', target));
      stroke.adjustments.push(adjustment);
      await adjustment;
    },

    endStroke: async () => {
      const ended = stroke;
      stroke = null;
      ended?.end();
      await ended?.recorded;
    },

    applyReset: async () => {
      await editOnce(resetLayerHeights, 'Failed to reset layer heights', false);
    },

    reloadProfile: async () => {
      const { selectedObjectId } = get();
      if (selectedObjectId === null) return;
      const target = session;
      try {
        const data = await getLayerHeightProfile(selectedObjectId);
        if (target === session) set({ profileData: data, isLoading: false });
      } catch (err: any) {
        if (target !== session) return;
        set({
          error: err?.message || 'Failed to reload profile',
          isLoading: false
        });
      }
    }
  };
});
