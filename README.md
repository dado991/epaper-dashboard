<p align="center">
  <img src="icon.svg" alt="E-Paper Dashboard logo" width="96" />
</p>

<h1 align="center">E-Paper Dashboard</h1>

<p align="center"><b>Self-hosted dashboards for e-paper, e-ink and LCD screens.</b><br/>Any device that can fetch an image over HTTP can show them.</p>

<p align="center">
  <a href="https://github.com/dado991/epaper-dashboard/releases"><img alt="Release" src="https://img.shields.io/github/v/release/dado991/epaper-dashboard?style=flat&logo=github&logoColor=white" /></a>
  <a href="https://github.com/dado991/epaper-dashboard/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/dado991/epaper-dashboard/ci.yml?branch=main&style=flat&logo=github&logoColor=white&label=CI" /></a>
  <a href="https://github.com/dado991/epaper-dashboard/pkgs/container/epaper-dashboard%2Fbackend"><img alt="GHCR" src="https://img.shields.io/badge/GHCR-images-2496ED?style=flat&logo=docker&logoColor=white" /></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/dado991/epaper-dashboard?style=flat" /></a>
</p>

<p align="center">
  <a href="docs/screenshots/dashboards.png">
    <img src="docs/screenshots/dashboards.png" alt="Dashboards page of the admin GUI" width="860" />
  </a>
</p>

<p align="center">
  <a href="#quick-start">Install</a> ·
  <a href="docs/SCREENSHOTS.md">Screenshots</a> ·
  <a href="#features">Features</a> ·
  <a href="#supported-devices">Supported devices</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#esphome-example-firmware">ESPHome</a> ·
  <a href="docs/DEVELOPMENT.md">Development</a>
</p>

