export const CATALOG_ENDPOINT = (import.meta.env?.VITE_MODEL_CATALOG_API_URL || 'https://models.noz.am').replace(/\/$/, '');

let configuredEndpoint: string | undefined;
let appConfigResolved = false;
let appConfigEndpoint: string | undefined;
let appConfigEndpointPromise: Promise<string | undefined> | undefined;

function validCatalogEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\/$/, '');
  if (trimmed === '/catalog-api') return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
      return parsed.href.replace(/\/$/, '');
    }
  } catch { /* Ignore invalid runtime config values. */ }
  return undefined;
}

export function configureCatalogEndpoint(url?: string): void {
  configuredEndpoint = url ? url.replace(/\/$/, '') : undefined;
  appConfigResolved = false;
  appConfigEndpoint = undefined;
  appConfigEndpointPromise = undefined;
}

function resolveCatalogEndpointSync(): string | undefined {
  if (configuredEndpoint) return configuredEndpoint;
  if (import.meta.env?.VITE_MODEL_CATALOG_API_URL) return CATALOG_ENDPOINT;
  const loc = globalThis.location;
  const hostname = loc?.hostname;
  const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  if (import.meta.env?.DEV && isLoopback) return '/catalog-api';
  if (typeof loc?.origin === 'string' && loc.origin !== 'null') {
    return appConfigResolved ? (appConfigEndpoint || CATALOG_ENDPOINT) : undefined;
  }
  return CATALOG_ENDPOINT;
}

export async function resolveCatalogEndpoint(): Promise<string> {
  const sync = resolveCatalogEndpointSync();
  if (sync) return sync;
  const loc = globalThis.location;
  if (!appConfigEndpointPromise) {
    appConfigEndpointPromise = fetch(new URL('/app-config.json', loc.origin).href, { credentials: 'same-origin' })
      .then(async res => {
        if (!res.ok) return undefined;
        const body = await res.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
        return validCatalogEndpoint((body as RecordValue).modelCatalogApiUrl);
      })
      .catch(() => undefined)
      .then(value => {
        appConfigEndpoint = value;
        appConfigResolved = true;
        return value;
      });
  }
  return (await appConfigEndpointPromise) || CATALOG_ENDPOINT;
}

