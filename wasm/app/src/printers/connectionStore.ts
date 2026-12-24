import { create } from 'zustand';
import { persist, type PersistStorage } from 'zustand/middleware';
import { printerAddress } from './gatewayUrl.ts';
import type { PhysicalPrinter, PrinterApi, PrinterState } from './types';

export type PrinterConnectionStatus = 'none' | 'connecting' | 'online' | 'error';

/** Discard obsolete transport addresses without discarding printer or account settings. */
function serverConnection<T extends object>(record: T): T {
  const cleaned = { ...record } as T & { local_gateway?: unknown; use_gateway?: boolean };
  delete cleaned.local_gateway;
  if ('use_gateway' in cleaned) cleaned.use_gateway = true;
  return cleaned;
}

// Every tab of the app shares this entry. A tab writes only what it changed itself, after reading the others' changes.
const STORAGE_KEY = 'orca-printers';
const VERSION = 2;
type Saved = Pick<PrinterConnectionState, 'printers' | 'selectedPrinterId'>;
const savedFields = ({ printers, selectedPrinterId }: Saved): Saved => ({ printers, selectedPrinterId });
/** The stored text this tab last read or wrote. */
let stored: string | null = null;
/** The saved connections as storage held them when this tab last read or wrote. */
let seen: Saved | undefined;
/** This tab's saved fields when they last matched storage, or were queued to be written. */
let synced: Saved | undefined;
/** The ids and refresh tokens this tab ever had among its saved printers. */
const known = new Set<string | undefined>();
/** Whether an earlier version wrote what was read last. That one also kept the sign-ins of cloud accounts here. */
let outdated = false;

function savedConnections(value: unknown): Saved {
  const state = value as Partial<Saved> | undefined;
  return { printers: (state?.printers ?? []).map(serverConnection), selectedPrinterId: state?.selectedPrinterId ?? null };
}

function remember(state: Saved): void {
  synced = state;
  for (const { id, cloud_refresh_token } of state.printers) known.add(id).add(cloud_refresh_token);
}

/** Puts the saved connections in storage. False when the browser refuses because storage is full or blocked. */
function write({ printers, selectedPrinterId }: Saved): boolean {
  // A printer that another tab removed stays chosen in this tab only.
  const chosen = selectedPrinterId === null || printers.some(p => p.id === selectedPrinterId);
  const state = { printers, selectedPrinterId: chosen ? selectedPrinterId : seen?.selectedPrinterId ?? null };
  const text = JSON.stringify({ state, version: VERSION });
  try { localStorage.setItem(STORAGE_KEY, text); } catch { return false; }
  stored = text;
  seen = state;
  return true;
}
const storage: PersistStorage<Saved> = {
  getItem: () => {
    try {
      stored = localStorage.getItem(STORAGE_KEY);
      const saved = stored && JSON.parse(stored);
      outdated = !!saved && (saved.version !== VERSION || Object.keys(saved.state).some(key => key !== 'printers' && key !== 'selectedPrinterId'));
      return saved;
    } catch { return null; }
  },
  setItem: (_name, { state }) => {
    // Monitoring changes the store all the time; writing then would put this tab's copy over another tab's.
    if (synced && state.printers === synced.printers && state.selectedPrinterId === synced.selectedPrinterId) return;
    remember(state);
    if (!holding) write(state);
  },
  removeItem: () => {}
};

/** Takes in what another tab saved or removed since this one last looked. False when there was nothing new. */
function pull(): boolean {
  let raw: string | null;
  try { raw = localStorage.getItem(STORAGE_KEY); } catch { return false; }
  if (raw === stored) return false;
  void usePrinterConnectionStore.persist.rehydrate();
  return true;
}

type Change = (state: PrinterConnectionState) => Partial<PrinterConnectionState>;
/** Changes made in this tab that are not in storage yet. */
const pending: Change[] = [];
let holding = false;

