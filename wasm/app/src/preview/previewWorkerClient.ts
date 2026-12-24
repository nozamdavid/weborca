import type { PreviewStatistics } from './types';
import { previewRuntimeDir } from './previewRuntime';

type PreparedPreview = { stats: PreviewStatistics; packet: Uint8Array };

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, { inputBytes: number; resolve: (value: PreparedPreview) => void; reject: (error: Error) => void }>();
// WebAssembly memory cannot shrink, so a worker grown by a large file is not worth keeping. Its heap is
// about 16 times the input: 85 MiB for one Benchy, 310 MiB for four.
const LARGE_INPUT_BYTES = 8 * 1024 * 1024;

export function cancelPreviewWorker(force = false): void {
  if (!force && pending.size === 0) return;
  const stopping = worker;
  worker = null;
  stopping?.terminate();
  const error = new Error('Preview preparation canceled');
  error.name = 'AbortError';
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}

/** The 32-bit engine and previews share little address space, so there no idle worker is kept. */
const keepsNoIdleWorker = () => previewRuntimeDir() === '/preview/wasm32/';

export function warmupPreviewWorker(): void {
  if (typeof Worker === 'undefined' || worker || keepsNoIdleWorker()) return;
  try { ensureWorker().postMessage({ runtimeDir: previewRuntimeDir() }); }
  catch { /* Best-effort warmup; preparePreview reports errors when needed. */ }
}

function ensureWorker(): Worker {
  if (worker) return worker;
  // Handlers capture their own instance: another import, cancellation or disposal
  // can create a replacement while old callbacks are still reachable, and a late
  // reply or failure of a terminated worker must not affect the replacement.
  const created = new Worker(new URL('./previewWorker.ts', import.meta.url), { type: 'module' });
  let grown = false;
  created.onmessage = ({ data }) => {
    if (created !== worker) return;
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    grown ||= request.inputBytes > LARGE_INPUT_BYTES;
    if (!pending.size && (grown || keepsNoIdleWorker())) {
      worker = null;
      created.terminate();
    }
    if (data.error) request.reject(new Error(data.error));
    else request.resolve({ stats: data.stats, packet: new Uint8Array(data.packet) });
  };
  const fail = (message: string) => {
    if (created !== worker) return;
    worker = null;
    created.terminate();
    const error = new Error(message);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  created.onerror = event => fail(event.message || 'Preview worker failed');
  created.onmessageerror = () => fail('Preview worker response could not be decoded');
  worker = created;
  return created;
}

export function preparePreview(bytes: Uint8Array): Promise<PreparedPreview> {
  const target = ensureWorker();
  const id = ++nextId;
  // The app retains the source for export and G-code line display.
  const copy = bytes.slice().buffer;
  return new Promise((resolve, reject) => {
    pending.set(id, { inputBytes: copy.byteLength, resolve, reject });
    try { target.postMessage({ id, bytes: copy, runtimeDir: previewRuntimeDir() }, [copy]); }
    catch (error) { pending.delete(id); reject(error instanceof Error ? error : new Error(String(error))); }
  });
}
