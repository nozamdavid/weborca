export type PresetKind = 'process' | 'filament' | 'printer';

export interface UserPreset {
  /** Given out by the preset storage. It stays with the preset; the name is a label that any tab can change. */
  id?: string;
  cloudRef?: { accountId: string; id: string };
  name: string;
  kind: PresetKind;
  inherits: string;
  values: Record<string, string>;
}

export type ConflictStrategy = 'overwrite' | 'rename' | 'skip';

export interface PresetBundle {
  format: 'orcaslicer-web-preset-bundle';
  version: 1;
  exportedAt: string;
  generator?: string;
  description?: string;
  presets: UserPreset[];
}

export interface ImportBundleResult {
  success: boolean;
  message: string;
  allPresets: UserPreset[];
  importedCount: number;
  skippedCount: number;
  renamedCount: number;
  overwrittenCount: number;
  renamedItems: Array<{ original: string; newName: string; kind: PresetKind }>;
}
