import { create } from 'zustand';
import { getEngine } from '../engine/orcaEngine';
import { usePlateStore } from '../plate/plateStore';
import { useAppStore } from '../store/appStore';
import { useHistoryStore } from '../history';
import type { EditOptions } from '../history/types';
import type { ObjectTreeNode, AddVolumeParams, VolumeType, LayerRangeTreeNode } from './types';
import { placeAddedVolume } from '../plate/volumePlacement';
import { validateRangeBounds } from './layerRangeSync';

/** An edit whose failure is also shown in the object list. */
async function edit<T>(description: string, failure: string, change: () => Promise<T>, options?: EditOptions): Promise<T> {
  useObjectListStore.setState({ error: null });
  try {
    return await useHistoryStore.getState().edit(description, change, options);
  } catch (err: any) {
    useObjectListStore.setState({ isLoading: false, error: err.message || failure });
    throw err;
  }
}

async function refresh(): Promise<void> {
  await usePlateStore.getState().refreshObjects();
  await useObjectListStore.getState().refreshTree();
}

/** Sets the filament of one part, or of every part of the object. */
async function assignExtruder(objectId: number, volumeId: number | null, extruder: number): Promise<void> {
  const engine = await getEngine();
  const volumes = volumeId !== null ? [volumeId]
    : useObjectListStore.getState().objects.find(o => o.id === objectId)?.volumes.map(volume => volume.id) ?? [];
  for (const id of volumes) await engine.call('setVolumeExtruder', { objectId, volumeId: id, extruder });
}

/** Changes the height ranges of one object. */
function changeLayerRanges(
  objectId: number,
  failure: string,
  description: string,
  change: (ranges: LayerRangeTreeNode[], object: ObjectTreeNode) => { ranges: LayerRangeTreeNode[]; selected: number | null }
): Promise<void> {
  return edit(description, failure, async () => {
    const object = useObjectListStore.getState().objects.find(o => o.id === objectId);
    if (!object) throw new Error('Object not found');
    const { ranges, selected } = change(object.layerRanges.map(range => ({ ...range })), object);
    const { errors } = await (await getEngine()).call('setLayerRanges',
      { objectId, ranges: ranges.map(({ minZ, maxZ, config }) => ({ minZ, maxZ, config })) }) as { errors: Array<{ error: string }> };
    if (errors.length) throw new Error(errors.map(({ error }) => error).join(', '));
    await useObjectListStore.getState().refreshTree();
    useObjectListStore.getState().selectItem(objectId, null, selected);
  });
}

export interface ObjectListState {
  objects: ObjectTreeNode[];
  selectedObjectId: number | null;
  selectedVolumeId: number | null;
  selectedRangeIndex: number | null;
  isLoading: boolean;
  error: string | null;

  // Actions
  refreshTree: () => Promise<ObjectTreeNode[]>;
  selectItem: (objectId: number | null, volumeId?: number | null, rangeIndex?: number | null) => void;
  addVolume: (params: AddVolumeParams) => Promise<number>;
  deleteVolume: (objectId: number, volumeId: number) => Promise<void>;
  deleteObject: (objectId: number) => Promise<void>;
  renameObject: (objectId: number, name: string) => Promise<void>;
  moveVolume: (objectId: number, volumeId: number, toIndex: number) => Promise<void>;
  moveObject: (objectId: number, toIndex: number) => Promise<void>;
  renameVolume: (objectId: number, volumeId: number, name: string) => Promise<void>;
  setObjectConfig: (
    objectId: number,
    volumeId: number | null,
    options: Record<string, string>
  ) => Promise<{ errors: Array<{ key: string; error: string }> }>;
  resetObjectConfig: (
    objectId: number,
    volumeId: number | null,
    keys?: string[]
  ) => Promise<void>;
  setVolumeExtruder: (
    objectId: number,
    volumeId: number,
    extruder: number
  ) => Promise<void>;
  setVolumeType: (
    objectId: number,
    volumeId: number,
    type: VolumeType
  ) => Promise<void>;

  setObjectExtruder: (
    objectId: number,
    extruder: number
  ) => Promise<void>;

  // Layer range actions
  addLayerRange: (objectId: number, minZ?: number, maxZ?: number) => Promise<void>;
  deleteLayerRange: (objectId: number, rangeIndex: number) => Promise<void>;
  deleteAllLayerRanges: (objectId: number) => Promise<void>;
  editLayerRange: (objectId: number, rangeIndex: number, newMinZ: number, newMaxZ: number) => Promise<void>;
  setLayerRangeConfig: (
    objectId: number,
    rangeIndex: number,
    options: Record<string, string>
  ) => Promise<{ errors: Array<{ key: string; error: string }> }>;
  resetLayerRangeConfig: (
    objectId: number,
    rangeIndex: number,
    keys?: string[]
  ) => Promise<void>;
}

