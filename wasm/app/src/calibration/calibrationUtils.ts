import { getEngine } from '../engine/orcaEngine';
import { decodeDracoToStlBuffer } from './dracoDecoder';
import { printWithSlot, withCalibrationProjectSafety } from './calibrationRunner';
import { usePlateStore } from '../plate/plateStore';
import { useObjectListStore } from '../objectlist/objectListStore';
import { useAppStore } from '../store/appStore';
import { slotNozzle, slotSetting } from '../store/filamentSlots';

export async function processDrcFiles(drcUrls: Record<string, string>): Promise<Record<string, string>> {
  const engine = await getEngine();
  const meshes: Record<string, string> = {};

  for (const [name, url] of Object.entries(drcUrls)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to load ${name} from ${url}`);
    const drcBuffer = await res.arrayBuffer();
    const stlBuffer = await decodeDracoToStlBuffer(drcBuffer);
    
    const memfsPath = `/MEMFS/${name.replace('.drc', '.stl')}`;
    await engine.writeFile(memfsPath, new Uint8Array(stlBuffer));
    meshes[name] = memfsPath;
  }
  
  return meshes;
}

/** The mode of the engine that `max_vol` stands for. */
const MAX_VOLUMETRIC_SPEED = 7;

/** Puts a calibration on the plate for the active filament slot. */
export async function runOtherCalibration(
  calibrationName: string,
  options: Record<string, unknown>,
  drcUrls: Record<string, string>
) {
  return withCalibrationProjectSafety(`Calibration: ${calibrationName}`, async () => {
    const engine = await getEngine();
    const meshes = await processDrcFiles(drcUrls);
    const { activeFilamentSlot: slot, currentConfig } = useAppStore.getState();
    
    const res = await engine.call('setupCalibration', {
      ...options,
      extruder_id: slotNozzle(currentConfig, slot),
      meshes
    });
    if (res === false || res?.ok === false) {
      throw new Error("setupCalibration returned false");
    }
    await printWithSlot(slot);
    if (options.mode === MAX_VOLUMETRIC_SPEED && slot) {
      // The engine turned the volumes into speeds with the flow ratio of the first slot.
      const ratio = slotSetting(currentConfig, 'filament_flow_ratio', 0) / slotSetting(currentConfig, 'filament_flow_ratio', slot);
      const calibration = await engine.call('getCalibration', {}) as { start: number; end: number; step: number };
      const { start, end, step } = calibration;
      await engine.call('setCalibration', { calibration: { ...calibration, start: start * ratio, end: end * ratio, step: step * ratio } });
    }
    
    await usePlateStore.getState().refreshObjects();
    await useObjectListStore.getState().refreshTree();
  });
}
