/**
 * Autosave and crash recovery: model or settings changes are written to
 * IndexedDB after a few seconds of calm, and at least once per configured interval.
 * Every tab has its own backup. The next start offers the backups of closed tabs.
 * Saving the project explicitly clears its backup.
 */
import { getEngine, useEngineStatus } from '../engine/orcaEngine';
import { usePrefsStore } from '../prefs/prefsStore';
import { usePlateStore } from '../plate/plateStore';
import { dropOtherDevice, findPresets, followPresets, loadPrinter, persistLastSetup, presetChoice, projectPrinter, select, selectedPresets, selectPresetsUnder, useAppStore } from '../store/appStore';
import type { AppState, PresetChoice, PresetChoices } from '../store/appStore';
import { isInStep, useHistoryStore, capturePlateState, restorePlatesOnEmptyCanvas } from '../history';
import type { HistoryPlateState } from '../history';
import { usePlatesStore } from '../plates/platesStore';
import { isDefaultPlateName } from '../plates/plateName';
import { modifiedSettings } from '../settings/modifiedSettings';
import { listItems } from '../orcaCloud/codec';
import type { PresetKind } from '../presets/types';
import { currentProject, inTurn, useChanges } from '../store/changes';
import { useAutosaveStatus } from './AutosaveStatus';

const DB_NAME = 'orca_autosave_db';
const STORE = 'autosave';
const OPEN_TIMEOUT_MS = 10_000;
const MAX_SESSIONS = 5;
const CALM_MS = 3000;
const VFS_PATH = '/out/autosave.3mf';
/** The nozzles and the bed, which G-code is made for. */
const MACHINE_KEYS = ['nozzle_diameter', 'printable_area', 'printable_height'];
let backupGeneration = 0;
let pendingWrite: Promise<boolean> | undefined;
let startupBaseline: string | undefined;
/** Counts project changes; everything up to savedRevision is backed up or saved. */
let revision = 0;
let savedRevision = 0;
/** The revisions this tab's backup holds and the running writer stores. */
let storedRevision = -1;
let writingRevision = -1;

