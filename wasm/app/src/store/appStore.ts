import { isNoRuleFix } from '../engine/ruleFixes';
import type { EngineLoadProgress } from '../engine/orcaEngine';
import { usePrinterConnectionStore } from '../printers/connectionStore';
import { fittingPresets, normalizePersistedOptions, presetNames, type FittingPresets } from '../presets/compatiblePresets';
import { findSystemProfileVendor, systemProfiles } from '../presets/systemProfiles';
import { loadPrinterCatalog, usePrinterCatalog } from '../presets/printerCatalog';
import { assertInStep, captureSettings, reloadProject, returnToCurrentStep, useHistoryStore, type EditOptions } from '../history';
import { importTarget, targetPlateIndex, usePlatesStore } from '../plates/platesStore';
import { afterChanges, cancelOpenEdit, changesSettled, currentProject, inTurn, isCurrentProject, setFollowUp, settleOpenEdit, startProject, trackChange, useChanges, type ImportTarget } from './changes';
import { showToast } from '../shell/toastStore';
import { translate } from '../i18n';
import { storeRecentFile } from '../shell/recentFiles';
import { clearExportGcodeCache } from '../shell/gcodeThumbnails';
import { strFromU8, unzipSync } from 'fflate';
import { losesFlushVolumes, updateFlushVolumes } from '../flush/flushVolume';
import { withoutCalibration, withoutKind, withoutSlot } from '../calibration/calibrationChanges';
import { modifiedSettings } from '../settings/modifiedSettings';
// Invalidation of a superseded in-flight G-code import must be synchronous at the
// new import's initiation, before its file is being read.
import { cancelPendingPreviewLoad, usePreviewStore, dropRetainedPreviewPrepared } from '../preview/previewStore';
/**
 * @file appStore.ts
 * Zustand state store for OrcaSlicer Web.
 */

import { create } from 'zustand';
import type { PlateObject } from '../plate/types';
import {
  getEngine,
  disposeEngine,
  onEngineLoadProgress,
  loadVendors,
  listPresets,
  selectPresets,
  getConfig,
  getConfigDef,
  getPresetConfig,
  evaluateRules,
  setOptions,
  setOption,
  getOption,
  resetOptions,
  addModel
} from '../engine/orcaEngine';
import type {
  PresetItem,
  VendorInfo,
  ModelObjectInfo,
  SliceResult,
  ConfigOptionDef,
  FieldState,
  RuleFix,
  StepImportOptions,
} from '../engine/types';
import type { SettingsLayout, SettingsMode } from '../settings/types';
import type { SlicedPackage } from '../shell/slicedPackage';
import type { UserPreset, PresetKind, ConflictStrategy, PresetBundle, ImportBundleResult } from '../presets/types';
import { loadUserPresets, rebaseUserPreset } from '../presets/presetStorage';
import { correctLists, listItems, listText } from '../orcaCloud/codec';
import { effectivePreset, presetDescendsFrom } from '../presets/effectivePreset';
import { maximumFilamentSlots, minimumFilamentSlots, surplusFilamentSlots } from './filamentSlots';
import { readImportedFilamentColours } from './importedFilaments';

import {
  adoptDeletion,
  saveCurrentUserPresetHelper,
  duplicateUserPresetHelper,
  deleteUserPresetHelper,
  renameUserPresetHelper,
  importUserPresetsHelper,
  exportUserPresetsHelper,
  exportDesktopArchiveHelper
} from '../presets/presetActions';

export function pendingOptionKey(kind: 'print' | 'filament' | 'printer', key: string, filamentIndex?: number, layoutIndex?: number): string {
  return `${kind}:${key}:${filamentIndex ?? ''}:${layoutIndex ?? ''}`;
}

let optionRequestId = 0;
let startupGeneration = 0;
/** What was asked for until now is not carried over to the next start: a waiting printer pick ends, and `report` drops the rest. */
export function stopAppStartup(): void {
  startupGeneration++;
  cancelPrinterPick();
  disposeEngine();
  useAppStore.setState({ isEngineReady: false, isEngineInitializing: false });
}

/** A user preset at the time it was selected: the system preset under it and the values it adds to that, with those of its user parents. */
export interface SelectedUserPreset { id: string; system: string; values: Record<string, string> }

export interface AppState {
  // Cross-origin isolation
  isIsolated: boolean;

  // Engine lifecycle
  isEngineInitializing: boolean;
  isEngineReady: boolean;
  engineLoad: EngineLoadProgress;
  engineError: string | null;
  setEngineError: (error: string | null) => void;

  // Presets & vendors
  vendors: VendorInfo[];
  selectedVendor: string;
  printers: PresetItem[];
  selectedPrinter: string;
  processes: PresetItem[];
  selectedProcess: string;
  filaments: PresetItem[];
  selectedFilament: string;
  selectedFilaments: string[];
  /** How many slots the engine gives the printer at least, which goes by the system preset. */
  minimumSlots: number;
  isSelectingPreset: boolean;

  // Model state
  modelFile: { name: string; size: number } | null;
  modelObjects: ModelObjectInfo[] | null;
  isModelLoading: boolean;

  // Slicing state
  isSlicing: boolean;
  slicePercent: number;
  sliceStatusText: string;
  sliceResult: SliceResult | null;
  /** Counts the changes that made earlier slices stale. */
  sliceRevision: number;
  sessionRecovery: 'idle' | 'restoring' | 'restored' | 'cached';
  gcodeUrl: string | null;
  abortController: AbortController | null;

  // Settings layout & config
  layout: SettingsLayout | null;
  configDefs: Record<string, ConfigOptionDef>;
  presetConfig: Record<string, string>;
  currentConfig: Record<string, string>;
  /** Requested UI values awaiting the engine; excluded from slicing and persistence. */
  pendingOptions: Record<string, { value: string; requestId: number }>;

  // Per-kind overrides (kept separate so changing filament doesn't drop process edits)
  processOverrides: Record<string, string>;
  filamentOverrides: Record<string, string>;
  printerOverrides: Record<string, string>;
  /**
   * What the calibration on the plate changed: each setting before it and as it set it, lists by entry. Null is an entry
   * that belongs to another preset now.
   */
  calibrationChanges: Record<string, { before: string[]; set: (string | null)[]; edited: boolean }>;

  // User presets
  userPresets: UserPreset[];
  /** The user presets behind the selection. They stay as they were selected until the next one, whatever happens to the list. */
  selectedUserPresets: { printer?: SelectedUserPreset; process?: SelectedUserPreset; filaments: (SelectedUserPreset | undefined)[] };

  // Settings UI state
  settingsMode: SettingsMode;
  setSettingsMode: (mode: SettingsMode) => void;
  activePrintPage: string;
  setActivePrintPage: (page: string) => void;
  activePrinterPage: string;
  setActivePrinterPage: (page: string) => void;
  activeFilamentPage: string;
  setActiveFilamentPage: (page: string) => void;

  // Rules & Fixes
  rulesState: {
    fields: Record<string, FieldState>;
    fixes: RuleFix[];
    messages: string[];
  };
  pendingFixes: RuleFix[] | null;
  pendingFixReason: string | null;
  pendingFixTriggerKey: string | null;

  // Dialogs
  activeDialog: 'printer' | 'filament' | null;
  activeFilamentSlot: number;
  openDialog: (dialog: 'printer' | 'filament', slotIndex?: number) => void;
  closeDialog: () => void;

  savePresetDialogTarget: { kind: PresetKind; baseName: string } | null;
  openSavePresetDialog: (kind: PresetKind, slotIndex?: number) => void;
  closeSavePresetDialog: () => void;
  managePresetsDialogTarget: { kind: PresetKind; initialAction?: 'manage' | 'duplicate' | 'rename'; targetPresetName?: string } | null;
  openManagePresetsDialog: (kind: PresetKind, initialAction?: 'manage' | 'duplicate' | 'rename', targetPresetName?: string) => void;
  closeManagePresetsDialog: () => void;

  // Search
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  highlightedKey: string | null;
  jumpToOption: (key: string) => void;

  // Core Actions
  initApp: () => Promise<void>;
  chooseVendor: (vendor: string) => Promise<void>;
  choosePrinter: (printer: string) => Promise<void>;
  chooseProcess: (process: string) => Promise<void>;
  chooseFilament: (filament: string, slotIndex?: number) => Promise<void>;
  addFilamentSlot: (presetName?: string) => Promise<void>;
  removeFilamentSlot: (slotIndex?: number) => Promise<void>;
  setSlotColor: (slotIndex: number, color: string) => Promise<void>;
  stepImportState: { file: File; target: ImportTarget; onComplete?: () => void } | null;
  setStepImportState: (state: AppState['stepImportState']) => void;
  /** Without a `target` the file goes to the project and plate that are open now. */
  requestImportFile: (file: File, target?: ImportTarget) => Promise<void>;
  /** `name` is for the first object; without it, objects are called what the file calls them. */
  importModelFile: (file: File, options?: StepImportOptions, inArchive?: boolean, context?: { source?: 'builtin-handy'; name?: string; target?: ImportTarget }) => Promise<void>;
  openProjectFile: (file: File) => Promise<boolean>;
  saveProjectFile: (fileName?: string) => Promise<Uint8Array | null>;
  /** `source` is the package the G-code comes from. `approved`: the user has agreed to close the open project. */
  openGcodeFile: (file: File, source?: SlicedPackage, approved?: boolean) => Promise<void>;
  startSlice: () => Promise<void>;
  cancelSlice: () => void;
  invalidateSlicePreview: () => void;
  /** Shows the plate's own finished slice, or none. */
  showPlateResult: (plateIndex: number) => void;

  // Settings Actions
  applyOptionChange: (key: string, value: string, explicitKind?: 'print' | 'filament' | 'printer', layoutIndex?: number, filamentSlot?: number | null) => Promise<void>;
  resetOption: (key: string, kind?: 'print' | 'filament' | 'printer', layoutIndex?: number, everySlot?: boolean) => Promise<void>;
  applyFixes: (branch: 'yes' | 'no') => Promise<void>;
  closeFixesDialog: () => void;

  // User Preset Actions
  /** `saved`: the preset was just saved from the settings in use, so it is selected without another look at whether it fits. */
  selectUserPreset: (kind: PresetKind, name: string, slotIndex?: number, saved?: boolean) => Promise<void>;
  /** The only way a new list gets into the store. Selected presets keep what they had; one that is gone becomes edits of the system preset under it. */
  applyUserPresets: (list: UserPreset[]) => Promise<void>;
  importPresetBundleAction: (bundleData: unknown, strategy?: ConflictStrategy) => Promise<ImportBundleResult>;
  exportPresetBundleAction: (kinds?: PresetKind[], description?: string) => PresetBundle;
  exportDesktopArchiveAction: (archiveType?: 'printer' | 'filament' | 'all', targetName?: string) => Promise<Uint8Array>;
  saveCurrentUserPreset: (kind: PresetKind, name: string) => Promise<void>;
  deleteUserPresetAction: (kind: PresetKind, name: string) => Promise<void>;
  renameUserPresetAction: (kind: PresetKind, oldName: string, newName: string) => Promise<void>;
  duplicateUserPresetAction: (kind: PresetKind, sourceName: string, newName: string) => Promise<void>;
}

/** A preset to select. A user preset comes with what it holds now; later changes of the list do not reach a selected one. */
export interface PresetChoice { name: string; user?: SelectedUserPreset }
export interface PresetChoices { printer: PresetChoice; process: PresetChoice; filaments: PresetChoice[] }

export function presetChoice(kind: PresetKind, name: string, userPresets = useAppStore.getState().userPresets): PresetChoice {
  const preset = userPresets.find(p => p.kind === kind && p.name === name);
  if (!preset) return { name };
  const { preset: system, values } = effectivePreset(kind, name, userPresets);
  return { name, user: { id: preset.id ?? '', system, values } };
}

/** The preset the engine selects for it. */
const systemPreset = ({ name, user }: PresetChoice) => user?.system ?? name;
const systemPresets = ({ printer, process, filaments }: PresetChoices) =>
  ({ printer: systemPreset(printer), process: systemPreset(process), filaments: filaments.map(systemPreset) });

/** What is selected now. */
export function selectedPresets({ selectedPrinter, selectedProcess, selectedFilaments, selectedUserPresets: users } = useAppStore.getState()): PresetChoices {
  return { printer: { name: selectedPrinter, user: users.printer }, process: { name: selectedProcess, user: users.process },
    filaments: selectedFilaments.map((name, slot) => ({ name, user: users.filaments[slot] })) };
}

/** The store's fields for a selection. */
export function selectionFields({ printer, process, filaments }: PresetChoices) {
  const selectedFilaments = filaments.map(({ name }) => name);
  return { selectedPrinter: printer.name, selectedProcess: process.name, selectedFilaments, selectedFilament: selectedFilaments[0],
    selectedUserPresets: { printer: printer.user, process: process.user, filaments: filaments.map(({ user }) => user) } };
}

/** A user preset in another version of the list, where it may have another name. */
const findAgain = (kind: PresetKind, { id, name }: { id?: string; name: string }, userPresets: UserPreset[]) =>
  userPresets.find(p => p.kind === kind && (id ? p.id === id : p.name === name));

/** What a name stands for in a later list of user presets: the same preset, or the nearest one above it that is still there. */
function successor(kind: PresetKind, name: string, before: UserPreset[], now: UserPreset[]): string {
  const old = before.find(p => p.kind === kind && p.name === name);
  return old ? findAgain(kind, old, now)?.name ?? successor(kind, old.inherits, before.filter(p => p !== old), now) : name;
}

const GONE = 'Not carried over, because it does not exist any more or does not fit this printer: {{names}}';
const DOES_NOT_FIT = 'Not carried over, because it does not fit this process: {{names}}';
const showLeftOut = (text: string, names: string[]) => { if (names.length) showToast(translate(text, { names: [...new Set(names)].join(', ') })); };

