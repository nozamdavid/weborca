/**
 * Rules of the printer gateway (wasm/app/printerGateway.ts), kept free of I/O so they can be unit-tested:
 * which targets may be reached, what read-only mode lets through, and Digest authentication.
 * Only erasable TypeScript syntax is used so Node can run this file directly.
 */
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';

export interface GatewayConfig {
  /** `private`: private, loopback, link-local and tailnet addresses only. Otherwise a comma list of host names or IPs. Unset: gateway off. */
  proxy?: string;
  /** Only allow requests that cannot change anything on the printer. */
  readOnly?: boolean;
  /** Explicitly allow plain Moonraker G-code uploads while keeping read-only command filters. */
  allowUpload?: boolean;
  /** Maximum multipart upload bytes, including framing. */
  uploadMaxBytes?: number;
  /** Comma list of cloud services (keys of CLOUD_SERVICES) to enable (dedicated bridges or restricted HTTPS hosts). */
  cloud?: string;
  /** Extra names the LAN gateway may be opened under. A leading dot includes subdomains. */
  hosts?: string[];
}

/** Cloud printer services the gateway can be told to reach, with the only hosts each one may use. */
export const CLOUD_SERVICES: Record<string, string[]> = {
  'prusa-connect': ['connect.prusa3d.com'],
  // Dedicated cloud bridges must not open the generic HTTP proxy.
  'bambu-cloud': [],
  'creality-cloud': [],
  'snapmaker-cloud': [],
  'orca-cloud': []
};

export function cloudHosts(config: GatewayConfig): Set<string> {
  const hosts = new Set<string>();
  for (const id of (config.cloud ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    for (const host of CLOUD_SERVICES[id] ?? []) hosts.add(host);
  }
  return hosts;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  return {
    proxy: env.ORCA_PRINTER_PROXY?.trim() || undefined,
    readOnly: env.ORCA_PRINTER_PROXY_READONLY === '1',
    allowUpload: env.ORCA_PRINTER_PROXY_ALLOW_UPLOAD === '1',
    uploadMaxBytes: env.ORCA_PRINTER_PROXY_UPLOAD_MAX_BYTES === undefined ? 1024 ** 3
      : /^[1-9]\d*$/.test(env.ORCA_PRINTER_PROXY_UPLOAD_MAX_BYTES) ? Number(env.ORCA_PRINTER_PROXY_UPLOAD_MAX_BYTES) : NaN,
    cloud: env.ORCA_PRINTER_CLOUD?.trim() || undefined,
    hosts: [hostOf(env.ORCA_PUBLIC_ORIGIN), ...(env.ORCA_GATEWAY_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase())].filter(Boolean)
  };
}

/** The host name or address in a URL, without brackets or port; empty when there is none. */
function hostOf(url = ''): string {
  try { return new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { return ''; }
}

export class GatewayError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The configured upload limit, checked against the length the request announces. */
export function uploadLimit(config: GatewayConfig, headers: IncomingHttpHeaders): number {
  const limit = config.uploadMaxBytes ?? 1024 ** 3;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8 * 1024 ** 3) {
    throw new GatewayError(503, 'Upload byte limit must be an integer from 1 to 8589934592.');
  }
  const declared = headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    throw new GatewayError(413, 'Upload exceeds the configured byte limit.');
  }
  return limit;
}

/**
 * Whether a request announces a body. Node writes the body of a relayed GET upstream without framing, where a
 * shared connection reads it as the start of the next visitor's request, so gateways refuse such a GET.
 * Older Node versions hide headers after the first 1000 or so, so only relay a body when this is true.
 */
export function announcesBody(headers: IncomingHttpHeaders): boolean {
  return headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) > 0;
}

/** Names no public website can own: single labels and the suffixes kept for local networks. */
const LOCAL_NAME = /^[^.]+$|\.(?:localhost|local|lan|home\.arpa|internal)$/;

/**
 * Refuses a LAN gateway request that neither this app nor a script sent.
 *
 * The Host must be an address, a local name or an approved one. Otherwise a website could point its own name at this
 * server (DNS rebinding) and pass as the app.
 *
 * Browsers name the website behind a request in Origin, Referer or Sec-Fetch-Site, but another website's image over
 * plain http can arrive with none of them. So at least one must name this app, and none another website. Scripts send
 * X-Orca-Gateway instead: a website cannot add it without a CORS preflight, which this check refuses.
 */
