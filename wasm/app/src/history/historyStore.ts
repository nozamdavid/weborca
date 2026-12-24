/**
 * @file historyStore.ts
 * Zustand state store providing serialized Undo/Redo transaction management
 * for OrcaSlicer Web.
 */

import { create } from 'zustand';
import { getEngine, getConfig, selectPresets, setOptions } from '../engine/orcaEngine';
import { translate } from '../i18n';
import { cancelOpenEdit, changesSettled, inTurn, settleOpenEdit, startProject, trackChange } from '../store/changes';
import { usePlateStore } from '../plate/plateStore';
import { useObjectListStore } from '../objectlist/objectListStore';
import { NO_QUESTION, dropOtherDevice, findPresets, followPresets, optionKind, presetChoice, selectPresetsUnder, useAppStore, type PresetChoice } from '../store/appStore';
import { showToast } from '../shell/toastStore';
import { usePlatesStore } from '../plates/platesStore';
import type { PlateObject } from '../plate/types';
import type { InstanceRef } from '../plate/plateStore';
import type {
  EditOptions,
  HistoryInstanceSelection,
  HistorySnapshot,
  HistoryStoreState,
  HistorySelection,
  HistoryPlateState,
  HistorySettings
} from './types';

const MAX_SLOTS = 20;
const MAX_BYTES = 50 * 1024 * 1024; // 50 MB bound
let nextSnapshotSeq = 0;

// Set of available slot indices [0 .. MAX_SLOTS - 1] for MEMFS 3MF storage
const availableSlots = new Set<number>(Array.from({ length: MAX_SLOTS }, (_, i) => i));
// Failed truncations remain owned here and cannot be reused until cleanup succeeds.
const retiredSlots = new Set<number>();

function allocateSlot(): number {
  if (availableSlots.size > 0) {
    const slot = availableSlots.values().next().value as number;
    availableSlots.delete(slot);
    return slot;
  }
  throw new Error('No free history snapshot slot');
}

async function releaseSlot(slot: number | undefined, engine: Awaited<ReturnType<typeof getEngine>>): Promise<boolean> {
  if (slot === undefined || !Number.isInteger(slot) || slot < 0 || slot >= MAX_SLOTS) return true;
  availableSlots.delete(slot);
  retiredSlots.add(slot);

  // Remove references before truncation, including when only part of a cleanup succeeds.
  useHistoryStore.setState((state) => {
    const past = state.past.filter((snap) => snap.slotId !== slot);
    const future = state.future.filter((snap) => snap.slotId !== slot);
    const currentSnapshot = state.currentSnapshot?.slotId === slot ? null : state.currentSnapshot;
    const retained = [...past, ...future, ...(currentSnapshot ? [currentSnapshot] : [])];
    return {
      past, future, currentSnapshot,
      canUndo: past.length > 0,
      canRedo: future.length > 0,
      totalRetainedBytes: retained.reduce((sum, snap) => sum + (snap.byteSize || 1024), 0)
    };
  });
  try {
    // These are the only files history owns. Empty writes release MEMFS backing storage.
    await engine.writeFile(`/out/undo_slot_${slot}.3mf`, new Uint8Array());
  } catch (err) {
    console.warn(`[historyStore] Failed to release Undo slot ${slot}:`, err);
    return false;
  }
  retiredSlots.delete(slot);
  availableSlots.add(slot);
  return true;
}

async function releaseSnapshots(snapshots: Array<HistorySnapshot | null>): Promise<void> {
  const slots = new Set(retiredSlots);
  for (const snap of snapshots) if (snap?.slotId !== undefined) slots.add(snap.slotId);
  if (slots.size === 0) return;
  const engine = await getEngine();
  for (const slot of slots) await releaseSlot(slot, engine);
}

