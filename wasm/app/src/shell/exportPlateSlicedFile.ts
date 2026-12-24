/**
 * Exports sliced plates as desktop does (Plater::export_gcode_3mf): a 3MF without the models, with the G-code of each
 * plate, its checksum and its statistics. Desktop, printers and their apps find the G-code through `gcode_file`.
 */
import { strFromU8, strToU8, unzipSync, Zip, ZipDeflate } from 'fflate';
import { getEngine } from '../engine/orcaEngine';
import { translate } from '../i18n';
import type { SliceResult } from '../engine/types';
import { useAppStore } from '../store/appStore';
import { afterChanges, changesSettled } from '../store/changes';
import { usePlatesStore } from '../plates/platesStore';
import { assertInStep, useHistoryStore } from '../history';
import { slicePrerequisites } from './slicePrerequisites';
import { sanitizeFileName } from './exportName';
import { showToast } from './toastStore';
import { getOrBuildGcodeWithThumbnails } from './gcodeThumbnails';
import { md5 } from './md5';

const STAGING = '/out/plate_sliced_export.3mf';

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const unescapeXml = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const metadata = (key: string, value: string | number | boolean) => `    <metadata key="${key}" value="${escapeXml(String(value))}"/>\n`;
const readMetadata = (xml: string, key: string) => unescapeXml(xml.match(new RegExp(`<metadata key="${key}" value="([^"]*)"`))?.[1] ?? '');
const elements = (xml: string, tag: string) => xml.match(new RegExp(`^ *<${tag}[ >][\\s\\S]*?^ *</${tag}>\\n`, 'gm')) ?? [];

