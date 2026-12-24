/**
 * Purge volumes between filaments, calculated as on desktop (FlushVolCalc.cpp): the measured volume when there is one
 * for both colours, otherwise one from the colour distance. Darker-to-lighter and big hue jumps need more purging.
 */
import { FLUSH_DATA } from './flushData.ts';

type RGB = [number, number, number];
const MAX_FLUSH_VOLUME = 20000;
export const MAX_FLUSH_MULTIPLIER = 3;
const rad = (degrees: number) => (degrees / 180) * Math.PI;
const luminance = (r: number, g: number, b: number) => r * 0.3 + g * 0.59 + b * 0.11;

export function parseColour(text: string): RGB | undefined {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(text.trim());
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : undefined;
}

function toHsv(r: number, g: number, b: number): RGB {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let h = 0;
  if (delta > 0) {
    if (max === r) h = 60 * (((g - b) / delta) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
  }
  return [h < 0 ? h + 360 : h, max === 0 ? 0 : delta / max, max];
}

/** The volume from the colour distance (`calc_flush_vol_rgb`). */
export function flushVolume(from: RGB, to: RGB): number {
  const [fr, fg, fb] = from.map((v) => v / 255);
  const [tr, tg, tb] = to.map((v) => v / 255);
  const [fh, fs, fv] = toHsv(fr, fg, fb);
  const [th, ts, tv] = toHsv(tr, tg, tb);
  const dx = Math.cos(rad(fh)) * fs * fv - Math.cos(rad(th)) * ts * tv;
  const dy = Math.sin(rad(fh)) * fs * fv - Math.sin(rad(th)) * ts * tv;
  let hsDist = Math.min(1.2, Math.hypot(dx, dy));

  const fromLumi = luminance(fr, fg, fb);
  const toLumi = luminance(tr, tg, tb);
  let lumiFlush: number;
  if (toLumi >= fromLumi) {
    lumiFlush = Math.pow(toLumi - fromLumi, 0.7) * 560;
  } else {
    lumiFlush = (fromLumi - toLumi) * 80;
    hsDist = Math.min(0.67 * tv + 0.33 * fv, hsDist);
  }
  const hsFlush = 230 * hsDist;
  const volume = Math.sqrt(hsFlush * hsFlush + lumiFlush * lumiFlush - 2 * hsFlush * lumiFlush * Math.cos(rad(120)));
  return Math.min(MAX_FLUSH_VOLUME, Math.trunc(Math.max(volume, 60)));
}

function toLab(colour: RGB): RGB {
  const [r, g, b] = colour.map((v) => (v / 255 > 0.04045 ? ((v / 255 + 0.055) / 1.055) ** 2.4 : v / 255 / 12.92) * 100);
  const [x, y, z] = [(0.412453 * r + 0.357580 * g + 0.180423 * b) / 95.0489, (0.212671 * r + 0.715160 * g + 0.072169 * b) / 100,
    (0.019334 * r + 0.119193 * g + 0.950227 * b) / 108.8840].map((t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 0.137931));
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** How different two colours look (CIEDE2000), as desktop measures it (FlushVolPredictor.cpp `calc_color_distance`). */
export function colourDistance(first: RGB, second: RGB): number {
  const [[l1, a1, b1], [l2, a2, b2]] = [toLab(first), toLab(second)];
  const chromaShare = (chroma: number) => Math.sqrt(chroma ** 7 / (chroma ** 7 + 25 ** 7));
  const g = 1 + 0.5 * (1 - chromaShare((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2));
  const [c1, c2] = [Math.hypot(g * a1, b1), Math.hypot(g * a2, b2)];
  const hue = (a: number, b: number) => (Math.atan2(b, g * a) + 2 * Math.PI) % (2 * Math.PI);
  const [h1, h2] = [hue(a1, b1), hue(a2, b2)];
  // The shorter way round the hue circle.
  const turn = h2 - h1 < -Math.PI ? h2 - h1 + 2 * Math.PI : h2 - h1 > Math.PI ? h2 - h1 - 2 * Math.PI : h2 - h1;
  const deltaH = 2 * Math.sqrt(c1 * c2) * Math.sin(turn / 2);
  const l = (l1 + l2) / 2, c = (c1 + c2) / 2, h = c1 * c2 === 0 ? h1 + h2 : h1 + turn / 2;
  const t = 1 - 0.17 * Math.cos(h - rad(30)) + 0.24 * Math.cos(2 * h) + 0.32 * Math.cos(3 * h + rad(6)) - 0.2 * Math.cos(4 * h - rad(63));
  const dL = (l2 - l1) / (1 + (0.015 * (l - 50) ** 2) / Math.sqrt(20 + (l - 50) ** 2));
  const dC = (c2 - c1) / (1 + 0.045 * c);
  const dH = deltaH / (1 + 0.015 * c * t);
  const angle = (h + 2 * Math.PI) % (2 * Math.PI);
  const rotation = -Math.sin(2 * rad(30) * Math.exp(-(((angle - rad(275)) / rad(25)) ** 2))) * 2 * chromaShare(c);
  return Math.sqrt(dL ** 2 + dC ** 2 + dH ** 2 + rotation * dC * dH);
}

type Config = Record<string, string | undefined>;
const slotColours = (config: Config) => (config.filament_colour ?? '').split(';').map((c) => c.trim().toUpperCase());
const isSupport = (config: Config, slot: number) => at(config.filament_is_support, slot) === 1;

/** One number of a config vector; like the engine, the first one stands in for a missing entry. "nil" is NaN. */
function at(value: string | undefined, index: number): number {
  const list = (value ?? '').split(',');
  return parseFloat(list[index] ?? list[0]);
}

/** What the nozzle still holds after the filament is cut and pulled back (Plater.cpp `get_min_flush_volumes`). */
function nozzleRest(config: Config, nozzle: number, slot: number): number {
  const level = at(config.enable_long_retraction_when_cut, 0); // 1: the printer's setting, 2: the filament may override it
  const printerCut = at(config.retraction_distances_when_cut, nozzle);
  const filamentOn = at(config.filament_long_retractions_when_cut, slot);
  let cut = level && at(config.long_retractions_when_cut, nozzle) === 1 ? printerCut : 0;
  if (filamentOn === 0) cut = 0;
  else if (filamentOn === 1 && level === 2) {
    const filamentCut = at(config.filament_retraction_distances_when_cut, slot);
    cut = Number.isNaN(filamentCut) ? printerCut : filamentCut;
  }
  return Math.trunc(Math.trunc(at(config.nozzle_volume, nozzle) || 0) - Math.PI * 1.75 * 1.75 / 4 * Math.trunc(cut || 0));
}

const WHITE: RGB = [255, 255, 255];

/** Desktop's automatic volumes: for each nozzle one N×N block (row = from, column = to), zero on the diagonal. */
export function autoFlushVolumes(config: Config): number[] {
  // A fully transparent filament counts as white.
  const colours = slotColours(config).map((c) => (/^#.{6}00$/.test(c) ? WHITE : parseColour(c) ?? WHITE));
  return (config.nozzle_diameter ?? '').split(',').flatMap((_, nozzle) => {
    const dataset = at(config.nozzle_flush_dataset, nozzle) || 0;
    const data = FLUSH_DATA[dataset] ?? { colours: [], volumes: [] };
    const known = colours.map((colour) => data.colours.findIndex((other) => colourDistance(parseColour(other)!, colour) <= 5));
    return colours.flatMap((from, i) => colours.map((to, j) => {
      if (i === j) return 0;
      if (isSupport(config, j)) return 230;
      const measured = data.volumes[known[i]]?.[known[j]];
      // The volumes measured for printers with two nozzles include what is left in the nozzle.
      let volume = measured;
      if (!dataset || !measured) {
        // Those printers get more when the target is black.
        const toBlack = dataset && luminance(...from) > 180 / 255 && luminance(...to) < 75 / 255;
        volume = Math.min(MAX_FLUSH_VOLUME, Math.trunc((measured || flushVolume(from, to)) * (toBlack ? 1.3 : 1) + nozzleRest(config, nozzle, i)));
      }
      return isSupport(config, i) ? Math.max(volume, 700) : volume;
    }));
  });
}

/** The stored volumes when they fit the slots and nozzles, otherwise the automatic ones. */
export function readFlushVolumes(config: Config): number[] {
  const auto = autoFlushVolumes(config);
  const stored = (config.flush_volumes_matrix ?? '').split(',').map(parseFloat);
  return stored.length === auto.length && stored.every(Number.isFinite) ? stored : auto;
}

type Kept = (number | undefined)[];

/** Whether the volumes were entered by hand: they differ from the calculated ones. */
const isManual = (config: Config, volumes: number[]) => autoFlushVolumes(config).some((volume, k) => volume !== volumes[k]);

/** Whether volumes entered by hand are lost because a slot holds another filament now (see `updateFlushVolumes`). */
export function losesFlushVolumes(before: Config, kept: Kept): boolean {
  const count = slotColours(before).length;
  return count > 1 && [...Array(count).keys()].some((slot) => !kept.includes(slot)) && isManual(before, readFlushVolumes(before));
}

/**
 * The volumes for `after`: calculated, unless the user entered those of `before` by hand. Then each pair of slots keeps
 * its volume. `kept[i]` is the earlier index of slot i, or undefined when it holds another filament now.
 */
export function updateFlushVolumes(before: Config, after: Config, kept?: Kept): number[] {
  const auto = autoFlushVolumes(after);
  const old = readFlushVolumes(before);
  if (!isManual(before, old)) return auto;
  const [count, oldCount] = [slotColours(after).length, slotColours(before).length];
  const block = count * count;
  return auto.map((volume, k) => {
    const [from, to] = [Math.floor((k % block) / count), k % count].map((slot) => (kept ? kept[slot] : slot));
    if (from === undefined || to === undefined || from === to || from >= oldCount || to >= oldCount) return volume;
    return old[Math.floor(k / block) * oldCount * oldCount + from * oldCount + to] ?? volume;
  });
}