export function sanitizeSearchQuery(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const tokens = raw
    .trim()
    .split(/[\s,;]+/)
    .map(token => token.replace(/["'()*]/g, ''))
    .filter(token => /[\p{L}\p{N}]/u.test(token))
    .slice(0, 12);
  return tokens.length > 0 ? tokens.join(' ') : undefined;
}

export function directThumbnail(relay?: string): string | undefined {
  const ua = globalThis.navigator?.userAgent || '';
  const chrome = ua.match(/(?:Chrome|Chromium)\/(\d+)/);
  const credentiallessBuild = typeof __ORCA_VITE_COEP__ === 'string' && __ORCA_VITE_COEP__ === 'credentialless';
  if (!credentiallessBuild || !chrome || Number(chrome[1]) < 110 || /EdgiOS|CriOS|Firefox|; wv\)/.test(ua) || !globalThis.crossOriginIsolated || !relay?.startsWith('/_model-thumbnail/v300?url=')) return;
  try {
    if ([...new URL(relay, 'https://localhost').searchParams.keys()].join() !== 'url') return;
    const url = new URL(new URL(relay, 'https://localhost').searchParams.get('url')!);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return;
    if (url.hostname === 'makerworld.bblmw.com') {
      if (!/^\/makerworld\/model\/[A-Za-z0-9_-]+\/design\/[A-Za-z0-9_-]+\.(png|jpe?g|jfif|gif|webp)$/i.test(url.pathname)) return;
      if (/\.jfif$/i.test(url.pathname)) return;
      return url.href + '?x-oss-process=image/resize,m_lfit,w_300,h_300/format,webp';
    }
    if (url.hostname === 'media.printables.com' &&
        /^\/media\/prints\/.+\.(png|jpe?g|jfif|gif|webp)$/i.test(url.pathname) &&
        !url.pathname.split('/').includes('..')) {
      return url.href;
    }
  } catch { return; }
}

export type CatalogSource = 'makerworld' | 'printables';

export interface Model {
  id: string; key: string; title: string; source: CatalogSource; url: string; thumbnail?: string;
  imageUrl?: string; thumbnailWidth?: number; thumbnailHeight?: number;
  fileFormats: string[]; estimatedFileFormats: string[]; author: string; license?: string;
  tags: string[];
  category?: string; subcategory?: string; likes: number; downloads: number;
  uploadedAt?: string; sourceUpdatedAt?: string; description?: string; descriptionHtml?: string;
  categoryPath?: string[]; observedAt?: string;
  filesCount?: number; makesCount?: number; remixCount?: number; commentCount?: number;
  ratingAvg?: number; ratingCount?: number;
  searchText: string;
}

export function modelKey(model: Pick<Model, 'source' | 'id'>): string {
  return `${model.source}:${model.id}`;
}

export interface CatalogQuery {
  q?: string; source?: 'all' | 'makerworld' | 'printables'; formats?: string[]; category?: string; subcategory?: string; author?: string; license?: string;
  minLikes?: number; maxLikes?: number; minDownloads?: number; maxDownloads?: number;
  uploadedAfter?: string; uploadedBefore?: string; hasThumbnail?: boolean;
  sort?: 'relevance' | 'newest' | 'oldest' | 'likes' | 'downloads'; page?: number; pageSize?: number;
}
export interface CatalogPage { total: number; page: number; pageSize: number; pages: number; items: Model[] }

function abortError(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

interface SharedFlight<T> {
  controller: AbortController;
  subscribers: number;
  promise: Promise<T>;
  onCancel?: () => void;
}

function subscribeShared<T>(entry: SharedFlight<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  entry.subscribers += 1;
  if (!signal) return entry.promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      entry.subscribers -= 1;
      if (entry.subscribers <= 0) {
        entry.onCancel?.();
        entry.controller.abort();
      }
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** Loaded pages and filter choices are read again after this long. */
export const CATALOG_TTL_MS = 5 * 60_000;

// Share in-flight requests when a prefetched page becomes the foreground page.
export function createCatalogPageLoader() {
  const cached = new Map<string, { page: CatalogPage; at: number }>();
  const pending = new Map<string, SharedFlight<CatalogPage>>();
  const keyFor = (query: CatalogQuery) => JSON.stringify(Object.entries(query).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)));
  const fresh = (key: string) => {
    const hit = cached.get(key);
    return hit && Date.now() - hit.at < CATALOG_TTL_MS ? hit : undefined;
  };
  const load = (query: CatalogQuery, signal?: AbortSignal): Promise<CatalogPage> => {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const key = keyFor(query);
    const hit = fresh(key);
    if (hit) {
      cached.delete(key);
      cached.set(key, hit);
      return Promise.resolve(hit.page);
    }
    let entry = pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      const flight: SharedFlight<CatalogPage> = {
        controller,
        subscribers: 0,
        promise: undefined as unknown as Promise<CatalogPage>,
        onCancel: () => {
          if (pending.get(key) === flight) pending.delete(key);
        },
      };
      flight.promise = fetchModels(query, controller.signal).then(page => {
        if (pending.get(key) === flight) {
          cached.delete(key);
          cached.set(key, { page, at: Date.now() });
          if (cached.size > 8) cached.delete(cached.keys().next().value!);
        }
        return page;
      }).finally(() => {
        if (pending.get(key) === flight) pending.delete(key);
      });
      void flight.promise.catch(() => {});
      pending.set(key, flight);
      entry = flight;
    }
    return subscribeShared(entry, signal);
  };
  return Object.assign(load, {
    hasRequest(query: CatalogQuery) {
      const key = keyFor(query);
      return !!fresh(key) || pending.has(key);
    },
    clear() {
      cached.clear();
      for (const entry of pending.values()) entry.controller.abort();
      pending.clear();
    },
  });
}

export function preloadModelThumbnails(models: Model[]) {
  for (const model of models.slice(0, 10)) {
    if (!model.thumbnail) continue;
    const image = new Image();
    const relay = model.thumbnail;
    const direct = directThumbnail(relay);
    image.referrerPolicy = 'no-referrer';
    const fallback = () => {
      if (direct && image.src === direct) image.src = relay;
    };
    image.onerror = fallback;
    image.onload = () => { if (direct?.includes('x-oss-process=') && (image.naturalWidth > 300 || image.naturalHeight > 300)) fallback(); };
    image.src = direct || relay;
  }
}

export interface CatalogCount { name: string; count: number }
export interface CatalogDateRange { oldest?: string; newest?: string }
export interface CatalogFacetGroup {
  models: number;
  dates?: CatalogDateRange;
  formats: CatalogCount[];
  categories: CatalogCount[];
  authors: CatalogCount[];
  licenses: CatalogCount[];
}
export interface CatalogStats extends CatalogFacetGroup {
  printables?: CatalogFacetGroup;
}
export interface CatalogHealth {
  ok: boolean;
  models: number;
  sources: { makerworld: number; printables: number };
  version: string;
}

export class CatalogError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'CatalogError';
  }
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog response');
  return value as RecordValue;
}
const string = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid catalog response');
  return value;
}
function optionalCount(value: unknown): number {
  if (value === undefined || value === null) return 0;
  return number(value);
}
function optionalInt(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function optionalFloat(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function trustedUrl(value: unknown, thumbnail = false): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    const trusted = thumbnail
      ? ['makerworld.bblmw.com', 'media.printables.com'].includes(url.hostname)
      : ['makerworld.com', 'www.printables.com', 'printables.com'].includes(url.hostname);
    if (url.protocol === 'https:' && trusted && !url.username && !url.password && !url.port) return url.href;
  } catch { /* Untrusted metadata is never used as a link. */ }
}

