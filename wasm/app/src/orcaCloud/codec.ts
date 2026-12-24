import type { UserPreset, PresetKind } from '../presets/types.ts';
import type { CloudProfile, CloudRecord } from './types.ts';
const kinds: Record<string, PresetKind> = { printer: 'printer', filament: 'filament', print: 'process' };
const metadata = new Set(['name', 'type', 'version', 'from', 'setting_id', 'filament_id', 'base_id', 'user_id', 'instantiation', 'inherits', 'include', 'is_custom_defined', 'url', 'description', 'created_time', 'updated_time', 'printer_settings_id', 'filament_settings_id', 'print_settings_id']);
const secretKey = /(?:password|access[_-]?code|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|credential|device[_-]?(?:id|ip)|printer[_-]?(?:ip|host)|print[_-]?host|ip_address|mqtt|authorization)/i;
export function checkPresetContent(content: Record<string, unknown>): void {
  if (!kinds[String(content.type)]) throw new Error('Unsupported cloud preset kind.');
  const check = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      const addressField = key === 'print_host' || key === 'print_host_webui';
      let credentials = !addressField && secretKey.test(key);
      if (addressField && typeof item === 'string') {
        try {
          const address = new URL(item.includes('://') ? item : `http://${item}`);
          credentials = !!(address.username || address.password);
        } catch { /* Non-URL connection addresses retain their native representation. */ }
      }
      if (credentials) throw new Error('Preset contains device or account credentials. Remove them before cloud backup.');
      check(item);
    }
  };
  check(content);
}
export function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid cloud revision.');
  return value;
}
/** Option types by key, as the engine reports them. */
export type OptionTypes = Record<string, { type: string }>;
export const isList = (value: unknown): value is unknown[] =>
  Array.isArray(value) && value.every(v => ['string', 'number', 'boolean'].includes(typeof v));
/** Desktop uploads option text; profiles from preset files hold lists. Writes a list the way the engine reads it. */
export function listText(list: unknown[], type?: string): string {
  if (type !== 'strings') return list.join(type?.endsWith('Groups') ? '#' : ',');
  return list.map(item => {
    const text = String(item);
    return /[\s;"\\]/.test(text) || (list.length === 1 && !text)
      ? `"${text.replace(/[\\"]/g, '\\$&').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"` : text;
  }).join(';');
}
export const unescapeText = (text: string) => text.replace(/\\([^])/g, (_, c) => c === 'n' ? '\n' : c === 'r' ? '\r' : c);
/** The texts of a list that is option text: the reverse of `listText` for "strings". */
export function listItems(text: string): string[] {
  if (!text) return [];
  // With a ";" before each entry: an empty match at the start would skip the next one.
  return [...`;${text}`.matchAll(/;[ \t]*(?:"((?:\\[^]|[^"\\])*)"|([^;]*))/g)]
    .map(([, quoted, plain]) => quoted === undefined ? plain : unescapeText(quoted));
}
/** The published version joined every list with ";", which the engine only reads for texts. */
export const correctList = (value: string, type?: string) =>
  type?.endsWith('s') && type !== 'strings' ? listText(value.split(';'), type) : value;
/** The presets as the engine reads them, also those that the published version stored. */
export function correctLists(presets: UserPreset[], types: OptionTypes): UserPreset[] {
  return presets.map(preset => ({ ...preset,
    values: Object.fromEntries(Object.entries(preset.values).map(([key, value]) => [key, correctList(value, types[key]?.type)])) }));
}
/** A profile value as option text. Undefined for structured metadata, which is no option. */
function optionText(value: unknown, type?: string): string | undefined {
  if (isList(value)) return listText(value, type);
  return ['string', 'number', 'boolean'].includes(typeof value) ? correctList(String(value), type) : undefined;
}
export function decodeProfile(input: unknown, types: OptionTypes = {}): { profile: CloudProfile; preset: UserPreset } {
  const p = input as CloudProfile;
  if (!p || typeof p.id !== 'string' || !p.id || typeof p.name !== 'string' || !p.name || !p.content || typeof p.content !== 'object' || Array.isArray(p.content)) throw new Error('Invalid cloud profile.');
  revision(p.updated_time);
  if (p.created_time !== undefined) revision(p.created_time);
  checkPresetContent(p.content);
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(p.content)) {
    const text = metadata.has(key) ? undefined : optionText(value, types[key]?.type);
    if (text !== undefined) values[key] = text;
    // Unknown structured metadata stays in raw content rather than becoming an engine option.
  }
  return { profile: structuredClone(p), preset: { name: p.name, kind: kinds[String(p.content.type)], inherits: typeof p.content.inherits === 'string' ? p.content.inherits : '', values } };
}
/**
 * What desktop uploads for a preset: its options as text, its settings id and a version, without which desktop skips it.
 * Cloud data that is no option of this engine stays as it came.
 */
export function encodeRecord(record: CloudRecord, types: OptionTypes = {}): Record<string, unknown> {
  const { preset, raw } = record;
  const type = preset.kind === 'process' ? 'print' : preset.kind;
  const name = record.serverName ?? preset.name;
  const content: Record<string, unknown> = { version: '1.0.0.0', ...raw, name, inherits: record.serverInherits ?? preset.inherits, type,
    [`${type}_settings_id`]: type === 'filament' ? listText([name], 'strings') : name };
  for (const key of Object.keys(raw)) {
    // The preset decides which options exist: older journals still hold deleted ones here.
    if (key in types && !metadata.has(key) && optionText(raw[key]) !== undefined) delete content[key];
  }
  for (const [key, value] of Object.entries(preset.values)) {
    if (key in types || optionText(raw[key]) !== value) content[key] = value;
  }
  delete (content as Record<string, unknown>).updated_time;
  checkPresetContent(content);
  return content;
}