> [!WARNING]
> This software was developed entirely with AI tools (code, tests, documentation and CI). It is a personal hobby project and has only been tested on my own setup. See [AI-assisted development](#ai-assisted-development-and-contributions).

A self-hosted, dockerized dashboard server for any IoT display that can show an image pulled from an HTTP URL: e-paper / e-ink panels, LCD and OLED screens, tablets, photo frames, microcontroller boards and so on. It started as a backend for one specific e-paper device and grew into a generic platform.

Design dashboards from a grid of reusable widgets (static text/images, date/time, countdowns, world clocks, Google Calendar, [Immich](https://immich.app/) photos, weather, finance, Home Assistant) through a web GUI, assign a dashboard to a device, and let the device fetch a single ready-to-display image over the LAN. All data fetching, rendering, and image conversion (monochrome, grayscale, or color per the device profile) happen server-side. The device does no rendering itself: it only needs to download an image from a URL and show it.

## Supported devices

Any device that can send an HTTP GET request and display the returned image works. You choose the resolution, orientation, color model and image format (PNG, JPEG or BMP) in the device profile. The GUI offers presets for e-paper, e-ink (16 gray levels), OLED and full-color LCD screens.

The repo includes an [ESPHome](https://esphome.io/) example firmware for the [Seeed reTerminal E1001](https://wiki.seeedstudio.com/getting_started_with_reterminal_e1001/) (800x480 monochrome e-paper, ESP32-S3). See [ESPHome example](#esphome-example-firmware) below. It is one example, not a requirement.

## Features

- Web GUI to enroll devices, build widgets, and compose dashboards from flexible, reusable grid layouts
- **Flexible Layouts**: reusable named grids built on 13 base presets (single, 2x1, 1x3, 2x2, 1 large + 2 small, 3x3, and more) with adjustable divider percentages. Dashboards reference a layout by id, so editing a layout updates every dashboard that uses it. One read-only built-in per preset is seeded; you can also create custom layouts.
- Widget types: static text, static image, date/time, countdown, world clocks, Google Calendar (via private `.ics` URL, no OAuth), Immich (memories/albums), weather (OpenWeatherMap or MET Norway), finance, and Home Assistant
- Widgets fetch their data during a render; **remote** widgets (calendar, weather, Immich, finance, Home Assistant, URL images) honor a per-widget **minimum fetch interval** with retry/backoff, while **static** widgets (text, uploaded images) and **computed** widgets (date/time, countdown, world clocks) need no fetching
- Server-side HTML rendering via an isolated, internet-less Puppeteer render service, with a render cache that re-renders only when inputs change (a fingerprint over the widget data and device profile) or an edit makes the cached image stale (render revisions)
- Per-device **profiles** (color model + conversion algorithm): `none`, `threshold`, Floyd-Steinberg `dither`, and `grayscale4`/`dither4`/`grayscale16`/`dither16`/`palette7` (7-color)
- **Multi-page devices**: each device owns one or more ordered pages, with per-page time-of-day schedules and a default-dashboard fallback
- Per-device **render modes**: `lazy` (render on wake, bounded by a min-interval floor) or `scheduled` (scheduler pre-warms the cache)
- Device authentication via per-device token on a LAN-only image endpoint
- **Backup & restore**: export/import the whole install as a single versioned ZIP, with optional secret stripping or passphrase encryption
- **Event tracing**: high-level audit/troubleshooting events with a configurable retention window
- Single `docker compose up` deployment

## Preview

<table>
  <tr>
    <td width="50%"><img width="100%" src="docs/screenshots/dashboard-editor.png" alt="Dashboard editor with live preview" /></td>
    <td width="50%"><img width="100%" src="docs/screenshots/widgets.png" alt="Widgets" /></td>
  </tr>
  <tr>
    <td width="50%"><img width="100%" src="docs/screenshots/layout-editor.png" alt="Layout editor" /></td>
    <td width="50%"><img width="100%" src="docs/screenshots/device-edit.png" alt="Device settings" /></td>
  </tr>
</table>

What the devices receive, per display type (1-bit e-paper, 16-gray e-ink, full-color LCD):

<table>
  <tr>
    <td width="33%"><img width="100%" src="docs/screenshots/output-epaper-800x480.png" alt="E-paper output" /></td>
    <td width="33%"><img width="100%" src="docs/screenshots/output-eink-800x480.png" alt="E-ink output" /></td>
    <td width="33%"><img width="100%" src="docs/screenshots/output-lcd-1024x600.png" alt="LCD output" /></td>
  </tr>
</table>

More in the [screenshot gallery](docs/SCREENSHOTS.md).

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│  Docker host                                               │
│                                                            │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  backend container (internal-net + external-net)    │   │
│  │                                                     │   │
│  │  :8080  Admin GUI + REST API ←── reverse proxy      │   │
│  │  :8081  LAN-only image endpoint ←── ESPHome device  │   │
│  │  :8082  Internal render-target (internal-net only)  │   │
│  └─────────────────────────────────────────────────────┘   │
│          ▲                           │                     │
│          │ internal-net              │ external-net        │
│          ▼                           ▼                     │
│  ┌───────────────────────┐    Google Calendar / Immich /   │
│  │  render container     │    Weather APIs                 │
│  │  (internal-net ONLY)  │                                 │
│  │  Puppeteer/Chromium   │                                 │
│  │  No internet access   │                                 │
│  └───────────────────────┘                                 │
└────────────────────────────────────────────────────────────┘
```

Two Docker networks enforce isolation:
- **internal-net** (no internet route) — backend ↔ render container only
- **external-net** — backend only, for outbound data fetching and reverse proxy access

Built with Node.js and TypeScript (Fastify, SQLite, Puppeteer) and a Vue 3 admin GUI. See the [development guide](docs/DEVELOPMENT.md) for details.

## Quick Start

### Prerequisites

- A Linux host (or any machine) with [Docker Engine](https://docs.docker.com/engine/install/) and the Docker Compose v2 plugin (`docker compose version` should work)
- A local network where your display device(s) can reach the server
- Ports `8080` (admin GUI) and `8081` (device image endpoint) free on the host

### Install with Docker Compose

The images are published on the GitHub Container Registry, so you do not need to build anything or clone the whole repository. You only need the compose file.

```bash
# 1. Create a folder for the install and download the compose file
mkdir epaper-dashboard && cd epaper-dashboard
curl -fsSLO https://raw.githubusercontent.com/dado991/epaper-dashboard/main/docker-compose.yml

# 2. (Optional) review the settings, see "Configuration" below
# 3. Start the stack
docker compose up -d

# 4. Check that both containers are healthy
docker compose ps
curl http://localhost:8080/health
```

That's it. The backend creates its database and a session signing secret on first start and keeps them in the `epaper-dashboard_data` Docker volume. No `.env` file or manual configuration is needed.

Images (`backend` for linux/amd64 and linux/arm64, `render` for linux/amd64 only):

```
ghcr.io/dado991/epaper-dashboard/backend:latest
ghcr.io/dado991/epaper-dashboard/render:latest
```

#### Choose a version

`latest` follows the `main` branch. To pin a release or a commit, set `EPAPER_TAG`:

```bash
EPAPER_TAG=0.1.0 docker compose up -d
# or put EPAPER_TAG=0.1.0 in a .env file next to docker-compose.yml
```

#### Change ports or bind to one interface

Create a `.env` file next to `docker-compose.yml`:

```bash
ADMIN_HOST_PORT=8080
# Bind the device endpoint to your LAN address only (recommended on multi-homed hosts)
IMAGE_HOST_PORT=192.168.1.50:8081
# URL shown in the GUI for devices to fetch images from
IMAGE_BASE_URL=http://192.168.1.50:8081
```

Run `docker compose up -d` again to apply changes.

#### Update

```bash
docker compose pull
docker compose up -d
```

Your data stays in the volume. Take a [backup](#backup--restore) before upgrading.

#### Stop, restart, logs

```bash
docker compose logs -f          # follow logs
docker compose restart          # restart both containers
docker compose down             # stop and remove containers (data is kept)
```

> **Warning:** `docker compose down -v` also deletes the data volume (database, widget images, backups). Only use it to remove the install completely.

#### Troubleshooting

- `docker compose pull` fails with `denied` or `unauthorized`: the images are public, so run `docker logout ghcr.io` to clear stale credentials and retry.
- Port already in use: change `ADMIN_HOST_PORT` / `IMAGE_HOST_PORT` as shown above.
- The render container is unhealthy: check `docker compose logs render`. It needs a few seconds on first start and enough memory for Chromium (about 512 MB free).
- Devices cannot reach the image URL: confirm the host firewall allows port 8081 from your LAN and that `IMAGE_BASE_URL` uses an address the device can reach.

### First-run setup

#### 1. Complete the setup wizard

Open `http://<your-server-ip>:8080` in a browser. You'll be prompted to create an admin account (username, password) and configure your timezone and unit system (metric/imperial).

#### 2. Enroll a device

1. Go to **Devices** and click **Add Device**
2. Enter a name, the display's resolution (e.g. 800x480), orientation, and a device profile (color model, conversion algorithm and image format). Pick the preset closest to your screen: e-paper, e-ink, OLED or LCD
3. The system will show you the generated **device token exactly once** — copy it immediately. You'll need it in the image URL your device uses (see step 4).

#### 3. Create widgets and a dashboard

1. Go to **Widgets** and create widgets (static text, calendar, weather, etc.)
2. (Optional) Go to **Layouts** to tweak a built-in grid's dividers or create a custom layout
3. Go to **Dashboards**, create a new dashboard matching your device's orientation, pick a layout, and assign widgets to its slots. Saving regenerates the dashboard's list thumbnail, and you can render an on-demand preview for any device profile
4. Back in **Devices**, assign the dashboard to a device page (page 0 is the primary page)

#### 4. Point the device at the image endpoint

Configure your device to fetch:

```
http://<your-server-ip>:8081/image?device_token=<YOUR_DEVICE_TOKEN>
```

You can test it from any computer on the LAN:

```bash
curl -o dashboard.png "http://<your-server-ip>:8081/image?device_token=<YOUR_DEVICE_TOKEN>"
```

The firmware or app on your device decides how often to fetch and how to display the image. For an ESPHome-based device, see the [ESPHome example](#esphome-example-firmware) below.

## Configuration

The defaults work out of the box. The session signing secret is auto-generated on first startup and stored in the database. You can set these variables in your shell or in a `.env` file next to `docker-compose.yml`:

| Variable          | Default                         | Description                                                       |
| ----------------- | ------------------------------- | ----------------------------------------------------------------- |
| `EPAPER_TAG`      | `latest`                        | Image tag to run                                                  |
| `ADMIN_HOST_PORT` | `8080`                          | Host binding for the admin GUI/API                                |
| `IMAGE_HOST_PORT` | `8081`                          | Host binding for the LAN-only device image endpoint               |
| `IMAGE_BASE_URL`  | `http://localhost:<IMAGE_PORT>` | URL devices use to reach the image endpoint (shown in the GUI)    |
| `LOG_LEVEL`       | `info`                          | `error`, `warn`, `info` or `debug`                                |

All data (database, widget images, caches, pre-restore snapshots) lives in the `epaper-dashboard_data` Docker volume. The full list of settings is in the [development guide](docs/DEVELOPMENT.md#full-configuration-reference).

## Backup & Restore

The whole installation (admin credentials, settings, devices, dashboards, widgets, schedules, uploaded widget images and events) can be exported to a single ZIP and restored later, on the same server or a new one. Secret widget config (API keys, tokens) can be stripped or encrypted with a passphrase on export.

- **Download:** open **Settings**, go to **Backup & Restore** at the bottom, and click **Download backup**.
- **Restore:** use **Restore from backup** in the same section, or choose it in the setup wizard on a fresh install. A restore **replaces all data**, signs you out, and you log in with the credentials from the backup. A safety snapshot of the current state is written to `/data/backups` first.

How restore works internally is described in the [development guide](docs/DEVELOPMENT.md#backup-and-restore-internals).

## Reverse Proxy Setup

The **admin port** (default 8080) is designed to sit behind your existing reverse proxy (Caddy, nginx, Traefik, etc.) with HTTPS termination. Example Caddy config:

```
dashboard.yourdomain.com {
    reverse_proxy localhost:8080
}
```

The **image port** (default 8081) should **NOT** be exposed through your reverse proxy. It's intended for LAN-only access by your display devices. It uses per-device token authentication only (no sessions, no CSRF), so exposing it to the internet would be inappropriate.

If your server has a public-facing interface, bind the image port to your LAN interface only:

```bash
# In .env or directly in the ports mapping — bind only to LAN IP, not 0.0.0.0
IMAGE_HOST_PORT=192.168.1.50:8081:8081
```

Or use firewall rules to restrict access to the image port from your local subnet.

## ESPHome example firmware

[ESPHome](https://esphome.io/) is one way to build a client for this server. The repo contains a ready-to-flash example config for the Seeed reTerminal E1001 (ESP32-S3 with a 7.5" 800x480 monochrome e-paper display): [`esphome/reTerminal E1001/e1001_dashboard.yaml`](esphome/reTerminal%20E1001/e1001_dashboard.yaml). Use it as a starting point for other ESPHome boards and displays. It uses the built-in `seeed-reterminal-e1001` model of the `epaper_spi` platform and **requires ESPHome 2026.9.0 or newer**.

On each wake the device powers its rails, reads the onboard sensors, downloads the current dashboard image from the backend, draws it full-screen with a small status bar (battery %, temperature, humidity, last refresh), then enters a night-aware deep sleep.

### Flashing

1. Open `e1001_dashboard.yaml` in the ESPHome dashboard (or use the ESPHome CLI).
2. Create a `secrets.yaml` alongside it with the required secrets (see below).
3. Compile and flash over USB for the first flash; subsequent updates can go over the air (OTA).

### Required secrets (`secrets.yaml`)

| Secret | Description |
|--------|-------------|
| `reterminal_e1001__image_url` | Full dashboard image URL **with token**, copied straight from the device's menu in the web GUI, e.g. `http://192.168.1.50:8081/image?device_token=abc123` |
| `reterminal_e1001__encryption_key` | Home Assistant API encryption key |
| `reterminal_e1001__ota_password` | OTA update password |
| `wifi_ssid` / `wifi_password` | Wi-Fi credentials |

The image URL uses a per-device **token** (`device_token=...`) issued when you enroll the device. Point the firmware at your server's LAN address on the image port (default 8081).

Wake schedule, power behavior, offline-network notes and pin mapping for the example are in the [development guide](docs/DEVELOPMENT.md#esphome-example-extra-details).

### Conditional requests (any client)

The image endpoint supports `If-None-Match` / `If-Modified-Since` headers. If the image hasn't changed since the last fetch, the server responds with HTTP 304 (no body), saving bandwidth and display refresh cycles. ESPHome's `online_image` component handles this automatically; other clients can send the headers themselves.

## Development

```bash
npm install     # install all workspace dependencies
npm test        # backend + render unit tests
```

See the [development guide](docs/DEVELOPMENT.md) for local stacks, integration and end-to-end tests, project structure, CI/CD and releases.

## Security Notes

- Keep port **8081** (device image endpoint) on your LAN. It only checks a per-device token.
- Put port **8080** (admin GUI) behind HTTPS if it is reachable from outside your network.
- Never set `DISABLE_AUTH=true` on a real install.
- The render container has no internet access by design.
- To report a vulnerability, see [SECURITY.md](SECURITY.md).

## AI-assisted development and contributions

This project was **fully developed with AI tools**. I directed the work, tested it on my own devices and reviewed the results, but the code, tests and documentation were written by AI agents. I'm saying so openly so you can judge the project accordingly.

It is provided as-is, with no guarantees of stability, correctness, security or ongoing maintenance. Use it at your own risk, and keep the device image port (8081) on your LAN.

**Fixes and improvements are very welcome.** Bug reports, pull requests, support for new devices and widgets, documentation fixes and security reviews all help.

- Open an [issue](https://github.com/dado991/epaper-dashboard/issues) for bugs, ideas or questions.
- Pull requests are checked by CI (lint, format, build, unit tests). Please run `npm run lint`, `npm run format:check`, `npm run build` and `npm test` before submitting.
- Contributions written with AI tools are fine too. Please review and test what you submit.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

Licensed under the [MIT License](LICENSE).