function estimateMeshBytes(): number {
  const meshCache = usePlateStore.getState().meshCache;
  let total = 0;
  for (const mesh of meshCache.values()) {
    if (mesh.positions) total += mesh.positions.byteLength;
    if (mesh.indices) total += mesh.indices.byteLength;
  }
  // Realistic estimation: compressed 3MF zip is ~45% of uncompressed buffers + zip overhead
  return Math.max(16 * 1024, Math.round(total * 0.45) + 32 * 1024);
}

// Single mutex lock ensuring serialized transaction boundary
let lockPromise = Promise.resolve<any>(undefined);

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = lockPromise.then(fn, fn);
  lockPromise = next.then(
    () => {},
    () => {}
  );
  return next;
}

/** Takes a turn after the text being typed has been settled in turns of its own, so that no other step holds it. */
function afterOpenEdit<T>(options: EditOptions | undefined, fn: () => Promise<T>): Promise<T> {
  const settled = options?.openEdit ? undefined : settleOpenEdit();
  return settled ? settled.then(() => withLock(fn)) : withLock(fn);
}

export function capturePlateState(): HistoryPlateState {
  const platesStore = usePlatesStore.getState();
  return {
    plates: platesStore.plates.map((p) => ({
      id: p.id,
      index: p.index,
      name: p.name,
      locked: !!p.locked,
      config: { ...p.config },
      filamentMaps: p.filamentMaps ? [...p.filamentMaps] : undefined
    })),
    activePlateIndex: platesStore.activePlateIndex
  };
}

export function captureSettings(): HistorySettings {
  const { selectedVendor, selectedPrinter, selectedProcess, selectedFilaments, selectedUserPresets, calibrationChanges, currentConfig } = useAppStore.getState();
  return { selection: { selectedVendor, selectedPrinter, selectedProcess, selectedFilaments }, selectedUserPresets, calibrationChanges, currentConfig };
}

/** Settings as of the last recorded step, for a calibration, which records its step after changing them. */
let recordedSettings: HistorySettings | null = null;

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a setting has a value for each filament, or names one of them by its number. */
const isOfFilaments = (key: string) => /^filament(_|$)|_filament(_id)?$/.test(key) || optionKind(key, useAppStore.getState().layout) === 'filament';

/**
 * The settings after undoing or redoing a step that changed settings itself. Only what the step changed moves from
 * `from` to `to`, and only where the user has not chosen another value since. `left` is `from` with the values of today,
 * so going back again ends here.
 *
 * What a step with another printer or number of filaments (`slots`) changed moves as a whole. With the number of
 * filaments, all that belongs to them moves along: a later value may be for a slot that means another filament there.
 */
function crossStep(active: HistorySettings, from: HistorySettings, to: HistorySettings, slots: boolean): { settings: HistorySettings; left: HistorySettings } {
  const printer = (settings: HistorySettings) => settings.selection.selectedPrinter;
  const switched = printer(from) !== printer(to);
  // The user has chosen a third printer since, so nothing is left of the switch.
  if (switched && printer(active) !== printer(from)) return { settings: active, left: from };

  const settings = structuredClone(active);
  const left = structuredClone(from);
  const put = (values: Record<string, any>, key: string, value: unknown) => {
    if (value === undefined) delete values[key];
    else values[key] = value;
  };
  for (const part of Object.keys(active) as Array<keyof HistorySettings>) {
    for (const key of new Set([active, from, to].flatMap(step => Object.keys(step[part])))) {
      const whole = slots && isOfFilaments(key);
      if (!whole && sameValue(from[part][key], to[part][key])) continue;
      if (whole || slots || switched || sameValue(active[part][key], from[part][key])) put(settings[part], key, to[part][key]);
      put(left[part], key, active[part][key]);
    }
  }
  return { settings, left };
}