const tabLocks = () => (typeof navigator === 'undefined' ? undefined : navigator.locks);
const running = new Map<string, Promise<unknown>>();
function oneAtATime<T>(name: string, ifFree: boolean, job: () => T | Promise<T>): Promise<T | undefined> {
  const locks = tabLocks();
  if (locks) return ifFree
    ? locks.request(name, { ifAvailable: true }, async lock => lock ? job() : undefined) as Promise<T | undefined>
    : locks.request(name, async () => job()) as Promise<T>;
  const before = running.get(name);
  if (before && ifFree) return Promise.resolve(undefined);
  const run = Promise.resolve(before).catch(() => {}).then(job).finally(() => { if (running.get(name) === run) running.delete(name); });
  running.set(name, run);
  return run;
}
/** Runs one job of a name at a time, across tabs. Without `navigator.locks` (plain http), within this tab. */
export const acrossTabs = <T>(name: string, job: () => T | Promise<T>) => oneAtATime(name, false, job) as Promise<T>;
/** Every place that files for a saved printer can go to, and the names of its machine. Two saved printers can share one. */
function machineIds(p: PhysicalPrinter): string[] {
  // Nothing is sent to an address that cannot be read; the driver says so.
  const read = (address: () => string) => { try { return address(); } catch { return undefined; } };
  const link = p.octoeverywhere?.connection;
  // Every link has its own address. The printer's page tells the machine, unless it is the start page of all printers.
  const page = link?.userFacingUrl === 'https://octoeverywhere.com/' ? undefined : link?.userFacingUrl;
  // All printers of a cloud have its address, and Prusa Connect keeps a name as the serial number.
  const cloud = p.host_type === 'prusaconnect' || p.host_type.endsWith('-cloud');
  const ids = [p.id, link?.printerId, page, link && read(() => new URL(link.url).href),
    ...(cloud ? [p.cloud_device_id ?? p.serial] : [read(() => printerAddress(p)), p.serial])];
  return [...new Set(ids.flatMap(id => id?.trim() || []))];
}
/**
 * Sends files to a printer: one job at a time per machine, across tabs. Resolves to undefined, without running the job,
 * while another one runs.
 */
export const transferTo = <T>(printer: PhysicalPrinter, job: () => Promise<T>): Promise<T | undefined> =>
  machineIds(printer).reduce<() => Promise<T | undefined>>((next, id) => () => oneAtATime(`orca-transfer:${id}`, true, next), job)();

interface WrittenFile { machine: string[]; path: string }
// Tells the other tabs. A channel does not hear itself.
const writtenFiles = typeof window !== 'undefined' && window.BroadcastChannel ? new window.BroadcastChannel('orca-written-file') : undefined;
writtenFiles?.addEventListener('message', ({ data }) => usePrinterConnectionStore.setState({ writtenFile: data }));
/** Says in every tab that a file was written to the printer. What was read or chosen at its path is about the one before. */
export function fileWritten(printer: PhysicalPrinter, path: string): void {
  const writtenFile = { machine: machineIds(printer), path };
  usePrinterConnectionStore.setState({ writtenFile });
  writtenFiles?.postMessage(writtenFile);
}
/** The path of the file that was written last, if it was to this printer. */
export const lastWritten = (file: WrittenFile | null, printer: PhysicalPrinter) =>
  file && machineIds(printer).some(id => file.machine.includes(id)) ? file.path : undefined;

/** Writes the waiting changes; reading first, so that they are applied to what the others saved. */
function flush(): boolean {
  if (!pending.length) return true;
  pull();
  if (!write(savedFields(usePrinterConnectionStore.getState()))) return false;
  pending.length = 0;
  return true;
}
/**
 * Changes the saved connections: at once in this tab, and in storage as one step across tabs (read, change and write
 * under a lock). Resolves to false when the browser did not store it; the change is then written with the next one.
 * Without `navigator.locks` (plain http), two tabs that save in the same instant can lose one of the changes. This is accepted.
 */
function change(update: Change): Promise<boolean> {
  pending.push(update);
  // Reading applies the waiting changes too.
  if (!pull()) {
    const outer = holding;
    holding = true;
    try { usePrinterConnectionStore.setState(update); } finally { holding = outer; }
  }
  return tabLocks() ? acrossTabs(STORAGE_KEY, flush).catch(() => false) : Promise.resolve(flush());
}
const mapSaved = (map: (printer: PhysicalPrinter) => PhysicalPrinter) => change((s) => {
  const printers = s.printers.map(map);
  return printers.some((printer, i) => printer !== s.printers[i]) ? { printers } : {};
});

