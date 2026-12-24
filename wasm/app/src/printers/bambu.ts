import { finiteNumber } from './numberValue';
import { bambuFtpUrl, bambuMqttUrl, sendWithProgress } from './gatewayUrl';
import type { PrinterFilament, Heater, PhysicalPrinter, PrinterApi, PrinterRunState, PrinterState, UploadOptions } from './types';
import { translate } from '../i18n';

const CONNECT_TIMEOUT_MS = 12_000;
// An idle printer may push nothing for a while, so it is asked before it is declared silent.
const QUIET_MS = 15_000;
// A full status is heavy work for the smaller models. One that only speaks when asked is asked ever less often.
const LONGEST_QUIET_MS = 300_000;
const ANSWER_MS = 10_000;
/** A timer this much too late means that the computer slept. */
const SLEPT_MS = 5_000;

/** The status part of a report. Version answers, command replies and empty reports say nothing about the printer's current state. */
export function bambuStatus(payload: any): Record<string, any> | undefined {
  const print = payload?.print;
  if (!print || typeof print !== 'object' || Array.isArray(print)) return;
  if (print.command === undefined ? 'result' in print : print.command !== 'push_status') return;
  return Object.keys(print).some(key => !['command', 'msg', 'sequence_id'].includes(key)) ? print : undefined;
}

/** Call `heard` for every status report. After a quiet spell `probe` asks once, and once more after sleep; `silent` means none came. */
export function watchSilence(probe: () => void, silent: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quiet = QUIET_MS;
  let asked = false;
  let heardAt = 0;
  let waiting: Array<(error?: Error) => void> = [];
  const settle = (error?: Error) => { const settling = waiting; waiting = []; settling.forEach(done => done(error)); };
  const stop = () => { clearTimeout(timer); settle(new Error(translate('The printer is not connected. Nothing was sent.'))); };
  const ask = (again = false) => {
    const due = Date.now() + ANSWER_MS;
    asked = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!again && Date.now() > due + SLEPT_MS) return ask(true);
      stop();
      silent();
    }, ANSWER_MS);
    probe();
  };
  return {
    stop,
    heard() {
      clearTimeout(timer);
      quiet = asked ? Math.min(2 * quiet, LONGEST_QUIET_MS) : QUIET_MS;
      asked = false;
      heardAt = Date.now();
      timer = setTimeout(() => ask(), quiet);
      settle();
    },
    /** Resolves once the last report is as recent as those of a printer that speaks on its own, asking for one if it is older. */
    fresh: () => new Promise<void>((resolve, reject) => {
      if (Date.now() - heardAt < QUIET_MS + ANSWER_MS) return resolve();
      waiting.push(error => error ? reject(error) : resolve());
      if (!asked) ask();
    })
  };
}

interface Bridge {
  socket: WebSocket;
  send: (payload: object) => void;
  /** Publishes a command and settles with the printer's own reply to it. */
  request: (payload: Record<string, any>) => Promise<void>;
}

/** An error the gateway reported. It has `refused` set when nothing was sent to the printer. */
const gatewayError = (message: any) => Object.assign(new Error(message.message ?? message.orca_gateway_error), { refused: message.refused });

// Other apps talking to the printer number their commands too; start somewhere else.
let sequence = Math.floor(Math.random() * 1e8);

// Bambu's speed levels (spd_lvl): silent, standard, sport, ludicrous.
const SPEED_PERCENT = [0, 50, 100, 124, 166];

const STATES: Record<string, PrinterRunState> = {
  IDLE: 'ready', PREPARE: 'printing', RUNNING: 'printing', PAUSE: 'paused', FINISH: 'complete', FAILED: 'error'
};

/** Fans are reported as a "0".."15" string. */
const fan = (value: unknown) => Math.min(1, Math.max(0, Number(value) / 15));

/** AMS reports use RGBA hex; slicer colors use RGB. Empty trays have no material type. */
export function deriveBambuFilaments(print: Record<string, any>): PrinterFilament[] {
  const slots: PrinterFilament[] = [];
  const add = (tray: any, id: string, label: string) => {
    if (!tray || typeof tray.tray_type !== 'string' || !tray.tray_type.trim()) return;
    const hex = String(tray.tray_color || '').replace(/^#/, '');
    slots.push({ id, label, material: tray.tray_type, presetId: tray.tray_info_idx,
      color: /^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex) ? `#${hex.slice(0, 6)}` : undefined });
  };
  const units = Array.isArray(print.ams?.ams) ? print.ams.ams : [];
  for (const unit of units) {
    if (!unit || typeof unit !== 'object') continue;
    for (const tray of Array.isArray(unit.tray) ? unit.tray : []) {
      if (!tray || typeof tray !== 'object') continue;
      add(tray, `ams:${unit.id}:${tray.id}`, `AMS ${Number(unit.id) + 1} / ${Number(tray.id) + 1}`);
    }
  }
  if (Array.isArray(print.vir_slot)) {
    for (const tray of print.vir_slot) {
      if (!tray || typeof tray !== 'object') continue;
      add(tray, `external:${tray.id}`, `External spool ${tray.id}`);
    }
  } else add(print.vt_tray, 'external:254', 'External spool');
  return slots;
}

