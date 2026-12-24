/**
 * @file textStore.ts
 * Zustand state store for 3D Text & Emboss tool in OrcaSlicer Web.
 */

import { create } from 'zustand';
import {
  addText as apiAddText,
  updateText as apiUpdateText,
  getText as apiGetText,
  ensureFontLoaded,
  fetchFont,
  getCachedFont
} from './textApi';
import { getEngine, useEngineStatus } from '../engine/orcaEngine';
import { captureSettings, returnToCurrentStep, useHistoryStore } from '../history/historyStore';
import { translate } from '../i18n';
import { useObjectListStore } from '../objectlist/objectListStore';
import { usePlateStore } from '../plate/plateStore';
import { usePlatesStore } from '../plates/platesStore';
import { useAppStore } from '../store/appStore';
import { setOpenEdit, trackChange } from '../store/changes';
import type {
  FontItem,
  TextVolumeType,
  TextAlignment,
  TextResult,
  UpdateTextParams
} from './types';

export const DEFAULT_FONTS: FontItem[] = [
  {
    id: 'dejavu-sans',
    name: 'DejaVu Sans',
    fileName: 'DejaVuSans.ttf',
    url: '/fonts/DejaVuSans.ttf',
    license: 'Bitstream Vera / Public Domain'
  },
  {
    id: 'dejavu-serif',
    name: 'DejaVu Serif',
    fileName: 'DejaVuSerif.ttf',
    url: '/fonts/DejaVuSerif.ttf',
    license: 'Bitstream Vera / Public Domain'
  },
  {
    id: 'dejavu-mono',
    name: 'DejaVu Sans Mono',
    fileName: 'DejaVuSansMono.ttf',
    url: '/fonts/DejaVuSansMono.ttf',
    license: 'Bitstream Vera / Public Domain'
  },
  {
    id: 'liberation-sans',
    name: 'Liberation Sans',
    fileName: 'LiberationSans-Regular.ttf',
    url: '/fonts/LiberationSans-Regular.ttf',
    license: 'SIL Open Font License 1.1'
  }
];

/** One opening of the panel. Its engine work takes turns with all other edits, in the queue of the undo history. */
interface TextSession {
  /** Set as soon as the panel closes. After that the model gets no more live edits, and the panel no more replies. */
  canceled: boolean;
  /** The text without the live edits. Undefined until it has been read or added. */
  original?: UpdateTextParams;
  /** Its font. Undefined when it came from a file that this browser does not have. */
  font?: FontItem;
  /** The live edit that is in the model, or may be: it is noted before it is sent. */
  live?: UpdateTextParams;
  /** Counts the edits in the panel, to notice one that was made while the engine was busy. */
  edits: number;
  /** Set from the first live edit until the text is applied or taken back. Ends the pending change. */
  settled?: () => void;
  /** The Add or Apply on its way, with the number of the edit it holds. Later edits wait for it. */
  applying?: { edits: number; result: Promise<TextResult | null> };
  /** The operations that are waiting or running. */
  running: number;
  timer?: ReturnType<typeof setTimeout>;
}
let session: TextSession = { canceled: true, edits: 0, running: 0 };

export interface TextStoreState {
  // Panel visibility & targets
  isOpen: boolean;
  targetObjectId: number | null;
  targetVolumeId: number | null;

  // Emboss text parameters
  text: string;
  selectedFont: FontItem | null;
  size: number; // font height in mm (0.1 - 100)
  depth: number; // extrusion thickness in mm (0.01 - 25)
  charGap: number; // character spacing in font points
  lineGap: number; // line spacing in font points
  boldness: number; // contour offset stroke
  skew: number; // italic CW tilt ratio (-1.0 to 1.0)
  align: TextAlignment;
  useSurface: boolean; // conform to surface (curved surface text wrapping)
  volumeType: TextVolumeType; // part | negative | modifier | new_object
  position: [number, number, number] | null;
  normal: [number, number, number] | null;
  rotation: number;
  rotationEdited: boolean; // sending a rotation rebuilds the placement, so only an edited one is sent

  // Status & font cache
  fonts: FontItem[];
  isFontsLoaded: boolean;
  isLoading: boolean;
  error: string | null;
  fontMissingName: string | null;
  lastResult: TextResult | null;

