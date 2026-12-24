/**
 * Adds the header that names this app as the caller where the browser sends no Referer.
 * Only the app server's own gateway paths get it, so it never reaches another host.
 */
export const gatewayHeaders = (url: string, headers: Record<string, string> = {}): Record<string, string> =>
  url.startsWith('/_printer/') ? { ...headers, 'X-Orca-Gateway': '1' } : headers;

/** `fetch` for the printer gateway. A 401 it answers with comes from the printer or its cloud. */
export async function gatewayFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, { ...init, headers: gatewayHeaders(url, init.headers as Record<string, string> | undefined) });
  // An ended tester session (see `alphaAccess.ts`) must not sign anyone out of a printer cloud.
  if (response.status === 401 && response.headers.has('x-orca-tester-session'))
    throw new Error('This site needs your tester sign-in again. Reload the page.');
  return response;
}
