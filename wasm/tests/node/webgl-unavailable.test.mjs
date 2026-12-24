import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from '../../app/node_modules/typescript/lib/typescript.js';

// Execute the production effect that creates the 3D view.
const source = readFileSync(new URL('../../app/src/plate/PlateView.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('PlateView.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let effect;
function visit(node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' &&
      node.arguments[0]?.getText(ast).includes('new PlateScene(')) effect = node.arguments[0].getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);

function createView(failure) {
  const logged = [], shown = [];
  const names = { containerRef: { current: {} }, bedConfig: {}, sceneRef: { current: null }, window: {},
    setWithout3d: value => shown.push(value),
    PlateScene: class { constructor() { throw failure; } },
    console: { ...console, error: (...args) => logged.push(args) } };
  const js = ts.transpile(`const effect = ${effect};`, { target: ts.ScriptTarget.ES2022 });
  const run = () => new Function(...Object.keys(names), `${js}; return effect();`)(...Object.values(names));
  return { run, shown, logged, sceneRef: names.sceneRef };
}

test('without WebGL only the 3D view shows the notice, and the rest of the app stays', () => {
  const cause = new Error('Error creating WebGL context.');
  const failure = Object.assign(new Error('WebGL is unavailable', { cause }), { name: 'WebGLUnavailableError' });
  const view = createView(failure);
  assert.equal(view.run(), undefined, 'the view must not throw, which would replace the whole app');
  assert.deepEqual(view.shown, [true]);
  assert.equal(view.sceneRef.current, null);
  assert.ok(view.logged[0].includes(failure) && view.logged[0].includes(cause), 'the reason is logged');
  assert.throws(() => createView(new TypeError('boom')).run(), /boom/, 'other errors still reach the crash page');
});