  // Actions
  openForAdd: (
    objectId?: number | null,
    placement?: { position?: [number, number, number]; normal?: [number, number, number] }
  ) => void;
  openForEdit: (objectId: number, volumeId: number) => Promise<void>;
  close: () => Promise<void>;

  // Font actions
  loadFonts: () => Promise<void>;
  loadCustomFontFile: (file: File) => Promise<FontItem>;
  setFont: (font: FontItem) => Promise<void>;

  // Parameter setters
  setText: (text: string) => void;
  setSize: (size: number) => void;
  setDepth: (depth: number) => void;
  setCharGap: (gap: number) => void;
  setLineGap: (gap: number) => void;
  setBoldness: (boldness: number) => void;
  setSkew: (skew: number) => void;
  setAlign: (align: TextAlignment) => void;
  setUseSurface: (useSurface: boolean) => void;
  setVolumeType: (volumeType: TextVolumeType) => void;
  setRotation: (rotation: number) => void;
  setError: (error: string | null) => void;
  resetParams: () => Promise<void>;

  // Engine operations
  loadText: (objectId: number, volumeId: number) => Promise<void>;
  addText: () => Promise<TextResult | null>;
  updateText: (commitHistory?: boolean) => Promise<TextResult | null>;
  debouncedUpdateText: () => void;
}

/** Shows the objects as they are in the engine now. */
async function refreshObjects(): Promise<void> {
  await usePlateStore.getState().refreshObjects();
  await useObjectListStore.getState().refreshTree();
}

/** The objects are being replaced, and with them the numbers the panel would work on. */
const isReplacingObjects = () => useAppStore.getState().isModelLoading || useHistoryStore.getState().isRestoring;

/** Takes back what was typed in the panel so far, and starts a session for the next text. */
function startSession(): TextSession {
  void useTextStore.getState().close();
  session = { canceled: false, edits: 0, running: 0 };
  return session;
}

/** Writes to the panel, unless it was closed or shows another text by now. */
function show(current: TextSession, state: Partial<TextStoreState>): void {
  if (!current.canceled) useTextStore.setState(state);
}

/** What the panel shows for a text in the model. Without its font, the user has to pick one. */
const shownText = (original: UpdateTextParams, font: FontItem | undefined): Partial<TextStoreState> => ({
  text: original.text ?? 'Text',
  selectedFont: font ?? null,
  fontMissingName: font ? null : original.fontName ?? null,
  size: original.size ?? 10.0,
  depth: original.depth ?? 1.0,
  charGap: original.charGap ?? 0,
  lineGap: original.lineGap ?? 0,
  boldness: original.boldness ?? 0.0,
  skew: original.skew ?? 0.0,
  align: (original.align as TextAlignment) ?? { horizontal: 'center', vertical: 'center' },
  useSurface: original.useSurface ?? false,
  rotation: original.rotation ?? 0.0
});

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);

/** Shows the panel as busy while `work` is waiting or running. */
async function whileBusy<T>(current: TextSession, work: Promise<T>): Promise<T> {
  current.running++;
  show(current, { isLoading: true });
  try {
    return await work;
  } finally {
    current.running--;
    show(current, { isLoading: current.running > 0 });
  }
}

/** Runs `change` once all earlier edits are done. It becomes an undo step when it returns true. */
const takeTurn = (current: TextSession, description: string, change: () => Promise<boolean>) =>
  // `startLive` and `addText` drop the slice as they start.
  whileBusy(current, useHistoryStore.getState().edit(description, change, { keepSlice: true, openEdit: true }));

/** Notes `work` as the Add or Apply of the text as it is now. */
function applyNow(current: TextSession, work: Promise<TextResult | null>): Promise<TextResult | null> {
  const applying = { edits: current.edits, result: whileBusy(current, work).finally(() => {
    if (current.applying === applying) current.applying = undefined;
  }) };
  current.applying = applying;
  return applying.result;
}

/** Notes an edit in the panel. From the first one on, slicing, saving and the backup wait for the text. */
function startLive(current: TextSession): void {
  current.edits++;
  if (current.settled) return;
  useAppStore.getState().invalidateSlicePreview();
  void trackChange(new Promise<void>(resolve => { current.settled = resolve; }));
}

