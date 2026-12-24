/** Opens sliced packages (`.gcode.3mf`): a 3MF that holds the G-code of its plates and no models. */
import { strFromU8, unzip, unzipSync, type UnzipFileInfo } from 'fflate';
import { translate } from '../i18n';
import { cancelPendingPreviewLoad } from '../preview/previewStore';
import { useAppStore } from '../store/appStore';
import { md5 } from './md5';
import { showToast } from './toastStore';

const MAX_ENTRIES = 100_000;
const MAX_MODEL_BYTES = 8 * 1024 * 1024;
const MAX_GCODE_BYTES = 512 * 1024 * 1024;

export interface SlicedPackage {
  file: File;
  /** The G-code of the first sliced plate, the number of that plate, and how many plates are sliced. */
  gcode: File;
  plate: number;
  plates: number;
  /** That G-code goes beyond the plate, so it must not be printed. */
  outside: boolean;
}

const damaged = () => new Error(translate('The file is damaged. Export or download it again.'));

/** The names and sizes in the archive. Nothing is unpacked. */
function listEntries(bytes: Uint8Array): UnzipFileInfo[] {
  const entries: UnzipFileInfo[] = [];
  unzipSync(bytes, { filter: entry => {
    if (entries.push(entry) > MAX_ENTRIES) throw new Error('Too many files in the archive');
    return false;
  } });
  return entries;
}

function unpack(bytes: Uint8Array, entry: UnzipFileInfo): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    unzip(bytes, { filter: ({ name }) => name === entry.name }, (error, files) => {
      const content = files?.[entry.name];
      if (content?.length === entry.originalSize) resolve(content);
      // The library numbers its own errors. Others come from the browser, for example too little memory.
      else reject(error && error.code === undefined ? error : damaged());
    });
  });
}

/** Whether the G-code of this plate leaves the bed. Desktop and this app note that down for each plate they export. */
const isOutside = (info: string, plate: number) => (info.match(/<plate>[\s\S]*?<\/plate>/g) ?? [])
  .some(xml => xml.includes(`<metadata key="index" value="${plate}"`) && xml.includes('<metadata key="outside" value="true"'));

/** Undefined for a 3MF with models or without G-code. That one is for the engine. */
export async function readSlicedPackage(file: File): Promise<SlicedPackage | undefined> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let entries: UnzipFileInfo[];
  try {
    entries = listEntries(bytes);
  } catch {
    if (/\.gcode\.3mf$/i.test(file.name)) throw damaged();
    return undefined;
  }
  const plates = entries.flatMap(entry => {
    const number = entry.name.match(/^Metadata\/plate_(\d+)\.gcode$/i)?.[1];
    return number ? [{ number: Number(number), entry }] : [];
  }).sort((a, b) => a.number - b.number);
  if (!plates.length) return undefined;

  const find = (name: string) => entries.find(entry => entry.name.toLowerCase() === name.toLowerCase());
  const model = find('3D/3dmodel.model');
  // Without models this file is short, and its build section is empty.
  if (model && (model.originalSize > MAX_MODEL_BYTES || /<item[\s/>]/.test(strFromU8(await unpack(bytes, model))))) return undefined;

  const [{ number, entry }] = plates;
  if (entry.originalSize > MAX_GCODE_BYTES) {
    throw new Error(translate('The G-code of plate {{plate}} is larger than {{size}} MB.', { plate: number, size: MAX_GCODE_BYTES / 1024 / 1024 }));
  }
  const gcode = await unpack(bytes, entry);
  const checksum = find(`${entry.name}.md5`);
  if (!gcode.length || (checksum && checksum.originalSize < 100 &&
    strFromU8(await unpack(bytes, checksum)).trim().toUpperCase() !== md5(gcode))) throw damaged();
  const info = find('Metadata/slice_info.config');
  const outside = !!info && isOutside(strFromU8(await unpack(bytes, info)), number);
  const name = file.name.replace(/(\.gcode)?\.3mf$/i, '') + (plates.length > 1 ? `_plate_${number}` : '');
  return { file, gcode: new File([gcode as BlobPart], `${name}.gcode`), plate: number, plates: plates.length, outside };
}

/**
 * Opens the G-code when `file` is a sliced package, and returns false for any other file. A damaged package is
 * reported and leaves the open project alone. `approved`: the user has agreed to close that project.
 */
export async function openSlicedPackage(file: File, approved = false): Promise<boolean> {
  const { isEngineReady, isModelLoading, openGcodeFile, sliceResult } = useAppStore.getState();
  if (!/\.3mf$/i.test(file.name) || !isEngineReady || isModelLoading) return false;
  let sliced: SlicedPackage | undefined;
  // A G-code file still being read would show in the viewer without becoming the open file.
  cancelPendingPreviewLoad(sliceResult?.gcode);
  useAppStore.setState({ isModelLoading: true });
  try {
    sliced = await readSlicedPackage(file);
  } catch (error) {
    showToast(translate('Could not open {{name}}: {{reason}}', { name: file.name, reason: error instanceof Error ? error.message : String(error) }), 'error');
    return true;
  } finally {
    useAppStore.setState({ isModelLoading: false });
  }
  if (!sliced) return false;
  await openGcodeFile(sliced.gcode, sliced, approved);
  return true;
}
