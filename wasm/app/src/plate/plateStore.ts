import { usePlatesStore } from '../plates/platesStore';
import { create } from 'zustand';
import { getEngine } from '../engine/orcaEngine';
import { useAppStore } from '../store/appStore';
import { changesSettled } from '../store/changes';
import { useHistoryStore, type HistoryStoreState } from '../history';
import type { PlateObject, MeshBufferData, ViewerMeshData, BedConfig, GizmoMode } from './types';
import { groupScaleEntries } from './multiScale';

export function parseMeshBuffer(bytes: Uint8Array): MeshBufferData {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== 0x4D455348) {
    throw new Error(`Invalid mesh binary magic: 0x${magic.toString(16)}`);
  }
  const vertexCount = view.getUint32(4, true);
  const triangleCount = view.getUint32(8, true);
  const headerOffset = 16;
  const posBytes = vertexCount * 3 * 4;
  const idxBytes = triangleCount * 3 * 4;

  const posSlice = bytes.buffer.slice(
    bytes.byteOffset + headerOffset,
    bytes.byteOffset + headerOffset + posBytes
  );
  const idxSlice = bytes.buffer.slice(
    bytes.byteOffset + headerOffset + posBytes,
    bytes.byteOffset + headerOffset + posBytes + idxBytes
  );

  const positions = new Float32Array(posSlice);
  const indices = new Uint32Array(idxSlice);

  return { vertexCount, triangleCount, positions, indices };
}

const PASTE_OFFSET_MM = 20;

const edit: HistoryStoreState['edit'] = (...args) => useHistoryStore.getState().edit(...args);

async function applyTransforms(entries: (InstanceRef & InstanceTransform)[]): Promise<void> {
  const engine = await getEngine();
  for (const entry of entries) await engine.call('setInstanceTransform', entry);
  await usePlateStore.getState().refreshObjects(true);
}

/** Arrange options; an empty spacing uses the distance from the print settings. */
export interface ArrangeSettings {
  spacing: number | null;
  allowRotations: boolean;
  plateScope?: 'all' | 'current';
}
const ARRANGE_KEY = 'orca.arrange';
function loadArrangeSettings(): ArrangeSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(ARRANGE_KEY) ?? '{}');
    return { spacing: typeof parsed.spacing === 'number' ? parsed.spacing : null, allowRotations: parsed.allowRotations === true };
  } catch {
    return { spacing: null, allowRotations: false };
  }
}

export interface InstanceRef {
  objectId: number;
  instanceId: number;
}
type InstanceTransform = {
  offset?: [number, number, number];
  rotation?: [number, number, number];
  scale?: [number, number, number];
};

export interface PlateStoreState {
  objects: PlateObject[];
  selectedObjectId: number | null;
  selectedInstanceId: number | null;
  /** Further selected instances besides the primary one (Shift/Ctrl-click, Select all). */
  extraSelection: InstanceRef[];
  /** Instance references marking the independent native clipboard snapshot. */
  clipboard: InstanceRef[];
  clipboardOrigin: [number, number, number];
  gizmoMode: GizmoMode;
  measureActive: boolean;
  measurePoints: Array<[number, number, number]>;
  setMeasureActive: (active: boolean) => void;
  setMeasurePoints: (points: Array<[number, number, number]>) => void;
  explodeActive: boolean;
  explodeFactor: number;
  setExplodeActive: (active: boolean) => void;
  setExplodeFactor: (factor: number) => void;
  bedConfig: BedConfig;
  isLoading: boolean;
  meshCache: Map<number, MeshBufferData>;
  viewerMeshCache: Map<number, ViewerMeshData>;
  getViewerMesh: (objectId: number) => Promise<ViewerMeshData>;
  setVolumeTransform: (objectId: number, volumeId: number, transform: InstanceTransform & { mirror?: [number, number, number] }) => Promise<void>;

