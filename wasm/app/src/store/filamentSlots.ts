/** How many filament slots a printer has, and what belongs to each of them. */
import { resolveSlotValue } from '../settings/slotValue';

type Config = Record<string, string>;

export const MAX_FILAMENT_SLOTS = 16;

const isOn = (value?: string) => value === '1' || value === 'true';
const nozzleCount = (config: Config) => (config.nozzle_diameter || '').split(',').length;
/** Colours that a desktop project mixes from its filaments. They come after the filaments and have no nozzle. */
const mixedCount = (config: Config) => (config.filament_is_mixed ?? '').split(',').filter(isOn).length;

/** `engine`: the number the engine does not go below (`minimumSlots`). */
export const minimumFilamentSlots = (config: Config, engine = 1): number =>
  Math.max(engine, isOn(config.single_extruder_multi_material) ? 1 : nozzleCount(config));

/** As on desktop, only a filament changer takes more filaments than there are nozzles. */
export function maximumFilamentSlots(config: Config): number {
  const hasChanger = isOn(config.single_extruder_multi_material) || config.printer_model?.startsWith('Bambu Lab');
  return hasChanger || !config.nozzle_diameter ? MAX_FILAMENT_SLOTS : nozzleCount(config) + mixedCount(config);
}

/** Of `count` slots, those the printer has no nozzle for and those over `wanted`, last one first. */
export function surplusFilamentSlots(config: Config, count: number, engine: number, wanted = count): number[] {
  const stay = Math.max(minimumFilamentSlots(config, engine), Math.min(wanted, maximumFilamentSlots(config)));
  return Array.from({ length: Math.max(0, count - stay) }, (_, i) => count - mixedCount(config) - 1 - i);
}

/** The nozzle a slot prints with. For a filament changer with several nozzles the engine decides that when it slices. */
export const slotNozzle = (config: Config, slot: number): number =>
  maximumFilamentSlots(config) === MAX_FILAMENT_SLOTS ? 0 : Math.min(slot, nozzleCount(config) - 1);

/** The number that a filament setting has in a slot. */
export const slotSetting = (config: Config, key: string, slot: number): number =>
  parseFloat(resolveSlotValue({ rawVal: config[key], filamentSlot: slot, totalSlots: (config.filament_colour || '').split(';').length }));
