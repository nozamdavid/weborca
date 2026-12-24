import { useTranslation } from "../i18n";
import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { create } from 'zustand';
import { Dialog } from './Dialog';

/** Open modals, bottom to top. Escape only reaches the top one. */
const stack: symbol[] = [];
const handlers = new Map<symbol, () => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || stack.length === 0) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    handlers.get(stack[stack.length - 1])?.();
  });
}

type ConfirmOptions = { title: string; message: string; confirmLabel?: string; cancelLabel?: string };
type ConfirmAnswer = boolean | 'alternative';
interface ConfirmState {
  request: Required<ConfirmOptions> & { alternativeLabel?: string; resolve: (answer: ConfirmAnswer) => void } | null;
}
const useConfirmStore = create<ConfirmState>(() => ({ request: null }));

/** Whether ConfirmHost is there to show a question. It goes with the app after a crash, when saving waits for the answer. */
let canAsk = true;

/** Asks the user in an in-app modal (not a browser alert). Resolves true when they confirm. */
export async function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return (await chooseDialog(opts)) === true;
}

/** confirmDialog with a second way to go ahead, which resolves 'alternative'. */
export function chooseDialog(opts: ConfirmOptions & { alternativeLabel?: string }): Promise<ConfirmAnswer> {
  if (!canAsk) return Promise.resolve(false);
  return new Promise<ConfirmAnswer>((resolve) => {
    useConfirmStore.getState().request?.resolve(false);
    useConfirmStore.setState({
      request: { confirmLabel: 'Discard', cancelLabel: 'Keep editing', ...opts, resolve }
    });
  });
}

export const confirmDiscard = (what = 'changes'): Promise<boolean> =>
  confirmDialog({ title: "Discard unsaved changes?", message: `Your ${what} have not been saved and will be lost.` });

/**
 * Backdrop of a dialog. Clicking outside the dialog or pressing Escape asks to close it, and when `dirty` the user is
 * first asked to confirm discarding their changes.
 */
export const ModalBackdrop: React.FC<
  Omit<React.HTMLAttributes<HTMLDivElement>, 'onClick'> & { onClose: () => void; dirty?: boolean; dirtyWhat?: string }
> = ({ onClose, dirty, dirtyWhat, className = 'modal-backdrop', children, ...rest }) => {
  const latest = useRef({ onClose, dirty, dirtyWhat });
  latest.current = { onClose, dirty, dirtyWhat };
  const asking = useRef(false);

  const requestClose = useCallback(async () => {
    const { onClose: close, dirty: isDirty, dirtyWhat: what } = latest.current;
    if (!isDirty) return close();
    if (asking.current) return;
    asking.current = true;
    const ok = await confirmDiscard(what);
    asking.current = false;
    if (ok) close();
  }, []);

  useEffect(() => {
    const id = Symbol('modal');
    stack.push(id);
    handlers.set(id, requestClose);
    return () => {
      stack.splice(stack.indexOf(id), 1);
      handlers.delete(id);
    };
  }, [requestClose]);

  // Only a press that starts and ends on the backdrop closes, so dragging a text selection out of a field does not.
  const pressedOnBackdrop = useRef(false);
  return (
    <div
      {...rest}
      className={className}
      onMouseDown={(e) => { pressedOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (pressedOnBackdrop.current && e.target === e.currentTarget) requestClose(); }}
    >
      {children}
    </div>
  );
};

/** Renders the pending confirmation of confirmDialog(). Mount once. */
export const ConfirmHost: React.FC = () => {
  const { t } = useTranslation();
  const request = useConfirmStore((s) => s.request);
  useLayoutEffect(() => {
    canAsk = true;
    return () => {
      canAsk = false;
      useConfirmStore.getState().request?.resolve(false);
      useConfirmStore.setState({ request: null });
    };
  }, []);
  if (!request) return null;
  const answer = (choice: ConfirmAnswer) => {
    useConfirmStore.setState({ request: null });
    request.resolve(choice);
  };
  return (
    <Dialog onClose={() => answer(false)} role="alertdialog" aria-label={t(request.title)} data-testid="confirm-dialog" className="ds-scrim--confirm">
      <div className="ds-dialog ds-dialog--sm">
        <div className="ds-dialog__head"><h2 className="ds-title--dialog">{t(request.title)}</h2></div>
        <div className="ds-dialog__body"><p className="dialog-message">{t(request.message)}</p></div>
        <div className="ds-dialog__foot">
          <button className="ds-btn" data-testid="confirm-cancel" autoFocus onClick={() => answer(false)}>{t(request.cancelLabel)}</button>
          {request.alternativeLabel && <button className="ds-btn" data-testid="confirm-alternative" onClick={() => answer('alternative')}>{t(request.alternativeLabel)}</button>}
          <button className="ds-btn ds-btn--primary" data-testid="confirm-ok" onClick={() => answer(true)}>{t(request.confirmLabel)}</button>
        </div>
      </div>
    </Dialog>
  );
};
