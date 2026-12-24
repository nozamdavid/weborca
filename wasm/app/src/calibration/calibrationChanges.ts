/** The settings a calibration changed, noted while it is on the plate so that they can go back afterwards. */
import { evaluateRules, getConfig, setOptions } from '../engine/orcaEngine';
import { dropUnchanged, isNumberList, optionKind, recordEdits, useAppStore, type AppState } from '../store/appStore';

type Changes = AppState['calibrationChanges'];
type Definitions = AppState['configDefs'];

/** The entries of a list with a value for each filament or nozzle, or the value of another setting. */
const entries = (value: string, key: string, configDefs: Definitions) => isNumberList(configDefs[key]) ? value.split(',') : [value];

/** Shows the settings the engine has now, and notes what the calibration changed in those of `before`. */
export async function noteCalibration(before: AppState): Promise<void> {
  const config = await getConfig();
  const { currentConfig, presetConfig, configDefs } = before;
  const keys = Object.keys(config).filter(key => config[key] !== currentConfig[key]);
  const isEdited = (key: string) => currentConfig[key] !== presetConfig[key] ||
    [before.processOverrides, before.filamentOverrides, before.printerOverrides].some(edits => key in edits);
  useAppStore.setState(state => ({
    currentConfig: config,
    ...recordEdits(state, keys, config),
    calibrationChanges: Object.fromEntries(keys.map(key => [key, {
      before: entries(currentConfig[key] ?? '', key, configDefs), set: entries(config[key], key, configDefs), edited: isEdited(key)
    }]))
  }));
}

/** The changes of a kind, with `other` in place of each. */
const replaceKind = ({ calibrationChanges, layout }: AppState, kind: 'print' | 'filament' | 'printer', other: (change: Changes[string]) => Changes[string] | undefined): Changes =>
  Object.fromEntries(Object.entries(calibrationChanges).flatMap(([key, change]) => {
    const next = (optionKind(key, layout) ?? 'print') === kind ? other(change) : change;
    return next ? [[key, next]] : [];
  }));

/** What is left of the changes when another preset of a kind is chosen, for filaments in one slot. */
export const withoutKind = (state: AppState, kind: 'print' | 'filament' | 'printer', slot?: number): Changes =>
  replaceKind(state, kind, change => slot === undefined ? undefined : { ...change, set: change.set.map((value, i) => i === slot ? null : value) });

/** The changes once a filament slot is removed. */
export function withoutSlot(state: AppState, slot: number): Changes {
  const others = <T,>(list: T[]) => list.filter((_, i) => i !== slot);
  return replaceKind(state, 'filament', ({ before, set, edited }) => ({ before: others(before), set: others(set), edited }));
}

/** The settings without those of the calibration. What the user has changed since stays, also single entries of a list. */
export function withoutCalibration(state: AppState): Pick<AppState, 'currentConfig' | 'processOverrides' | 'filamentOverrides' | 'printerOverrides'> {
  const { calibrationChanges, configDefs, presetConfig } = state;
  const currentConfig = { ...state.currentConfig };
  for (const [key, { before, set, edited }] of Object.entries(calibrationChanges)) {
    if (currentConfig[key] === undefined) continue;
    // What came from a preset comes from the one selected now.
    const own = edited || presetConfig[key] === undefined ? before : entries(presetConfig[key], key, configDefs);
    const now = entries(currentConfig[key], key, configDefs);
    // The calibration can have one value for all slots.
    currentConfig[key] = (now.join() === set.join() ? own : now.map((value, i) => value === set[i] ? own[i] ?? own[0] : value)).join(',');
  }
  const edits = recordEdits(state, Object.keys(calibrationChanges).filter(key => currentConfig[key] !== state.currentConfig[key]), currentConfig);
  dropUnchanged(state, edits, Object.keys(calibrationChanges), currentConfig);
  return { ...edits, currentConfig };
}

/** Puts the settings back that the calibration changed. */
export async function revertCalibration(): Promise<void> {
  const before = useAppStore.getState();
  const changed = Object.entries(withoutCalibration(before).currentConfig).filter(([key, value]) => value !== before.currentConfig[key]);
  if (changed.length) await setOptions(Object.fromEntries(changed));
  const config = await getConfig();
  useAppStore.setState(state => ({ ...withoutCalibration(state), currentConfig: config, calibrationChanges: {} }));
  if (!changed.length) return;
  const { fields = {}, fixes = [], messages = [] } = await evaluateRules({ kind: 'print', filamentIndex: before.activeFilamentSlot });
  useAppStore.setState({ rulesState: { fields, fixes, messages } });
}
