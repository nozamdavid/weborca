import { confirmDialog } from '../components/ModalBackdrop';
import { translate } from '../i18n';
import { scaleBounds } from '../plate/multiScale';
import { parseMeshBuffer } from '../plate/plateStore';
import type { BedConfig, MeshBufferData, PlateInstance, PlateObject } from '../plate/types';
import { showToast } from '../shell/toastStore';
import { getEngine } from './orcaEngine';

const YES_NO = { confirmLabel: 'Yes', cancelLabel: 'No' };

/** Volume thresholds in mm³ from desktop: Model::looks_like_saved_in_meters and looks_like_imperial_units. */
const UNITS = [{ below: 0.008, scale: 1000 }, { below: 8, scale: 25.4 }];
const ZERO_VOLUME = 1e-10;

/** The solid parts of an object in its own coordinates. */
async function solidMesh(objectId: number): Promise<MeshBufferData> {
  const engine = await getEngine();
  const { path, buffer, volumes } = await engine.getMesh(objectId);
  // The file would stay in the worker's memory.
  await engine.writeFile(path, new Uint8Array());
  return { ...parseMeshBuffer(buffer), volumes };
}

/** The solid volume in mm³ as desktop counts it (ModelObject::get_object_stl_stats): scaled like the first instance. */
async function solidVolume({ id, instances }: PlateObject): Promise<number> {
  const { positions, indices, volumes = [] } = await solidMesh(id);
  let total = 0;
  for (const { firstFacet, facetCount } of volumes) {
    // Tetrahedra from one corner of the part to every triangle.
    const origin = indices[firstFacet * 3] * 3;
    const at = (vertex: number, axis: number) => positions[vertex * 3 + axis] - positions[origin + axis];
    let part = 0;
    for (let i = firstFacet * 3; i < (firstFacet + facetCount) * 3; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      part += at(a, 0) * (at(b, 1) * at(c, 2) - at(b, 2) * at(c, 1))
        + at(a, 1) * (at(b, 2) * at(c, 0) - at(b, 0) * at(c, 2))
        + at(a, 2) * (at(b, 0) * at(c, 1) - at(b, 1) * at(c, 0));
    }
    total += Math.abs(part) / 6;
  }
  return total * instances[0].scale.reduce((product, scale) => product * scale, 1);
}

async function scaleInstances(objectId: number, instances: PlateInstance[], factor: number): Promise<void> {
  const engine = await getEngine();
  for (const instance of instances) {
    instance.scale = instance.scale.map(scale => scale * factor) as PlateInstance['scale'];
    await engine.call('setInstanceTransform', { objectId, instanceId: instance.id, scale: instance.scale });
  }
}

/**
 * Asks what desktop asks about imported models that are tiny or far larger than the bed (Plater::load_files). The
 * models are in the project already, so a failure here only skips the question.
 */
export async function offerImportScaling(...args: Parameters<typeof askImportScaling>): Promise<void> {
  await askImportScaling(...args).catch(err => console.warn('[import] could not check the size:', err));
}

async function askImportScaling(fileName: string, objects: PlateObject[], bed: Pick<BedConfig, 'width' | 'depth'>): Promise<void> {
  const volumes = new Map<number, number>();
  for (const object of objects) volumes.set(object.id, await solidVolume(object));
  const smallerThan = (limit: number) => objects.filter(({ id }) => volumes.get(id)! > ZERO_VOLUME && volumes.get(id)! < limit);
  const unit = UNITS.find(({ below }) => smallerThan(below).length);
  if (unit && await confirmDialog({
    ...YES_NO, title: 'Object too small',
    message: translate('The object from file %s is too small, and may be in meters or inches.\nDo you want to scale to millimeters?').replace('%s', () => fileName)
  })) {
    for (const { id, instances } of smallerThan(unit.below)) await scaleInstances(id, instances, unit.scale);
    const all: PlateObject[] = await (await getEngine()).listObjects();
    objects = all.filter(({ id }) => volumes.has(id));
  }

  // Desktop leaves a margin of 1 mm on every side.
  const ratioOf = (x: number, y: number) => Math.max(x / (bed.width - 2), y / (bed.depth - 2));
  for (const { id, name, instances, size } of objects) {
    // The size spans all instances, so none of them is larger.
    if (ratioOf(size[0], size[1]) <= 10) continue;
    const mesh = await solidMesh(id);
    for (const instance of instances) {
      const { min, max } = scaleBounds(instance, mesh);
      const ratio = ratioOf(max.x - min.x, max.y - min.y);
      if (ratio > 10000) {
        // Coordinates beyond this overflow in the slicer, so desktop does not let the user refuse either.
        showToast(translate('{{name}} is too large and was scaled down to fit the print bed.', { name }), 'info');
        await scaleInstances(id, instances, 1 / ratio);
        break;
      }
      if (ratio > 10 && await confirmDialog({
        ...YES_NO, title: 'Object too large',
        message: 'Your object appears to be too large, do you want to scale it down to fit the print bed automatically?'
      })) await scaleInstances(id, [instance], 1 / ratio);
    }
  }
}
