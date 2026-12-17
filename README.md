# E-Paper Dashboard

A self-hosted, dockerized system that generates and serves dashboard images for e-paper (and, in the future, color) IoT displays. Built with the [Seeed reTerminal E1001](https://wiki.seeedstudio.com/getting_started_with_reterminal_e1001/) (800x480 monochrome, ESP32-S3, flashed with [ESPHome](https://esphome.io/)) as the primary target device.

Design dashboards from a grid of reusable widgets (static text/images, date/time, countdowns, world clocks, Google Calendar, [Immich](https://immich.app/) photos, weather, finance, Home Assistant) through a web GUI, assign a dashboard to a device, and let the device fetch a single ready-to-display image over the LAN. All data fetching, rendering, and image conversion (monochrome, grayscale, or color per the device profile) happen server-side — the device does no rendering itself.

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
- **Deployment**: Docker Compose (multi-arch amd64 + arm64 images on GHCR)

## Quick Start

### Prerequisites

- Docker and Docker Compose v2+ installed
- A local network where your e-paper device(s) can reach the server

### 1. Clone and start

```bash
git clone <this-repo>
cd epaper-dashboard
docker compose up -d
```

That's it. The backend auto-generates a session signing secret on first startup and persists it in the database. No `.env` file or manual configuration needed.

Pre-built multi-arch images (amd64 + arm64) are published on every push to `main`:

```
ghcr.io/dado991/epaper-dashboard/backend:latest
ghcr.io/dado991/epaper-dashboard/render:latest
```

To run a specific release instead of `latest`, set `EPAPER_TAG` (e.g. `EPAPER_TAG=0.1.0 docker compose up -d`).

#### Local stacks (development)

Two more compose files build from local source. Each has its own Compose project name, so the three stacks never share containers, networks or data:

| File | Purpose | Data | Host ports |
|------|---------|------|-----------|
| `docker-compose.yml` | Production, GHCR images | volume `epaper-dashboard_data` | 8080 / 8081 |
| `docker-compose.dev.yml` | Manual testing, auth disabled, debug logs | host folder `../db-data/` | 8080 / 8081 |
| `docker-compose.agent.yml` | Automated/agent testing and debugging, auth disabled, debug logs | host folder `./.agent-data/` | 127.0.0.1:18080 / 18081 / 18082 |

```bash
# Manual testing
npm run dev:up        # create ../db-data, build + start detached
npm run dev:logs
npm run dev:down      # keeps the data folder

# Agent testing / debugging (runs alongside the dev stack)
npm run agent:seed    # optional: copy the dev data folder into .agent-data
npm run agent:up      # creates .agent-data, builds, starts, waits for healthy
npm run agent:logs
npm run agent:down
```

The agent stack runs the backend as your host user (uid/gid 1000 by default, override with `AGENT_UID` / `AGENT_GID`), so the SQLite DB, widget images, Immich cache and restore snapshots in `.agent-data/` can be opened and removed without sudo. Port 18082 exposes the internal render-target HTML on loopback for inspecting what the render service screenshots.

### 2. Complete the setup wizard

Open `http://<your-server-ip>:8080` in a browser. You'll be prompted to create an admin account (username, password) and configure your timezone and unit system (metric/imperial).

### 3. Enroll a device

1. Go to **Devices** and click **Add Device**
2. Enter a name, resolution (e.g. 800x480), orientation (landscape), and a device profile (color model + conversion algorithm — the monochrome e-paper preset is the default)
3. The system will show you the generated **device token exactly once** — copy it immediately. You'll need it for the device's ESPHome config (as part of `reterminal_e1001__image_url`).

### 4. Create widgets and a dashboard

1. Go to **Widgets** and create widgets (static text, calendar, weather, etc.)
2. (Optional) Go to **Layouts** to tweak a built-in grid's dividers or create a custom layout
3. Go to **Dashboards**, create a new dashboard matching your device's orientation, pick a layout, and assign widgets to its slots. Saving regenerates the dashboard's list thumbnail, and you can render an on-demand preview for any device profile
4. Back in **Devices**, assign the dashboard to a device page (page 0 is the primary page)

### 5. Point the device at the image endpoint

Configure your ESPHome device to fetch:

```
http://<your-server-ip>:8081/image?device_token=<YOUR_DEVICE_TOKEN>
```

See the [ESPHome Configuration](#esphome-configuration-reterminal-e1001) section below for the ready-to-flash firmware files and how to choose between them.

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

The **image port** (default 8081) should **NOT** be exposed through your reverse proxy. It's intended for LAN-only access by your e-paper devices. It uses per-device token authentication only (no sessions, no CSRF), so exposing it to the internet would be inappropriate.

If your server has a public-facing interface, bind the image port to your LAN interface only:

```bash
# In .env or directly in the ports mapping — bind only to LAN IP, not 0.0.0.0
IMAGE_HOST_PORT=192.168.1.50:8081:8081
```

Or use firewall rules to restrict access to the image port from your local subnet.

## ESPHome Configuration (reTerminal E1001)

The reTerminal E1001 uses an ESP32-S3 with a 7.5" e-paper display driven over SPI. Ready-to-flash ESPHome configs live in [`esphome/reTerminal E1001/`](esphome/reTerminal%20E1001). Rather than a single inline snippet, the repo ships several complete firmware files so you can pick the one that matches your ESPHome version and needs.

### Which firmware file to use

| File | Display driver | Color | ESPHome | Use it when |
|------|----------------|-------|---------|-------------|
| **`e1001_dashboard_stable.yaml`** | `epaper_spi` platform, built-in `seeed-reterminal-e1001` model | 1-bit B/W | **≥ 2026.9.0** | **Default. Start here.** The officially-supported E1001 driver on the newer non-blocking, queue-based state machine — a better fit for a deep-sleep device. This is the daily-driver firmware. Needs nothing beyond stock ESPHome 2026.9.0+. |
| **`e1001_dashboard_old.yaml`** | mainline `waveshare_epaper` (`7.50inv2`) | 1-bit B/W | any recent | **Deprecated.** The previous stable build on the older blocking `waveshare_epaper` driver. Use only if you cannot update ESPHome to 2026.9.0 yet. Feature-identical to the new stable at runtime. |
| **`e1001_dashboard_dev.yaml`** | `waveshare_epaper` from PR #15682 (`7.50inv2p4gray`) | **4-level grayscale (experimental)** | any recent | You specifically want to test 4-level grayscale. **Not for daily use** — known to hang in `wait_until_idle_()` on post-Sept-2023 "p"-revision panels, requiring a physical power-cycle. Keep the stable file ready to reflash. |
| **`e1001_example.yaml`** | `waveshare_epaper` | 1-bit B/W | any recent | Not a dashboard client. A full hardware reference that exercises every onboard peripheral (display, 3 buttons, buzzer, LED, battery ADC, SHT4x, RTC, PDM mic, microSD, deep sleep). Handy for bring-up and pin verification. |

All three dashboard files (`stable`, `old`, `dev`) behave identically at runtime: on each wake they power the rails, read the onboard sensors, download the current dashboard image from the backend, draw it full-screen with a small status bar (battery %, temperature, humidity, last refresh), then enter a night-aware deep sleep. They differ only in the display driver and color depth noted above.

### Flashing

1. Open the file you picked in the ESPHome dashboard (or use the ESPHome CLI).
2. Create a `secrets.yaml` alongside it with the required secrets (see below).
3. Compile and flash over USB for the first flash; subsequent updates can go over the air (OTA).

### Required secrets (`secrets.yaml`)

| Secret | Description |
|--------|-------------|
| `reterminal_e1001__image_url` | Full dashboard image URL **with token**, copied straight from the device's menu in the web GUI, e.g. `http://192.168.1.50:8081/image?device_token=abc123` |
| `reterminal_e1001__encryption_key` | Home Assistant API encryption key |
| `reterminal_e1001__ota_password` | OTA update password |
| `wifi_ssid` / `wifi_password` | Wi-Fi credentials |

The image URL uses a per-device **token** (`device_token=...`) issued when you enroll the device — copy it from the device's menu in the GUI. Point the firmware at your server's LAN address on the image port (default 8081).

### Wake schedule and power

The dashboard firmware is built for battery use: it wakes on a schedule, refreshes once, and deep-sleeps. By default it wakes every 3h during an active window (07:00–23:00) and sleeps through the night until the next 07:00 to conserve battery. Press **KEY0** (the right green button) to wake and refresh manually at any time — a short jingle plays only on a manual wake.

This on-device schedule is **completely independent** of how the backend keeps images fresh. For a `scheduled` device the backend pre-warms the cache; for a `lazy` device it renders on demand when the image endpoint is hit, bounded by the device's minimum render interval. Either way the device simply fetches the latest image when it wakes. Adjust the `wake_*` substitutions at the top of the file for a different cadence.

### Restricted / offline networks

The device only needs to reach two things: the backend image endpoint (port 8081) and, for time sync, Home Assistant over the native API. It does **not** use SNTP/NTP, so it works on a locked-down network with no internet access as long as Home Assistant is reachable. Time is written to the onboard PCF8563 RTC (CR1220-backed) once and survives deep sleep, so the night-aware schedule keeps working across wakes.

### Conditional requests

The image endpoint supports `If-None-Match` / `If-Modified-Since` headers. ESPHome's `online_image` component handles this automatically — if the image hasn't changed since the last fetch, the server responds with HTTP 304 (no body), saving bandwidth and e-paper refresh cycles.

### Pin mapping notes

The SPI and control pin assignments in these files are for the standard reTerminal E1001 e-paper adapter board. If your hardware revision differs, consult the [Seeed wiki](https://wiki.seeedstudio.com/getting_started_with_reterminal_e1001/) for the correct pinout.

## CI/CD

A GitHub Actions workflow (`.github/workflows/build-and-publish.yml`) builds and publishes Docker images automatically:

- **On push to `main`**: builds both images and pushes to GHCR with `latest` + commit SHA tags
- **On version tags** (`v1.0.0`): additionally tags with semver (`1.0.0`, `1.0`)
- **On pull requests**: builds only (no push), to verify the Dockerfiles work

Images are built for both `linux/amd64` and `linux/arm64`. No extra secrets are needed — the workflow uses the built-in `GITHUB_TOKEN` for GHCR auth.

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
├── esphome/              Ready-to-flash ESPHome firmware for reTerminal E1001
├── tests/
│   └── integration/      Integration test suite
├── docker-compose.yml        Production (pulls GHCR images)
├── docker-compose.dev.yml    Manual testing (builds locally, auth disabled, data in ../db-data)
├── docker-compose.agent.yml  Agent testing/debugging (builds locally, data in ./.agent-data)
├── scripts/agent-seed.sh     Copies the dev data folder into .agent-data
└── .kiro/                Steering + specs (requirements, design, tasks)
```

## Manual Verification Checklist

After deploying a fresh stack (`docker compose up` on empty volumes), walk through these steps to confirm the system is working end-to-end:

### 1. Stack startup
- [ ] `docker compose up -d` completes without errors
- [ ] `docker compose ps` shows both containers healthy
- [ ] `curl http://localhost:8080/health` returns `{"status":"ok",...}`
- [ ] `curl http://localhost:8081/health` returns `{"status":"ok",...}`

### 2. First-run setup
- [ ] Open `http://localhost:8080` — you're redirected to the setup wizard
- [ ] Complete the wizard (username, password, timezone, unit system)
- [ ] After setup, you're redirected to login
- [ ] Attempting setup again (e.g. `POST /api/setup`) returns 409

### 3. Authentication
- [ ] Login with the credentials you just created
- [ ] Accessing any admin route without a session returns 401
- [ ] After login, admin routes work normally

### 4. Device enrollment
- [ ] Create a device (e.g. "Living Room", 800x480, landscape, monochrome e-paper profile)
- [ ] The device token is displayed exactly once — copy it
- [ ] Refresh the device list — the token is no longer shown
- [ ] Test the image endpoint: `curl "http://localhost:8081/image?device_token=<TOKEN>"` returns 200 (or triggers a render if no dashboard is assigned yet)
- [ ] Test with an invalid token: `curl "http://localhost:8081/image?device_token=invalid"` returns 401/403

### 5. Widget creation
- [ ] Create a static_text widget (e.g. "Hello, World!")
- [ ] Create a datetime widget
- [ ] (Optional) Create a google_calendar widget with a valid `.ics` URL
- [ ] (Optional) Create a weather widget with valid provider credentials

### 6. Dashboard composition
- [ ] Create a dashboard matching the device's resolution/orientation
- [ ] Pick a layout (e.g. the built-in 2x1)
- [ ] Assign widgets to slots
- [ ] Click preview — you should see a rendered PNG of the dashboard

### 7. Device assignment and image serving
- [ ] Assign the dashboard to your device
- [ ] Fetch the image: `curl -o test.png "http://localhost:8081/image?device_token=<TOKEN>"`
- [ ] Open `test.png` — it should show your dashboard content at 800x480
- [ ] Fetch again with `If-None-Match` header from the first response's `ETag` — returns 304

### 8. Network isolation (render container)
- [ ] `docker compose exec render node -e "fetch('https://example.com').catch(e => console.log('BLOCKED:', e.cause?.code))"` — should fail/timeout, confirming no internet access

### 9. Automatic refresh after an edit
- [ ] Edit the assigned widget (e.g. change the static_text content) — this makes the cached image stale (bumps the dashboard's render revision)
- [ ] For a `lazy` device, re-fetch the image once the device's minimum render interval has elapsed and confirm it reflects the edit
- [ ] For a `scheduled` device, wait one scheduler tick (`SCHEDULER_INTERVAL_MS`) and confirm the cache is re-rendered without a manual fetch

## Disclaimer

This is a personal hobby project, built entirely with AI-assisted tools. It is provided as-is, with no guarantees of stability, correctness, or ongoing maintenance. Use at your own risk.

## License

Licensed under the [MIT License](LICENSE).