function captureInstanceIdentities(objects: PlateObject[]): HistoryInstanceSelection[] {
  const { selectedObjectId, selectedInstanceId, extraSelection } = usePlateStore.getState();
  if (selectedObjectId === null || selectedInstanceId === null) return [];

  const seen = new Set<string>();
  const identities: HistoryInstanceSelection[] = [];
  for (const ref of [{ objectId: selectedObjectId, instanceId: selectedInstanceId }, ...extraSelection]) {
    const objectIndex = objects.findIndex((o) => o.id === ref.objectId);
    if (objectIndex < 0) continue;
    const obj = objects[objectIndex];
    const instanceIndex = obj.instances.findIndex((i) => i.id === ref.instanceId);
    if (instanceIndex < 0) continue;
    const key = `${objectIndex}:${instanceIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    identities.push({ objectName: obj.name, objectIndex, instanceIndex });
  }
  return identities;
}

export function captureSelection(objects: PlateObject[]): HistorySelection | null {
  const identities = captureInstanceIdentities(objects);
  if (identities.length === 0) return null;

  const primary = identities[0];
  const obj = objects[primary.objectIndex as number];
  const { selectedVolumeId, objects: tree } = useObjectListStore.getState();
  const volumes = tree.find(item => item.id === obj.id)?.volumes ?? [];
  const volumeIndex = selectedVolumeId === null ? -1 : volumes.findIndex(v => v.id === selectedVolumeId);

  return {
    objectName: primary.objectName,
    objectIndex: primary.objectIndex,
    instanceIndex: primary.instanceIndex,
    volumeId: selectedVolumeId ?? undefined,
    volumeIndex: volumeIndex >= 0 ? volumeIndex : undefined,
    instances: identities
  };
}

function resolveObjectIdentity(identity: HistoryInstanceSelection, objects: PlateObject[]): PlateObject | undefined {
  const index = identity.objectIndex;
  const indexed = typeof index === 'number' && Number.isInteger(index) && index >= 0 ? objects[index] : undefined;
  if (indexed && (identity.objectName === undefined || indexed.name === identity.objectName)) {
    return indexed;
  }
  return identity.objectName !== undefined
    ? objects.find((o) => o.name === identity.objectName)
    : undefined;
}

function resolveInstanceRefs(selection: HistorySelection, objects: PlateObject[]): InstanceRef[] {
  const identities = selection.instances?.length
    ? selection.instances
    : [{
        objectName: selection.objectName,
        objectIndex: selection.objectIndex,
        instanceIndex: selection.instanceIndex
      }];

  const seen = new Set<string>();
  const refs: InstanceRef[] = [];
  for (const identity of identities) {
    const obj = resolveObjectIdentity(identity, objects);
    const instanceIndex = identity.instanceIndex;
    if (!obj || typeof instanceIndex !== 'number' || !Number.isInteger(instanceIndex)) continue;
    const instance = obj.instances[instanceIndex];
    if (!instance) continue;
    const key = `${obj.id}:${instance.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ objectId: obj.id, instanceId: instance.id });
  }
  return refs;
}

function resolveVolumeId(selection: HistorySelection, objectId: number): number | null {
  const volumes = useObjectListStore.getState().objects.find(obj => obj.id === objectId)?.volumes ?? [];
  if (typeof selection.volumeIndex === 'number' && Number.isInteger(selection.volumeIndex)) {
    const volume = volumes[selection.volumeIndex];
    if (volume) return volume.id;
  }
  return typeof selection.volumeId === 'number'
    ? volumes.find(v => v.id === selection.volumeId)?.id ?? null
    : null;
}

export interface RestoredHistorySelection {
  primary: InstanceRef;
  extras: InstanceRef[];
  volumeId: number | null;
}