/** Status pushes can omit unchanged AMS units or trays. Retain their last reported fields. */
export function mergeBambuReport(previous: Record<string, any>, update: Record<string, any>): Record<string, any> {
  const result = { ...previous };
  if (!update || typeof update !== 'object' || Array.isArray(update)) return result;
  for (const [key, value] of Object.entries(update)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (Array.isArray(value) && value.length > 0 && value.every((item) => item && typeof item === 'object' && item.id != null)) {
      const old = Array.isArray(previous[key]) ? previous[key] : [];
      result[key] = old.map((item: any) => ({ ...item }));
      for (const item of value) {
        const index = result[key].findIndex((oldItem: any) => String(oldItem.id) === String(item.id));
        if (index < 0) result[key].push(item);
        else result[key][index] = mergeBambuReport(result[key][index], item);
      }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      result[key] = mergeBambuReport(previous[key] ?? {}, value);
    } else result[key] = value;
  }
  return result;
}

export function deriveBambuState(print: Record<string, any>): PrinterState {
  print = { ...print };
  for (const key of ['nozzle_temper', 'nozzle_target_temper', 'bed_temper', 'bed_target_temper', 'chamber_temper',
    'cooling_fan_speed', 'big_fan1_speed', 'big_fan2_speed', 'heatbreak_fan_speed',
    'mc_percent', 'mc_remaining_time', 'layer_num', 'total_layer_num', 'spd_lvl']) print[key] = finiteNumber(print[key]);
  const state = STATES[print.gcode_state] ?? 'unknown';
  const heaters: Heater[] = [];
  if (print.nozzle_temper != null) heaters.push({ id: 'nozzle', kind: 'extruder', label: 'Nozzle', current: print.nozzle_temper, target: print.nozzle_target_temper ?? 0 });
  if (print.bed_temper != null) heaters.push({ id: 'bed', kind: 'bed', label: 'Bed', current: print.bed_temper, target: print.bed_target_temper ?? 0 });
  if (print.chamber_temper != null) heaters.push({ id: 'chamber', kind: 'chamber', label: 'Chamber', current: print.chamber_temper, target: 0 });
  const fans = ([['cooling_fan_speed', 'Part cooling'], ['big_fan1_speed', 'Auxiliary'], ['big_fan2_speed', 'Chamber'], ['heatbreak_fan_speed', 'Hotend']] as const)
    .filter(([key]) => print[key] != null)
    .map(([key, label]) => ({ id: key, label, speed: fan(print[key]) }));
  const active = state === 'printing' || state === 'paused' || state === 'complete';
  return {
    state,
    message: print.print_error ? `Printer error ${print.print_error}` : state === 'unknown' && typeof print.gcode_state === 'string' ? `Status: ${print.gcode_state}` : undefined,
    heaters, fans,
    progress: active && print.mc_percent != null ? Math.max(0, Math.min(1, print.mc_percent / 100)) : undefined,
    file: active ? print.subtask_name || print.gcode_file || undefined : undefined,
    remaining: active && print.mc_remaining_time != null ? Math.max(0, print.mc_remaining_time * 60) : undefined,
    layer: active && print.layer_num != null ? { current: Math.max(0, Math.floor(print.layer_num)), total: print.total_layer_num > 0 ? Math.floor(print.total_layer_num) : undefined } : undefined,
    speedFactor: SPEED_PERCENT[print.spd_lvl] || undefined,
    software: 'Bambu Lab',
    filaments: deriveBambuFilaments(print)
  };
}

/**
 * Bambu Lab in LAN mode. The browser talks to the gateway's MQTT bridge over a websocket; the first frame
 * carries the serial number and access code (see printerGateway.ts).
 */
export class BambuApi implements PrinterApi {
  private activeBridge?: Bridge;
  private silence?: ReturnType<typeof watchSilence>;
  constructor(private printer: PhysicalPrinter) {}

