import type { AppState } from '../store/appStore';
import { compatibleUserPresets } from './compatiblePresets';
import { effectivePreset } from './effectivePreset';
import { shownPlaces, type PresetEdits } from './presetEdits';
import type { PresetKind, UserPreset, ConflictStrategy, PresetBundle, ImportBundleResult } from './types';
import {
  loadUserPresets,
  saveUserPreset,
  deleteUserPreset,
  duplicateUserPreset,
  renameUserPreset,
  mergeUserPresets,
  PresetDeletedError
} from './presetStorage';
import {
  exportPresetBundle,
  resolvePresetBundleImport
} from './presetBundle';
import { getEngine } from '../engine/orcaEngine';
import {
  parsePresetsFromUniversalInput,
  exportDesktopPrinterBundle,
  exportDesktopFilamentBundle,
  exportDesktopPresetsZip
} from './presetArchive';
import { withoutCalibration } from '../calibration/calibrationChanges';
import { assertInStep } from '../history';
import { translate } from '../i18n';
import { showToast } from '../shell/toastStore';

type StoreGet = () => AppState;
type StoreSet = (
  partial: AppState | Partial<AppState> | ((state: AppState) => AppState | Partial<AppState>),
  replace?: any
) => void;

/**
 * What was changed in the selected preset of a kind or filament slot since it was selected, except by the calibration on
 * the plate: its settings are for its own model.
 */
async function pendingEdits(app: AppState, kind: PresetKind, slot: number, system: string, saved: Record<string, string> = {}): Promise<PresetEdits> {
  const { presetConfig, configDefs, calibrationChanges } = app;
  const { processOverrides, filamentOverrides, printerOverrides, currentConfig } = withoutCalibration(app);
  const engine = await getEngine();
  const values = await engine.call('getPresetConfig', { kind, name: system }) as Record<string, string>;
  let keys: string[], config = currentConfig, baseline = presetConfig;
  if (kind === 'filament') {
    config = baseline = await engine.call('getConfig', { filamentIndex: slot }) as Record<string, string>;
    const option = async (key: string, source = {}) => (await engine.call('getOption', { key, filamentIndex: slot, ...source })).value;
    // The override map also contains project-wide flushing settings and edits
    // from other slots. Use the engine's filament keys to save only this slot.
    keys = [];
    for (const key of Object.keys(filamentOverrides)) {
      if (!(key in config)) continue;
      const value = await option(key, key in calibrationChanges ? { serializedValue: currentConfig[key] } : {});
      if (value === await option(key, { serializedValue: presetConfig[key] })) continue;
      if (key in calibrationChanges) config[key] = value;
      keys.push(key);
    }
  } else {
    // The overrides of a user preset hold what it and its parents saved as well. An opened project adds settings that belong to no preset.
    keys = Object.keys(kind === 'process' ? processOverrides : printerOverrides).filter((key) => key in values && config[key] !== baseline[key]);
  }
  return {
    values: Object.fromEntries(keys.map((key) => [key, config[key]])),
    // A filament slot has one value of a setting, so there is nothing to compare within it.
    before: kind === 'filament' ? {} : presetConfig,
    system: { preset: system, values },
    shown: shownPlaces(kind, values, saved, baseline, keys, configDefs),
    types: configDefs
  };
}

/** A preset that another tab deleted leaves the list here as well. */
export async function adoptDeletion(get: StoreGet, error: unknown): Promise<void> {
  if (error instanceof PresetDeletedError) await get().applyUserPresets(await loadUserPresets());
}