function model(value: unknown): Model {
  const item = record(value);
  const id = String(number(item.id));
  if (item.source !== undefined && item.source !== 'makerworld' && item.source !== 'printables') throw new Error('Invalid catalog model');
  const source: CatalogSource = item.source ?? 'makerworld';
  const url = trustedUrl(item.url);
  const parsedUrl = url ? new URL(url) : undefined;
  const makerworldPath = parsedUrl ? parsedUrl.pathname.replace(/^\/[a-z]{2}(?=\/models\/)/i, '') : '';
  const validUrl = parsedUrl && (source === 'printables'
    ? (parsedUrl.hostname === 'www.printables.com' || parsedUrl.hostname === 'printables.com') &&
      (parsedUrl.pathname.startsWith(`/model/${id}-`) || parsedUrl.pathname === `/model/${id}`)
    : parsedUrl.hostname === 'makerworld.com' &&
      (makerworldPath.startsWith(`/models/${id}-`) || makerworldPath === `/models/${id}`));
  if (id === '0' || !validUrl || typeof item.title !== 'string') throw new Error('Invalid catalog model');
  const fileFormats = [...new Set(strings(item.fileFormats).map(v => v.toLowerCase().replace(/^\./, '')))];
  const author = string(item.author) ?? string(item.authorUsername) ?? '';
  const trustedThumbnail = trustedUrl(item.thumbnailUrl, true);
  const trustedImage = trustedUrl(item.imageUrl, true);
  const effectiveThumbnail = trustedThumbnail ?? (source === 'printables' ? trustedImage : undefined);
  return {
    id, key: modelKey({ source, id }), title: item.title, source, url: parsedUrl.href,
    thumbnail: effectiveThumbnail ? `/_model-thumbnail/v300?url=${encodeURIComponent(effectiveThumbnail)}` : undefined,
    imageUrl: trustedImage,
    thumbnailWidth: optionalInt(item.thumbnailWidth),
    thumbnailHeight: optionalInt(item.thumbnailHeight),
    fileFormats, estimatedFileFormats: item.estimated3mf === true && !fileFormats.includes('3mf') ? ['3mf'] : [],
    author, license: string(item.license), tags: [...new Set(strings(item.tags))], category: string(item.category), subcategory: string(item.subcategory),
    likes: optionalCount(item.likes), downloads: optionalCount(item.downloads), uploadedAt: string(item.uploadedAt),
    sourceUpdatedAt: string(item.sourceUpdatedAt), description: string(item.description), descriptionHtml: string(item.descriptionHTML) ?? string(item.descriptionHtml),
    categoryPath: Array.isArray(item.categoryPath) ? strings(item.categoryPath) : undefined, observedAt: string(item.observedAt),
    filesCount: optionalInt(item.filesCount), makesCount: optionalInt(item.makesCount),
    remixCount: optionalInt(item.remixCount), commentCount: optionalInt(item.commentCount),
    ratingAvg: optionalFloat(item.ratingAvg), ratingCount: optionalInt(item.ratingCount),
    searchText: [item.title, author, item.category, item.subcategory, ...strings(item.tags)].filter(v => typeof v === 'string').join(' ').toLowerCase(),
  };
}