/** The model holds what the panel showed at `edits`. Anything typed since goes on as a live edit. */
function endLive(current: TextSession, edits: number): void {
  if (current.edits !== edits) return;
  current.settled?.();
  current.settled = undefined;
}

/** Whether a live edit could be taken back. Without the font of the original it could not, so the model waits for an Apply. */
async function canPreview({ original, font }: TextSession): Promise<boolean> {
  if (original && font && !original.fontData) {
    const loaded = await ensureFontLoaded(font).catch(() => undefined);
    if (loaded) Object.assign(original, { fontPath: loaded.memfsPath, fontData: loaded.fontData });
  }
  return !!original?.fontData;
}

/** The engine may have done the work, but its reply did not arrive. */
const isUncertain = (err: unknown) => err instanceof Error && err.name === 'LostReplyError';

/**
 * Loads the last undo step again, when it is not clear which text the model has. Its objects get new numbers, so
 * the panel closes, and an error it shows moves to the banner. Only called in a turn.
 */
async function reloadStep(problem: string): Promise<void> {
  if (useEngineStatus.getState().stopped) return;
  const { error, close } = useTextStore.getState();
  void close();
  await returnToCurrentStep(captureSettings(), false);
  if (useHistoryStore.getState().outOfStep) useAppStore.setState({ engineError: translate('Undo failed: {{problem}}', { problem }) });
  else if (error) useAppStore.setState({ engineError: translate(error) });
}

/** Takes the live edits back out of the model. */
async function rollBack(current: TextSession): Promise<void> {
  clearTimeout(current.timer);
  const { edits } = current;
  // A stopped engine has lost the model, and the edit with it.
  if (useEngineStatus.getState().stopped) return endLive(current, edits);
  await takeTurn(current, 'Update 3D text', async () => {
    const { original, live } = current;
    if (original && live) {
      const { rotation, ...params } = original;
      try {
        if (!original.fontData) throw new Error(`The font "${original.fontName}" is missing`);
        await apiUpdateText(live.rotation === undefined ? params : { ...params, rotation });
        await refreshObjects();
      } catch (err) {
        await reloadStep(messageOf(err));
      }
      current.live = undefined;
    }
    endLive(current, edits);
    return false;
  });
}

/** Applies the text being typed, so that a slice or an export has what the user sees. Takes it back when that fails. */
async function settleText(): Promise<void> {
  while (session.settled) {
    const current = session;
    const { edits } = current;
    if (!current.canceled) await useTextStore.getState().updateText(true);
    if (current.settled && current.edits === edits) await rollBack(current);
  }
}
/** Shared by all that wait, so that they go on in the order they came. */
let settling: Promise<void> | undefined;

setOpenEdit({
  settle: () => settling ??= session.settled && settleText().finally(() => { settling = undefined; }),
  cancel: () => useTextStore.getState().close()
});

