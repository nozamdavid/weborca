import { gatewayFetch } from './gatewayFetch';
import { BAMBU_ACCOUNT_ONLY, bambuCloudApiUrl, bambuCloudMqttUrl, fetchGatewayStatus } from './gatewayUrl';
import { bambuStatus, deriveBambuState, mergeBambuReport, watchSilence } from './bambu';
import { translate } from '../i18n';
import type { PhysicalPrinter, PrinterApi, PrinterState, ConnectOptions, UploadOptions } from './types';
import { withSignIn } from './connectionStore';
import { accountRequest } from './bambuAccount';

export interface BambuCloudDevice { dev_id: string; name: string }

export async function cloudJson(printer: PhysicalPrinter, path: string, init: RequestInit = {}): Promise<any> {
  const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
  const response = await gatewayFetch(bambuCloudApiUrl(printer, path), { ...init, signal, cache: 'no-store', redirect: 'error' });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(`Cloud API answered ${response.status}.`), { status: response.status });
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid cloud API response.');
  return data;
}

export async function loginBambuCloud(printer: PhysicalPrinter, account: string, credentials: { password?: string; code?: string }, signal?: AbortSignal) {
  if (!account.trim() || (!credentials.password && !credentials.code)) throw new Error('Enter an account and password or verification code.');
  const login = await cloudJson(printer, '/v1/user-service/user/login', {
    method: 'POST', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: account.trim(), ...(credentials.code ? { code: credentials.code } : { password: credentials.password }) })
  });
  if (login.loginType === 'verifyCode') throw new Error('Verification code required (check email).');
  if (typeof login.accessToken !== 'string' || !login.accessToken) throw new Error('No access token returned.');
  // This sign-in is new. Without an id it is not exchanged for the one saved for this printer.
  return fetchBambuCloudSession({ ...printer, id: '', printhost_apikey: login.accessToken,
    cloud_refresh_token: typeof login.refreshToken === 'string' ? login.refreshToken : undefined }, signal);
}

/** An account request. `printer` gets the new sign-in when it had to be renewed. */
function accountJson(printer: PhysicalPrinter, path: string, signal?: AbortSignal): Promise<any> {
  if (printer.id === 'bambu-account') return accountRequest(path, signal);
  return withSignIn(printer,
    () => cloudJson(printer, path, { signal, headers: { authorization: `Bearer ${printer.printhost_apikey}` } }),
    async refreshToken => {
      // The caller's signal does not stop a renewal: the old refresh token may already be used up.
      const data = await cloudJson(printer, '/v1/user-service/user/refreshtoken', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken }) });
      if (typeof data.accessToken !== 'string' || !data.accessToken || typeof data.refreshToken !== 'string' || !data.refreshToken)
        throw new Error('Cloud renewal unavailable. Sign in again.');
      return { printhost_apikey: data.accessToken, cloud_refresh_token: data.refreshToken };
    });
}

export async function fetchBambuCloudSession(printer: PhysicalPrinter, signal?: AbortSignal) {
  printer = { ...printer };
  const preference = await accountJson(printer, '/v1/design-user-service/my/preference', signal);
  if (!/^\d+$/.test(String(preference.uid ?? ''))) throw new Error('The cloud account did not return a valid user ID.');
  const bound = await accountJson(printer, '/v1/iot-service/api/user/bind', signal);
  if (!Array.isArray(bound.devices)) throw new Error('The cloud account did not return a device list.');
  const devices: BambuCloudDevice[] = bound.devices.filter((device: any) =>
    device && typeof device.dev_id === 'string' && /^[A-Za-z0-9_-]+$/.test(device.dev_id)
  ).map((device: any) => ({ dev_id: device.dev_id, name: typeof device.name === 'string' ? device.name : device.dev_id }));
  return { token: printer.printhost_apikey!, refreshToken: printer.cloud_refresh_token, username: `u_${preference.uid}`, devices };
}

