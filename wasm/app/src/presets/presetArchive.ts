/**
 * @file presetArchive.ts
 * Import and export module for native OrcaSlicer desktop preset archives (.orca_printer, .orca_filament, .zip)
 * and single presets (.json, .ini), with exact desktop compatibility:
 * - Desktop bundle_structure.json layout for printer and filament bundles
 * - Full legacy key & value migration matching PrintConfigDef::handle_legacy
 * - Atomic validation leaving state untouched on error
 * - Conflict resolution and system preset immutability preservation
 */

import { zipSync, strToU8, strFromU8 } from 'fflate';
import type { UserPreset, PresetKind, PresetBundle } from './types';
import { parsePreset } from '../engine/orcaEngine';
import { correctLists, isList, listItems, listText, unescapeText } from '../orcaCloud/codec';
import { unzipFiles } from '../shell/archiveModels';
import { useAppStore } from '../store/appStore';
import { normalizePersistedOptions } from './compatiblePresets';
import { standalonePreset } from './effectivePreset';
import { validatePresetBundle, BUNDLE_FORMAT, BUNDLE_BOUNDARY_NOTE } from './presetBundle';

export const SENSITIVE_PRINTER_KEYS = new Set([
  'print_host',
  'print_host_webui',
  'printhost_apikey',
  'printhost_cafile',
  'printhost_user',
  'printhost_password',
  'printhost_port'
]);

/** Everyone's own export has to come back in, so this is far above the number of presets people have. */
const MAX_PRESETS = 2000;

export const METADATA_KEYS = new Set([
  'name', 'type', 'from', 'version', 'setting_id', 'filament_id',
  'base_id', 'user_id', 'instantiation', 'inherits', 'include',
  'is_custom_defined', 'url', 'description', 'created_time', 'updated_time',
  'printer_settings_id', 'filament_settings_id', 'print_settings_id'
]);

/** Loads preset values through the engine (desktop's loader and legacy migration), minus metadata keys. */
async function loadPresetValues(format: 'json' | 'ini', text: string): Promise<Record<string, string>> {
  const { config } = await parsePreset(format, text);
  return Object.fromEntries(Object.entries(config).filter(([k]) => !METADATA_KEYS.has(k)));
}

const toIni = (values: Record<string, string>) =>
  Object.entries(values).map(([k, v]) => `${k} = ${v}`).join('\n');

/** Desktop's JSON loader takes the value of a one-text option as it is, and that of any other option as option text. */
function plainTexts<T extends Record<string, unknown>>(values: T): T {
  const { configDefs } = useAppStore.getState();
  const plain = (key: string, value: unknown) => typeof value === 'string' && configDefs[key]?.type === 'string' &&
    key !== 'bed_custom_texture' && key !== 'bed_custom_model' ? unescapeText(value) : value;
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, plain(key, value)])) as T;
}

/** The app's exports had no settings id at first, and held every value as option text. */
const isEarlierExport = (obj: any) => obj?.from === 'User' && obj.version === '1.0.0.0' && ['machine', 'process', 'filament'].includes(obj.type) &&
  !obj.printer_settings_id && !obj.print_settings_id && !obj.filament_settings_id;

/**
 * Desktop names a preset inside a bundle `_local/<bundle>/<name>` or `_subscribed/<bundle>/<name>`. A preset that has such
 * a name itself, as in the app's earlier exports, is the parent that is meant.
 */
