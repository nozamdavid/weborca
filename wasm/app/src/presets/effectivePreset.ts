import type { PresetKind, UserPreset } from './types.ts';

/** Include the preset itself so parent pickers can reject both self and descendants. */
export function presetDescendsFrom(kind: PresetKind, name: string, ancestor: string, users: UserPreset[]): boolean {
  const visited = new Set<string>();
  while (name && !visited.has(name)) {
    if (name === ancestor) return true;
    visited.add(name);
    name = users.find(p => p.kind === kind && p.name === name)?.inherits || '';
  }
  return false;
}

export class PresetCircleError extends Error {
  preset: string;
  constructor(preset: string) { super(`Preset '${preset}' inherits from itself`); this.preset = preset; }
}
/** Refuses presets that inherit from themselves, also through others. */
export function checkCycles(presets: UserPreset[], users: UserPreset[]) {
  const key = (kind: PresetKind, name: string) => `${kind}\u0000${name}`;
  const known = new Map(users.map(p => [key(p.kind, p.name), p]));
  const checked = new Set<UserPreset>();
  for (const preset of presets) {
    const chain = new Set<UserPreset>();
    for (let p: UserPreset | undefined = preset; p && !checked.has(p); p = known.get(key(p.kind, p.inherits))) {
      if (chain.has(p)) throw new PresetCircleError(preset.name);
      chain.add(p);
    }
    for (const p of chain) checked.add(p);
  }
}

/** The engine's built-in presets. Desktop puts the values of a preset without a parent on top of these. */
const builtIn: Record<PresetKind, string> = { printer: 'Default Printer', process: 'Default Setting', filament: 'Default Filament' };

/** Native selection uses the system root; web user values compose parent first. */
export function effectivePreset(kind: PresetKind, name: string, users: UserPreset[]): { preset: string; values: Record<string, string> } {
  const chain: UserPreset[] = [];
  const visited = new Set<string>();
  let cursor = name;
  while (cursor) {
    const user = users.find(p => p.kind === kind && p.name === cursor);
    if (!user) break;
    if (visited.has(cursor)) throw new Error('Preset inheritance cycle.');
    visited.add(cursor);
    chain.push(user);
    cursor = user.inherits;
  }
  return { preset: cursor || (chain.length ? builtIn[kind] : ''), values: Object.assign({}, ...chain.reverse().map(p => p.values)) };
}

/** A preset without its user parents: it inherits from their system preset, or from nothing, and has their values as its own. */
export function standalonePreset(kind: PresetKind, name: string, users: UserPreset[]): Pick<UserPreset, 'inherits' | 'values'> {
  const { preset, values } = effectivePreset(kind, name, users);
  return { inherits: preset === builtIn[kind] ? '' : preset, values };
}