/** Resolve JSON on the account API; the browser navigates to the CDN without a bearer. */
export async function makerWorldDownload(printer: PhysicalPrinter, designId: string, signal?: AbortSignal): Promise<string> {
  if (!/^[1-9]\d*$/.test(designId) || printer.host_type !== 'bambu-cloud' ||
    !['us.mqtt.bambulab.com', 'mqtt.bambu-lab.com'].includes(printer.print_host) || !printer.printhost_apikey)
    throw new Error('Sign in to a global Bambu Cloud account in printer settings.');
  printer = { ...printer };
  const design = await accountJson(printer, `/v1/design-service/design/${designId}`, signal);
  const id = String(design.defaultInstanceId || design.instances?.find((i: any) => i?.isDefault)?.id || design.instances?.[0]?.id || '');
  if (!/^[1-9]\d*$/.test(id)) throw new Error('No printable profile available.');
  const result = await accountJson(printer, `/v1/design-service/instance/${id}/f3mf?type=download`, signal);
  let url: URL;
  try { url = new URL(result.url); } catch { throw new Error('Invalid download response.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
    !['makerworld.bblmw.com', 'model-file.bambulab.com'].includes(url.hostname)) throw new Error('Unsupported download host.');
  signal?.throwIfAborted();
  return url.href;
}

export async function makerWorldFile(
  printer: PhysicalPrinter,
  designId: string,
  signal?: AbortSignal,
  onProgress?: (percent: number | undefined) => void,
): Promise<File> {
  const url = await makerWorldDownload(printer, designId, signal);
  onProgress?.(undefined);
  const transferSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(65_000)]) : AbortSignal.timeout(65_000);
  // The app server gets the file from the CDN and sends no cookies there. It needs this site's own: a test site asks for the tester session.
  const response = await gatewayFetch(bambuCloudApiUrl(printer, '/v1/design-service/model-bytes'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }),
    signal: transferSignal,
    cache: 'no-store', redirect: 'error', credentials: 'same-origin'
  });
  if (!response.ok || !response.body) throw new Error(`Model transfer failed (${response.status}).`);

  const total = response.headers.has('content-encoding') ? 0 : Number(response.headers.get('content-length'));
  const limit = 100 * 1024 * 1024;
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let bytes = 0;
  let reported = 0;
  try {
    if (total > limit) throw new Error('Model exceeds size limit.');
    if (total > 0) onProgress?.(0);
    for (;;) {
      const { value, done } = await reader.read();
      transferSignal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('Model exceeds size limit.');
      chunks.push(value as BlobPart);
      if (total > 0) {
        const percent = Math.min(100, Math.floor(bytes * 100 / total));
        if (percent !== reported) {
          reported = percent;
          onProgress?.(percent);
        }
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  const file = new File(chunks, `MakerWorld-${designId}.3mf`, { type: 'model/3mf' });
  const magic = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (magic.join(',') !== '80,75,3,4') throw new Error('Invalid 3MF download.');
  return file;
}

export class BambuCloudApi implements PrinterApi {
  constructor(private printer: PhysicalPrinter) {}

  connect(onState: (state: PrinterState) => void, onError: (error: Error) => void, _options?: ConnectOptions): () => void {
    let closed = false;
    let ws: WebSocket | undefined;
    let report: Record<string, any> = {};
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    let live = false;
    const silence = watchSilence(
      () => ws?.send(JSON.stringify({ type: 'publish', payload: { pushing: { sequence_id: '0', command: 'pushall' } } })),
      () => {
        onError(new Error(translate('The printer is not responding. Controls are off until it answers.')));
        ws?.close();
      }
    );

    const tryConnect = () => {
      if (closed) return;
      live = false;
      try {
        const username = this.printer.printhost_user;
        const token = this.printer.printhost_apikey;
        const serial = this.printer.serial;

        if (!username || !token || !serial) {
          throw new Error('Cloud credentials (username, token) and printer serial are required.');
        }

        const brokerUrl = bambuCloudMqttUrl(this.printer, this.printer.print_host || 'us.mqtt.bambulab.com');
        report = {};
        const socket = new WebSocket(brokerUrl);
        ws = socket;
        handshakeTimer = setTimeout(() => {
          if (closed || ws !== socket) return;
          onError(new Error('Cloud MQTT did not answer in time.'));
          socket.close();
        }, 12_000);

        ws.onopen = () => {
          if (closed || ws !== socket) {
            socket.close();
            return;
          }
          socket.send(JSON.stringify({ type: 'connect', serial, username, token }));
        };

        ws.onmessage = (event) => {
          if (closed || ws !== socket) return;
          try {
            const msg = JSON.parse(event.data);
            if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
            if (msg.type === 'error') {
              onError(new Error(msg.message));
            } else if (msg.type === 'connected') {
              clearTimeout(handshakeTimer);
              // send get_version
              ws?.send(JSON.stringify({ type: 'publish', payload: { info: { sequence_id: '0', command: 'get_version' } } }));
              ws?.send(JSON.stringify({ type: 'publish', payload: { pushing: { sequence_id: '0', command: 'pushall' } } }));
            } else if (msg.type === 'report') {
              const update = bambuStatus(msg.payload);
              if (!update) return;
              report = mergeBambuReport(report, update);
              const state = deriveBambuState(report);
              // The first reading needs a run state or a temperature.
              if (!live && typeof report.gcode_state !== 'string' && state.heaters.length === 0) return;
              live = true;
              onState(state);
              if (!closed) silence.heard();
            }
          } catch {
            // ignore malformed reports
          }
        };

        ws.onclose = () => {
          if (ws !== socket) return;
          clearTimeout(handshakeTimer);
          silence.stop();
          if (!closed) {
            onError(new Error('Cloud MQTT disconnected. Reconnecting...'));
            clearTimeout(reconnectTimer);
            if (!closed) reconnectTimer = setTimeout(tryConnect, 3000);
          }
        };
        ws.onerror = () => {
          if (!closed && ws === socket) onError(new Error('Could not connect to cloud MQTT.'));
        };

      } catch (err) {
        if (!closed) onError(err instanceof Error ? err : new Error(String(err)));
      }
    };

    void fetchGatewayStatus().then(gateway => {
      if (closed) return;
      // The browser cannot tell a missing relay from a lost connection, so it would try the socket forever.
      if (gateway?.bambuMonitoring === false) onError(Object.assign(new Error(translate(BAMBU_ACCOUNT_ONLY)), { retry: false }));
      else tryConnect();
    });

    return () => {
      closed = true;
      clearTimeout(reconnectTimer);
      clearTimeout(handshakeTimer);
      silence.stop();
      ws?.close();
    };
  }

  async test(): Promise<string> {
    const token = this.printer.printhost_apikey;
    const serial = this.printer.serial;

    if (!token || !serial) {
      throw new Error('Missing credentials or serial number for Bambu Cloud.');
    }

    try {
      const data = await accountJson(this.printer, '/v1/iot-service/api/user/bind');
      const device = Array.isArray(data.devices) ? data.devices.find((d: any) => d?.dev_id === serial) : undefined;
      if (!device) {
        throw new Error('Device not found or not bound to this account.');
      }
      return `Signed in to Bambu Cloud (read-only). ${device.name || device.dev_id} belongs to this account.`;
    } catch (e) {
      throw new Error(`Cloud test failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async upload(_options: UploadOptions): Promise<void> {
    throw new Error('Cloud print is currently unsupported and read-only.');
  }
}
