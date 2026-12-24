/** Changes to the project and its settings that are still on their way to the engine. */
import { create } from 'zustand';

/** Slicing, exporting and sending wait until no change is pending. `project` is the number of the open project. */
export const useChanges = create(() => ({ pending: 0, project: 0 }));

export async function trackChange<T>(change: Promise<T>): Promise<T> {
  useChanges.setState(s => ({ pending: s.pending + 1 }));
  try {
    return await change;
  } finally {
    useChanges.setState(s => ({ pending: s.pending - 1 }));
  }
}

/**
 * Edits of settings, selections, undo, and everything else that replaces the project or the list of user presets run one
 * after the other, in the order they were asked for. Each is a pending change from the moment it is asked for. A turn may
 * wait for the undo history. It must not wait for another turn, nor for `changesSettled()`, which waits for this one.
 */
let lastTurn: Promise<unknown> = Promise.resolve();
export function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const turn = lastTurn.then(change).finally(() => followUp);
  lastTurn = turn.catch(() => {});
  return trackChange(turn);
}

/**
 * What a change sets off in another store, such as reading the plates again for another bed. The turn it happens in ends
 * after it, and it is pending also outside of one. It must not fail.
 */
let followUp: Promise<unknown> = Promise.resolve();
export const setFollowUp = (work: Promise<unknown>) => { followUp = trackChange(work); };

/** An edit that shows in the scene before it is applied: the text being typed. It is pending until it is applied or taken back. */
interface OpenEdit {
  /** Applies it, or takes it back when that fails. Undefined when there is nothing to settle. */
  settle: () => Promise<void> | undefined;
  /** Takes it back and closes its panel. */
  cancel: () => Promise<void>;
}
let openEdit: OpenEdit | undefined;
export const setOpenEdit = (edit: OpenEdit) => { openEdit = edit; };

/** `settleOpenEdit` and `cancelOpenEdit` wait for a turn in the undo history, so nothing inside `edit()` may wait for them. */
export const settleOpenEdit = () => openEdit?.settle();
export const cancelOpenEdit = async () => openEdit?.cancel();

/** Settles the open edit and resolves when no change is pending, also none that follows directly on the last one. */
export async function changesSettled(): Promise<void> {
  while (useChanges.getState().pending) {
    await settleOpenEdit();
    if (useChanges.getState().pending) await new Promise<void>(resolve => {
      const unsubscribe = useChanges.subscribe(() => { unsubscribe(); resolve(); });
    });
    await new Promise(resolve => setTimeout(resolve));
  }
}

/** Runs `next` with no change pending. It looks again in the same turn, since an edit can start while the wait resolves. */
export async function afterChanges<T>(next: () => T): Promise<T> {
  do await changesSettled(); while (useChanges.getState().pending);
  return next();
}

export const currentProject = () => useChanges.getState().project;

/** Another project or G-code file is about to replace the open one. Returns its number. */
export function startProject(): number {
  useChanges.setState(s => ({ project: s.project + 1 }));
  return currentProject();
}

/** False once a later project has started. A file that was slow to read is then dropped. */
export const isCurrentProject = (number: number) => number === currentProject();

/** Where an import goes: the number of the project and the id of the plate that were open when the user asked for it. */
export interface ImportTarget { project: number; plate: number }