  lockedOrientations: number[];
  toggleOrientationLock: (instanceId: number) => void;
  isOrientationLocked: (instanceId: number) => boolean;
  // Actions
  initBedConfig: (printableArea?: string, printableHeight?: string) => void;
  refreshObjects: (preserveGeometry?: boolean) => Promise<PlateObject[]>;
  selectObject: (objectId: number | null, instanceId?: number | null) => void;
  setGizmoMode: (mode: GizmoMode) => void;
  getMesh: (objectId: number) => Promise<MeshBufferData>;
  setInstanceTransform: (
    objectId: number,
    instanceId: number,
    transform: {
      offset?: [number, number, number];
      rotation?: [number, number, number];
      scale?: [number, number, number];
    }
  ) => Promise<void>;
  toggleSelect: (objectId: number, instanceId: number) => void;
  selectAll: (plateIndex?: number) => void;
  copySelected: (cut?: boolean) => Promise<void>;
  cutSelected: () => Promise<void>;
  pasteClipboard: () => Promise<void>;
  mirrorSelected: (axis: 0 | 1 | 2) => Promise<void>;
  deleteAll: () => Promise<void>;
  deleteObjects: (objectIds: number[]) => Promise<void>;
  duplicateRefs: (refs: InstanceRef[]) => Promise<void>;
  setInstanceTransforms: (entries: ({ objectId: number; instanceId: number } & InstanceTransform)[]) => Promise<void>;
  moveSelection: (delta: [number, number, number]) => Promise<void>;
  rotateSelection: (euler: [number, number, number]) => Promise<void>;
  scaleSelection: (scale: [number, number, number]) => Promise<void>;
  deleteSelected: () => Promise<void>;
  deleteObject: (objectId: number) => Promise<void>;
  duplicateSelected: () => Promise<void>;
  mergeSelected: () => Promise<void>;
  convertVolumeType: (objectId: number, volumeId: number, type: 'part' | 'negative' | 'modifier' | 'support_blocker' | 'support_enforcer') => Promise<void>;
  arrange: (useBed?: boolean) => Promise<void>;
  arrangeSettings: ArrangeSettings;
  setArrangeSettings: (settings: Partial<ArrangeSettings>) => void;
  arrangeDialogOpen: boolean;
  setArrangeDialogOpen: (open: boolean) => void;
}