export function restoreSelectionSafely(snap: HistorySnapshot, objects: PlateObject[]): RestoredHistorySelection | null {
  const plateStore = usePlateStore.getState();
  const objStore = useObjectListStore.getState();
  const refs = snap.selection ? resolveInstanceRefs(snap.selection, objects) : [];

  if (refs.length === 0) {
    plateStore.selectObject(null, null);
    objStore.selectItem(null, null);
    return null;
  }

  const [primary, ...extras] = refs;
  plateStore.selectObject(primary.objectId, primary.instanceId);
  for (const extra of extras) plateStore.toggleSelect(extra.objectId, extra.instanceId);

  const volumeId = resolveVolumeId(snap.selection as HistorySelection, primary.objectId);
  objStore.selectItem(primary.objectId, volumeId);
  return { primary, extras, volumeId };
}

export const useHistoryStore = create<HistoryStoreState>((set, get) => ({
  past: [],
  future: [],
  currentSnapshot: null,
  isRestoring: false,
  outOfStep: false,
  settingsOutOfStep: false,
  canUndo: false,
  canRedo: false,
  maxSnapshots: MAX_SLOTS,
  maxBytes: MAX_BYTES,
  totalRetainedBytes: 0,

  initHistory: async () => {
    // Called for a new project: files that are still being read belong to the one before.
    startProject();
    return withLock(async () => {
      // Clear and release any prior slots
      const { past, future, currentSnapshot } = get();
      await releaseSnapshots([...past, ...future, currentSnapshot]);

      availableSlots.clear();
      for (let i = 0; i < MAX_SLOTS; i++) {
        if (!retiredSlots.has(i)) availableSlots.add(i);
      }

      // Capture the actual plates, not fabricated default state
      const plateState = capturePlateState();
      recordedSettings = captureSettings();

      const initialSnap: HistorySnapshot = {
        id: `snap_init_${Date.now()}`,
        description: 'Initial state',
        timestamp: Date.now(),
        isEmpty: true,
        byteSize: 1024,
        selection: null,
        modelFileName: null,
        plateState
      };

      set({
        past: [],
        future: [],
        currentSnapshot: initialSnap,
        isRestoring: false,
        outOfStep: false,
        canUndo: false,
        canRedo: false,
        totalRetainedBytes: 1024
      });
    });
  },

  edit: (description, change, options) => {
    if (!options?.keepSlice) useAppStore.getState().invalidateSlicePreview();
    return trackChange(afterOpenEdit(options, async () => {
      const before = options?.settingsBefore ?? captureSettings();
      const result = await change();
      // `record` has reported a failure itself, and the change was still made.
      if (result !== false) await record(description, before, options).catch(() => {});
      return result;
    }));
  },

  commitTransaction: async (description, options) => {
    if (get().isRestoring) return;
    if (!options?.keepSlice) useAppStore.getState().invalidateSlicePreview();
    await trackChange(afterOpenEdit(options, () => record(description, options?.settingsBefore ?? recordedSettings, options)));
  },

  undo: () => crossHistory(true),
  redo: () => crossHistory(false),

  clearHistory: () => {
    return withLock(async () => {
      const { past, future, currentSnapshot } = get();
      await releaseSnapshots([...past, ...future, currentSnapshot]);
      set({
        past: [],
        future: [],
        currentSnapshot: null,
        outOfStep: false,
        canUndo: false,
        canRedo: false,
        totalRetainedBytes: 0
      });
    });
  }
}));

