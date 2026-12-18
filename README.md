# E-Paper Dashboard

A self-hosted, dockerized dashboard server for any IoT display that can show an image pulled from an HTTP URL: e-paper / e-ink panels, LCD and OLED screens, tablets, photo frames, microcontroller boards and so on. It started as a backend for one specific e-paper device and grew into a generic platform.

Design dashboards from a grid of reusable widgets (static text/images, date/time, countdowns, world clocks, Google Calendar, [Immich](https://immich.app/) photos, weather, finance, Home Assistant) through a web GUI, assign a dashboard to a device, and let the device fetch a single ready-to-display image over the LAN. All data fetching, rendering, and image conversion (monochrome, grayscale, or color per the device profile) happen server-side. The device does no rendering itself: it only needs to download an image from a URL and show it.

> **Transparency note:** this software was developed entirely with AI tools (code, tests, documentation and CI). It is a personal hobby project and has been tested on my own setup only. See [AI-assisted development](#ai-assisted-development-and-contributions).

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

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│  Docker host                                               │
│                                                            │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  backend container (internal-net + external-net)     │   │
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

## Tech Stack

- **Backend**: Node.js (≥24), TypeScript, Fastify 5, Drizzle ORM + better-sqlite3, sharp, node-cron, argon2
- **Render service**: Node.js, TypeScript, Fastify 5 + Puppeteer (lazy-launched, single-worker queue)
- **GUI**: Vue 3 + Vite + vue-router (TypeScript)
- **Image processing**: sharp + custom Floyd-Steinberg dithering
- **Deployment**: Docker Compose (images on GHCR; backend amd64 + arm64, render amd64)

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

All configuration is baked into the compose files with sensible defaults. The session signing secret is auto-generated on first startup and stored in the database.

The variables marked *(env)* can be set in your shell or in a `.env` file next to `docker-compose.yml`; the others are fixed in the compose file (edit it to change them):

| Variable | Default | Description |
|----------|---------|-------------|
| `EPAPER_TAG` *(env)* | `latest` | Image tag to run |
| `ADMIN_HOST_PORT` *(env)* | `8080` | Host binding for the admin GUI/API |
| `IMAGE_HOST_PORT` *(env)* | `8081` | Host binding for the LAN-only device image endpoint |
| `IMAGE_BASE_URL` *(env)* | `http://localhost:<IMAGE_PORT>` | Public URL devices use to reach the image endpoint (shown in GUI) |
| `DB_PATH` | `/data/db.sqlite` | Path to the SQLite database inside the container |
| `BACKUPS_DIR` | `/data/backups` | Where pre-restore safety snapshots are written |
| `SCHEDULER_INTERVAL_MS` | `60000` | How often (ms) the dashboard scheduler checks for due re-renders |
| `BROWSER_IDLE_TIMEOUT_MS` | `600000` | How long (ms) Chromium stays alive after the render queue empties |
| `LOG_LEVEL` *(env)* | `info` | Minimum log level: `error`, `warn`, `info`, or `debug` |
| `DISABLE_AUTH` | `false` | Set to `true` to bypass admin auth (dev/debug only, never in production) |

### Volumes

| Volume | Mount Point | Purpose |
|--------|-------------|---------|
| `data` (`epaper-dashboard_data`) | `/data` | SQLite database, widget images, Immich image cache, pre-restore snapshots |

### Networks

| Network | Containers | Internet | Purpose |
|---------|-----------|----------|---------|
| `internal-net` | backend, render | No | Render-target HTML + screenshot pipeline |
| `external-net` | backend | Yes | Outbound API calls (Calendar, Immich, weather) |

## Backup & Restore

The whole installation — admin credentials, settings, devices, dashboards, widgets, schedules, uploaded widget images, and recorded events — can be exported to a single ZIP and restored later, on the same server or a fresh one. Regenerable state (render cache, widget previews, the Immich image cache) is deliberately excluded; it rebuilds itself after a restore.

### Download a backup

- **From the GUI**: open **Settings**, scroll to the **Backup & Restore** section at the bottom, and click **Download backup**.
- **Over HTTP**: `GET /api/backup` on the admin port returns the archive as a timestamped `application/zip` attachment (e.g. `backup-2026-01-02T03-04-05Z.zip`).

### Restore a backup

You can restore from two places:

- **During first-run setup**: the setup wizard offers **Restore from backup** as an alternative to creating a new install — handy when moving to a new server.
- **From Settings** on a running install: use the **Restore from backup** control in the Backup & Restore section. Because a restore replaces everything, it asks for an explicit overwrite confirmation first.

Pick the archive, optionally tick **lenient assets** (treat a missing widget image as a warning instead of an error), and start the restore. You're taken to a progress page that streams each phase — validate, transform, snapshot, quiesce, apply, finalize — until the job reaches `completed` or `failed`.

What a restore does:

- **Replaces all data.** Every in-scope entity is wiped and re-inserted from the backup, with original identifiers preserved.
- **Invalidates sessions.** After a successful restore you're sent to the login page and sign in with the credentials *from the backup* — not whatever the install used before.
- **Writes a safety snapshot first.** Immediately before touching live data, the current state is exported to the backups directory (`/data/backups`, e.g. `pre-restore-<timestamp>.zip`). If anything goes wrong you can restore that snapshot to get back to where you were. A snapshot failure aborts the restore before any live data is changed.
- **Quiesces the server during apply.** While a restore is applying, scheduled re-renders pause, administrative writes return 503, and the device image endpoint serves the last cached image (or 503) so a device never fetches half-restored data. The whole apply runs in a single transaction — any failure rolls back and leaves the live database exactly as it was.

### Format versioning

The backup uses a versioned **logical** format that is decoupled from the database schema. Rather than snapshotting raw SQLite, it serializes the data model to JSON with a format version recorded in the archive manifest. On restore, an older backup is transformed forward to the current format before it's applied, so backups taken by an earlier version keep working across schema changes.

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

### Wake schedule and power

The example firmware is built for battery use: it wakes on a schedule, refreshes once, and deep-sleeps. By default it wakes every 3h during an active window (07:00–23:00) and sleeps through the night until the next 07:00 to conserve battery. Press **KEY0** (the right green button) to wake and refresh manually at any time. A short jingle plays only on a manual wake.

This on-device schedule is **completely independent** of how the backend keeps images fresh. For a `scheduled` device the backend pre-warms the cache; for a `lazy` device it renders on demand when the image endpoint is hit, bounded by the device's minimum render interval. Either way the device simply fetches the latest image when it wakes. Adjust the `wake_*` substitutions at the top of the file for a different cadence.

### Restricted / offline networks

The example device only needs to reach two things: the backend image endpoint (port 8081) and, for time sync, Home Assistant over the native API. It does **not** use SNTP/NTP, so it works on a locked-down network with no internet access as long as Home Assistant is reachable. Time is written to the onboard PCF8563 RTC (CR1220-backed) once and survives deep sleep, so the night-aware schedule keeps working across wakes.

### Conditional requests (any client)

The image endpoint supports `If-None-Match` / `If-Modified-Since` headers. If the image hasn't changed since the last fetch, the server responds with HTTP 304 (no body), saving bandwidth and display refresh cycles. ESPHome's `online_image` component handles this automatically; other clients can send the headers themselves.

### Pin mapping notes

The SPI and control pin assignments in the example are for the standard reTerminal E1001 e-paper adapter board. If your hardware differs, adapt them using your board's documentation (for the E1001, the [Seeed wiki](https://wiki.seeedstudio.com/getting_started_with_reterminal_e1001/)).

## CI/CD

Two GitHub Actions workflows live in `.github/workflows/`:

- **`ci.yml`** runs lint, format check, build and unit tests on every push and pull request to `main`.
- **`build-and-publish.yml`** builds and publishes the Docker images:
  - On push to `main`: pushes `latest` + commit SHA tags to GHCR
  - On version tags (`v1.0.0`): additionally tags with semver (`1.0.0`, `1.0`)
  - On pull requests: builds only (no push), to verify the Dockerfiles work

The backend image is built for `linux/amd64` and `linux/arm64`. The render image is `linux/amd64` only, because the Puppeteer base image does not publish arm64 builds. No extra secrets are needed: the workflow uses the built-in `GITHUB_TOKEN` for GHCR auth.

To cut a release:

```bash
git tag v0.1.0
git push origin main --tags
```

## Development

### Local setup

```bash
# Install all workspace dependencies
npm install

# Run the backend in watch mode (requires a local SQLite path)
cd backend && npm run dev

# Run the GUI dev server (proxies API calls to localhost:8080)
cd gui && npm run dev

# Run the render service in watch mode
cd render && npm run dev
```

### Local stacks (building from source)

Two more compose files build from local source. Each has its own Compose project name, so the stacks never share containers, networks or data:

| File | Purpose | Data | Host ports |
|------|---------|------|-----------|
| `docker-compose.yml` | Production, GHCR images | volume `epaper-dashboard_data` | 8080 / 8081 |
| `docker-compose.dev.yml` | Manual testing, auth disabled, debug logs | host folder `../db-data/` | 8080 / 8081 |
| `docker-compose.agent.yml` | Automated testing and debugging, auth disabled, debug logs | host folder `./.agent-data/` | 127.0.0.1:18080 / 18081 / 18082 |

```bash
npm run dev:up        # create ../db-data, build + start detached
npm run dev:logs
npm run dev:down      # keeps the data folder

npm run agent:seed    # optional: copy the dev data folder into .agent-data
npm run agent:up      # creates .agent-data, builds, starts, waits for healthy
npm run agent:logs
npm run agent:down
```

The dev and agent stacks run with authentication disabled and are for local testing only. Never use them as a production configuration.

### Testing

```bash
# Unit + integration tests for backend and render
npm test

# Integration tests (Docker required; starts and removes its own isolated
# stack on ports 28080-28082, data in .agent-it-data/, IT_KEEP_DATA=1 keeps it)
npm run test:integration

# GUI end-to-end tests (Docker + Playwright Chromium: `npx playwright install chromium`;
# own isolated stack on ports 38080-38082, data in .agent-e2e-data/)
npm run test:e2e
```

### Project structure

```
epaper-dashboard/
├── backend/              Node.js/Fastify backend (admin API + image endpoint)
├── render/               Puppeteer screenshot service (no internet access)
├── gui/                  Vue 3 + Vite admin GUI
├── esphome/              Example ESPHome firmware (reTerminal E1001)
├── tests/
│   └── integration/      Integration test suite
├── docker-compose.yml        Production (pulls GHCR images)
├── docker-compose.dev.yml    Manual testing (builds locally, auth disabled, data in ../db-data)
├── docker-compose.agent.yml  Agent testing/debugging (builds locally, data in ./.agent-data)
├── scripts/agent-seed.sh     Copies the dev data folder into .agent-data
└── .github/              CI and image publishing workflows
```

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