function desktopPresets(presets: UserPreset[]) {
  const known = new Set([...presets, ...useAppStore.getState().userPresets].map((p) => `${p.kind}/${p.name}`));
  return {
    kind: 'parsed-presets' as const,
    presets: presets.map((p) => known.has(`${p.kind}/${p.inherits}`) ? p
      : { ...p, inherits: p.inherits.replace(/^_(local|subscribed)\/[^/]+\//, '') })
  };
}

const presetTypes: Record<string, PresetKind> = { machine: 'printer', printer: 'printer', filament: 'filament', process: 'process', print: 'process' };

/** The kind of a preset, which only its type or settings id says for certain. */
function presetKind(obj: Record<string, unknown>): { kind: PresetKind; certain: boolean } {
  if (typeof obj.type === 'string') {
    const kind = presetTypes[obj.type.toLowerCase()];
    if (!kind) throw new Error(`"${obj.type}" is not a type of preset`);
    return { kind, certain: true };
  }
  if (obj.printer_settings_id) return { kind: 'printer', certain: true };
  if (obj.filament_settings_id) return { kind: 'filament', certain: true };
  if (obj.print_settings_id) return { kind: 'process', certain: true };
  if (obj.nozzle_diameter || obj.printable_height || obj.printer_model) return { kind: 'printer', certain: false };
  if (obj.filament_flow_ratio || obj.filament_type || obj.nozzle_temperature) return { kind: 'filament', certain: false };
  return { kind: 'process', certain: false };
}

/** A preset as its file has it. */
interface Draft {
  file: string;
  name: string;
  kind: PresetKind;
  /** Whether the file says that this is a preset. */
  certain: boolean;
  inherits: string;
  fields: Record<string, unknown>;
  /** What the engine's loader gets. */
  format: 'json' | 'ini';
  text: string;
}
const invalidPreset = ({ file, name }: Pick<Draft, 'file' | 'name'>, err: any) =>
  new Error(`${file && `${file}: `}"${name}" is not a valid preset: ${err.message || String(err)}`);

function checkFields(obj: Record<string, unknown>) {
  const { configDefs } = useAppStore.getState();
  for (const [key, value] of Object.entries(obj)) {
    const text = typeof value === 'string';
    if (['name', 'type', 'inherits', 'from', 'version'].includes(key) ? !text
      : key in configDefs && !text && !(Array.isArray(value) && value.every((item) => typeof item === 'string')))
      throw new Error(`"${key}" is not a text or a list of texts`);
  }
}

/** The loader takes what it can read of a value, and the import would then overwrite a preset with something else. */
async function checkSettings(fields: Record<string, unknown>) {
  const { configDefs } = useAppStore.getState();
  const settings = Object.entries(fields).filter(([key]) => !METADATA_KEYS.has(key));
  const options: Record<string, string> = {};
  let known = !settings.length;
  for (const [key, value] of settings) {
    const type = configDefs[key]?.type;
    if (type && !type.endsWith('s') && Array.isArray(value) && value.length !== 1) throw new Error(`"${key}" has ${value.length} values instead of one`);
    const text = isList(value) ? listText(value, type) : value;
    if (type === 'string' || (type && Array.isArray(value) && !value.length)) known = true;
    // Vendors write temperatures like 59.8 for a whole number. The loader cuts them.
    else if (typeof text === 'string') options[key] = type?.startsWith('int') ? text.replace(/(\d)\.\d+/g, '$1') : text;
  }
  if (Object.keys(await normalizePersistedOptions(options)).length) known = true;
  if (!known) throw new Error(`it has no settings that are known here, only ${settings.slice(0, 5).map(([key]) => key).join(', ')}`);
}

async function loadDraft(draft: Draft): Promise<UserPreset> {
  const { name, kind, certain, inherits, fields, format, text } = draft;
  try {
    await checkSettings(fields);
    const values = await loadPresetValues(format, text);
    if (!certain && !inherits && !Object.keys(values).length) throw new Error('it has no settings');
    return { name, kind, inherits, values };
  } catch (err: any) {
    throw invalidPreset(draft, err);
  }
}

/** Does `work` for a few items at a time. */
async function mapInParts<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 8) results.push(...await Promise.all(items.slice(i, i + 8).map(work)));
  return results;
}

function loadDrafts(drafts: Draft[]): Promise<UserPreset[]> {
  if (drafts.length > MAX_PRESETS) throw new Error(`An import can have up to ${MAX_PRESETS} presets, and this one has ${drafts.length}`);
  return mapInParts(drafts, loadDraft);
}

/**
 * Reads a single desktop preset JSON string.
 */
function readPresetJson(content: string, file = ''): Draft {
  let obj: any;
  try {
    obj = JSON.parse(content);
  } catch (err: any) {
    throw new Error(`Malformed preset JSON${file && ` in ${file}`}: ${err.message || String(err)}`);
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`Malformed preset JSON${file && ` in ${file}`}: root must be an object`);
  }

  const nameCandidate = obj.name || obj.printer_settings_id || obj.filament_settings_id || obj.print_settings_id;
  const name = typeof nameCandidate === 'string' && nameCandidate.trim()
    ? nameCandidate.trim()
    : file.replace(/\.[^/.]+$/, '').trim();

  if (!name) {
    throw new Error('Preset JSON is missing required "name"');
  }

  try {
    checkFields(obj);
    return { file, name, ...presetKind(obj), inherits: (obj.inherits ?? '').trim(), fields: obj, format: 'json',
      text: isEarlierExport(obj) ? JSON.stringify(plainTexts(obj)) : content };
  } catch (err: any) {
    throw invalidPreset({ file, name }, err);
  }
}

