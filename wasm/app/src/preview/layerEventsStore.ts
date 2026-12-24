/**
 * @file layerEventsStore.ts
 * Zustand state store managing per-plate layer events (pause and custom G-code)
 * for OrcaSlicer Web preview screen.
 */

import { create } from 'zustand';
import {
  getLayerEvents,
  setLayerEvents,
  clearLayerEvents,
  type LayerEvent
} from '../engine/orcaEngine';
import { usePlatesStore } from '../plates/platesStore';
import { useHistoryStore } from '../history';
import { useAppStore } from '../store/appStore';
import { translate } from '../i18n';
import { showToast } from '../shell/toastStore';

export interface CustomGcodeDialogState {
  isOpen: boolean;
  plateIndex: number;
  printZ: number;
  layer: number;
  initialGcode: string;
  isEditing: boolean;
}

export interface LayerEventsStoreState {
  eventsByPlate: Record<number, LayerEvent[]>;
  dialogState: CustomGcodeDialogState | null;

  // Actions
  addPause: (plateIndex: number, printZ: number, message?: string) => Promise<void>;
  saveCustomGcode: (plateIndex: number, printZ: number, gcode: string) => Promise<void>;
  deleteEvent: (plateIndex: number, printZ: number) => Promise<void>;
  openCustomGcodeDialog: (
    plateIndex: number,
    printZ: number,
    layer: number,
    initialGcode?: string,
    isEditing?: boolean
  ) => void;
  closeCustomGcodeDialog: () => void;
}

export function findLayerForZ(z: number, layersZs: number[]): number {
  if (!layersZs || layersZs.length === 0) return 0;
  let bestIdx = 0;
  let bestDiff = Math.abs(layersZs[0] - z);
  for (let i = 1; i < layersZs.length; i++) {
    const diff = Math.abs(layersZs[i] - z);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function getZForLayer(layer: number, layersZs: number[]): number {
  if (layersZs && layersZs[layer] !== undefined) {
    return Number(layersZs[layer].toFixed(4));
  }
  return Number(((layer + 1) * 0.2).toFixed(4));
}

let latestRead = 0;

/** Shows the engine's events of every plate. Only the latest read counts, so a slow reply never brings old events back. */
async function readEvents(): Promise<void> {
  const read = ++latestRead;
  const plates = usePlatesStore.getState().plates.map(plate => plate.index);
  try {
    const replies = await Promise.all(plates.map(plateIndex => getLayerEvents({ plateIndex })));
    if (read !== latestRead) return;
    useLayerEventsStore.setState({ eventsByPlate: Object.fromEntries(plates.map((plate, i) => [plate, replies[i].events])) });
  } catch (error) {
    console.warn('[layerEventsStore] Failed to read the events:', error);
  }
}

/** One undo step that puts `event` at a height, or removes what is there. The engine takes one event per layer. */
async function changeEvent(description: string, plateIndex: number, printZ: number, event?: Omit<LayerEvent, 'printZ'>): Promise<boolean> {
  try {
    // The plate of an opened G-code file is empty: the event would wait there for the next model.
    if (!useAppStore.getState().modelObjects?.length) throw new Error(translate('Pauses and custom G-code need a model on the plate.'));
    await useHistoryStore.getState().edit(`${description} at ${printZ.toFixed(2)}mm`, async () => {
      if (event) {
        const { events } = await getLayerEvents({ plateIndex });
        await setLayerEvents({ plateIndex, events: [...events.filter(e => Math.abs(e.printZ - printZ) >= 1e-4), { ...event, printZ }] });
      } else {
        await clearLayerEvents({ plateIndex, printZ });
      }
      await readEvents();
    });
    return true;
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error');
    return false;
  }
}

export const useLayerEventsStore = create<LayerEventsStoreState>(set => ({
  eventsByPlate: {},
  dialogState: null,

  addPause: async (plateIndex, printZ, message = 'Pause print') => {
    await changeEvent('Add pause', plateIndex, printZ, { type: 'pause', message });
  },

  saveCustomGcode: async (plateIndex, printZ, gcode) => {
    if (await changeEvent('Custom G-code', plateIndex, printZ, { type: 'custom', gcode })) set({ dialogState: null });
  },

  deleteEvent: async (plateIndex, printZ) => {
    await changeEvent('Delete layer event', plateIndex, printZ);
  },

  openCustomGcodeDialog: (
    plateIndex: number,
    printZ: number,
    layer: number,
    initialGcode = '',
    isEditing = false
  ) => {
    set({
      dialogState: {
        isOpen: true,
        plateIndex,
        printZ,
        layer,
        initialGcode,
        isEditing
      }
    });
  },

  closeCustomGcodeDialog: () => {
    set({ dialogState: null });
  }
}));

// Expose on window for tests
if (typeof window !== 'undefined') {
  (window as any).__layerEventsStore = useLayerEventsStore;

  // Reading starts the engine, so it waits for the app, which checks for cross-origin isolation first.
  useAppStore.subscribe((state, previous) => {
    if (state.isEngineReady && !previous.isEngineReady) void readEvents();
  });
  // Deleting a plate moves the events of the plates after it.
  usePlatesStore.subscribe((state, previous) => {
    if (state.plates.length !== previous.plates.length) void readEvents();
  });
  // Undo and redo, and the first step of another project.
  useHistoryStore.subscribe((state, previous) => {
    if (state.currentSnapshot === previous.currentSnapshot || !previous.isRestoring && state.past.length) return;
    useLayerEventsStore.setState({ dialogState: null });
    void readEvents();
  });
}
