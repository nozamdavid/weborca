/**
 * @file types.ts
 * Types for OrcaSlicer Web History / Undo-Redo system.
 */

export interface HistoryInstanceSelection {
  objectName?: string;
  objectIndex?: number;
  instanceIndex?: number;
}

export interface HistorySelection {
  objectName?: string;
  objectIndex?: number;
  instanceIndex?: number;
  volumeId?: number;
  volumeIndex?: number;
  /** Ordered selected instances: the primary selection first, then extras. */
  instances?: HistoryInstanceSelection[];
}

export interface HistoryPlateInfo {
  id: number;
  index: number;
  name: string;
  locked: boolean;
  config: Record<string, string>;
  filamentMaps?: number[];
}

export interface HistoryPlateState {
  plates: HistoryPlateInfo[];
  activePlateIndex: number;
}

/** The selected presets and all settings. `currentConfig` is the engine's own list, which also names its presets. */
export type HistorySettings = Record<'selection' | 'selectedUserPresets' | 'calibrationChanges' | 'currentConfig', Record<string, any>>;

export interface HistorySnapshot {
  id: string;
  description: string;
  timestamp: number;
  isEmpty: boolean;
  filePath?: string; // Path in MEMFS, e.g. /out/undo_slot_0.3mf
  slotId?: number;
  byteSize: number;
  selection: HistorySelection | null;
  modelFileName: string | null;
  plateState?: HistoryPlateState;
  /** The calibration of the objects on the plate, which a project file does not hold, and the printer it is for. */
  calibration?: { state: unknown; printer: string };
  /**
   * Only for a step that changed settings itself, such as a calibration or removing a filament. Undo and redo put later
   * values into `before` and `after`. `slots` stays: whether the step changed the number of filaments.
   */
  settingsChange?: { before: HistorySettings; after: HistorySettings; slots: boolean };
}

export interface EditOptions {
  /** The G-code stays as it is, for example after a plate was renamed. */
  keepSlice?: boolean;
  /** `captureSettings()` from before a step that changes settings itself. */
  settingsBefore?: HistorySettings;
  /** Part of the text being typed. All other steps wait until that is settled. */
  openEdit?: boolean;
  /** The plate is saved again in place of the current step, without a step of its own. */
  replace?: boolean;
}

export interface HistoryStoreState {
  past: HistorySnapshot[];
  future: HistorySnapshot[];
  currentSnapshot: HistorySnapshot | null;
  isRestoring: boolean;
  /** Undo, a removed filament or opening a project failed and could not be taken back: the engine has another project than the screen shows. */
  outOfStep: boolean;
  /** The same for the selected presets and settings. The next selection that works ends it. */
  settingsOutOfStep: boolean;
  canUndo: boolean;
  canRedo: boolean;
  maxSnapshots: number;
  maxBytes: number;
  totalRetainedBytes: number;

  // Actions
  initHistory: () => Promise<void>;
  /**
   * Runs `change` and records it as one undo step. Edits, undo and redo take turns, so `change` must not call another
   * edit. The slice is dropped at once. When `change` returns false, nothing changed and there is no step.
   */
  edit: <T>(description: string, change: () => Promise<T>, options?: EditOptions) => Promise<T>;
  /** Records an edit that has already been made. */
  commitTransaction: (description: string, options?: EditOptions) => Promise<void>;
  undo: () => Promise<boolean>;
  redo: () => Promise<boolean>;
  clearHistory: () => Promise<void>;
}
