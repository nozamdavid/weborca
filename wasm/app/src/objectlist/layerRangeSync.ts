/**
 * @file layerRangeSync.ts
 * Checks the bounds of an object's height ranges.
 */

import type { LayerRangeTreeNode } from './types';

export function validateRangeBounds(
  minZ: number,
  maxZ: number,
  objectHeight: number,
  existingRanges: LayerRangeTreeNode[],
  ignoreIndex: number = -1
): { valid: boolean; error?: string } {
  if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) {
    return { valid: false, error: 'Heights must be valid numbers' };
  }
  if (minZ < 0) {
    return { valid: false, error: 'Start height cannot be negative' };
  }
  if (minZ >= maxZ) {
    return { valid: false, error: 'Start height must be less than end height' };
  }
  if (maxZ > objectHeight + 0.05) {
    return { valid: false, error: 'End height exceeds object height' };
  }
  if (maxZ - minZ < 0.01) {
    return { valid: false, error: 'Range span must be at least 0.01 mm' };
  }

  // Check overlap with other ranges
  for (let i = 0; i < existingRanges.length; i++) {
    if (i === ignoreIndex) continue;
    const other = existingRanges[i];
    // Two ranges [minA, maxA] and [minB, maxB] overlap if minA < maxB and maxA > minB
    if (minZ < other.maxZ - 1e-4 && maxZ > other.minZ + 1e-4) {
      return {
        valid: false,
        error: `Overlaps with existing range [${other.minZ.toFixed(2)}, ${other.maxZ.toFixed(2)}]`
      };
    }
  }

  return { valid: true };
}
