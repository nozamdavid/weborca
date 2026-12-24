/** The engine's code for a bed at or above the filament's softening temperature. */
export const SOFTENING_WARNING = 'bed_temperature_too_high_than_filament';

/** A readable text for a warning of the engine. Texts the web does not know stay as they are. */
export function sliceWarningText(warning: string, t: (text: string) => string): string {
  switch (warning) {
    case SOFTENING_WARNING:
      return t('The bed temperature is at or above this filament’s softening temperature. In an enclosed printer, heat buildup may cause nozzle clogging. Open the enclosure or improve ventilation.');
    case 'not_support_traditional_timelapse':
      return t('Enabling traditional timelapse photography may cause surface imperfections. It is recommended to change to smooth mode.');
    case 'A G-code path goes beyond plate boundaries.':
      return t('A G-code path goes beyond plate boundaries.');
    default:
      return warning;
  }
}