async function request(path: string, signal?: AbortSignal, params?: CatalogQuery): Promise<unknown> {
  if (signal?.aborted) throw abortError(signal);
  const endpoint = resolveCatalogEndpointSync() ?? await resolveCatalogEndpoint();
  const relative = endpoint.startsWith('/');
  const url = relative
    ? new URL(`${endpoint}${path}`, globalThis.location?.origin || 'http://localhost')
    : new URL(`${endpoint}${path}`);
  if (params) {
    for (const [key, rawValue] of Object.entries(params)) {
      if (rawValue === undefined || rawValue === '') continue;
      if (key === 'q') {
        const cleaned = sanitizeSearchQuery(typeof rawValue === 'string' ? rawValue : undefined);
        if (cleaned) url.searchParams.set('q', cleaned);
        continue;
      }
      if (key === 'source') {
        if (rawValue !== 'all') url.searchParams.set('source', String(rawValue));
        continue;
      }
      if (key === 'formats') {
        if (Array.isArray(rawValue)) {
          const normalized = [...new Set(rawValue.map(v => String(v).trim().toLowerCase().replace(/^\./, '')).filter(Boolean))].slice(0, 12);
          if (normalized.length) url.searchParams.set('formats', normalized.join(','));
        }
        continue;
      }
      if (Array.isArray(rawValue)) {
        if (rawValue.length) url.searchParams.set(key, rawValue.join(','));
      } else {
        url.searchParams.set(key, String(rawValue));
      }
    }
  }
  let response: Response;
  try {
    response = await fetch(url.href, { credentials: relative ? 'same-origin' : 'omit', signal });
  } catch (error) {
    // A TypeError from another site means no readable answer: it is down, or it refuses this address (CORS).
    if (relative || !(error instanceof TypeError) || globalThis.navigator?.onLine === false) throw error;
    throw new CatalogError(0, 'The model catalog did not answer');
  }
  if (!response.ok) {
    let message = `Catalog request failed (${response.status})`;
    let retryAfterSeconds: number | undefined;
    if (response.status === 400 || response.status === 403 || response.status === 404 || response.status === 429 || response.status === 503) {
      try {
        const body = record(await response.json());
        if (typeof body.error === 'string') message = body.error.replace(/[<>\u0000-\u001f\u007f]/g, '').slice(0, 300);
        if (response.status === 429 && typeof body.retryAfterSeconds === 'number' && Number.isSafeInteger(body.retryAfterSeconds) && body.retryAfterSeconds > 0) {
          retryAfterSeconds = body.retryAfterSeconds;
        }
      } catch { /* Keep the status when the error body is invalid. */ }
    }
    if (response.status === 429 && retryAfterSeconds === undefined) {
      const header = response.headers?.get?.('retry-after');
      if (header && /^\s*\d+\s*$/.test(header)) {
        const parsed = Number.parseInt(header.trim(), 10);
        if (Number.isSafeInteger(parsed) && parsed > 0) retryAfterSeconds = parsed;
      }
    }
    throw new CatalogError(response.status, message, retryAfterSeconds);
  }
  return response.json();
}

export async function fetchModels(params: CatalogQuery = {}, signal?: AbortSignal): Promise<CatalogPage> {
  const data = record(await request('/models', signal, params));
  if (!Array.isArray(data.items)) throw new Error('Invalid catalog response');
  return { total: number(data.total), page: number(data.page), pageSize: number(data.pageSize), pages: number(data.pages), items: data.items.map(model) };
}

function parseCounts(source: RecordValue, key: string): CatalogCount[] {
  const raw = source[key];
  if (!Array.isArray(raw)) throw new Error('Invalid catalog stats');
  return raw.map(value => {
    const entry = record(value);
    if (typeof entry.name !== 'string') throw new Error('Invalid catalog stats');
    return { name: entry.name, count: number(entry.c) };
  });
}

function parseDates(value: unknown): CatalogDateRange | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as RecordValue;
  const oldest = string(obj.oldest);
  const newest = string(obj.newest);
  if (oldest === undefined && newest === undefined) return undefined;
  const range: CatalogDateRange = {};
  if (oldest !== undefined) range.oldest = oldest;
  if (newest !== undefined) range.newest = newest;
  return range;
}

function parseFacetGroup(source: RecordValue): CatalogFacetGroup {
  const group: CatalogFacetGroup = {
    models: number(source.models),
    formats: parseCounts(source, 'formats'),
    categories: parseCounts(source, 'categories'),
    authors: parseCounts(source, 'authors'),
    licenses: parseCounts(source, 'licenses'),
  };
  const dates = parseDates(source.dates);
  if (dates) group.dates = dates;
  return group;
}