export function checkCaller({ headers }: IncomingMessage, approved: string[]): void {
  const { host: hostPort = '', origin, 'sec-fetch-site': site } = headers;
  const host = /[/?#@\\]/.test(hostPort) ? '' : hostOf(`http://${hostPort}`);
  const names = approved.map((name) => name.trim().toLowerCase());
  if (!host || (!isIP(host) && !LOCAL_NAME.test(host) && !names.some((name) => host === name || (name.startsWith('.') && `.${host}`.endsWith(name))))) {
    throw new GatewayError(403, `The printer gateway does not answer to the name "${hostPort}". Add it to ORCA_GATEWAY_HOSTS on the server.`);
  }
  // A proxy may add https. Each form drops the default port of its own scheme, as Origin and Referer do.
  const own = ['http', 'https'].map((scheme) => new URL(`${scheme}://${hostPort}`).origin);
  const proofs: boolean[] = [];
  if (origin !== undefined) proofs.push(own.includes(origin));
  // Privacy tools empty the Referer or cut it down to the site.
  const { referer } = headers;
  if (referer) proofs.push(own.some((app) => `${referer}/`.startsWith(`${app}/`)));
  // 'none' is an address opened directly, which may be a link in a mail. It proves nothing either way.
  if (site !== undefined && site !== 'none') proofs.push(site === 'same-origin');
  if (headers['x-orca-gateway'] === '1') proofs.push(true);
  if (proofs.length === 0 || proofs.includes(false)) {
    throw new GatewayError(403, 'The printer gateway only serves this app. A proxy in front of it must keep the Host header. A script must send the header "X-Orca-Gateway: 1".');
  }
}

const PRIVATE_RANGES = new BlockList();
for (const [network, prefix] of [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10], // CGNAT, used by tailnets
  ['127.0.0.0', 8],
  ['169.254.0.0', 16]
] as const) {
  PRIVATE_RANGES.addSubnet(network, prefix, 'ipv4');
}
PRIVATE_RANGES.addAddress('::1', 'ipv6');
PRIVATE_RANGES.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_RANGES.addSubnet('fe80::', 10, 'ipv6');

/** IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are checked as the IPv4 address they carry. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPrivateAddress(mapped[1]);
  return PRIVATE_RANGES.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export interface Target {
  /** The name or address the client asked for, also used as the Host header. */
  hostPort: string;
  host: string;
  port: number;
  /** The address that passed the check. Connect to this one, never resolve the name again (DNS rebinding). */
  address: string;
}

export type Resolver = (host: string) => Promise<string[]>;

const systemResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

export const GATEWAY_OFF_MESSAGE =
  'The printer gateway is off. Start the app server with ORCA_PRINTER_PROXY=private (or a comma list of printer hosts) to enable it.';

