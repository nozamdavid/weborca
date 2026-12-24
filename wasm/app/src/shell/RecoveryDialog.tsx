import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/appStore';
import { useEngineStatus } from '../engine/orcaEngine';
import { discardAutosave, isRedundantAutosave, recoverableSessions, restoreAutosave, startAutosave } from './autosave';
import type { AutosaveSession } from './autosave';
import { useAutosaveStatus } from './AutosaveStatus';
import { approveProjectReplacement } from './projectActions';
import { showToast } from './toastStore';
import { Dialog } from '../components/Dialog';
import { useTranslation } from "../i18n";

/** Offers the projects that closed tabs left behind, and runs the autosave timer once the engine is ready. */
export const RecoveryDialog: React.FC = () => {
    const { t } = useTranslation();
  const isEngineReady = useAppStore((s) => s.isEngineReady);
  const startFailed = useAppStore((s) => !s.isEngineReady && !s.isEngineInitializing && !!s.engineError);
  const engineStopped = useEngineStatus((s) => s.stopped);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** Undefined until the backups have been read. */
  const [sessions, setSessions] = useState<AutosaveSession[]>();
  const [selectedKey, setSelectedKey] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);

  // The backups live in IndexedDB, so the offer does not wait for the engine to load.
  useEffect(() => {
    let cancelled = false;
    void recoverableSessions().catch((err): AutosaveSession[] => {
      console.warn('[autosave] could not read the backups:', err);
      useAutosaveStatus.setState({ failed: true });
      return [];
    }).then((found) => { if (!cancelled) setSessions(found); });
    return () => { cancelled = true; };
  }, []);

  // The timer starts after the offer is answered, so autosave does not export while a project is being restored.
  const answered = sessions?.length === 0;
  useEffect(() => (isEngineReady && answered ? startAutosave() : undefined), [isEngineReady, answered]);

  /** Takes a session off the offer. `newer` is the backup another tab has stored in its place. */
  const forget = (key: string, newer?: AutosaveSession) =>
    setSessions((current) => current?.flatMap((session) => session.key !== key ? [session] : newer ? [newer] : []));
  const discard = async (session: AutosaveSession) => {
    // A backup that cannot be deleted is offered again at the next start.
    forget(session.key, await discardAutosave(session).catch((err) => {
      console.warn('[autosave] could not discard the backup:', err);
      useAutosaveStatus.setState({ failed: true });
      return undefined;
    }));
  };

  // Empty records require the startup baseline to prove redundancy.
  const offered = (sessions ?? []).filter((session) => isEngineReady ? !isRedundantAutosave(session) : session.objects > 0);
  const redundant = isEngineReady ? sessions?.find(isRedundantAutosave) : undefined;
  useEffect(() => { if (redundant) void discard(redundant); }, [redundant]);

  // The error banner has the way out of a failed engine, so the offer must not cover it.
  const open = offered.length > 0 && !startFailed && !engineStopped;
  // Enter must not discard a project unread, so the focus starts on Restore, or on the heading while that is disabled.
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const choosing = wasOpen.current && document.activeElement instanceof HTMLInputElement;
    wasOpen.current = open;
    if (open && !choosing) (restoreButton.current?.disabled ? heading : restoreButton).current?.focus();
  }, [open, sessions, isEngineReady, busy]);
  if (!open) return null;
  const selected = offered.find((session) => session.key === selectedKey) ?? offered[0];
  const count = (session: AutosaveSession) => t(session.objects === 1 ? '{{count}} object' : '{{count}} objects', { count: session.objects });

  const restore = async () => {
    setBusy(true);
    setError('');
    // The offer can come late, when a project is already open.
    if (!await approveProjectReplacement('Restore')) {
      setBusy(false);
      return;
    }
    const previousRecovery = useAppStore.getState().sessionRecovery;
    let restored = false;
    try {
      restored = await restoreAutosave(selected.key);
      if (restored) setSessions([]);
      else {
        showToast(t('That session was opened or discarded in another tab.'), 'info');
        forget(selected.key);
      }
    }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally {
      useAppStore.setState({ sessionRecovery: restored ? 'restored' : previousRecovery });
      setBusy(false);
    }
  };
  return (
    // Only an answer closes the offer. A stray Escape or click must not lose the way back to the project.
    <Dialog onClose={() => {}} id="recovery-dialog" role="dialog" aria-label={t("Recover project")}>
      <div className="modal-content ds-dialog">
        <h3 ref={heading} tabIndex={-1} style={{ margin: 0, outline: 'none' }}>{t(offered.length === 1 ? "Restore your last session?" : "Restore a previous session?")}</h3>
        {offered.length === 1 ? (
          <p style={{ margin: 0, lineHeight: 1.5 }}>
            {selected.objects > 0 && <>{t(selected.objects === 1 ? 'The project contains {{count}} object.' : 'The project contains {{count}} objects.', { count: selected.objects })}{' '}</>}
            {t('An automatic backup from {{date}} is available.', { date: new Date(selected.savedAt).toLocaleString() })}</p>
        ) : <>
          <p style={{ margin: 0, lineHeight: 1.5 }}>{t('Choose a session to restore. The others are offered again at the next start.')}</p>
          {offered.map((session) => (
            <label key={session.key} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input type="radio" name="recovery-session" checked={session === selected} disabled={busy} onChange={() => setSelectedKey(session.key)} />
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {session.name || t('Unsaved project')}
                <span style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)' }}>{new Date(session.savedAt).toLocaleString()} · {count(session)}</span>
              </span>
            </label>
          ))}
        </>}
        {error && <p role="alert">{error}</p>}
        <div className="ds-dialog__foot">
          <button className="ds-btn" id="recovery-discard" disabled={busy} onClick={() => { setError(''); void discard(selected); }}>{t("Discard")}</button>
          {/* The backups stay, and the next start offers them again. This session has a backup of its own. */}
          {error && <button className="ds-btn" id="recovery-later" disabled={busy} onClick={() => setSessions([])}>{t("Later")}</button>}
          <button ref={restoreButton} className="ds-btn ds-btn--primary" id="recovery-restore" disabled={busy || !isEngineReady} onClick={() => void restore()}>{t("Restore")}</button>
        </div>
      </div>
    </Dialog>
  );
};
