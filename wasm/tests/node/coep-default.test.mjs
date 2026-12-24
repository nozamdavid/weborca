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
  const [defaults, build, web] = dockerfile.split(/^FROM /m);
  assert.match(defaults, /^ARG VITE_COEP=credentialless$/m);
  assert.match(build, /^ARG VITE_COEP\nENV VITE_COEP=\$\{VITE_COEP\}$/m);
  assert.match(web, /^ARG VITE_COEP\nENV .*\bORCA_COEP=\$\{VITE_COEP\}$/m, 'The server sends the policy the app was built for');
});
