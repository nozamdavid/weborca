import type { PhysicalPrinter } from './types';
import { fetchBambuCloudSession } from './bambuCloud';
import { gatewayFetch } from './gatewayFetch';
import { fetchCrealityCloudDevices, type CrealityCloudDevice } from './crealityCloud';
import { refreshPrusaConnectToken, type PrusaConnectPrinter, type PrusaConnectTokens, type PrusaConnectUser } from './prusaConnect';
import { cloudScope, rejectSignIn, withSignIn } from './connectionStore';
import { readSnapmakerSession, type SnapmakerSession } from './snapmakerCloud';

/** The sign-in a form can start with: its own, else the one of another printer of the account. */
export function savedCloudSession(draft: PhysicalPrinter, saved: PhysicalPrinter[]): PhysicalPrinter | undefined {
  const matches = (p: PhysicalPrinter) => cloudScope(p) === cloudScope(draft) && !!p.printhost_apikey &&
    (p.host_type !== 'creality-cloud' || !!p.printhost_user) &&
    (!draft.cloud_account || p.cloud_account === draft.cloud_account);
  if (matches(draft)) return draft;
  const candidates = saved.filter(matches);
  return candidates.find(p => p.id === draft.id) ?? candidates.sort((a, b) => a.id.localeCompare(b.id))[0];
}

export interface PrusaSession { tokens: PrusaConnectTokens; user: PrusaConnectUser; printers: PrusaConnectPrinter[] }
export type CloudSession = { provider: 'prusaconnect'; data: PrusaSession; credentials: PhysicalPrinter } |
  { provider: 'snapmaker-cloud'; data: SnapmakerSession; credentials: PhysicalPrinter } |
  { provider: 'bambu-cloud'; data: Awaited<ReturnType<typeof fetchBambuCloudSession>>; credentials: PhysicalPrinter } |
  { provider: 'creality-cloud'; data: CrealityCloudDevice[]; credentials: PhysicalPrinter };

/** Whether the cloud refused the sign-in itself. A 403 says that the account lacks a permission. */
export function rejectedCloudSession(error: unknown): boolean {
  return (error as { status?: number })?.status === 401;
}

/** Only fixed account/device endpoints; callers discard results after scope changes. */
export async function validateCloudSession(source: PhysicalPrinter, signal: AbortSignal): Promise<CloudSession> {
  signal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  // The sign-in to check may be new. Without an id it is not exchanged for the one saved for this printer.
  const credentials = { ...source, id: '' };
  if (source.host_type === 'snapmaker-cloud') {
    const data = await readSnapmakerSession(credentials, signal);
    return { provider: 'snapmaker-cloud', data, credentials: { ...credentials, id: source.id } };
  }
  if (source.host_type === 'bambu-cloud') {
    // This gateway's account API has no region selector. Never send China tokens to its global route.
    if (source.print_host !== 'us.mqtt.bambulab.com' && source.print_host !== 'mqtt.bambu-lab.com')
      throw Object.assign(new Error('Saved session validation is unavailable for this Bambu region.'), { code: 'unsupported-region' });
    const data = await fetchBambuCloudSession(credentials, signal);
    signal.throwIfAborted();
    return { provider: 'bambu-cloud', data, credentials: { ...source, printhost_user: data.username,
      printhost_apikey: data.token, cloud_refresh_token: data.refreshToken } };
  }
  if (source.host_type === 'creality-cloud') {
    const devices: CrealityCloudDevice[] = [];
    let total = 0;
    for (let page = 1; page <= 20; page++) {
      const { list, totalCount } = await fetchCrealityCloudDevices({ ...source, use_gateway: true }, page, 50, signal)
        .catch(error => { if (error.status === 401) rejectSignIn(source); throw error; });
      signal.throwIfAborted();
      if (!Number.isSafeInteger(totalCount) || totalCount < 0 || totalCount > 1000)
        throw new Error('Cloud device list exceeds the validation limit.');
      total = Math.max(total, totalCount);
      devices.push(...list);
      if (page * 50 >= total) return { provider: 'creality-cloud', data: devices, credentials: source };
    }
    throw new Error('Cloud device list is incomplete; try again.');
  }
  if (source.host_type !== 'prusaconnect') throw new Error('Unsupported cloud provider.');
  const read = (path: string): Promise<any> => withSignIn(credentials, async () => {
    const response = await gatewayFetch(`/_printer/prusa-connect${path}`, { signal, headers: { Authorization: `Bearer ${credentials.printhost_apikey}` } });
    if (!response.ok) throw Object.assign(new Error('Session validation failed.'), { status: response.status });
    return response.json();
  }, refreshPrusaConnectToken);
  try {
    const { user } = await read('/app/login');
    const { printers } = await read('/app/printers');
    signal.throwIfAborted();
    if (!user || !Array.isArray(printers)) throw new Error('Invalid cloud response.');
    return { provider: 'prusaconnect', data: {
      tokens: { access_token: credentials.printhost_apikey!, refresh_token: credentials.cloud_refresh_token ?? '' },
      user: { ...user, name: `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() || user.public_name || 'Prusa User' }, printers },
      credentials: { ...credentials, id: source.id } };
  } catch (error) {
    if (rejectedCloudSession(error)) rejectSignIn(credentials);
    throw error;
  }
}

export function applyCloudSession(draft: PhysicalPrinter, session: CloudSession): PhysicalPrinter {
  const source = session.credentials;
  const sameConnection = source.id === draft.id;
  const serial = draft.serial ?? (sameConnection ? source.serial : undefined);
  const deviceId = draft.cloud_device_id ?? (sameConnection ? source.cloud_device_id : undefined);
  const prusaPrinter = session.provider === 'prusaconnect' ? session.data.printers.find(p => p.uuid === deviceId) : undefined;
  return { ...draft, printhost_apikey: source.printhost_apikey, printhost_user: source.printhost_user,
    cloud_refresh_token: source.cloud_refresh_token, cloud_account: source.cloud_account,
    ...(session.provider === 'snapmaker-cloud' ? { cloud_device_id: session.data.devices.find(p => p.deviceId === deviceId)?.deviceId,
      serial: session.data.devices.find(p => p.deviceId === deviceId)?.sn } : {}),
    ...(session.provider === 'bambu-cloud' ? { serial: session.data.devices.some(p => p.dev_id === serial) ? serial : '' } : {}),
    ...(session.provider === 'prusaconnect' ? { cloud_device_id: prusaPrinter?.uuid,
      serial: prusaPrinter?.name, cloud_team_id: prusaPrinter ? String(prusaPrinter.team_id ?? source.cloud_team_id ?? session.data.user.default_team_id ?? 0) : undefined } : {}),
    ...(session.provider === 'creality-cloud' ? session.data.some(p => p.tbId === deviceId && p.dn === serial)
      ? { serial, cloud_device_id: deviceId } : { cloud_device_id: undefined, serial: undefined } : {}) };
}
