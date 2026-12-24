import { useEffect, useState } from 'react';
import { useAppStore } from '../store/appStore';
import { compatibleUserPresets } from './compatiblePresets';
import type { UserPreset } from './types';

/** The user presets to choose from. Like desktop it leaves out those made for another printer or process, but never a selected one. */
export function useOfferedUserPresets(): UserPreset[] {
  const isEngineReady = useAppStore((s) => s.isEngineReady);
  const userPresets = useAppStore((s) => s.userPresets);
  const selectedPrinter = useAppStore((s) => s.selectedPrinter);
  const printerOverrides = useAppStore((s) => s.printerOverrides);
  const selectedProcess = useAppStore((s) => s.selectedProcess);
  const processOverrides = useAppStore((s) => s.processOverrides);
  const selectedFilaments = useAppStore((s) => s.selectedFilaments);
  const [fitting, setFitting] = useState<{ process: string[]; filament: string[] }>();
  useEffect(() => {
    if (!isEngineReady) return;
    let current = true;
    const app = { selectedPrinter, selectedProcess, userPresets, printerOverrides, processOverrides };
    Promise.all([compatibleUserPresets('process', app), compatibleUserPresets('filament', app)])
      .then(([process, filament]) => { if (current) setFitting({ process, filament }); })
      .catch((err) => console.warn('[presets] Failed to check the user presets:', err));
    return () => { current = false; };
  }, [isEngineReady, selectedPrinter, selectedProcess, userPresets, printerOverrides, processOverrides]);
  return userPresets.filter(({ kind, name }) => kind === 'printer' || !fitting || fitting[kind].includes(name) ||
    (kind === 'process' ? name === selectedProcess : selectedFilaments.includes(name)));
}