function mergeCounts(a: CatalogCount[], b: CatalogCount[]): CatalogCount[] {
  const totals = new Map<string, number>();
  for (const item of a) totals.set(item.name, (totals.get(item.name) ?? 0) + item.count);
  for (const item of b) totals.set(item.name, (totals.get(item.name) ?? 0) + item.count);
  return [...totals.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((x, y) => y.count - x.count || x.name.localeCompare(y.name));
}

function mergeDates(a?: CatalogDateRange, b?: CatalogDateRange): CatalogDateRange | undefined {
  if (!a && !b) return undefined;
  const oldest = [a?.oldest, b?.oldest].filter((v): v is string => v !== undefined).sort()[0];
  const newest = [a?.newest, b?.newest].filter((v): v is string => v !== undefined).sort().at(-1);
  if (oldest === undefined && newest === undefined) return undefined;
  const range: CatalogDateRange = {};
  if (oldest !== undefined) range.oldest = oldest;
  if (newest !== undefined) range.newest = newest;
  return range;
}

export function statsForSource(stats: CatalogStats | undefined, source?: CatalogQuery['source']): CatalogFacetGroup | undefined {
  if (!stats) return undefined;
  const makerworld: CatalogFacetGroup = {
    models: stats.models,
    ...(stats.dates ? { dates: stats.dates } : {}),
    formats: stats.formats,
    categories: stats.categories,
    authors: stats.authors,
    licenses: stats.licenses,
  };
  if (source === 'makerworld') return makerworld;
  if (source === 'printables') {
    return stats.printables ?? { models: 0, formats: [], categories: [], authors: [], licenses: [] };
  }
  if (!stats.printables) return makerworld;
  const merged: CatalogFacetGroup = {
    models: stats.models + stats.printables.models,
    formats: mergeCounts(stats.formats, stats.printables.formats),
    categories: mergeCounts(stats.categories, stats.printables.categories),
    authors: mergeCounts(stats.authors, stats.printables.authors),
    licenses: mergeCounts(stats.licenses, stats.printables.licenses),
  };
  const dates = mergeDates(stats.dates, stats.printables.dates);
  if (dates) merged.dates = dates;
  return merged;
}

let statsCache: { stats: CatalogStats; at: number } | undefined;
let statsPending: SharedFlight<CatalogStats> | undefined;
let statsGeneration = 0;

export function clearStatsCache(): void {
  statsGeneration += 1;
  statsCache = undefined;
  if (statsPending) {
    statsPending.controller.abort();
    statsPending = undefined;
  }
}

export function fetchStats(signal?: AbortSignal, options?: { force?: boolean }): Promise<CatalogStats> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  if (!options?.force && statsCache && Date.now() - statsCache.at < CATALOG_TTL_MS) return Promise.resolve(statsCache.stats);
  if (!options?.force && statsPending) return subscribeShared(statsPending, signal);

  const generation = statsGeneration;
  const controller = new AbortController();
  const flight: SharedFlight<CatalogStats> = {
    controller,
    subscribers: 0,
    promise: undefined as unknown as Promise<CatalogStats>,
    onCancel: () => {
      if (statsPending === flight) statsPending = undefined;
    },
  };
  flight.promise = request('/stats', controller.signal).then(raw => {
    const data = record(raw);
    const stats: CatalogStats = parseFacetGroup(data);
    if (data.printables && typeof data.printables === 'object' && !Array.isArray(data.printables)) {
      const printables = data.printables as RecordValue;
      if (printables.catalog && typeof printables.catalog === 'object' && !Array.isArray(printables.catalog)) {
        stats.printables = parseFacetGroup(printables.catalog as RecordValue);
      }
    }
    if (statsGeneration === generation) statsCache = { stats, at: Date.now() };
    return stats;
  }).finally(() => {
    if (statsPending === flight) statsPending = undefined;
  });
  void flight.promise.catch(() => {});
  statsPending = flight;
  return subscribeShared(flight, signal);
}

export async function fetchHealth(signal?: AbortSignal): Promise<CatalogHealth> {
  const data = record(await request('/health', signal));
  if (typeof data.ok !== 'boolean' || typeof data.version !== 'string') throw new Error('Invalid catalog health');
  const sources = record(data.sources);
  return {
    ok: data.ok,
    models: number(data.models),
    sources: { makerworld: number(sources.makerworld), printables: number(sources.printables) },
    version: data.version,
  };
}

export async function fetchModel(id: string | number, signal?: AbortSignal, source: CatalogSource = 'makerworld'): Promise<Model> {
  if (source !== 'makerworld' && source !== 'printables') throw new Error('Invalid catalog source');
  const path = `/models/${encodeURIComponent(source)}/${encodeURIComponent(String(id))}`;
  return model(await request(path, signal));
}
