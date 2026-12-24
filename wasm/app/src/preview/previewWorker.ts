/// <reference lib="webworker" />
export {};
const scope = self as unknown as DedicatedWorkerGlobalScope;
let modulePromise: Promise<any> | null = null;
async function runtime(dir: string): Promise<any> {
  if (!modulePromise) modulePromise = (async () => {
    let imported: any;
    try {
      const runtimeUrl = `${dir}orca_preview.js`;
      imported = await import(/* @vite-ignore */ runtimeUrl);
    } catch (error) {
      // The root copy is the memory64 build.
      if (dir !== '/preview/') throw error;
      const runtimeUrl = '/orca_preview.js';
      imported = await import(/* @vite-ignore */ runtimeUrl);
    }
    const mod = await (imported.default || imported)({ locateFile: (path: string) => path.endsWith('.wasm') ? `${dir}orca_preview.wasm` : path });
    try {
      const response = await fetch('/profiles/resources.json');
      if (!response.ok) throw new Error('Preview runtime resources are unavailable');
      const bundle = await response.json() as { files: Record<string, string> };
      mod.FS.mkdirTree('/resources/info');
      for (const [path, contents] of Object.entries(bundle.files))
        if (path.startsWith('info/') && !path.includes('..')) mod.FS.writeFile(`/resources/${path}`, contents);
    } catch (error) { console.warn('[OrcaPreview] Could not load runtime resources:', error); }
    return mod;
  })().catch(error => { modulePromise = null; throw error; });
  return modulePromise;
}
// A message without bytes only warms up the runtime.
scope.onmessage = async ({ data }: MessageEvent<{ id: number; bytes?: ArrayBuffer; runtimeDir: string }>) => {
  if (!data.bytes) { void runtime(data.runtimeDir).catch(() => {}); return; }
  const input = `/preview_input_${data.id}`;
  const packet = `/preview_packet_${data.id}`;
  let mod: any;
  try {
    mod = await runtime(data.runtimeDir);
    mod.FS.writeFile(input, new Uint8Array(data.bytes), { canOwn: true });
    const stats = JSON.parse(mod.parseGcode(input, packet));
    if (stats.error) throw new Error(stats.error);
    // MEMFS readFile returns a fresh, exact-sized buffer that can be transferred directly.
    const { buffer } = mod.FS.readFile(packet) as Uint8Array;
    scope.postMessage({ id: data.id, stats, packet: buffer }, [buffer]);
  } catch (error) {
    scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    if (mod) for (const path of [input, packet]) try { mod.FS.unlink(path); } catch { /* absent */ }
  }
};