/**
 * Reads the presets of a desktop INI string.
 */
function readPresetIni(content: string, file = ''): Draft[] {
  const lines = content.split(/\r?\n/);
  const defaultBaseName = file.replace(/\.[^/.]+$/, '').trim();

  type Section = Pick<Draft, 'name' | 'kind' | 'certain' | 'inherits'> & { fields: Record<string, string> };
  const draft = (section: Section): Draft => {
    if (!section.name) throw new Error(`${file && `${file}: `}A preset has no name`);
    return { ...section, file, format: 'ini', text: toIni(section.fields) };
  };

  const sections: Section[] = [];
  let currentSection: Section | null = null;
  const flatValues: Record<string, string> = {};

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }

    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const header = sectionMatch[1].trim();
      if (header === 'presets') {
        // The names that were selected.
        currentSection = null;
        continue;
      }
      const [, type, ownName] = header.match(/^(print|filament|printer):(.*)$/) ?? [];
      currentSection = {
        name: type ? ownName.trim() : defaultBaseName || header,
        kind: type ? presetTypes[type] : 'process',
        certain: !!type,
        inherits: '',
        fields: {}
      };
      sections.push(currentSection);
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = trimmed.substring(0, eqIdx).trim();
    const val = trimmed.substring(eqIdx + 1).trim();

    if (currentSection) {
      if (key === 'inherits') {
        currentSection.inherits = val;
      } else {
        currentSection.fields[key] = val;
      }
    } else {
      flatValues[key] = val;
    }
  }

  if (sections.length > 0) return sections.map(draft);

  // Handle flat INI (single preset)
  return [draft({
    ...presetKind(flatValues),
    name: flatValues.printer_settings_id || flatValues.filament_settings_id || flatValues.print_settings_id || defaultBaseName || 'Imported Preset',
    inherits: flatValues.inherits || '',
    fields: flatValues
  })];
}

/**
 * Extracts and parses presets from a native OrcaSlicer preset zip archive (.orca_printer, .orca_filament, .zip).
 */
async function parseDesktopArchive(data: Uint8Array): Promise<UserPreset[]> {
  let files: [path: string, bytes: Uint8Array][];
  try {
    files = await unzipFiles(data, (path) => /\.(json|ini)$/i.test(path) && !path.includes('__MACOSX/'), MAX_PRESETS, 'preset');
  } catch (err: any) {
    throw new Error(`Malformed preset archive: ${err.message || String(err)}`);
  }

  const drafts: Draft[] = [];
  for (const [path, bytes] of files) {
    if (bytes.length === 0) continue;
    const baseName = path.split(/[\\/]/).pop()!;
    const text = strFromU8(bytes);
    if (baseName === 'bundle_structure.json' || baseName === 'bundle_metadata.json') {
      // Earlier exports of the app named the file after the preset, so this may be one.
      let isPreset = false;
      try { isPreset = isEarlierExport(JSON.parse(text)); } catch { /* Not needed to read the presets. */ }
      if (!isPreset) continue;
    }
    drafts.push(.../\.json$/i.test(path) ? [readPresetJson(text, baseName)] : readPresetIni(text, baseName));
  }

  if (drafts.length === 0) {
    throw new Error('Malformed preset archive: no valid preset files found');
  }

  // Desktop's filament bundles repeat a filament for every vendor it is made for.
  return [...new Map((await loadDrafts(drafts)).map((preset) => [JSON.stringify(preset), preset])).values()];
}

/** The app's own bundle holds option text, in earlier versions with every list joined by ";". */
async function webBundle(raw: unknown): Promise<{ kind: 'web-bundle'; bundle: PresetBundle }> {
  const validated = validatePresetBundle(raw);
  if (!validated.valid) throw new Error(validated.error);
  const { configDefs } = useAppStore.getState();
  const presets = correctLists(validated.bundle.presets, configDefs);
  await mapInParts(presets, ({ name, values }) => checkSettings(values).catch((err) => { throw invalidPreset({ file: '', name }, err); }));
  return { kind: 'web-bundle', bundle: { ...validated.bundle, presets } };
}

/**
 * The names the user's presets have in every export. Desktop stores a preset in a file with its name, so that loses the
 * characters a file name cannot have. The file is `<name>.json`, or `<name>` if that ends in .json already.
 */
