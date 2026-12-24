import React, { useEffect, useState } from 'react';
import { useTranslation } from '../i18n';
import { Dialog } from '../components/Dialog';
import { useAppStore } from '../store/appStore';
import { maximumFilamentSlots, minimumFilamentSlots } from '../store/filamentSlots';
import { savedPrinter, usePrinterConnectionStore } from './connectionStore';
import { readForFilamentSync, reconnectPrinterSession } from './session';
import { displayScope } from './stateCache';
import type { PhysicalPrinter, PrinterFilament } from './types';

const scopeOf = (printer?: PhysicalPrinter) => printer ? displayScope(printer) : '';

/** `scope`: the device whose filaments are read. The dialog starts anew for another one. */
const SyncDialog: React.FC<{ scope: string; onClose: () => void }> = ({ scope, onClose }) => {
  const { t } = useTranslation();
  const presets = useAppStore((s) => s.filaments);
  const liveState = usePrinterConnectionStore((s) => s.liveState);
  const connectionError = usePrinterConnectionStore((s) => s.status === 'error' ? s.error : undefined);
  // The first reading with filaments stays, so that the slots do not change under the choices.
  const [slots, setSlots] = useState<PrinterFilament[]>([]);
  const [isShortened, setShortened] = useState(false);
  const [changes, setChanges] = useState<Record<number, string>>({});
  const choices = slots.map((slot, i) => {
    if (changes[i] !== undefined || !slot.material) return changes[i] ?? '';
    const matching = presets.filter((p) => p.isCompatible && p.name.toUpperCase().includes(slot.material.toUpperCase()));
    return matching.find((p) => p.name.startsWith('Generic '))?.name || matching[0]?.name || '';
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    readForFilamentSync(true);
    return () => readForFilamentSync(false);
  }, []);
  useEffect(() => {
    const reported = liveState?.filaments ?? [];
    const usable = reported.filter((slot, i) => (slot.slotIndex ?? i) < maximumFilamentSlots(useAppStore.getState().currentConfig));
    if (slots.length || !usable.length) return;
    setSlots(usable);
    setShortened(usable.length < reported.length);
  }, [liveState]);
  const apply = async () => {
    setBusy(true); setError('');
    // Each step is saved with the chosen device, and another tab can change that one at any time.
    const app = () => {
      if (scopeOf(savedPrinter(usePrinterConnectionStore.getState().selectedPrinterId ?? '')) !== scope)
        throw new Error('Printer connection changed. Try again.');
      return useAppStore.getState();
    };
    try {
      for (let i = 0; i < slots.length; i++) {
        const slotIndex = slots[i].slotIndex ?? i;
        while (useAppStore.getState().selectedFilaments.length < slotIndex) {
          const before = useAppStore.getState().selectedFilaments.length;
          await app().addFilamentSlot();
          if (useAppStore.getState().selectedFilaments.length === before) throw new Error('Could not add filament slot');
        }
        await app().chooseFilament(choices[i], slotIndex);
        if (slots[i].color) await app().setSlotColor(slotIndex, slots[i].color!);
        const failure = useAppStore.getState().engineError;
        if (failure) throw new Error(failure);
      }
      const { currentConfig, minimumSlots } = useAppStore.getState();
      const slotCount = Math.max(minimumFilamentSlots(currentConfig, minimumSlots), ...slots.map((slot, i) => (slot.slotIndex ?? i) + 1));
      while (useAppStore.getState().selectedFilaments.length > slotCount) {
        const before = useAppStore.getState().selectedFilaments.length;
        await app().removeFilamentSlot();
        if (useAppStore.getState().selectedFilaments.length >= before) {
          throw new Error(useAppStore.getState().engineError || 'Could not remove filament slot');
        }
      }
      onClose();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  return <Dialog onClose={() => { if (!busy) onClose(); }} role="dialog" aria-label={t("Sync printer filaments")}>
    <div className="modal-content ds-dialog">
      <h2>{t("Sync printer filaments")}</h2>
      <p>{t("Match each loaded printer slot to a compatible slicer preset. This updates the project and saved device setup.")}</p>
      {slots.map((slot, i) => <label key={slot.id} style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        <span style={{ background: slot.color, width: 16, height: 16, border: '1px solid var(--border-color)' }} />
        {slot.label}: {slot.material || t('Unknown')}
        <select id={`sync-filament-${i}`} value={choices[i]} disabled={busy} onChange={(e) => setChanges({ ...changes, [i]: e.target.value })}>
          <option value="">{t("Choose preset...")}</option>{presets.filter(p => p.isCompatible).map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
        </select>
      </label>)}
      {isShortened && <p role="status">{t("The selected printer has no nozzle for the other filaments.")}</p>}
      {!slots.length && (connectionError
        ? <p role="alert">{connectionError}</p>
        : <p role="status">{t(liveState ? 'No filament assignments reported' : 'Waiting for the printer...')}</p>)}
      {error && <p role="alert">{error}</p>}
      <div className="modal-footer ds-dialog__foot"><button className="ds-btn" disabled={busy} onClick={onClose}>{t("Cancel")}</button>
        {!slots.length && connectionError
          ? <button id="sync-filaments-retry" className="ds-btn ds-btn--primary" onClick={reconnectPrinterSession}>{t("Retry")}</button>
          : <button id="sync-filaments-apply" className="ds-btn ds-btn--primary" disabled={busy || !slots.length || choices.some((c) => !c)} onClick={() => void apply()}>{t("Sync")}</button>}</div>
    </div>
  </Dialog>;
};

export const FilamentSyncButton: React.FC = () => {
  const { t } = useTranslation();
  // The last reading only tells whether the printer reports filaments; the dialog reads the printer again.
  const offered = usePrinterConnectionStore((s) => {
    const last = s.liveState ?? s.cachedState;
    return s.printers.some((p) => p.id === s.selectedPrinterId) && (!last || !!last.filaments?.length);
  });
  const scope = usePrinterConnectionStore((s) => scopeOf(s.printers.find((p) => p.id === s.selectedPrinterId)));
  const busy = useAppStore((s) => !s.isEngineReady || s.isSlicing || s.isModelLoading || s.isSelectingPreset);
  const [open, setOpen] = useState(false);
  if (!offered && !open) return null;
  return <><button id="sync-printer-filaments" className="ds-btn" disabled={busy} onClick={() => setOpen(true)}>{t("Sync printer filaments...")}</button>
    {open && <SyncDialog key={scope} scope={scope} onClose={() => setOpen(false)} />}</>;
};