export const useTextStore = create<TextStoreState>((set, get) => ({
  isOpen: false,
  targetObjectId: null,
  targetVolumeId: null,

  text: 'Text',
  selectedFont: DEFAULT_FONTS[0],
  size: 10.0,
  depth: 1.0,
  charGap: 0,
  lineGap: 0,
  boldness: 0.0,
  skew: 0.0,
  align: { horizontal: 'center', vertical: 'center' },
  useSurface: false,
  volumeType: 'new_object',
  position: null,
  normal: null,
  rotation: 0.0,
  rotationEdited: false,

  fonts: DEFAULT_FONTS,
  isFontsLoaded: false,
  isLoading: false,
  error: null,
  fontMissingName: null,
  lastResult: null,

  openForAdd: (objectId = null, placement) => {
    if (isReplacingObjects()) return;
    startSession();
    const isNew = objectId === null;
    set({
      isOpen: true,
      targetObjectId: objectId,
      targetVolumeId: null,
      selectedFont: get().selectedFont ?? get().fonts[0],
      fontMissingName: null,
      volumeType: isNew ? 'new_object' : 'part',
      useSurface: false,
      position: placement?.position ?? null,
      normal: placement?.normal ?? [0, 0, 1],
      rotation: 0.0,
      rotationEdited: false,
      lastResult: null,
      error: null
    });
    void get().loadFonts();
  },

  openForEdit: async (objectId: number, volumeId: number) => {
    if (isReplacingObjects()) return;
    const current = startSession();
    set({
      isOpen: true,
      targetObjectId: objectId,
      targetVolumeId: volumeId,
      position: null, // Reset position so transformation is preserved unless re-placed!
      normal: null,
      rotation: 0.0,
      rotationEdited: false,
      lastResult: null,
      error: null
    });
    await get().loadFonts();
    // The same text may still be on its way back to what it was before, so reading it takes a turn as well.
    await takeTurn(current, 'Edit 3D text', async () => {
      if (!current.canceled) await get().loadText(objectId, volumeId);
      return false;
    });
  },

  close: async () => {
    const current = session;
    current.canceled = true;
    set({ isOpen: false, isLoading: false, error: null, position: null, normal: null });
    // An Apply that is waiting for its turn stands. A text that is still being added is taken out again.
    if (current.settled || current.running) await rollBack(current);
  },

  loadFonts: async () => {
    const listed: FontItem[] = await fetchFont('/fonts/manifest.json').then(resp => resp.json()).catch(() => DEFAULT_FONTS);
    set(({ fonts, selectedFont, fontMissingName }) => {
      // Those without a URL came from a file or from the project.
      const all = [...listed, ...fonts.filter(font => !font.url)];
      // Another font takes the place of a missing one only when the user picks it.
      const selected = all.find(font => font.id === selectedFont?.id) ?? (fontMissingName ? null : all[0]);
      return { fonts: all, selectedFont: selected, isFontsLoaded: true };
    });
  },

  loadCustomFontFile: async (file: File) => {
    const current = session;
    const customFont: FontItem = {
      id: `custom-${Date.now()}-${file.name}`,
      name: file.name.replace(/\.(ttf|otf|ttc)$/i, ''),
      fileName: file.name,
      url: '',
      bytes: new Uint8Array(await file.arrayBuffer())
    };
    set((state) => ({ fonts: [...state.fonts, customFont] }));
    // It was picked for the text that was open then.
    if (current === session && !current.canceled) await get().setFont(customFont);
    return customFont;
  },

  setFont: async (font: FontItem) => {
    set({ selectedFont: font, fontMissingName: null, error: null });
    get().debouncedUpdateText();
    // Only to have it early. What uses the font reports a failure.
    await ensureFontLoaded(font).catch(() => {});
  },

  setText: (text: string) => {
    set({ text });
    get().debouncedUpdateText();
  },

  setSize: (size: number) => {
    set({ size: Math.max(0.1, Math.min(200, size)) });
    get().debouncedUpdateText();
  },

  setDepth: (depth: number) => {
    set({ depth: Math.max(0.01, Math.min(50, depth)) });
    get().debouncedUpdateText();
  },

  setCharGap: (charGap: number) => {
    set({ charGap });
    get().debouncedUpdateText();
  },

  setLineGap: (lineGap: number) => {
    set({ lineGap });
    get().debouncedUpdateText();
  },

  setBoldness: (boldness: number) => {
    set({ boldness });
    get().debouncedUpdateText();
  },

  setSkew: (skew: number) => {
    set({ skew });
    get().debouncedUpdateText();
  },

  setAlign: (align: TextAlignment) => {
    set({ align });
    get().debouncedUpdateText();
  },

  setUseSurface: (useSurface: boolean) => {
    const state = get();
    if (useSurface && (state.targetObjectId === null || state.volumeType === 'new_object')) {
      set({
        error: 'Select a model on the build plate to wrap text onto its surface.',
        useSurface: false
      });
      return;
    }
    set({ useSurface, error: null });
    get().debouncedUpdateText();
  },
  setVolumeType: (volumeType: TextVolumeType) => {
    set((state) => {
      const isStandalone = volumeType === 'new_object';
      const nextUseSurface = isStandalone ? false : state.useSurface;
      let nextError = state.error;
      if (isStandalone && state.useSurface) {
        nextError = 'Curved surface wrapping was disabled because text is set as a standalone object.';
      }
      return {
        volumeType,
        useSurface: nextUseSurface,
        error: nextError
      };
    });
  },
  setRotation: (rotation: number) => {
    set({ rotation, rotationEdited: true });
    get().debouncedUpdateText();
  },

  setError: (error: string | null) => {
    set({ error });
  },

  resetParams: async () => {
    if (session.original) {
      // Shown at once, so that nothing typed from here on is lost.
      set({ ...shownText(session.original, session.font), rotationEdited: false, lastResult: null, error: null });
      await rollBack(session);
      return;
    }

    set((s) => ({
      text: 'Text',
      size: 10.0,
      depth: 1.0,
      charGap: 0,
      lineGap: 0,
      boldness: 0.0,
      skew: 0.0,
      align: { horizontal: 'center', vertical: 'center' },
      useSurface: false,
      volumeType: s.targetObjectId !== null ? 'part' : 'new_object',
      rotation: 0.0,
      error: null
    }));
  },

  loadText: async (objectId: number, volumeId: number) => {
    const current = session;
    try {
      const info = await apiGetText({ objectId, volumeId });

      const isEmbedded = info.fontPath === '<embedded_font>' || (!info.fontPath && !info.fontName);
      let matchedFont = get().fonts.find(
        (f) =>
          f.name.toLowerCase() === info.fontName.toLowerCase() ||
          (!isEmbedded && info.fontPath && info.fontPath.endsWith(f.fileName))
      );

      const cachedBytes =
        matchedFont?.bytes ||
        getCachedFont(info.fontName) ||
        (!isEmbedded && info.fontPath ? getCachedFont(info.fontPath) : undefined);

      if (!matchedFont && cachedBytes) {
        matchedFont = {
          id: `cached-${Date.now()}-${info.fontName}`,
          name: info.fontName,
          fileName: `${info.fontName}.ttf`,
          url: '',
          bytes: cachedBytes
        };
        set((s) => ({ fonts: [...s.fonts, matchedFont!] }));
      }

      if (current.canceled) return;
      current.font = matchedFont;
      // The bytes of the font follow with the first live edit.
      current.original = {
        objectId: info.objectId,
        volumeId: info.volumeId,
        text: info.text,
        fontName: info.fontName,
        fontPath: isEmbedded ? undefined : info.fontPath,
        size: info.size,
        depth: info.depth,
        charGap: info.charGap ?? 0,
        lineGap: info.lineGap ?? 0,
        boldness: info.boldness ?? 0.0,
        skew: info.skew ?? 0.0,
        align: info.align || { horizontal: 'center', vertical: 'center' },
        useSurface: info.useSurface ?? false,
        rotation: info.rotation ?? 0.0
      };

      set({ targetObjectId: info.objectId, targetVolumeId: info.volumeId, ...shownText(current.original, matchedFont) });
    } catch (err: any) {
      show(current, { error: err?.message || `Failed to read text configuration for volume ${volumeId}` });
    }
  },

  addText: async () => {
    const current = session;
    if (current.canceled) return null;
    const state = get();
    const font = state.selectedFont || state.fonts[0];
    if (!font) {
      set({ error: 'No font selected or available' });
      return null;
    }

    const targetObjId = state.targetObjectId;
    const isNewObject = targetObjId === null || state.volumeType === 'new_object';
    if (state.useSurface && isNewObject) {
      set({ error: 'Select a model on the build plate to wrap text onto its surface.' });
      return null;
    }

    set({ error: null });
    useAppStore.getState().invalidateSlicePreview();
    const add = async (): Promise<TextResult | null> => {
      let added: TextResult | undefined;
      try {
        // Before the turn, so that no other edit waits for the download.
        const { memfsPath, fontData } = await ensureFontLoaded(font);
        await takeTurn(current, 'Add 3D text', async () => {
          if (current.canceled) return false;
          const text = {
            text: state.text,
            fontName: font.name,
            fontPath: memfsPath,
            fontData,
            size: state.size,
            depth: state.depth,
            charGap: state.charGap,
            lineGap: state.lineGap,
            boldness: state.boldness,
            skew: state.skew,
            align: state.align,
            useSurface: state.useSurface,
            rotation: state.rotation
          };
          try {
            added = await apiAddText({
              ...text,
              objectId: isNewObject ? undefined : targetObjId,
              volumeType: isNewObject ? 'new_object' : state.volumeType,
              position: state.position ?? undefined,
              normal: state.normal ?? undefined,
              plateIndex: usePlatesStore.getState().activePlateIndex
            });
            const { objectId, volumeId } = added;
            const { canceled } = current;
            if (canceled) {
              // Closed while the engine was adding it, so it is taken out again.
              const engine = await getEngine();
              await (isNewObject ? engine.deleteObject(objectId) : engine.call('deleteVolume', { objectId, volumeId }));
            }
            await refreshObjects();
            if (canceled) return false;
            current.original = { ...text, objectId, volumeId };
            current.font = font;
            show(current, { lastResult: added, targetObjectId: objectId, targetVolumeId: volumeId });
            return true;
          } catch (err) {
            show(current, { error: messageOf(err) });
            if (added || isUncertain(err)) await reloadStep(messageOf(err));
            throw err;
          }
        });
      } catch (err) {
        show(current, { error: messageOf(err) });
      }
      if (current.original) return added ?? null;
      // What was typed meanwhile has no text to go into.
      endLive(current, current.edits);
      return null;
    };
    return applyNow(current, add());
  },

  updateText: async (commitHistory = false) => {
    const current = session;
    const { applying } = current;
    clearTimeout(current.timer);
    if (current.canceled || !(current.original || applying)) return null;
    // One edit is one undo step, also when a save comes during its Apply.
    if (commitHistory && applying?.edits === current.edits) return applying.result;
    const state = get();
    if (state.fontMissingName && !state.selectedFont) {
      set({ error: `Please reselect font "${state.fontMissingName}" before updating.` });
      return null;
    }

    if (!current.settled) startLive(current);
    const { edits, settled } = current;
    const font = state.selectedFont || state.fonts[0];
    // A live edit gives way to a later one and to a closed panel. An Apply stands unless its text was taken back first.
    const isObsolete = () => current.settled !== settled || (!commitHistory && (current.canceled || current.edits !== edits));

    set({ error: null });
    const update = async (): Promise<TextResult | null> => {
      let result: TextResult | null = null;
      try {
        // A text that is still being added brings its numbers.
        await applying?.result;
        // Before the turn, so that no other edit waits for the download.
        const { memfsPath, fontData } = await ensureFontLoaded(font);
        if (!commitHistory && !await canPreview(current)) return null;
        await takeTurn(current, 'Update 3D text', async () => {
          const { original, live } = current;
          if (!original || isObsolete()) return false;

          const params: UpdateTextParams = {
            objectId: original.objectId,
            volumeId: original.volumeId,
            text: state.text,
            fontName: font.name,
            fontPath: memfsPath,
            fontData,
            size: state.size,
            depth: state.depth,
            charGap: state.charGap,
            lineGap: state.lineGap,
            boldness: state.boldness,
            skew: state.skew,
            align: state.align,
            useSurface: state.useSurface
          };
          if (state.position !== null) {
            params.position = state.position;
            params.normal = state.normal ?? undefined;
          }
          if (state.rotationEdited || state.position !== null) {
            params.rotation = state.rotation;
          }

          current.live = params;
          try {
            result = await apiUpdateText(params);
          } catch (err) {
            // The engine changes nothing when it reports an error itself.
            if (!isUncertain(err)) current.live = live;
            throw err;
          }
          show(current, { lastResult: result });
          await refreshObjects();
          if (commitHistory) {
            current.original = { ...params, rotation: state.rotation };
            current.font = font;
            current.live = undefined;
            endLive(current, edits);
          }
          return commitHistory;
        });
      } catch (err) {
        show(current, { error: messageOf(err) });
      }
      return result;
    };
    return commitHistory ? applyNow(current, update()) : whileBusy(current, update());
  },

  debouncedUpdateText: () => {
    const current = session;
    const state = get();
    if (current.canceled || !(current.original || current.applying) || (state.fontMissingName && !state.selectedFont)) return;
    startLive(current);
    clearTimeout(current.timer);
    current.timer = setTimeout(() => void get().updateText(), 300);
  }
}));

// The text went with the engine, and the next engine must not get its edits.
useEngineStatus.subscribe(({ stopped }) => { if (stopped) void useTextStore.getState().close(); });

if (typeof window !== 'undefined') {
  (window as any).__textStore = useTextStore;
}
