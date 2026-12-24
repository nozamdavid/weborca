import React, { useState } from 'react';
import { showStartFailure } from './alpha/startFailed';
import { useEngineStatus } from './engine/orcaEngine';
import { useTranslation } from './i18n';
import { writeAutosave } from './shell/autosave';
import { useAutosaveStatus } from './shell/AutosaveStatus';
import { useAppStore, type AppState } from './store/appStore';
import { changesSettled } from './store/changes';

/** A change that takes longer may never end. */
const CHANGE_TIMEOUT_MS = 10_000;
const timeout = () => new Promise<false>(resolve => setTimeout(resolve, CHANGE_TIMEOUT_MS, false));

let crashed = false;
/** True once the crash page has replaced the app. The app unmounts then, and the engine has to stay for saving. */
export const appCrashed = () => crashed;

function CrashPage({ backingUp }: { backingUp: boolean }) {
  const { t } = useTranslation();
  const ready = useAppStore(state => state.isEngineReady);
  const stopped = useEngineStatus(state => state.stopped);
  const saveProject = useAppStore(state => state.saveProjectFile);
  const { saving: writing, savedAt } = useAutosaveStatus();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const save = async () => {
    setSaving(true);
    setFailure('');
    try {
      // Half a change must not be saved, and the next start offers the last backup.
      if (await Promise.race([changesSettled().then(() => true), timeout()])) await saveProject();
      else setFailure(t('Wait for the current operation to finish.'));
    }
    catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setSaving(false); }
  };
  const padding = ['top', 'right', 'bottom', 'left'].map(side => `max(24px, env(safe-area-inset-${side}))`).join(' ');
  return <div role="alert" style={{ position: 'fixed', inset: 0, display: 'flex', overflowY: 'auto', padding }}>
    {/* Automatic margins centre the text and still let a short screen scroll to its top. */}
    <div style={{ margin: 'auto', maxWidth: 420, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16,
      textAlign: 'center', overflowWrap: 'anywhere' }}>
      <p style={{ margin: 0 }}>{t('WebOrca stopped because of an error. Reload the page to continue.')}</p>
      <p style={{ margin: 0 }}>{backingUp || writing ? t('Auto saving...')
        : savedAt ? t('Your project was last backed up at {{time}}.', { time: new Date(savedAt).toLocaleTimeString() })
          : t('There is no automatic backup of this project.')}</p>
      {failure && <p style={{ margin: 0 }}>{failure}</p>}
      {ready && !stopped && <button type="button" className="ds-btn" disabled={saving} onClick={() => void save()}>
        {t(saving ? 'Saving' : 'Save project')}
      </button>}
      <button type="button" className="ds-btn ds-btn--primary" onClick={() => location.reload()}>{t('Reload')}</button>
    </div>
  </div>;
}

/** The crash page fails as well when a store is broken. The plain page uses none. */
class CrashPageBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { showStartFailure(error, 'WebOrca stopped because of an error. Reload the page to continue.'); }
  render() { return this.state.failed ? null : this.props.children; }
}

/** React unmounts everything after an uncaught render or effect error; show why instead of a blank page. */
export class AppBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean; backingUp: boolean }> {
  state = { failed: false, backingUp: false };
  static getDerivedStateFromError() { return { failed: true, backingUp: true }; }
  // Signing in again starts the app a second time in the same tab.
  componentDidMount() { crashed = false; }
  componentDidCatch(error: Error) {
    crashed = true;
    console.error('[WebOrca] stopped after an error:', error, error?.cause ?? '');
    // The scheduled backups end with the app. One more, while the engine still holds the project. A question on screen has
    // just been answered with no, and what waited for it ends first.
    const backup = new Promise(resolve => setTimeout(resolve)).then(() => {
      // Nobody waits for a slice any more, but saving would. One that waited for a change can still start.
      const cancelSlice = ({ isSlicing, cancelSlice }: AppState) => { if (crashed && isSlicing) cancelSlice(); };
      cancelSlice(useAppStore.getState());
      useAppStore.subscribe(cancelSlice);
      return changesSettled();
    }).then(() => writeAutosave()).catch(cause => console.error('[WebOrca] backup failed:', cause));
    void Promise.race([backup, timeout()]).then(() => this.setState({ backingUp: false }));
  }
  render() {
    return this.state.failed ? <CrashPageBoundary><CrashPage backingUp={this.state.backingUp} /></CrashPageBoundary> : this.props.children;
  }
}
