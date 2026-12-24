/**
 * @file types.ts
 * Type definitions for the G-code preview viewer and controls.
 */

export interface LegendItem {
  id: number;
  name: string;
  color: string;
  visible: boolean;
  timeS?: number;
  percent?: number;
}

export interface LegendOption {
  id: number;
  name: string;
  color: string;
  visible: boolean;
}

export interface LegendRange {
  color: string;
  value: number;
}

export interface LegendData {
  viewType: string;
  title: string;
  type: 'features' | 'range' | 'tool';
  items?: LegendItem[];
  ranges?: LegendRange[];
  options?: LegendOption[];
}

export interface SliceFeatureStat {
  name: string;
  timeS: number;
  percent: number;
}

export interface PreviewStatistics {
  layers: number;
  moves: number;
  timeS: number;
  filamentMm: number;
  filamentG: number;
  /** The purged part of the two totals, for Orca files that have any. */
  flushedMm?: number;
  flushedG?: number;
  travelDistance?: number;
  travelMoves?: number;
  features: SliceFeatureStat[];
  /** Filament names and colours read from the G-code itself, by slot. */
  fileFilaments?: { names: string[]; colors: string[] };
  error?: string;
  /** Set with an error when the viewer had already dropped what it showed. */
  replaced?: boolean;
}

export type PreviewViewType =
  | 'FeatureType'
  | 'Speed'
  | 'ActualSpeed'
  | 'Acceleration'
  | 'Jerk'
  | 'Height'
  | 'Width'
  | 'VolumetricFlowRate'
  | 'ActualVolumetricFlowRate'
  | 'LayerTimeLinear'
  | 'LayerTimeLogarithmic'
  | 'FanSpeed'
  | 'Temperature'
  | 'PressureAdvance'
  | 'Tool'
  | 'ColorPrint'
  | 'Summary';
