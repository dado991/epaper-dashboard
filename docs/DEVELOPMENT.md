# Development guide

Notes for people who want to build, test or change the project. For installing and using it, see the [README](../README.md). For workstation requirements, see [DEV-REQUIREMENTS.md](DEV-REQUIREMENTS.md).

## Tech stack

- **Backend**: Node.js (≥24), TypeScript, Fastify 5, Drizzle ORM + better-sqlite3, sharp, node-cron, argon2
- **Render service**: Node.js, TypeScript, Fastify 5 + Puppeteer (lazy-launched, single-worker queue)
- **GUI**: Vue 3 + Vite + vue-router (TypeScript)
- **Image processing**: sharp + custom Floyd-Steinberg dithering
- **Deployment**: Docker Compose (images on GHCR; backend amd64 + arm64, render amd64)

## Local setup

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

## Local stacks (building from source)

Two more compose files build from local source. Each has its own Compose project name, so the stacks never share containers, networks or data:

| File                       | Purpose                                                    | Data                           | Host ports                      |
| -------------------------- | ---------------------------------------------------------- | ------------------------------ | ------------------------------- |
| `docker-compose.yml`       | Production, GHCR images                                    | volume `epaper-dashboard_data` | 8080 / 8081                     |
| `docker-compose.dev.yml`   | Manual testing, auth disabled, debug logs                  | host folder `../db-data/`      | 8080 / 8081                     |
| `docker-compose.agent.yml` | Automated testing and debugging, auth disabled, debug logs | host folder `./.agent-data/`   | 127.0.0.1:18080 / 18081 / 18082 |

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

## Testing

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

## Project structure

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

## Full configuration reference

All configuration is baked into the compose files with sensible defaults. The session signing secret is auto-generated on first startup and stored in the database.

The variables marked _(env)_ can be set in your shell or in a `.env` file next to `docker-compose.yml`; the others are fixed in the compose file (edit it to change them):

| Variable                  | Default                         | Description                                                              |
| ------------------------- | ------------------------------- | ------------------------------------------------------------------------ |
| `EPAPER_TAG` _(env)_      | `latest`                        | Image tag to run                                                         |
| `ADMIN_HOST_PORT` _(env)_ | `8080`                          | Host binding for the admin GUI/API                                       |
| `IMAGE_HOST_PORT` _(env)_ | `8081`                          | Host binding for the LAN-only device image endpoint                      |
| `IMAGE_BASE_URL` _(env)_  | `http://localhost:<IMAGE_PORT>` | Public URL devices use to reach the image endpoint (shown in GUI)        |
| `DB_PATH`                 | `/data/db.sqlite`               | Path to the SQLite database inside the container                         |
| `BACKUPS_DIR`             | `/data/backups`                 | Where pre-restore safety snapshots are written                           |
| `SCHEDULER_INTERVAL_MS`   | `60000`                         | How often (ms) the dashboard scheduler checks for due re-renders         |
| `BROWSER_IDLE_TIMEOUT_MS` | `600000`                        | How long (ms) Chromium stays alive after the render queue empties        |
| `LOG_LEVEL` _(env)_       | `info`                          | Minimum log level: `error`, `warn`, `info`, or `debug`                   |
| `DISABLE_AUTH`            | `false`                         | Set to `true` to bypass admin auth (dev/debug only, never in production) |

### Volumes

| Volume                           | Mount Point | Purpose                                                                   |
| -------------------------------- | ----------- | ------------------------------------------------------------------------- |
| `data` (`epaper-dashboard_data`) | `/data`     | SQLite database, widget images, Immich image cache, pre-restore snapshots |

### Networks

| Network        | Containers      | Internet | Purpose                                        |
| -------------- | --------------- | -------- | ---------------------------------------------- |
| `internal-net` | backend, render | No       | Render-target HTML + screenshot pipeline       |
| `external-net` | backend         | Yes      | Outbound API calls (Calendar, Immich, weather) |

## Backup and restore internals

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
- **Invalidates sessions.** After a successful restore you're sent to the login page and sign in with the credentials _from the backup_ — not whatever the install used before.
- **Writes a safety snapshot first.** Immediately before touching live data, the current state is exported to the backups directory (`/data/backups`, e.g. `pre-restore-<timestamp>.zip`). If anything goes wrong you can restore that snapshot to get back to where you were. A snapshot failure aborts the restore before any live data is changed.
- **Quiesces the server during apply.** While a restore is applying, scheduled re-renders pause, administrative writes return 503, and the device image endpoint serves the last cached image (or 503) so a device never fetches half-restored data. The whole apply runs in a single transaction — any failure rolls back and leaves the live database exactly as it was.

### Format versioning

The backup uses a versioned **logical** format that is decoupled from the database schema. Rather than snapshotting raw SQLite, it serializes the data model to JSON with a format version recorded in the archive manifest. On restore, an older backup is transformed forward to the current format before it's applied, so backups taken by an earlier version keep working across schema changes.

## ESPHome example: extra details

### Wake schedule and power

The example firmware is built for battery use: it wakes on a schedule, refreshes once, and deep-sleeps. By default it wakes every 3h during an active window (07:00–23:00) and sleeps through the night until the next 07:00 to conserve battery. Press **KEY0** (the right green button) to wake and refresh manually at any time. A short jingle plays only on a manual wake.

This on-device schedule is **completely independent** of how the backend keeps images fresh. For a `scheduled` device the backend pre-warms the cache; for a `lazy` device it renders on demand when the image endpoint is hit, bounded by the device's minimum render interval. Either way the device simply fetches the latest image when it wakes. Adjust the `wake_*` substitutions at the top of the file for a different cadence.

### Restricted / offline networks

The example device only needs to reach two things: the backend image endpoint (port 8081) and, for time sync, Home Assistant over the native API. It does **not** use SNTP/NTP, so it works on a locked-down network with no internet access as long as Home Assistant is reachable. Time is written to the onboard PCF8563 RTC (CR1220-backed) once and survives deep sleep, so the night-aware schedule keeps working across wakes.

### Pin mapping notes

The SPI and control pin assignments in the example are for the standard reTerminal E1001 e-paper adapter board. If your hardware differs, adapt them using your board's documentation (for the E1001, the [Seeed wiki](https://wiki.seeedstudio.com/getting_started_with_reterminal_e1001/)).