/** The sessions this tab has, each with the function that lets go of its Web Lock. */
const claimedSessions = new Map<string, () => void>();
/** The key of the backup this start of the engine writes. */
let sessionKey = openSession();
/** The backup restored here. It is dropped in the write that stores this tab's own. */
let restored: SeenBackup | undefined;
/** Whether a change, such as a text being typed, was still on its way when the engine stopped. */
let lostChange = false;
/** A new session for this tab. A Web Lock of that name tells other tabs that it is open. */
function openSession(): string {
  const key = `session-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const isOver = new Promise<void>(resolve => { claimedSessions.set(key, resolve); });
  navigator.locks?.request(key, () => isOver).catch(err => console.warn('[autosave] no session lock:', err));
  return key;
}

/** Takes over a closed session. False when another tab has it open. */
function claimSession(key: string): Promise<boolean> {
  if (claimedSessions.has(key) || !navigator.locks) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    navigator.locks.request(key, { ifAvailable: true }, lock => {
      resolve(!!lock);
      return lock ? new Promise<void>(isOver => { claimedSessions.set(key, isOver); }) : undefined;
    }).catch(reject);
  });
}

/** After a sign-out. The backups of this tab are now like those of a closed one, and the next start writes its own. */
export async function endAutosaveSession(): Promise<void> {
  await pendingWrite?.catch(() => {});
  for (const isOver of claimedSessions.values()) isOver();
  claimedSessions.clear();
  sessionKey = openSession();
  restored = undefined;
  storedRevision = -1;
  useAutosaveStatus.setState({ savedAt: null, startedAt: 0, failed: false });
}

/** Whether no other tab has the session open. A page being reloaded can hold its lock a moment longer. */
async function isSessionClosed(key: string): Promise<boolean> {
  if (claimedSessions.has(key) || !navigator.locks) return true;
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), 500);
  try {
    await navigator.locks.request(key, { signal: wait.signal }, () => {});
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Capture hydrated preferences before readiness exposes project editing. */
export async function initializeAutosaveSession(): Promise<void> {
  // Auth re-entry retains the stores until backup succeeds. Replace their old
  // geometry/plates with this engine's scene before defining its empty baseline.
  await usePlateStore.getState().refreshObjects();
  startupBaseline = captureAutosaveBaseline();
  storedRevision = -1;
  trackChanges();
  savedRevision = revision;
}

export interface AutosaveRecord {
  savedAt: number;
  /** Rises with every write, also while the clock is set back. Earlier releases did not store it. */
  order?: number;
  name?: string;
  objects: number;
  /** A Blob, so that listing the backups does not load them. Earlier releases stored the bytes themselves. */
  bytes?: Blob | Uint8Array;
  plateState?: HistoryPlateState;
  setup?: {
    vendor: string; printer: string; process: string; filaments: string[]; options: Record<string, string>;
    presetConfig?: Record<string, string>;
    overrides?: { process: Record<string, string>; filament: Record<string, string>; printer: Record<string, string> };
    /** The selected presets with what the user's held. Earlier releases stored only the names above. */
    presets?: PresetChoices;
    calibrationChanges?: AppState['calibrationChanges'];
  };
  /** The calibration of the objects on the plate, which a project file does not hold. */
  calibration?: unknown;
}

/** A stored backup without its geometry, which can be very large. */
export type AutosaveSession = Omit<AutosaveRecord, 'bytes'> & { key: string };

const orderOf = (record: Pick<AutosaveRecord, 'savedAt' | 'order'>) => record.order ?? record.savedAt;

/** Which backup was listed or restored. Another tab may write a later one under the same key. */
type SeenBackup = Pick<AutosaveSession, 'key' | 'savedAt' | 'order'>;
const isBackup = (cursor: IDBCursorWithValue, seen?: SeenBackup) =>
  !!seen && cursor.key === seen.key && cursor.value.savedAt === seen.savedAt && cursor.value.order === seen.order;

function hasPlateChanges(state: HistoryPlateState): boolean {
  return state.plates.length !== 1 || state.plates.some(plate =>
    plate.locked || !isDefaultPlateName(plate.name, plate.index) || Object.keys(plate.config).length > 0);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    let failed = false;
    const fail = (error: unknown) => { failed = true; clearTimeout(timer); reject(error); };
    // Browsers can leave an open request unanswered, for example while the site data is being cleared.
    const timer = setTimeout(() => fail(new Error('Browser storage does not respond')), OPEN_TIMEOUT_MS);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onblocked = () => fail(new Error('Browser storage is blocked by another tab'));
    request.onerror = () => fail(request.error);
    request.onsuccess = () => {
      clearTimeout(timer);
      if (failed) request.result.close();
      else resolve(request.result);
    };
  });
}

/**
 * Visits every backup and then runs `finish`, all in one transaction. It rejects, and nothing is changed, when
 * a step throws or the browser refuses it, for example because the disk is full.
 */
async function withBackups(mode: IDBTransactionMode, visit: (cursor: IDBCursorWithValue) => void,
  finish?: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Browser storage failed'));
      const store = tx.objectStore(STORE);
      const request = store.openCursor();
      request.onsuccess = () => {
        try {
          const cursor = request.result;
          if (!cursor) return finish?.(store);
          visit(cursor);
          cursor.continue();
        } catch (err) {
          reject(err);
          tx.abort();
        }
      };
    });
  } finally {
    db.close();
  }
}

async function readSession(key: string): Promise<AutosaveRecord | undefined> {
  let record: AutosaveRecord | undefined;
  await withBackups('readonly', cursor => { if (cursor.key === key) record = cursor.value; });
  return record;
}

function sessionOf(cursor: IDBCursorWithValue): AutosaveSession {
  const { bytes: _, ...session } = cursor.value as AutosaveRecord;
  return { ...session, key: String(cursor.key) };
}

/** The backups of this tab and of closed tabs, newest first. */
export async function listAutosaves(): Promise<AutosaveSession[]> {
  const sessions: AutosaveSession[] = [];
  await withBackups('readonly', cursor => { sessions.push(sessionOf(cursor)); });
  const closed = await Promise.all(sessions.map(session => isSessionClosed(session.key)));
  return sessions.filter((_, index) => closed[index]).sort((a, b) => orderOf(b) - orderOf(a));
}

/** The newest backup this tab could be restored from. */
export async function readAutosave(): Promise<AutosaveRecord | undefined> {
  const [newest] = await listAutosaves();
  return newest && readSession(newest.key);
}

/**
 * Deletes the backup of a closed session, unless another tab has opened the session since.
 * A backup that was written after the given one was listed stays and is returned.
 */
export async function discardAutosave(session: AutosaveSession): Promise<AutosaveSession | undefined> {
  if (session.key === sessionKey || !await claimSession(session.key)) return undefined;
  let newer: AutosaveSession | undefined;
  await withBackups('readwrite', cursor => {
    if (isBackup(cursor, session)) cursor.delete();
    else if (cursor.key === session.key) newer = sessionOf(cursor);
  });
  return newer;
}

/** The backups to offer at startup. Drops the oldest ones, so forgotten sessions do not fill the disk. */
export async function recoverableSessions(): Promise<AutosaveSession[]> {
  // A slice or an import can have backed up the open project before the offer was read.
  const sessions = (await listAutosaves()).filter(session => session.key !== sessionKey);
  // Without Web Locks an old backup may still belong to an open tab, so all are kept and shown.
  if (!navigator.locks) return sessions;
  for (const session of sessions.slice(MAX_SESSIONS)) await discardAutosave(session);
  return sessions.slice(0, MAX_SESSIONS);
}

/**
 * Drops this tab's backup after New Project or an explicit save. Changes made
 * since `upTo`, the revision the save holds, still count as unsaved.
 */
export async function clearAutosave(upTo = revision): Promise<void> {
  savedRevision = Math.max(savedRevision, upTo);
  // A backup of later changes, or of a project opened since, is still needed.
  if (Math.max(storedRevision, writingRevision) > upTo) return;
  // Invalidate an older writer before awaiting IndexedDB so it cannot recreate
  // a discarded project after New Project or an explicit save.
  backupGeneration++;
  storedRevision = -1;
  useAutosaveStatus.setState({ savedAt: null, startedAt: 0 });
  const source = restored;
  restored = undefined;
  // A backup that stays behind is offered once more. That must not fail the caller's save or new project.
  await withBackups('readwrite', cursor => { if (cursor.key === sessionKey || isBackup(cursor, source)) cursor.delete(); })
    .catch(err => console.warn('[autosave] could not remove the backup:', err));
}

export const autosaveRevision = () => revision;

/**
 * Called after an explicit save, with the revision and the project it holds. The browser does not say when a download was
 * canceled, so the backup is dropped only when Recent Files has a copy. Otherwise it stays, and gets the changes it lacks.
 */
export async function projectSaved(upTo: number, project: number, copied: boolean): Promise<void> {
  // Another project has been opened or restored since, with a backup of its own.
  if (project !== currentProject()) return;
  if (copied) await clearAutosave(upTo);
  // Without autosave nothing would ever count as saved.
  else if (!usePrefsStore.getState().general.autosave) savedRevision = Math.max(savedRevision, upTo);
}

/**
 * Backs up the project, unless this revision is already saved or backed up. Returns whether this tab's backup holds it.
 * Exports take turns. Background writers check again that the app is idle when their turn comes.
 */
export function writeAutosave(requireIdle = false): Promise<boolean> {
  const previous = pendingWrite;
  const generation = backupGeneration;
  const write = (async () => {
    if (previous) { try { await previous; } catch { /* Retry with the current project. */ } }
    if (generation !== backupGeneration) return false;
    if (revision === savedRevision) return storedRevision === revision;
    if (requireIdle && !canFlushAutosave()) return false;
    return writeAutosaveRecord();
  })();
  pendingWrite = write;
  return write.finally(() => { if (pendingWrite === write) pendingWrite = undefined; });
}

/** What a sign-out leaves behind when the engine has no project to back up any more. The sign-in pages are in English only. */
export function describeLastBackup(): string {
  const { savedAt } = useAutosaveStatus.getState();
  const problem = useEngineStatus.getState().stopped ? 'The slicing engine had stopped' : 'The last change had failed halfway';
  if (!lostChange && (revision === savedRevision || isAtStartupBaseline())) return `${problem}. Your changes were saved before that.`;
  return savedAt
    ? `${problem}. The backup from ${new Date(savedAt).toLocaleString()} is kept. Changes made after it are lost.`
    : `${problem} before a backup was made. Changes you had not saved are lost.`;
}

/** Backs up again after a failure. The warning stays when the app is too busy for it. */
export async function retryAutosave(): Promise<void> {
  if (await writeAutosave() || revision !== savedRevision) return;
  // With nothing to back up, it is enough that the storage answers.
  await listAutosaves();
  useAutosaveStatus.setState({ failed: false });
}

async function writeAutosaveRecord(): Promise<boolean> {
  const generation = backupGeneration;
  const pending = revision;
  // Another project can be restored, or a new session begin, before this one is stored.
  const key = sessionKey;
  const source = restored;
  const objects = usePlateStore.getState().objects.length;
  const app = useAppStore.getState();
  // Out of step, the engine may hold another project than the one on screen, so the last backup stays.
  if (!app.isEngineReady || useEngineStatus.getState().stopped || app.isSelectingPreset || useChanges.getState().pending || !isInStep()) return false;
  // Restored device/user presets are already durable preferences. Forced auth
  // cleanup uses this same writer, even when periodic autosave is disabled.
  if (objects === 0 && captureAutosaveBaseline() === startupBaseline) {
    // A return to the initial empty project must retire this session's geometry,
    // but an untouched engine must never delete an unanswered older recovery.
    if (storedRevision >= 0 || restored) await clearAutosave();
    savedRevision = Math.max(savedRevision, pending);
    return false;
  }
  const plateState = capturePlateState();
  const changedOptions = Object.fromEntries(Object.entries(app.currentConfig).filter(([key, value]) => value !== app.presetConfig[key]));
  const options = {
    ...app.processOverrides, ...app.filamentOverrides, ...app.printerOverrides,
    ...changedOptions
  };
  const { printer: userPrinter, process: userProcess, filaments: userFilaments } = app.selectedUserPresets;
  const hasUserPreset = [userPrinter, userProcess, ...userFilaments].some(Boolean);
  if (startupBaseline === undefined && objects === 0 && Object.keys(changedOptions).length === 0 && !hasUserPreset && !hasPlateChanges(plateState)) {
    await clearAutosave();
    return false;
  }
  const setup = {
    vendor: app.selectedVendor, printer: app.selectedPrinter, process: app.selectedProcess,
    filaments: [...app.selectedFilaments], options,
    presetConfig: { ...app.presetConfig },
    overrides: { process: { ...app.processOverrides }, filament: { ...app.filamentOverrides }, printer: { ...app.printerOverrides } },
    presets: selectedPresets(app), calibrationChanges: app.calibrationChanges
  };
  useAutosaveStatus.setState({ saving: true, startedAt: Date.now() });
  writingRevision = pending;
  try {
    let bytes: Blob | undefined;
    let calibration: unknown;
    if (objects > 0) {
      const engine = await getEngine();
      // A text may show up in the model while it is being typed.
      if (useChanges.getState().pending) return false;
      // Both calls are queued at once, so that no change gets in between. A failed read must not look like no calibration.
      [, calibration] = await Promise.all([
        // Recovery backups favor quick saves over the smallest downloadable archive.
        engine.call('saveProject', { path: VFS_PATH, compressionLevel: 2 }),
        engine.call('getCalibration', {}).catch(err => {
          // Engine builds from before 2026-12-23 do not know this call.
          if (!/unknown operation/i.test(String(err))) throw err;
        })
      ]);
      bytes = new Blob([await engine.readFile(VFS_PATH) as BlobPart]);
    }
    if (generation !== backupGeneration) return false;
    const name = app.modelFile?.name;
    let highest = 0;
    await withBackups('readwrite', cursor => {
      highest = Math.max(highest, orderOf(cursor.value));
      if (isBackup(cursor, source)) cursor.delete();
    }, store => {
      if (generation !== backupGeneration) return;
      const savedAt = Date.now();
      const order = Math.max(savedAt, highest + 1);
      store.put({ savedAt, order, name, objects, bytes, setup, plateState, calibration } satisfies AutosaveRecord, key);
    });
    if (generation !== backupGeneration) return false;
    if (restored === source) restored = undefined;
    storedRevision = pending;
    savedRevision = Math.max(savedRevision, pending);
    useAutosaveStatus.setState({ savedAt: Date.now(), failed: false });
    return true;
  } catch (err) {
    console.warn('[autosave] failed:', err);
    useAutosaveStatus.setState({ failed: true });
    throw err;
  } finally {
    writingRevision = -1;
    useAutosaveStatus.setState({ saving: false });
  }
}

const systemName = ({ name, user }: PresetChoice) => user?.system ?? name;

/** The presets of a backup by the names they have now. A user preset that is gone, or stands for something else now, gives way to the system preset under it. */
function savedPresets({ presets, printer, process, filaments, presetConfig = {} }: NonNullable<AutosaveRecord['setup']>): PresetChoices {
  if (presets) {
    const now = followPresets(presets, useAppStore.getState().userPresets);
    const { name, user } = now.printer, today = presetChoice('printer', name).user;
    const sameMachine = today?.system === user?.system && MACHINE_KEYS.every(key => today?.values[key] === user?.values[key]);
    return sameMachine ? now : { ...now, printer: { name: systemName(now.printer) } };
  }
  // Earlier releases stored the names, and among the settings the system presets under them.
  const own = (kind: PresetKind, name: string, system?: string) => {
    const today = presetChoice(kind, name);
    return !system || systemName(today) === system ? today : { name: system };
  };
  const materials = listItems(presetConfig.filament_settings_id ?? '');
  return { printer: own('printer', printer, presetConfig.printer_settings_id), process: own('process', process, presetConfig.print_settings_id),
    filaments: filaments.map((name, slot) => own('filament', name, materials[slot])) };
}

/** Refuses a backup whose printer the engine does not know, or whose project file is for another one. The open project stays as it is. */
async function checkPrinter(setup: NonNullable<AutosaveRecord['setup']>, bytes: AutosaveRecord['bytes']): Promise<void> {
  const printer = systemName(savedPresets(setup).printer);
  const known = async (name: string) => (await loadPrinter({ vendor: setup.vendor, printer: name })).printer;
  if (!bytes) { await known(printer); return; }
  const own = projectPrinter(new Uint8Array(await new Blob([bytes as BlobPart]).arrayBuffer()));
  // The file can bring a printer that the engine only knows once it is open.
  if (!own || own === printer) return;
  const [inFile, inSettings] = [await known(own).catch(() => ''), await known(printer).catch(() => '')];
  if (inFile && inSettings && inFile !== inSettings) throw new Error('The backup could not be opened');
}

/** Puts the presets, the edits and the calibration of a backup on what was opened from it. In one turn, so that the user presets are the ones of now. */
async function restoreSettings(setup: NonNullable<AutosaveRecord['setup']>, { bytes, calibration }: AutosaveRecord): Promise<void> {
  const engine = await getEngine();
  const { currentConfig, layout } = useAppStore.getState();
  const { wipe_tower_x, wipe_tower_y } = currentConfig;
  // As for an undo step, the file knows the place of the prime tower.
  const config: Record<string, string> = { ...(bytes && currentConfig), ...setup.presetConfig, ...setup.options, ...(bytes && { wipe_tower_x, wipe_tower_y }) };
  const saved = savedPresets(setup);
  // A project file names the system presets. Without one they come from the backup, or from the printer when they are gone.
  const now = bytes ? selectedPresets() : { printer: saved.printer,
    ...await findPresets(saved.printer, { process: saved.process.name, filaments: saved.filaments.map(({ name }) => name) }) };
  /** The user's preset, unless the system preset under it is gone. Then its values stay as edits. */
  const usersOwn = async (kind: PresetKind, preset?: PresetChoice) => preset?.user &&
    engine.call('resolvePreset', { kind, name: preset.user.system }).then(() => preset, () => undefined);
  const [printer, process, filaments] = await Promise.all([usersOwn('printer', saved.printer), usersOwn('process', saved.process),
    Promise.all(now.filaments.map((_, slot) => usersOwn('filament', saved.filaments[slot])))]);
  /** `replaced` are the kinds of presets that have changed since the backup. The system presets under them are selected. */
  const apply = (replaced: string[]) => {
    const own = (kind: string, preset: PresetChoice | undefined, current: PresetChoice) =>
      replaced.includes(kind) ? { name: systemName(current) } : preset ?? current;
    return selectPresetsUnder(config, {
      printer: own('printer', printer, now.printer), process: own('print', process, now.process),
      filaments: now.filaments.map((current, slot) => own('filament', filaments[slot], current))
    }, { calibrationChanges: setup.calibrationChanges ?? {} });
  };
  await apply([]);
  if (!setup.presets) {
    // Earlier releases saved only names, and another preset can have the name by now. Save must not write into that one.
    const replaced = modifiedSettings(layout, useAppStore.getState().presetConfig, setup.presetConfig ?? {}).map(({ tab }) => tab);
    if (replaced.length) await apply(replaced);
  }
  // G-code for another bed or nozzle can damage a printer.
  const { currentConfig: restored } = useAppStore.getState();
  if (MACHINE_KEYS.some(key => key in config && restored[key] !== config[key])) throw new Error('The backup could not be opened');
  if (calibration) await engine.call('setCalibration', { calibration });
}

/**
 * Opens the backup of a closed session in place of the open project, which the user has agreed to lose.
 * False when another tab has opened or discarded it since.
 */
export async function restoreAutosave(key: string): Promise<boolean> {
  // A write that is still running belongs to the open project, and none that waits behind it is needed any more.
  await pendingWrite?.catch(() => {});
  backupGeneration++;
  const record = await claimSession(key) && await readSession(key);
  if (!record) return false;
  const { setup } = record;
  // What can fail comes first: a backup that does not open leaves the open project as it is.
  if (setup) await inTurn(() => checkPrinter(setup, record.bytes));
  if (record.bytes) {
    useAppStore.setState({ sessionRecovery: 'restoring' });
    if (!await useAppStore.getState().openProjectFile(new File([record.bytes as BlobPart], 'Recovered project.3mf'))) {
      throw new Error(useAppStore.getState().engineError ?? 'The backup could not be opened');
    }
  } else {
    if (!await (await import('./projectActions')).closeProject()) throw new Error('The open project could not be closed');
    useAppStore.setState({ sessionRecovery: 'restoring' });
    // The plates come before the settings, as in an undo step: the prime tower has a place on each of them.
    if (record.plateState) await restorePlatesOnEmptyCanvas(await getEngine(), record.plateState);
  }
  if (setup) await select(() => restoreSettings(setup, record));
  if (!record.bytes) {
    // Without a project, the selection is also the one the next start begins with.
    dropOtherDevice();
    persistLastSetup();
  } else if (record.plateState) usePlatesStore.getState().setActivePlate(record.plateState.activePlateIndex);
  const error = useAppStore.getState().engineError;
  if (error) throw new Error(error);
  // The first undo step holds what was recovered, also its calibration and plates.
  const { clearHistory, commitTransaction } = useHistoryStore.getState();
  await clearHistory();
  await commitTransaction('Recover project').catch(() => {});
  // The project that was open before is gone, and so is its backup.
  await clearAutosave();
  restored = { key, savedAt: record.savedAt, order: record.order };
  useAutosaveStatus.setState({ savedAt: record.savedAt });
  return true;
}

/** The plates for a comparison. Their numbers change from start to start. */
function normalizedPlates(state: HistoryPlateState) {
  return { plates: state.plates.map(plate => ({ ...plate, id: undefined, filamentMaps: plate.filamentMaps ?? [] })), activePlateIndex: state.activePlateIndex };
}

/** Retire only legacy empty backups whose recovered state is already hydrated. */
export function isRedundantAutosave(record: AutosaveSession): boolean {
  return isRedundantAutosaveRecord(record, startupBaseline);
}

export function isRedundantAutosaveRecord(record: AutosaveRecord, baselineJson: string | undefined): boolean {
  if (baselineJson === undefined || record.objects !== 0 || record.bytes !== undefined ||
      !record.setup?.presetConfig || !Object.keys(record.setup.presetConfig).length || !record.plateState) return false;
  const baseline = JSON.parse(baselineJson);
  const setup = record.setup;
  const values = { ...setup.presetConfig, ...setup.overrides?.process,
    ...setup.overrides?.filament, ...setup.overrides?.printer, ...setup.options };
  return setup.vendor === baseline.vendor && setup.printer === baseline.printer && setup.process === baseline.process &&
    JSON.stringify(setup.filaments) === JSON.stringify(baseline.filaments) &&
    Object.entries(values).every(([key, value]) => value === baseline.config[key]) &&
    JSON.stringify(normalizedPlates(record.plateState)) === JSON.stringify(baseline.plates);
}

/** Startup device preferences are a baseline, rather than unsaved project edits. */
export function isAtStartupBaseline(): boolean {
  return startupBaseline !== undefined && captureAutosaveBaseline() === startupBaseline;
}

export function captureAutosaveBaseline(): string {
  const app = useAppStore.getState();
  return JSON.stringify({
    config: app.currentConfig,
    vendor: app.selectedVendor,
    printer: app.selectedPrinter, process: app.selectedProcess, filaments: app.selectedFilaments,
    objects: usePlateStore.getState().objects,
    // Native listPlates hydrates an absent map as []; both mean no mapping.
    plates: normalizedPlates(capturePlateState())
  });
}

function canFlushAutosave(): boolean {
  const app = useAppStore.getState();
  return usePrefsStore.getState().general.autosave && app.isEngineReady && !useEngineStatus.getState().stopped &&
    !app.isSlicing && !app.isModelLoading && !app.isSelectingPreset &&
    !Object.keys(app.pendingOptions).length && !useHistoryStore.getState().isRestoring && !useChanges.getState().pending && isInStep();
}

/** Whether leaving now would lose changes, including those still on their way to the engine. */
function hasUnsavedChanges(): boolean {
  if (!useAppStore.getState().isEngineReady || useEngineStatus.getState().stopped) return false;
  return useChanges.getState().pending > 0 || (revision !== savedRevision && !isAtStartupBaseline());
}

let tracking = false;
/** Set while autosave runs. A checkpoint is saved as soon as the app is idle, without waiting for calm. */
let scheduleSave: ((checkpoint: boolean) => void) | undefined;

/** Counts project changes and asks before unsaved ones are left, from the first moment the project can be edited. */
function trackChanges(): void {
  if (tracking) return;
  tracking = true;
  let completedFilaments = [...useAppStore.getState().selectedFilaments];
  const markDirty = (checkpoint = false) => { revision++; scheduleSave?.(checkpoint); };
  usePlateStore.subscribe((state, previous) => {
    if (state.objects === previous.objects) return;
    // Emptying the plate replaces the geometry backup with the remaining settings immediately.
    const emptied = state.objects.length === 0 && previous.objects.length > 0;
    markDirty(emptied || state.objects.length > previous.objects.length);
  });
  useAppStore.subscribe((state, previous) => {
    const configChanged = state.currentConfig !== previous.currentConfig;
    let filamentChanged = false;
    if (configChanged) {
      // System selection publishes its label before awaiting native config.
      // Checkpoint only the completed config publication, never that mixed state.
      filamentChanged = state.selectedFilaments.length !== completedFilaments.length ||
        state.selectedFilaments.some((name, slot) => name !== completedFilaments[slot]);
      if (filamentChanged) completedFilaments = [...state.selectedFilaments];
    }
    const imported = previous.isModelLoading && !state.isModelLoading && usePlateStore.getState().objects.length > 0;
    if (configChanged || imported) markDirty(filamentChanged || imported);
  });
  usePlatesStore.subscribe((state, previous) => {
    if (state.plates !== previous.plates || state.activePlateIndex !== previous.activePlateIndex) markDirty();
  });
  useHistoryStore.subscribe((state, previous) => {
    if (state.currentSnapshot !== previous.currentSnapshot) markDirty();
  });
  useEngineStatus.subscribe((state, previous) => {
    if (state.stopped !== previous.stopped) lostChange = state.stopped && useChanges.getState().pending > 0;
  });
  window.addEventListener('beforeunload', event => {
    if (!hasUnsavedChanges()) return;
    event.preventDefault();
    event.returnValue = '';
  });
}

/** Saves after a few seconds of calm, and at once after imports and filament changes. */
export function startAutosave(intervalMs?: number): () => void {
  let saving = false;
  let urgentSave = false;
  let stopped = false;
  let saveMs = 0;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const period = () => intervalMs ?? Math.max(5, Math.min(3600, usePrefsStore.getState().general.autosaveIntervalSeconds || 60)) * 1000;
  const flush = async () => {
    if (stopped || revision === savedRevision) { urgentSave = false; return; }
    if (saving || !canFlushAutosave()) { urgentSave = true; return; }
    saving = true;
    urgentSave = false;
    const startedAt = performance.now();
    try {
      // A queued writer may have become busy, disabled or outdated before its turn.
      if (await writeAutosave(true)) saveMs = performance.now() - startedAt;
      else urgentSave = true;
    } catch { /* The writer reported it. The next change or interval tries again. */ }
    finally {
      saving = false;
      if (urgentSave) void flush();
    }
  };
  scheduleSave = checkpoint => {
    if (checkpoint && !useHistoryStore.getState().isRestoring) urgentSave = true;
    // The engine cannot edit while it saves, so a slow save of a large project waits for a longer calm.
    const calm = Math.min(period(), Math.max(CALM_MS, 10 * saveMs));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void flush(), urgentSave ? 0 : calm);
  };
  // What blocked an urgent save shows in these stores when it ends.
  const retry = () => { if (urgentSave) void flush(); };
  const unsubscribe = [useAppStore.subscribe(retry), useHistoryStore.subscribe(retry), useChanges.subscribe(retry)];
  // Changes may arrive between engine readiness and the asynchronous recovery lookup finishing.
  if (revision !== savedRevision) scheduleSave(false);
  let timer = setInterval(() => void flush(), period());
  unsubscribe.push(usePrefsStore.subscribe((state, previous) => {
    if (state.general.autosaveIntervalSeconds !== previous.general.autosaveIntervalSeconds) {
      clearInterval(timer);
      timer = setInterval(() => void flush(), period());
    }
    if (state.general.autosave && !previous.general.autosave) void flush();
  }));
  const onHidden = () => { if (document.visibilityState === 'hidden') void flush(); };
  const onLeave = () => void flush();
  document.addEventListener('visibilitychange', onHidden);
  window.addEventListener('pagehide', onLeave);
  window.addEventListener('beforeunload', onLeave);
  return () => {
    stopped = true;
    scheduleSave = undefined;
    clearInterval(timer);
    clearTimeout(saveTimer);
    for (const stop of unsubscribe) stop();
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('pagehide', onLeave);
    window.removeEventListener('beforeunload', onLeave);
  };
}

// Test hook, like the other stores exposed on window.
if (typeof window !== 'undefined') (window as any).__autosave = { writeAutosave, readAutosave, clearAutosave };