export async function saveCurrentUserPresetHelper(
  get: StoreGet,
  set: StoreSet,
  kind: PresetKind,
  name: string
): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) {
    const msg = 'Preset name cannot be empty';
    set({ engineError: msg });
    throw new Error(msg);
  }

  const { processes, filaments, printers, selectedPrinter, selectedProcess, selectedFilament, userPresets, selectedUserPresets } = get();

  const systemList = kind === 'process' ? processes : kind === 'filament' ? filaments : printers;
  if (systemList.some((s) => s.name === trimmed)) {
    const msg = `System presets are immutable. Cannot use name '${trimmed}'`;
    set({ engineError: msg });
    throw new Error(msg);
  }

  const slot = kind === 'filament' ? get().activeFilamentSlot || 0 : 0;
  const selected = kind === 'filament' ? selectedUserPresets.filaments[slot] : selectedUserPresets[kind];
  const preset = selected && userPresets.find((p) => p.id === selected.id);
  const overwrite = preset?.name === trimmed;
  if (!overwrite && userPresets.some((u) => u.kind === kind && u.name === trimmed)) {
    const msg = `Preset '${trimmed}' already exists`;
    set({ engineError: msg });
    throw new Error(msg);
  }

  try {
    // The engine can have a value that nobody sees after a change that failed halfway.
    assertInStep();
    const selectedName = kind === 'process' ? selectedProcess : kind === 'printer' ? selectedPrinter : get().selectedFilaments[slot] || selectedFilament;
    const system = selected?.system ?? selectedName;
    const edits = await pendingEdits(get(), kind, slot, system, selected?.values);
    const updated = !preset ? await saveUserPreset({ name: trimmed, kind, inherits: system, values: {} }, edits)
      : overwrite ? await saveUserPreset(preset, edits) : await duplicateUserPreset(preset, trimmed, edits);
    await get().applyUserPresets(updated);
    set({ engineError: null });
    // Another tab may have renamed it.
    const saved = updated.find((p) => overwrite ? p.id === preset.id : p.kind === kind && p.name === trimmed)!;
    await get().selectUserPreset(kind, saved.name, slot, true);
    set({ savePresetDialogTarget: null });
  } catch (err: any) {
    await adoptDeletion(get, err);
    // Its settings are now edits of the system preset, so a new name still works.
    if (err instanceof PresetDeletedError && !overwrite) return saveCurrentUserPresetHelper(get, set, kind, name);
    const msg = err instanceof PresetDeletedError
      ? translate("'{{name}}' was deleted in another tab. Your settings are kept. Save them under a new name.", { name: trimmed })
      : `Failed to save preset '${trimmed}': ${err.message || String(err)}`;
    set({ engineError: msg });
    throw err instanceof PresetDeletedError ? new Error(msg) : err;
  }
}

export async function duplicateUserPresetHelper(
  get: StoreGet,
  set: StoreSet,
  kind: PresetKind,
  sourceName: string,
  newName: string
): Promise<void> {
  const trimmed = newName.trim();
  if (!trimmed) {
    const msg = 'Preset name cannot be empty';
    set({ engineError: msg });
    throw new Error(msg);
  }
  if (trimmed === sourceName) {
    const msg = 'Copying requires a distinct name';
    set({ engineError: msg });
    throw new Error(msg);
  }

  const {
    processes,
    filaments,
    printers,
    userPresets,
    selectedProcess,
    selectedPrinter
  } = get();

  const systemList = kind === 'process' ? processes : kind === 'filament' ? filaments : printers;
  if (systemList.some((s) => s.name === trimmed)) {
    const msg = `System presets are immutable. Cannot use name '${trimmed}'`;
    set({ engineError: msg });
    throw new Error(msg);
  }

  if (userPresets.some((u) => u.kind === kind && u.name === trimmed)) {
    const msg = `Preset '${trimmed}' already exists`;
    set({ engineError: msg });
    throw new Error(msg);
  }

  const { activeFilamentSlot, selectedFilaments } = get();
  const sourceSlot = selectedFilaments[activeFilamentSlot] === sourceName
    ? activeFilamentSlot : selectedFilaments.indexOf(sourceName);
  if (kind === 'filament' ? sourceSlot >= 0 : sourceName === (kind === 'process' ? selectedProcess : selectedPrinter)) {
    // A copy of a selected preset has its unsaved edits. Saving already finds
    // those of this kind, or of one filament slot.
    if (kind === 'filament') set({ activeFilamentSlot: sourceSlot });
    await saveCurrentUserPresetHelper(get, set, kind, trimmed);
    return;
  }

  try {
    const source = userPresets.find((u) => u.kind === kind && u.name === sourceName);
    if (!source && !systemList.some((s) => s.name === sourceName)) throw new PresetDeletedError(sourceName);
    await get().applyUserPresets(source ? await duplicateUserPreset(source, trimmed)
      : await saveUserPreset({ name: trimmed, kind, inherits: sourceName, values: {} }));
    set({ engineError: null });
    if (kind !== 'printer' && !(await compatibleUserPresets(kind, get())).includes(trimmed)) {
      showToast(translate("'{{name}}' was created. It does not fit the selected printer, so it was not selected.", { name: trimmed }));
      return;
    }
    await get().selectUserPreset(kind, trimmed, kind === 'filament' ? activeFilamentSlot : undefined);
  } catch (err: any) {
    await adoptDeletion(get, err);
    const msg = `Failed to duplicate preset '${sourceName}': ${err.message || String(err)}`;
    set({ engineError: msg });
    throw err;
  }
}

