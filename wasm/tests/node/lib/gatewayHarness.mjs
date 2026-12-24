import http from 'node:http';
import { printerGatewayPlugin } from '../../../app/printerGateway.ts';

export const listen = (server, host = '127.0.0.1') =>
  new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
export const close = (server) => new Promise((resolve) => server.close(() => resolve()));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Statuses of a GET that carries a body, with a length and chunked; fetch refuses to send one. */
export const getWithBody = (url, method = 'GET') => {
  const body = 'POST /smuggled HTTP/1.1\r\nHost: upstream\r\n\r\n';
  return Promise.all([{ 'content-length': body.length }, { 'transfer-encoding': 'chunked' }].map((headers) => new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { 'x-orca-gateway': '1', ...headers }, agent: false }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(body);
  })));
};

/** `fetch` as a script calls the gateway. The app's own code is tested with the plain one: it has to name itself. */
export const scriptFetch = (url, init = {}) => fetch(url, { ...init, headers: { 'x-orca-gateway': '1', ...init.headers } });

/** A browser names the page that opens a websocket; Node's client cannot. */
const asBrowser = (req) => { req.headers.origin ??= `http://${req.headers.host}`; };

/**
 * Runs the gateway plugin inside a bare http server, the way Vite does (middleware plus upgrade listener).
 * `prepare` may edit a request before the gateway sees it. `allowedHosts` is Vite's setting of that name.
 */
export async function startGateway(options, { prepare, allowedHosts } = {}) {
  const stack = [];
  const server = http.createServer((req, res) => {
    prepare?.(req);
    let i = 0;
    const next = () => (i < stack.length ? stack[i++](req, res, next) : (res.statusCode = 404, res.end('not found')));
    next();
  });
  server.on('upgrade', prepare ?? asBrowser);
  printerGatewayPlugin(options).configureServer({
    middlewares: { use: (fn) => stack.push(fn) }, httpServer: server, config: { server: { allowedHosts } }
  });
  const port = await listen(server);
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      return close(server);
    }
  };
}
