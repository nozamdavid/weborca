import type { CloudStorage, CloudPresetApi, CloudProfile, CloudRecord, PresetStorageEnvelope } from './types.ts';
import type { UserPreset } from '../presets/types.ts';
import { accountState, journalLocalChanges, presetKey } from './journal.ts';
import { correctList, decodeProfile, encodeRecord, isList, listText, revision, type OptionTypes } from './codec.ts';
import { checkCycles, standalonePreset } from '../presets/effectivePreset.ts';
import { randomId } from '../printers/randomId.ts';

function checkCancelled(signal?: AbortSignal) { signal?.throwIfAborted(); }
function linked(p: { cloudRef?: { accountId: string; id: string } }, accountId: string, id: string) {
  return p.cloudRef?.accountId === accountId && p.cloudRef.id === id;
}
function removeLocal(state: PresetStorageEnvelope, accountId: string, id: string) {
  state.presets = state.presets.filter(p => !linked(p, accountId, id));
}
function install(state: PresetStorageEnvelope, accountId: string, profile: CloudProfile, types: OptionTypes): CloudRecord {
  const decoded = decodeProfile(profile, types);
  const old = accountState(state, accountId).records[profile.id];
  const replaced = state.presets.find(p => linked(p, accountId, profile.id));
  removeLocal(state, accountId, profile.id);
  const preset = decoded.preset;
  const original = preset.name;
  let suffix = 1;
  while (state.presets.some(p => presetKey(p) === presetKey(preset))) preset.name = `${original} (cloud ${suffix++})`;
  preset.cloudRef = { accountId, id: profile.id };
  if (replaced?.id) preset.id = replaced.id;
  const record: CloudRecord = { id: profile.id, preset, serverName: profile.name, serverInherits: preset.inherits, raw: structuredClone(profile.content), revision: profile.updated_time, dirty: false };
  // The server only knows the parent's name. As long as that is the one it had, the parent is the same, also renamed or gone.
  if (old && old.raw.inherits === profile.content.inherits) {
    record.parentId = old.parentId;
    if (old.lostParent) {
      record.lostParent = old.lostParent;
      detach(preset, old.lostParent);
      record.serverInherits = preset.inherits;
    }
  }
  state.presets.push(structuredClone(preset));
  accountState(state, accountId).records[profile.id] = record;
  return record;
}
/** The published version joined every pulled list with ";". Texts have that anyway, so there the list of the profile tells. */
function correctJoinedLists(state: PresetStorageEnvelope, accountId: string, record: CloudRecord, types: OptionTypes) {
  for (const preset of [record.preset, state.presets.find(p => linked(p, accountId, record.id))]) {
    for (const [key, value] of Object.entries(preset?.values ?? {})) {
      const type = types[key]?.type, list = record.raw[key];
      preset!.values[key] = isList(list) && value === list.join(';') ? listText(list, type) : correctList(value, type);
    }
  }
}
/** The presets and records before a change of the cloud, to find what a child had from a parent that is gone afterwards. */
interface Before { presets: UserPreset[]; records: CloudRecord[] }
const before = (state: PresetStorageEnvelope, accountId: string): Before =>
  structuredClone({ presets: state.presets, records: Object.values(accountState(state, accountId).records) });
function nameOnServer(record: CloudRecord) {
  record.serverName ??= typeof record.raw.name === 'string' ? record.raw.name : record.preset.name;
  record.serverInherits ??= typeof record.raw.inherits === 'string' ? record.raw.inherits : record.preset.inherits;
}
/** Writes what `child` had from its lost parent into it, on top of that parent's system preset. */
function detach(child: UserPreset, parent: Pick<UserPreset, 'inherits' | 'values'>) {
  child.inherits = parent.inherits;
  child.values = { ...parent.values, ...child.values };
}
/** Refuses cloud presets that inherit from themselves now, also through others and through changes made here. */
function refuseCircles(state: PresetStorageEnvelope, accountId: string, ids: string[]) {
  checkCycles(ids.flatMap(id => state.presets.find(p => linked(p, accountId, id)) ?? []), state.presets);
}
/**
 * Resolve only this account's cloud children after the complete batch is installed. Deleted ones too: a conflict can still
 * bring them back.
 */