/** The user presets of a selection by the names they have now. One that is gone gives way to the system preset under it. */
export function followPresets({ printer, process, filaments }: PresetChoices, userPresets: UserPreset[]): PresetChoices {
  const follow = (kind: PresetKind) => ({ name, user }: PresetChoice): PresetChoice => {
    if (!user) return { name };
    const now = findAgain(kind, { id: user.id, name }, userPresets);
    return now ? { name: now.name, user: { ...user, id: now.id ?? '' } } : { name: user.system };
  };
  return { printer: follow('printer')(printer), process: follow('process')(process), filaments: filaments.map(follow('filament')) };
}

/** The name the engine has for a system preset, which may have been renamed. Undefined when it knows none. */
async function canonicalPresetName(kind: PresetKind, name: string): Promise<string | undefined> {
  try {
    const result = await (await getEngine()).call('resolvePreset', { kind, name }) as { name: string };
    return result.name;
  } catch { return undefined; }
}

function profileHasName(profile: { name: string; renamed_from?: string | string[] }, name: string): boolean {
  return profile.name === name || (Array.isArray(profile.renamed_from)
    ? profile.renamed_from.includes(name) : profile.renamed_from === name);
}

/** Rename metadata only locates a bundle; native collections resolve the name after loading. */
async function findPresetVendor(directory: 'machine' | 'process' | 'filament', name: string, vendors: string[], preferred?: string): Promise<string | undefined> {
  const exact = await findSystemProfileVendor(directory, name, vendors, preferred);
  if (exact) return exact;
  for (const vendor of vendors) {
    const profiles = await systemProfiles(vendor, directory).catch(() => []);
    if (profiles.some(profile => profileHasName(profile, name))) return vendor;
  }
  return undefined;
}

/** Settings of the project rather than of a preset: they stay when presets change and are never saved in one. */
export const PROJECT_KEYS = ['flush_volumes_matrix', 'flush_multiplier', 'flush_multiplier_fast', 'prime_volume_mode', 'wipe_tower_x', 'wipe_tower_y', 'curr_bed_type', 'notes'];

/**
 * Puts the project's own settings back after `after` was selected, fitted to its slots and nozzles. On another bed the
 * prime tower starts anew, and another printer model has its own plate type. `kept[i]` is the earlier index of slot i,
 * or undefined when it holds another filament now. Returns the resulting settings.
 */
async function keepProjectSettings(before: Record<string, string>, after: Record<string, string>, kept?: (number | undefined)[]): Promise<Record<string, string>> {
  const project = Object.fromEntries(PROJECT_KEYS.map(key => [key, before[key] ?? after[key]]));
  if (before.printable_area !== after.printable_area) {
    // The engine still has the places on the bed before, one for each plate.
    const { configDefs } = useAppStore.getState();
    for (const key of ['wipe_tower_x', 'wipe_tower_y']) project[key] = after[key]?.split(',').map(place => configDefs[key]?.default ?? place).join(',');
  }
  if (before.printer_model !== after.printer_model) project.curr_bed_type = after.curr_bed_type;
  const [oldNozzles, nozzles] = [before, after].map(config => config.nozzle_diameter?.split(',').length ?? 0);
  if (oldNozzles !== nozzles) {
    for (const key of ['flush_multiplier', 'flush_multiplier_fast']) {
      const [values, own] = [before, after].map(config => config[key]?.split(',') ?? []);
      if (own.length) project[key] = Array.from({ length: nozzles }, (_, nozzle) => values[nozzle] ?? own[nozzle] ?? '1').join(',');
    }
  }
  project.flush_volumes_matrix = after.filament_colour?.includes(';')
    ? updateFlushVolumes(before, after, kept).join(',') : after.flush_volumes_matrix;
  const changed = Object.entries(project).filter(([key, value]) => value !== after[key]);
  if (!changed.length) return after;
  await setOptions(Object.fromEntries(changed));
  return getConfig();
}

type OptionKind = 'print' | 'filament' | 'printer';

/** The settings tab an option is on. */
export function optionKind(key: string, layout: SettingsLayout | null): OptionKind | undefined {
  if (key === 'filament_colour') return 'filament';
  return layout?.tabs.find(tab => tab.pages.some(page => page.groups.some(group =>
    group.lines.some(line => line.key === key || line.options?.includes(key)))))?.id;
}

/**
 * What a user preset and its user parents set. Like desktop, this ignores settings that belong to another kind of
 * preset: they would change that one and look like an edit.
 */
async function savedValues(kind: 'process' | 'printer', user?: SelectedUserPreset): Promise<Record<string, string>> {
  if (!user) return {};
  const own = kind === 'process' ? 'print' : 'printer';
  const values = await normalizePersistedOptions(user.values, { kind, name: user.system });
  const { layout } = useAppStore.getState();
  return Object.fromEntries(Object.entries(values).filter(([key]) => (optionKind(key, layout) ?? own) === own && !PROJECT_KEYS.includes(key)));
}

/** The filaments as the engine's composer takes them: the saved values of each go to its own slot. */
const filamentSlots = (filaments: PresetChoice[]) => filaments.map(choice => ({ preset: systemPreset(choice), values: choice.user?.values ?? {} }));

type EditMaps = Pick<AppState, 'processOverrides' | 'filamentOverrides' | 'printerOverrides'>;
const editMap = { print: 'processOverrides', filament: 'filamentOverrides', printer: 'printerOverrides' } as const;

/** Whether an option is a list of numbers, such as one for each filament or nozzle. */
export const isNumberList = (def?: ConfigOptionDef) => /^(floats|ints|percents|bools|enums|floatsOrPercents)$/.test(def?.type ?? '');

/** The edits with `keys` recorded, each with the preset it belongs to. */
export function recordEdits(state: AppState, keys: string[], config: Record<string, string>): EditMaps {
  const maps: EditMaps = { processOverrides: { ...state.processOverrides }, filamentOverrides: { ...state.filamentOverrides },
    printerOverrides: { ...state.printerOverrides } };
  for (const key of keys) maps[editMap[optionKind(key, state.layout) ?? 'print']][key] = config[key];
  return maps;
}

/**
 * Leaves out the edits of `keys` that are back at the preset's value. A value that a user preset saved stays one: the
 * engine has only the system preset under it.
 */
export function dropUnchanged(state: AppState, edits: EditMaps, keys: string[], config: Record<string, string>): void {
  for (const key of keys) {
    const kind = optionKind(key, state.layout) ?? 'print';
    const saved = kind === 'filament' ? undefined : state.selectedUserPresets[kind === 'print' ? 'process' : kind];
    if (saved?.values[key] === undefined && config[key] === state.presetConfig[key]) delete edits[editMap[kind]][key];
  }
}

/** Everything in the store that choosing presets changes. */
const SELECTION = ['selectedVendor', 'printers', 'selectedPrinter', 'processes', 'selectedProcess', 'filaments', 'selectedFilament',
  'selectedFilaments', 'activeFilamentSlot', 'selectedUserPresets', 'processOverrides', 'filamentOverrides', 'printerOverrides',
  'calibrationChanges', 'presetConfig', 'currentConfig', 'rulesState', 'minimumSlots'] as const satisfies (keyof AppState)[];

/**
 * Remembers the selected presets and all settings. The returned function puts them back after a failed change, here and
 * in the engine. When the engine refuses, nothing can be sliced or sent until a selection works again.
 */
function rememberSelection(): () => Promise<void> {
  const state = useAppStore.getState();
  const generation = startupGeneration;
  const selection = Object.fromEntries(SELECTION.map(key => [key, state[key]])) as Pick<AppState, typeof SELECTION[number]>;
  return async () => {
    if (generation !== startupGeneration) return;
    if (state.selectedPrinter && state.selectedProcess) {
      try {
        await selectPresets(systemPresets(selectedPresets(state)));
        const native = await getConfig();
        const changed = Object.entries(state.currentConfig).filter(([key, value]) => value !== native[key]);
        if (changed.length) await setOptions(Object.fromEntries(changed));
      } catch (err) {
        if (generation !== startupGeneration) return;
        console.error('[presets] The engine did not take the earlier selection back:', err);
        useHistoryStore.setState({ settingsOutOfStep: true });
      }
    }
    useAppStore.setState(selection);
    // The plates can have been read while the other printer was selected.
    followBed();
  };
}

/** Runs a change of the selection. When it fails, everything is as it was before. */
async function orRestore<T>(change: () => Promise<T>): Promise<T> {
  const restore = rememberSelection();
  try {
    return await change();
  } catch (err) {
    await restore();
    throw err;
  }
}
/** The same in its turn (`inTurn`). */
export const select = <T>(change: () => Promise<T>): Promise<T> => inTurn(() => orRestore(change));

/**
 * After a failed edit: takes over what the engine has now, as an edit can have worked before its answer got lost. When
 * that cannot be read either, nothing can be sliced or sent until a selection works again.
 */
async function showEngineSettings(): Promise<void> {
  const generation = startupGeneration;
  const config = await getConfig().catch(err => {
    console.error('[settings] The settings of the engine could not be read:', err);
  });
  if (generation !== startupGeneration) return;
  if (!config) {
    useHistoryStore.setState({ settingsOutOfStep: true });
    return;
  }
  const { currentConfig } = useAppStore.getState();
  const changed = Object.keys(config).filter(key => config[key] !== currentConfig[key]);
  if (changed.length) useAppStore.setState(state => ({ currentConfig: config, ...recordEdits(state, changed.filter(key => !PROJECT_KEYS.includes(key)), config) }));
}

/**
 * Runs an action of the store in its turn. A problem is shown instead of thrown, after which `failed` runs. When the
 * app is started again meanwhile, an action that still waits does not begin, and a failure means nothing any more.
 */
function report(problem: string, action: () => Promise<unknown>, failed?: () => Promise<void>): Promise<void> {
  const generation = startupGeneration;
  return inTurn(async () => {
    if (generation !== startupGeneration) return;
    useAppStore.setState({ engineError: null });
    try {
      await action();
    } catch (err) {
      if (generation !== startupGeneration) return;
      useAppStore.setState({ engineError: `${problem}: ${err instanceof Error ? err.message : String(err)}` });
      await failed?.();
    }
  });
}

/** Selected presets with their settings: the presets' own with the saved ones of the user's, and the edits. `system` is the engine's printer. */
type Selection = EditMaps & { presets: PresetChoices; system: string; presetConfig: Record<string, string>; minimumSlots: number };

/** Selects presets in the engine, with the saved values of the user's. The store does not have them yet. */
async function selectInEngine({ printer, process, filaments }: PresetChoices): Promise<Selection> {
  const selected = await selectPresets(systemPresets({ printer, process, filaments }));
  // A tool changer has a slot for each of its nozzles.
  const slots = selected.filaments?.map((name, slot) => filaments[slot] ?? { name }) ?? filaments;
  const processOverrides = await savedValues('process', process.user);
  const printerOverrides = await savedValues('printer', printer.user);
  const filamentValues = slots.some(({ user }) => user && Object.keys(user.values).length)
    ? await (await getEngine()).call('mergeFilamentPresets', { slots: filamentSlots(slots) }) as Record<string, string> : {};
  const values = { ...filamentValues, ...processOverrides, ...printerOverrides };
  if (Object.keys(values).length) await setOptions(values);
  const system = selected.printer ?? systemPreset(printer);
  return { presets: { printer, process, filaments: slots }, system,
    minimumSlots: minimumFilamentSlots(await getPresetConfig('printer', system)),
    processOverrides, filamentOverrides: {}, printerOverrides, presetConfig: await getConfig() };
}

/** Takes a selection over into the store in one step, with what the engine offers for it. */
async function commitSelection({ presets, system, ...settings }: Selection, currentConfig: Record<string, string>, more: Partial<AppState>): Promise<void> {
  const activeFilamentSlot = Math.min(more.activeFilamentSlot ?? useAppStore.getState().activeFilamentSlot, presets.filaments.length - 1);
  const [printers, processes, filaments] = await Promise.all([listPresets('printer', { compatibleOnly: false }),
    listPresets('process', { compatibleOnly: true }), listPresets('filament', { compatibleOnly: true })]);
  const { fields = {}, fixes = [], messages = [] } = await evaluateRules({ kind: 'print', filamentIndex: activeFilamentSlot });
  useAppStore.setState({
    ...settings, ...selectionFields(presets), currentConfig, rulesState: { fields, fixes, messages }, engineError: null,
    // The place of the prime tower is the project's. The engine still names the one in the file that was opened.
    presetConfig: { ...settings.presetConfig, wipe_tower_x: currentConfig.wipe_tower_x, wipe_tower_y: currentConfig.wipe_tower_y },
    printers, ...(processes.length > 0 && { processes }), ...(filaments.length > 0 && { filaments }),
    // The bundle it was loaded from. An unknown brand stays unknown.
    selectedVendor: printers.find(p => p.name === system)?.bundle ?? '',
    ...more, activeFilamentSlot
  });
  if (useHistoryStore.getState().settingsOutOfStep) useHistoryStore.setState({ settingsOutOfStep: false });
}

/** A change that is not saved in a preset, of a filament setting for one slot. */
interface Edit { tab: OptionKind; key: string; value: string; slot?: number; label?: string }

/** The settings that differ from their presets. */
const editedSettings = (state: AppState): Pick<Edit, 'tab' | 'key'>[] => (Object.entries(editMap) as [OptionKind, keyof EditMaps][]).flatMap(([tab, map]) =>
  Object.keys(state[map]).filter(key => key !== 'filament_colour' && state.currentConfig[key] !== state.presetConfig[key]).map(key => ({ tab, key })));

/** The changes of `settings`, of filament settings slot by slot. */
async function listEdits({ currentConfig, presetConfig, selectedFilaments, configDefs }: AppState, settings: Omit<Edit, 'value'>[]): Promise<Edit[]> {
  const edits: Edit[] = [];
  const inSlot = async (config: Record<string, string>, key: string, slot: number) => {
    const values = isNumberList(configDefs[key]) ? config[key]?.split(',') : undefined;
    return values?.length === selectedFilaments.length ? values[slot]
      : (await getOption({ key, filamentIndex: slot, serializedValue: config[key] })).value;
  };
  for (const { tab, key, label } of settings) {
    if (tab !== 'filament') { edits.push({ tab, key, label, value: currentConfig[key] }); continue; }
    for (const slot of selectedFilaments.keys()) {
      const value = await inSlot(currentConfig, key, slot);
      if (value !== await inSlot(presetConfig, key, slot)) edits.push({ tab, key, label, value, slot });
    }
  }
  return edits;
}