export async function resolveTarget(
  hostPort: string,
  defaultPort: number,
  config: GatewayConfig,
  resolver: Resolver = systemResolver
): Promise<Target> {
  const cloud = cloudHosts(config);
  if (!config.proxy && cloud.size === 0) throw new GatewayError(403, GATEWAY_OFF_MESSAGE);

  let url: URL;
  try {
    url = new URL(`http://${hostPort}`);
  } catch {
    throw new GatewayError(400, `Invalid printer address: ${hostPort}`);
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || !url.hostname) {
    throw new GatewayError(400, `Invalid printer address: ${hostPort}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port ? Number(url.port) : defaultPort;

  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await resolver(host);
    } catch {
      throw new GatewayError(502, `Cannot resolve ${host}`);
    }
    if (addresses.length === 0) throw new GatewayError(502, `Cannot resolve ${host}`);
  }

  // A listed cloud service is reached by name over https only, so a credential never travels in the clear.
  if (!isIP(host) && cloud.has(host.toLowerCase())) {
    if (port !== 443) throw new GatewayError(403, `Target not allowed: ${host} may only be reached over https.`);
  } else if (!config.proxy) {
    throw new GatewayError(403, `Target not allowed: ${host} is not an enabled cloud service.`);
  } else if (config.proxy === 'private') {
    if (!addresses.every(isPrivateAddress)) {
      throw new GatewayError(403, `Target not allowed: ${host} is not on a private network.`);
    }
  } else {
    const allowed = config.proxy.split(',').map((s) => s.trim().toLowerCase());
    if (!allowed.includes(host.toLowerCase())) {
      throw new GatewayError(403, `Target not allowed: ${host} is not in ORCA_PRINTER_PROXY.`);
    }
  }
  return { hostPort, host, port, address: addresses[0] };
}

// ---------------------------------------------------------------------------------------------
// Read-only mode
// ---------------------------------------------------------------------------------------------

/** Path segments of Moonraker API calls that change the printer. */
const MUTATING_SEGMENTS = new Set([
  'script', 'emergency_stop', 'restart', 'firmware_restart', 'reboot', 'shutdown', 'services',
  'start', 'pause', 'resume', 'cancel', 'move', 'copy', 'upload',
  'delete', 'delete_file', 'delete_directory'
]);

/**
 * HTTP in read-only mode: only GET/HEAD/OPTIONS (plus Flashforge POST /detail),
 * and not the API paths that would act on a GET.
 * Decode encoded separators and nested escaping, then inspect every segment.
 * Check even segments followed by '..': upstream routers may normalize them
 * differently. Decoded query/fragment characters must not hide a path suffix.
 */
export function httpAllowedInReadOnly(method: string, path: string): boolean {
  const methodUpper = method.toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS', 'POST'].includes(methodUpper)) return false;

  let decoded = path.split(/[?#]/)[0];
  try {
    for (let pass = 0; pass < 8; ++pass) {
      decoded = decodeURIComponent(decoded);
      // A decoded literal percent in a filename is safe to inspect as-is.
      if (!/%[0-9a-f]{2}/i.test(decoded)) break;
    }
  } catch {
    return false;
  }
  // Refuse paths requiring more decoding than the bounded inspection permits.
  if (/%[0-9a-f]{2}/i.test(decoded)) return false;

  const normalizedPath = decoded.replace(/\\+/g, '/');

  if (methodUpper === 'POST') {
    return normalizedPath.replace(/^\/+/, '') === 'detail';
  }

  const segments = normalizedPath.split('/').filter(Boolean).map((s) => s.toLowerCase());
  return !segments.some((s) => MUTATING_SEGMENTS.has(s) || (s.startsWith('delete') && !s.includes('.')));
}

/** Moonraker JSON-RPC methods that only read. */
export const READ_ONLY_RPC_METHODS = new Set([
  'server.info', 'server.config', 'server.connection.identify', 'server.websocket.id',
  'printer.info', 'printer.objects.list', 'printer.objects.query', 'printer.objects.subscribe',
  'printer.query_endstops.status', 'printer.gcode.help',
  'server.files.list', 'server.files.metadata', 'server.files.get_directory', 'server.files.roots',
  'server.history.list', 'server.history.get_job', 'server.history.totals',
  'server.webcams.list', 'server.database.list', 'server.database.get_item',
  'server.job_queue.status', 'server.temperature_store', 'server.gcode_store',
  'server.spoolman.get_spool_id',
  'machine.system_info', 'machine.proc_stats', 'machine.update.status'
]);

export interface RpcVerdict {
  forward: boolean;
  /** JSON-RPC error replies for the refused requests, to send back to the client. */
  replies: string[];
}

/** Checks one websocket frame sent by the client. Anything that is not clearly a read-only request is refused. */
export function checkRpcFrame(text: string): RpcVerdict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { forward: false, replies: [] };
  }
  const requests = Array.isArray(parsed) ? parsed : [parsed];
  if (requests.length === 0) return { forward: false, replies: [] };

  const replies: string[] = [];
  for (const request of requests) {
    const method = request && typeof request === 'object' ? (request as { method?: unknown }).method : undefined;
    if (typeof method === 'string' && READ_ONLY_RPC_METHODS.has(method)) continue;
    // Spoolman's proxy can also write; allow only a single-spool metadata read.
    if (method === 'server.spoolman.proxy') {
      const params = (request as { params?: Record<string, unknown> }).params;
      if (params && params.request_method === 'GET' && typeof params.path === 'string' && /^\/v1\/spool\/[1-9]\d*$/.test(params.path) &&
          Object.keys(params).every(key => ['request_method', 'path', 'use_v2_response'].includes(key))) continue;
    }
    const id = request && typeof request === 'object' ? ((request as { id?: unknown }).id ?? null) : null;
    replies.push(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32601, message: 'Refused by the printer gateway in read-only mode' },
      id
    }));
  }
  return { forward: replies.length === 0, replies };
}

/** Bambu MQTT requests that only ask the printer to report. */
export function bambuRequestAllowedInReadOnly(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const keys = Object.keys(payload);
  if (keys.length !== 1) return false;
  const body = (payload as Record<string, unknown>)[keys[0]];
  const command = body && typeof body === 'object' ? (body as { command?: unknown }).command : undefined;
  return (keys[0] === 'info' && command === 'get_version') || (keys[0] === 'pushing' && command === 'pushall');
}

/** Regular expression matching safe single G-code command lines. */
const SAFE_GCODE_LINE = /^(?:G28(?:\s+[XYZ]+)*|G[01](?:\s+[XYZEF]-?\d+(?:\.\d+)?)*|G9[01]|M83|M10[4679](?:\s+[A-Z]-?\d+(?:\.\d+)?)*|M14[01](?:\s+[A-Z]-?\d+(?:\.\d+)?)*|M190(?:\s+[A-Z]-?\d+(?:\.\d+)?)*|M22[01](?:\s+[A-Z]-?\d+(?:\.\d+)?)*|SET_HEATER_TEMPERATURE\s+HEATER=\w+\s+TARGET=\d+(?:\.\d+)?)\s*$/i;

/** Returns true if a multiline G-code script contains only known safe commands. */
export function isSafeGcode(gcode: string): boolean {
  if (typeof gcode !== 'string') return false;
  const lines = gcode.split('\n').map((l) => l.replace(/;.*$/, '').trim()).filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every((line) => SAFE_GCODE_LINE.test(line));
}

/** Bambu MQTT requests allowed in read-write gateway mode: report requests plus safe printer controls. */
export function bambuRequestAllowed(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const keys = Object.keys(payload);
  if (keys.length !== 1) return false;
  const key = keys[0];
  const body = (payload as Record<string, unknown>)[key];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const command = (body as { command?: unknown }).command;
  if (typeof command !== 'string') return false;

  if (key === 'info') return command === 'get_version';
  if (key === 'pushing') return command === 'pushall';
  if (key === 'print') {
    if (command === 'pause' || command === 'resume' || command === 'stop') return true;
    if (command === 'print_speed') {
      const param = (body as { param?: unknown }).param;
      return param === '1' || param === '2' || param === '3' || param === '4' || param === 1 || param === 2 || param === 3 || param === 4;
    }
    if (command === 'gcode_file') {
      const param = (body as { param?: unknown }).param;
      return typeof param === 'string' && /^\/sdcard\/[\w .()+-]+\.(gcode|3mf)$/i.test(param);
    }
    if (command === 'gcode_line') {
      const param = (body as { param?: unknown }).param;
      return typeof param === 'string' && isSafeGcode(param);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// HTTP Digest authentication (PrusaLink's default), RFC 7616 with MD5 and qop=auth
// ---------------------------------------------------------------------------------------------

export interface DigestChallenge {
  realm: string;
  nonce: string;
  opaque?: string;
  qop?: string;
  algorithm?: string;
}

export function parseDigestChallenge(header: string | undefined): DigestChallenge | undefined {
  if (!header || !/^\s*digest\s/i.test(header)) return undefined;
  const fields: Record<string, string> = {};
  for (const m of header.replace(/^\s*digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) {
    fields[m[1].toLowerCase()] = m[2] ?? m[3];
  }
  if (!fields.realm || !fields.nonce) return undefined;
  return { realm: fields.realm, nonce: fields.nonce, opaque: fields.opaque, qop: fields.qop, algorithm: fields.algorithm };
}

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

export function digestAuthorization(
  challenge: DigestChallenge,
  user: string,
  password: string,
  method: string,
  uri: string,
  nonceCount: number,
  cnonce: string = randomBytes(8).toString('hex')
): string {
  const nc = nonceCount.toString(16).padStart(8, '0');
  const ha1 = md5(`${user}:${challenge.realm}:${password}`);
  const ha2 = md5(`${method.toUpperCase()}:${uri}`);
  const useQop = challenge.qop?.split(',').map((q) => q.trim()).includes('auth');
  const response = useQop
    ? md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`)
    : md5(`${ha1}:${challenge.nonce}:${ha2}`);
  const parts = [
    `username="${user}"`, `realm="${challenge.realm}"`, `nonce="${challenge.nonce}"`, `uri="${uri}"`, `response="${response}"`
  ];
  if (useQop) parts.push('qop=auth', `nc=${nc}`, `cnonce="${cnonce}"`);
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`);
  return `Digest ${parts.join(', ')}`;
}
