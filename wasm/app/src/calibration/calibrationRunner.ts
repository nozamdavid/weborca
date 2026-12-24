import { usePlateStore } from '../plate/plateStore';
import { useAppStore } from '../store/appStore';
import { captureSettings, restoreSnapshot, useHistoryStore } from '../history';
import { getEngine } from '../engine/orcaEngine';
import { noteCalibration, revertCalibration } from './calibrationChanges';
import type { HistorySnapshot } from '../history/types';
import type { ObjectTreeData } from '../objectlist/types';
import { inTurn } from '../store/changes';

/**
 * Checks whether a snapshot represents a valid retained history state.
 * Empty snapshots are valid with no slot. Nonempty snapshots require an allocated slot and filePath.
 */
function isValidHistorySnapshot(snap: HistorySnapshot | null | undefined): boolean {
  if (!snap) return false;
  if (snap.isEmpty) return true;
  return (
    typeof snap.filePath === 'string' &&
    snap.filePath.length > 0 &&
    typeof snap.slotId === 'number' &&
    snap.slotId >= 0
  );
}

/** Puts the settings back once the engine has ended the calibration, which it does when the last of its objects is gone. */
export async function endCalibration(): Promise<void> {
  if (!Object.keys(useAppStore.getState().calibrationChanges).length) return;
  if (await (await getEngine()).call('getCalibration', {}) === null) await revertCalibration();
}

/** The calibration on the plate and the places of its objects in the list, or null when there is none. */
export async function calibrationOnPlate(): Promise<{ objects: number[] } | null> {
  try {
    const calibration = await (await getEngine()).call('getCalibration', {}) as { objects?: number[] } | null;
    return calibration?.objects ? { objects: calibration.objects } : null;
  } catch (err) {
    // Engine builds from before 2026-12-23 do not know this call. After any other failure there may well be one.
    if (/unknown operation/i.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
}

/** Deletes the calibration after a change of printer, as its model and G-code are for the bed before. */
export async function deleteCalibration(calibration: { objects: number[] }): Promise<void> {
  const engine = await getEngine();
  const objects = await engine.listObjects();
  for (const index of calibration.objects) await engine.deleteObject(objects[index].id);
  await usePlateStore.getState().refreshObjects();
}

/** Has every part on the plate print with a filament slot. Calibrations are made for the first one. */
export async function printWithSlot(slot: number): Promise<void> {
  if (!slot) return;
  const engine = await getEngine();
  const { objects } = await engine.call('getObjectTree', {}) as ObjectTreeData;
  for (const { id: objectId, volumes } of objects)
    for (const volume of volumes) await engine.call('setVolumeExtruder', { objectId, volumeId: volume.id, extruder: slot + 1 });
}

/** Puts a calibration on the plate with `fn`. When that fails, the project is as it was before. */
export const withCalibrationProjectSafety = <T,>(name: string, fn: () => Promise<T>): Promise<T> =>
  inTurn(() => setUpCalibration(name, fn));

async function setUpCalibration<T>(
  name: string,
  fn: () => Promise<T>
): Promise<T> {
  const historyStore = useHistoryStore.getState();
  const appStore = useAppStore.getState();
  if (!appStore.isEngineReady) throw new Error('Wait for the slicing engine to finish loading before generating a calibration plate.');
  const plateStore = usePlateStore.getState();

  // Snapshot pre-calibration state for rollback on failure
  const prevCurrentSnapshot = historyStore.currentSnapshot;
  const prevModelFile = appStore.modelFile;
  const prevSettings = captureSettings();

  const isNonEmpty = plateStore.objects.length > 0;

  // 1. Save the plate as it is now for undo and rollback
  await historyStore.commitTransaction(`Before ${name}`, { replace: true });
  const preCalibSnapshot = useHistoryStore.getState().currentSnapshot;

  // Fail-closed check before replacing any nonempty project:
  // Require successful current snapshot filePath (and appropriate snapshot state),
  // otherwise show error and leave project untouched.
  if (isNonEmpty) {
    const isSnapshotValid =
      isValidHistorySnapshot(preCalibSnapshot) &&
      preCalibSnapshot?.isEmpty === false;

    if (!isSnapshotValid) {
      // Revert historyStore to valid retained state, discarding failed snapshot with freed/invalid slot
      // Do not reintroduce history entries whose slot files were evicted
      const currentHist = useHistoryStore.getState();
      const validPast = currentHist.past
        .slice(0, -1)
        .filter(isValidHistorySnapshot);

      const targetSnapshot =
        isValidHistorySnapshot(prevCurrentSnapshot)
          ? prevCurrentSnapshot
          : (validPast.length > 0 ? validPast[validPast.length - 1] : null);

      const finalPast = validPast.filter((s) => s.id !== targetSnapshot?.id);
      const totalBytes =
        (targetSnapshot?.byteSize || 1024) +
        finalPast.reduce((sum, s) => sum + (s.byteSize || 1024), 0);

      useHistoryStore.setState({
        past: finalPast,
        currentSnapshot: targetSnapshot,
        canUndo: finalPast.length > 0,
        canRedo: false,
        totalRetainedBytes: totalBytes
      });

      throw new Error('Failed to create project snapshot backup before calibration. Current project preserved.');
    }
  }

  try {
    // Each calibration starts from the user's own settings.
    await revertCalibration();
    const start = useAppStore.getState();
    const result = await fn();
    await noteCalibration(start);
    // Commit post-calibration transaction to history
    await useHistoryStore.getState().commitTransaction(name);
    return result;
  } catch (err: any) {
    console.error(`[${name}] Calibration setup failed, rolling back:`, err);
    // The plate, the settings and the calibration that was there before come back.
    try {
      if (!preCalibSnapshot) throw new Error('There is no snapshot of the project');
      await restoreSnapshot(preCalibSnapshot, prevSettings, true);
      useAppStore.setState({ modelFile: prevModelFile });
      // Recording the calibration may have moved that step into the past.
      const past = useHistoryStore.getState().past.filter(step => step !== preCalibSnapshot);
      useHistoryStore.setState({ past, currentSnapshot: preCalibSnapshot, canUndo: past.length > 0, canRedo: false });
    } catch (rollbackErr) {
      console.error(`[${name}] Rollback failed:`, rollbackErr);
      useHistoryStore.setState({ outOfStep: true });
    }

    // Re-throw so caller knows generation failed
    throw err;
  }
}
