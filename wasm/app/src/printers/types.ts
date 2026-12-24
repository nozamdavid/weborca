export type HostType = 'moonraker' | 'octoprint' | 'prusalink' | 'prusaconnect' | 'bambu' | 'bambu-cloud' | 'creality-cloud' | 'snapmaker-cloud' | 'flashforge';

export const HOST_TYPE_LABELS: Record<HostType, string> = {
  moonraker: 'Klipper (Moonraker)',
  prusalink: 'PrusaLink',
  prusaconnect: 'Prusa Connect (cloud)',
  octoprint: 'OctoPrint',
  bambu: 'Bambu Lab (LAN mode)',
  'bambu-cloud': 'Bambu Cloud',
  'creality-cloud': 'Creality Cloud',
  'snapmaker-cloud': 'Snapmaker Cloud',
  flashforge: 'Flashforge'
};

export interface HostCapabilities {
  home: boolean;
  jog: boolean;
  extrude: boolean;
  temps: boolean;
  fan: boolean;
  speed: boolean;
  job: boolean;
}

export const HOST_CAPABILITIES: Record<HostType, HostCapabilities> = {
  moonraker: { home: true, jog: true, extrude: true, temps: true, fan: true, speed: true, job: true },
  octoprint: { home: true, jog: true, extrude: true, temps: true, fan: true, speed: true, job: true },
  bambu: { home: true, jog: true, extrude: true, temps: true, fan: true, speed: true, job: true },
  prusalink: { home: false, jog: false, extrude: false, temps: false, fan: false, speed: false, job: true },
  flashforge: { home: false, jog: false, extrude: false, temps: false, fan: false, speed: false, job: false },
  'bambu-cloud': { home: false, jog: false, extrude: false, temps: false, fan: false, speed: false, job: false },
  'creality-cloud': { home: false, jog: false, extrude: false, temps: false, fan: false, speed: false, job: false },
  'snapmaker-cloud': { home: false, jog: false, extrude: false, temps: false, fan: false, speed: false, job: false },
  prusaconnect: { home: false, jog: false, extrude: false, temps: false, fan: false, speed: false, job: true }
};

/** A printer preset plus how to reach the machine, like desktop's physical printer. */
export interface PhysicalPrinter {
  octoeverywhere?: import('./octoEverywhereTypes').OctoEverywhereSettings;
  id: string;
  name: string;
  /** Name of the printer preset this machine uses. */
  preset?: string;
  /** Brand of that preset, so it can be selected again after a refresh. */
  vendor?: string;
  /** Prepare tab filament presets and colors, stored per physical device. */
  filamentPresets?: string[];
  filamentColors?: string[];
  filamentTypes?: string[];
  host_type: HostType;
  /** Hostname, IP or URL of the API (`print_host`). */
  print_host: string;
  /** Address of the printer's own web UI (`print_host_webui`). Defaults to `print_host`. */
  print_host_webui?: string;
  /** API key, or the Bambu access code. */
  printhost_apikey?: string;
  /** PrusaLink / HTTP digest credentials. */
  printhost_user?: string;
  printhost_password?: string;
  /** Cloud login email, separate from the account's MQTT username or user ID. */
  cloud_account?: string;
  cloud_region?: 'global' | 'china';
  /** Cloud telemetry identifier, separate from the printer's device name/serial. */
  cloud_device_id?: string;
  /** Bambu device serial number. */
  serial?: string;
  /** Cloud team identifier (Prusa Connect). */
  cloud_team_id?: string;
  /** Cloud OAuth refresh token (Prusa Connect). */
  cloud_refresh_token?: string;
  /** Legacy persisted flag. Connections always use the app server gateway. */
  use_gateway: boolean;
}

/** A cloud connection that only shows the printer. It takes no files, except through OctoEverywhere. */
export const isMonitorOnly = (printer?: PhysicalPrinter) => !!printer && printer.octoeverywhere?.mode !== 'remote' &&
  ['bambu-cloud', 'creality-cloud', 'snapmaker-cloud'].includes(printer.host_type);

export type PrinterRunState = 'offline' | 'ready' | 'printing' | 'paused' | 'complete' | 'error' | 'unknown';

