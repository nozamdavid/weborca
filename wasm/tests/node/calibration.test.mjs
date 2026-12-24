import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEngineCore } from '../../web/engine-core.js';
import { normalizeGcode } from '../lib/gcode_hash.mjs';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import draco3d from 'draco3d';
import { unzipSync, zipSync, strFromU8, strToU8 } from '../../app/node_modules/fflate/esm/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const modulePath = process.env.ORCA_ENGINE_MODULE
  ? path.resolve(process.env.ORCA_ENGINE_MODULE)
  : path.join(
      repoRoot,
      'wasm',
      'build',
      'orca-wasm64',
      'wasm',
      'engine',
      'orca_engine.mjs'
    );

const bundleDir = path.join(repoRoot, 'wasm', 'build', 'tests-node');
const scratchDir = path.join(bundleDir, 'scratch');

async function decodeDraco(dracoPath) {
  const drcBuffer = fs.readFileSync(dracoPath);
  const draco = await draco3d.createDecoderModule();
  const decoder = new draco.Decoder();
  const decoderBuffer = new draco.DecoderBuffer();
  decoderBuffer.Init(new Int8Array(drcBuffer), drcBuffer.byteLength);
  
  const geometryType = decoder.GetEncodedGeometryType(decoderBuffer);
  if (geometryType !== draco.TRIANGULAR_MESH) throw new Error('Not mesh');
  
  const mesh = new draco.Mesh();
  const status = decoder.DecodeBufferToMesh(decoderBuffer, mesh);
  if (!status.ok() || mesh.ptr === 0) throw new Error('Failed');
  
  const numFaces = mesh.num_faces();
  const posAttrib = decoder.GetAttributeByUniqueId(mesh, draco.POSITION);
  const posArray = new draco.DracoFloat32Array();
  decoder.GetAttributeFloatForAllPoints(mesh, posAttrib, posArray);
  
  const stlBuffer = new ArrayBuffer(84 + numFaces * 50);
  const stlView = new DataView(stlBuffer);
  stlView.setUint32(80, numFaces, true);
  
  let offset = 84;
  const faceIndices = new draco.DracoInt32Array();
  for (let i = 0; i < numFaces; i++) {
    decoder.GetFaceFromMesh(mesh, i, faceIndices);
    const i0 = faceIndices.GetValue(0), i1 = faceIndices.GetValue(1), i2 = faceIndices.GetValue(2);
    offset += 12; // skip normal
    stlView.setFloat32(offset, posArray.GetValue(i0 * 3), true); offset += 4;
    stlView.setFloat32(offset, posArray.GetValue(i0 * 3 + 1), true); offset += 4;
    stlView.setFloat32(offset, posArray.GetValue(i0 * 3 + 2), true); offset += 4;
    stlView.setFloat32(offset, posArray.GetValue(i1 * 3), true); offset += 4;
    stlView.setFloat32(offset, posArray.GetValue(i1 * 3 + 1), true); offset += 4;
    stlView.setFloat32(offset, posArray.GetValue(i1 * 3 + 2), true); offset += 4;
    stlView.setFloat32(offset, posArray.GetValue(i2 * 3), true); offset += 4;
    stlView.setFloat32(offset, posArray.GetValue(i2 * 3 + 1), true); offset += 4;
    stlView.setFloat32(offset, posArray.GetValue(i2 * 3 + 2), true); offset += 4;
    offset += 2;
  }
  
  draco.destroy(faceIndices);
  draco.destroy(posArray);
  draco.destroy(mesh);
  draco.destroy(decoder);
  draco.destroy(decoderBuffer);
  return new Uint8Array(stlBuffer);
}

const range = (start, end, step) => {
  const n = Math.round(Math.abs(end - start) / step);
  return Array.from({ length: n + 1 }, (_, i) => +(start + Math.sign(end - start) * i * step).toFixed(4));
};
const paValues = (gcode) =>
  [...new Set([...gcode.matchAll(/(?:SET_PRESSURE_ADVANCE ADVANCE=|M900 K)([0-9.]+)/g)].map((m) => +m[1]))];
const feedrates = (gcode) => new Set([...gcode.matchAll(/ F([0-9.]+)/g)].map((m) => +m[1]));
const maxZ = (gcode) => Math.max(0, ...[...gcode.matchAll(/^G1 Z([0-9.]+)/gm)].map((m) => +m[1]));

/** Values of `pattern`'s first capture group in order of appearance, with repeats collapsed. */
const series = (gcode, pattern) => {
  const values = [...gcode.matchAll(pattern)].map((m) => +m[1]);
  return values.filter((v, i) => i === 0 || v !== values[i - 1]);
};
const assertRamp = (values, start, end, tolerance, what) => {
  assert.ok(values.length > 20, `${what}: expected a ramp, got ${values.length} values`);
  assert.ok(Math.abs(values[0] - start) < 1e-6, `${what} starts at ${start}, got ${values[0]}`);
  assert.ok(Math.abs(values.at(-1) - end) <= tolerance, `${what} ends near ${end}, got ${values.at(-1)}`);
  values.slice(1).forEach((v, i) => assert.ok(v >= values[i], `${what} never goes down (${values[i]} -> ${v})`));
};

