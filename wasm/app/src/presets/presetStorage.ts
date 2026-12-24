/** Presets and cloud journals commit together in one OPFS/localStorage envelope. */
import type { UserPreset } from './types.ts';
import type { PresetStorageEnvelope } from '../orcaCloud/types.ts';
import { journalLocalChanges } from '../orcaCloud/journal.ts';
import { randomId } from '../printers/randomId.ts';
import { checkCycles } from './effectivePreset.ts';
import { applyEdits, type PresetEdits } from './presetEdits.ts';
const FILE = 'user_presets.json';
const KEY = 'orca_user_presets';
const VERSION = 3;
let queue = Promise.resolve();
async function lock<T>(work: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    if (typeof navigator === 'undefined' || !navigator.locks) return await work();
    // Tabs of the published version 2 use this lock too. An import there still writes the whole list that tab knows.
    return await navigator.locks.request('orca-user-presets', work);
  };
  const result = queue.then(run, run);
  queue = result.then(() => {}, () => {});
  return result;
}
async function handle(create: boolean): Promise<FileSystemFileHandle | null> {
  try { return await navigator.storage.getDirectory().then(root => root.getFileHandle(FILE, { create })); }
  catch { return null; }
}
function envelope(raw: string, timestamp = 0): PresetStorageEnvelope {
  const value = JSON.parse(raw);
  const state = Array.isArray(value) ? { presets: value, updatedAt: timestamp } : value;
  if (!Array.isArray(state.presets)) throw new Error('Invalid preset storage.');
  return { version: VERSION, updatedAt: state.updatedAt || timestamp, presets: state.presets, cloud: state.cloud ?? { accounts: {} } };
}
async function read(): Promise<PresetStorageEnvelope> {
  let opfs: PresetStorageEnvelope | undefined, fallback: PresetStorageEnvelope | undefined;
  try { const h = await handle(false); if (h) { const file = await h.getFile(); opfs = envelope(await file.text(), file.lastModified); } } catch { /* fallback */ }
  try { const raw = localStorage.getItem(KEY); if (raw) fallback = envelope(raw, Number(localStorage.getItem('orca_user_presets_ts')) || 0); } catch { /* OPFS */ }
  return fallback && (!opfs || fallback.updatedAt > opfs.updatedAt) ? fallback : opfs ?? fallback ?? { version: VERSION, updatedAt: 0, presets: [], cloud: { accounts: {} } };
}
async function write(state: PresetStorageEnvelope, signal?: AbortSignal) {
  state.updatedAt = Math.max(Date.now(), state.updatedAt + 1);
  const text = JSON.stringify(state);
  let saved = false;
  try {
    const h = await handle(true);
    signal?.throwIfAborted();
    if (h) {
      const stream = await h.createWritable();
      await stream.write(text);
      if (signal?.aborted) { await stream.abort(); signal.throwIfAborted(); }
      await stream.close(); saved = true;
    }
  } catch { /* use fallback; never publish a checkpoint after both writes fail */ }
  signal?.throwIfAborted();
  try { localStorage.setItem(KEY, text); saved = true; } catch { /* OPFS may have committed */ }
  if (!saved) throw new Error('Unable to save presets and cloud journal durably.');
}
function giveIds(presets: UserPreset[]) { for (const p of presets) p.id ??= randomId(); }
export async function transactPresetStorage<T>(work: (state: PresetStorageEnvelope) => Promise<T> | T, signal?: AbortSignal): Promise<T> {
  return lock(async () => {
    const state = await read();
    signal?.throwIfAborted();
    const original = signal ? structuredClone(state) : undefined;
    if (typeof navigator !== 'undefined' && !navigator.locks && (state.cloud.activeAccount || Object.keys(state.cloud.accounts).length)) {
      throw new Error('Cloud sync requires browser Web Locks. Use a supported HTTPS browser.');
    }
    giveIds(state.presets);
    const result = await work(state);
    giveIds(state.presets);
    if (typeof navigator !== 'undefined' && !navigator.locks && Object.keys(state.cloud.accounts).length) {
      throw new Error('Cloud sync requires browser Web Locks. Use a supported HTTPS browser.');
    }
    try { await write(state, signal); }
    catch (error) {
      // close() may already have committed while cancellation arrived. Restore
      // under the same lock before another transaction can observe enrollment.
      // The later time wins if only one of the two places takes it.
      if (signal?.aborted && original) await write({ ...original, updatedAt: state.updatedAt });
      throw error;
    }
    return result;
  });
}
export async function loadUserPresets(): Promise<UserPreset[]> {
  const { presets } = await lock(read);
  // Every action names its preset by id, so a preset of an earlier version gets one on its first load.
  return presets.every(p => p.id) ? presets : transactPresetStorage(state => state.presets).catch(() => presets);
}
/** Merges an import into the stored presets, which another tab may have changed since this one loaded them. */
export async function mergeUserPresets<T extends { allPresets: UserPreset[] }>(merge: (stored: UserPreset[]) => T): Promise<T> {
  return transactPresetStorage(state => {
    const stored = structuredClone(state.presets);
    const known = new Set(stored);
    const result = merge(stored);
    checkCycles(result.allPresets.filter(p => !known.has(p)), result.allPresets);
    journalLocalChanges(state, result.allPresets);
    return result;
  });
}
/** The preset an action is about has gone since the tab loaded it. */
export class PresetDeletedError extends Error {
  constructor(name: string) { super(`'${name}' was deleted in another tab.`); }
}
/** The stored preset that this tab knows as `preset`. */
function find(presets: UserPreset[], preset: UserPreset): UserPreset {
  const stored = presets.find(p => p.id === preset.id);
  if (!stored) throw new PresetDeletedError(preset.name);
  return stored;
}
function checkName(presets: UserPreset[], { kind, id }: Pick<UserPreset, 'kind' | 'id'>, name: string) {
  if (!name) throw new Error('Preset name cannot be empty');
  if (presets.some(p => p.kind === kind && p.name === name && (!id || p.id !== id))) throw new Error(`Preset '${name}' already exists`);
}
function addPreset(presets: UserPreset[], { kind, inherits, values }: UserPreset, name: string): UserPreset {
  checkName(presets, { kind }, name);
  const preset = { name, kind, inherits, values: { ...values } };
  presets.push(preset);
  return preset;
}
/** Saves `edits` to the stored preset, which other tabs and the cloud may have changed as well. One without an id is new. */
export async function saveUserPreset(preset: UserPreset, edits?: PresetEdits): Promise<UserPreset[]> {
  return transactPresetStorage(state => {
    const next = structuredClone(state.presets);
    const stored = preset.id ? find(next, preset) : addPreset(next, preset, preset.name.trim());
    if (edits) applyEdits(stored, edits, next);
    journalLocalChanges(state, next); return next;
  });
}
export async function deleteUserPreset(preset: UserPreset): Promise<UserPreset[]> {
  return transactPresetStorage(state => {
    const { id, kind, name } = find(state.presets, preset);
    if (state.presets.some(p => p.kind === kind && p.inherits === name)) throw new Error(`Cannot delete '${name}': other presets inherit from it.`);
    const next = state.presets.filter(p => p.id !== id);
    journalLocalChanges(state, next); return next;
  });
}
export async function renameUserPreset(preset: UserPreset, newName: string): Promise<UserPreset[]> {
  return transactPresetStorage(state => {
    const next = structuredClone(state.presets);
    const stored = find(next, preset);
    checkName(next, stored, newName.trim());
    stored.name = newName.trim();
    journalLocalChanges(state, next); return next;
  });
}
/** Gives a preset another parent, one of the user's presets or a system preset by name. It keeps its own settings. */
export async function rebaseUserPreset(preset: UserPreset, parent: UserPreset | string): Promise<UserPreset[]> {
  const { allPresets } = await mergeUserPresets(stored => {
    const target = find(stored, preset), inherits = typeof parent === 'string' ? parent : find(stored, parent).name;
    return { allPresets: stored.map(p => p === target ? { ...p, inherits } : p) };
  });
  return allPresets;
}
/** With `edits` the copy has them, and the original stays as it is stored. */
export async function duplicateUserPreset(preset: UserPreset, newName: string, edits?: PresetEdits): Promise<UserPreset[]> {
  return transactPresetStorage(state => {
    const next = structuredClone(state.presets);
    const copy = addPreset(next, find(next, preset), newName.trim());
    if (edits) applyEdits(copy, edits, next);
    journalLocalChanges(state, next); return next;
  });
}