/** A saved printer as storage has it now. */
export function savedPrinter(id: string): PhysicalPrinter | undefined {
  pull();
  return usePrinterConnectionStore.getState().printers.find(p => p.id === id);
}

type SignIn = Pick<PhysicalPrinter, 'printhost_apikey' | 'cloud_refresh_token'>;
/** Gives a holder of the old sign-in the new one, and leaves every other as it is. */
type Renew = <T extends SignIn>(holder: T) => T;
const signInOf = ({ printhost_apikey, cloud_refresh_token }: SignIn): SignIn => ({ printhost_apikey, cloud_refresh_token });
export const sameSignIn = (a: SignIn, b: SignIn) => a.printhost_apikey === b.printhost_apikey && a.cloud_refresh_token === b.cloud_refresh_token;
const renewal = (old: SignIn, next: SignIn): Renew => holder => sameSignIn(holder, old) ? { ...holder, ...signInOf(next) } : holder;
/** The cloud service and region a printer is reached through. */
export const cloudScope = (p: Pick<PhysicalPrinter, 'host_type' | 'print_host' | 'cloud_region'>) =>
  JSON.stringify([p.host_type, p.print_host, p.cloud_region ?? 'global']);
const sameAccount = (a: PhysicalPrinter, b: PhysicalPrinter) => cloudScope(a) === cloudScope(b) && a.cloud_account === b.cloud_account;
const sameDevice = (a: PhysicalPrinter, b: PhysicalPrinter) => a.cloud_device_id === b.cloud_device_id && a.serial === b.serial;
const holds = (p: PhysicalPrinter, source: PhysicalPrinter) => cloudScope(p) === cloudScope(source) && sameSignIn(p, source);

const watchers = new Set<(renew: Renew) => void>();
/** Tells the open printer form about renewed sign-ins: its own is not saved yet, or a copy of a saved one. */
export function onRenewal(watcher: (renew: Renew) => void): () => void {
  watchers.add(watcher);
  return () => { watchers.delete(watcher); };
}
/**
 * The sign-ins that another tab renewed between two versions of the saved connections. A renewal leaves the old one with
 * no printer; where one still has it, the user gave the other printer a new sign-in.
 */
const renewals = (before: Saved | undefined, after: Saved): Renew[] => (before?.printers ?? []).flatMap(old => {
  const next = after.printers.find(p => p.id === old.id && sameAccount(p, old));
  return old.cloud_refresh_token && next?.cloud_refresh_token && !after.printers.some(p => holds(p, old)) ? [renewal(old, next)] : [];
});

/**
 * Sends a request with the cloud sign-in of `printer`. When the cloud refuses that one (401), `printer` gets a renewed one
 * and the request is sent once more. Any other failure is final: a request whose answer was lost may have been carried out.
 */
export async function withSignIn<T>(printer: PhysicalPrinter, send: () => Promise<T>, refresh: (refreshToken: string) => Promise<SignIn>): Promise<T> {
  const source = { ...printer };
  try { return await send(); } catch (error) {
    if ((error as { status?: number })?.status !== 401 || !source.cloud_refresh_token) throw error;
    // Whatever stops the renewal, the request itself was refused.
    const next = await renewSignIn(source, refresh).catch(failure => { throw Object.assign(failure, { refused: true }); });
    if (!next) throw error;
    Object.assign(printer, next);
    return send();
  }
}
/**
 * The sign-in to use in place of the one of `source`; none when its printer was deleted, signed out or set up anew.
 * A refresh token works once, so the tabs take turns per account: whoever comes second finds the new one saved and takes it.
 * Every saved printer with the old sign-in gets the new one, or is signed out when the cloud refuses to renew it.
 */
