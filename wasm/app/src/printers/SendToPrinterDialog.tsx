import { MobileInput } from '../mobile/MobileInput';
import { useMobile } from '../mobile/useMobile';
import { MobileSelect } from '../mobile/MobileSelect';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { useEngineStatus } from '../engine/orcaEngine';
import { effectivePreset } from '../presets/effectivePreset';
import { useAppStore, type AppState } from '../store/appStore';
import { useChanges } from '../store/changes';
import { createPrinterApi } from './api';
import { octoEverywhereCapabilities } from './octoEverywhere';
import { isMonitorOnly, type PhysicalPrinter, type PrinterApi, type PrintOutcome } from './types';
import { fileWritten, savedPrinter, transferTo, usePrinterConnectionStore } from './connectionStore';
import { useTranslation } from '../i18n';
import { Dialog } from '../components/Dialog';
import { isInStep, OUT_OF_STEP } from '../history';
import { getExportGcodePayload } from '../shell/exportGcode';
import { UploadProgress } from './UploadProgress';

/** What the user agrees to when confirming a print. A change to any of it withdraws the confirmation. */
interface PrintConfirmation { printer: string; filename: string; gcode: Uint8Array }

/** The printer record as the user knows it: which one, its profile, where it is and whose account reaches it. Tokens may rotate. */
const printerIdentity = (p: PhysicalPrinter) => JSON.stringify([p.id, p.name, p.preset, p.host_type, p.print_host, p.serial,
  p.cloud_device_id, p.cloud_team_id, p.cloud_region, p.cloud_account, p.printhost_user, p.octoeverywhere?.mode,
  p.octoeverywhere?.connection?.connectionId, p.octoeverywhere?.connection?.printerId, p.octoeverywhere?.connection?.url]);

interface Transfer {
  /** The transfer on its way. Only one runs at a time. `remote`: through OctoEverywhere, where it can be cancelled. */
  running?: { cancelled: boolean; remote: boolean; api?: PrinterApi };
  progress: number;
  message: { ok?: boolean; text: string } | null;
  /** The file name as the user typed it. */
  filename?: string;
  /** Whether the open dialog has picked its printer. */
  opened?: boolean;
}
const IDLE: Transfer = { progress: 0, message: null };
/** What the dialog is sending. Kept outside of it, because a change of layout replaces the dialog while it is open. */
const useTransfer = create<Transfer>(() => IDLE);

/** An opened G-code file does not say which profile it was sliced for. A slice always belongs to the selected one. */
const isGcodeFile = ({ modelFile, modelObjects }: AppState) => /\.gcode$/i.test(modelFile?.name ?? '') && !modelObjects?.length;

/** Printer settings that leave the G-code as it is: the connection, notes, the picture of the bed and default profiles. */
const NOT_IN_GCODE = /^(print_?host|host_type|printer_agent|bbl_use_printhost|flashforge_serial|printer_notes|bed_custom_|default_\w+_profile)/;
/** What the machine is like. An unsaved change of it makes the G-code one for another machine. */
const MACHINE = ['nozzle_diameter', 'printable_area', 'printable_height'];
/**
 * Whether the G-code was sliced for another printer profile than the one this printer uses. Two profiles with the same
 * parent and the same values count as one. The G-code goes when the settings change, so those in the store are the ones it
 * was sliced with. Other unsaved changes than those of the machine are the user's choice for this print, and are not compared.
 */
function slicedForAnother(printer: PhysicalPrinter, app: AppState): boolean {
  if (!printer.preset || isGcodeFile(app)) return false;
  const profile = (system: string, values: Record<string, string>) =>
    JSON.stringify([system, Object.entries(values).filter(([key]) => !NOT_IN_GCODE.test(key)).sort()]);
  // As it was when it was selected. The saved one of that name can be another by now.
  const { system, values } = app.selectedUserPresets.printer ?? { system: app.selectedPrinter, values: {} };
  // A damaged profile, whose parents form a circle, throws.
  try {
    const now = effectivePreset('printer', printer.preset, app.userPresets);
    return profile(now.preset, now.values) !== profile(system, values) || MACHINE.some(key => app.currentConfig[key] !== app.presetConfig[key]);
  } catch { return true; }
}