/** A selection in full. */
interface Setup {
  presets: PresetChoices;
  edits: Edit[];
  /** The colour of each slot; without one it is the preset's. */
  colors: (string | undefined)[];
  /** The settings whose project values stay, and which of their slots hold the same filament (see `keepProjectSettings`). */
  project: Record<string, string>;
  kept?: (number | undefined)[];
}

/** Selects presets with the edits on top. When that fails, the engine is for the caller to put back. */
async function applySetup({ presets, edits, colors, project, kept }: Setup, more: Partial<AppState> = {}): Promise<void> {
  const selection = await selectInEngine(presets);
  const { presetConfig } = selection;
  const { configDefs } = useAppStore.getState();
  const slots = selection.presets.filaments.length;
  const options: Record<string, string> = {};
  for (const { tab, key, value, slot } of edits) {
    const own = isNumberList(configDefs[key]) ? (options[key] ?? presetConfig[key])?.split(',') : undefined;
    if (slot !== undefined) {
      if (own?.length === slots) options[key] = own.map((other, i) => i === slot ? value : other).join(',');
      else await setOption({ key, value, filamentIndex: slot });
    } else {
      // Printers with several nozzles have a process value for each.
      const values = value.split(',');
      options[key] = tab === 'print' && own ? own.map((_, i) => values[i] ?? values[0]).join(',') : value;
    }
  }
  const colour = presetConfig.filament_colour?.split(';').map((own, slot) => colors[slot] || own).join(';');
  if (colour !== presetConfig.filament_colour) options.filament_colour = colour;
  if (Object.keys(options).length) await setOptions(options);

  const currentConfig = await keepProjectSettings(project, await getConfig(), kept);
  const maps: EditMaps = { processOverrides: { ...selection.processOverrides }, filamentOverrides: {}, printerOverrides: { ...selection.printerOverrides } };
  for (const { tab, key } of edits) maps[editMap[tab]][key] = currentConfig[key];
  if ('filament_colour' in options) maps.filamentOverrides.filament_colour = currentConfig.filament_colour;
  await commitSelection({ ...selection, ...maps }, currentConfig, more);
}

/** Selects other presets for the same printer. The colours stay, and the edits that `keep` accepts. */
async function changePresets(change: Partial<PresetChoices>, keep: (edit: Edit) => boolean, more?: Partial<AppState>, colors?: (string | undefined)[]): Promise<void> {
  const state = useAppStore.getState();
  const edits = (await listEdits(state, editedSettings(state))).filter(keep);
  await applySetup({ presets: { ...selectedPresets(state), ...change }, edits, project: state.currentConfig,
    colors: colors ?? (state.currentConfig.filament_colour ?? '').split(';') }, more);
}

/**
 * Selects a process, or other `filaments`, and keeps the edits that `keep` accepts. A filament that does not fit gives way
 * with its own edits, as when the printer changes.
 */
async function changeProcess(process: PresetChoice, keep: (edit: Edit) => boolean, calibrationChanges: AppState['calibrationChanges'], filaments?: PresetChoice[]): Promise<void> {
  const state = useAppStore.getState();
  const { printer, filaments: selected } = selectedPresets(state);
  const { filaments: fitting, replaced } = await findPresets(printer, { process, filaments: filaments ?? selected }, state.userPresets, state.printerOverrides);
  const gone = fitting.flatMap(({ name }, slot) => presetAlias(name) === presetAlias(selected[slot].name) ? [] : [slot]);
  for (const slot of gone) calibrationChanges = withoutKind({ ...state, calibrationChanges }, 'filament', slot);
  await changePresets({ process, filaments: fitting }, edit => keep(edit) && !gone.includes(edit.slot!), { calibrationChanges });
  showLeftOut(filaments ? GONE : DOES_NOT_FIT, replaced);
}

/**
 * Selects another process, or another filament for a slot. Its edits start anew, and what a calibration changed there
 * ends. A preset just `saved` has the edits, but what the calibration on the plate changed is not in it and stays.
 */
async function selectProcess(process?: PresetChoice, saved?: boolean): Promise<void> {
  if (!process) return;
  const state = useAppStore.getState();
  const calibrationChanges = saved ? state.calibrationChanges : withoutKind(state, 'print');
  await orRestore(() => changeProcess(process, ({ tab, key }) => tab !== 'print' || key in calibrationChanges, calibrationChanges));
}
async function selectFilament(filament: PresetChoice | undefined, slot: number, saved?: boolean): Promise<void> {
  if (!filament) return;
  const state = useAppStore.getState();
  const count = state.selectedFilaments.length;
  if (slot >= count && count >= maximumFilamentSlots(state.currentConfig)) return;
  const calibrationChanges = saved ? state.calibrationChanges : withoutKind(state, 'filament', slot);
  await orRestore(() => {
    const { filaments } = selectedPresets();
    filaments[Math.min(slot, filaments.length)] = filament;
    return changePresets({ filaments }, edit => edit.tab !== 'filament' || edit.slot !== slot || !!saved && edit.key in calibrationChanges, { calibrationChanges });
  });
}

/**
 * Takes filament slots away, one after the other. Parts that used one print with the first slot, and the slots after it
 * get another number.
 */
async function removeSlots(slots: number[]): Promise<void> {
  for (const removed of slots) {
    const state = useAppStore.getState();
    const { processOverrides, printerOverrides, filamentOverrides, currentConfig, activeFilamentSlot: active } = state;
    const selected = selectedPresets(state);
    const count = selected.filaments.length;
    const presets = { ...selected, filaments: selected.filaments.filter((_, slot) => slot !== removed) };
    const activeFilamentSlot = Math.min(active > removed ? active - 1 : active, count - 2);

    const overrides = { ...processOverrides, ...printerOverrides, ...filamentOverrides };
    // Imported maps/colors may exist only in native project settings.
    for (const key of ['filament_map', 'filament_volume_map', 'filament_nozzle_map', 'filament_colour']) {
      if (!(key in overrides) && currentConfig[key] !== undefined) overrides[key] = currentConfig[key];
    }
    // Fitted to the remaining slots below.
    for (const key of PROJECT_KEYS) delete overrides[key];
    // Imported assignments can outlive changes to the number of slots.
    for (const key of ['filament_map', 'filament_volume_map', 'filament_nozzle_map']) {
      if (!overrides[key]) continue;
      const values = overrides[key].split(',');
      const fallback = key === 'filament_map' ? '1' : '0';
      overrides[key] = Array.from({ length: count }, (_, index) => values[index] ?? fallback).join(',');
    }
    // Native stages selection, typed vectors, model painting and plate maps
    // together. A validation/remap failure leaves the current project intact.
    const result = await (await getEngine()).call('removeFilamentSlot', {
      filamentIndex: removed, activeFilamentIndex: activeFilamentSlot, selection: systemPresets(presets), slots: filamentSlots(presets.filaments),
      baselineOverrides: { ...await savedValues('printer', presets.printer.user), ...await savedValues('process', presets.process.user) }, overrides
    }) as { baseline: Record<string, string>; config: Record<string, string>; overrides: Record<string, string>; rules: AppState['rulesState'] };
    const edits: EditMaps = { processOverrides: {}, filamentOverrides: {}, printerOverrides: {} };
    for (const [key, value] of Object.entries(result.overrides)) {
      const map = key in filamentOverrides || key === 'filament_colour' ? 'filamentOverrides' : key in printerOverrides ? 'printerOverrides' : 'processOverrides';
      edits[map][key] = value;
    }
    useAppStore.setState({
      ...selectionFields(presets), ...edits, activeFilamentSlot, calibrationChanges: withoutSlot(state, removed),
      presetConfig: result.baseline,
      currentConfig: await keepProjectSettings(currentConfig, result.config, presets.filaments.map((_, i) => i < removed ? i : i + 1)),
      rulesState: { fields: result.rules.fields || {}, fixes: result.rules.fixes || [], messages: result.rules.messages || [] }
    });
  }
  // Parts and plates that used the slot, or a later one, have another number now.
  await (await import('../plate/plateStore')).usePlateStore.getState().refreshObjects(true);
  await (await import('../objectlist/objectListStore')).useObjectListStore.getState().refreshTree();
}

/** A user's printer can have more nozzles than the preset under it, which is the one the engine goes by. */
async function addMissingSlots(): Promise<void> {
  const { currentConfig, selectedFilaments } = useAppStore.getState();
  const missing = minimumFilamentSlots(currentConfig) - selectedFilaments.length;
  if (missing <= 0) return;
  const { filaments } = selectedPresets();
  await changePresets({ filaments: [...filaments, ...Array<PresetChoice>(missing).fill(filaments[filaments.length - 1])] }, () => true);
}

/** Takes the slots away that the printer has no nozzle for, and those over `wanted`. Returns them for `showRemovedSlots`. */
async function removeSurplusSlots(wanted?: number): Promise<number[]> {
  const { currentConfig, selectedFilaments, minimumSlots } = useAppStore.getState();
  const surplus = surplusFilamentSlots(currentConfig, selectedFilaments.length, minimumSlots, wanted);
  if (surplus.length) await removeSlots(surplus);
  return surplus;
}

const showRemovedSlots = (surplus: number[]) => {
  if (surplus.length) showToast(translate('Removed filaments: {{slots}}. Parts that used them print with filament 1 now.',
    { slots: surplus.map(slot => slot + 1).reverse().join(', ') }));
};

/**
 * Holds the process or filament that the user picks, as other changes can come first. In the turn of the pick the result
 * finds that preset again, under the name it has then. It is undefined, and the user is told, when the preset is gone or
 * does not fit the printer and process of then.
 */
function holdPreset(kind: 'process' | 'filament', name: string, saved?: boolean): () => Promise<PresetChoice | undefined> {
  const picked = useAppStore.getState().userPresets.find(p => p.kind === kind && p.name === name);
  return async () => {
    if (!name) return undefined;
    const app = useAppStore.getState();
    const now = picked && findAgain(kind, picked, app.userPresets);
    if (picked && !now) { showLeftOut(GONE, [name]); return undefined; }
    const choice = now ? presetChoice(kind, now.name) : { name };
    const system = systemPreset(choice);
    if (choice.user && !await loadBrandOf(kind, system)) throw new Error(missingBase(system));
    if (saved && now) return choice;
    const { printer, process } = selectedPresets(app);
    const fitting = await fittingChoices(kind, [choice], printer, app.printerOverrides, process, app.processOverrides);
    if (choice.user ? fitting.user.length : fitting.system.includes(await canonicalPresetName(kind, system) ?? system)) return choice;
    // A damaged preset fits nothing. That is an error with a reason of its own.
    if (choice.user) await normalizePersistedOptions(choice.user.values);
    showLeftOut(kind === 'process' ? GONE : DOES_NOT_FIT, [choice.name]);
    return undefined;
  };
}

/** Values for filament slots where there are more slots now. The others have the presets' own (`own`). */
function fitSlots(value: string, own: string, slots: number, type?: string): string {
  if (!type?.endsWith('s')) return value;
  const [values, ownValues] = [value, own].map(list => type === 'strings' ? listItems(list) : list.split(','));
  return ownValues.length === slots ? listText([...values, ...ownValues.slice(values.length)], type) : value;
}

/** What the engine and a project file say about their presets. It comes with the presets and is no edit. */
const PRESET_NOTES = ['printer_settings_id', 'print_settings_id', 'filament_settings_id', 'filament_ids', 'different_settings_to_system'];

/**
 * Selects presets underneath the given settings: what differs from them becomes an edit. The slots in `replaced` hold
 * another filament than the settings are for, and get its own values.
 */
export async function selectPresetsUnder(config: Record<string, string>, presets: PresetChoices, more: Partial<AppState> = {}, replaced: number[] = []): Promise<void> {
  const [processConfig, printerConfig, filamentConfig] = await Promise.all([getPresetConfig('process', systemPreset(presets.process)),
    getPresetConfig('printer', systemPreset(presets.printer)), getPresetConfig('filament', systemPreset(presets.filaments[0]))]);
  const { processOverrides, printerOverrides, ...selection } = await selectInEngine(presets);
  const { presetConfig } = selection;
  const slots = selection.presets.filaments.length;
  if (slots > presets.filaments.length) {
    // The printer has more tools than the settings have filaments.
    const { configDefs } = useAppStore.getState();
    config = Object.fromEntries(Object.entries(config).map(([key, value]) => [key, presetConfig[key] !== undefined &&
      (key in filamentConfig || key.startsWith('filament_')) ? fitSlots(value, presetConfig[key], slots, configDefs[key]?.type) : value]));
  }
  const edits: EditMaps = { processOverrides: {}, filamentOverrides: {}, printerOverrides: {} };
  for (const [key, value] of Object.entries(config)) {
    if (value === presetConfig[key] || PROJECT_KEYS.includes(key) || PRESET_NOTES.includes(key)) continue;
    const map = key === 'filament_colour' || key in filamentConfig ? 'filamentOverrides'
      : key in printerConfig && !(key in processConfig) ? 'printerOverrides' : 'processOverrides';
    edits[map][key] = value;
  }
  const { filament_colour } = edits.filamentOverrides;
  for (const filamentIndex of replaced) {
    const { filamentOverrides } = await resetOptions({ filamentIndex, overrides: edits.filamentOverrides, baseline: presetConfig });
    if (filamentOverrides) edits.filamentOverrides = filamentOverrides;
  }
  // Colours belong to the project.
  if (filament_colour) edits.filamentOverrides.filament_colour = filament_colour;
  await setOptions({ ...edits.processOverrides, ...edits.filamentOverrides, ...edits.printerOverrides });
  const kept = selection.presets.filaments.map((_, slot) => replaced.includes(slot) ? undefined : slot);
  await commitSelection({ ...selection, filamentOverrides: edits.filamentOverrides, processOverrides: { ...processOverrides, ...edits.processOverrides },
    printerOverrides: { ...printerOverrides, ...edits.printerOverrides } }, await keepProjectSettings(config, await getConfig(), kept), more);
}

