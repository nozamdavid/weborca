import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_COEP } from '../../scripts/coep-policy.mjs';

test('credentialless remains the stable production build default', () => {
  assert.equal(DEFAULT_COEP, 'credentialless');

  const viteConfig = readFileSync(new URL('../../app/vite.config.ts', import.meta.url), 'utf8');
  assert.match(viteConfig, /process\.env\.VITE_COEP \|\| DEFAULT_COEP/);
  assert.match(viteConfig, /__ORCA_VITE_COEP__: JSON\.stringify\(coep\)/);

  const dockerfile = readFileSync(new URL('../../deploy/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /ARG VITE_COEP=credentialless/);
});