function exportNames(users: UserPreset[]) {
  const safe = (name: string) => /^\.+$/.test(name) ? '-' : name.replace(/[<>:"/\\|?*]/g, '-');
  const file = (kind: PresetKind, name: string) => `${kind}/${/\.json$/i.test(name) ? name : `${name}.json`}`.toLowerCase();
  const names = new Map<string, string>();
  const taken = new Set<string>();
  // A name that is fine as it is stays, whatever comes before it.
  const changed = (p: UserPreset) => Number(safe(p.name) !== p.name);
  for (const { kind, name } of [...users].sort((a, b) => changed(a) - changed(b))) {
    let free = safe(name);
    for (let n = 2; taken.has(file(kind, free)); n++) free = `${safe(name)} (${n})`;
    taken.add(file(kind, free));
    names.set(`${kind}/${name}`, free);
  }
  return (kind: PresetKind, name: string) => names.get(`${kind}/${name}`) ?? name;
}

/**
 * The files of an archive. Their names are numbers because desktop extracts all folders into one. A base has to be a
 * system preset, as desktop finds no other after a restart: the values of a user base are written along.
 */
function presetFiles(presets: UserPreset[], users: UserPreset[], folder?: string) {
  const exportName = exportNames(users);
  return presets.map(({ kind, name: ownName }, index) => {
    const name = exportName(kind, ownName);
    const { inherits, values } = standalonePreset(kind, ownName, users);
    // Connection details stay out, as in ExportConfigsDialog::earse_preset_fields_for_safe.
    const safeValues = Object.fromEntries(Object.entries(values).filter(([k]) => kind !== 'printer' || !SENSITIVE_PRINTER_KEYS.has(k)));
    for (const [key, listed] of [['compatible_printers', 'printer'], ['compatible_prints', 'process']] as const) {
      if (safeValues[key]) safeValues[key] = listText(listItems(safeValues[key]).map((item) => exportName(listed, item)), 'strings');
    }
    const content = {
      name,
      type: kind === 'printer' ? 'machine' : kind,
      from: 'User',
      inherits,
      version: '1.0.0.0',
      ...plainTexts(safeValues),
      // Desktop tells the kind of a preset by this option and skips a file without it.
      ...(kind === 'printer' ? { printer_settings_id: name } : kind === 'process' ? { print_settings_id: name } : { filament_settings_id: [name] })
    };
    return { kind, name, path: `${folder ?? kind}/${index + 1}.json`, data: strToU8(JSON.stringify(content, null, 2)) };
  });
}

const zipFiles = (files: { path: string; data: Uint8Array }[], bundleStructure?: object) => zipSync({
  ...(bundleStructure && { 'bundle_structure.json': strToU8(JSON.stringify(bundleStructure, null, 2)) }),
  ...Object.fromEntries(files.map((file) => [file.path, file.data]))
});

/**
 * Exports a printer preset bundle archive (.orca_printer) matching desktop OrcaSlicer layout, with the filaments and
 * processes that fit the printer.
 */
export function exportDesktopPrinterBundle(
  printerPreset: UserPreset,
  allUserPresets: UserPreset[],
  compatible: { filament: string[]; process: string[] }
): Uint8Array {
  const fitting = (kind: 'filament' | 'process') => allUserPresets.filter((p) => p.kind === kind && compatible[kind].includes(p.name));
  const files = presetFiles([printerPreset, ...fitting('filament'), ...fitting('process')], allUserPresets);
  const paths = (kind: PresetKind) => files.filter((file) => file.kind === kind).map((file) => file.path);

  return zipFiles(files, {
    version: '',
    bundle_id: `offline_${files[0].name}_${Date.now()}`,
    bundle_type: 'printer config bundle',
    printer_preset_name: files[0].name,
    printer_config: paths('printer'),
    filament_config: paths('filament'),
    process_config: paths('process')
  });
}

/**
 * Exports a filament preset bundle archive (.orca_filament) matching desktop OrcaSlicer layout.
 */
export function exportDesktopFilamentBundle(
  filamentPreset: UserPreset,
  vendor = 'Custom'
): Uint8Array {
  const files = presetFiles([filamentPreset], useAppStore.getState().userPresets, vendor);

  return zipFiles(files, {
    version: '',
    bundle_id: `offline_${files[0].name}_${Date.now()}`,
    bundle_type: 'filament config bundle',
    filament_name: files[0].name,
    printer_vendor: [{ vendor, filament_path: [files[0].path] }]
  });
}

/**
 * Exports a general presets ZIP archive containing all given user presets.
 */
export function exportDesktopPresetsZip(presets: UserPreset[]): Uint8Array {
  return zipFiles(presetFiles(presets, presets));
}

/**
 * Parses any preset bundle input (web JSON bundle, desktop .orca_printer / .orca_filament / .zip archive,
 * single preset .json, or single/multi-preset .ini).
 */
export async function parsePresetsFromUniversalInput(
  rawInput: unknown
): Promise<{ kind: 'web-bundle'; bundle: any } | { kind: 'parsed-presets'; presets: UserPreset[] }> {
  // 1. Check for binary zip buffer
  if (rawInput instanceof Uint8Array || rawInput instanceof ArrayBuffer) {
    const bytes = rawInput instanceof ArrayBuffer ? new Uint8Array(rawInput) : rawInput;
    return desktopPresets(await parseDesktopArchive(bytes));
  }

  // 2. Check for base64-encoded zip or raw PK zip string
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      throw new Error('Preset input is empty.');
    }

    // Binary / Base64 zip detection
    if (trimmed.startsWith('PK\x03\x04') || trimmed.startsWith('UEsDB')) {
      let bytes: Uint8Array;
      if (trimmed.startsWith('UEsDB')) {
        const binStr = atob(trimmed);
        bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) {
          bytes[i] = binStr.charCodeAt(i);
        }
      } else {
        bytes = strToU8(trimmed);
      }
      return desktopPresets(await parseDesktopArchive(bytes));
    }

    // JSON string detection
    if (trimmed.startsWith('{') || (trimmed.startsWith('[') && !trimmed.match(/^\[[a-zA-Z0-9_]+:/))) {
      let parsed: any;
      let isJson = false;
      try {
        parsed = JSON.parse(trimmed);
        isJson = true;
      } catch (err: any) {
        if (trimmed.startsWith('{')) {
          throw new Error(`Malformed bundle JSON: ${err.message || String(err)}`);
        }
      }

      if (isJson) {
        // If it looks like a web bundle
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (parsed.format === BUNDLE_FORMAT) return await webBundle(parsed);

          // If it specifies an explicit unsupported format, enforce boundary error
          if (parsed.format) {
            throw new Error(`Unsupported bundle format "${parsed.format}". ${BUNDLE_BOUNDARY_NOTE}`);
          }

          // If it has version + presets (missing format identifier)
          if (parsed.version !== undefined && Array.isArray(parsed.presets)) {
            throw new Error(`Missing required bundle format identifier. ${BUNDLE_BOUNDARY_NOTE}`);
          }

          // If it's a single desktop preset JSON
          if (parsed.name || parsed.type || parsed.inherits || parsed.printer_settings_id || parsed.print_settings_id || parsed.filament_settings_id) {
            return desktopPresets(await loadDrafts([readPresetJson(trimmed)]));
          }
        }

        // If array of presets
        if (Array.isArray(parsed)) {
          return desktopPresets(await loadDrafts(parsed.map((item, idx) => readPresetJson(JSON.stringify(item), `preset_${idx}`))));
        }
      }
    }

    // Try INI parsing
    if (trimmed.includes('=') || trimmed.startsWith('[') || trimmed.startsWith(';')) {
      return desktopPresets(await loadDrafts(readPresetIni(trimmed)));
    }

    throw new Error('Unsupported preset format: expected JSON bundle, desktop archive (.orca_printer/.orca_filament/.zip), or INI file.');
  }

  // 3. Object input
  if (rawInput && typeof rawInput === 'object') {
    const obj = rawInput as Record<string, any>;
    if (obj.format === BUNDLE_FORMAT) return await webBundle(obj);
    if (obj.format) {
      throw new Error(`Unsupported bundle format "${obj.format}". ${BUNDLE_BOUNDARY_NOTE}`);
    }
    if (obj.version !== undefined && Array.isArray(obj.presets)) {
      throw new Error(`Missing required bundle format identifier. ${BUNDLE_BOUNDARY_NOTE}`);
    }
    if (obj.name || obj.type || obj.inherits) {
      return desktopPresets(await loadDrafts([readPresetJson(JSON.stringify(obj))]));
    }
  }

  throw new Error('Invalid bundle input.');
}

/**
 * Downloads a binary Uint8Array archive in the browser.
 */
export function downloadBinaryArchive(data: Uint8Array, fileName: string): void {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') {
    return;
  }
  const blob = new Blob([data as unknown as BlobPart], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