/** Adds the plate as it is now as one undo step. `before` holds the settings from before that step. */
async function record(description: string, before: HistorySettings | null, options?: EditOptions): Promise<void> {
  const { currentSnapshot, past, future, maxSnapshots, maxBytes } = useHistoryStore.getState();
  const engine = await getEngine();
  if (typeof window !== 'undefined') {
    (window as any).__orcaEngine = engine;
  }
  const plateObjects = usePlateStore.getState().objects;
  const isEmpty = plateObjects.length === 0;

  // Reclaim discarded redo and the oldest history before writing a file.
  // A live snapshot's slot must never be reused while its metadata remains.
  for (const snap of future) await releaseSlot(snap.slotId, engine);
  const replaced = options?.replace ? currentSnapshot : null;
  const nextPast = currentSnapshot && !replaced ? [...past, currentSnapshot] : [...past];
  while (!isEmpty && availableSlots.size === 0 && nextPast.length > 0) {
    if (!await releaseSlot(nextPast.shift()?.slotId, engine)) break;
  }

  let slotId: number | undefined;
  let filePath: string | undefined;
  let calibration: unknown;
  let byteSize = 1024;

  if (!isEmpty) {
    try {
      slotId = allocateSlot();
      filePath = `/out/undo_slot_${slotId}.3mf`;
      // Undo snapshots use fast compression; explicit project exports keep the default.
      await engine.call('saveProject', { path: filePath, compressionLevel: 2 });
      // Engine builds from before 2026-12-23 do not know this call. After any other failure there may well be a calibration.
      calibration = await engine.call('getCalibration', {}).catch((err: any) => {
        if (!/unknown operation/i.test(err?.message ?? String(err))) throw err;
        return null;
      });
      byteSize = estimateMeshBytes();
    } catch (err: any) {
      console.warn('[historyStore] Failed to save project snapshot:', err);
      if (slotId !== undefined) {
        await releaseSlot(slotId, engine);
      }
      // Do not record an invalid snapshot without geometry file.
      // Maintain slot consistency: future slots were released so future must be cleared.
      if (replaced) nextPast.push(replaced);
      useHistoryStore.setState({
        past: nextPast,
        future: [],
        currentSnapshot: null,
        canUndo: nextPast.length > 0,
        canRedo: false,
        totalRetainedBytes: retainedBytes(nextPast)
      });
      // Some editing actions catch their own errors, so surface a failed
      // history write here as well as rejecting the transaction.
      useAppStore.setState({ engineError: `Could not save Undo snapshot: ${err instanceof Error ? err.message : String(err)}` });
      throw err;
    }
  }

  const after = captureSettings();
  // A calibration changes settings too, which shows in what it noted down.
  const changedSettings = before && (options?.settingsBefore || !sameValue(before.calibrationChanges, after.calibrationChanges));
  recordedSettings = after;

  const newSnapshot: HistorySnapshot = {
    id: `snap_${++nextSnapshotSeq}_${Date.now()}`,
    description,
    timestamp: Date.now(),
    isEmpty,
    filePath,
    slotId,
    byteSize,
    selection: captureSelection(plateObjects),
    modelFileName: useAppStore.getState().modelFile?.name || null,
    plateState: capturePlateState(),
    calibration: calibration ? { state: calibration, printer: after.selection.selectedPrinter } : undefined,
    ...(changedSettings && { settingsChange: { before, after,
      slots: before.selection.selectedFilaments.length !== after.selection.selectedFilaments.length } }),
    ...(replaced && { description: replaced.description, settingsChange: replaced.settingsChange })
  };

  // Enforce bounds by count & total bytes
  while ((nextPast.length >= maxSnapshots || retainedBytes([...nextPast, newSnapshot]) > maxBytes) && nextPast.length > 1) {
    await releaseSlot(nextPast.shift()?.slotId, engine);
  }

  useHistoryStore.setState({
    past: nextPast,
    future: [],
    currentSnapshot: newSnapshot,
    canUndo: nextPast.length > 0,
    canRedo: false,
    totalRetainedBytes: retainedBytes([...nextPast, newSnapshot])
  });
  await releaseSlot(replaced?.slotId, engine);
}

function retainedBytes(snapshots: HistorySnapshot[]): number {
  return snapshots.reduce((sum, snap) => sum + (snap.byteSize || 1024), 0);
}

