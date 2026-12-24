/** Read-only allowlisted proxy for the Formfoundry 3D Model Catalog API. */

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MODEL_DETAIL_RE = /^\/catalog-api\/models\/(makerworld|printables)\/([1-9][0-9]*)$/;

export function catalogUpstreamPath(reqUrl) {
  if (typeof reqUrl !== 'string' || !reqUrl.startsWith('/catalog-api/')) return null;
  const queryIndex = reqUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? reqUrl : reqUrl.slice(0, queryIndex);
  const rawSearch = queryIndex === -1 ? '' : reqUrl.slice(queryIndex);

  if (rawPath === '/catalog-api/health') {
    return rawSearch === '' ? '/health' : null;
  }
  if (rawPath === '/catalog-api/stats') {
    return rawSearch === '' ? '/stats' : null;
  }
  if (rawPath === '/catalog-api/models') {
    if (rawSearch.includes('#') || /[\r\n\0]/.test(rawSearch)) return null;
    return `/models${rawSearch}`;
  }
  const detail = MODEL_DETAIL_RE.exec(rawPath);
  if (detail && rawSearch === '') {
    return `/models/${detail[1]}/${detail[2]}`;
  }
  return null;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

async function readBoundedBody(response) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('Catalog response exceeds size limit');
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error('Catalog response exceeds size limit');
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks, size);
  }
  if (typeof response.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > MAX_RESPONSE_BYTES) throw new Error('Catalog response exceeds size limit');
    return buf;
  }
  return Buffer.alloc(0);
}

export function createCatalogProxyHandler(upstream = 'https://models.noz.am', fetchApi = fetch) {
  const parsed = new URL(upstream);
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    throw new Error('Invalid catalog upstream URL');
  }
  const baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;

  return async (req, res) => {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
    }
    const upstreamPath = catalogUpstreamPath(req.url);
    if (!upstreamPath) {
      return sendJson(res, 404, { error: 'Unknown catalog route' });
    }
    try {
      const response = await fetchApi(`${baseUrl}${upstreamPath}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(15000)
      });
      const body = await readBoundedBody(response);
      const headers = {
        'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': response.headers.get('cache-control') || 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': body.length
      };
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) headers['Retry-After'] = retryAfter;
      res.writeHead(response.status, headers);
      res.end(body);
    } catch {
      sendJson(res, 502, { error: 'Catalog upstream unavailable' });
    }
  };
}
