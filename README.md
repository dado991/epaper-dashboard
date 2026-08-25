# E-Paper Dashboard

A self-hosted, dockerized system that generates and serves dashboard images for e-paper (and, in the future, color) IoT displays — built with the [Seeed reTerminal E1001](https://wiki.seeedstudio.com/getting_started_with_reterminal_e1001/) (800x480 monochrome, ESP32-S3, flashed with [ESPHome](https://esphome.io/)) as the primary target device.

Design dashboards from a grid of reusable widgets (static text/images, date/time, countdowns, Google Calendar, [Immich](https://immich.app/) photos, weather) through a web GUI, assign a dashboard to a device, and let the device fetch a single ready-to-display image over the LAN. All data fetching, rendering, and monochrome conversion happen server-side — the device does no rendering itself.

> Status: in active development. See the [spec](.kiro/specs/epaper-dashboard/) for requirements, design, and the implementation task breakdown.

## Features

- Web GUI to enroll devices, build widgets, and compose dashboards from fixed grid layout templates (single, 2x1, 1x3, 2x2, 1 large + 2 small, etc.)
- Widget types: static text, static image, date/time, countdown, Google Calendar (via private `.ics` URL, no OAuth), Immich (memories/albums), weather (OpenWeatherMap or MET Norway)
- Per-widget data refresh scheduling, independent of device polling interval
- Server-side HTML rendering via an isolated, internet-less Puppeteer render service
- Per-widget monochrome conversion (simple threshold or Floyd-Steinberg dithering)
- Device authentication via API key on a LAN-only image endpoint
- Full relational data model ready for multiple devices, dashboards, and time-of-day schedules (v1 GUI keeps this simple; v2 unlocks it with no schema changes)
- Single docker-compose deployment, designed to slot into an existing reverse proxy / homelab setup

## Architecture

Two Docker networks:
- **internal-net** — backend <-> render container only, no internet access
- **external-net** — backend only, for outbound calls to Google Calendar, Immich, and weather providers

The backend exposes two ports: an admin/API port (meant to be reachable through your existing reverse proxy) and a LAN-only image-serving port that devices poll. See [`design.md`](.kiro/specs/epaper-dashboard/design.md) for the full architecture, data model, and component breakdown.

## Tech stack

- **Backend**: Node.js, TypeScript, Fastify, Drizzle ORM + SQLite, node-cron
- **Render service**: Node.js, TypeScript, Puppeteer (lazy-launched, single-worker queue)
- **GUI**: Vue 3 + Vite
- **Image processing**: sharp + custom Floyd-Steinberg dithering
- **Deployment**: Docker Compose

## Getting started

This project is under active development; a full quick-start will land once the first end-to-end slice (see the [task list](.kiro/specs/epaper-dashboard/tasks.md)) is complete.

```powershell
docker compose up
```

## Flashing the reTerminal E1001

The device is configured through [ESPHome](https://esphome.io/) and integrates as a normal device in an existing Home Assistant + ESPHome setup. It uses the `waveshare_epaper` platform (model `7.50inv2`) and ESPHome's [`online_image`](https://esphome.io/components/online_image.html) component pointed at this system's image endpoint. A ready-to-use YAML snippet will be published in this README once Task 17 of the spec is complete.

## Contributing

Issues and pull requests are welcome. This is a personal homelab project shared in case it's useful to others with the same hardware.

## License

Licensed under the [MIT License](LICENSE).