/** Undo (`back`) or redo. The plate goes to the other step; the settings stay, except those the step changed itself. */
async function crossHistory(back: boolean): Promise<boolean> {
  const { isSlicing, isModelLoading } = useAppStore.getState();
  if (isSlicing || isModelLoading) return false;
  await cancelOpenEdit();
  await changesSettled();
  const { past, future, currentSnapshot } = useHistoryStore.getState();
  const target = back ? past[past.length - 1] : future[0];
  if (!target || useHistoryStore.getState().isRestoring || useAppStore.getState().isModelLoading) return false;

  useHistoryStore.setState({ isRestoring: true });
  useAppStore.getState().invalidateSlicePreview();
  useAppStore.setState(NO_QUESTION);

  return inTurn(() => withLock(async () => {
    let active: HistorySettings | undefined;
    const step = back ? currentSnapshot : target;
    const change = step?.settingsChange;
    try {
      const { usePreviewStore } = await import('../preview/previewStore');
      usePreviewStore.getState().resetGcodeAction();
      active = { ...captureSettings(), currentConfig: await getConfig() };
      const crossed = change && (back ? crossStep(active, change.after, change.before, change.slots) : crossStep(active, change.before, change.after, change.slots));
      await restoreSnapshot(target, crossed?.settings ?? active, !!crossed);
      if (crossed) step!.settingsChange = { ...change, [back ? 'after' : 'before']: crossed.left };
      if (useAppStore.getState().selectedPrinter !== active.selection.selectedPrinter) dropOtherDevice();
    } catch (err) {
      const problem = err instanceof Error ? err.message : String(err);
      console.error(`[historyStore] Failed to ${back ? 'undo' : 'redo'}:`, err);
      await returnToCurrentStep(active, !!change);
      useHistoryStore.setState({ isRestoring: false });
      useAppStore.setState({ engineError: back ? translate('Undo failed: {{problem}}', { problem }) : translate('Redo failed: {{problem}}', { problem }) });
      return false;
    }

    const nextPast = back ? past.slice(0, -1) : currentSnapshot ? [...past, currentSnapshot] : past;
    const nextFuture = !back ? future.slice(1) : currentSnapshot ? [currentSnapshot, ...future] : future;
    recordedSettings = captureSettings();
    useHistoryStore.setState({
      past: nextPast,
      future: nextFuture,
      currentSnapshot: target,
      isRestoring: false,
      outOfStep: false,
      canUndo: nextPast.length > 0,
      canRedo: nextFuture.length > 0,
      totalRetainedBytes: retainedBytes([...nextPast, target, ...nextFuture])
    });
    return true;
  }));
}

export async function restorePlatesOnEmptyCanvas(engine: any, plateState?: HistoryPlateState): Promise<void> {
  const targetPlates = plateState?.plates && plateState.plates.length > 0
    ? plateState.plates
    : [{ index: 0, name: 'Plate 1', locked: false, config: {} }];
  const targetActiveIndex = plateState?.activePlateIndex ?? 0;

  try {
    // 1. Add temporary plate so we can delete all prior plates down to 1
    // (PlateOps throws if deleting the only plate).
    await engine.call('addPlate', { name: '__history_tmp__' });

    let platesRaw: any = await engine.call('listPlates', {});
    let currentCount = Array.isArray(platesRaw) ? platesRaw.length : 1;

    // Delete all older plates
    while (currentCount > 1) {
      await engine.call('deletePlate', { plateIndex: 0, deleteObjects: false });
      currentCount--;
    }

    // Pauses and custom G-code belong to the project that was just emptied.
    await engine.call('clearLayerEvents', { allPlates: true });

    // Now plate 0 is fresh. Configure it with targetPlates[0]
    const p0 = targetPlates[0];
    await engine.call('setPlateConfig', {
      plateIndex: 0,
      name: p0.name,
      locked: !!p0.locked,
      config: p0.config || {}
    });

    // Add any remaining target plates
    for (let i = 1; i < targetPlates.length; i++) {
      const p = targetPlates[i];
      await engine.call('addPlate', {
        name: p.name,
        config: p.config || {}
      });
      if (p.locked) {
        await engine.call('setPlateConfig', {
          plateIndex: i,
          locked: true
        });
      }
    }

    await usePlatesStore.getState().fetchPlates();
    usePlatesStore.getState().setActivePlate(Math.min(targetActiveIndex, targetPlates.length - 1));
  } catch (err) {
    throw err;
  }
}