function renewSignIn(source: PhysicalPrinter, refresh: (refreshToken: string) => Promise<SignIn>): Promise<SignIn | undefined> {
  const current = (): SignIn | undefined => {
    pull();
    const account = usePrinterConnectionStore.getState().printers.filter(p => p.printhost_apikey && sameAccount(p, source));
    // A saved printer is reached with its own sign-in only.
    if (known.has(source.id)) return account.find(p => p.id === source.id && sameDevice(p, source));
    // The open form has the only copy of a sign-in that was never saved.
    if (!known.has(source.cloud_refresh_token)) return source;
    return account.find(p => holds(p, source)) ?? account[0];
  };
  return acrossTabs(`orca-renew:${cloudScope(source)}:${source.cloud_account ?? ''}`, async () => {
    const saved = current();
    if (!saved) return undefined;
    if (!sameSignIn(saved, source)) return signInOf(saved);
    let next: SignIn;
    try { next = await refresh(source.cloud_refresh_token!); } catch (error) {
      if ((error as { status?: number }).status !== 401) throw error;
      // Without `navigator.locks`, another tab may have used the token first.
      const newer = current();
      if (newer && !sameSignIn(newer, source)) return signInOf(newer);
      rejectSignIn(source);
      throw error;
    }
    const renew = renewal(source, next);
    // The next tab to take this lock has to find the new one in storage.
    await mapSaved(p => holds(p, source) ? renew(p) : p);
    watchers.forEach(watcher => watcher(renew));
    return current() && signInOf(next);
  });
}
/** Signs out the printers that still have the sign-in of `source`, which the cloud refused for good. */
export function rejectSignIn(source: PhysicalPrinter): void {
  void mapSaved(p => holds(p, source) ? { ...p, printhost_apikey: undefined, cloud_refresh_token: undefined } : p);
}

/** Keeps this tab's objects where nothing changed: some callers compare printers by identity. */
function reuse<T>(next: T[], old: T[]): T[] {
  const result = next.map(item => { const text = JSON.stringify(item); return old.find(o => JSON.stringify(o) === text) ?? item; });
  return result.length === old.length && result.every((item, i) => item === old[i]) ? old : result;
}

/** What a printer is called and used with. The other fields say together which machine it is and who reaches it. */
const NOT_CONNECTION = new Set<string>(['name', 'preset', 'vendor', 'filamentPresets', 'filamentColors', 'filamentTypes', 'use_gateway']);

interface PrinterConnectionState {
  /** Connection of the selected printer, shown as a dot next to the printer preset. */
  status: PrinterConnectionStatus;
  error?: string;
  liveState: PrinterState | null;
  /** Display only: never use this snapshot for controls, upload or filament sync. */
  cachedState: PrinterState | null;
  lastRefreshedAt: number | null;
  monitoringPaused: boolean;
  activeApi: PrinterApi | null;
  /** The control that waits for the printer's answer, and why the last one failed. A change of view replaces the card that sent it. */
  waitingCommand: { api: PrinterApi; stop: boolean } | null;
  commandError: { api: PrinterApi | null; text: string } | null;
  /** The file written last to any printer, by any tab. */
  writtenFile: WrittenFile | null;
  deviceTabActive: boolean;

  printers: PhysicalPrinter[];
  selectedPrinterId: string | null;

  dialogOpen: boolean;
  /** Printer being edited in the dialog; null adds a new one. */
  editingId: string | null;
  sendDialogOpen: boolean;

  openDialog: (editId?: string | null) => void;
  closeDialog: () => void;
  openSendDialog: () => void;
  closeSendDialog: () => void;
  setDeviceTabActive: (active: boolean) => void;

  // Changes of saved printers show at once. Their promise says whether the browser stored them; it never rejects.
  /** Adds or replaces a printer and selects it. */
  savePrinter: (printer: PhysicalPrinter) => Promise<boolean>;
  /**
   * Saves an edit of a printer that is still saved, and selects it. Only the fields that differ between `before` and
   * `after` are applied, so renewed sign-ins and another tab's changes stay. Service, account, address and device are one
   * change: an edit of one of them applies them all as in `after`. A printer removed meanwhile stays removed.
   */
  updatePrinter: (before: PhysicalPrinter, after: PhysicalPrinter) => Promise<boolean>;
  deletePrinter: (id: string) => Promise<boolean>;
  /** Changes saved printers and keeps the selection. */
  mapPrinters: (map: (printer: PhysicalPrinter) => PhysicalPrinter) => Promise<boolean>;
  selectPrinter: (id: string | null) => void;
  saveFilaments: (id: string, presets: string[], colors: string[], types?: string[]) => void;
}