/** The system printer preset a project was made with, or undefined when the archive does not say. */
export function projectPrinter(archive: Uint8Array): string | undefined {
  try {
    const path = 'Metadata/project_settings.config';
    const project = JSON.parse(strFromU8(unzipSync(archive, { filter: file => file.name === path })[path]));
    return project.inherits_group?.at(-1) || project.printer_settings_id;
  } catch {
    // Damaged and INI based archives are for the engine to judge.
    return undefined;
  }
}

/** Loads the packaged brand of a preset the engine does not know yet. False when none has it. */
async function loadBrandOf(kind: PresetKind, name: string): Promise<boolean> {
  if (await canonicalPresetName(kind, name)) return true;
  const { vendors, selectedVendor } = useAppStore.getState();
  const names = (await loadPrinterCatalog().catch(() => vendors)).map(vendor => vendor.name);
  const vendor = await findPresetVendor(kind === 'printer' ? 'machine' : kind, name, names, selectedVendor);
  if (vendor) await loadVendors([vendor]);
  return !!vendor;
}

/** Loads the brand of a project's printer: the engine only knows the presets of loaded brands. */
async function loadProjectBrand(archive: Uint8Array): Promise<void> {
  const printer = projectPrinter(archive);
  // Offline, the project still opens with the presets it embeds.
  if (printer) await loadBrandOf('printer', printer).catch(() => {});
}

/** Runs an action on the saved presets after the changes before it. Other preset actions and autosave wait. */
async function runPresetManagementAction(action: () => Promise<void>): Promise<void> {
  if (useAppStore.getState().isSelectingPreset) throw new Error('A preset operation is already in progress.');
  useAppStore.setState({ isSelectingPreset: true });
  try { await afterChanges(() => trackChange(action())); }
  finally { useAppStore.setState({ isSelectingPreset: false }); }
}

/** Finished slices by plate, so "Slice all" leaves each plate its result. */
const plateResults = new Map<number, SliceResult>();

/** Makes `result` the newest one, of the plate on screen, and drops the oldest above the memory limit. */
function keepPlateResult(result: SliceResult): void {
  if (result.plateIndex === undefined) return;
  plateResults.delete(result.plateIndex);
  plateResults.set(result.plateIndex, result);
  const lowMemory = globalThis.matchMedia?.('(max-width: 800px)').matches || (navigator as { deviceMemory?: number }).deviceMemory! <= 4;
  const limit = (lowMemory ? 32 : 128) * 1024 * 1024;
  let bytes = [...plateResults.values()].reduce((sum, kept) => sum + kept.gcode.byteLength, 0);
  for (const [plateIndex, kept] of plateResults) {
    if (bytes <= limit || plateIndex === result.plateIndex) break;
    plateResults.delete(plateIndex);
    bytes -= kept.gcode.byteLength;
  }
}

/** No question about settings that do not go together. */
export const NO_QUESTION = { pendingFixes: null, pendingFixReason: null, pendingFixTriggerKey: null };

let autoSliceWaiting = false;

/** "Auto slice after change": once the last change has settled, and not while a settings fix waits for an answer. */
async function autoSliceAfterChange(): Promise<void> {
  if (autoSliceWaiting) return;
  autoSliceWaiting = true;
  const { usePrefsStore } = await import('../prefs/prefsStore');
  const isOn = () => usePrefsStore.getState().general.autoSliceAfterChange;
  // This applies a text that is being typed, so only when a slice follows.
  if (isOn()) await changesSettled();
  autoSliceWaiting = false;
  const app = useAppStore.getState();
  if (!app.pendingFixes && isOn()) await app.startSlice();
}

/** Compares the preset slot list or the configuration by content. */
function sameValues(a: object, b: object): boolean {
  return a === b || (Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => (b as Record<string, unknown>)[key] === value));
}

async function storeImportedRecentFile(file: File, type: 'project' | 'model'): Promise<void> {
  const { usePrefsStore } = await import('../prefs/prefsStore');
  if (!usePrefsStore.getState().general.rememberRecentFiles) return;
  // The upload buffer was transferred to the worker; reread the immutable original.
  const bytes = new Uint8Array(await file.arrayBuffer());
  await storeRecentFile(file.name, bytes, type);
}

/** Only a G-code file is open. */
const isGcodeOpen = ({ modelFile, modelObjects }: AppState) => !!modelFile && /\.gcode$/i.test(modelFile.name) && !modelObjects?.length;

/** The settings are changing. An opened G-code file was not sliced from them and stays. */
function dropStaleSlice(): void {
  const app = useAppStore.getState();
  if (!isGcodeOpen(app)) app.invalidateSlicePreview();
}

let projectExportId = 0;