/** The names in the engine's list of selected filaments, for example `"Generic PLA @System";"Generic PETG @System"`. */
function filamentNames(list: string): string[] {
  return (list.match(/"(?:\\.|[^"\\])*"|[^;"]+/g) ?? [])
    .map(name => name.startsWith('"') ? name.slice(1, -1).replace(/\\(.)/g, '$1') : name);
}

/**
 * Selects the presets and sets every value that differs from them. The values include those of saved presets, so a
 * preset renamed or deleted since still prints the same; it is shown under the name of the preset it was based on.
 */
async function applySettings(settings: HistorySettings, changed: boolean): Promise<void> {
  const { selection, selectedUserPresets, calibrationChanges, currentConfig: config } = settings;
  const printer = config.printer_settings_id;
  const process = config.print_settings_id;
  const filaments = filamentNames(config.filament_settings_id);
  if (!changed) {
    await selectPresets({ printer, process, filaments });
    const selected = await getConfig();
    await setOptions(Object.fromEntries(Object.entries(config).filter(([key, value]) => value !== selected[key])));
    useAppStore.setState({ currentConfig: await getConfig() });
    return;
  }

  const { userPresets, activeFilamentSlot, ...now } = useAppStore.getState();
  const { selectedPrinter, selectedProcess, selectedFilaments } = selection;
  // The user's presets as they are now, the others by the names the engine has for them.
  const saved = followPresets({
    printer: { name: selectedPrinter, user: selectedUserPresets.printer }, process: { name: selectedProcess, user: selectedUserPresets.process },
    filaments: selectedFilaments.map((name: string, slot: number) => ({ name, user: selectedUserPresets.filaments[slot] }))
  }, userPresets);
  const current = (kind: 'printer' | 'process' | 'filament', preset: PresetChoice, name: string) => preset.user ? presetChoice(kind, preset.name) : { name };
  const presets = {
    printer: current('printer', saved.printer, printer), process: current('process', saved.process, process),
    filaments: saved.filaments.map((preset, slot) => current('filament', preset, filaments[slot]))
  };
  // Another printer or process can have been chosen since the step, which does not offer all of its filaments.
  const fitting = await findPresets(presets.printer, { process: presets.process.name, filaments: presets.filaments.map(({ name }) => name) });
  const isInUse = ({ name }: PresetChoice) => presets.printer.name === now.selectedPrinter && now.selectedFilaments.includes(name);
  const replaced = [...presets.filaments.keys()].filter(slot =>
    !isInUse(presets.filaments[slot]) && fitting.filaments[slot].name !== presets.filaments[slot].name);
  // The same filament for this printer is not a loss.
  const names = replaced.map(slot => presets.filaments[slot].name).filter(name => fitting.replaced.includes(name));
  for (const slot of replaced) presets.filaments[slot] = fitting.filaments[slot];
  // The edits are what differs from the presets as they are now, so choosing another preset later keeps them.
  await selectPresetsUnder(config, presets,
    { calibrationChanges, activeFilamentSlot: Math.min(activeFilamentSlot, selectedFilaments.length - 1) }, replaced);
  if (names.length) showToast(translate('Not carried over, because it does not exist any more or does not fit this printer: {{names}}',
    { names: [...new Set(names)].join(', ') }));
}

export const OUT_OF_STEP = 'The last change failed halfway. Open your project again.';

/** Whether the engine has the project and the settings that are on screen. */
export function isInStep(): boolean {
  const { outOfStep, settingsOutOfStep } = useHistoryStore.getState();
  return !outOfStep && !settingsOutOfStep;
}