export const useObjectListStore = create<ObjectListState>((set, get) => ({
  objects: [],
  selectedObjectId: null,
  selectedVolumeId: null,
  selectedRangeIndex: null,
  isLoading: false,
  error: null,

  refreshTree: async () => {
    try {
      set({ isLoading: true, error: null });
      const engine = await getEngine();
      let res: any;
      if (typeof (engine as any).getObjectTree === 'function') {
        res = await (engine as any).getObjectTree();
      } else {
        res = await engine.call('getObjectTree', {});
      }
      const objects: ObjectTreeNode[] = res?.objects || [];
      set({ objects, isLoading: false });

      // Auto-select first object if nothing selected
      const currentSelected = get().selectedObjectId;
      if (currentSelected === null && objects.length > 0) {
        set({ selectedObjectId: objects[0].id, selectedVolumeId: null, selectedRangeIndex: null });
      } else if (currentSelected !== null && !objects.some((o) => o.id === currentSelected)) {
        set({
          selectedObjectId: objects.length > 0 ? objects[0].id : null,
          selectedVolumeId: null,
          selectedRangeIndex: null
        });
      }

      return objects;
    } catch (err: any) {
      set({ isLoading: false, error: err.message || 'Failed to get object tree' });
      return [];
    }
  },

  selectItem: (objectId: number | null, volumeId: number | null = null, rangeIndex: number | null = null) => {
    set({ selectedObjectId: objectId, selectedVolumeId: volumeId, selectedRangeIndex: rangeIndex });
    if (objectId !== null) {
      const plateStore = usePlateStore.getState();
      if (plateStore.selectedObjectId !== objectId) {
        plateStore.selectObject(objectId);
      }
    }
  },

  addVolume: (params: AddVolumeParams) => edit('Add volume', 'Failed to add volume', async () => {
    const res: any = await (await getEngine()).call('addVolume', params);
    const volumeId = res.volumeId || res.id;
    // Imports bypass this creation action and retain their assembly geometry.
    if (params.offset === undefined) await placeAddedVolume(params.objectId, volumeId);
    await refresh();
    // Select newly added volume
    set({ selectedObjectId: params.objectId, selectedVolumeId: volumeId, selectedRangeIndex: null });
    return volumeId;
  }),

  deleteVolume: (objectId: number, volumeId: number) => edit('Delete volume', 'Failed to delete volume', async () => {
    await (await getEngine()).call('deleteVolume', { objectId, volumeId });
    if (get().selectedVolumeId === volumeId) set({ selectedVolumeId: null });
    await refresh();
  }),

  deleteObject: async (objectId: number) => {
    try {
      await usePlateStore.getState().deleteObject(objectId);
      await get().refreshTree();
    } catch (err: any) {
      set({ error: err.message || 'Failed to delete object' });
      throw err;
    }
  },

  moveVolume: (objectId: number, volumeId: number, toIndex: number) => edit('Reorder volume', 'Failed to reorder parts', async () => {
    await (await getEngine()).call('moveVolume', { objectId, volumeId, toIndex });
    await refresh();
  }),

  moveObject: (objectId: number, toIndex: number) => edit('Reorder objects', 'Failed to reorder objects', async () => {
    await (await getEngine()).call('moveObject', { objectId, toIndex });
    await refresh();
  }),

  renameObject: (objectId: number, name: string) => {
    // The G-code names its objects when it labels them, for example to exclude one from the print.
    const { gcode_label_objects, exclude_object } = useAppStore.getState().currentConfig;
    return edit('Rename object', 'Failed to rename object', async () => {
      await (await getEngine()).call('renameObject', { objectId, name });
      await usePlateStore.getState().refreshObjects(true);
      await get().refreshTree();
    }, { keepSlice: gcode_label_objects !== '1' && exclude_object !== '1' });
  },

  renameVolume: (objectId: number, volumeId: number, name: string) => edit('Rename volume', 'Failed to rename volume', async () => {
    await (await getEngine()).call('renameVolume', { objectId, volumeId, name });
    await get().refreshTree();
  }, { keepSlice: true }),

  setObjectConfig: async (
    objectId: number,
    volumeId: number | null,
    options: Record<string, string>
  ) => {
    let result: { errors: Array<{ key: string; error: string }> } = { errors: [] };
    // When every value is refused nothing changes: the slice stays and there is no undo step.
    await edit('Set object config', 'Failed to set config', async () => {
      const { extruder, ...others } = options;
      const count = Object.keys(others).length;
      if (count) {
        result = await (await getEngine()).call('setObjectConfig', { objectId, options: others, ...(volumeId !== null && { volumeId }) });
        if (extruder === undefined && result.errors.length >= count) return false;
      }
      useAppStore.getState().invalidateSlicePreview();
      if (extruder !== undefined) await assignExtruder(objectId, volumeId, parseInt(extruder, 10) || 0);
      await get().refreshTree();
    }, { keepSlice: true });
    return result;
  },

  resetObjectConfig: (
    objectId: number,
    volumeId: number | null,
    keys?: string[]
  ) => edit('Reset object config', 'Failed to reset config', async () => {
    if (!keys || keys.includes('extruder')) await assignExtruder(objectId, volumeId, 0);
    const others = keys?.filter((k) => k !== 'extruder');
    if (!others || others.length) {
      await (await getEngine()).call('resetObjectConfig', { objectId, ...(volumeId !== null && { volumeId }), ...(others && { keys: others }) });
    }
    await get().refreshTree();
  }),

  setVolumeExtruder: (
    objectId: number,
    volumeId: number,
    extruder: number
  ) => edit('Set volume extruder', 'Failed to set volume extruder', async () => {
    await assignExtruder(objectId, volumeId, extruder);
    await get().refreshTree();
  }),

  setVolumeType: (
    objectId: number,
    volumeId: number,
    type: VolumeType
  ) => edit('Change part type', 'Failed to set volume type', async () => {
    await (await getEngine()).call('setVolumeType', { objectId, volumeId, type });
    await refresh();
    get().selectItem(objectId, volumeId);
  }),

  setObjectExtruder: (
    objectId: number,
    extruder: number
  ) => edit('Set object extruder', 'Failed to set object extruder', async () => {
    await assignExtruder(objectId, null, extruder);
    await get().refreshTree();
  }),

  addLayerRange: (objectId: number, minZ?: number, maxZ?: number) =>
    changeLayerRanges(objectId, 'Failed to add layer range', 'Add layer range', (ranges, object) => {
      const existingRanges = ranges.sort((a, b) => a.minZ - b.minZ);

      // Determine object height
      const plateObj = usePlateStore.getState().objects.find((o) => o.id === object.id);
      const objHeight = plateObj?.size?.[2] || 20.0;

      let newMinZ = minZ;
      let newMaxZ = maxZ;

      if (newMinZ === undefined || newMaxZ === undefined) {
        if (existingRanges.length === 0) {
          newMinZ = 0;
          newMaxZ = Math.min(2.0, objHeight);
        } else {
          // Look for gaps between ranges
          let gapFound = false;
          let candidateMin = 0;
          for (const r of existingRanges) {
            if (r.minZ - candidateMin >= 0.05) {
              newMinZ = candidateMin;
              newMaxZ = Math.min(r.minZ, candidateMin + 2.0);
              gapFound = true;
              break;
            }
            candidateMin = Math.max(candidateMin, r.maxZ);
          }
          if (!gapFound) {
            const lastMax = existingRanges[existingRanges.length - 1].maxZ;
            if (lastMax < objHeight - 0.01) {
              newMinZ = lastMax;
              newMaxZ = Math.min(lastMax + 2.0, objHeight);
            } else {
              const lastRange = existingRanges[existingRanges.length - 1];
              const span = lastRange.maxZ - lastRange.minZ;
              const mid = Number((lastRange.minZ + span / 2).toFixed(2));
              lastRange.maxZ = mid;
              newMinZ = mid;
              newMaxZ = Number((mid + span / 2).toFixed(2));
            }
          }
        }
      }

      newMinZ = Number(newMinZ!.toFixed(2));
      newMaxZ = Number(newMaxZ!.toFixed(2));

      const validation = validateRangeBounds(newMinZ, newMaxZ, objHeight, existingRanges);
      if (!validation.valid) {
        throw new Error(validation.error || 'Invalid layer range bounds');
      }

      const defaultLayerHeight = useAppStore.getState().currentConfig['layer_height'] || '0.2';
      const newRange: LayerRangeTreeNode = {
        minZ: newMinZ,
        maxZ: newMaxZ,
        config: { layer_height: defaultLayerHeight },
        overrides: ['layer_height']
      };

      const updatedRanges = [...existingRanges, newRange].sort((a, b) => a.minZ - b.minZ);
      const newRangeIndex = updatedRanges.findIndex((r) => r.minZ === newMinZ && r.maxZ === newMaxZ);
      return { ranges: updatedRanges, selected: newRangeIndex >= 0 ? newRangeIndex : 0 };
    }),

  deleteLayerRange: (objectId: number, rangeIndex: number) =>
    changeLayerRanges(objectId, 'Failed to delete layer range', 'Delete layer range', ranges => {
      ranges.splice(rangeIndex, 1);
      return { ranges, selected: ranges.length > 0 ? Math.min(rangeIndex, ranges.length - 1) : null };
    }),

  deleteAllLayerRanges: (objectId: number) =>
    changeLayerRanges(objectId, 'Failed to clear layer ranges', 'Clear layer ranges', () => ({ ranges: [], selected: null })),

  editLayerRange: (objectId: number, rangeIndex: number, newMinZ: number, newMaxZ: number) =>
    changeLayerRanges(objectId, 'Failed to edit layer range', 'Edit layer range', (existingRanges, object) => {
      if (!existingRanges[rangeIndex]) throw new Error('Range not found');

      const plateObj = usePlateStore.getState().objects.find((o) => o.id === object.id);
      const objHeight = plateObj?.size?.[2] || 20.0;

      const validation = validateRangeBounds(newMinZ, newMaxZ, objHeight, existingRanges, rangeIndex);
      if (!validation.valid) {
        throw new Error(validation.error || 'Invalid layer range bounds');
      }

      const currentConfig = { ...existingRanges[rangeIndex].config };
      const currentOverrides = [...existingRanges[rangeIndex].overrides];

      existingRanges[rangeIndex] = {
        minZ: Number(newMinZ.toFixed(2)),
        maxZ: Number(newMaxZ.toFixed(2)),
        config: currentConfig,
        overrides: currentOverrides
      };

      const sortedRanges = [...existingRanges].sort((a, b) => a.minZ - b.minZ);
      const newIdx = sortedRanges.findIndex(
        (r) => r.minZ === Number(newMinZ.toFixed(2)) && r.maxZ === Number(newMaxZ.toFixed(2))
      );
      return { ranges: sortedRanges, selected: newIdx >= 0 ? newIdx : 0 };
    }),

  setLayerRangeConfig: async (objectId: number, rangeIndex: number, options: Record<string, string>) => {
    await changeLayerRanges(objectId, 'Failed to set layer range config', 'Set layer range config', ranges => {
      if (!ranges[rangeIndex]) throw new Error('Range not found');
      const config = { ...ranges[rangeIndex].config, ...options };
      ranges[rangeIndex] = { ...ranges[rangeIndex], config, overrides: Object.keys(config) };
      return { ranges, selected: rangeIndex };
    });
    return { errors: [] };
  },

  resetLayerRangeConfig: (objectId: number, rangeIndex: number, keys?: string[]) =>
    changeLayerRanges(objectId, 'Failed to reset layer range config', 'Reset layer range config', ranges => {
      if (!ranges[rangeIndex]) throw new Error('Range not found');

      const defaultLayerHeight = useAppStore.getState().currentConfig['layer_height'] || '0.2';
      let updatedConfig = { ...ranges[rangeIndex].config };

      if (keys && keys.length > 0) {
        for (const k of keys) {
          if (k === 'layer_height') {
            updatedConfig['layer_height'] = defaultLayerHeight;
          } else {
            delete updatedConfig[k];
          }
        }
      } else {
        updatedConfig = { layer_height: defaultLayerHeight };
      }

      const updatedOverrides = Object.keys(updatedConfig);
      ranges[rangeIndex] = {
        ...ranges[rangeIndex],
        config: updatedConfig,
        overrides: updatedOverrides
      };
      return { ranges, selected: rangeIndex };
    })
}));

// Expose on window for tests / debug
if (typeof window !== 'undefined') {
  (window as any).__objectListStore = useObjectListStore;
}

// Sync selection from plate store
// plateStore, history and this store import each other, so plateStore may still be initializing when this
// module runs. Subscribing in a microtask makes the link independent of the import order.
queueMicrotask(() => {
  usePlateStore.subscribe((state, previous) => {
    // Phones have no object list on screen that would ask for this.
    if (state.objects !== previous.objects) void useObjectListStore.getState().refreshTree();
    const current = useObjectListStore.getState();
    if (state.selectedObjectId !== current.selectedObjectId) {
      useObjectListStore.setState({
        selectedObjectId: state.selectedObjectId,
        selectedVolumeId: null,
        selectedRangeIndex: null
      });
    }
  });
});
