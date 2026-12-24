/** The questions desktop asks about imported models that are tiny or far larger than the bed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../app/node_modules/esbuild/lib/main.js';

const stubs = {
  ModalBackdrop: 'export const confirmDialog = options => globalThis.__import.ask(options);',
  i18n: 'export const translate = (key, values = {}) => key.replace(/\\{\\{(\\w+)\\}\\}/g, (_, name) => values[name]);',
  plateStore: 'export const parseMeshBuffer = mesh => mesh;',
  toastStore: 'export const showToast = message => globalThis.__import.toasts.push(message);',
  orcaEngine: 'export const getEngine = async () => globalThis.__import.engine;',
};
const bundle = await build({
  entryPoints: [new URL('../../app/src/engine/importSize.ts', import.meta.url).pathname], bundle: true, write: false, format: 'esm',
  plugins: [{ name: 'stubs', setup(builder) {
    builder.onResolve({ filter: /^\.\.?\// }, args => {
      const name = args.path.split('/').at(-1);
      return name in stubs ? { path: name, namespace: 'stub' } : undefined;
    });
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path] }));
  } }]
});
const { offerImportScaling } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const CORNERS = [0, 1, 2, 3, 4, 5, 6, 7].map(i => [i & 1, (i >> 1) & 1, i >> 2]);
const FACES = [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5];

/** The mesh of some solid boxes, one part each, centered on the origin like an imported model. */
function boxMesh(parts) {
  const positions = parts.flatMap(size => CORNERS.flatMap(corner => corner.map((c, axis) => (c - 0.5) * size[axis])));
  const indices = parts.flatMap((_, part) => FACES.map(vertex => part * 8 + vertex));
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices),
    volumes: parts.map((_, part) => ({ volumeId: part, firstFacet: part * 12, facetCount: 12 })) };
}

/** Without rotation: the size of all instances together, as the engine reports it. */
function spannedSize({ parts, instances }) {
  return [0, 1, 2].map(axis => {
    const edges = instances.flatMap(({ offset, scale }) => parts.flatMap(size =>
      [-0.5, 0.5].map(side => offset[axis] + side * size[axis] * scale[axis])));
    return Math.max(...edges) - Math.min(...edges);
  });
}

/**
 * Imports objects onto a 300 mm bed and returns what was asked and how the instances were scaled.
 * An object is the size of a solid box, or { parts: [size, ...], instances: [{ offset, rotation, scale }, ...] },
 * with the spanned size when it is rotated.
 */
async function importObjects(objects, answer = true) {
  const model = objects.map((object, index) => {
    const { parts, size, instances = [{}] } = Array.isArray(object) ? { parts: [object] } : object;
    return { id: index + 1, name: `box ${index + 1}`, parts, size,
      instances: instances.map((instance, id) => ({ id, offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], ...instance })) };
  });
  const list = () => model.map(object => ({ ...structuredClone(object), size: object.size ?? spannedSize(object) }));
  const result = { asked: [], toasts: [], leftFiles: new Set() };
  globalThis.__import = {
    toasts: result.toasts,
    ask: async ({ title, message }) => { result.asked.push(title); result.message = message; return answer; },
    engine: {
      listObjects: async () => list(),
      async getMesh(id) {
        const path = `/out/mesh_${id}.bin`;
        result.leftFiles.add(path);
        const { volumes, ...buffer } = boxMesh(model.find(object => object.id === id).parts);
        return { path, buffer, volumes };
      },
      writeFile: async path => { result.leftFiles.delete(path); },
      async call(method, args) {
        if (method === 'getMeshHealth') { // what the import asked before
          return { volume: model.find(({ id }) => id === args.objectId).parts.reduce((sum, [x, y, z]) => sum + x * y * z, 0) };
        }
        assert.equal(method, 'setInstanceTransform');
        model.find(({ id }) => id === args.objectId).instances.find(({ id }) => id === args.instanceId).scale = args.scale;
      }
    }
  };
  await offerImportScaling('part $& 1.stl', list(), { width: 300, depth: 300 });
  assert.equal(result.leftFiles.size, 0, 'the meshes do not stay in the worker');
  const scales = model.map(({ instances }) => instances.map(({ scale }) => Number(scale[0].toPrecision(5))));
  return { ...result, scales };
}

test('a normal model is not asked about', async () => {
  const { asked, toasts, scales } = await importObjects([[20, 20, 20], [300, 300, 10]]);
  assert.deepEqual({ asked, toasts, scales }, { asked: [], toasts: [], scales: [[1], [1]] });
});

