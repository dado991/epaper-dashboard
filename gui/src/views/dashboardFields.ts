/**
 * Shared copy for the dashboard "Device Compatibility" field, used by both the
 * create and edit views so the hint stays identical in one place.
 *
 * The field is the dashboard's orientation filter: it does NOT affect how the
 * dashboard is rendered (resolution and color mode come from the device). It
 * only controls which devices the dashboard may be assigned to — a landscape
 * dashboard can't go on a portrait device, and vice versa. 'Both' makes the
 * dashboard assignable to devices of either orientation.
 */
export const DEVICE_COMPATIBILITY_HINT =
  'Controls which devices this dashboard can be assigned to, based on screen ' +
  'orientation. Landscape or Portrait restrict it to matching devices; Both ' +
  'lets it be assigned to either. It does not change how the dashboard is ' +
  'rendered — resolution and color come from the device.';

/**
 * Human-readable label for a dashboard's Device_Compatibility value
 * (`orientation`). Falls back to the raw value for forward-compatibility.
 */
export function deviceCompatibilityLabel(orientation: string): string {
  switch (orientation) {
    case 'landscape':
      return 'Landscape';
    case 'portrait':
      return 'Portrait';
    case 'both':
      return 'Any orientation';
    default:
      return orientation;
  }
}