describe('Calibration Engine Operations', () => {
  let core;

  // Calibrations are sliced as setupCalibration leaves them: nothing moves them first, here or in the app.
  const sliceOnBed = (outPath) => core.call('slice', { plateIndex: 0, outPath });
  // loadModel keeps the mesh's own coordinates, which are at the bed corner for the calibration meshes.
  const centreLoadedModel = async () => core.call('placeObjects', {
    objectIds: (await core.call('listObjects', {})).map((o) => o.id),
    plateIndex: 0
  });

  before(async () => {
    fs.mkdirSync(scratchDir, { recursive: true });
    const resJsonPath = path.join(bundleDir, 'resources.json');
    if (!['resources.json', 'profiles/Voron.json', 'profiles/OrcaFilamentLibrary.json', 'profiles/BBL.json'].every(file => fs.existsSync(path.join(bundleDir, file)))) {
      const packScript = path.join(repoRoot, 'wasm', 'web', 'tools', 'pack_profiles.mjs');
      execFileSync(process.execPath, [packScript, repoRoot, bundleDir, 'Voron', 'OrcaFilamentLibrary', 'BBL'], {
        stdio: 'inherit'
      });
    }

    const mod = await import(modulePath);
    const moduleFactory = mod.createOrcaEngine || mod.default;

    core = await createEngineCore({
      moduleFactory,
      getResourceBaseUrl: () => `file://${bundleDir}/`,
      bundleVendor: 'Voron',
      bundleFilaments: ['OrcaFilamentLibrary']
    });

    const voronJsonPath = path.join(bundleDir, 'profiles', 'Voron.json');
    const orcaFilJsonPath = path.join(bundleDir, 'profiles', 'OrcaFilamentLibrary.json');
    const bblJsonPath = path.join(bundleDir, 'profiles', 'BBL.json');
    await core.addVendorBundle(JSON.parse(fs.readFileSync(resJsonPath, 'utf8')));
    await core.addVendorBundle(JSON.parse(fs.readFileSync(orcaFilJsonPath, 'utf8')));
    await core.addVendorBundle(JSON.parse(fs.readFileSync(voronJsonPath, 'utf8')));
    await core.addVendorBundle(JSON.parse(fs.readFileSync(bblJsonPath, 'utf8')));

    await core.call('init', { resourcesDir: '/resources', dataDir: '/data' });
    console.log("init done");
    try {
        await core.call('loadVendors', {});
        console.log("loadVendors done");
    } catch(e) {
        console.log("loadVendors error: ", e);
    }
    try {
        await core.call('selectPresets', {
          printer: 'Voron 2.4 300 0.4 nozzle',
          process: '0.20mm Standard @Voron',
          filaments: ['Generic PLA @System']
        });
        console.log("selectPresets done");
    } catch(e) {
        console.log("selectPresets error: ", e);
    }


  });

  after(() => {
    if (core) core.dispose();
  });

  const getDrc = async (drcPath, memPath) => {
     const absDrc = path.join(repoRoot, 'resources', drcPath);
     const buf = await decodeDraco(absDrc);
     await core.writeFile(memPath, buf);
  };

  test('PA Tower', async () => {
    await getDrc('calib/pressure_advance/tower_with_seam.drc', '/MEMFS/pa_tower.stl');
    await core.call('setupCalibration', {
        mode: 3, // Calib_PA_Tower
        start: 0,
        end: 0.1,
        step: 0.002,
        extruder_id: 0,
        meshes: {
           "tower_with_seam.drc": "/MEMFS/pa_tower.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out.gcode'));
    
    // Assert M900 or SET_PRESSURE_ADVANCE steps
    assert.deepEqual(paValues(gcode), range(0, 0.1, 0.002));
  });
  
  test('PA Line', async () => {
    await getDrc('calib/pressure_advance/pressure_advance_test.drc', '/MEMFS/pa_line.stl');
    await core.call('setupCalibration', {
        mode: 1, // Calib_PA_Line
        start: 0,
        end: 0.1,
        step: 0.002,
        extruder_id: 0,
        print_numbers: true,
        meshes: {
           "pressure_advance_test.drc": "/MEMFS/pa_line.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out_line.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_line.gcode'));
    
    assert.deepEqual(paValues(gcode), range(0, 0.1, 0.002));
  });

  test('PA Pattern', async () => {
    // pattern doesn't need external mesh, it uses handle cube
    await core.call('setupCalibration', {
        mode: 2, // Calib_PA_Pattern
        start: 0,
        end: 0.08,
        step: 0.005,
        extruder_id: 0,
        print_numbers: true,
        accelerations: [500],
        speeds: [100],
        meshes: {}
    });
    const res = await sliceOnBed('/MEMFS/out_pattern.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_pattern.gcode'));
    
    assert.deepEqual(paValues(gcode), range(0, 0.08, 0.005));
  });

  test('Temperature Tower', async () => {
    await getDrc('calib/temperature_tower/temperature_tower.drc', '/MEMFS/temp.stl');
    await core.call('setupCalibration', {
        mode: 6, // Calib_Temp_Tower
        start: 230,
        end: 190,
        step: 5,
        extruder_id: 0,
        nozzle_based_resize: true,
        meshes: {
           "temperature_tower.drc": "/MEMFS/temp.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out_temp.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_temp.gcode'));
    
    const temps = [...new Set([...gcode.matchAll(/M104 S([0-9]+)/g)].map((m) => +m[1]))];
    assert.deepEqual(temps, range(230, 190, 5));
    // Desktop cuts the tower to one 10 mm block per temperature.
    assert.ok(Math.abs(maxZ(gcode) - 90) < 0.5, `tower height ${maxZ(gcode)}`);
    // Nothing left over from the PA pattern calibration that ran before.
    assert.ok(paValues(gcode).length <= 1, `stray PA values ${paValues(gcode)}`);
  });

  test('Retraction Tower', async () => {
    await getDrc('calib/retraction/retraction_tower.drc', '/MEMFS/ret.stl');
    await core.call('setupCalibration', {
        mode: 9, // Calib_Retraction_tower
        start: 0,
        end: 2,
        step: 0.1,
        extruder_id: 0,
        meshes: {
           "retraction_tower.drc": "/MEMFS/ret.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out_ret.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_ret.gcode'));
    const lengths = new Set([...gcode.matchAll(/^G1 E-([0-9.]+)/gm)].map((m) => +m[1]));
    for (const len of range(0, 2, 0.1).slice(1)) assert.ok(lengths.has(len), `retraction ${len} missing`);
  });
  
  test('Max Volumetric Speed', async () => {
    await getDrc('calib/volumetric_speed/SpeedTestStructure.drc', '/MEMFS/max_vol.stl');
    await core.call('setupCalibration', {
        mode: 7, // Calib_Vol_speed_Tower
        start: 5,
        end: 20,
        step: 0.5,
        extruder_id: 0,
        meshes: {
           "SpeedTestStructure.drc": "/MEMFS/max_vol.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out_max_vol.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_max_vol.gcode'));
    // One feed rate per volumetric step: 5..20 mm³/s in 0.5 steps maps to F1620..F3180 in steps of 60 for this structure.
    const f = feedrates(gcode);
    const ramp = range(5, 20, 0.5).map((_, i) => 1620 + 60 * i).filter((v) => v <= 3180);
    for (const v of ramp) assert.ok(f.has(v), `feed rate F${v} missing`);
  });
  
  test('VFA Tower', async () => {
    await getDrc('calib/vfa/vfa.drc', '/MEMFS/vfa.stl');
    await core.call('setupCalibration', {
        mode: 8, // Calib_VFA_Tower
        start: 40,
        end: 200,
        step: 10,
        extruder_id: 0,
        nozzle_based_resize: true,
        vfa_layer_height: 0,
        meshes: {
           "vfa.drc": "/MEMFS/vfa.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out_vfa.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_vfa.gcode'));
    const f = feedrates(gcode);
    for (const speed of range(40, 200, 10)) assert.ok(f.has(speed * 60), `VFA speed ${speed} mm/s missing`);
  });


  test('Input Shaping Frequency Test', async () => {
    await getDrc('calib/input_shaping/ringing_tower.drc', '/MEMFS/ringing_tower.stl');
    await core.call('setupCalibration', {
        mode: 10, // Calib_Input_shaping_freq
        start: 0.15, // Damping factor!
        test_model: 0,
        freqStartX: 15,
        freqEndX: 60,
        freqStartY: 15,
        freqEndY: 60,
        meshes: {
           "ringing_tower.drc": "/MEMFS/ringing_tower.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out_isfreq.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_isfreq.gcode'));
    
    // The frequency ramps from freqStart to freqEnd along the tower; X and Y move together here.
    assertRamp(series(gcode, /SHAPER_FREQ_X=([0-9.]+) SHAPER_FREQ_Y=[0-9.]+/g), 15, 60, 0.7, 'shaper frequency');
    assert.deepEqual(series(gcode, /SET_INPUT_SHAPER DAMPING_RATIO_X=([0-9.]+)/g), [0.15], 'the damping ratio stays at the requested value');
  });

  test('Input Shaping Damping Test', async () => {
    await getDrc('calib/input_shaping/ringing_tower.drc', '/MEMFS/ringing_tower.stl');
    await core.call('setupCalibration', {
        mode: 11, // Calib_Input_shaping_damp
        start: 0.05, // damp start
        end: 0.15, // damp end
        test_model: 0,
        freqStartX: 30,
        freqStartY: 30,
        shaper_type: "MZV",
        meshes: {
           "ringing_tower.drc": "/MEMFS/ringing_tower.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out_isdamp.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_isdamp.gcode'));
    
    assert.ok(gcode.includes('SET_INPUT_SHAPER SHAPER_TYPE=MZV SHAPER_FREQ_X=30.00'), 'sets the shaper type and X frequency');
    assert.ok(gcode.includes('SET_INPUT_SHAPER SHAPER_TYPE=MZV SHAPER_FREQ_Y=30.00'), 'sets the shaper type and Y frequency');
    assertRamp(series(gcode, /SET_INPUT_SHAPER DAMPING_RATIO_X=([0-9.]+) DAMPING_RATIO_Y=[0-9.]+/g), 0.05, 0.15, 0.003, 'damping ratio');
  });

  test('Cornering Test', async () => {
    await getDrc('calib/cornering/SCV-V2.drc', '/MEMFS/scvv2.stl');
    await core.call('setupCalibration', {
        mode: 12, // Calib_Cornering
        start: 1, // jerk start
        end: 10, // jerk end
        test_model: 2, // SCV-V2
        meshes: {
           "SCV-V2.drc": "/MEMFS/scvv2.stl"
        }
    });
    const res = await sliceOnBed('/MEMFS/out_corner.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_corner.gcode'));
    
    // Klipper's square corner velocity ramps from the start value to the end value.
    assertRamp(series(gcode, /SET_VELOCITY_LIMIT SQUARE_CORNER_VELOCITY=([0-9.]+)/g), 1, 10, 0.3, 'square corner velocity');
  });


  test('Reset Calibration Mode', async () => {
    // calib mode is cleared on loadModel
    await core.writeFile('/MEMFS/cube.stl', await decodeDraco(path.join(repoRoot, 'resources/calib/pressure_advance/pressure_advance_test.drc')));
    await core.call('loadModel', { path: '/MEMFS/cube.stl' });
    await centreLoadedModel();
    const res = await sliceOnBed('/MEMFS/out_normal.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_normal.gcode'));
    
    // The PA ramp is gone; like desktop, the calibration's preset edits (PA enabled at 0) remain.
    assert.ok(paValues(gcode).length <= 1, `PA ramp still present: ${paValues(gcode)}`);
  });

  test('openProject leaves calibration mode', async () => {
    await core.call('setupCalibration', {
      mode: 3, start: 0, end: 0.1, step: 0.002, extruder_id: 0,
      meshes: { 'tower_with_seam.drc': '/MEMFS/pa_tower.stl' }
    });
    await core.call('loadModel', { path: '/MEMFS/cube.stl' });
    await centreLoadedModel();
    await core.call('saveProject', { path: '/MEMFS/plain.3mf' });
    await core.call('setupCalibration', {
      mode: 3, start: 0, end: 0.1, step: 0.002, extruder_id: 0,
      meshes: { 'tower_with_seam.drc': '/MEMFS/pa_tower.stl' }
    });
    await core.call('openProject', { path: '/MEMFS/plain.3mf' });
    await sliceOnBed('/MEMFS/out_reopened.gcode');
    const gcode = new TextDecoder().decode(await core.readFile('/MEMFS/out_reopened.gcode'));
    assert.ok(paValues(gcode).length <= 1, `PA ramp still present: ${paValues(gcode)}`);
  });

  test('calibration keeps the pressure advance the user set', async () => {
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System']
    });
    await core.call('setOptions', { options: { enable_pressure_advance: '1', pressure_advance: '0.045' } });
    await getDrc('calib/temperature_tower/temperature_tower.drc', '/MEMFS/temp.stl');
    await core.call('setupCalibration', {
      mode: 6, start: 230, end: 190, step: 5, extruder_id: 0,
      meshes: { 'temperature_tower.drc': '/MEMFS/temp.stl' }
    });
    const { enable_pressure_advance, pressure_advance } = await core.call('getConfig');
    assert.deepEqual([enable_pressure_advance, pressure_advance], ['1', '0.045']);
  });

  const x1c = (nozzle = '0.4') => core.call('selectPresets', {
    printer: `Bambu Lab X1 Carbon ${nozzle} nozzle`,
    process: nozzle === '0.4' ? '0.20mm Standard @BBL X1C' : '0.40mm Standard @BBL X1C 0.8 nozzle',
    filaments: ['Bambu PLA Basic @BBL X1C']
  });

  test('calibration models load on the middle of any bed', async () => {
    const kinds = {
      'pressure_advance/pressure_advance_test.drc': { mode: 1, start: 0, end: 0.1, step: 0.002 },
      'pressure_advance/tower_with_seam.drc': { mode: 3, start: 0, end: 0.1, step: 0.002 },
      'temperature_tower/temperature_tower.drc': { mode: 6, start: 230, end: 190, step: 5 },
      'volumetric_speed/SpeedTestStructure.drc': { mode: 7, start: 5, end: 20, step: 0.5 },
      'vfa/vfa.drc': { mode: 8, start: 40, end: 200, step: 10, vfa_layer_height: 0 },
      'retraction/retraction_tower.drc': { mode: 9, start: 0, end: 2, step: 0.1 },
      'input_shaping/ringing_tower.drc': { mode: 10, start: 0.15, test_model: 0, freqStartX: 15, freqEndX: 60, freqStartY: 15, freqEndY: 60 },
      'cornering/SCV-V2.drc': { mode: 12, start: 1, end: 10, test_model: 2 }
    };
    const beds = [
      // An X1C has an excluded area in the front left corner.
      [() => x1c(), [128, 128]],
      // A bed with its origin in the middle, as on delta printers.
      [async () => {
        await x1c();
        await core.call('setOptions', { options: { printable_area: '-150x-150,150x-150,150x150,-150x150', bed_exclude_area: '' } });
      }, [0, 0]]
    ];
    for (const [select, centre] of beds) {
      await select();
      for (const [drc, args] of Object.entries(kinds)) {
        await getDrc(`calib/${drc}`, '/MEMFS/kind.stl');
        await core.call('setupCalibration', { extruder_id: 0, ...args, meshes: { [path.basename(drc)]: '/MEMFS/kind.stl' } });
        const [object] = await core.call('listObjects', {});
        assert.deepEqual(object.instances[0].offset.slice(0, 2), centre, drc);
      }
      await getDrc('calib/retraction/retraction_tower.drc', '/MEMFS/kind.stl');
      await core.call('setupCalibration', { mode: 9, start: 0, end: 2, step: 0.1, extruder_id: 0, meshes: { 'retraction_tower.drc': '/MEMFS/kind.stl' } });
      assert.ok((await sliceOnBed('/MEMFS/out_bed.gcode')).layers > 0);
    }
  });

  /** The app's flow rate calibration, run against this engine. */
  const flowRateCalibration = async () => {
    const stubs = {
      orcaEngine: `const core = () => globalThis.__flow.core;
        export const getEngine = async () => core();
        export const loadModel = (name, bytes) => core().loadModel(name, bytes);
        export const getObjectTree = () => core().call('getObjectTree', {});
        export const getConfig = () => core().call('getConfig', {});
        export const setObjectConfig = args => core().call('setObjectConfig', args);
        export const setInstanceTransform = args => core().call('setInstanceTransform', args);
        export const setOptions = options => core().call('setOptions', { options });`,
      appStore: `export const useAppStore = { getState: () => ({ currentConfig: globalThis.__flow.config, activeFilamentSlot: 0 }), setState() {} };`,
      plateStore: `export const usePlateStore = { getState: () => ({ refreshObjects: async () => {} }) };`,
      platesStore: `export const usePlatesStore = { getState: () => ({ activePlateIndex: 0 }) };`,
      objectListStore: `export const useObjectListStore = { getState: () => ({ refreshTree: async () => {} }) };`,
      calibrationRunner: `export const withCalibrationProjectSafety = (name, run) => run(); export const printWithSlot = async () => {};`
    };
    const { outputFiles } = await build({
      entryPoints: [path.join(repoRoot, 'wasm/app/src/calibration/flowRateCalibration.ts')],
      bundle: true,
      format: 'esm',
      write: false,
      plugins: [{
        name: 'stubs',
        setup(b) {
          b.onResolve({ filter: /^\./ }, (args) => path.basename(args.path) in stubs ? { path: path.basename(args.path), namespace: 'stub' } : undefined);
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: stubs[args.path] }));
        }
      }]
    });
    return import(`data:text/javascript,${encodeURIComponent(outputFiles[0].text)}`);
  };

  test('flow rate plates slice as the app loads them, also beside the excluded area', async () => {
    const { runFlowRateCalibration } = await flowRateCalibration();
    for (const [nozzle, pass] of [['0.4', 1], ['0.4', 2], ['0.8', 2]]) {
      await x1c(nozzle);
      await core.call('resetOptions', {});
      globalThis.__flow = { core, config: await core.call('getConfig') };
      const asset = fs.readFileSync(path.join(repoRoot, `wasm/app/public/calibration/flowrate-test-pass${pass}.3mf`));
      await runFlowRateCalibration(pass, 'archimedeanchords', new Uint8Array(asset).buffer);

      const objects = await core.call('listObjects', {});
      const boxes = objects.map((o) => ({ at: o.instances[0].offset, size: o.size }));
      for (const [i, a] of boxes.entries())
        for (const b of boxes.slice(i + 1))
          assert.ok([0, 1].some((k) => Math.abs(a.at[k] - b.at[k]) >= (a.size[k] + b.size[k]) / 2 - 0.01),
            `nozzle ${nozzle} pass ${pass}: chips overlap at ${a.at} and ${b.at}`);
      assert.ok((await sliceOnBed('/MEMFS/out_flow.gcode')).layers >= 10, `nozzle ${nozzle} pass ${pass}`);
    }
  });

  const voron = async () => {
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System']
    });
    await core.call('resetOptions', {});
  };
  const sliced = async () => {
    await sliceOnBed('/MEMFS/state.gcode');
    return new TextDecoder().decode(await core.readFile('/MEMFS/state.gcode'));
  };
  const tower = async () => {
    await getDrc('calib/temperature_tower/temperature_tower.drc', '/MEMFS/temp.stl');
    await core.call('setupCalibration', {
      mode: 6, start: 230, end: 190, step: 5, meshes: { 'temperature_tower.drc': '/MEMFS/temp.stl' }
    });
  };
  const pattern = () => core.call('setupCalibration', {
    mode: 2, start: 0, end: 0.04, step: 0.005, print_numbers: true, accelerations: [500], speeds: [100], meshes: {}
  });
  // A new object that is not the calibration's.
  const drawObject = () => core.call('addSvg', {
    svgText: '<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="20mm" viewBox="0 0 20 20"><rect width="20" height="20"/></svg>',
    depth: 4
  });
  const deleteAll = async () => {
    for (const object of await core.call('listObjects', {})) await core.call('deleteObject', { objectId: object.id });
  };
  const deletePattern = async () => {
    for (const object of await core.call('listObjects', {}))
      if (object.name.startsWith('pa_pattern_')) await core.call('deleteObject', { objectId: object.id });
  };
  const eventList = async () => (await core.call('getLayerEvents', { plateIndex: 0 })).events.map((event) => [event.printZ, event.type]);
  const temperatures = (gcode) => new Set([...gcode.matchAll(/^M104 S(\d+)/gm)].map((match) => match[1]).filter((s) => s !== '0'));
  const paLines = (gcode) => (gcode.match(/^SET_PRESSURE_ADVANCE|^M900/gm) || []).length;

  test('a calibration ends with its objects and leaves the user\'s layer events', async () => {
    await voron();
    await tower();
    await deleteAll();
    assert.equal(await core.call('getCalibration', {}), null);
    await drawObject();
    await core.call('placeObjects', { objectIds: (await core.call('listObjects', {})).map((o) => o.id), plateIndex: 0 });
    assert.ok(temperatures(await sliced()).size <= 2, 'no tower temperature steps');

    await voron();
    await pattern();
    const { events } = await core.call('getLayerEvents', { plateIndex: 0 });
    assert.ok(events.length > 1);
    await core.call('setLayerEvents', { plateIndex: 0, events: [...events, { printZ: 3, type: 'pause' }] });
    await drawObject();
    await deletePattern();
    await core.call('placeObjects', { objectIds: (await core.call('listObjects', {})).map((o) => o.id), plateIndex: 0 });
    assert.deepEqual(await eventList(), [[3, 'pause']]);
    assert.ok(paLines(await sliced()) <= 1, 'no pattern pressure advance');
    // Deleting everything clears the user's events too, as desktop does.
    await deleteAll();
    assert.deepEqual(await eventList(), []);

    // Deleting a plate takes its objects, and the calibration with them.
    await tower();
    await core.call('addPlate', {});
    await core.call('deletePlate', { plateIndex: 0, deleteObjects: true });
    assert.equal(await core.call('getCalibration', {}), null);
  });

  test('a calibration stays on its own plate and is kept by an added model', async () => {
    await voron();
    await tower();
    await core.call('addPlate', {});
    const onPlate1 = async () => {
      await core.call('placeObjects', { objectIds: [(await core.call('listObjects', {})).at(-1).id], plateIndex: 1 });
    };
    const temps = async (plateIndex) => {
      await core.call('slice', { plateIndex, outPath: '/MEMFS/plate.gcode' });
      return temperatures(new TextDecoder().decode(await core.readFile('/MEMFS/plate.gcode'))).size;
    };
    await drawObject();
    await onPlate1();
    assert.ok(await temps(1) <= 2, 'the other plate has no temperature steps');
    await core.writeFile('/MEMFS/added.obj', fs.readFileSync(path.join(repoRoot, 'tests/data/20mm_cube.obj')));
    await core.call('addModel', { path: '/MEMFS/added.obj' });
    await onPlate1();
    assert.ok(await core.call('getCalibration', {}), 'still calibrating');
    assert.ok(await temps(0) > 5, 'the tower keeps its temperature steps');
  });

  test('a reopened pattern takes its layer events with it', async () => {
    for (const forget of [false, true]) {
      await voron();
      await pattern();
      if (forget) await core.call('setCalibration', { calibration: null });
      else {
        await core.call('saveProject', { path: '/MEMFS/pattern.3mf' });
        await core.call('openProject', { path: '/MEMFS/pattern.3mf' });
      }
      await drawObject();
      await deletePattern();
      assert.deepEqual(await eventList(), [], forget ? 'calibration cleared' : 'reopened');
      await core.call('placeObjects', { objectIds: (await core.call('listObjects', {})).map((o) => o.id), plateIndex: 0 });
      assert.ok(paLines(await sliced()) <= 1, 'no pattern pressure advance');
    }
  });

  // Pressure advance changes in one plate's G-code. A plate without a pattern only has the filament's.
  const platePa = async (plateIndex) => {
    await core.call('slice', { plateIndex, outPath: '/MEMFS/plate.gcode' });
    return paLines(new TextDecoder().decode(await core.readFile('/MEMFS/plate.gcode')));
  };
  const lastObject = async () => (await core.call('listObjects', {})).at(-1);
  const toPlate = async (object, plateIndex) =>
    core.call('placeObjects', { objectIds: [object.id], plateIndex });
  const plateCustom = async (plateIndex) => (await core.call('getLayerEvents', { plateIndex })).events
    .filter((event) => event.type === 'custom').map((event) => event.gcode);
  const reopened = async (change, file = 'model_settings.config') => {
    await core.call('saveProject', { path: '/MEMFS/pattern.3mf' });
    const zip = unzipSync(await core.readFile('/MEMFS/pattern.3mf'));
    for (const name of Object.keys(zip))
      if (change && name.endsWith(file)) zip[name] = strToU8(change(strFromU8(zip[name])));
    await core.writeFile('/MEMFS/changed.3mf', zipSync(zip));
    return core.call('openProject', { path: '/MEMFS/changed.3mf' });
  };

  test('a pattern prints only on the plates of its handles', async () => {
    await voron();
    await core.call('addPlate', {});
    await pattern();
    const handle = await lastObject();
    await drawObject();
    await toPlate(await lastObject(), 0);
    await toPlate(handle, 1);
    assert.ok(await platePa(0) <= 1, 'the other object prints without the pattern');
    assert.ok(await platePa(1) > 8, 'the pattern follows its handle');
    assert.deepEqual(await plateCustom(0), []);

    // The mark is saved with the object, whatever it is called, and goes with it.
    await core.call('renameObject', { objectId: handle.id, name: 'pressure' });
    assert.equal((await reopened()).warnings.length, 0);
    assert.ok(await platePa(0) <= 1);
    assert.ok(await platePa(1) > 8, 'reopened');
    const user = '; start pressure advance pattern for layer\nM117 mine';
    await core.call('setLayerEvents', { plateIndex: 1, events: [
      ...(await core.call('getLayerEvents', { plateIndex: 1 })).events, { printZ: 3, type: 'custom', gcode: user }
    ] });
    await core.call('deleteObject', { objectId: (await core.call('listObjects', {})).find((o) => o.name === 'pressure').id });
    assert.deepEqual(await plateCustom(1), [user], 'half a block is the user\'s own G-code');
  });

  test('each pattern handle owns its own block', async () => {
    await voron();
    await core.call('setupCalibration', {
      mode: 2, start: 0, end: 0.04, step: 0.005, print_numbers: true, accelerations: [500], speeds: [50, 100], meshes: {}
    });
    const both = await platePa(0);
    // The second handle is not printable, and then gone.
    let items = 0;
    await reopened((xml) => xml.replace(/printable="1"/g, (value) => (items++ ? 'printable="0"' : value)), '3dmodel.model');
    const one = await platePa(0);
    assert.ok(one > 8 && one < both, `${one} of ${both}`);
    await core.call('deleteObject', { objectId: (await lastObject()).id });
    assert.equal(await platePa(0), one);
  });

  test('a saved pattern without marks is adopted by name, and removed with a warning without a handle', async () => {
    const unmarked = (xml) => xml.replace(/<metadata key="pa_pattern"[^>]*\/>/g, '');
    await voron();
    await pattern();
    const saved = await platePa(0);
    assert.deepEqual((await reopened(unmarked)).warnings, []);
    assert.equal(await platePa(0), saved, 'a desktop project keeps its pattern');

    await pattern();
    const { warnings } = await reopened((xml) => unmarked(xml).replace('value="pa_pattern_', 'value="cube_'));
    assert.deepEqual(warnings.map((warning) => warning.key), ['pa_pattern']);
    assert.deepEqual(await plateCustom(0), []);
    assert.ok(await platePa(0) <= 1);
  });

  test('copies of a calibration object carry the calibration', async () => {
    const temps = async (plateIndex) => {
      await core.call('slice', { plateIndex, outPath: '/MEMFS/plate.gcode' });
      return temperatures(new TextDecoder().decode(await core.readFile('/MEMFS/plate.gcode'))).size;
    };
    const cutAndPaste = async (object) => {
      await core.call('copySelection', { cut: true, instances: [{ objectId: object.id, instanceId: object.instances[0].id }] });
      await core.call('pasteSelection', { offset: [0, 0, 0] });
    };
    // Earlier tests leave their plates behind; the plate copy below needs exactly one.
    for (let count = (await core.call('listPlates', {})).length; count > 1; count--)
      await core.call('deletePlate', { plateIndex: count - 1, deleteObjects: true });
    for (const [name, copy] of [
      ['clone', async (object) => {
        await core.call('cloneObject', { objectId: object.id });
        await core.call('deleteObject', { objectId: object.id });
      }],
      ['cut and paste', cutAndPaste],
      ['plate copy', async () => {
        await core.call('duplicatePlate', { plateIndex: 0 });
        await core.call('deletePlate', { plateIndex: 0, deleteObjects: true });
      }]
    ]) {
      await voron();
      await tower();
      await copy(await lastObject());
      assert.ok(await temps(0) > 5, `tower: ${name}`);
      await pattern();
      await copy(await lastObject());
      assert.ok(await platePa(0) > 8, `pattern: ${name}`);
    }

    // A copied handle on another plate gets its own pattern there.
    await voron();
    await pattern();
    await core.call('duplicatePlate', { plateIndex: 0 });
    assert.ok(await platePa(0) > 8);
    assert.ok(await platePa(1) > 8);
  });

  test('a calibration survives save, open and restore, as in undo', async () => {
    for (const [name, setup] of [['tower', tower], ['pattern', pattern]]) {
      await voron();
      await setup();
      const first = normalizeGcode(await sliced());
      const state = JSON.parse(JSON.stringify(await core.call('getCalibration', {})));
      await core.call('saveProject', { path: '/MEMFS/calib.3mf' });
      await core.call('openProject', { path: '/MEMFS/calib.3mf' });
      assert.equal(await core.call('getCalibration', {}), null, `${name}: opening alone does not restore it`);
      await core.call('setCalibration', { calibration: state });
      assert.equal(normalizeGcode(await sliced()), first, name);
      // The restored state still belongs to the objects.
      await deleteAll();
      assert.equal(await core.call('getCalibration', {}), null, name);
    }
  });

  test('a pressure advance pattern extrudes for the filament of its handle', async () => {
    await voron();
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: Array(2).fill('Generic PLA @System')
    });
    await pattern();
    const [handle] = await core.call('listObjects', {});
    const [{ volumes }] = (await core.call('getObjectTree', {})).objects;
    await core.call('setVolumeExtruder', { objectId: handle.id, volumeId: volumes[0].id, extruder: 2 });
    // What the pattern lays down for the second slot's flow ratio.
    const extruded = async (ratio) => {
      await core.call('setOption', { key: 'filament_flow_ratio', value: ratio, filamentIndex: 1 });
      const gcode = await sliced();
      const blocks = gcode.match(/; start pressure advance pattern[\s\S]*?; end pressure advance pattern/g);
      return [...blocks.join('\n').matchAll(/^G1 X\S+ Y\S+ E([0-9.]+)/gm)].reduce((sum, [, e]) => sum + Number(e), 0);
    };
    const [whole, half] = [await extruded('0.9'), await extruded('0.45')];
    assert.ok(Math.abs(half / whole - 0.5) < 0.01, `${half} of ${whole}`);
  });

  test('calibration towers are sized for the nozzle of the slot', async () => {
    await core.call('selectPresets', {
      printer: 'Bambu Lab H2D 0.4 nozzle', process: '0.20mm Standard @BBL H2D', filaments: ['Bambu PLA Basic @BBL H2D']
    });
    await core.call('setOptions', { options: { nozzle_diameter: '0.4,0.2' } });
    const layerHeight = async (mode, drc, args) => {
      await deleteAll();
      await getDrc(drc, '/MEMFS/nozzle.stl');
      await core.call('setupCalibration', { mode, ...args, extruder_id: 1, meshes: { [path.basename(drc)]: '/MEMFS/nozzle.stl' } });
      return Number((await core.call('getObjectTree', {})).objects[0].config.layer_height);
    };
    assert.equal(await layerHeight(9, 'calib/retraction/retraction_tower.drc', { start: 0, end: 2, step: 0.1 }), 0.1);
    assert.equal(await layerHeight(7, 'calib/volumetric_speed/SpeedTestStructure.drc', { start: 5, end: 20, step: 0.5 }), 0.16);
    await core.call('setupCalibration', {
      mode: 2, start: 0, end: 0.04, step: 0.005, print_numbers: true, accelerations: [500], speeds: [100], extruder_id: 1, meshes: {}
    });
    assert.ok(parseFloat((await core.call('getConfig', {})).line_width) < 0.3, 'the pattern is as wide as its nozzle');
    await core.call('resetOptions', {});
    await deleteAll();
  });

  test('a missing calibration mesh is an error', async () => {
    await voron();
    const setup = (meshes) => core.call('setupCalibration', { mode: 6, start: 230, end: 190, step: 5, meshes });
    await assert.rejects(setup({}), /Calibration model is missing: temperature_tower\.drc/);
    await assert.rejects(setup({ 'temperature_tower.drc': '/MEMFS/nowhere.stl' }), /Calibration model could not be read/);
    assert.equal(await core.call('getCalibration', {}), null);
  });
});
