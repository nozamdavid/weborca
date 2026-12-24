/**
 * An esbuild plugin for component tests: replaces app modules, by file name, with small stand-ins.
 * An export that a stand-in leaves out is a function that does nothing, so a new import in the app
 * does not break the build of every test that replaces that module.
 */
export function standIns(sources, resolveDir) {
  return {
    name: 'stand-ins',
    setup(build) {
      build.initialOptions.define = { 'import.meta.env': '{}', ...build.initialOptions.define };
      build.onResolve({ filter: /^stand-in:/ }, ({ path }) => ({ path: path.slice('stand-in:'.length), namespace: 'stand-in-source' }));
      build.onResolve({ filter: /\// }, ({ path }) => {
        const name = path.split('/').at(-1).replace(/\.tsx?$/, '');
        if (name in sources) return { path: name, namespace: 'stand-in' };
      });
      build.onLoad({ filter: /.*/, namespace: 'stand-in-source' }, ({ path }) => ({ contents: sources[path], loader: 'tsx', resolveDir }));
      build.onLoad({ filter: /.*/, namespace: 'stand-in' }, ({ path }) => ({
        contents: `const source = require('stand-in:${path}');
          const missing = new Proxy({}, { get: (_, key) => typeof key === 'string' && key !== '__esModule' ? () => {} : undefined });
          module.exports = Object.create(missing, Object.fromEntries(Object.keys(source).map((key) => [key, { enumerable: true, get: () => source[key] }])));`,
        resolveDir
      }));
    }
  };
}
