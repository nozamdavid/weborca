import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { thumbnailUrl, createThumbnailHandler } from '../../deploy/model-thumbnail.mjs';
const url = 'https://makerworld.bblmw.com/makerworld/model/US123/design/abc.png';
const printablesUrl = 'https://media.printables.com/media/prints/12345/thumbs/inside/1280x960/jpg/coverimg2.webp';
test('thumbnail destination is restricted to public model raster images without queries', () => {
  assert.equal(thumbnailUrl(url), url);
  assert.equal(thumbnailUrl(printablesUrl), printablesUrl);
  for (const bad of [url.replace('https:', 'http:'), url.replace('bblmw.com', 'bblmw.com.evil.test'), url.replace('/model/', '/private/'), url.replace('.png', '.svg'), url + '?token=x', url + '#x', url.replace('https://', 'https://user@'), url.replace('.com/', '.com:444/')]) assert.throws(() => thumbnailUrl(bad));
  for (const bad of [printablesUrl.replace('media.printables.com', 'media.printables.com.evil.test'), printablesUrl.replace('/media/prints/', '/media/other/'), printablesUrl.replace('/12345/', '/../'), printablesUrl + '?q=1']) assert.throws(() => thumbnailUrl(bad));
});
test('every raster format fits in 300 px; a small WebP is kept and a huge one refused before decoding', async () => {
  const convert = (args, input) => execFileSync('/usr/bin/convert', args, { input });
  const serve = async image => {
    const res = { headers: {}, setHeader() {}, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); }, end(body) { this.body = body; } };
    await createThumbnailHandler(async () => new Response(image, { headers: { 'content-type': 'image/webp' } }))(
      { method: 'GET', url: '/_model-thumbnail?url=' + encodeURIComponent(printablesUrl) }, res);
    return res;
  };
  for (const output of [['png:-'], ['jpeg:-'], ['gif:-'], ['webp:-'], ['-define', 'webp:lossless=true', 'webp:-'], ['-alpha', 'set', '-channel', 'A', '-evaluate', 'set', '50%', 'webp:-']]) {
    const res = await serve(convert(['-size', '640x480', 'gradient:red-blue', ...output]));
    assert.equal(res.status, 200, output.join(' '));
    assert.equal(res.headers['Content-Type'], 'image/webp');
    assert.equal(convert(['webp:-', '-format', '%w %h', 'info:-'], res.body).toString(), '300 225', output.join(' '));
  }
  const small = convert(['-size', '300x200', 'gradient:red-blue', 'webp:-']);
  assert.ok((await serve(small)).body.equals(small));
  const huge = Buffer.alloc(30);
  huge.write('RIFF'); huge.write('WEBPVP8X', 8); huge.writeUIntLE(7999, 24, 3); huge.writeUIntLE(5999, 27, 3);
  assert.equal((await serve(huge)).status, 502);
  // Bytes that only look like a small WebP are not passed on.
  for (const [at, value] of [[12, 'JUNK'], [23, 'xxx']]) {
    const broken = Buffer.from(small);
    broken.write(value, at);
    assert.equal((await serve(broken)).status, 502, value);
  }
});
test('handler bounds response, validates bytes and caches successful public PNG', async () => {
  let calls = 0;
  const png = readFileSync(new URL('./fixtures/thumbnail.png', import.meta.url));
  const handler = createThumbnailHandler(async (upstream, options) => { calls++; assert.equal(upstream, url + '?x-oss-process=image/resize,m_lfit,w_300,h_300/format,webp'); assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit'); return new Response(png, { headers: { 'content-type': 'image/png' } }); });
  const run = async handler => {
    const res = { headers: {}, setHeader(k,v) { this.headers[k] = v; }, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); }, end(body) { this.body = body; } };
    await handler({ method: 'GET', url: '/_model-thumbnail?url=' + encodeURIComponent(url) }, res); return res;
  };
  assert.equal((await run(handler)).status, 200); assert.equal((await run(handler)).status, 200); assert.equal(calls, 1);
  assert.equal((await run(createThumbnailHandler(async () => new Response(png, { headers: { 'content-type': 'image/jpeg' } })))).headers['Content-Type'], 'image/webp');
  for (const type of ['binary/octet-stream', 'application/octet-stream']) {
    assert.equal((await run(createThumbnailHandler(async () => new Response(png, { headers: { 'content-type': type } })))).headers['Content-Type'], 'image/webp');
    assert.equal((await run(createThumbnailHandler(async () => new Response('bad', { headers: { 'content-type': type } })))).status, 502);
  }
  for (const response of [() => new Response('bad', { headers: { 'content-type': 'image/png' } }), () => new Response(png, { headers: { 'content-type': 'text/html' } }), () => new Response(png, { headers: { 'content-type': 'image/png', 'content-length': '99999999' } }), () => new Response(null, { status: 302 }), () => new Response(new Uint8Array(24 * 1024 * 1024 + 1), { headers: { 'content-type': 'image/png' } })]) assert.equal((await run(createThumbnailHandler(async () => response()))).status, 502);
  let fetchedPrintables = '';
  const printablesHandler = createThumbnailHandler(async upstream => {
    fetchedPrintables = upstream;
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  });
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); }, end(body) { this.body = body; } };
  await printablesHandler({ method: 'GET', url: '/_model-thumbnail?url=' + encodeURIComponent(printablesUrl) }, res);
  assert.equal(res.status, 200);
  assert.equal(fetchedPrintables, printablesUrl);
});
