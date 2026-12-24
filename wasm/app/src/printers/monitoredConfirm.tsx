import React, { useEffect, useRef, useState } from 'react';
import { Dialog } from '../components/Dialog';
import { translate, useTranslation } from '../i18n';
import { usePrinterConnectionStore } from './connectionStore';
import type { PrinterApi, PrinterState } from './types';

/** An action that depends on what the printer is doing: the state it was chosen in, and the states it makes sense in. */
export interface Moment { seen: PrinterState | null; applies: (state: PrinterState) => boolean }

/**
 * Throws unless `api` is the connection being monitored and its printer answers. With `moment`, the printer must also
 * still be at the job it was at then, and in a state the action makes sense in.
 */
export function checkStillValid(api: PrinterApi | null | undefined, moment?: Moment): void {
  const { activeApi, status, liveState } = usePrinterConnectionStore.getState();
  if (!api || activeApi !== api || status !== 'online' || !liveState || liveState.state === 'offline')
    throw new Error(translate('The printer is not connected. Nothing was sent.'));
  if (moment && (liveState.file !== moment.seen?.file || liveState.jobId !== moment.seen?.jobId || !moment.applies(liveState)))
    throw new Error(translate('The printer state changed. Nothing was sent.'));
}

interface Question { title: string; message: string; confirmLabel: string; cancelLabel: string }

/**
 * A confirmation for a printer action. `ask` resolves to the user's answer. As soon as `checkStillValid` fails, it withdraws
 * the question and rejects with the reason. Render `dialog` next to the control.
 */
export function useMonitoredConfirm() {
  const { t } = useTranslation();
  const [question, setQuestion] = useState<Question & { answer: (ok: boolean) => void }>();
  const withdraw = useRef<() => void>();
  useEffect(() => () => withdraw.current?.(), []);

  const ask = async (api: PrinterApi | null | undefined, asked: Question, moment?: Moment) => {
    withdraw.current?.();
    checkStillValid(api, moment);
    return new Promise<boolean>((resolve, reject) => {
      const close = () => {
        stopWatching();
        withdraw.current = undefined;
        setQuestion(undefined);
      };
      const check = () => { try { checkStillValid(api, moment); return true; } catch (reason) { close(); reject(reason); } };
      const stopWatching = usePrinterConnectionStore.subscribe(check);
      const answer = (ok: boolean) => { if (!ok || check()) { close(); resolve(ok); } };
      withdraw.current = () => answer(false);
      setQuestion({ ...asked, answer });
    });
  };

  const dialog = question && (
    <Dialog onClose={() => question.answer(false)} role="alertdialog" aria-label={t(question.title)} data-testid="confirm-dialog" className="ds-scrim--confirm">
      <div className="ds-dialog ds-dialog--sm">
        <div className="ds-dialog__head"><h2 className="ds-title--dialog">{t(question.title)}</h2></div>
        <div className="ds-dialog__body"><p className="dialog-message">{t(question.message)}</p></div>
        <div className="ds-dialog__foot">
          <button className="ds-btn" data-testid="confirm-cancel" autoFocus onClick={() => question.answer(false)}>{t(question.cancelLabel)}</button>
          <button className="ds-btn ds-btn--primary" data-testid="confirm-ok" onClick={() => question.answer(true)}>{t(question.confirmLabel)}</button>
        </div>
      </div>
    </Dialog>
  );
  return { ask, dialog };
}