export const usePrinterConnectionStore = create<PrinterConnectionState>()(
  persist<PrinterConnectionState, [], [], Saved>(
    (set) => ({
      status: 'none',
      liveState: null,
      cachedState: null,
      lastRefreshedAt: null,
      monitoringPaused: true,
      activeApi: null,
      waitingCommand: null,
      commandError: null,
      writtenFile: null,
      deviceTabActive: false,
      printers: [],
      selectedPrinterId: null,
      dialogOpen: false,
      editingId: null,
      sendDialogOpen: false,

      openDialog: (editId = null) => set({ dialogOpen: true, editingId: editId }),
      closeDialog: () => set({ dialogOpen: false }),
      openSendDialog: () => set({ sendDialogOpen: true }),
      closeSendDialog: () => set({ sendDialogOpen: false }),
      setDeviceTabActive: (deviceTabActive) => set({ deviceTabActive }),

      savePrinter: (source) => change((s) => {
        const printer = serverConnection(source);
        return {
          printers: s.printers.some((p) => p.id === printer.id) ? s.printers.map((p) => (p.id === printer.id ? printer : p)) : [...s.printers, printer],
          selectedPrinterId: printer.id
        };
      }),
      updatePrinter: (before, after) => change((s) => {
        const current = s.printers.find((p) => p.id === after.id);
        if (!current) return {};
        const keys = Object.keys({ ...current, ...before, ...after }) as Array<keyof PhysicalPrinter>;
        const edited = keys.filter((key) => JSON.stringify(after[key]) !== JSON.stringify(before[key]));
        const reconnected = edited.some((key) => !NOT_CONNECTION.has(key));
        const applied = keys.filter((key) => edited.includes(key) || (reconnected && !NOT_CONNECTION.has(key)));
        const printer = serverConnection({ ...current, ...Object.fromEntries(applied.map((key) => [key, after[key]])) });
        return { printers: s.printers.map((p) => (p.id === after.id ? printer : p)), selectedPrinterId: after.id };
      }),
      deletePrinter: (id) => change((s) => {
        const printers = s.printers.filter((p) => p.id !== id);
        return { printers, selectedPrinterId: s.selectedPrinterId === id ? printers[0]?.id ?? null : s.selectedPrinterId };
      }),
      mapPrinters: mapSaved,
      selectPrinter: (selectedPrinterId) => { void change(() => ({ selectedPrinterId })); },
      saveFilaments: (id, filamentPresets, filamentColors, filamentTypes) => {
        void mapSaved((p) => p.id === id ? { ...p, filamentPresets, filamentColors, ...(filamentTypes ? { filamentTypes } : {}) } : p);
      }
    }),
    {
      name: STORAGE_KEY,
      storage,
      version: VERSION,
      migrate: savedConnections,
      merge: (persisted, current) => {
        const next = savedConnections(persisted);
        const renewed = renewals(seen, next);
        seen = next;
        let state = { ...current, printers: reuse(next.printers, current.printers),
          // Another tab must not switch the printer chosen in this one. One removed there stays chosen here, as gone.
          selectedPrinterId: synced && current.selectedPrinterId ? current.selectedPrinterId : next.selectedPrinterId };
        // Changes still waiting for their turn to be written go on top of what was read. They, like the open form, may
        // still have a sign-in that the other tab renewed.
        if (pending.length) pending.push(...renewed.map((renew): Change => s => ({ printers: s.printers.map(renew) })));
        for (const update of pending) state = { ...state, ...update(state) };
        for (const renew of renewed) watchers.forEach(watcher => watcher(renew));
        remember(savedFields(state));
        return state;
      },
      // Saved connections and account tokens stay in this browser's storage.
      partialize: savedFields
    }
  )
);

// Removes what only an earlier version used, at the first load after an update.
if (outdated) void change(() => ({}));

if (typeof window !== 'undefined') {
  (window as unknown as { __printerStore: typeof usePrinterConnectionStore }).__printerStore = usePrinterConnectionStore;
  // `localStorage.clear()` reports no key.
  window.addEventListener?.('storage', event => { if (event.key === STORAGE_KEY || event.key === null) pull(); });
}
