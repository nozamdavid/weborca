import { create } from 'zustand';
import { usePrefsStore } from '../prefs/prefsStore';
import { resolveSlicingThreads } from '../prefs/slicingThreads';
import { getConfig, getEngine, slice } from '../engine/orcaEngine';
import { usePlateStore } from '../plate/plateStore';
import { useHistoryStore } from '../history';
import { useAppStore, type AppState } from '../store/appStore';
import { usePreviewStore, dropRetainedPreviewPrepared } from '../preview/previewStore';
import { warmupPreviewWorker } from '../preview/previewWorkerClient';
import { slicePrerequisites } from '../shell/slicePrerequisites';
import { afterChanges, currentProject, type ImportTarget } from '../store/changes';
import type { ProgressNotification, SliceResult } from '../engine/types';
import { plateTitle } from './plateName';
import type { PlateInfo } from './types';

export interface PlatesStoreState {
  plates: PlateInfo[];
  activePlateIndex: number;
  isLoading: boolean;
  error: string | null;

  // Actions
  /** `ids` names the plates by position, for a change that moved them. Plates beyond those are new. */
  fetchPlates: (ids?: number[]) => Promise<PlateInfo[]>;
  setActivePlate: (index: number) => void;
  addPlate: (name?: string, config?: Record<string, string>) => Promise<PlateInfo[]>;
  duplicatePlate: (index: number) => Promise<void>;
  deletePlate: (index: number, deleteObjects?: boolean) => Promise<PlateInfo[]>;
  setPlateConfig: (
    index: number,
    config: Record<string, string>,
    name?: string,
    locked?: boolean
  ) => Promise<void>;
  slicePlate: (plateIndex: number) => Promise<boolean>;
  sliceAll: () => Promise<void>;
}

let lastPlateId = 0;