function bindParents(state: PresetStorageEnvelope, accountId: string, old: Before) {
  const records = Object.values(accountState(state, accountId).records);
  for (const record of [...records, ...old.records]) nameOnServer(record);
  for (const record of records) {
    // A known parent is only found by its id. Another preset can have its name by now.
    const { parentId } = record;
    const parentIn = (list: CloudRecord[]) => list.find(p => p.preset.kind === record.preset.kind
      && (parentId ? p.id === parentId : p.serverName === record.serverInherits));
    const parent = parentIn(records.filter(r => !r.deleted));
    const local = state.presets.find(p => linked(p, accountId, record.id));
    const lost = parent ? undefined : parentIn(old.records);
    record.parentId = parent?.id;
    if (lost) {
      const users = [lost.preset, ...old.presets, ...old.records.map(r => r.preset)];
      record.lostParent = standalonePreset(record.preset.kind, lost.preset.name, users);
      for (const preset of [record.preset, local]) if (preset) detach(preset, record.lostParent);
      record.serverInherits = record.preset.inherits;
      continue;
    }
    if (parent) record.serverInherits = parent.serverName;
    record.preset.inherits = parent?.preset.name ?? record.serverInherits!;
    if (local) local.inherits = record.preset.inherits;
  }
  // Presets outside this account can have a parent in it. Those of another account have a journal of their own.
  const next = structuredClone(state.presets);
  for (const [i, child] of next.entries()) {
    if (child.cloudRef?.accountId === accountId) continue;
    const parent = old.presets.find(p => p.kind === child.kind && p.name === child.inherits);
    if (!parent) continue;
    const now = state.presets.find(p => p.id === parent.id);
    for (const preset of child.cloudRef ? [child] : [child, state.presets[i]]) {
      if (now) preset.inherits = now.name; else detach(preset, standalonePreset(parent.kind, parent.name, old.presets));
    }
  }
  journalLocalChanges(state, next);
}
export function createPresetSync(storage: CloudStorage, api: CloudPresetApi, accountId: string,
  optionTypes: () => Promise<OptionTypes> = async () => ({})) {
  const transaction = <T>(fn: (state: PresetStorageEnvelope) => Promise<T> | T, signal?: AbortSignal) => storage.transaction(fn, signal);
  async function activate() {
    await transaction(state => { accountState(state, accountId); state.cloud.activeAccount = accountId; });
  }
  async function deactivate() {
    await transaction(state => { if (state.cloud.activeAccount === accountId) delete state.cloud.activeAccount; });
  }
  async function backupLocal() {
    await transaction(state => {
      accountState(state, accountId);
      const next = structuredClone(state.presets);
      for (const p of next) {
        if (p.cloudRef) continue; // another account's IDs never migrate
        p.cloudRef = { accountId, id: randomId() };
      }
      journalLocalChanges(state, next);
    });
  }
  async function pull(signal?: AbortSignal) {
    // The engine may still be loading. Other tabs need the storage meanwhile.
    const types = await optionTypes();
    return transaction(async state => {
      checkCancelled(signal);
      const account = accountState(state, accountId);
      for (const record of Object.values(account.records)) correctJoinedLists(state, accountId, record, types);
      let full = account.cursor === undefined;
      let result = await api.pull(account.cursor);
      checkCancelled(signal);
      if (result.status === 410) { full = true; result = await api.pull(); checkCancelled(signal); }
      if (result.status === 304) return { changed: false, presets: state.presets };
      if (result.status !== 200) throw new Error('Cloud pull failed. Local checkpoint retained.');
      const data = result.data as { next_cursor: number; upserts: unknown[]; deletes: string[] };
      if (!data || !Array.isArray(data.upserts) || !Array.isArray(data.deletes) || !data.deletes.every(id => typeof id === 'string' && id)) throw new Error('Invalid cloud pull.');
      revision(data.next_cursor);
      // Validate the whole response before changing any local state.
      const profiles = data.upserts.map(p => decodeProfile(p).profile);
      const ids = new Set(profiles.map(p => p.id));
      if (ids.size !== profiles.length || data.deletes.some(id => ids.has(id))) throw new Error('Ambiguous cloud pull.');
      const old = before(state, accountId);
      for (const profile of profiles) {
        const local = account.records[profile.id];
        if (local?.dirty) {
          if (local.revision !== profile.updated_time || local.conflict) local.conflict = { server: profile };
        } else install(state, accountId, profile, types);
      }
      const deleted = new Set(data.deletes);
      if (full) for (const id of Object.keys(account.records)) if (!ids.has(id)) deleted.add(id);
      for (const id of deleted) {
        const local = account.records[id];
        if (!local) continue;
        if (local.dirty) {
          // A new unsent local profile is absent from every full cloud snapshot.
          if (!full || local.revision !== undefined || local.conflict) local.conflict = { server: null };
        } else { removeLocal(state, accountId, id); delete account.records[id]; }
      }
      bindParents(state, accountId, old);
      refuseCircles(state, accountId, [...ids]);
      account.cursor = data.next_cursor;
      return { changed: true, presets: state.presets };
    }, signal);
  }
  async function push(signal?: AbortSignal) {
    // Commit each acknowledgement independently. Failed later requests retain earlier acknowledgements.
    const ids = await transaction(state => Object.values(accountState(state, accountId).records)
      .filter(record => record.dirty && !record.conflict).map(record => record.id), signal);
    const types = ids.length ? await optionTypes() : {};
    for (const id of ids) {
      checkCancelled(signal);
      // Without the signal: the answer to a change that was sent has to be kept, or the next sync takes it for a conflict.
      await transaction(async state => {
        checkCancelled(signal);
        const account = accountState(state, accountId);
        const record = account.records[id];
        if (!record?.dirty || record.conflict) return;
        let result, content: Record<string, unknown> | undefined;
        if (record.deleted) {
          if (record.revision === undefined) { delete account.records[id]; return; }
          result = await api.delete(id);
        } else {
          correctJoinedLists(state, accountId, record, types);
          content = encodeRecord(record, types);
          const body = { id, name: record.serverName ?? record.preset.name, content,
            ...(record.revision === undefined ? {} : { original_updated_time: String(record.revision) }) };
          if (new TextEncoder().encode(JSON.stringify(body)).byteLength > 1_048_576) throw new Error('Preset exceeds 1 MiB.');
          result = await api.push(body, record.force === true);
        }
        if (result.status === 409) {
          const response = result.data as { server_profile?: Partial<CloudProfile> | null } | null;
          const server = response === null ? null : response?.server_profile;
          if (server === undefined) throw new Error('Cloud conflict is missing its server version. Local work retained.');
          if (server?.id !== undefined && server.id !== id) throw new Error('Cloud conflict is about another preset. Local work retained.');
          // Partial server envelopes stay reviewable, but cannot be applied until a pull supplies content.
          record.conflict = { server: server as CloudProfile | null, response: structuredClone(result.data) };
          delete record.force;
          return;
        }
        if (!content) {
          if (![200, 204].includes(result.status)) throw new Error('Cloud deletion failed. Local tombstone retained.');
          const old = before(state, accountId);
          delete account.records[id];
          bindParents(state, accountId, old);
          return;
        }
        if (result.status !== 200) throw new Error('Cloud push failed. Local work retained.');
        const accepted = revision((result.data as { updated_time?: unknown })?.updated_time);
        if (!accepted) throw new Error('Cloud push did not acknowledge a revision.');
        record.revision = accepted; record.dirty = false; record.raw = content; delete record.force; delete record.lostParent;
      });
    }
  }
  /** Resolves the conflict the user was shown. False, and nothing is changed, when the stored record is another one by now. */
  async function resolve(shown: CloudRecord, choice: 'use-cloud' | 'use-local' | 'copy', copyName?: string): Promise<boolean> {
    const types = await optionTypes();
    return transaction(state => {
      const account = accountState(state, accountId);
      const { id } = shown;
      const record = account.records[id];
      if (!record?.conflict || JSON.stringify(record) !== JSON.stringify(shown)) return false;
      const server = record.conflict.server;
      if (choice === 'use-local') {
        if (record.deleted) {
          if (server === null) delete account.records[id];
          else { record.revision = revision(server.updated_time); delete record.conflict; }
          return true;
        }
        record.force = true; delete record.conflict; return true;
      }
      if (server && server.id !== id) throw new Error('Cloud conflict is about another preset. Local work retained.');
      const old = before(state, accountId);
      if (choice === 'copy') {
        if (!copyName?.trim() || state.presets.some(p => p.kind === record.preset.kind && p.name === copyName.trim())) throw new Error('Choose a distinct name for the local copy.');
        const newId = randomId();
        const copy = structuredClone(record);
        copy.id = newId; copy.preset.name = copyName.trim(); copy.preset.cloudRef = { accountId, id: newId };
        copy.serverName = copy.preset.name;
        delete copy.preset.id;
        // Desktop takes the setting id for the profile's own, and finds the other fields again.
        for (const key of ['setting_id', 'base_id', 'user_id', 'created_time', 'updated_time']) delete copy.raw[key];
        delete copy.revision; delete copy.conflict; delete copy.force; copy.dirty = true; copy.deleted = false;
        account.records[newId] = copy; state.presets.push(structuredClone(copy.preset));
      }
      if (server === null) { removeLocal(state, accountId, id); delete account.records[id]; }
      else install(state, accountId, server, types); // rejects incomplete 409 envelopes atomically
      bindParents(state, accountId, old);
      refuseCircles(state, accountId, [id]);
      return true;
    });
  }
  async function snapshot() {
    return transaction(state => structuredClone(accountState(state, accountId)));
  }
  async function importProfiles(profiles: CloudProfile[]) {
    const types = await optionTypes();
    return transaction(state => {
      const decoded = profiles.map(p => decodeProfile(p).profile);
      if (new Set(decoded.map(p => p.id)).size !== decoded.length) throw new Error('Duplicate cloud profile IDs.');
      const account = accountState(state, accountId);
      const old = before(state, accountId);
      for (const profile of decoded) {
        const local = account.records[profile.id];
        if (local?.dirty) local.conflict = { server: profile };
        else install(state, accountId, profile, types);
      }
      bindParents(state, accountId, old);
      refuseCircles(state, accountId, decoded.map(({ id }) => id));
      // Offline imports never acknowledge a server cursor or schedule an upload.
      return state.presets;
    });
  }
  async function exportProfiles() {
    const types = await optionTypes();
    return transaction(state => Object.values(accountState(state, accountId).records).filter(r => !r.deleted).map(r => {
      correctJoinedLists(state, accountId, r, types);
      return { id: r.id, name: r.serverName ?? r.preset.name, content: encodeRecord(r, types), updated_time: r.revision ?? 0 };
    }));
  }
  return { activate, deactivate, backupLocal, pull, push, resolve, snapshot, importProfiles, exportProfiles };
}
