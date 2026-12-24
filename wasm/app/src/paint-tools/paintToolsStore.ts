/**
 * @file paintToolsStore.ts
 * Zustand state store for OrcaSlicer Web advanced painting tools.
 */

import { create } from 'zustand';
import { clearPaint, getPaintData } from './paintToolsApi';
import { useHistoryStore } from '../history';
import { useAppStore } from '../store/appStore';
import { usePlateStore } from '../plate/plateStore';
import type { PaintLayer, PaintTool } from './types';

export const CURSOR_RADIUS_MIN = 0.4;
export const CURSOR_RADIUS_MAX = 8.0;
export const CURSOR_RADIUS_STEP = 0.2;

export const SMART_FILL_ANGLE_MIN = 0;
export const SMART_FILL_ANGLE_MAX = 90;
export const SMART_FILL_ANGLE_STEP = 1;

export const OVERHANG_ANGLE_MIN = 0;
export const OVERHANG_ANGLE_MAX = 90;
export const OVERHANG_ANGLE_STEP = 1;

export interface PaintToolsState {
  isActive: boolean;
  layer: PaintLayer;
  tool: PaintTool;
  cursorRadius: number;
  smartFillAngle: number;
  overhangAngle: number;
  overhangOnly: boolean;
  triangleSplitting: boolean;
  activeFilament: number; // 1-based (1..N)
  filamentColors: string[];
  selectedObjectId: number | null;
  selectedInstanceId: number | null;
  selectedVolumeId: number | null;
  isLoading: boolean;
  error: string | null;
  overlayStats: Record<string, number> | null;
  overlayRevision: number;

  // Actions
  setIsActive: (active: boolean) => void;
  setLayer: (layer: PaintLayer) => void;
  setTool: (tool: PaintTool) => void;
  setCursorRadius: (radius: number) => void;
  adjustCursorRadius: (delta: number) => void;
  setSmartFillAngle: (angle: number) => void;
  setOverhangAngle: (angle: number) => void;
  setOverhangOnly: (only: boolean) => void;
  setTriangleSplitting: (splitting: boolean) => void;
  setActiveFilament: (slot: number) => void;
  setFilamentColors: (colors: string[]) => void;
  startPainting: (objectId: number, volumeId?: number | null, instanceId?: number | null) => Promise<void>;
  stopPainting: () => void;
  clearCurrentPaint: () => Promise<void>;
  setSelectedVolume: (volumeId: number) => void;
}

let startRevision = 0;

/** One colour for each filament slot. */
const slotColors = (config: Record<string, string>) => (config.filament_colour || '').split(';').map(color => color.trim());

export const usePaintToolsStore = create<PaintToolsState>((set, get) => ({
  isActive: false,
  layer: 'support',
  tool: 'circle',
  cursorRadius: 1.0,
  smartFillAngle: 30,
  overhangAngle: 40,
  overhangOnly: false,
  triangleSplitting: true,
  activeFilament: 1,
  filamentColors: slotColors(useAppStore.getState().currentConfig),
  selectedObjectId: null,
  selectedInstanceId: null,
  selectedVolumeId: null,
  isLoading: false,
  error: null,
  overlayStats: null,
  overlayRevision: 0,

  setIsActive: (active: boolean) => set({ isActive: active }),

  setLayer: (layer: PaintLayer) => {
    ++startRevision;
    set({ layer, error: null, isLoading: false });
  },

  setTool: (tool: PaintTool) => set({ tool }),

  setCursorRadius: (radius: number) => {
    const clamped = Math.max(CURSOR_RADIUS_MIN, Math.min(CURSOR_RADIUS_MAX, Math.round(radius * 100) / 100));
    set({ cursorRadius: clamped });
  },

  adjustCursorRadius: (delta: number) => {
    const current = get().cursorRadius;
    const next = Math.max(CURSOR_RADIUS_MIN, Math.min(CURSOR_RADIUS_MAX, current + delta));
    set({ cursorRadius: Math.round(next * 100) / 100 });
  },

  setSmartFillAngle: (angle: number) => {
    const clamped = Math.max(SMART_FILL_ANGLE_MIN, Math.min(SMART_FILL_ANGLE_MAX, angle));
    set({ smartFillAngle: clamped });
  },

  setOverhangAngle: (angle: number) => {
    const clamped = Math.max(OVERHANG_ANGLE_MIN, Math.min(OVERHANG_ANGLE_MAX, angle));
    set({ overhangAngle: clamped });
  },

  setOverhangOnly: (only: boolean) => set({ overhangOnly: only }),

  setTriangleSplitting: (splitting: boolean) => set({ triangleSplitting: splitting }),

  setActiveFilament: (slot: number) => {
    const colors = get().filamentColors;
    const clamped = Math.max(1, Math.min(Math.max(colors.length, 1), slot));
    set({ activeFilament: clamped });
  },

  setFilamentColors: (colors: string[]) => {
    set({ filamentColors: colors });
    get().setActiveFilament(get().activeFilament);
  },

  startPainting: async (objectId: number, volumeId?: number | null, instanceId?: number | null) => {
    const revision = ++startRevision;
    const plate = usePlateStore.getState();
    let resolvedVolume: number | null;
    try {
      const mesh = await plate.getMesh(objectId);
      resolvedVolume = volumeId ?? mesh.volumes?.[0]?.volumeId ?? null;
    } catch (error) {
      if (revision === startRevision) set({ error: error instanceof Error ? error.message : 'Unable to load paintable mesh.' });
      return;
    }
    if (revision !== startRevision) return;
    const resolvedInstance = instanceId ?? plate.objects.find((object) => object.id === objectId)?.instances[0]?.id ?? null;
    set({
      isActive: true,
      selectedObjectId: objectId,
      selectedInstanceId: resolvedInstance,
      selectedVolumeId: resolvedVolume,
      error: resolvedVolume === null ? 'This object has no paintable mesh volume.' : null
    });
  },

  stopPainting: () => {
    ++startRevision;
    set({
      isActive: false,
      selectedObjectId: null,
      selectedInstanceId: null,
      selectedVolumeId: null,
      isLoading: false,
      error: null
    });
  },

  clearCurrentPaint: async () => {
    const { selectedObjectId, selectedVolumeId, layer } = get();
    if (selectedObjectId === null || selectedVolumeId === null) return;
    const revision = startRevision;

    try {
      set({ isLoading: true, error: null });
      const target = { objectId: selectedObjectId, volumeId: selectedVolumeId, layer };
      await useHistoryStore.getState().edit(`Clear ${layer} painting`, async () => {
        const before = await getPaintData(target);
        await clearPaint(target);
        const after = await getPaintData(target);
        if (revision === startRevision) set((state) => ({ isLoading: false, overlayStats: null, overlayRevision: state.overlayRevision + 1 }));
        if (before.data === after.data) return false;
        useAppStore.getState().invalidateSlicePreview();
        return true;
      }, { keepSlice: true });
    } catch (err: any) {
      if (revision === startRevision) set({ isLoading: false, error: err.message || 'Failed to clear painting' });
    }
  },

  setSelectedVolume: (volumeId: number) => {
    ++startRevision;
    set({ selectedVolumeId: volumeId, isLoading: false, error: null });
  }
}));

// Filaments can be added, removed and recoloured while the tool is open.
useAppStore.subscribe(({ currentConfig }, previous) => {
  if (currentConfig.filament_colour !== previous.currentConfig.filament_colour) {
    usePaintToolsStore.getState().setFilamentColors(slotColors(currentConfig));
  }
});

if (typeof window !== 'undefined') {
  (window as any).__paintToolsStore = usePaintToolsStore;
}