test('a mesh that cannot be read skips the question and does not fail the import', async t => {
  const logged = t.mock.method(console, 'warn', () => {});
  globalThis.__import = { engine: { getMesh: async () => { throw new Error('Out of memory'); } } };
  await offerImportScaling('part.stl', [{ id: 1, instances: [{ id: 1, scale: [1, 1, 1] }], size: [1, 1, 1] }], { width: 300, depth: 300 });
  assert.equal(logged.mock.callCount(), 1);
});

test('a model saved in metres is offered a scale of 1000', async () => {
  const { asked, message, scales } = await importObjects([[0.02, 0.02, 0.02]]);
  assert.deepEqual(asked, ['Object too small']);
  assert.match(message, /from file part \$& 1\.stl is too small/);
  assert.deepEqual(scales, [[1000]]);
});

test('a model saved in inches is offered a scale of 25.4, a normal one beside it stays', async () => {
  const { asked, scales } = await importObjects([[1, 1, 1], [20, 20, 20]]);
  assert.deepEqual(asked, ['Object too small']);
  assert.deepEqual(scales, [[25.4], [1]]);
});

test('the volume counts the scale of the first instance and all parts', async () => {
  // A 20 mm cube at 5 % is a cube of 1 mm.
  assert.deepEqual((await importObjects([{ parts: [[20, 20, 20]], instances: [{ scale: [0.05, 0.05, 0.05] }] }])).asked, ['Object too small']);
  assert.deepEqual((await importObjects([{ parts: [[1, 1, 1]], instances: [{ scale: [20, 20, 20] }] }])).asked, []);
  assert.deepEqual((await importObjects([{ parts: [[1.8, 1.8, 1.8], [1.8, 1.8, 1.8]] }])).asked, [], 'two parts of 5.8 mm³');
});

test('a thin model is measured by its volume, however large its box is', async () => {
  // A diagonal wire: 7 mm³ in a box of 100 × 100 mm.
  const { asked } = await importObjects([{ parts: [[140, 0.224, 0.224]], size: [99, 99, 0.224], instances: [{ rotation: [0, 0, Math.PI / 4] }] }], false);
  assert.deepEqual(asked, ['Object too small']);
});

test('a model far larger than the bed is offered a scale that fits', async () => {
  const { asked, scales } = await importObjects([[5960, 100, 100]]);
  assert.deepEqual(asked, ['Object too large']);
  assert.deepEqual(scales, [[0.05]]);
});

test('the bed counts without the margin of 1 mm on every side', async () => {
  assert.deepEqual((await importObjects([[2970, 10, 10]])).asked, []);
  assert.deepEqual((await importObjects([[2990, 10, 10]])).asked, ['Object too large']);
});

test('the size is checked again after the conversion to millimeters', async () => {
  const { asked, scales } = await importObjects([[4, 0.01, 0.01]]);
  assert.deepEqual(asked, ['Object too small', 'Object too large']);
  assert.deepEqual(scales, [[Number((1000 * 298 / 4000).toPrecision(5))]]);
});

test('every instance is asked about on its own, not the distance between them', async () => {
  const far = [{ offset: [0, 0, 0] }, { offset: [9000, 0, 0] }];
  assert.deepEqual((await importObjects([{ parts: [[20, 20, 20]], instances: far }])).asked, []);
  const { asked, scales } = await importObjects([{ parts: [[20, 20, 20]], instances: [{ scale: [298, 1, 1] }, { scale: [1, 1, 1] }] }]);
  assert.deepEqual(asked, ['Object too large']);
  assert.deepEqual(scales, [[14.9, 1]]);
});

test('answering No changes nothing', async () => {
  for (const size of [[0.02, 0.02, 0.02], [5000, 100, 100]]) {
    const { asked, scales } = await importObjects([size], false);
    assert.equal(asked.length, 1);
    assert.deepEqual(scales, [[1]]);
  }
});

test('an impossible size is scaled without a question, for all instances', async () => {
  const { asked, toasts, scales } = await importObjects([{ parts: [[5_960_000, 100, 100]], instances: [{}, {}] }], false);
  assert.deepEqual(asked, []);
  assert.deepEqual(toasts, ['box 1 is too large and was scaled down to fit the print bed.']);
  assert.deepEqual(scales, [[0.00005, 0.00005]]);
});
