import { isInStep, OUT_OF_STEP } from '../history';
import { surplusFilamentSlots } from '../store/filamentSlots';
import type { AppState } from '../store/appStore';

/** Shared by every Slice button and `slicePlate`. */
export function slicePrerequisites(s: AppState, restoring: boolean): string {
  if (!s.isEngineReady) return s.engineError ? 'Engine unavailable.' : s.engineLoad.phase === 'downloading' ? 'Downloading engine...' : 'Initializing engine...';
  if (!s.modelObjects?.length) return 'Add a model to slice.';
  if (s.isModelLoading || s.isSelectingPreset || restoring || Object.keys(s.pendingOptions).length > 0) return 'Wait for the current operation to finish.';
  if (!isInStep()) return OUT_OF_STEP;
  if (s.isSlicing) return 'Slicing...';
  if (!s.selectedPrinter) return 'Select a printer to slice.';
  if (!s.selectedProcess) return 'Select a process preset to slice.';
  if (!(s.selectedFilaments?.length || s.selectedFilament)) return 'Select a filament to slice.';
  // An older session, or the filament changer was turned off in the settings.
  if (surplusFilamentSlots(s.currentConfig, s.selectedFilaments.length, s.minimumSlots).length) {
    return 'This printer takes one filament for each nozzle. Remove the last filaments, or turn on "Single Extruder Multi Material" in the printer settings.';
  }
  return '';
}