export const useAppStore = create<AppState>((set, get) => ({
  isIsolated: typeof window !== 'undefined' ? !!window.crossOriginIsolated : false,

  isEngineInitializing: false,
  isEngineReady: false,
  engineLoad: { phase: 'checking' },
  engineError: null,
  setEngineError: (error) => set({ engineError: error }),

  vendors: [],
  selectedVendor: '',
  printers: [],
  selectedPrinter: '',
  processes: [],
  selectedProcess: '',
  filaments: [],
  selectedFilament: '',
  selectedFilaments: [],
  minimumSlots: 1,
  isSelectingPreset: false,

  modelFile: null,
  modelObjects: null,
  isModelLoading: false,

  isSlicing: false,
  slicePercent: 0,
  sliceStatusText: '',
  sliceResult: null,
  sliceRevision: 0,
  sessionRecovery: 'idle',
  gcodeUrl: null,
  abortController: null,

  layout: null,
  configDefs: {},
  presetConfig: {},
  currentConfig: {},
  pendingOptions: {},

  processOverrides: {},
  filamentOverrides: {},
  printerOverrides: {},
  calibrationChanges: {},

  userPresets: [],
  selectedUserPresets: { filaments: [] },

  settingsMode: 'advanced',
  setSettingsMode: (mode) => set({ settingsMode: mode }),
  activePrintPage: 'Quality',
  setActivePrintPage: (page) => set({ activePrintPage: page }),
  activePrinterPage: 'Basic information',
  setActivePrinterPage: (page) => set({ activePrinterPage: page }),
  activeFilamentPage: 'Filament',
  setActiveFilamentPage: (page) => set({ activeFilamentPage: page }),

  rulesState: {
    fields: {},
    fixes: [],
    messages: []
  },
  pendingFixes: null,
  pendingFixReason: null,
  pendingFixTriggerKey: null,

  activeDialog: null,
  activeFilamentSlot: 0,
  openDialog: async (dialog, slotIndex = 0) => {
    set({ activeDialog: dialog, activeFilamentSlot: slotIndex });
    // Evaluate rules for the opened dialog
    const kind = dialog === 'printer' ? 'printer' : 'filament';
    try {
      const res = await evaluateRules({ kind, filamentIndex: get().activeFilamentSlot || 0 });
      set((state) => ({
        rulesState: {
          fields: { ...state.rulesState.fields, ...res.fields },
          fixes: res.fixes || [],
          messages: res.messages || []
        }
      }));
    } catch (_) {}
  },
  closeDialog: () => {
    set({ activeDialog: null });
    // Re-evaluate print rules
    try {
      evaluateRules({ kind: 'print', filamentIndex: get().activeFilamentSlot || 0 }).then((res) => {
        set((state) => ({
          rulesState: {
            fields: { ...state.rulesState.fields, ...res.fields },
            fixes: res.fixes || [],
            messages: res.messages || []
          }
        }));
      });
    } catch (_) {}
  },

  savePresetDialogTarget: null,
  openSavePresetDialog: (kind, slotIndex) => {
    const { selectedPrinter, selectedProcess, selectedFilament, selectedFilaments, activeFilamentSlot } = get();
    const filamentSlot = slotIndex ?? activeFilamentSlot;
    let baseName = '';
    if (kind === 'process') baseName = selectedProcess;
    else if (kind === 'filament') baseName = selectedFilaments[filamentSlot] || selectedFilament;
    else if (kind === 'printer') baseName = selectedPrinter;
    set({ savePresetDialogTarget: { kind, baseName }, ...(kind === 'filament' ? { activeFilamentSlot: filamentSlot } : {}) });
  },
  closeSavePresetDialog: () => set({ savePresetDialogTarget: null }),
  managePresetsDialogTarget: null,
  openManagePresetsDialog: (kind, initialAction = 'manage', targetPresetName) => set({ managePresetsDialogTarget: { kind, initialAction, targetPresetName } }),
  closeManagePresetsDialog: () => set({ managePresetsDialogTarget: null }),

  searchQuery: '',
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  highlightedKey: null,
  jumpToOption: (key) => {
    const { layout } = get();
    if (!layout) return;

    const currentDialog = get().activeDialog;
    const preferredTabId = currentDialog === 'printer' ? 'printer' : currentDialog === 'filament' ? 'filament' : 'print';
    const sortedTabs = [...layout.tabs].sort((a, b) => (a.id === preferredTabId ? -1 : b.id === preferredTabId ? 1 : 0));

    for (const tab of sortedTabs) {
      for (const page of tab.pages) {
        for (const group of page.groups) {
          for (const line of group.lines) {
            const matches = line.key === key || (line.options && line.options.includes(key));
            if (matches) {
              if (tab.id === 'print') {
                set({ activePrintPage: page.title, highlightedKey: key });
              } else if (tab.id === 'printer') {
                set({ activeDialog: 'printer', activePrinterPage: page.title, highlightedKey: key });
              } else if (tab.id === 'filament') {
                set({ activeDialog: 'filament', activeFilamentPage: page.title, highlightedKey: key });
              }
              setTimeout(() => {
                const el = document.getElementById(`setting-row-${key}`) ||
                  document.getElementById(`setting-input-${key}`)?.closest('.setting-row') ||
                  document.querySelector(`[data-testid="setting-row-${key}"]`);
                if (el) {
                  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
              }, 100);
              return;
            }
          }
        }
      }
    }
  },

  initApp: async () => {
    if (get().isEngineInitializing || get().isEngineReady) return;
    const current = ++startupGeneration;
    const check = () => { if (current !== startupGeneration) throw new Error('Startup canceled'); };
    const isIsolated = typeof window !== 'undefined' ? !!window.crossOriginIsolated : false,
      setIsolated = isIsolated;
    set({ isIsolated: setIsolated });
    if (!isIsolated) return;

    set({ isEngineInitializing: true, engineError: null, engineLoad: { phase: 'checking' } });
    onEngineLoadProgress(engineLoad => set({ engineLoad }));

    try {
      // None of these need the engine, so they download while the WASM module loads.
      const layoutFetch = fetch('/settings/layout.json').then((r) => r.json());
      const userPresetsLoad = loadUserPresets();
      // A failure surfaces through the awaits below; this only avoids an unhandled rejection while the engine loads.
      const metadata = Promise.all([layoutFetch, userPresetsLoad]).then(([layout, userPresets]) => {
        check();
        set({ layout: layout as SettingsLayout, userPresets });
      });
      metadata.catch(() => undefined);
      await Promise.all([getEngine(), metadata]);
      check();
      set({ engineLoad: { phase: 'initializing' } });
      const configDefs = await getConfigDef();
      check();
      // The published version stored lists that the engine cannot read.
      set(({ userPresets }) => ({ configDefs, userPresets: correctLists(userPresets, configDefs) }));

      try {
        const { useHistoryStore } = await import('../history');
        await useHistoryStore.getState().initHistory();
      } catch (_) {}
      check();

      // The last used device or setup decides the printer; without a usable one it is the default brand's.
      const saved = deviceSetup() ?? lastSetup();
      let restored = false;
      if (saved) {
        try {
          restored = await selectSetup(saved);
        } catch (err) {
          check();
          console.warn('[startup] Failed to restore the last setup:', err);
          showToast(`${translate('The last used printer and filaments could not be restored.')} ${(err as Error).message}`, 'error');
        }
      }
      check();
      // Only a missing default printer stops the start.
      if (!restored) await get().chooseVendor('Voron');
      check();
      if (get().engineError) throw new Error(get().engineError!);
      const { initializeAutosaveSession } = await import('../shell/autosave');
      check();
      await initializeAutosaveSession();
      check();
      set({ isEngineReady: true, isEngineInitializing: false });
    } catch (err: any) {
      if (current !== startupGeneration) return;
      disposeEngine();
      set({
        isEngineInitializing: false,
        engineError: `Engine initialization failed: ${err.message || String(err)}`
      });
    }
  },

  chooseVendor: (vendor) => report(`Failed to load vendor '${vendor}'`, async () => {
    if (!vendor) return;
    await loadVendors([vendor]);
    const printers = (await listPresets('printer', { compatibleOnly: false })).filter(p => p.bundle === vendor);
    const preferred = printers.find(p => ['Voron 2.4 300 0.4 nozzle', 'Bambu Lab X1 Carbon 0.4 nozzle'].includes(p.name)) ?? printers[0];
    if (!preferred) throw new Error('It has no printers.');
    set(state => state.vendors.some(v => v.name === vendor) ? {} : { vendors: [...state.vendors, { name: vendor, bytes: 0 }] });
    await switchPrinter({ printer: preferred.name }, 'nothing');
  }),

  choosePrinter: (printer) => report(`Failed to select printer '${printer}'`, changePrinter({ printer }, 'nothing')),

  chooseProcess: (process) => {
    const pick = holdPreset('process', process);
    return report(`Failed to select process '${process}'`, async () => selectProcess(await pick()));
  },

  chooseFilament: (filament, slotIndex = 0) => {
    const pick = holdPreset('filament', filament);
    return report(`Failed to select filament '${filament}'`, async () => selectFilament(await pick(), slotIndex));
  },

  addFilamentSlot: (presetName) => {
    const pick = presetName && holdPreset('filament', presetName);
    return report('Failed to add filament slot', async () => {
      const { filaments } = selectedPresets();
      await selectFilament(pick ? await pick() : filaments.at(-1), filaments.length);
    });
  },

  removeFilamentSlot: (slotIndex) => report('Failed to remove filament slot', async () => {
    const options: EditOptions = {};
    const change = async () => {
      const { currentConfig, minimumSlots, selectedFilaments: { length: count } } = get();
      if (count <= minimumFilamentSlots(currentConfig, minimumSlots)) return false;
      options.settingsBefore = captureSettings();
      await removeSlots([Number.isInteger(slotIndex) && slotIndex! >= 0 && slotIndex! < count ? slotIndex! : count - 1]);
    };
    const remove = async () => {
      const { currentConfig } = get();
      try {
        return await change();
      } catch (err) {
        // The engine can have removed it before its answer got lost.
        if (!sameValues(await getConfig().catch(() => ({})), currentConfig)) await returnToCurrentStep(options.settingsBefore, true);
        throw err;
      }
    };
    // Objects here or in another step may use the slot, so the removal is a step that brings it back.
    const { past, future, edit } = useHistoryStore.getState();
    if (get().modelObjects?.length || past.length || future.length) await edit('Remove filament', remove, options);
    else await remove();
  }),

  setSlotColor: async (slotIndex: number, newColor: string) => {
    // setOption edits one native vector cell; passing the serialized color
    // vector here would store that entire vector as a single slot's color.
    await get().applyOptionChange('filament_colour', newColor.toUpperCase(), 'filament', undefined, slotIndex);
  },

  stepImportState: null,
  setStepImportState: (state) => set({ stepImportState: state }),
  requestImportFile: async (file, target = importTarget()) => {
    if (!isCurrentProject(target.project)) return;
    if (!get().isEngineReady || get().stepImportState) { showToast('Wait for the current operation to finish.', 'error'); return; }
    const ext = file.name.split(".").pop()?.toLowerCase();
    if (ext === "step" || ext === "stp") {
      await new Promise<void>(onComplete => get().setStepImportState({ file, target, onComplete }));
    } else if (!await (await import('../shell/slicedPackage')).openSlicedPackage(file)) {
      await get().importModelFile(file, undefined, false, { target });
    }
  },
  openProjectFile: async (file: File) => {
    if (!get().isEngineReady) { showToast('Wait for the current operation to finish.', 'error'); return false; }
    if (!file) return false;
    set({
      isModelLoading: true,
      engineError: null,
      sliceStatusText: `Opening project ${file.name}...`
    });

    const project = startProject();
    // A G-code file still being read would show in the viewer without becoming the open file.
    cancelPendingPreviewLoad(get().sliceResult?.gcode);
    await cancelOpenEdit();
    const failed = (err: any): false => {
      set({
        isModelLoading: false,
        engineError: `Failed to open project '${file.name}': ${err.message || String(err)}`,
        sliceStatusText: 'Project loading failed'
      });
      showToast(`Failed to open project: ${err.message || String(err)}`, 'error');
      return false;
    };
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(await file.arrayBuffer()); } catch (err) { return isCurrentProject(project) && failed(err); }
    if (!isCurrentProject(project)) return false;

    // What was asked for before lands first. What comes after waits until the project is open in full.
    const opened = await afterChanges(() => inTurn(async () => {
      if (!isCurrentProject(project)) return false;
      set({ isModelLoading: true });
      const rollback = rememberSelection();
      const objectIds = () => getEngine().then(engine => engine.listObjects())
        .then((objects: PlateObject[]) => objects.map(({ id }) => id).join(), () => 'unknown');
      const before = await objectIds();
      try {
        const engine = await getEngine();
        await loadProjectBrand(bytes);
        const vfsPath = `/models/${file.name}`;
        await engine.writeFile(vfsPath, bytes);
        const res = await engine.call('openProject', { path: vfsPath })
          // The engine has read the file. Kept, it would take memory for every project opened.
          .finally(() => engine.writeFile(vfsPath, new Uint8Array()));
        get().invalidateSlicePreview();

        if (res.selectedPresets) {
          const { printer, process, filaments } = res.selectedPresets;
          const before = selectedPresets();
          const loaded = [filaments ?? []].flat().filter(Boolean).map((name: string) => ({ name }));
          // Native project loading replaces edited presets and clears native overrides.
          // Rebuild the web maps too, or the next preset selection reapplies the
          // previous project's edits and drops the newly imported ones.
          await selectPresetsUnder(await getConfig(), {
            printer: printer ? { name: printer } : before.printer, process: process ? { name: process } : before.process,
            filaments: loaded.length ? loaded : before.filaments
          }, { calibrationChanges: {}, activeFilamentSlot: 0 });
        }
        const removedSlots = await removeSurplusSlots();

        await reloadProject();
        try {
          // The toolpaths and statistics on screen belong to the previous project.
          const { usePreviewStore } = await import('../preview/previewStore');
          usePreviewStore.getState().resetGcodeAction();
        } catch (_) {}

        set({ modelFile: { name: file.name, size: file.size }, modelObjects: res.objects });
        // Undo does not lead back into the project before this one.
        const { clearHistory, commitTransaction } = useHistoryStore.getState();
        await clearHistory();
        await commitTransaction(`Open project ${file.name}`).catch(() => {});
        set({ isModelLoading: false, sliceStatusText: `Opened project ${file.name}` });
        return { warnings: res.warnings, removedSlots };
      } catch (err) {
        // Loading a brand rebuilds the engine's presets, so the selection has to be made again.
        await rollback();
        // The engine can have the other project already.
        if (await objectIds() !== before) await returnToCurrentStep(captureSettings(), false);
        return failed(err);
      }
    }));
    if (!opened) return false;
    showToast(`Opened project: ${file.name}`, 'success');
    if (opened.warnings?.some((warning: { key: string }) => warning.key === 'pa_pattern')) {
      showToast(translate('A pressure advance pattern without its handle object was removed.'));
    }
    showRemovedSlots(opened.removedSlots);
    await storeImportedRecentFile(file, 'project').catch(() => {});
    return true;
  },

  saveProjectFile: async (fileName?: string) => {
    try {
      const engine = await getEngine();
      const { autosaveRevision, projectSaved } = await import('../shell/autosave');
      // The last wait before the export, so that no edit gets in between.
      await changesSettled();
      assertInStep();
      const { modelFile } = get();
      const savedRevision = autosaveRevision();
      const project = currentProject();
      const defaultName = modelFile?.name
        ? (modelFile.name.toLowerCase().endsWith('.3mf')
            ? modelFile.name
            : `${modelFile.name.substring(0, modelFile.name.lastIndexOf('.')) || modelFile.name}.3mf`)
        : 'project.3mf';
      const outName = fileName || defaultName;
      const vfsPath = `/out/web_project_export_${++projectExportId}.3mf`;

      let bytes: Uint8Array;
      try {
        await engine.call('saveProject', { path: vfsPath });
        bytes = await engine.readFile(vfsPath);
      } finally {
        // readFile copies the worker file; downloads and recent files own those bytes.
        try {
          await engine.writeFile(vfsPath, new Uint8Array());
        } catch (error) {
          console.warn('[project] Failed to release export staging:', error);
        }
      }

      const blob = new Blob([bytes as any], {
        type: 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml'
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = outName;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      showToast(`Saved project: ${outName}`, 'success');
      const copied = await storeRecentFile(outName, bytes, 'project').catch(() => false);
      void projectSaved(savedRevision, project, copied);
      return bytes;
    } catch (err: any) {
      showToast(`Failed to save project: ${err.message || String(err)}`, 'error');
      throw err;
    }
  },

  openGcodeFile: async (file, source, approved) => {
    if (!get().isEngineReady || get().isModelLoading) { showToast('Wait for the current operation to finish.', 'error'); return; }
    if (!file) return;
    // A slice that waits for these changes has started when they are done.
    await changesSettled();
    get().cancelSlice();
    while (get().isSlicing) await new Promise(resolve => setTimeout(resolve, 20));
    // Like desktop, a G-code file is not shown over a model: close that project first, unless a G-code file is all there is.
    if (!isGcodeOpen(get())) {
      const { closeProject, requestNewProject } = await import('../shell/projectActions');
      if (!await (approved ? closeProject() : requestNewProject())) return;
    }
    const project = startProject();
    // A model that is imported while this file is read also takes its place.
    const superseded = () => !isCurrentProject(project) || get().isModelLoading || !!get().modelObjects?.length;
    // A superseded in-flight import must not commit its result to the renderer or
    // preview stores while this file is being read; any previously valid rendered
    // G-code is preserved if this import fails.
    cancelPendingPreviewLoad();
    // An imported G-code replaces any retained re-slice packet.
    dropRetainedPreviewPrepared();
    try {
      const buffer = await file.arrayBuffer();
      if (superseded()) return;
      const bytes = new Uint8Array(buffer);

      const stats = await usePreviewStore.getState().loadGcodeBytes(bytes, file.name);
      // The viewer has this file now. Nothing may wait before the result below, which is what is exported and sent.
      if (superseded()) return;
      const oldUrl = get().gcodeUrl;
      if (oldUrl) URL.revokeObjectURL(oldUrl);
      set({
        gcodeUrl: URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'text/plain' })),
        sliceResult: {
          plateIndex: usePlatesStore.getState().activePlateIndex,
          gcode: bytes,
          gcodePath: file.name,
          gcodeBytes: bytes.byteLength,
          layers: stats.layers,
          printTimeS: stats.timeS,
          filamentMm: stats.filamentMm,
          filamentG: stats.filamentG,
          warnings: source?.outside ? ['A G-code path goes beyond plate boundaries.'] : [],
          toolpathOutside: source?.outside
        },
        sessionRecovery: 'idle',
        modelFile: { name: file.name, size: file.size }
      });

      showToast(source && source.plates > 1
        ? translate('Showing plate {{plate}}, the first of {{count}} sliced plates in {{name}}.', { plate: source.plate, count: source.plates, name: source.file.name })
        : `Loaded G-code: ${file.name}`, 'success');
      try {
        await (source ? storeImportedRecentFile(source.file, 'project') : storeRecentFile(file.name, bytes, 'gcode'));
      } catch (_) {}
    } catch (err: any) {
      if (superseded() || err?.name === 'AbortError') return;
      showToast(`Failed to load G-code: ${err.message || String(err)}`, 'error');
    }
  },

  // Pending until its filaments and objects are here in full.
  importModelFile: (file, options, inArchive = false, context) => trackChange((async () => {
    const target = context?.target ?? importTarget();
    // The project it was meant for has been closed.
    if (!isCurrentProject(target.project)) return;
    if (!get().isEngineReady || (get().isModelLoading && !inArchive)) { showToast('Wait for the current operation to finish.', 'error'); return; }
    if (!file) return;
    if (!inArchive) {
      set({ isModelLoading: true });
      if (!get().modelObjects?.length) {
        // A G-code file that is open gives way to the model.
        set({ modelFile: null });
        usePreviewStore.getState().resetGcodeAction();
      }
      get().invalidateSlicePreview();
    }
    const settingsBefore = captureSettings();
    // The settings are part of the step when the file brought its own filaments.
    const recordImport = (description: string) => useHistoryStore.getState().commitTransaction(description,
      get().selectedFilaments === settingsBefore.selection.selectedFilaments ? {} : { settingsBefore }).catch(() => {});
    // A text being typed gets a step of its own, without the import.
    if (!inArchive) await settleOpenEdit();
    if (!inArchive && /\.zip$/i.test(file.name)) {
      const { usePlateStore } = await import('../plate/plateStore');
      const knownArchiveIds = new Set(usePlateStore.getState().objects.map(o => o.id));
      set({ isModelLoading: true, engineError: null, sliceStatusText: `Opening ${file.name}...` });
      let imported = 0;
      try {
        const { readArchiveModels } = await import('../shell/archiveModels');
        const models = await readArchiveModels(new Uint8Array(await file.arrayBuffer()));
        if (!isCurrentProject(target.project)) return;
        for (const [index, model] of models.entries()) {
          set({ sliceStatusText: `Importing ${index + 1}/${models.length}: ${model.name}` });
          await get().importModelFile(new File([model.bytes as BlobPart], model.name), options, true, { ...context, target });
          if (get().engineError) throw new Error(get().engineError!);
          imported++;
        }
        await recordImport(`Import ${file.name}`);
        showToast(`Imported ${models.length} models from ${file.name}`, 'success');
      } catch (error) {
        if (imported) await recordImport(`Import ${imported} models from ${file.name}`);
        set({ engineError: `ZIP import failed after ${imported} models: ${error instanceof Error ? error.message : String(error)}`, sliceStatusText: 'ZIP import failed' });
      } finally { set({ isModelLoading: false }); }
      if (imported && context?.source !== 'builtin-handy') {
        const { useEditOpsStore } = await import('../editops/editOpsStore');
        void useEditOpsStore.getState().offerImportSimplification(usePlateStore.getState().objects.filter(o => !knownArchiveIds.has(o.id)).map(o => o.id));
      }
      return;
    }
    const knownObjectIds = new Set((await import('../plate/plateStore')).usePlateStore.getState().objects.map((o) => o.id));
    set({
      isModelLoading: true,
      engineError: null,
      sliceStatusText: `Loading ${file.name}...`
    });

    try {
      const ext = file.name.split('.').pop()?.toLowerCase();
      const buffer = await file.arrayBuffer();
      if (!isCurrentProject(target.project)) return;
      const bytes = new Uint8Array(buffer);
      let removedSlots: number[] = [];
      if (ext === 'svg') {
        const engine = await getEngine();
        await engine.call('addSvg', { svgText: new TextDecoder().decode(bytes), name: file.name });
      } else {
        const importedColours = ext === '3mf' ? readImportedFilamentColours(bytes) : [];
        const res: any = await addModel(file.name, bytes, options);
        if (importedColours.length) {
          try {
            await select(async () => {
              const state = get();
              const { filaments } = selectedPresets(state);
              const slots = filaments.length;
              if (!slots || knownObjectIds.size > 0 && importedColours.length <= slots) return;
              while (filaments.length < importedColours.length) filaments.push(filaments[slots - 1]);
              const currentColours = (state.currentConfig.filament_colour || '').split(';');
              // Reuse numbered slots when adding to an existing project. Changing
              // their colours would also recolour objects already on the plate.
              const preserved = knownObjectIds.size > 0 ? slots : 0;
              await changePresets({ filaments }, () => true, {}, filaments.map((_, i) => (i >= preserved && importedColours[i]) || currentColours[i]));
              // Taken away again, so that the engine gives their parts and paint to the first one.
              removedSlots = await removeSurplusSlots();
            });
          } catch (error) {
            const engine = await getEngine();
            for (const object of res.objects) await engine.deleteObject(object.id);
            throw error;
          }
        }
      }

      const { usePlateStore, arrangeObjects } = await import('../plate/plateStore');
      const engine = await getEngine();
      const added = (await engine.listObjects()).filter((obj: PlateObject) => !knownObjectIds.has(obj.id));
      if (added.length && ext !== 'svg') {
        const { offerImportScaling } = await import('../engine/importSize');
        await offerImportScaling(file.name, added, usePlateStore.getState().bedConfig);
      }
      if (added.length) {
        if (context?.name) await engine.call('renameObject', { objectId: added[0].id, name: context.name });
        await engine.call('placeObjects', { objectIds: added.map((obj: PlateObject) => obj.id), plateIndex: targetPlateIndex(target) });
      }
      await usePlateStore.getState().refreshObjects();

      set({ modelFile: { name: file.name, size: file.size } });

      try {
        const { usePrefsStore } = await import('../prefs/prefsStore');
        if (usePrefsStore.getState().general.autoArrangeOnImport) await arrangeObjects(true);
      } catch (_) {}

      if (!inArchive) await recordImport(`Import ${file.name}`);
      set({ isModelLoading: inArchive, sliceStatusText: `Loaded ${file.name}` });

      showToast(`Imported ${file.name}`, 'success');
      showRemovedSlots(removedSlots);
      if (!inArchive && context?.source !== 'builtin-handy') {
        const { useEditOpsStore } = await import('../editops/editOpsStore');
        void useEditOpsStore.getState().offerImportSimplification(added.map((obj: PlateObject) => obj.id));
      }
      try {
        await storeImportedRecentFile(file, 'model');
      } catch (_) {}
    } catch (err: any) {
      set({
        isModelLoading: inArchive,
        engineError: `Failed to load model '${file.name}': ${err.message || String(err)}`,
        sliceStatusText: 'Model loading failed'
      });
      showToast(`Failed to load model '${file.name}': ${err.message || String(err)}`, 'error');
    }
  })()),

  startSlice: async () => {
    const { usePlatesStore } = await import('../plates/platesStore');
    const { activePlateIndex, slicePlate } = usePlatesStore.getState();
    await slicePlate(activePlateIndex);
  },

  cancelSlice: () => {
    const { abortController } = get();
    if (abortController) {
      abortController.abort();
      // Release the pinned source and packet synchronously with the abort.
      dropRetainedPreviewPrepared();
    }
  },

  showPlateResult: (plateIndex) => {
    const result = plateResults.get(plateIndex) ?? null;
    if (result) keepPlateResult(result);
    const { gcodeUrl } = get();
    if (gcodeUrl) URL.revokeObjectURL(gcodeUrl);
    dropRetainedPreviewPrepared();
    set({
      sliceResult: result,
      gcodeUrl: result ? URL.createObjectURL(new Blob([result.gcode as unknown as BlobPart], { type: 'text/plain;charset=utf-8' })) : null,
      slicePercent: result ? 100 : 0,
      sliceStatusText: '',
      // Looking at an earlier result must not switch tabs, as a fresh one does.
      sessionRecovery: result ? 'cached' : get().sessionRecovery === 'cached' ? 'idle' : get().sessionRecovery
    });
  },

  invalidateSlicePreview: () => {
    // An edit can change any plate, so no earlier result survives it.
    plateResults.clear();
    set({ sliceRevision: get().sliceRevision + 1 });
    // A running slice is computing G-code that is already out of date.
    if (get().isSlicing) get().cancelSlice();
    const { gcodeUrl } = get();
    if (gcodeUrl) {
      try {
        URL.revokeObjectURL(gcodeUrl);
      } catch (_) {}
    }
    // The slice result backing the retained packet has been invalidated.
    dropRetainedPreviewPrepared();
    set({
      sliceResult: null,
      gcodeUrl: null,
      slicePercent: 0,
      sliceStatusText: '',
      // The edit may have fixed what stopped the last slice.
      ...(/^Slicing (failed|error):/.test(get().engineError ?? '') && { engineError: null })
    });
  },

  applyOptionChange: async (key: string, value: string, explicitKind, layoutIndex?: number, filamentSlot?: number | null) => {
    const { layout, activeDialog, activeFilamentSlot } = get();
    const kind = explicitKind || optionKind(key, layout) || (activeDialog ?? 'print');

    const isFilament = kind === 'filament';
    const filIndex = isFilament && filamentSlot !== null ? (filamentSlot ?? activeFilamentSlot ?? 0) : undefined;
    const pendingKey = pendingOptionKey(kind, key, filIndex, layoutIndex);
    const requestId = ++optionRequestId;
    set(state => ({ pendingOptions: { ...state.pendingOptions, [pendingKey]: { value, requestId } } }));
    await report(`Failed to set option '${key}'`, async () => {
      // A null target edits a project-wide vector (for example the flush
      // matrix); a numeric target edits one physical filament slot.
      if (layoutIndex !== undefined || isFilament || get().configDefs[key]?.type === 'string') {
        await setOption({ key, value, filamentIndex: filIndex, layoutIndex });
      } else {
        await setOptions({ [key]: value });
      }
      let effectiveConfig = await getConfig();

      if (!PROJECT_KEYS.includes(key)) {
        // Record override for this kind with the exact effective string to preserve other-slot manual edits
        set((state) => ({ [editMap[kind]]: { ...state[editMap[kind]], [key]: effectiveConfig[key] } }));
        // Flushing volumes follow the filament colours.
        effectiveConfig = await keepProjectSettings(get().currentConfig, effectiveConfig);
      }

      const ruleKind = kind === 'printer' ? 'printer' : kind === 'filament' ? 'filament' : 'print';
      const rulesRes = await evaluateRules({ kind: ruleKind, filamentIndex: get().activeFilamentSlot || 0 });

      set((state) => ({
        currentConfig: effectiveConfig,
        rulesState: {
          fields: { ...state.rulesState.fields, ...rulesRes.fields },
          fixes: rulesRes.fixes || [],
          messages: rulesRes.messages || []
        }
      }));

      // Check for fixes/dialog prompts (e.g. spiral vase)
      if (rulesRes.fixes && rulesRes.fixes.length > 0) {
        // Find general reason or first fix reason
        const reason = rulesRes.fixes[0]?.reason.split('[')[0]?.trim() || rulesRes.fixes[0]?.reason;
        set({
          pendingFixes: rulesRes.fixes,
          pendingFixReason: reason,
          pendingFixTriggerKey: key
        });
      }

      void autoSliceAfterChange();
    }, showEngineSettings);
    // An older reply must not remove a newer edit to the same control.
    if (get().pendingOptions[pendingKey]?.requestId === requestId) {
      set(state => {
        const pendingOptions = { ...state.pendingOptions };
        delete pendingOptions[pendingKey];
        return { pendingOptions };
      });
    }
  },

  resetOption: async (key: string, explicitKind, layoutIndex?: number, everySlot = false) => {
    const { layout, activeDialog, activeFilamentSlot } = get();
    const kind = explicitKind || optionKind(key, layout) || (activeDialog ?? 'print');

    await report(`Failed to reset option '${key}'`, async () => {
      const { presetConfig } = get();
      const isFilament = kind === 'filament';
      const filamentIndex = isFilament ? activeFilamentSlot : undefined;
      const fullPresetVal = presetConfig[key];

      if (everySlot) {
        await setOptions({ [key]: fullPresetVal });
      } else {
        // Fetch native projected baseline for slot and layout using full preset baseline vector
        const baselineRes = await getOption({
          key,
          filamentIndex,
          layoutIndex,
          serializedValue: fullPresetVal
        });
        const projectedBaseline = baselineRes.value;

        if (layoutIndex !== undefined || isFilament || get().configDefs[key]?.type === 'string') {
          await setOption({ key, value: projectedBaseline, filamentIndex, layoutIndex });
        } else {
          await setOptions({ [key]: projectedBaseline });
        }
      }
      const effectiveConfig = PROJECT_KEYS.includes(key) ? await getConfig() : await keepProjectSettings(get().currentConfig, await getConfig());

      if (kind === 'print') {
        const saved = await savedValues('process', get().selectedUserPresets.process);
        set((state) => {
          const next = { ...state.processOverrides };
          // The native engine loads the system parent, so saved user values
          // must remain in the effective override map after a reset.
          if (saved[key] !== undefined || effectiveConfig[key] !== presetConfig[key]) next[key] = effectiveConfig[key];
          else delete next[key];
          return { processOverrides: next };
        });
      } else if (kind === 'filament') {
        set((state) => {
          const next = { ...state.filamentOverrides };
          const baseFull = presetConfig[key];
          if (baseFull !== undefined && effectiveConfig[key] === baseFull) {
            delete next[key];
          } else {
            next[key] = effectiveConfig[key];
          }
          return { filamentOverrides: next };
        });
      } else if (kind === 'printer') {
        const saved = await savedValues('printer', get().selectedUserPresets.printer);
        set((state) => {
          const next = { ...state.printerOverrides };
          if (saved[key] !== undefined || effectiveConfig[key] !== presetConfig[key]) next[key] = effectiveConfig[key];
          else delete next[key];
          return { printerOverrides: next };
        });
      }

      const ruleKind = kind === 'printer' ? 'printer' : kind === 'filament' ? 'filament' : 'print';
      const rulesRes = await evaluateRules({ kind: ruleKind, filamentIndex: get().activeFilamentSlot || 0 });

      set((state) => ({
        currentConfig: effectiveConfig,
        rulesState: {
          fields: { ...state.rulesState.fields, ...rulesRes.fields },
          fixes: rulesRes.fixes || [],
          messages: rulesRes.messages || []
        }
      }));
    }, showEngineSettings);
  },

  applyFixes: async (branch: 'yes' | 'no') => {
    const { pendingFixes, pendingFixTriggerKey, activeDialog } = get();
    if (!pendingFixes || pendingFixes.length === 0) {
      set(NO_QUESTION);
      return;
    }

    await report('Failed to apply rule fixes', async () => {
      // A change before this one has withdrawn the question.
      if (get().pendingFixes !== pendingFixes) return;
      const overridesUpdate: Record<string, string> = {};
      if (branch === 'yes') {
        // Apply all Yes fixes (or all fixes that are not explicitly the No alternative)
        const yesFixes = pendingFixes.filter((f) => !isNoRuleFix(f));
        for (const f of yesFixes) {
          overridesUpdate[f.key] = f.value;
        }
        await setOptions(overridesUpdate);
      } else {
        // User canceled / rejected -> apply No fix (e.g. spiral_mode = 0)
        const noFixes = pendingFixes.filter(isNoRuleFix);
        if (noFixes.length) {
          for (const fix of noFixes) overridesUpdate[fix.key] = fix.value;
          await setOptions(overridesUpdate);
        } else if (pendingFixTriggerKey) {
          const { presetConfig } = get();
          const restoreVal = presetConfig[pendingFixTriggerKey] || '0';
          overridesUpdate[pendingFixTriggerKey] = restoreVal;
          await setOptions({ [pendingFixTriggerKey]: restoreVal });
        }
      }

      const effectiveConfig = await getConfig();

      const kind = activeDialog === 'printer' ? 'printer' : activeDialog === 'filament' ? 'filament' : 'print';
      const rulesRes = await evaluateRules({ kind, filamentIndex: get().activeFilamentSlot || 0 });

      set((state) => {
        const edits = recordEdits(state, Object.keys(overridesUpdate), effectiveConfig);
        if (branch === 'no') dropUnchanged(state, edits, Object.keys(overridesUpdate), effectiveConfig);
        return {
          ...edits,
          currentConfig: effectiveConfig,
          rulesState: {
            fields: { ...state.rulesState.fields, ...rulesRes.fields },
            fixes: rulesRes.fixes || [],
            messages: rulesRes.messages || []
          },
          ...NO_QUESTION
        };
      });
      void autoSliceAfterChange();
    }, showEngineSettings);
  },

  closeFixesDialog: () => {
    set(NO_QUESTION);
    void autoSliceAfterChange();
  },

  selectUserPreset: (kind, name, slotIndex = 0, saved) => {
    const problem = `Failed to select user preset '${name}'`;
    if (kind === 'printer') return report(problem, changePrinter({ printer: name, saved }, 'edits'));
    const pick = holdPreset(kind, name, saved);
    return report(problem, async () => kind === 'process' ? selectProcess(await pick(), saved) : selectFilament(await pick(), slotIndex, saved));
  },

  applyUserPresets: (list) => inTurn(() => adoptUserPresets(list)),

  saveCurrentUserPreset: async (kind: PresetKind, name: string) =>
    runPresetManagementAction(() => saveCurrentUserPresetHelper(get, set, kind, name)),
  duplicateUserPresetAction: async (kind: PresetKind, sourceName: string, newName: string) =>
    runPresetManagementAction(() => duplicateUserPresetHelper(get, set, kind, sourceName, newName)),
  deleteUserPresetAction: async (kind: PresetKind, name: string) =>
    runPresetManagementAction(() => deleteUserPresetHelper(get, set, kind, name)),
  renameUserPresetAction: (kind: PresetKind, oldName: string, newName: string) =>
    renameUserPresetHelper(get, set, kind, oldName, newName),
  importPresetBundleAction: async (bundleData: unknown, strategy: ConflictStrategy = 'overwrite') =>
    importUserPresetsHelper(get, set, bundleData, strategy),
  exportPresetBundleAction: (kinds?: PresetKind[], description?: string) =>
    exportUserPresetsHelper(get, kinds, description),
  exportDesktopArchiveAction: async (archiveType?: 'printer' | 'filament' | 'all', targetName?: string) =>
    await exportDesktopArchiveHelper(get, archiveType, targetName)
}));