export async function deleteUserPresetHelper(
  get: StoreGet,
  set: StoreSet,
  kind: PresetKind,
  name: string
): Promise<void> {
  const { userPresets, selectedUserPresets } = get();
  const existing = userPresets.find((u) => u.kind === kind && u.name === name);
  if (!existing) {
    const msg = `Cannot delete immutable system preset '${name}'`;
    set({ engineError: msg });
    throw new Error(msg);
  }

  try {
    const updated = await deleteUserPreset(existing);
    await get().applyUserPresets(updated);
    set({ engineError: null });

    // Where it was selected its parent takes its place, by the name that has now.
    const slots = (kind === 'filament' ? selectedUserPresets.filaments : [selectedUserPresets[kind]])
      .flatMap((selected, slot) => selected?.id === existing.id ? [slot] : []);
    const parent = userPresets.find((p) => p.kind === kind && p.name === existing.inherits);
    const userParent = parent && updated.find((p) => p.id === parent.id);
    const { preset: system } = effectivePreset(kind, name, userPresets);
    const { processes, filaments, printers } = get();
    const systemList = kind === 'process' ? processes : kind === 'filament' ? filaments : printers;
    const target = systemList.find((p) => p.name === system)?.name || systemList[0]?.name;
    for (const slot of slots) {
      if (userParent) await get().selectUserPreset(kind, userParent.name, slot);
      else if (!target) break;
      else if (kind === 'process') await get().chooseProcess(target);
      else if (kind === 'filament') await get().chooseFilament(target, slot);
      else await get().choosePrinter(target);
    }
  } catch (err: any) {
    await adoptDeletion(get, err);
    const msg = `Failed to delete preset '${name}': ${err.message || String(err)}`;
    set({ engineError: msg });
    throw err;
  }
}

