import React from 'react';
import { useAppStore } from '../store/appStore';
import { useEngineStatus } from '../engine/orcaEngine';
import { usePlateStore } from '../plate/plateStore';
import { usePrefsStore } from '../prefs/prefsStore';
import { useAutosaveStatus } from '../shell/AutosaveStatus';
import { useTranslation } from "../i18n";

const Banner: React.FC<{ id: string; messageId: string; message: string; actionId: string; action: string; onAction: () => void }> = (
  { id, messageId, message, actionId, action, onAction }) => {
    const { t } = useTranslation();
  return (
    <div
      id={id}
      role="alert"
      style={{
        backgroundColor: '#7f1d1d',
        borderBottom: '1px solid #ef4444',
        color: '#fecaca',
        padding: '10px 16px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        fontSize: '0.875rem',
        fontWeight: 500,
        zIndex: 1000
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
        <span style={{ fontSize: '1.125rem' }}>{t("⚠️")}</span>
        <span id={messageId} style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{message}</span>
      </div>
      <button
        id={actionId}
        onClick={onAction}
        style={{
          background: 'transparent',
          border: '1px solid #f87171',
          color: '#fecaca',
          borderRadius: '4px',
          padding: '2px 8px',
          cursor: 'pointer',
          flex: 'none',
          fontSize: '0.75rem'
        }}
      >
        {action}</button>
    </div>
  );
};

export const ErrorBanner: React.FC = () => {
    const { t } = useTranslation();
  const engineError = useAppStore((state) => state.engineError);
  const setEngineError = useAppStore((state) => state.setEngineError);
  const ready = useAppStore(state => state.isEngineReady);
  const init = useAppStore(state => state.initApp);
  const save = useAppStore(state => state.saveProjectFile);
  const engineStopped = useEngineStatus(state => state.stopped);
  const autosaveOn = usePrefsStore(state => state.general.autosave);
  const { failed: autosaveFailed, savedAt } = useAutosaveStatus();
  const plateEmpty = usePlateStore(state => state.objects.length === 0);

  // Nothing works without the engine, so this replaces the errors of the calls it left behind.
  // The recovery dialog brings the project back after the reload.
  if (engineStopped) return <Banner id="engine-stopped-banner" messageId="engine-stopped-message"
    message={`${t('The slicing engine stopped. Restart it to continue.')} ${savedAt
      ? t('Your project was last backed up at {{time}}.', { time: new Date(savedAt).toLocaleTimeString() })
      : t('There is no automatic backup of this project.')}`}
    actionId="restart-engine-btn" action={t('Restart engine')} onAction={() => location.reload()} />;

  return <>
    {engineError && <Banner id="error-banner" messageId="error-message" message={engineError}
      actionId="dismiss-error-btn" action={t(ready ? 'Dismiss' : 'Retry')} onAction={() => ready ? setEngineError(null) : void init()} />}
    {autosaveOn && autosaveFailed && (plateEmpty
      // A project file needs an object, so all that helps here is another try.
      ? <Banner id="autosave-failed-banner" messageId="autosave-failed-message"
        message={t('Automatic backup is not working, because the browser storage is full or blocked. Changes to settings and plates are not backed up.')}
        actionId="autosave-failed-retry-btn" action={t('Retry')} onAction={() => void import('../shell/autosave').then(({ retryAutosave }) => retryAutosave()).catch(() => {})} />
      : <Banner id="autosave-failed-banner" messageId="autosave-failed-message"
        message={t('Automatic backup is not working, because the browser storage is full or blocked. Save your project to keep your changes.')}
        actionId="autosave-failed-save-btn" action={t('Save project')} onAction={() => void save().catch(() => {})} />)}
  </>;
};