if (typeof window !== 'undefined') {
  (window as any).__appStore = useAppStore;
}

usePrinterCatalog.subscribe(({ vendors }) => {
  if (vendors.length) useAppStore.setState({ vendors });
});

const selectedDevice = () => {
  const { printers, selectedPrinterId } = usePrinterConnectionStore.getState();
  return printers.find((p) => p.id === selectedPrinterId);
};

/** What is asked for when the printer changes. What is left out stays as it is, or follows from the printer. */
export interface PrinterRequest {
  printer: string;
  vendor?: string;
  process?: string;
  filaments?: string[];
  /** Colour and material of the spools in the slots. */
  colors?: string[];
  types?: string[];
  /** The saved device it is for. */
  deviceId?: string;
  /** A change of the list of user presets to select from, stored once the printer is selected. */
  presets?: { list: (now: UserPreset[]) => UserPreset[]; store: () => Promise<UserPreset[]> };
  /** The preset was just saved from the settings in use (see `selectProcess`). */
  saved?: boolean;
}

/** The user presets a request selects from. */
const requestedList = ({ presets }: PrinterRequest, { userPresets } = useAppStore.getState()) => presets?.list(userPresets) ?? userPresets;

const LAST_SETUP_KEY = 'orca.lastSetup';

/** The setup saved with the device in the list. */
function deviceSetup(): PrinterRequest | undefined {
  const device = selectedDevice();
  return device?.preset ? { deviceId: device.id, printer: device.preset, vendor: device.vendor,
    filaments: device.filamentPresets ?? [], colors: device.filamentColors ?? [], types: device.filamentTypes ?? [] } : undefined;
}

