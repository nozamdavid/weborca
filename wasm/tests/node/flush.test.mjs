/** Flush volumes (wasm/app/src/flush/flushVolume.ts): measured and calculated as in desktop's FlushVolCalc. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { FLUSH_DATA } from '../../app/src/flush/flushData.ts';
import { autoFlushVolumes, colourDistance, flushVolume, parseColour, readFlushVolumes, updateFlushVolumes } from '../../app/src/flush/flushVolume.ts';

const config = (colours, matrix, more) => ({ filament_colour: colours.join(';'), filament_is_support: colours.map(() => '0').join(','),
  nozzle_diameter: '0.4', flush_volumes_matrix: matrix, ...more });

describe('flush volumes', () => {
  test('colours', () => {
    assert.deepEqual(parseColour('#FF8000'), [255, 128, 0]);
    assert.equal(parseColour('nope'), undefined);
  });

  test('dark to light needs far more than light to dark, identical colours the minimum', () => {
    const black = [0, 0, 0];
    const white = [255, 255, 255];
    assert.equal(flushVolume(white, white), 60);
    assert.ok(flushVolume(black, white) > 3 * flushVolume(white, black), `${flushVolume(black, white)} vs ${flushVolume(white, black)}`);
    assert.ok(flushVolume(black, white) <= 20000);
  });

  test('the measured volumes are those of desktop', () => {
    for (const [dataset, name] of ['standard', 'dual_standard', 'dual_highflow'].entries()) {
      const rows = readFileSync(new URL(`../../../resources/flush/flush_data_${name}.txt`, import.meta.url), 'utf8').split('\n')
        .map(line => line.trim().split(/\s+/)).filter(([from, , volume]) => /^#/.test(from) && /^\d+$/.test(volume));
      const { colours, volumes } = FLUSH_DATA[dataset];
      assert.equal(volumes.flat().filter(Boolean).length, rows.length);
      for (const [from, to, volume] of rows)
        assert.equal(volumes[colours.indexOf(from.toUpperCase())]?.[colours.indexOf(to.toUpperCase())], Number(volume), `${name}: ${from} to ${to}`);
    }
  });

  test('a measured pair is used for colours that look alike, on printers with two nozzles without the nozzle rest', () => {
    assert.equal(colourDistance([12, 34, 56], [12, 34, 56]), 0);
    assert.ok(Math.abs(colourDistance([0, 0, 0], [255, 255, 255]) - 100) < 0.01);
    const pair = (colours, more) => autoFlushVolumes(config(colours, '', { nozzle_volume: '107', ...more }))[1];
    const [black, yellow] = [FLUSH_DATA[0].colours.indexOf('#000000'), FLUSH_DATA[0].colours.indexOf('#F4EE2A')];
    const measured = FLUSH_DATA[0].volumes[black][yellow];
    assert.notEqual(measured, flushVolume([0, 0, 0], parseColour('#F4EE2A')));
    assert.equal(pair(['#000000', '#F4EE2A']), measured + 107);
    assert.equal(pair(['#020202', '#F3ED2C']), measured + 107);
    assert.equal(pair(['#000000', '#FFD0D0']), flushVolume([0, 0, 0], parseColour('#FFD0D0')) + 107);
    // The volumes desktop shows for the H2D.
    assert.deepEqual([['#000000', '#FFFFFF'], ['#FFFFFF', '#000000']].map(colours => pair(colours, { nozzle_flush_dataset: '1' })), [900, 90]);
  });

  test('one square block per nozzle with a zero diagonal', () => {
    const m = autoFlushVolumes(config(['#000000', '#FFFFFF', '#FF0000']));
    assert.equal(m.length, 9);
    assert.deepEqual([m[0], m[4], m[8]], [0, 0, 0]);
    assert.ok(m[1] > 60 && m[3] > 60);
    assert.deepEqual(autoFlushVolumes(config(['#000000', '#FFFFFF', '#FF0000'], '', { nozzle_diameter: '0.4,0.4' })), [...m, ...m]);
  });

  test('support filaments, the nozzle volume and a cut filament change the volume as on desktop', () => {
    const plain = autoFlushVolumes(config(['#000000', '#FFFFFF']));
    const support = autoFlushVolumes(config(['#000000', '#FFFFFF'], '', { filament_is_support: '0,1' }));
    assert.deepEqual([support[1], support[2]], [230, 700]);
    const nozzle = { nozzle_volume: '107' };
    assert.equal(autoFlushVolumes(config(['#000000', '#FFFFFF'], '', nozzle))[1], plain[1] + 107);
    const cut = { ...nozzle, enable_long_retraction_when_cut: '2', long_retractions_when_cut: '1', retraction_distances_when_cut: '18' };
    assert.equal(autoFlushVolumes(config(['#000000', '#FFFFFF'], '', cut))[1], plain[1] + Math.trunc(107 - Math.PI * 1.75 ** 2 / 4 * 18));
  });

  test('stored volumes of another size are calculated anew', () => {
    assert.deepEqual(readFlushVolumes(config(['#000000', '#FFFFFF'], '0,100,200,0')), [0, 100, 200, 0]);
    for (const matrix of [undefined, '', '0,1,2,0,5,6,7,8,0'])
      assert.deepEqual(readFlushVolumes(config(['#000000', '#FFFFFF'], matrix)), autoFlushVolumes(config(['#000000', '#FFFFFF'])));
  });

  test('volumes entered by hand stay with their pair of slots, others are calculated', () => {
    const before = config(['#000000', '#FFFFFF'], '0,111,222,0');
    const grown = config(['#000000', '#FFFFFF', '#FF0000']);
    const auto = autoFlushVolumes(grown);
    assert.deepEqual(updateFlushVolumes(before, grown), [0, 111, auto[2], 222, 0, ...auto.slice(5)]);
    // The first slot is removed: slot 1 and 2 move up.
    assert.deepEqual(updateFlushVolumes(config(['#000000', '#FFFFFF', '#FF0000'], '0,1,2,3,0,5,6,7,0'), config(['#FFFFFF', '#FF0000']), [1, 2]), [0, 5, 7, 0]);
    const plain = config(['#000000', '#FFFFFF']);
    const calculated = { ...plain, flush_volumes_matrix: autoFlushVolumes(plain).join(',') };
    for (const change of [{ filament_colour: '#00FF00;#FFFFFF' }, { nozzle_volume: '174' }, { nozzle_flush_dataset: '1' }, { filament_is_support: '0,1' }]) {
      assert.deepEqual(updateFlushVolumes(calculated, { ...calculated, ...change }), autoFlushVolumes({ ...plain, ...change }));
      assert.deepEqual(updateFlushVolumes(before, { ...before, ...change }), [0, 111, 222, 0]);
    }
  });
});
