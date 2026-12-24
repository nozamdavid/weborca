import { correctList, listItems, listText, type OptionTypes } from '../orcaCloud/codec.ts';
import { effectivePreset } from './effectivePreset.ts';
import type { PresetKind, UserPreset } from './types.ts';

type Values = Record<string, string>;
/** What a tab changed in a preset, and the system preset that was under it when it was selected. */
export interface PresetEdits {
  values: Values;
  /** The values when it was selected. Of a list, only the entries that differ from these are written. */
  before?: Values;
  system: { preset: string; values: Values };
  /** For a setting of which the setup shows only the values of its nozzles: their places among the preset's, and how many that has. */
  shown?: Record<string, { places: number[]; count: number }>;
  types?: OptionTypes;
}

const items = (text: string, type?: string) => type === 'strings' ? listItems(text) : correctList(text, type).split(',');

/**
 * A preset has a value for every nozzle variant it is made for, the setup only those of its printer's nozzles. Both name
 * their variants, so this finds the places of the setup's values among those of the preset and its system preset.
 */
export function shownPlaces(kind: PresetKind, system: Values, preset: Values, setup: Values, keys: string[], types: OptionTypes): PresetEdits['shown'] {
  const prefix = kind === 'process' ? 'print' : kind;
  const variants = (config: Values) => {
    const extruders = config[`${prefix}_extruder_id`]?.split(',');
    return listItems(config[`${prefix}_extruder_variant`] ?? '').map((name, i) => `${extruders?.[i]} ${name}`);
  };
  const all = variants({ ...system, ...preset }), columns = variants(setup).map(name => Math.max(0, all.indexOf(name)));
  const shown: PresetEdits['shown'] = {};
  for (const key of keys) {
    const type = types[key]?.type;
    if (!type?.endsWith('s') || !(key in setup)) continue;
    // The limits of the machine have two values per variant.
    const each = items(setup[key], type).length / columns.length, count = all.length * each;
    if (count > columns.length * each && [system, preset].some(values => key in values && items(values[key], type).length === count)) {
      shown[key] = { count, places: columns.flatMap(column => Array.from({ length: each }, (_, i) => column * each + i)) };
    }
  }
  return shown;
}

/** Changes only what was edited. A setting that is back at the value it inherits, for every nozzle variant, leaves the preset. */
export function applyEdits(preset: UserPreset, { values, before = {}, system, shown = {}, types = {} }: PresetEdits, users: UserPreset[]) {
  const parent = effectivePreset(preset.kind, preset.inherits, users);
  const root = parent.preset === system.preset ? system.values : {};
  for (const [key, value] of Object.entries(values)) {
    const type = types[key]?.type, inherited = parent.values[key] ?? root[key], own = preset.values[key];
    const edited = items(value, type), old = before[key] === undefined ? [] : items(before[key], type);
    const changed = edited.flatMap((item, i) => edited.length === old.length && item === old[i] ? [] : [i]);
    let text = value, same: string | undefined = inherited;
    if (shown[key]) {
      const { places, count } = shown[key];
      // One value alone is that of every variant, also when it is put back.
      const all = (text: string) => { const list = items(text, type); return Array.from({ length: Math.max(count, list.length) }, (_, i) => list[i] ?? list[0]); };
      const base = inherited === undefined ? undefined : all(inherited);
      let next = all(own ?? inherited ?? system.values[key] ?? value);
      for (const i of changed) next[places[i]] = edited[i];
      if (base && own !== undefined && items(own, type).length === 1 && places.every(place => next[place] === base[place])) next = base;
      text = listText(next, type);
      same = base && listText(base, type);
    } else if (changed.length < edited.length && type?.endsWith('s') && !['points', 'pointsGroups', 'strings'].includes(type)) {
      // Another tab may have changed the other entries. The corners of a shape and the names in a list belong together.
      const next = items(own ?? inherited ?? value, type);
      if (next.length === edited.length) {
        for (const i of changed) next[i] = edited[i];
        text = listText(next, type);
      }
    }
    if (text === same) delete preset.values[key]; else preset.values[key] = text;
  }
}