/** The setup when the app was last used. */
function lastSetup(): PrinterRequest | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_SETUP_KEY) || 'null');
    return saved?.printer ? { printer: saved.printer, vendor: saved.vendor, process: saved.process,
      filaments: saved.filaments ?? [], colors: saved.filamentColors ?? [], types: saved.filamentTypes ?? [] } : undefined;
  } catch { return undefined; }
}

/** Points the saved printers and the last used setup at the presets that took the place of others. */
function replaceSavedPresets(successor: (kind: PresetKind, name: string) => string): void {
  const filament = (name: string) => successor('filament', name);
  void usePrinterConnectionStore.getState().mapPrinters(p => {
    const next = { ...p, ...(p.preset && { preset: successor('printer', p.preset) }), ...(p.filamentPresets && { filamentPresets: p.filamentPresets.map(filament) }) };
    return next.preset === p.preset && sameValues(next.filamentPresets ?? [], p.filamentPresets ?? []) ? p : next;
  });
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_SETUP_KEY) || 'null');
    if (!saved) return;
    localStorage.setItem(LAST_SETUP_KEY, JSON.stringify({ ...saved, printer: successor('printer', saved.printer),
      process: successor('process', saved.process), filaments: saved.filaments?.map(filament) }));
  } catch { /* storage unavailable */ }
}

/** Takes over a new list of user presets (see `applyUserPresets`). */
async function adoptUserPresets(list: UserPreset[]): Promise<void> {
  const before = useAppStore.getState();
  const userPresets = correctLists(list, before.configDefs);
  replaceSavedPresets((kind, name) => successor(kind, name, before.userPresets, userPresets));

  const selected = selectedPresets(before);
  const presets = followPresets(selected, userPresets);
  const users = ({ printer, process, filaments }: PresetChoices) => [printer, process, ...filaments].filter(({ user }) => user).length;
  if (users(presets) < users(selected)) {
    // One is gone. Its values stay as edits of the system preset under it.
    useAppStore.setState({ userPresets });
    await orRestore(() => selectPresetsUnder(before.currentConfig, presets));
    return;
  }
  const { selectedFilaments, ...fields } = selectionFields(presets);
  useAppStore.setState({ userPresets, ...fields, ...(!sameValues(selectedFilaments, before.selectedFilaments) && { selectedFilaments }) });
}

export function persistLastSetup(state = useAppStore.getState()) {
  if (!state.selectedPrinter || !state.isEngineReady || state.engineError) return;
  try {
    localStorage.setItem(LAST_SETUP_KEY, JSON.stringify({
      printer: state.selectedPrinter, vendor: state.selectedVendor, process: state.selectedProcess, filaments: state.selectedFilaments,
      filamentColors: (state.currentConfig.filament_colour || '').split(';').map(c => c.trim()).slice(0, state.selectedFilaments.length),
      filamentTypes: (state.currentConfig.filament_type || '').split(';').map(t => t.trim()).slice(0, state.selectedFilaments.length)
    }));
  } catch { /* storage unavailable */ }
}

/** Presets for different printers share the part of their name before the "@". */
const presetAlias = (name: string) => name.split(' @')[0];

/**
 * Which presets fit a printer, and filaments a process too, all with the values they are used with. `user` has the
 * places of the user's among the `choices`.
 */
function fittingChoices(kind: 'process' | 'filament', choices: (PresetChoice | undefined)[], printer: PresetChoice, printerOverrides: Record<string, string>,
  process?: PresetChoice, processOverrides = process?.user?.values): Promise<FittingPresets> {
  const inUse = (kind: PresetKind, { name, user }: PresetChoice, as = name): UserPreset[] => user ? [{ kind, name: as, inherits: user.system, values: user.values }] : [];
  return fittingPresets(kind, { selectedPrinter: printer.name, printerOverrides, ...(kind === 'filament' && { selectedProcess: process?.name, processOverrides }),
    userPresets: [...inUse('printer', printer), ...(kind === 'filament' && process ? inUse('process', process) : []),
      ...choices.flatMap((choice, place) => choice ? inUse(kind, choice, String(place)) : [])] });
}

/**
 * Works out the presets for a printer, as desktop does, and selects nothing: each one itself, the same one for this
 * printer, or this printer's default. A name is looked up among `userPresets`; a choice has its values already. A
 * filament has to fit the process too. `replaced` names those that gave way.
 */
export async function findPresets(printer: PresetChoice, wanted: { process?: string | PresetChoice; filaments?: (string | PresetChoice)[] },
  userPresets = useAppStore.getState().userPresets, printerOverrides = printer.user?.values ?? {}): Promise<Omit<PresetChoices, 'printer'> & { replaced: string[] }> {
  const defaults = { ...await getPresetConfig('printer', systemPreset(printer)), ...printerOverrides };
  const replaced: string[] = [];
  const find = async (kind: 'process' | 'filament', wishes: (string | PresetChoice | undefined)[], fallback?: string, process?: PresetChoice): Promise<PresetChoice[]> => {
    const choices = wishes.map((wish): PresetChoice | undefined => {
      if (typeof wish !== 'string') return wish;
      if (!wish) return undefined;
      try {
        return presetChoice(kind, wish, userPresets);
      } catch (err) {
        console.warn(`[presets] '${wish}' is damaged and not selected:`, err);
        replaced.push(wish);
        return undefined;
      }
    });
    const { system, user } = await fittingChoices(kind, choices, printer, printerOverrides, process);
    const result: PresetChoice[] = [];
    for (const [place, choice] of choices.entries()) {
      let found: PresetChoice | undefined;
      if (choice) {
        const current = await canonicalPresetName(kind, systemPreset(choice)) ?? systemPreset(choice);
        const same = system.includes(current) ? current : system.find(other => presetAlias(other) === presetAlias(current));
        found = user.includes(String(place)) ? choice : same ? { name: same } : undefined;
        if (!found || choice.user && !found.user) replaced.push(choice.name);
      }
      const next = found?.name ?? presetNames(fallback).find(other => system.includes(other)) ?? system[0];
      if (!next) throw new Error(`There is no ${kind} preset for '${printer.name}'.`);
      result.push(found ?? { name: next });
    }
    return result;
  };
  const [process] = typeof wanted.process === 'object' ? [wanted.process] : await find('process', [wanted.process], defaults.default_print_profile);
  const filaments = await find('filament', wanted.filaments?.length ? wanted.filaments : [undefined], defaults.default_filament_profile, process);
  return { process, filaments, replaced };
}

const missingBase = (name: string) => translate("Its base preset '{{name}}' does not exist any more. Choose another base in Manage presets.", { name });

/** Makes sure the engine knows the printer of a request, whose brand may not be loaded. Returns it with the name it has now. */
export async function loadPrinter(request: PrinterRequest): Promise<PrinterRequest> {
  const choice = presetChoice('printer', request.printer, requestedList(request));
  const name = systemPreset(choice);
  if (!await canonicalPresetName('printer', name)) {
    const generation = startupGeneration;
    const { isEngineReady, isEngineInitializing } = useAppStore.getState();
    // The download can take a while.
    useAppStore.setState({ isEngineReady: false, isEngineInitializing: true });
    try {
      if (request.vendor) await loadVendors([request.vendor]);
      // The brand that was saved with it can be a wrong one.
      await loadBrandOf('printer', name);
    } finally {
      if (generation === startupGeneration) useAppStore.setState({ isEngineReady, isEngineInitializing });
    }
  }
  const known = await canonicalPresetName('printer', name);
  if (!known) throw new Error(choice.user ? missingBase(name) : `Unknown printer preset: ${name}`);
  return choice.user ? request : { ...request, printer: known };
}

/** `holdPreset` for a request: the result has the names its presets have then. A filament that is gone by then gives way to the preset above it. */
function holdRequest(request: PrinterRequest): () => PrinterRequest | undefined {
  const before = requestedList(request);
  const printer = before.find(p => p.kind === 'printer' && p.name === request.printer);
  return () => {
    const now = requestedList(request);
    if (printer && !findAgain('printer', printer, now)) { showLeftOut(GONE, [request.printer]); return undefined; }
    const nameOf = (kind: PresetKind) => (name: string) => successor(kind, name, before, now);
    return { ...request, printer: nameOf('printer')(request.printer), process: request.process && nameOf('process')(request.process),
      filaments: request.filaments?.map(nameOf('filament')) };
  };
}

/** Changes the printer in the turn the result is called in. False when the printer is gone by then. */
function changePrinter(request: PrinterRequest, carry: 'edits' | 'presets' | 'nothing'): () => Promise<boolean> {
  const held = holdRequest(request);
  return async () => {
    const now = held();
    return !!now && switchPrinter(await loadPrinter(now), carry);
  };
}

/** While the printer changes, nothing is saved as the last setup or with a device. */
let switchingPrinter = false;

/**
 * Changes the printer in one step. What fits it comes along: the presets and the edits, only the presets, or nothing.
 * The rest starts from the printer's own presets and is named to the user. Everything is worked out before the engine
 * selects anything. `isCurrent` says whether it is still wanted; for a printer the user `picked` a calibration ends.
 */