/** The object names the G-code uses in its labels (GCode::get_instance_name). */
const label = (name: string) => name.replace(/[ !@#$%^&*()=+[\]{};:",']+/g, '_').replace(/^_|_$/g, '');

const isBambu = (config: Record<string, string>) => !!config.printer_model?.startsWith('Bambu Lab');

/** The statistics of one plate, from its slice and from the comments at the start and the end of the G-code. */
function plateStatistics({ gcode, printTimeS, filamentG, toolpathOutside }: SliceResult): string {
  const { currentConfig: config } = useAppStore.getState();
  const comments = `${strFromU8(gcode.subarray(0, 1 << 18))}\n${strFromU8(gcode.subarray(-(1 << 18)))}`;
  const list = (name: string, separator: string) =>
    comments.match(new RegExp(`^; ${name.replace(/[[\]]/g, '\\$&')} = (.*)$`, 'm'))?.[1].split(separator).map(value => value.trim()) ?? [];
  const [types, colours, ids] = ['filament_type', 'filament_colour', 'filament_ids'].map(name => list(name, ';'));
  const grams = list('filament used [g]', ',');
  const filaments = list('filament used [mm]', ',').map((mm, slot) => Number(mm) && `    <filament id="${slot + 1}"` +
    ` tray_info_idx="${escapeXml(ids[slot] ?? '')}" type="${escapeXml(types[slot] ?? '')}" color="${escapeXml(colours[slot] ?? '')}"` +
    ` used_m="${(Number(mm) / 1000).toFixed(2)}" used_g="${Number(grams[slot] ?? 0).toFixed(2)}"/>\n`);
  // For Bambu Lab printers the engine always labels the objects, except those of a calibration.
  const labelled = isBambu(config) ? /^; model label id: /m.test(comments) : config.exclude_object === '1';
  return metadata('prediction', Math.round(printTimeS)) + metadata('weight', filamentG.toFixed(2)) + metadata('outside', !!toolpathOutside) +
    metadata('label_object_enabled', labelled) + filaments.filter(Boolean).join('');
}

/** Turns the engine's project files into those of a sliced package. `statistics` holds the exported plates by index. */
function packageFiles(project: Record<string, Uint8Array>, statistics: Map<number, string>): Record<string, Uint8Array> {
  const { currentConfig: config } = useAppStore.getState();
  const settings = strFromU8(project['Metadata/model_settings.config']);
  const names = new Map(elements(settings, 'object').map(xml => [xml.match(/<object id="(\d+)"/)?.[1], readMetadata(xml, 'name')]));
  // Printers other than Bambu Lab know the objects by their labels in the G-code.
  const labelled = !isBambu(config) && ['klipper', 'marlin', 'marlin2', 'reprapfirmware'].includes(config.gcode_flavor);

  let plates = '', info = '';
  const gcodeFiles: string[] = [];
  for (const plate of elements(settings, 'plate')) {
    const number = Number(readMetadata(plate, 'plater_id'));
    const plateStats = statistics.get(number - 1);
    const gcodeFile = plateStats === undefined ? '' : `Metadata/plate_${number}.gcode`;
    plates += plate.replace(/^ *<model_instance>[\s\S]*?<\/model_instance>\n/gm, '')
      .replace(/^ *<\/plate>/m, end => metadata('gcode_file', gcodeFile) + end);
    if (plateStats === undefined) continue;
    gcodeFiles.push(gcodeFile);

    const copies = new Map<string, number>();
    const objects = elements(plate, 'model_instance').map(instance => {
      const object = readMetadata(instance, 'object_id');
      const copy = copies.get(object) ?? 0;
      copies.set(object, copy + 1);
      const name = names.get(object) ?? '';
      const shown = labelled ? label(`${label(name)}_id_${copies.size - 1}_copy_${copy}`) : name;
      return `    <object identify_id="${readMetadata(instance, 'identify_id')}" name="${escapeXml(shown)}" skipped="false" />\n`;
    });
    info += `  <plate>\n${metadata('index', number)}${metadata('nozzle_diameters', config.nozzle_diameter ?? '')}` +
      `${objects.join('')}${plateStats}  </plate>\n`;
  }

  const files: Record<string, Uint8Array> = {};
  for (const [name, bytes] of Object.entries(project)) {
    if (!name.startsWith('3D/') && !/^Metadata\/plate_\d+\.gcode/.test(name)) files[name] = bytes;
  }
  files['3D/3dmodel.model'] = strToU8(strFromU8(project['3D/3dmodel.model'])
    .replace(/<resources>[\s\S]*<\/build>/, '<resources>\n </resources>\n <build/>'));
  files['Metadata/model_settings.config'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${plates}</config>\n`);
  files['Metadata/slice_info.config'] = strToU8(strFromU8(project['Metadata/slice_info.config'])
    .replace('</config>', () => `${info}</config>`));
  files['Metadata/_rels/model_settings.config.rels'] = strToU8('<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n' + gcodeFiles.map((file, i) =>
      ` <Relationship Target="/${file}" Id="rel-${i + 1}" Type="http://schemas.bambulab.com/package/2021/gcode"/>\n`).join('') + '</Relationships>');
  return files;
}

/** A package that takes the plates one by one, so only the compressed copy of their G-code stays in memory. */
function slicedPackage() {
  const revision = useAppStore.getState().sliceRevision;
  const statistics = new Map<number, string>();
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => { if (error) throw error; chunks.push(chunk); });
  const add = (name: string, bytes: Uint8Array) => {
    const file = new ZipDeflate(name);
    zip.add(file);
    file.push(bytes, true);
  };
  return {
    async addPlate(result: SliceResult) {
      const plateIndex = result.plateIndex ?? 0;
      const gcode = await getOrBuildGcodeWithThumbnails(result.gcode, { plateIndex, currentConfig: useAppStore.getState().currentConfig });
      const name = `Metadata/plate_${plateIndex + 1}.gcode`;
      add(name, gcode);
      add(`${name}.md5`, strToU8(md5(gcode)));
      statistics.set(plateIndex, plateStatistics(result));
    },
    async download(suffix = '') {
      const engine = await getEngine();
      let project: Record<string, Uint8Array>;
      try {
        await engine.call('saveProject', { path: STAGING });
        project = unzipSync(new Uint8Array(await engine.readFile(STAGING)), { filter: file => !file.name.startsWith('3D/Objects/') });
      } finally {
        await engine.writeFile(STAGING, new Uint8Array());
      }
      for (const [name, bytes] of Object.entries(packageFiles(project, statistics))) add(name, bytes);
      zip.end();
      await afterChanges(() => {
        assertInStep();
        const { sliceRevision, modelFile } = useAppStore.getState();
        if (sliceRevision !== revision) throw new Error(translate('The project changed during the export. Please export it again.'));

        const name = `${sanitizeFileName(modelFile?.name.replace(/\.[^.]+$/, '') || 'plate')}${suffix}.gcode.3mf`;
        const url = URL.createObjectURL(new Blob(chunks as BlobPart[], { type: 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast(`Exported plate sliced file: ${name}`, 'success');
      });
    }
  };
}

export async function exportPlateSlicedFile(): Promise<void> {
  const started = await afterChanges(() => {
    const { sliceResult } = useAppStore.getState();
    if (!sliceResult?.gcode || sliceResult.plateIndex !== usePlatesStore.getState().activePlateIndex) return undefined;
    return { sliceResult, sliced: slicedPackage() };
  });
  if (!started) {
    showToast('No sliced result to export. Please slice the plate first.', 'error');
    return;
  }
  try {
    await started.sliced.addPlate(started.sliceResult);
    await started.sliced.download();
  } catch (error) {
    showToast(`Failed to export plate sliced file: ${error instanceof Error ? error.message : String(error)}`, 'error');
  }
}

let exportingAll = false;

/** Slice each occupied plate before exporting, so no stale cached G-code enters the package. */
export async function exportAllPlateSlicedFiles(): Promise<void> {
  if (exportingAll) return;
  exportingAll = true;
  try {
    await changesSettled();
    const app = useAppStore.getState();
    if (app.isSlicing || app.isModelLoading || !app.isEngineReady) return;
    const plates = await usePlatesStore.getState().fetchPlates();
    const blocked = slicePrerequisites(useAppStore.getState(), useHistoryStore.getState().isRestoring);
    if (blocked) throw new Error(blocked);
    const occupied = plates.filter(plate => plate.instances.length);
    if (!occupied.length) throw new Error('No occupied plates to export');
    const sliced = slicedPackage();
    for (const plate of occupied) {
      // Slicing reports its own failure and cancellation.
      if (!await usePlatesStore.getState().slicePlate(plate.index)) return;
      const result = useAppStore.getState().sliceResult;
      if (!result?.gcode || result.plateIndex !== plate.index) throw new Error('Missing sliced plate result');
      await sliced.addPlate(result);
    }
    // Slicing needs an idle app, so the busy gate covers only the packaging.
    useAppStore.setState({ isModelLoading: true });
    try {
      await sliced.download('_all_plates');
    } finally {
      useAppStore.setState({ isModelLoading: false });
    }
  } catch (error) {
    showToast(`Failed to export sliced plates: ${error instanceof Error ? error.message : String(error)}`, 'error');
  } finally {
    exportingAll = false;
  }
}
