import { confirmDialog } from '../components/ModalBackdrop';
import { getEngine } from '../engine/orcaEngine';
import { useHistoryStore } from '../history';
import { restorePlatesOnEmptyCanvas } from '../history/historyStore';
import { usePlateStore } from '../plate/plateStore';
import { isDefaultPlateName } from '../plates/plateName';
import { usePlatesStore } from '../plates/platesStore';
import { usePreviewStore } from '../preview/previewStore';
import { persistLastSetup, useAppStore } from '../store/appStore';
import { cancelOpenEdit, changesSettled, isCurrentProject, startProject } from '../store/changes';
import { autosaveRevision, isAtStartupBaseline } from './autosave';
import { openSlicedPackage } from './slicedPackage';
import { showToast } from './toastStore';

function projectActionBusy() {
  const app = useAppStore.getState();
  return !app.isEngineReady || app.isModelLoading || app.isSlicing || app.isSelectingPreset ||
    app.sessionRecovery === 'restoring' || Object.keys(app.pendingOptions).length > 0 ||
    useHistoryStore.getState().isRestoring;
}

/** Whether opening another file would discard work. */
function hasProject() {
  const app = useAppStore.getState();
  if (!app.modelFile && !app.sliceResult && usePlateStore.getState().objects.length === 0 && isAtStartupBaseline()) return false;
  const { plates } = usePlatesStore.getState();
  // There is no reliable saved/dirty marker. Protect populated projects and
  // workspace changes such as notes, custom plates and edited setup.
  return !!(app.modelFile || app.sliceResult || usePlateStore.getState().objects.length ||
    app.currentConfig.notes?.trim() || app.selectedFilaments.length > 1 ||
    [app.processOverrides, app.printerOverrides, app.filamentOverrides].some(map => Object.keys(map).length) ||
    plates.length > 1 || plates.some(plate =>
      plate.locked || !isDefaultPlateName(plate.name, plate.index) || Object.keys(plate.config).length));
}

function refuseWhileBusy() {
  const busy = projectActionBusy();
  if (busy) showToast('Wait for the current operation to finish.', 'error');
  return busy;
}

/** The answer is for the project the user saw: edits on their way land first, and one that lands meanwhile asks again. */
export async function approveProjectReplacement(confirmLabel: string) {
  for (;;) {
    if (refuseWhileBusy()) return false;
    await changesSettled();
    const asked = autosaveRevision();
    if (!hasProject()) return true;
    if (!(await confirmDialog({
      title: 'Close the current project?',
      message: 'Unsaved changes are lost.',
      confirmLabel,
      cancelLabel: 'Cancel'
    }))) return false;
    await changesSettled();
    if (autosaveRevision() === asked) return true;
  }
}

const openApproved = async (file: File) => !(await openSlicedPackage(file, true)) && useAppStore.getState().openProjectFile(file);

/**
 * User-facing project open. Recovery and history use the loader directly.
 * A function source runs only once replacing the project is approved, so a refusal costs no download.
 * Returns whether a project is open for Prepare. A sliced package shows its G-code in Preview instead.
 */
export async function requestOpenProject(source: File | (() => Promise<File>)) {
  if (!(await approveProjectReplacement('Open')) || refuseWhileBusy()) return false;
  if (typeof source !== 'function') return openApproved(source);

  // The approval is for the project as it is now.
  const project = startProject();
  const approved = autosaveRevision();
  const file = await source();
  await changesSettled();
  // Another file or a new project was opened since.
  if (!isCurrentProject(project)) return false;
  if (autosaveRevision() !== approved && !(await approveProjectReplacement('Open'))) return false;
  return !refuseWhileBusy() && openApproved(file);
}

/** Returns whether the workspace is empty now. */
export async function requestNewProject(): Promise<boolean> {
  return (await approveProjectReplacement('New project')) && closeProject();
}

/** Empties the workspace without a question. Returns whether it is empty now. */
export async function closeProject(): Promise<boolean> {
  // A slice can start while the question is open.
  if (refuseWhileBusy()) return false;

  const app = useAppStore.getState();
  useAppStore.setState({ isModelLoading: true, sliceStatusText: '' });
  try {
    await cancelOpenEdit();
    await usePlateStore.getState().deleteAll();
    await restorePlatesOnEmptyCanvas(await getEngine());
    await (await import('../calibration/calibrationRunner')).endCalibration();
    await app.applyOptionChange('notes', '', 'print');
    app.invalidateSlicePreview();
    useAppStore.setState({ modelFile: null, modelObjects: null });
    persistLastSetup();
    usePreviewStore.getState().resetGcodeAction();
    await useHistoryStore.getState().initHistory();
    await (await import('./autosave')).clearAutosave();
    return true;
  } catch (error) {
    showToast(`Failed to start a new project: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return false;
  } finally {
    useAppStore.setState({ isModelLoading: false });
  }
}
