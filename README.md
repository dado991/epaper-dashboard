# E-Paper Dashboard

A self-hosted, dockerized system that generates and serves dashboard images for e-paper (and, in the future, color) IoT displays. Built with the [Seeed reTerminal E1001](https://wiki.seeedstudio.com/getting_started_with_reterminal_e1001/) (800x480 monochrome, ESP32-S3, flashed with [ESPHome](https://esphome.io/)) as the primary target device.

Design dashboards from a grid of reusable widgets (static text/images, date/time, countdowns, Google Calendar, [Immich](https://immich.app/) photos, weather) through a web GUI, assign a dashboard to a device, and let the device fetch a single ready-to-display image over the LAN. All data fetching, rendering, and monochrome conversion happen server-side — the device does no rendering itself.

## Features

- Web GUI to enroll devices, build widgets, and compose dashboards from fixed grid layout templates (single, 2x1, 1x3, 2x2, 1 large + 2 small)
- Widget types: static text, static image, date/time, countdown, Google Calendar (via private `.ics` URL, no OAuth), Immich (memories/albums), weather (OpenWeatherMap or MET Norway)
- Per-widget data refresh scheduling, independent of device polling interval
- Server-side HTML rendering via an isolated, internet-less Puppeteer render service
- Per-widget monochrome conversion (simple threshold or Floyd-Steinberg dithering)
- Device authentication via API key on a LAN-only image endpoint
- Full relational data model supporting multiple devices, dashboards, and time-of-day schedules (v1 GUI keeps it simple; v2 unlocks multi-schedule with no schema migration)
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

- **Backend**: Node.js, TypeScript, Fastify, Drizzle ORM + SQLite, sharp, node-cron
- **Render service**: Node.js, TypeScript, Puppeteer (lazy-launched, single-worker queue)
- **GUI**: Vue 3 + Vite
- **Image processing**: sharp + custom Floyd-Steinberg dithering
- **Deployment**: Docker Compose

## Quick Start

### Prerequisites

- Docker and Docker Compose v2+ installed
- A local network where your e-paper device(s) can reach the server

### 1. Clone and start

```bash
git clone <this-repo>
cd home-dashboard
docker compose up -d
```

That's it. The backend auto-generates a session signing secret on first startup and persists it in the database. No `.env` file or manual configuration needed.

Pre-built multi-arch images (amd64 + arm64) are published on every push to `main`:

```
ghcr.io/dado991/epaper-dashboard/backend:latest
ghcr.io/dado991/epaper-dashboard/render:latest
```

#### Development

A separate compose file is provided for local development. It builds from source and disables authentication:

```bash
docker compose -f docker-compose.dev.yml up --build
```

### 2. Complete the setup wizard

Open `http://<your-server-ip>:8080` in a browser. You'll be prompted to create an admin account (username, password) and configure your timezone and unit system (metric/imperial).

### 3. Enroll a device

1. Go to **Devices** and click **Add Device**
2. Enter a name, resolution (e.g. 800x480), orientation (landscape), and color mode (monochrome)
3. The system will show you the generated **API key exactly once** — copy it immediately. You'll need it for the device's ESPHome config.

### 4. Create widgets and a dashboard

1. Go to **Widgets** and create widgets (static text, calendar, weather, etc.)
2. Go to **Dashboards**, create a new dashboard matching your device's resolution/orientation/color mode, pick a layout template, and assign widgets to slots
3. Back in **Devices**, assign the dashboard to your device

### 5. Point the device at the image endpoint

Configure your ESPHome device to poll:

```
http://<your-server-ip>:8081/image?api_key=<YOUR_API_KEY>
```

See the [ESPHome Configuration](#esphome-configuration-reterminal-e1001) section below for a complete YAML snippet.

## Configuration

All configuration is baked into the compose files with sensible defaults. The session signing secret is auto-generated on first startup and stored in the database.

To customize any setting, edit the environment variables directly in `docker-compose.yml`:

| Variable | Default | Description |
|----------|---------|-------------|
| `ADMIN_HOST_PORT` | `8080` | Host port for the admin GUI/API |
| `IMAGE_HOST_PORT` | `8081` | Host port for the LAN-only device image endpoint |
| `IMAGE_BASE_URL` | `http://localhost:<IMAGE_PORT>` | Public URL devices use to reach the image endpoint (shown in GUI) |
| `DB_PATH` | `/data/db.sqlite` | Path to the SQLite database inside the container |
| `SCHEDULER_INTERVAL_MS` | `60000` | How often (ms) the dashboard scheduler checks for due re-renders |
| `BROWSER_IDLE_TIMEOUT_MS` | `600000` | How long (ms) Chromium stays alive after the render queue empties |
| `LOG_LEVEL` | `info` | Minimum log level: `error`, `warn`, `info`, or `debug` |
| `DISABLE_AUTH` | `false` | Set to `true` to bypass admin auth (dev/debug only, never in production) |

### Volumes

| Volume | Mount Point | Purpose |
|--------|-------------|---------|
| `db-data` | `/data` | SQLite database + Immich image cache |

### Networks

| Network | Containers | Internet | Purpose |
|---------|-----------|----------|---------|
| `internal-net` | backend, render | No | Render-target HTML + screenshot pipeline |
| `external-net` | backend | Yes | Outbound API calls (Calendar, Immich, weather) |

## Reverse Proxy Setup

The **admin port** (default 8080) is designed to sit behind your existing reverse proxy (Caddy, nginx, Traefik, etc.) with HTTPS termination. Example Caddy config:

```
dashboard.yourdomain.com {
    reverse_proxy localhost:8080
}
```

The **image port** (default 8081) should **NOT** be exposed through your reverse proxy. It's intended for LAN-only access by your e-paper devices. It uses API key authentication only (no sessions, no CSRF), so exposing it to the internet would be inappropriate.

If your server has a public-facing interface, bind the image port to your LAN interface only:

```bash
# In .env or directly in the ports mapping — bind only to LAN IP, not 0.0.0.0
IMAGE_HOST_PORT=192.168.1.50:8081:8081
```

Or use firewall rules to restrict access to the image port from your local subnet.

## ESPHome Configuration (reTerminal E1001)

The reTerminal E1001 uses an ESP32-S3 with a 7.5" e-paper display driven over SPI. The following ESPHome YAML configures the display and points it at this system's image endpoint.

```yaml
esphome:
  name: reterminal-epaper
  friendly_name: "reTerminal E-Paper Dashboard"

esp32:
  board: esp32-s3-devkitc-1
  framework:
    type: arduino

wifi:
  ssid: !secret wifi_ssid
  password: !secret wifi_password

api:
  encryption:
    key: !secret api_encryption_key

ota:
  - platform: esphome
    password: !secret ota_password

logger:
  level: INFO

spi:
  clk_pin: GPIO13
  mosi_pin: GPIO14

display:
  - platform: waveshare_epaper
    id: epaper_display
    model: 7.50inv2
    cs_pin: GPIO15
    dc_pin: GPIO27
    busy_pin: GPIO25
    reset_pin: GPIO26
    update_interval: never
    lambda: |-
      // The display is updated by the online_image component below;
      // no manual drawing needed here.
      it.image(0, 0, id(dashboard_image));

image:
  - platform: online_image
    id: dashboard_image
    url: "http://YOUR_SERVER_IP:8081/image?api_key=YOUR_API_KEY"
    format: PNG
    type: BINARY
    resize: 800x480
    update_interval: 15min
    on_download_finished:
      then:
        - component.update: epaper_display
```

### Pin mapping notes

The SPI and control pin assignments above are for the standard reTerminal E1001 e-paper adapter board. If your hardware revision differs, consult the [Seeed wiki](https://wiki.seeedstudio.com/getting_started_with_reterminal_e1001/) for the correct pinout.

### Polling interval

The device's `update_interval` (15 minutes in this example) is **completely independent** of the backend's per-widget data refresh schedules. The backend renders and caches images proactively; the device simply fetches the latest cached image at its own pace. You can set the device's interval shorter for more responsive updates or longer to conserve power, without affecting the backend's behavior.

### Conditional requests

The image endpoint supports `If-None-Match` / `If-Modified-Since` headers. ESPHome's `online_image` component handles this automatically — if the image hasn't changed since the last fetch, the server responds with HTTP 304 (no body), saving bandwidth and e-paper refresh cycles.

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

# Integration tests (requires Docker Compose running)
npm run test:integration

# GUI end-to-end tests (requires the full stack running)
cd gui && npm run test:e2e
```

### Project structure

```
home-dashboard/
├── backend/              Node.js/Fastify backend (admin API + image endpoint)
├── render/               Puppeteer screenshot service (no internet access)
├── gui/                  Vue 3 + Vite admin GUI
├── tests/
│   └── integration/      Integration test suite
├── docker-compose.yml      Production (pulls GHCR images)
├── docker-compose.dev.yml  Development (builds locally, auth disabled)
└── .kiro/specs/          Requirements, design, and task docs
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
- [ ] Create a device (e.g. "Living Room", 800x480, landscape, monochrome)
- [ ] The API key is displayed exactly once — copy it
- [ ] Refresh the device list — the key is no longer shown
- [ ] Test the image endpoint: `curl "http://localhost:8081/image?api_key=<KEY>"` returns 200 (or triggers a render if no dashboard is assigned yet)
- [ ] Test with an invalid key: `curl "http://localhost:8081/image?api_key=invalid"` returns 401/403

### 5. Widget creation
- [ ] Create a static_text widget (e.g. "Hello, World!")
- [ ] Create a datetime widget
- [ ] (Optional) Create a google_calendar widget with a valid `.ics` URL
- [ ] (Optional) Create a weather widget with valid provider credentials

### 6. Dashboard composition
- [ ] Create a dashboard matching the device's resolution/orientation/color mode
- [ ] Pick a layout template (e.g. 2x1)
- [ ] Assign widgets to slots
- [ ] Click preview — you should see a rendered PNG of the dashboard

### 7. Device assignment and image serving
- [ ] Assign the dashboard to your device
- [ ] Fetch the image: `curl -o test.png "http://localhost:8081/image?api_key=<KEY>"`
- [ ] Open `test.png` — it should show your dashboard content at 800x480
- [ ] Fetch again with `If-None-Match` header from the first response's `ETag` — returns 304

### 8. Network isolation (render container)
- [ ] `docker compose exec render node -e "fetch('https://example.com').catch(e => console.log('BLOCKED:', e.cause?.code))"` — should fail/timeout, confirming no internet access

### 9. Dashboard periodic refresh
- [ ] Wait for the dashboard scheduler interval to elapse
- [ ] Confirm the dashboard re-renders automatically (re-fetch the dashboard image and verify it has been updated)

## Disclaimer

This is a personal hobby project, built entirely with AI-assisted tools. It is provided as-is, with no guarantees of stability, correctness, or ongoing maintenance. Use at your own risk.

## License

Licensed under the [MIT License](LICENSE).
