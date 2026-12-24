import { getCompatiblePresets, getEngine } from '../engine/orcaEngine';
import type { AppState } from '../store/appStore';
import { effectivePreset } from './effectivePreset';

/**
 * Migrate stored web maps before filtering keys or constructing reset values. With the system `preset` under a process
 * or printer preset, lists saved for each nozzle variant are reduced to those of the selected printer.
 */
export async function normalizePersistedOptions(options: Record<string, string>, preset?: { kind: 'process' | 'printer'; name: string }): Promise<Record<string, string>> {
  const result = await (await getEngine()).call('normalizeOptions', { options, ...(preset && { preset }) }) as {
    options: Record<string, string>; errors: { key: string; error: string; fatal: boolean }[];
  };
  const fatal = result.errors.filter(error => error.fatal);
  if (fatal.length) throw new Error(fatal.map(error => `${error.key}: ${error.error}`).join('; '));
  return result.options;
}

/** The names in a profile's list of presets, for example `"Bambu PLA Basic @BBL X1C"`. */
export const presetNames = (list = ''): string[] => (list.match(/"(?:\\.|[^"\\])*"|[^;"]+/g) ?? [])
  .map(name => name.startsWith('"') ? name.slice(1, -1).replace(/\\(.)/g, '$1') : name);

type SelectedSetup = Pick<AppState, 'selectedPrinter' | 'userPresets' | 'printerOverrides'> & Partial<Pick<AppState, 'selectedProcess' | 'processOverrides'>>;
export interface FittingPresets { system: string[]; user: string[] }

/** The process or filament presets that desktop would offer for the selected printer. A filament also has to fit the process, when there is one. */
export async function fittingPresets(kind: 'process' | 'filament', { selectedPrinter, printerOverrides, selectedProcess, processOverrides, userPresets }: SelectedSetup): Promise<FittingPresets> {
  const presets = [];
  for (const { name } of userPresets.filter(p => p.kind === kind)) {
    try {
      const { preset, values } = effectivePreset(kind, name, userPresets);
      presets.push({ name, kind, inherits: preset, values: await normalizePersistedOptions(values) });
    } catch (err) {
      // The engine rejects the whole list for one preset it cannot read.
      console.warn(`[presets] '${name}' is damaged and not offered:`, err);
    }
  }
  const { compatibleProcesses, compatibleFilaments, compatibleUserPresets } = await getCompatiblePresets({
    printer: effectivePreset('printer', selectedPrinter, userPresets).preset, printerName: selectedPrinter, printerOverrides,
    ...(kind === 'filament' && selectedProcess && { process: effectivePreset('process', selectedProcess, userPresets).preset, processName: selectedProcess, processOverrides }),
    userPresets: presets
  });
  return { system: kind === 'process' ? compatibleProcesses : compatibleFilaments, user: compatibleUserPresets };
}

/** The user's own among them. */
export const compatibleUserPresets = async (kind: 'process' | 'filament', setup: SelectedSetup): Promise<string[]> =>
  setup.selectedPrinter && setup.userPresets.some(p => p.kind === kind) ? (await fittingPresets(kind, setup)).user : [];