export interface Heater {
  id: string;
  label: string;
  kind: 'extruder' | 'bed' | 'chamber' | 'other';
  /** Zero-based physical EXTRUDER index, never a feeder index. */
  toolIndex?: number;
  current: number;
  target: number;
}

export interface Fan {
  id: string;
  label: string;
  /** 0 to 1 */
  speed: number;
}

export interface Webcam {
  name: string;
  /** Absolute or gateway URL of an MJPEG stream or snapshot, ready for an <img>. */
  url: string;
  snapshot?: boolean;
  /** Authorization header for the image. An <img> cannot send one, so each frame is fetched. */
  authorization?: string;
}

export interface PrinterFile {
  name: string;
  size?: number;
  modified?: number;
}

export interface PrinterFilament {
  id: string;
  label: string;
  material: string;
  color?: string;
  presetId?: string;
  /** Physical tool index, when the printer reports a sparse tool map. */
  slotIndex?: number;
}

export interface PrinterFilamentSlot extends PrinterFilament {
  presence: 'present' | 'empty' | 'unknown';
  vendor?: string;
  subtype?: string;
}

export interface PrinterState {
  octoeverywhere?: import('./octoEverywhereTypes').OctoEverywhereRemoteState;
  state: PrinterRunState;
  message?: string;
  heaters: Heater[];
  fans: Fan[];
  /** 0 to 1 */
  progress?: number;
  file?: string;
  /** The job this state was read from, where the printer tells its jobs apart: two jobs can print the same file. */
  jobId?: number | string;
  elapsed?: number;
  remaining?: number;
  layer?: { current: number; total?: number };
  /** Percent */
  speedFactor?: number;
  flowFactor?: number;
  position?: { x: number; y: number; z: number };
  /** The active tool/extruder on multi-tool machines. */
  activeTool?: string;
  /** Loaded slots reported by the printer. Never inferred from heater count. */
  filaments?: PrinterFilament[];
  /** Reported tool assignments; absent means unavailable, [] means reported empty. */
  filamentSlots?: PrinterFilamentSlot[];
  software?: string;
  webcams?: Webcam[];
  files?: PrinterFile[];
}

export interface UploadOptions {
  filename: string;
  gcode: Uint8Array;
  print: boolean;
  onProgress?: (fraction: number) => void;
  /** Called right before the request that starts or queues the file. When it throws, that request is not sent. */
  beforeStart?: () => void;
}

/** What became of a requested print that did not simply start, where the printer says so. `stored`: only the file arrived. */
export type PrintOutcome = 'queued' | 'stored' | 'unknown';

export interface ConnectOptions {
  /** Polling drivers slow down while this returns false (the Device tab is not showing). */
  isActive?: () => boolean;
  /** Active telemetry interval; push transports keep their existing subscriptions. */
  pollIntervalMs?: number;
}

export interface PrinterApi {
  /** Release pending remote operations as well as monitoring. */
  dispose?(): void;
  /** Starts reading the printer's state. Returns a function that stops it. */
  connect(onState: (state: PrinterState) => void, onError: (error: Error) => void, options?: ConnectOptions): () => void;
  /** One-off check used by the dialog's Test button; resolves with a short description of the printer. */
  test(): Promise<string>;
  upload(options: UploadOptions): Promise<PrintOutcome | void>;
  /** Called before each control: resolves once the last reported state is recent, asking the printer for it if it is not. */
  refreshState?(): Promise<void>;

  home?(axes?: Array<'x' | 'y' | 'z'>): Promise<void>;
  jog?(axis: 'x' | 'y' | 'z', distance: number, speed?: number): Promise<void>;
  extrude?(amount: number, speed?: number): Promise<void>;
  setTemperature?(heater: 'extruder' | 'bed' | 'chamber', target: number, tool?: number): Promise<void>;
  setFanSpeed?(speed: number, fanIndex?: number): Promise<void>;
  setPrintSpeed?(speedPercentOrLevel: number): Promise<void>;
  // `beforeSend` is called right before each request that a driver sends more than once. When it throws, nothing is sent.
  pausePrint?(beforeSend?: () => void): Promise<void>;
  resumePrint?(beforeSend?: () => void): Promise<void>;
  cancelPrint?(beforeSend?: () => void): Promise<void>;
}