export const usePlatesStore = create<PlatesStoreState>((set, get) => ({
  plates: [
    {
      id: lastPlateId,
      index: 0,
      name: plateTitle('', 0),
      locked: false,
      origin: [0, 0, 0],
      size: [256, 256, 256],
      instances: [],
      config: {}
    }
  ],
  activePlateIndex: 0,
  isLoading: false,
  error: null,

  fetchPlates: async (ids) => {
    try {
      set({ isLoading: true, error: null });
      const engine = await getEngine();
      const platesRaw: any = await engine.call('listPlates', {});
      const known = ids ?? get().plates.map(({ id }) => id);
      const plates: PlateInfo[] = Array.isArray(platesRaw)
        ? platesRaw.map((p, position) => ({
            id: known[position] ?? ++lastPlateId,
            index: p.index ?? 0,
            name: plateTitle(p.name, p.index ?? 0),
            locked: !!p.locked,
            origin: p.origin || [0, 0, 0],
            size: p.size || [256, 256, 256],
            instances: (p.instances || []).map((i: any) => ({
              objectId: i.objectId,
              instanceId: i.instanceId,
              objectIndex: i.objectIndex,
              instanceIndex: i.instanceIndex
            })),
            config: p.config || {},
            filamentMaps: p.filamentMaps
          }))
        : [];

      set({
        plates: plates.length > 0 ? plates : get().plates,
        isLoading: false
      });

      // If active plate index is beyond plates length, reset to 0
      const { activePlateIndex } = get();
      if (activePlateIndex >= plates.length) {
        set({ activePlateIndex: 0 });
      }

      return plates;
    } catch (err: any) {
      console.warn('[platesStore] Failed to fetch plates:', err);
      set({ isLoading: false, error: err.message || String(err) });
      return get().plates;
    }
  },

  setActivePlate: (index: number) => {
    const { plates } = get();
    if (index >= 0 && index < plates.length) {
      const app = useAppStore.getState();
      if (index !== get().activePlateIndex && app.isSlicing) app.cancelSlice();
      set({ activePlateIndex: index });
      if (app.sliceResult?.plateIndex !== index) app.showPlateResult(index);
    }
  },

  addPlate: async (name?: string, config?: Record<string, string>) => {
    try {
      set({ isLoading: true, error: null });
      const payload: any = {};
      if (name) payload.name = name;
      if (config) payload.config = config;

      return await useHistoryStore.getState().edit('Add plate', async () => {
        await (await getEngine()).call('addPlate', payload);
        const plates = await get().fetchPlates();
        await usePlateStore.getState().refreshObjects();
        set({ activePlateIndex: plates.length - 1, isLoading: false });
        return plates;
      });
    } catch (err: any) {
      console.error('[platesStore] Failed to add plate:', err);
      set({ isLoading: false, error: err.message || String(err) });
      return get().plates;
    }
  },

  duplicatePlate: async (index) => {
    try {
      set({ isLoading: true, error: null });
      await useHistoryStore.getState().edit('Duplicate plate', async () => {
        await (await getEngine()).call('duplicatePlate', { plateIndex: index });
        const plates = await get().fetchPlates();
        await usePlateStore.getState().refreshObjects();
        set({ activePlateIndex: plates.length - 1, isLoading: false });
      });
    } catch (error) {
      set({ isLoading: false, error: error instanceof Error ? error.message : String(error) });
    }
  },

  deletePlate: async (index: number, deleteObjects = false) => {
    const app = useAppStore.getState();
    if (get().plates.length <= 1 || !get().plates.some((p) => p.index === index)
      || get().isLoading || app.isSlicing || app.isModelLoading || app.isSelectingPreset
      || useHistoryStore.getState().isRestoring) return get().plates;
    try {
      set({ isLoading: true, error: null });
      return await useHistoryStore.getState().edit('Delete plate', async () => {
        const active = get().activePlateIndex;
        await (await getEngine()).call('deletePlate', { plateIndex: index, deleteObjects });
        const plates = await get().fetchPlates(get().plates.filter(p => p.index !== index).map(({ id }) => id));

        const nextActive = Math.max(0, Math.min(active > index ? active - 1 : active, plates.length - 1));
        await usePlateStore.getState().refreshObjects();
        // The engine dropped this plate's prime tower position.
        const { wipe_tower_x, wipe_tower_y } = await getConfig();
        useAppStore.setState(state => ({ currentConfig: { ...state.currentConfig, wipe_tower_x, wipe_tower_y } }));
        // Another plate takes the place of the active one, under the same index.
        if (index === active) usePreviewStore.getState().resetGcodeAction();
        set({ activePlateIndex: nextActive, isLoading: false });
        return plates;
      });
    } catch (err: any) {
      console.error('[platesStore] Failed to delete plate:', err);
      set({ isLoading: false, error: err.message || String(err) });
      return get().plates;
    }
  },

  setPlateConfig: async (
    index: number,
    config: Record<string, string>,
    name?: string,
    locked?: boolean
  ) => {
    try {
      const payload: any = { plateIndex: index, config };
      if (name !== undefined) payload.name = name;
      if (locked !== undefined) payload.locked = locked;

      // A name or lock change leaves the G-code as it is.
      const before = get().plates.find(p => p.index === index)?.config ?? {};
      const keepSlice = Object.entries(config).every(([key, value]) => before[key] === value);
      await useHistoryStore.getState().edit('Change plate settings', async () => {
        const engine = await getEngine();
        // The engine creates its first plate when the plates are first listed; renaming that one needs it to exist.
        await engine.call('listPlates', {});
        await engine.call('setPlateConfig', payload);
        await get().fetchPlates();
      }, { keepSlice });
    } catch (err: any) {
      console.error('[platesStore] Failed to set plate config:', err);
      set({ error: err.message || String(err) });
    }
  },

  slicePlate: async (plateIndex: number) => {
    const errorBefore = useAppStore.getState().engineError;
    const abortController = new AbortController();
    /** Only the slice that is running may write its progress and result. */
    const update = (state: Partial<AppState>) => {
      if (useAppStore.getState().abortController === abortController) useAppStore.setState(state);
    };
    const checkCanceled = () => {
      if (abortController.signal.aborted) throw new DOMException('Slicing canceled', 'AbortError');
    };
    // Checked and started in one turn, or two calls would both slice.
    const started = await afterChanges(() => {
      const app = useAppStore.getState();
      // One of the changes failed. A slice would clear its message.
      if (app.engineError && app.engineError !== errorBefore) return false;
      if (slicePrerequisites(app, useHistoryStore.getState().isRestoring)) return false;
      useAppStore.setState({
        isSlicing: true,
        slicePercent: 0,
        sliceStatusText: `Slicing Plate ${plateIndex + 1}...`,
        sliceResult: null,
        engineError: null,
        abortController
      });
      return true;
    });
    if (!started) return false;
    usePreviewStore.getState().retainPreparedForResliceAction();
    warmupPreviewWorker();

    try {
      const { autosave, slicingThreads } = usePrefsStore.getState().general;
      if (autosave) {
        // The engine can run out of memory while it slices, and takes the project with it.
        const { writeAutosave } = await import('../shell/autosave');
        await writeAutosave().catch(err => console.warn('[autosave] backup before slicing failed:', err));
        checkCanceled();
      }
      const result: SliceResult = await slice({
        plateIndex,
        threads: resolveSlicingThreads(slicingThreads),
        signal: abortController.signal,
        onProgress: (prog: ProgressNotification) => {
          const pct = Math.max(0, Math.min(100, prog.percent ?? 0));
          update({
            slicePercent: pct,
            sliceStatusText: prog.text ? `Slicing Plate ${plateIndex + 1}: ${prog.text} (${pct}%)` : `Slicing Plate ${plateIndex + 1} (${pct}%)`
          });
        }
      });
      // A plate switch can cancel a slice just as its worker finishes.
      checkCanceled();
      performance.mark('orca-slice-end');
      set({ activePlateIndex: plateIndex });
      update({
        isSlicing: false,
        slicePercent: 100,
        sliceStatusText: `Plate ${plateIndex + 1} slicing complete!`,
        sliceResult: { ...result, plateIndex },
        sessionRecovery: 'idle',
        gcodeUrl: URL.createObjectURL(new Blob([result.gcode as unknown as BlobPart], { type: 'text/plain;charset=utf-8' })),
        abortController: null
      });
      return true;
    } catch (err: any) {
      const isCanceled = err.name === 'AbortError' || err.canceled || err.message === 'canceled';
      update({
        isSlicing: false,
        slicePercent: 0,
        abortController: null,
        sliceStatusText: isCanceled ? 'Slicing canceled' : 'Slicing failed',
        engineError: isCanceled ? null : `Slicing failed: ${err.message || String(err)}`
      });
      // A failed attempt has no result to compare; release its source pin.
      dropRetainedPreviewPrepared();
      return false;
    }
  },

  sliceAll: async () => {
    if (useAppStore.getState().isSlicing) return;
    const plates = await get().fetchPlates();
    for (const plate of plates) {
      if (!plate.instances.length) continue;
      if (!await get().slicePlate(plate.index)) break;
    }
  }
}));

/** Take this before the first wait: once a dialog, download or file is done, another project or plate may be open. */
export function importTarget(): ImportTarget {
  const { plates, activePlateIndex } = usePlatesStore.getState();
  return { project: currentProject(), plate: plates[activePlateIndex]?.id };
}

/** Where that plate is now. The active one takes its place when it has been deleted. */
export function targetPlateIndex(target: ImportTarget): number {
  const { plates, activePlateIndex } = usePlatesStore.getState();
  const index = plates.findIndex(({ id }) => id === target.plate);
  return index < 0 ? activePlateIndex : index;
}

// The preview shows the active plate: another plate's toolpaths and statistics must go.
usePlatesStore.subscribe((state, previous) => {
  if (state.activePlateIndex !== previous.activePlateIndex) usePreviewStore.getState().resetGcodeAction();
});

if (typeof window !== 'undefined') {
  (window as any).__platesStore = usePlatesStore;
}