export async function renameUserPresetHelper(
  get: StoreGet,
  set: StoreSet,
  kind: PresetKind,
  oldName: string,
  newName: string
): Promise<void> {
  const trimmed = newName.trim();
  if (!trimmed) {
    const msg = 'Preset name cannot be empty';
    set({ engineError: msg });
    throw new Error(msg);
  }
  if (trimmed === oldName) return;

  const { processes, filaments, printers, userPresets } = get();
  const systemList = kind === 'process' ? processes : kind === 'filament' ? filaments : printers;
  if (systemList.some((s) => s.name === trimmed)) {
    const msg = `System presets are immutable. Cannot use name '${trimmed}'`;
    set({ engineError: msg });
    throw new Error(msg);
  }

  if (userPresets.some((u) => u.kind === kind && u.name === trimmed)) {
    const msg = `Preset '${trimmed}' already exists`;
    set({ engineError: msg });
    throw new Error(msg);
  }

  const oldItem = userPresets.find((u) => u.kind === kind && u.name === oldName);
  if (!oldItem) {
    const msg = `Cannot rename non-existent or system preset '${oldName}'`;
    set({ engineError: msg });
    throw new Error(msg);
  }

  try {
    await get().applyUserPresets(await renameUserPreset(oldItem, trimmed));
    set({ engineError: null });
  } catch (err: any) {
    await adoptDeletion(get, err);
    const msg = `Failed to rename preset '${oldName}': ${err.message || String(err)}`;
    set({ engineError: msg });
    throw err;
  }
}

export async function importUserPresetsHelper(
  get: StoreGet,
  set: StoreSet,
  bundleInput: unknown,
  strategy: ConflictStrategy = 'overwrite'
): Promise<ImportBundleResult> {
  let bundleToResolve: PresetBundle;

  try {
    const parsed = await parsePresetsFromUniversalInput(bundleInput);
    if (parsed.kind === 'web-bundle') {
      bundleToResolve = parsed.bundle;
    } else {
      bundleToResolve = {
        format: 'orcaslicer-web-preset-bundle',
        version: 1,
        exportedAt: new Date().toISOString(),
        presets: parsed.presets
      };
    }
  } catch (err: any) {
    const errorMsg = err.message || String(err);
    set({ engineError: errorMsg });
    throw err;
  }

  const { processes, filaments, printers } = get();
  const systemPresetNames = {
    process: processes.map((p) => p.name),
    filament: filaments.map((f) => f.name),
    printer: printers.map((p) => p.name)
  };

  try {
    const result = await mergeUserPresets(stored => resolvePresetBundleImport(bundleToResolve, stored, systemPresetNames, strategy));
    await get().applyUserPresets(result.allPresets);
    set({ engineError: null });
    return result;
  } catch (err: any) {
    const msg = `Failed to import preset bundle: ${err.message || String(err)}`;
    set({ engineError: msg });
    throw err;
  }
}

export function exportUserPresetsHelper(
  get: StoreGet,
  kinds?: PresetKind[],
  description?: string
): PresetBundle {
  const { userPresets } = get();
  return exportPresetBundle(userPresets, { kinds, description });
}

export async function exportDesktopArchiveHelper(
  get: StoreGet,
  archiveType: 'printer' | 'filament' | 'all' = 'all',
  targetName?: string
): Promise<Uint8Array> {
  const { userPresets, selectedPrinter, selectedFilament } = get();

  if (archiveType === 'printer') {
    const name = targetName || selectedPrinter;
    const printerPreset = userPresets.find((p) => p.kind === 'printer' && p.name === name);
    if (!printerPreset) throw new Error(`"${name}" is not a user printer preset`);

    // A filament that is limited to some processes fits the printer as well.
    const anyProcess = { compatible_prints: '', compatible_prints_condition: '' };
    const printer = { selectedPrinter: name, printerOverrides: effectivePreset('printer', name, userPresets).values,
      userPresets: userPresets.map((p) => p.kind === 'filament' ? { ...p, values: { ...p.values, ...anyProcess } } : p) };
    return exportDesktopPrinterBundle(printerPreset, userPresets, {
      filament: await compatibleUserPresets('filament', printer),
      process: await compatibleUserPresets('process', printer)
    });
  }

  if (archiveType === 'filament') {
    const name = targetName || selectedFilament;
    const filPreset = userPresets.find((p) => p.kind === 'filament' && p.name === name);
    if (!filPreset) throw new Error(`"${name}" is not a user filament preset`);
    return exportDesktopFilamentBundle(filPreset);
  }

  return exportDesktopPresetsZip(userPresets);
}