  private open(onMessage: (message: any) => void, onClose: (reason?: string) => void): Bridge {
    if (!this.printer.use_gateway) throw new Error('Bambu Lab printers need the app server gateway: they speak MQTT and FTPS, which browsers cannot.');
    const socket = new WebSocket(bambuMqttUrl(this.printer));
    const waiting = new Map<string, { command: string; settle: (error?: Error) => void }>();
    const failAll = (error: Error) => waiting.forEach((w) => w.settle(error));
    socket.onopen = () => socket.send(JSON.stringify({ type: 'connect', serial: this.printer.serial, accessCode: this.printer.printhost_apikey }));
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.type === 'report') {
          for (const reply of Object.values<any>(message.payload ?? {})) {
            const w = waiting.get(String(reply?.sequence_id));
            if (!w || reply.command !== w.command || reply.result === undefined) continue;
            w.settle(/^success$/i.test(reply.result) ? undefined
              : Object.assign(new Error(translate('The printer refused the command: {{reason}}', { reason: String(reply.reason || reply.result) })), { refused: true }));
          }
        } else if (message.type === 'error' || message.orca_gateway_error) {
          failAll(gatewayError(message));
        }
        onMessage(message);
      } catch {
        /* ignore */
      }
    };
    socket.onclose = () => { failAll(new Error('Connection closed')); onClose(); };
    const send = (payload: object) => socket.send(JSON.stringify({ type: 'publish', payload }));
    const request = (payload: Record<string, any>) => new Promise<void>((resolve, reject) => {
      const [[section, body]] = Object.entries(payload);
      const id = String(++sequence);
      const settle = (error?: Error) => {
        clearTimeout(timeout);
        waiting.delete(id);
        error ? reject(error) : resolve();
      };
      const timeout = setTimeout(() => settle(new Error(translate('The printer did not confirm the command. Check the printer before trying again.'))), CONNECT_TIMEOUT_MS);
      waiting.set(id, { command: body.command, settle });
      send({ [section]: { ...body, sequence_id: id } });
    });
    return { socket, send, request };
  }

  test(): Promise<string> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => done(new Error('The printer did not answer. Check the IP address, access code and that LAN mode is on.')), CONNECT_TIMEOUT_MS);
      let connected = false;
      const bridge = this.open((m) => {
        if (m.type === 'connected') connected = true;
        else if (m.type === 'error') done(new Error(m.message));
        else if (m.type === 'report' && connected) done(undefined, m.payload);
      }, () => done(new Error('Connection closed')));
      function done(error?: Error, report?: any) {
        clearTimeout(timeout);
        bridge.socket.onclose = null;
        bridge.socket.close();
        if (error) reject(error);
        else resolve(`Bambu Lab ${report?.info?.module?.[0]?.project_name ?? report?.print?.machine_name ?? 'printer'} connected`);
      }
    });
  }

  connect(onState: (state: PrinterState) => void, onError: (error: Error) => void): () => void {
    let stopped = false;
    let bridge: Bridge | undefined;
    let print: Record<string, any> = {};
    let live = false;
    const silence = watchSilence(
      () => bridge?.send({ pushing: { sequence_id: '0', command: 'pushall' } }),
      () => {
        onError(new Error(translate('The printer is not responding. Controls are off until it answers.')));
        bridge?.socket.close();
      }
    );
    try {
      bridge = this.open(
        (m) => {
          if (m.type === 'report') {
            const update = bambuStatus(m.payload);
            if (!update || stopped) return;
            print = mergeBambuReport(print, update);
            const state = deriveBambuState(print);
            // The first reading needs a run state or a temperature.
            if (!live && typeof print.gcode_state !== 'string' && state.heaters.length === 0) return;
            live = true;
            // A command that waited for this report checks the state it brought.
            onState(state);
            if (!stopped) silence.heard();
          } else if ((m.type === 'error' || m.orca_gateway_error) && !m.refused) {
            // A refused command says nothing about the connection.
            onError(new Error(m.message ?? m.orca_gateway_error));
          }
        },
        () => {
          silence.stop();
          if (this.activeBridge === bridge) this.activeBridge = undefined;
          if (!stopped) onError(new Error('Connection to the printer was lost.'));
        }
      );
      this.activeBridge = bridge;
      this.silence = silence;
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
    return () => {
      stopped = true;
      silence.stop();
      if (this.activeBridge === bridge) this.activeBridge = undefined;
      bridge?.socket.close();
    };
  }

  /** Sends one command over a short-lived bridge connection. */
  private command(payload: Record<string, any>, beforeStart?: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
      let sent = false;
      // Only for the connection: the command has its own time limit.
      const timeout = setTimeout(() => finish(new Error('The printer did not answer. Check the IP address, access code and that LAN mode is on.')), CONNECT_TIMEOUT_MS);
      const bridge = this.open((m) => {
        if (m.type === 'connected') {
          clearTimeout(timeout);
          Promise.resolve().then(beforeStart).then(() => { sent = true; return bridge.request(payload); }).then(() => finish(), finish);
        } else if (m.type === 'error') finish(gatewayError(m));
      }, () => finish(new Error('Connection closed')));
      function finish(error?: Error) {
        clearTimeout(timeout);
        bridge.socket.onclose = null;
        bridge.socket.close();
        // Before the command was sent, nothing can have started.
        error ? reject(sent ? error : Object.assign(error, { refused: true })) : resolve();
      }
    });
  }

  /** Controls go over the monitoring connection only. Without it the printer counts as disconnected. */
  private get bridge(): Bridge {
    if (this.activeBridge?.socket.readyState !== WebSocket.OPEN) throw new Error(translate('The printer is not connected. Nothing was sent.'));
    return this.activeBridge;
  }

  private async sendCommand(payload: Record<string, any>): Promise<void> { return this.bridge.request(payload); }

  async refreshState(): Promise<void> { if (this.bridge) return this.silence?.fresh(); }

  async home(axes?: Array<'x' | 'y' | 'z'>): Promise<void> {
    let script = 'G28';
    if (axes && axes.length > 0 && axes.length < 3) {
      if (axes.length === 2 && axes.includes('x') && axes.includes('y')) {
        script = 'G28 X Y';
      } else if (axes[0] === 'z') {
        script = 'G28 Z';
      }
    }
    await this.sendCommand({ print: { sequence_id: '0', command: 'gcode_line', param: `${script}\n` } });
  }

  async jog(axis: 'x' | 'y' | 'z', distance: number, speed?: number): Promise<void> {
    const spd = speed ?? (axis === 'z' ? 600 : 3000);
    const script = `G91\nG1 ${axis.toUpperCase()}${distance} F${spd}\nG90\n`;
    await this.sendCommand({ print: { sequence_id: '0', command: 'gcode_line', param: script } });
  }

  async extrude(amount: number, speed?: number): Promise<void> {
    const spd = speed ?? 300;
    const script = `M83\nG1 E${amount} F${spd}\n`;
    await this.sendCommand({ print: { sequence_id: '0', command: 'gcode_line', param: script } });
  }

  async setTemperature(heater: 'extruder' | 'bed' | 'chamber', target: number, _tool?: number): Promise<void> {
    const t = Math.round(target);
    let script = '';
    if (heater === 'bed') {
      script = `M140 S${t}\n`;
    } else if (heater === 'chamber') {
      script = `M141 S${t}\n`;
    } else {
      script = `M104 S${t}\n`;
    }
    await this.sendCommand({ print: { sequence_id: '0', command: 'gcode_line', param: script } });
  }

  async setFanSpeed(speed: number, _fanIndex?: number): Promise<void> {
    const s = Math.round(Math.max(0, Math.min(1, speed)) * 255);
    await this.sendCommand({ print: { sequence_id: '0', command: 'gcode_line', param: `M106 P1 S${s}\n` } });
  }

  async setPrintSpeed(speedPercentOrLevel: number): Promise<void> {
    let param = '2';
    if (speedPercentOrLevel >= 1 && speedPercentOrLevel <= 4) {
      param = String(Math.round(speedPercentOrLevel));
    } else if (speedPercentOrLevel <= 60) {
      param = '1';
    } else if (speedPercentOrLevel <= 110) {
      param = '2';
    } else if (speedPercentOrLevel <= 140) {
      param = '3';
    } else {
      param = '4';
    }
    await this.sendCommand({ print: { sequence_id: '0', command: 'print_speed', param } });
  }

  async pausePrint(): Promise<void> {
    await this.sendCommand({ print: { sequence_id: '0', command: 'pause' } });
  }

  async resumePrint(): Promise<void> {
    await this.sendCommand({ print: { sequence_id: '0', command: 'resume' } });
  }

  async cancelPrint(): Promise<void> {
    await this.sendCommand({ print: { sequence_id: '0', command: 'stop' } });
  }

  async upload({ filename, gcode, print, onProgress, beforeStart }: UploadOptions): Promise<void> {
    await sendWithProgress(
      'POST',
      bambuFtpUrl(this.printer),
      { 'x-bambu-filename': encodeURIComponent(filename), 'x-bambu-access-code': this.printer.printhost_apikey ?? '', 'content-type': 'application/octet-stream' },
      new Blob([gcode as BlobPart]),
      onProgress
    );
    // Plain G-code is started from the SD card; .gcode.3mf projects use the project_file command instead.
    if (print) await this.command({ print: { sequence_id: '0', command: 'gcode_file', param: `/sdcard/${filename}` } }, beforeStart).catch((error: Error & { refused?: boolean }) => {
      throw Object.assign(new Error(translate('The file was uploaded. {{error}}', { error: error.message })), { refused: error.refused });
    });
  }
}
