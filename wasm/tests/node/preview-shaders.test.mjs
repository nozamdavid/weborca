import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = file => fs.readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
// The toolpath shaders and the two of the bed, by name, as GLSL.
const shaders = new Map([...read('src/libvgcode/src/ShadersES.hpp').split('static const char* ').slice(1),
  ...read('wasm/preview/preview.cpp').split('static const char* ').filter(part => /^BED_[VF]S\b/.test(part))]
  .map(part => [part.split(/\W/)[0], [...part.matchAll(/^\s*"(.*)\\n"/gm)].map(line => line[1].replace(/\/\/.*/, '')).join('\n')]));
const isFragment = name => /Fragment|_FS$/.test(name);

// Only some GPUs honour low precision, so a pixel test cannot be relied on to catch it.
test('preview shaders read their data textures at high precision', () => {
  assert.ok(shaders.size >= 12);
  for (const [name, glsl] of shaders) {
    assert.doesNotMatch(glsl, /\b(lowp|mediump)\b/, name);
    for (const [, type] of glsl.matchAll(/^uniform (u?sampler2D) /gm))
      assert.match(glsl, new RegExp(`^precision highp ${type};`, 'm'), `${name} ${type}`);
    // A fragment shader's integers are mediump unless it says otherwise, too short for a vertex index.
    if (isFragment(name) && /^uniform u?sampler2D (position|height_width_angle|color|segment_index)_tex;/m.test(glsl))
      assert.match(glsl, /^precision highp int;/m, name);
  }
});

// WebGL2 refuses to link a program whose two stages declare a uniform at different precisions.
test('a uniform has the same precision in both stages of a program', () => {
  const uniforms = name => {
    const glsl = shaders.get(name);
    const declarations = [...glsl.matchAll(/^uniform (?:(lowp|mediump|highp) )?(\w+) (\w+)/gm)].filter(([, , type]) => type !== 'bool');
    return new Map(declarations.map(([, precision, type, uniform]) => {
      const kind = /sampler/.test(type) ? type : /^(u?int|[iu]vec\d)$/.test(type) ? 'int' : 'float';
      const byDefault = isFragment(name) ? { int: 'mediump', sampler2D: 'lowp' } : { float: 'highp', int: 'highp', sampler2D: 'lowp' };
      return [uniform, precision ?? glsl.match(new RegExp(`^precision (\\w+) ${kind};`, 'm'))?.[1] ?? byDefault[kind]];
    }));
  };
  let shared = 0;
  for (const name of shaders.keys()) {
    if (isFragment(name)) continue;
    const fragment = uniforms(name.replace('Vertex', 'Fragment').replace(/_VS$/, '_FS'));
    for (const [uniform, precision] of uniforms(name)) {
      if (!fragment.has(uniform)) continue;
      assert.equal(fragment.get(uniform), precision, `${name} ${uniform}`);
      shared++;
    }
  }
  assert.ok(shared > 0);
});