/** Saving, backups, exporting and sending must not write a project other than the one on screen. */
export function assertInStep(): void {
  if (!isInStep()) throw new Error(translate(OUT_OF_STEP));
}

/** For a failure that left the engine halfway. When it cannot go back either, slicing, saving, exporting and sending are blocked. */
export async function returnToCurrentStep(settings: HistorySettings | undefined, changed: boolean): Promise<void> {
  const { currentSnapshot } = useHistoryStore.getState();
  const wentBack = !!settings && !!currentSnapshot && await restoreSnapshot(currentSnapshot, settings, changed).then(() => true, () => false);
  useHistoryStore.setState({ outOfStep: !wentBack });
}

/** Puts a recorded plate back, with `settings`. `changed` when these are other settings than the active ones. */
export async function restoreSnapshot(snap: HistorySnapshot, settings: HistorySettings, changed: boolean): Promise<void> {
  const engine = await getEngine();

  // Clear mesh cache in plate store since C++ object IDs will be re-assigned
  usePlateStore.setState({ meshCache: new Map() });

  if (snap.isEmpty) {
    for (const { id } of await engine.listObjects()) await engine.deleteObject(id);

    usePlateStore.setState({ objects: [], selectedObjectId: null, selectedInstanceId: null });
    useObjectListStore.setState({ objects: [], selectedObjectId: null, selectedVolumeId: null });
    useAppStore.setState({ modelFile: null, modelObjects: null });

    // Empty projects have no 3MF geometry, so restore their captured metadata.
    await restorePlatesOnEmptyCanvas(engine, snap.plateState);
  } else {
    await engine.call('openProject', { path: snap.filePath });
    // Opening a project ends a calibration. On the bed of another printer it would print nothing.
    if (snap.calibration?.printer === settings.selection.selectedPrinter) {
      await engine.call('setCalibration', { calibration: snap.calibration!.state });
    }
    // The place of the prime tower belongs to the plate, unless that was recorded on another bed.
    const { wipe_tower_x, wipe_tower_y, printable_area } = await getConfig();
    if (printable_area === settings.currentConfig.printable_area) {
      settings = { ...settings, currentConfig: { ...settings.currentConfig, wipe_tower_x, wipe_tower_y } };
    }
  }
  await applySettings(settings, changed);
  const refreshedObjects = await reloadProject(snap.plateState?.plates.map(({ id }) => id));

  // Restore activePlateIndex if captured
  if (snap.plateState?.activePlateIndex !== undefined) {
    usePlatesStore.getState().setActivePlate(snap.plateState.activePlateIndex);
  }

  // Update appStore modelFile if restored
  if (!snap.isEmpty) {
    if (snap.modelFileName) {
      useAppStore.setState({
        modelFile: { name: snap.modelFileName, size: snap.byteSize }
      });
    }
  }

  // Safe selection restoration
  restoreSelectionSafely(snap, refreshedObjects);
}

/**
 * Reads the objects, the object list and the plates from the engine, after it has loaded another project. When one of
 * them fails, its store keeps what it showed before. That is not what would be sliced, so this throws.
 */
export async function reloadProject(plateIds?: number[]): Promise<PlateObject[]> {
  await usePlateStore.getState().refreshObjects();
  await useObjectListStore.getState().refreshTree();
  await usePlatesStore.getState().fetchPlates(plateIds);
  const { objects } = usePlateStore.getState();
  const tree = useObjectListStore.getState();
  const problem = tree.error ?? usePlatesStore.getState().error;
  if (problem || !sameValue(objects.map(({ id }) => id), tree.objects.map(({ id }) => id))) {
    throw new Error(problem ?? 'The objects could not be read');
  }
  return objects;
}

// Global debug exposure for tests
if (typeof window !== 'undefined') {
  (window as any).__historyStore = useHistoryStore;
}