async function switchPrinter(request: PrinterRequest, carry: 'edits' | 'presets' | 'nothing', isCurrent = () => true, picked = false): Promise<boolean> {
  let removedSlots: number[] = [];
  const replaced = await orRestore(async () => {
    const state = useAppStore.getState();
    const settingsBefore = captureSettings();
    const userPresets = requestedList(request, state);
    const printer = presetChoice('printer', request.printer, userPresets);
    const old = selectedPresets(state);
    // Another preset for the same machine changes nothing but the printer settings.
    const sameMachine = !picked && !request.process && !request.filaments && systemPreset(printer) === systemPreset(old.printer);
    if (sameMachine) carry = 'edits';
    // A calibration is made for one printer. What it changed is not the user's to take along.
    const before = sameMachine ? state : { ...state, ...withoutCalibration(state) };
    const { calibrationOnPlate, deleteCalibration } = await import('../calibration/calibrationRunner');
    const calibration = sameMachine ? null : await calibrationOnPlate();
    const calibrationChanges = !sameMachine ? {} : request.saved ? state.calibrationChanges : withoutKind(state, 'printer');
    const { currentConfig, presetConfig } = before;
    const project = carry === 'nothing' ? { notes: currentConfig.notes } as Record<string, string> : currentConfig;
    const names = request.filaments ?? (carry === 'nothing' ? [] : before.selectedFilaments);
    const { process, filaments, replaced } = await findPresets(printer,
      { process: request.process ?? (carry === 'nothing' ? undefined : before.selectedProcess), filaments: names }, userPresets);

    const inSlots = (list?: string) => (list ?? '').split(';').map(value => value.trim());
    const [materials, presetMaterials, oldColors] = [currentConfig.filament_type, presetConfig.filament_type, project.filament_colour].map(inSlots);
    // The colour is the spool's, whichever preset it gets. The material belongs to the preset.
    const colors = (request.colors ?? oldColors).map(color => String(color).trim().toUpperCase()).map(color => /^#[0-9A-F]{6,8}$/.test(color) ? color : undefined);
    const edits: Edit[] = [];
    const stays: boolean[] = [];
    for (const [slot, next] of filaments.entries()) {
      const own = next.user?.values.filament_type ?? (await getPresetConfig('filament', systemPreset(next))).filament_type;
      const spool = replaced.includes(names[slot]) ? '' : String(request.types?.[slot] ?? '').trim();
      if (spool && spool !== own) edits.push({ tab: 'filament', key: 'filament_type', value: spool, slot });
      const last = old.filaments[slot];
      const material = request.types || own !== presetMaterials[slot] ? spool || own : materials[slot];
      stays.push(!!last && next.user?.id === last.user?.id && presetAlias(next.name) === presetAlias(last.name) && material === materials[slot]);
    }
    if (carry === 'edits') {
      const all = await listEdits(before, sameMachine ? editedSettings(before) : modifiedSettings(state.layout, currentConfig, presetConfig));
      const comesAlong = ({ tab, key, slot }: Edit) => tab === 'print' || (tab === 'filament' ? stays[slot!] : key in calibrationChanges);
      edits.push(...all.filter(comesAlong));
      replaced.push(...all.filter(edit => edit.label && !comesAlong(edit)).map(edit => translate(edit.label!)));
    }
    const kept = stays.map((same, slot) => same && colors[slot] === oldColors[slot]?.toUpperCase() ? slot : undefined);
    if (losesFlushVolumes(project, kept)) replaced.push(translate('Flushing volumes'));
    if (!isCurrent()) return undefined;

    switchingPrinter = true;
    try {
      const { past, future, edit } = useHistoryStore.getState();
      // Objects here or in another step may use a slot that goes. It is there until the engine gives them another one.
      const areSlotsUsed = !!(state.modelObjects?.length || past.length || future.length);
      const leaving = areSlotsUsed ? old.filaments.slice(filaments.length).map(() => filaments[0]) : [];
      await applySetup({ presets: { printer, process, filaments: [...filaments, ...leaving] }, edits, colors, project, kept },
        { calibrationChanges, ...(!sameMachine && { activeFilamentSlot: 0 }) });
      // The printer wanted instead starts from the one before.
      if (!isCurrent()) throw new Error('Another printer was picked');
      if (request.presets) await adoptUserPresets(await request.presets.store());
      await addMissingSlots();
      const leaveBehind = async () => {
        if (calibration) await deleteCalibration(calibration);
        removedSlots = await removeSurplusSlots(filaments.length);
      };
      const { currentConfig: config, selectedFilaments, minimumSlots } = useAppStore.getState();
      // Undo brings the calibration back, and the slots with what used them.
      if (calibration || areSlotsUsed && surplusFilamentSlots(config, selectedFilaments.length, minimumSlots, filaments.length).length) {
        await edit('Switch printer', () => leaveBehind().catch(async err => {
          await returnToCurrentStep(settingsBefore, true);
          throw err;
        }), { settingsBefore });
      } else {
        await leaveBehind();
      }
      if (calibration) replaced.unshift(translate('Calibration'));
      if (request.deviceId) {
        chooseDevice(request.deviceId);
        // Devices saved by older versions have no brand, or a guessed one.
        const { selectedVendor: vendor, selectedPrinter } = useAppStore.getState();
        void usePrinterConnectionStore.getState().mapPrinters(p =>
          vendor && p.id === request.deviceId && p.preset === selectedPrinter && p.vendor !== vendor ? { ...p, vendor } : p);
      } else dropOtherDevice();
    } finally {
      switchingPrinter = false;
    }
    return replaced;
  });
  if (!replaced) return false;
  const app = useAppStore.getState();
  if (savesSetup(app)) {
    persistLastSetup(app);
    if (removedSlots.length) persistDeviceFilaments(app);
  }
  showLeftOut(GONE, replaced);
  showRemovedSlots(removedSlots);
  return true;
}

/** Selects a saved setup without asking. Throws when the printer cannot be selected; false when it was deleted meanwhile. */
const selectSetup = (request: PrinterRequest) => inTurn(changePrinter(request, 'nothing'));

/** The selection is saved as the last setup and with the device, unless it is just changing or belongs to a project. */
const savesSetup = (state: AppState) => !(state.modelFile || state.modelObjects?.length || switchingPrinter || !state.isEngineReady ||
  state.isModelLoading || state.sessionRecovery === 'restoring' || state.engineError || !state.selectedPrinter);

useAppStore.subscribe((state, previous) => {
  if (!savesSetup(state)) return;
  if (state.selectedPrinter === previous.selectedPrinter && state.selectedProcess === previous.selectedProcess &&
      state.selectedFilaments === previous.selectedFilaments &&
      state.currentConfig.filament_colour === previous.currentConfig.filament_colour &&
      state.currentConfig.filament_type === previous.currentConfig.filament_type) return;
  persistLastSetup(state);
});

/** Asks what happens to unsaved changes when the user picks another printer: true keeps them, 'alternative' discards them, false cancels. */
async function askAboutEdits(): Promise<boolean | 'alternative'> {
  const app = useAppStore.getState();
  if (!modifiedSettings(app.layout, withoutCalibration(app).currentConfig, app.presetConfig).length) return true;
  const { chooseDialog } = await import('../components/ModalBackdrop');
  return chooseDialog({
    title: 'Transfer or discard changes',
    message: 'Some settings are changed and not saved in a preset. Transfer the process and filament changes that fit the new printer, or discard all changes?',
    confirmLabel: 'Transfer', alternativeLabel: 'Discard', cancelLabel: 'Cancel'
  });
}

/** Printers the user picks take turns, and only the latest pick counts. */
let picks: Promise<unknown> = Promise.resolve();
let latestPick = 0;
let openPicks = 0;

/** Ends a pick that is still on its way. */
export const cancelPrinterPick = () => { latestPick++; };

/**
 * A printer the user picks. Loads it and asks about unsaved changes before anything is selected; a later pick ends this
 * one until then. False when it was not selected; rejects when that failed. `request` runs when it is this pick's turn.
 */
function pickPrinter(request: () => PrinterRequest | undefined): Promise<boolean> {
  const pick = ++latestPick;
  const isCurrent = () => pick === latestPick;
  const isSelectingPreset = () => useAppStore.setState({ isSelectingPreset: openPicks > 0 });
  openPicks++;
  isSelectingPreset();
  const picked = picks.then(async () => {
    const wanted = isCurrent() ? request() : undefined;
    if (!wanted) return false;
    const held = holdRequest(wanted);
    try {
      await loadPrinter(wanted);
      await changesSettled();
      if (!isCurrent()) return false;
      // An action on the presets that was still running has cleared it.
      isSelectingPreset();
      const answer = await askAboutEdits();
      return !!answer && await afterChanges(() => isCurrent() && inTurn(async () => {
        // The list of presets can have changed since, also the parent of the printer.
        const now = held();
        return !!now && switchPrinter(await loadPrinter(now), answer === true ? 'edits' : 'presets', isCurrent, true);
      }));
    } catch (err) {
      if (!isCurrent()) return false;
      useAppStore.setState({ engineError: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }).finally(() => { openPicks--; isSelectingPreset(); });
  picks = picked.catch(() => {});
  return picked;
}
export const withPrinterProfileSelection = (request: PrinterRequest) => pickPrinter(holdRequest(request));

/** Gives a user preset another parent. What is selected and builds on it changes first. False when the user keeps the printer. */
export const changeParent = (preset: UserPreset, inherits: string): Promise<boolean> =>
  rebasePreset(preset, inherits).catch(async err => { await adoptDeletion(useAppStore.getState, err); throw err; });

async function rebasePreset(preset: UserPreset, inherits: string): Promise<boolean> {
  const { kind } = preset;
  const { userPresets } = useAppStore.getState();
  const now = () => useAppStore.getState().userPresets;
  /** The change in a list that can have changed otherwise since. */
  const list = (users: UserPreset[]) => {
    const current = findAgain(kind, preset, users);
    return users.map(p => p === current ? { ...p, inherits: successor(kind, inherits, userPresets, users) } : p);
  };
  const store = () => rebaseUserPreset(preset, userPresets.find(p => p.kind === kind && p.name === inherits) ?? inherits);
  const descends = ({ name, user }: PresetChoice) => !!user && presetDescendsFrom(kind, name, findAgain(kind, preset, now())?.name ?? preset.name, now());
  const next = (choice: PresetChoice) => descends(choice) ? presetChoice(kind, choice.name, list(now())) : choice;
  const { printer } = selectedPresets();
  if (kind === 'printer' && systemPreset(next(printer)) !== systemPreset(printer)) {
    return withPrinterProfileSelection({ printer: printer.name, presets: { list, store } });
  }
  await runPresetManagementAction(async () => {
    const { preset: system } = effectivePreset(kind, preset.name, list(userPresets));
    if (!await loadBrandOf(kind, system)) throw new Error(missingBase(system));
    await select(async () => {
      const { printerOverrides, calibrationChanges } = useAppStore.getState();
      const { printer, process, filaments } = selectedPresets();
      if (kind === 'process' && descends(process)) {
        // On another base it may not fit the printer any more.
        const { process: fitting } = await findPresets(printer, { process: process.name }, list(now()), printerOverrides);
        await changeProcess(fitting, () => true, calibrationChanges);
        if (!fitting.user) showLeftOut(GONE, [process.name]);
      } else if (kind === 'printer' && descends(printer)) await changePresets({ printer: next(printer) }, () => true);
      else if (kind === 'filament' && filaments.some(descends)) await changeProcess(process, () => true, calibrationChanges, filaments.map(next));
      await adoptUserPresets(await store());
    });
  });
  return true;
}

/** The device whose setup is in use. The one in the list may still wait for an answer or a download. */
let appliedDeviceId = usePrinterConnectionStore.getState().selectedPrinterId;
let choosingDevice = false;

/** Shows a device whose setup is in use already. */
function chooseDevice(id: string | null): void {
  appliedDeviceId = id;
  choosingDevice = true;
  const { selectedPrinterId, selectPrinter } = usePrinterConnectionStore.getState();
  try { if (selectedPrinterId !== id) selectPrinter(id); } finally { choosingDevice = false; }
}

/** Chooses no device when the one in the list has another printer than the selected one. */
export function dropOtherDevice(): void {
  const device = selectedDevice();
  if (device?.preset && device.preset !== useAppStore.getState().selectedPrinter) chooseDevice(null);
}

/** Whether everything a device would select is selected already. */
function isSetupInUse(setup: PrinterRequest): boolean {
  const app = useAppStore.getState();
  const same = (saved: string[] | undefined, key: string) => (saved ?? []).every((value, slot) =>
    !value || String(value).toUpperCase() === app.currentConfig[key]?.split(';')[slot]?.trim().toUpperCase());
  return setup.printer === app.selectedPrinter && (!setup.filaments ||
    sameValues(setup.filaments, app.selectedFilaments) && same(setup.colors, 'filament_colour') && same(setup.types, 'filament_type'));
}

/** What a device chosen in the list would select. Undefined when it is in use already or has no printer yet. */
function requestDevice(id: string | null): PrinterRequest | undefined {
  const { isEngineReady, modelObjects } = useAppStore.getState();
  let setup = deviceSetup();
  // Objects on the plate use the project's slots.
  if (setup && (modelObjects?.length || !setup.filaments?.length)) setup = { ...setup, filaments: undefined, colors: undefined, types: undefined };
  if (setup && id !== appliedDeviceId && isEngineReady && !isSetupInUse(setup)) return setup;
  appliedDeviceId = id;
  return undefined;
}

let devicePicks = 0;
usePrinterConnectionStore.subscribe(({ selectedPrinterId: id }, previous) => {
  if (id === previous.selectedPrinterId || choosingDevice) return;
  const pick = ++devicePicks;
  void pickPrinter(() => requestDevice(id)).catch(() => {}).then(() => {
    // The latest one was cancelled or failed: the one in use is chosen again.
    const { printers, selectedPrinterId } = usePrinterConnectionStore.getState();
    if (pick === devicePicks && selectedPrinterId === id && appliedDeviceId !== id) chooseDevice(printers.some(p => p.id === appliedDeviceId) ? appliedDeviceId : null);
  });
});

/** Saves the slots with the connected device while it uses the selected printer. */
function persistDeviceFilaments(state: AppState) {
  const device = selectedDevice();
  if (!device || device.preset !== state.selectedPrinter) return;
  usePrinterConnectionStore.getState().saveFilaments(device.id, [...state.selectedFilaments], (state.currentConfig.filament_colour || '').split(';'),
    (state.currentConfig.filament_type || '').split(';').map(t => t.trim()).slice(0, state.selectedFilaments.length));
}

useAppStore.subscribe((state, previous) => {
  if (previous.gcodeUrl && previous.gcodeUrl !== state.gcodeUrl)
    URL.revokeObjectURL(previous.gcodeUrl);
  if (!state.sliceResult && state.gcodeUrl)
    useAppStore.setState({ gcodeUrl: null });
  if (state.sliceResult?.gcode !== previous.sliceResult?.gcode)
    clearExportGcodeCache(state.sliceResult?.gcode ?? null);
  if (state.modelFile || state.modelObjects?.length) return;
  if (switchingPrinter || !state.isEngineReady || state.isModelLoading || state.engineError) return;
  if (state.selectedFilaments === previous.selectedFilaments && state.currentConfig.filament_colour === previous.currentConfig.filament_colour &&
      state.currentConfig.filament_type === previous.currentConfig.filament_type) return;
  persistDeviceFilaments(state);
});

useAppStore.subscribe((state, previous) => {
  // Opening, importing or calibrating replaces the project behind the kept results.
  if (state.modelFile !== previous.modelFile) plateResults.clear();
  // Both slice actions deliver the result in the update that ends slicing.
  else if (previous.isSlicing && !state.isSlicing && state.sliceResult) keepPlateResult(state.sliceResult);
});

// G-code is only valid for the presets and settings it was sliced with. Whichever
// action changes them, the finished slice is dropped and a running one canceled.
useAppStore.subscribe((state, previous) => {
  if (!state.sliceResult && !state.isSlicing && !plateResults.size) return;
  if (state.selectedPrinter === previous.selectedPrinter && state.selectedProcess === previous.selectedProcess &&
      sameValues(state.selectedFilaments, previous.selectedFilaments) && sameValues(state.currentConfig, previous.currentConfig)) return;
  dropStaleSlice();
});

/**
 * Reads the plates again after a change of the bed: the engine lays them out by its size, while the objects stay where
 * they are. Nothing can be sliced or sent when that fails, as it would print in another place than on screen.
 */
function followBed(): void {
  setFollowUp(usePlatesStore.getState().fetchPlates().then(() => {
    if (usePlatesStore.getState().error) useHistoryStore.setState({ outOfStep: true });
  }));
}

// Whichever action changes the bed.
useAppStore.subscribe(({ currentConfig: now }, { currentConfig: before }) => {
  if (now === before) return;
  if (now.printable_area !== before.printable_area || now.printable_height !== before.printable_height) followBed();
});

// The STEP options on screen are for a file that was meant for the project before, and the question is about its settings.
useChanges.subscribe(({ project }, previous) => {
  if (project === previous.project) return;
  const { stepImportState } = useAppStore.getState();
  useAppStore.setState({ stepImportState: null, ...NO_QUESTION });
  stepImportState?.onComplete?.();
});

// The question about settings that do not go together is for the rules as they were when an edit asked it.
useAppStore.subscribe(({ pendingFixes, rulesState }) => {
  if (pendingFixes && pendingFixes !== rulesState.fixes) useAppStore.setState(NO_QUESTION);
});

// These also drop it as they start, before the engine answers.
for (const name of ['chooseVendor', 'choosePrinter', 'chooseProcess', 'chooseFilament', 'addFilamentSlot', 'removeFilamentSlot', 'selectUserPreset',
  'applyOptionChange', 'resetOption', 'applyFixes'] as const) {
  const change = useAppStore.getState()[name] as (...args: unknown[]) => Promise<void>;
  useAppStore.setState({ [name]: (...args: unknown[]) => {
    dropStaleSlice();
    return change(...args);
  } });
}
