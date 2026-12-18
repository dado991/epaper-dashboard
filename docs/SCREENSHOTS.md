# Screenshots

A tour of the admin GUI and of the images it produces. Back to the [README](../README.md).

The data shown here is demo data on a fresh install (weather comes from the keyless Open-Meteo provider).

## Admin GUI

### Devices

Enroll each display as a device with its resolution, orientation and color model. Every device gets its own token for the LAN-only image endpoint.

![Devices](screenshots/devices.png)

### Dashboards

Dashboards are built on a reusable layout and show a live thumbnail of what the device will display.

![Dashboards](screenshots/dashboards.png)

### Dashboard editor

Pick a layout, assign a widget to each slot and render a preview for any device profile before the device ever fetches it.

![Dashboard editor](screenshots/dashboard-editor.png)

### Widgets

Static text and images, date/time, countdowns, world clocks, calendar, weather, finance, Immich and Home Assistant. Remote widgets show their last fetch status.

![Widgets](screenshots/widgets.png)

### Widget configuration

Each widget type has its own form. Remote widgets have a minimum fetch interval, so providers are not queried on every render.

![Weather widget configuration](screenshots/widget-edit.png)

### Layout editor

Layouts are reusable grids built on 13 presets, with adjustable column and row dividers. Editing a layout updates every dashboard that uses it.

![Layout editor](screenshots/layout-editor.png)

### Device settings

Assign a default dashboard, add more pages with time-of-day schedules, and review the device's recent events.

![Device settings](screenshots/device-edit.png)

## What the device receives

The same server renders images for different display types. The conversion (dithering, grayscale levels, full color) follows the device profile.

| 1-bit e-paper, 800x480 (dithered)                        | 16-gray e-ink, 800x480                               |
| -------------------------------------------------------- | ---------------------------------------------------- |
| ![E-paper output](screenshots/output-epaper-800x480.png) | ![E-ink output](screenshots/output-eink-800x480.png) |

| Full-color LCD, 1024x600                           |
| -------------------------------------------------- |
| ![LCD output](screenshots/output-lcd-1024x600.png) |
