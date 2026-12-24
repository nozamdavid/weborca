import { unzip } from 'fflate';

export interface ArchivedModel { name: string; bytes: Uint8Array }
const MODEL_EXTENSION = /\.(stl|obj|3mf|amf|step|stp|svg)$/i;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_MODELS = 200;

/** Unpacks only the wanted files of a ZIP archive, in memory. Nothing is unpacked that has an unsafe path or exceeds the limits. */
export async function unzipFiles(bytes: Uint8Array, wanted: (path: string) => boolean, maxFiles: number, what: string): Promise<[path: string, bytes: Uint8Array][]> {
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new Error('ZIP archive exceeds 64 MB');
  let total = 0;
  let count = 0;
  let rejected = false;
  const entries = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(bytes, { filter: (file) => {
      if (rejected || !wanted(file.name)) return false;
      total += file.originalSize;
      count++;
      rejected = file.name.split(/[\\/]/).includes('..') || file.name.includes('\0') ||
        !Number.isSafeInteger(file.originalSize) || file.originalSize > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES || count > maxFiles;
      return !rejected;
    } }, (error, files) => error ? reject(error) : resolve(files));
  });
  if (rejected) throw new Error(`ZIP contains unsafe paths or exceeds ${what} import limits (${maxFiles} ${what}s, 128 MB per ${what}, 256 MB total)`);
  return Object.entries(entries);
}

/** Extracts model files without writing archive paths into the engine filesystem. */
export async function readArchiveModels(bytes: Uint8Array): Promise<ArchivedModel[]> {
  // A sliced package holds G-code and no models.
  const files = await unzipFiles(bytes, path => MODEL_EXTENSION.test(path) && !/\.gcode\.3mf$/i.test(path), MAX_MODELS, 'model');
  const models = files.map(([path, bytes]) => ({ name: path.split(/[\\/]/).pop()!, bytes }));
  if (!models.length) throw new Error('ZIP contains no supported model files');
  return models;
}