export const usePlateStore = create<PlateStoreState>((set, get) => ({
  lockedOrientations: [],
  toggleOrientationLock: (instanceId: number) => set((state) => ({
    lockedOrientations: state.lockedOrientations.includes(instanceId)
      ? state.lockedOrientations.filter(id => id !== instanceId)
      : [...state.lockedOrientations, instanceId]
  })),
  isOrientationLocked: (instanceId: number) => get().lockedOrientations.includes(instanceId),
  objects: [],
  selectedObjectId: null,
  selectedInstanceId: null,
  extraSelection: [],
  clipboard: [],
  clipboardOrigin: [0, 0, 0],
  arrangeSettings: loadArrangeSettings(),
  arrangeDialogOpen: false,
  setArrangeDialogOpen: (open) => set({ arrangeDialogOpen: open }),
  setArrangeSettings: (settings) => {
    const next = { ...get().arrangeSettings, ...settings };
    set({ arrangeSettings: next });
    try { localStorage.setItem(ARRANGE_KEY, JSON.stringify(next)); } catch (_) {}
  },
  gizmoMode: null,
  measureActive: false,
  measurePoints: [],
  explodeActive: false,
  explodeFactor: 0,
  bedConfig: {
    points: [
      [0, 0],
      [300, 0],
      [300, 300],
      [0, 300]
    ],
    width: 300,
    depth: 300,
    height: 300,
    center: [150, 150]
  },
  isLoading: false,
  meshCache: new Map(),
  viewerMeshCache: new Map(),

  initBedConfig: (printableArea?: string, printableHeight?: string) => {
    let points: [number, number][] = [
      [0, 0],
      [300, 0],
      [300, 300],
      [0, 300]
    ];
    let height = 300;

    if (printableHeight) {
      const parsedH = parseFloat(printableHeight);
      if (!isNaN(parsedH) && parsedH > 0) height = parsedH;
    }

    if (printableArea) {
      // printable_area format: "0x0,300x0,300x300,0x300"
      const pairs = printableArea.split(',').map((s) => s.trim());
      const parsedPoints: [number, number][] = [];
      for (const pair of pairs) {
        const [xStr, yStr] = pair.split('x');
        if (xStr !== undefined && yStr !== undefined) {
          const x = parseFloat(xStr);
          const y = parseFloat(yStr);
          if (!isNaN(x) && !isNaN(y)) {
            parsedPoints.push([x, y]);
          }
        }
      }
      if (parsedPoints.length >= 3) {
        points = parsedPoints;
      }
    }

    let minX = Infinity,
      maxX = -Infinity;
    let minY = Infinity,
      maxY = -Infinity;
    for (const [x, y] of points) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }

    const width = maxX - minX;
    const depth = maxY - minY;
    const center: [number, number] = [(minX + maxX) / 2, (minY + maxY) / 2];

    set({ bedConfig: { points, width, depth, height, center } });
  },

  refreshObjects: async (preserveGeometry = false) => {
    if (!preserveGeometry) set({ meshCache: new Map(), viewerMeshCache: new Map() });
    try {
      const engine = await getEngine();
      let objs: PlateObject[];
      if (typeof (engine as any).listObjects === 'function') {
        objs = await (engine as any).listObjects();
      } else {
        objs = await engine.call('listObjects', {});
      }

      // Publish objects with current native membership after every completed mutation.
      await usePlatesStore.getState().fetchPlates();
      // Deleting its last object ends a calibration. Its settings go back here, as part of the same undo step.
      if (!useAppStore.getState().isModelLoading) await (await import('../calibration/calibrationRunner')).endCalibration();
      set({ objects: objs });

      // Keep surviving selected instances, promoting an extra if the primary was removed.
      const exists = (r: InstanceRef) => objs.some((o) => o.id === r.objectId && o.instances.some((i) => i.id === r.instanceId));
      const { selectedObjectId, selectedInstanceId, extraSelection } = get();
      if (selectedObjectId !== null && selectedInstanceId !== null) {
        const [first, ...rest] = [{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection].filter(exists);
        set({ selectedObjectId: first?.objectId ?? null, selectedInstanceId: first?.instanceId ?? null,
          extraSelection: rest, ...(!first ? { gizmoMode: null } : {}) });
      }

      // Sync with appStore
      useAppStore.setState({
        modelObjects: objs.map((o) => ({
          id: o.id,
          name: o.name,
          instances: o.instances.length,
          volumes: o.volumes,
          size: o.size
        }))
      });

      return objs;
    } catch (err) {
      console.error('[plateStore] Failed to refresh objects:', err);
      return [];
    }
  },

  selectObject: (objectId: number | null, instanceId?: number | null) => {
    if (objectId === null) {
      set({ selectedObjectId: null, selectedInstanceId: null, extraSelection: [], gizmoMode: null });
      return;
    }

    const { objects } = get();
    const obj = objects.find((o) => o.id === objectId);
    if (!obj) {
      set({ selectedObjectId: null, selectedInstanceId: null, extraSelection: [], gizmoMode: null });
      return;
    }

    const instId = instanceId ?? obj.instances[0]?.id ?? null;
    if (instId === null || !obj.instances.some((i) => i.id === instId)) {
      get().selectObject(null);
      return;
    }
    set({ selectedObjectId: objectId, selectedInstanceId: instId, extraSelection: [] });
  },

  toggleSelect: (objectId, instanceId) => {
    const { selectedObjectId, selectedInstanceId, extraSelection } = get();
    const same = (r: InstanceRef) => r.objectId === objectId && r.instanceId === instanceId;
    if (selectedObjectId === null || selectedInstanceId === null) {
      set({ selectedObjectId: objectId, selectedInstanceId: instanceId, extraSelection: [] });
    } else if (selectedObjectId === objectId && selectedInstanceId === instanceId) {
      // Unselecting the primary hands the role to the next one.
      const [next, ...rest] = extraSelection;
      set({ selectedObjectId: next?.objectId ?? null, selectedInstanceId: next?.instanceId ?? null, extraSelection: rest,
        ...(!next ? { gizmoMode: null } : {}) });
    } else if (extraSelection.some(same)) {
      set({ extraSelection: extraSelection.filter((r) => !same(r)) });
    } else {
      set({ extraSelection: [...extraSelection, { objectId, instanceId }] });
    }
  },

  selectAll: (plateIndex) => {
    const members = plateIndex === undefined ? null
      : usePlatesStore.getState().plates.find((p) => p.index === plateIndex)?.instances ?? [];
    const refs = get().objects.flatMap((o) => o.instances
      .filter((i) => members === null || members.some((m) => m.objectId === o.id && m.instanceId === i.id))
      .map((i) => ({ objectId: o.id, instanceId: i.id })));
    const [first, ...rest] = refs;
    set({ selectedObjectId: first?.objectId ?? null, selectedInstanceId: first?.instanceId ?? null, extraSelection: rest,
      ...(!first ? { gizmoMode: null } : {}) });
  },

  copySelected: async (cut = false) => {
    const { selectedObjectId, selectedInstanceId, extraSelection } = get();
    if (selectedObjectId === null || selectedInstanceId === null) return;
    const refs = [{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection];
    const plates = usePlatesStore.getState();
    const origin = plates.plates[plates.activePlateIndex]?.origin ?? [0, 0, 0];
    const { clipboard, clipboardOrigin } = get();
    // Set at once, so that a paste may follow while the engine is still copying.
    set({ clipboard: refs, clipboardOrigin: [...origin] as [number, number, number] });
    await edit('Cut objects', async () => {
      try {
        await (await getEngine()).call('copySelection', { instances: refs, cut });
      } catch (error) {
        set({ clipboard, clipboardOrigin });
        throw error;
      }
      if (!cut) return false;
      await get().refreshObjects();
    }, { keepSlice: !cut });
  },

  cutSelected: async () => get().copySelected(true),

  pasteClipboard: async () => {
    if (!get().clipboard.length) return;
    const plates = usePlatesStore.getState();
    const origin = plates.plates[plates.activePlateIndex]?.origin ?? [0, 0, 0];
    const copiedOrigin = get().clipboardOrigin;
    const offset = origin.map((value, index) => value - copiedOrigin[index] + (index < 2 ? PASTE_OFFSET_MM : 0));
    await edit(get().clipboard.length > 1 ? 'Paste objects' : 'Paste object', async () => {
      const result = await (await getEngine()).call('pasteSelection', { offset }) as { objectIds: number[] };
      const after = await get().refreshObjects();
      const [first, ...rest] = result.objectIds.flatMap((id) => after.find((o) => o.id === id)?.instances.map((i) => ({ objectId: id, instanceId: i.id })) ?? []);
      if (first) set({ selectedObjectId: first.objectId, selectedInstanceId: first.instanceId, extraSelection: rest });
    });
  },

  mirrorSelected: async (axis) => {
    const { selectedObjectId, selectedInstanceId, extraSelection } = get();
    if (selectedObjectId === null || selectedInstanceId === null) return;
    await edit(`Mirror ${'XYZ'[axis]}`, async () => {
      const engine = await getEngine();
      for (const { objectId, instanceId } of [{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection]) {
        await engine.call('mirrorInstance', { objectId, instanceId, axis });
      }
      await get().refreshObjects();
    });
  },

  deleteAll: async () => {
    // An edit on its way, such as a paste, may still add objects.
    await changesSettled();
    await get().deleteObjects(get().objects.map((o) => o.id));
  },

  setInstanceTransforms: async (entries) => {
    if (entries.length) await edit('Transform objects', () => applyTransforms(entries));
  },

  setMeasureActive: (active) => set({ measureActive: active, measurePoints: [], ...(active ? { explodeActive: false } : {}) }),
  setMeasurePoints: (points) => set({ measurePoints: points }),
  setExplodeActive: (active) => set({ explodeActive: active, ...(active ? { measureActive: false } : { explodeFactor: 0 }) }),
  setExplodeFactor: (factor) => set({ explodeFactor: factor }),

  setGizmoMode: (mode: GizmoMode) => {
    set({ gizmoMode: mode });
  },

  getMesh: async (objectId: number): Promise<MeshBufferData> => {
    const { meshCache } = get();
    if (meshCache.has(objectId)) {
      return meshCache.get(objectId)!;
    }

    const engine = await getEngine();
    let res: any;
    if (typeof (engine as any).getMesh === 'function') {
      res = await (engine as any).getMesh(objectId);
    } else {
      res = await engine.call('getMesh', { objectId });
    }

    let buffer: Uint8Array;
    if (res.buffer instanceof Uint8Array) {
      buffer = res.buffer;
    } else if (res.buffer instanceof ArrayBuffer) {
      buffer = new Uint8Array(res.buffer);
    } else if (typeof (engine as any).readFile === 'function') {
      buffer = (engine as any).readFile(res.path);
    } else {
      throw new Error('Unable to read binary mesh buffer from engine');
    }

    const parsed = parseMeshBuffer(buffer);
    if (res && res.volumes) {
      parsed.volumes = res.volumes;
    }
    if (get().meshCache === meshCache) {
      meshCache.set(objectId, parsed);
      set({ meshCache: new Map(meshCache) });
    }
    return parsed;
  },

  getViewerMesh: async (objectId) => {
    const cache = get().viewerMeshCache;
    if (cache.has(objectId)) return cache.get(objectId)!;
    const engine = await getEngine();
    const result = await engine.call('getMesh', { objectId, forViewer: true });
    if (!result.volumes?.every((volume: any) => Array.isArray(volume.offset) && Number.isInteger(volume.firstVertex))) {
      throw new Error('The browser engine worker did not forward the viewer mesh request');
    }
    const bytes = result.buffer instanceof Uint8Array ? result.buffer : await engine.readFile(result.path);
    const parsed = { ...parseMeshBuffer(bytes), volumes: result.volumes } as ViewerMeshData;
    if (get().viewerMeshCache === cache) cache.set(objectId, parsed);
    return parsed;
  },

  setVolumeTransform: async (objectId, volumeId, transform) => {
    await edit('Transform part', async () => {
      await (await getEngine()).call('setVolumeTransform', { objectId, volumeId, ...transform });
      await get().refreshObjects();
    });
  },

  setInstanceTransform: async (objectId, instanceId, transform) => {
    await edit('Transform object', () => applyTransforms([{ objectId, instanceId, ...transform }]));
  },

  moveSelection: async (delta: [number, number, number]) => {
    const { selectedObjectId, selectedInstanceId, extraSelection } = get();
    if (selectedObjectId === null || selectedInstanceId === null) return;
    const refs = [{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection];
    await edit('Transform objects', async () => {
      // Read once it is this move's turn: the one before it may still have been under way.
      const { objects } = get();
      const entries = refs.flatMap((r) => {
        const inst = objects.find((o) => o.id === r.objectId)?.instances.find((i) => i.id === r.instanceId);
        return inst ? [{ ...r, offset: [inst.offset[0] + delta[0], inst.offset[1] + delta[1], inst.offset[2] + delta[2]] as [number, number, number] }] : [];
      });
      if (!entries.length) return false;
      await applyTransforms(entries);
    });
  },

  rotateSelection: async (euler: [number, number, number]) => {
    const { selectedObjectId, selectedInstanceId } = get();
    if (selectedObjectId === null || selectedInstanceId === null) return;
    await get().setInstanceTransform(selectedObjectId, selectedInstanceId, { rotation: euler });
  },

  scaleSelection: async (scale: [number, number, number]) => {
    const { selectedObjectId, selectedInstanceId, extraSelection, isLoading } = get();
    if (isLoading || useHistoryStore.getState().isRestoring || useAppStore.getState().isSelectingPreset ||
        useAppStore.getState().isSlicing || useAppStore.getState().isModelLoading ||
        scale.some(v => !Number.isFinite(v) || v <= 0)) return;
    if (selectedObjectId === null || selectedInstanceId === null) return;
    if (!extraSelection.length) {
      await get().setInstanceTransform(selectedObjectId, selectedInstanceId, { scale });
      return;
    }
    set({ isLoading: true });
    try {
      await edit('Transform objects', async () => {
        const { objects } = get();
        const entries = await groupScaleEntries(objects,
          [{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection], scale, get().getMesh);
        // Reject a removal while meshes were being loaded.
        if (!entries.length || get().objects !== objects) return false;
        await applyTransforms(entries);
      });
    } finally { set({ isLoading: false }); }
  },

  deleteSelected: async () => {
    const { selectedObjectId, selectedInstanceId, extraSelection } = get();
    if (selectedObjectId === null || selectedInstanceId === null) return;
    await edit('Delete selected instances', async () => {
      await (await getEngine()).call('deleteInstances', {
        instances: [{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection]
      });
      await get().refreshObjects();
    });
  },

  deleteObject: (objectId: number) => get().deleteObjects([objectId]),

  mergeSelected: async () => {
    const { selectedObjectId, selectedInstanceId, extraSelection } = get();
    if (selectedObjectId === null || selectedInstanceId === null) return;
    const instances = [{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection];
    if (instances.length < 2) return;

    await edit('Merge to multipart object', async () => {
      const result: any = await (await getEngine()).call('mergeObjects', { instances });
      await get().refreshObjects();
      const objStore = (await import('../objectlist/objectListStore')).useObjectListStore.getState();
      await objStore.refreshTree();

      const mergedId = result?.objectId ?? result?.id;
      if (mergedId !== undefined) {
        const updated = get().objects.find((o) => o.id === mergedId);
        const newInstId = updated?.instances?.[0]?.id ?? null;
        get().selectObject(mergedId, newInstId);
        objStore.selectItem(mergedId, null);
      }
    });
  },

  convertVolumeType: async (objectId: number, volumeId: number, type: 'part' | 'negative' | 'modifier' | 'support_blocker' | 'support_enforcer') => {
    await edit('Change part type', async () => {
      await (await getEngine()).call('setVolumeType', { objectId, volumeId, type });
      await get().refreshObjects();
      const objStore = (await import('../objectlist/objectListStore')).useObjectListStore.getState();
      await objStore.refreshTree();
      objStore.selectItem(objectId, volumeId);
    });
  },

  duplicateSelected: async () => {
    const { selectedObjectId, selectedInstanceId, extraSelection } = get();
    if (selectedObjectId === null || selectedInstanceId === null) return;
    await get().duplicateRefs([{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection]);
  },

  duplicateRefs: async (refs) => {
    await edit(refs.length > 1 ? 'Duplicate instances' : 'Duplicate instance', async () => {
      const engine = await getEngine();
      for (const { objectId, instanceId } of refs) {
        await engine.call('duplicateInstance', { objectId, instanceId });
      }
      await get().refreshObjects();
    });
  },

  deleteObjects: async (objectIds) => {
    const ids = [...new Set(objectIds)];
    if (ids.length === 0) return;
    await edit(ids.length > 1 ? 'Delete objects' : 'Delete object', async () => {
      const engine = await getEngine();
      for (const objectId of ids) await engine.call('deleteObject', { objectId });
      await get().refreshObjects();
    });
  },

  arrange: async (useBed = false) => {
    set({ isLoading: true });
    try {
      await edit('Arrange objects', () => arrangeObjects(useBed));
    } finally {
      set({ isLoading: false });
    }
  }
}));

/** Arranges as part of another edit; `arrange` is an edit of its own. */
export async function arrangeObjects(useBed: boolean): Promise<void> {
  const engine = await getEngine();
  const { arrangeSettings: { spacing, allowRotations, plateScope }, lockedOrientations, refreshObjects } = usePlateStore.getState();
  const plates = usePlatesStore.getState();
  const targets = plateScope === 'current' ? [plates.activePlateIndex]
    : useBed ? (await plates.fetchPlates()).map((plate) => plate.index) : [undefined];
  for (const plateIndex of targets) {
    await engine.call('arrange', { useBed, ...(spacing !== null && { spacing }), allowRotations, lockedOrientations,
      ...(plateIndex !== undefined && { plateIndex }) });
  }
  await refreshObjects();
}

// Expose on window for easy headless / Playwright test access
if (typeof window !== 'undefined') {
  (window as any).__plateStore = usePlateStore;
}