/** A definite "no" from the printer or the gateway. Timeouts and lost connections leave the outcome unknown. */
const refused = (error: unknown) => {
  const { status, refused } = error as { status?: number; refused?: boolean };
  return !!refused || (!!status && status >= 400 && status < 500 && status !== 408);
};

/** What to say when the printer took the file, but the print did not simply start. */
const OUTCOMES: Record<PrintOutcome, { ok?: boolean; text: string }> = {
  queued: { ok: true, text: 'Sent to {{printer}}. The print waits in the queue of the printer.' },
  stored: { ok: false, text: 'Sent to {{printer}}, but the print did not start. Check the printer, then start the file there.' },
  unknown: { text: 'Sent to {{printer}}. The printer did not say whether the print started. Check the printer.' }
};

/**
 * "Send to printer" after slicing, like desktop's upload dialog. Starting a print is a separate, confirmed
 * step, because it moves a real machine.
 */
export const SendToPrinterDialog: React.FC<{ getGcode: () => Uint8Array | null; defaultFilename: string }> = ({ getGcode, defaultFilename }) => {
  const { t } = useTranslation();
  const { sendDialogOpen, printers, selectedPrinterId, selectPrinter, closeSendDialog, openDialog, liveState } = usePrinterConnectionStore();
  const preset = useAppStore((s) => s.selectedPrinter);
  const gcodeFile = useAppStore(isGcodeFile);
  // Preparing the file needs the engine.
  const engineStopped = useEngineStatus((s) => s.stopped);
  // A change on its way to the engine, such as the setup of the chosen printer, can still drop the G-code.
  const changing = useChanges((s) => s.pending > 0);
  const settling = useAppStore((s) => !s.isEngineReady || s.isSelectingPreset) || changing;
  const { running, progress, message, filename = defaultFilename } = useTransfer();
  const busy = !!running;
  const [confirmation, setConfirmation] = useState<PrintConfirmation | null>(null);
  // A new slice replaces the G-code the dialog would send; re-render so an older confirmation goes away.
  useAppStore((s) => s.sliceResult);
  // The dialog only ever sends the slice result's plate. A path off the bed may be uploaded, but not printed from here.
  const offBed = useAppStore((s) => !!s.sliceResult?.toolpathOutside);
  const chosen = printers.find((p) => p.id === selectedPrinterId);
  const wrongProfile = useAppStore((s) => !!chosen && slicedForAnother(chosen, s));
  const confirmPrint = !!confirmation && !!chosen && confirmation.printer === printerIdentity(chosen) && !wrongProfile &&
    confirmation.filename === filename.trim() && confirmation.gcode === getGcode();
  useEffect(() => { if (confirmation && !confirmPrint) setConfirmation(null); }, [confirmation, confirmPrint]);
  const filenameInputRef = useRef<HTMLInputElement>(null);
  const mobile = useMobile();

  useEffect(() => {
    if (!sendDialogOpen || useTransfer.getState().opened) return;
    useTransfer.setState({ opened: true });
    // Prefer the machine that uses the preset selected in the app, unless the chosen one does.
    const match = printers.find((p) => p.preset && p.preset === preset);
    if (match && chosen?.preset !== preset) selectPrinter(match.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendDialogOpen]);

  useEffect(() => {
    if (sendDialogOpen && printers.length > 0 && !mobile) {
      const timer = setTimeout(() => {
        filenameInputRef.current?.focus();
        filenameInputRef.current?.select();
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [sendDialogOpen, printers.length, mobile]);

  if (!sendDialogOpen) return null;
  const printer = printers.find((p) => p.id === selectedPrinterId);

  const remote = printer?.octoeverywhere?.mode === 'remote';
  // The printer can be removed while a file is on its way to it. What became of the file still shows.
  const empty = printers.length === 0 && !running && !message;
  const remoteCaps = remote && printer ? liveState?.octoeverywhere?.capabilities ?? octoEverywhereCapabilities(printer.host_type) : undefined;
  const monitorOnly = isMonitorOnly(printer);
  const noUpload = monitorOnly || (remote && !remoteCaps?.rawGcodeUpload);
  // Choosing a printer with another profile drops the slice.
  const outdated = !getGcode();
  const uploadDisabled = noUpload || settling || outdated || wrongProfile || engineStopped;
  const printDisabled = offBed || uploadDisabled || (remote && !remoteCaps?.rawGcodeStart);

  /** Uploads; with `agreed`, also starts printing exactly what was confirmed. */
  const send = async (agreed?: PrintConfirmation) => {
    const print = !!agreed;
    const rawGcode = agreed?.gcode ?? getGcode();
    if (!rawGcode || !printer || uploadDisabled || (print && printDisabled) || useTransfer.getState().running) return;
    const identity = agreed?.printer ?? printerIdentity(printer);
    const operation: NonNullable<Transfer['running']> = { cancelled: false, remote };
    useTransfer.setState({ running: operation, progress: 0, message: null });
    /** The printer record, as long as it is the one this file is meant for. */
    const target = () => {
      const saved = savedPrinter(printer.id);
      return saved && printerIdentity(saved) === identity ? saved : undefined;
    };
    const deliver = async (): Promise<Transfer['message']> => {
      const prepared = await getExportGcodePayload();
      if (!prepared || operation.cancelled) return null;
      // Checked again right before sending: the record, its profile and the G-code can change while the payload is prepared.
      const latest = target();
      if (!latest || slicedForAnother(latest, useAppStore.getState()) || getGcode() !== rawGcode) return { ok: false, text: t('The printer or the G-code changed. Nothing was sent.') };
      if (useEngineStatus.getState().stopped) return { ok: false, text: t('The slicing engine stopped. Restart it to continue.') };
      if (!isInStep()) return { ok: false, text: t(OUT_OF_STEP) };
      operation.api = createPrinterApi(latest);
      const name = agreed?.filename ?? filename.trim();
      const result = await operation.api.upload({
        filename: name, gcode: prepared.gcode, print,
        onProgress: value => { if (!operation.cancelled) useTransfer.setState({ progress: value }); },
        beforeStart: () => {
          if (operation.cancelled || !target())
            throw Object.assign(new Error(t('The printer was changed or removed meanwhile. Nothing was started.')), { refused: true });
        }
      }).finally(() => fileWritten(latest, `gcode/${name}`));
      const { ok, text } = result ? OUTCOMES[result] : { ok: true, text: print ? 'Sent to {{printer}}. The print is starting.' : 'Sent to {{printer}}.' };
      return { ok, text: t(text, { printer: printer.name }) };
    };
    const outcome = await transferTo(printer, deliver).catch((e: unknown): Transfer['message'] => {
      const text = e instanceof Error ? e.message : String(e);
      return { ok: false, text: print && !refused(e)
        ? `${text} ${t('The print may already have started. Check the printer before choosing Print again.')}` : text };
    });
    operation.api?.dispose?.();
    useTransfer.setState({
      running: undefined,
      message: operation.cancelled ? { text: 'Upload cancelled. The file may already be in Printer files.' }
        : outcome === undefined ? { ok: false, text: t('A file is already being sent to this printer, here or in another tab. Nothing was sent.') } : outcome
    });
  };

  const close = () => {
    closeSendDialog();
    useTransfer.setState(IDLE, true);
    setConfirmation(null);
  };
  const handleClose = () => { if (!busy) close(); };

  const dialog = (
    <Dialog className="ds-scrim" onClose={handleClose} id="send-to-printer-dialog" role="dialog" aria-modal="true" aria-label={t('Send to printer')}>
      <div className="ds-dialog printer-sheet printer-send">
        <header className="ds-dialog__head"><h2 className="ds-title ds-title--dialog">{t('Send to printer')}</h2></header>
        <div className="ds-dialog__body">
        {empty ? (
          <>
            <div>{t('No printer is set up yet.')}</div>
          </>
        ) : (
          <>
            <label className="printer-field">
              {t('Printer')}
              <MobileSelect className="ds-select" id="send-printer" value={selectedPrinterId ?? ''} onValueChange={(value) => { selectPrinter(value); setConfirmation(null); }} disabled={busy}>
                {!printer && <option value={selectedPrinterId ?? ''} disabled>{t('Choose a printer')}</option>}
                {printers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </MobileSelect>
            </label>
            {selectedPrinterId && !printer && <div id="send-printer-gone" className="printer-warning" role="status">{t('The printer you chose is no longer saved. Choose a printer.')}</div>}
            <label className="printer-field">
              {t('File name')}
              <MobileInput
                ref={filenameInputRef}
                id="send-filename"
                className="ds-input"
                autoFocus
                value={filename}
                onChange={(e) => useTransfer.setState({ filename: e.target.value })}
                disabled={busy}
              />
            </label>
            {printer && !printer.preset && !gcodeFile && <div id="send-sliced-for">{t('Sliced for {{profile}}. Check that this is the right profile for the printer.', { profile: preset })}</div>}
            {running && <UploadProgress fraction={progress} waitForPrinter={running.remote} onCancel={running.remote ? () => {
              running.cancelled = true;
              running.api?.dispose?.();
            } : undefined} />}
            {message && <div id="send-result" role="status" data-ok={message.ok} className="printer-result">{message.text}</div>}
            {monitorOnly && <div id="send-monitor-only">{t('This cloud connection supports monitoring. Export the G-code to send it using the printer’s app.')}</div>}
            {remote && <p>{remoteCaps?.sendReason || t(noUpload ? 'File transfers are not available for this remote printer.' : 'Upload stores the G-code. To start separately, use Device → Printer files.')}</p>}
            {outdated && <div id="send-outdated" className="printer-warning" role="status">{t('⚠️ Slice result is outdated. Please re-slice.')}</div>}
            {wrongProfile && !outdated && !settling && <div id="send-wrong-profile" className="printer-warning" role="status">{t(printer!.preset === preset
              ? 'The G-code was sliced with other printer settings than the profile {{preset}} has now. Save your changes to the profile, or choose another profile, then this one again, and slice.'
              : 'The G-code was sliced for {{profile}}, but {{printer}} uses {{preset}}.', { profile: preset, printer: printer!.name, preset: printer!.preset! })}</div>}
            {engineStopped && <div id="send-engine-stopped" className="printer-warning" role="status">{t('The slicing engine stopped. Restart it to continue.')}</div>}
            {offBed && <div id="send-off-bed" className="printer-warning">{t('A G-code path goes beyond plate boundaries.')}</div>}
            {confirmPrint && <div id="send-confirm-text" className="printer-warning">{t('This uploads the file and starts printing on {{printer}} right away.', { printer: printer?.name ?? '' })}</div>}
          </>
        )}
        </div>
        <footer className="ds-dialog__foot">
          {empty ? <>
            <button className="ds-btn" onClick={handleClose}>{t('Close')}</button>
            <button className="ds-btn ds-btn--primary" id="send-add-printer" autoFocus onClick={() => { close(); openDialog(null); }}>{t('Add a printer')}</button>
          </> : <>
              <button className="ds-btn" id="send-close" onClick={handleClose} disabled={busy}>{t("Close")}</button>
              <button className="ds-btn" id="send-upload" onClick={() => send()} disabled={busy || !filename.trim() || !printer || uploadDisabled}>{t("Upload")}</button>
              {confirmPrint ? (
                // The confirmation is used up here: another attempt asks again.
                <button className="ds-btn ds-btn--primary" id="send-print-confirm" onClick={() => { setConfirmation(null); void send(confirmation!); }} disabled={busy || printDisabled}>{t("Confirm: upload and start print")}</button>
              ) : (
                !remote && <button className="ds-btn ds-btn--primary" id="send-print" onClick={() => {
                  const gcode = getGcode();
                  if (printer && gcode) setConfirmation({ printer: printerIdentity(printer), filename: filename.trim(), gcode });
                }} disabled={busy || !filename.trim() || !printer || printDisabled}>{t("Upload and print")}</button>
              )}
          </>}
        </footer>
      </div>
    </Dialog>
  );

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
};
