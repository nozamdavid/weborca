import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import { checkCloudSession } from './orcaCloud/account';

export async function start() {
  const root = ReactDOM.createRoot(document.getElementById('root')!);
  const callbackWindow = window as Window & { __orcaCloudCallback?: string; __octoEverywhereCallback?: string };
  if (location.pathname === '/orca-cloud/callback') {
    const callbackUrl = callbackWindow.__orcaCloudCallback || location.href;
    delete callbackWindow.__orcaCloudCallback;
    history.replaceState(null, '', '/orca-cloud/callback');
    const { CloudCallback } = await import('./orcaCloud/CloudCallback');
    root.render(<CloudCallback callbackUrl={callbackUrl} />);
    return () => root.unmount();
  }
  if (location.pathname === '/octoeverywhere/callback' || location.pathname.startsWith('/octoeverywhere/callback/')) {
    const callbackUrl = callbackWindow.__octoEverywhereCallback || location.href;
    delete callbackWindow.__octoEverywhereCallback;
    history.replaceState(null, '', '/octoeverywhere/callback');
    const { OctoEverywhereCallback } = await import('./printers/OctoEverywhereCallback');
    root.render(<OctoEverywhereCallback callbackUrl={callbackUrl} />);
    return () => root.unmount();
  }
  const [{ default: App }, { AppBoundary }] = await Promise.all([import('./App'), import('./AppBoundary')]);
  root.render(<React.StrictMode><AppBoundary><App /></AppBoundary></React.StrictMode>);
  // The cloud session is optional. Render first, then check in the background
  // with a bounded, cancellable request so a stalled gateway cannot hold the UI.
  const cloudStartup = new AbortController();
  void checkCloudSession({ signal: cloudStartup.signal, timeoutMs: 8000 }).catch(() => {});
  return async () => {
    cloudStartup.abort();
    const { useAppStore } = await import('./store/appStore');
    const { isInStep, useHistoryStore } = await import('./history');
    const state = useAppStore.getState();
    if (state.isSlicing) state.cancelSlice();
    if (state.isModelLoading || state.isSelectingPreset ||
      state.isSlicing || Object.keys(state.pendingOptions).length || useHistoryStore.getState().isRestoring ||
      state.sessionRecovery === 'restoring') throw new Error('A project operation is still running');
    const { describeLastBackup, endAutosaveSession, writeAutosave } = await import('./shell/autosave');
    const { useEngineStatus } = await import('./engine/orcaEngine');
    const { cancelOpenEdit, settleOpenEdit, useChanges } = await import('./store/changes');
    let notice: string | undefined;
    // A stopped engine has lost the project, so its last backup has to do.
    if (state.isEngineReady && useEngineStatus.getState().stopped) notice = describeLastBackup();
    else if (state.isEngineReady) {
      await settleOpenEdit();
      if (useChanges.getState().pending) throw new Error('A project operation is still running');
      // Forced recovery ignores the user's periodic-autosave preference. Backups that are still on offer stay.
      if (isInStep()) await writeAutosave();
      else notice = describeLastBackup();
    }
    // The stores outlive the engine, so an open text panel would point into the next one.
    await cancelOpenEdit();
    const { stopAppStartup } = await import('./store/appStore');
    stopAppStartup();
    root.unmount();
    useAppStore.setState({ isEngineReady: false });
    await endAutosaveSession();
    return notice;
  };
}
