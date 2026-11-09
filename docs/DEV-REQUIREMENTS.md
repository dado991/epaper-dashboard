# Development requirements

What a fresh workstation needs to develop, test and run this project. Verified on Debian 13 (trixie), x86_64.

For a one-shot install on Debian/Ubuntu, run `bash scripts/setup-dev.sh`.

## Required

| Component               | Version                                       | Why                                                                                                   |
| ----------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Node.js                 | >= 24 (`engines` in `package.json`)           | backend, render, GUI, tooling. Bundles npm.                                                           |
| npm                     | bundled with Node 24                          | npm workspaces (`backend`, `gui`, `render`, `tests/integration`). Use `npm ci` to match the lockfile. |
| git                     | any recent                                    | source control                                                                                        |
| C/C++ toolchain, Python | `build-essential` (gcc, g++, make), `python3` | `better-sqlite3` is compiled with node-gyp. Same packages as `backend/Dockerfile`.                    |

## Required for integration and e2e tests, and for running the stack

| Component             | Version | Why                                                                                  |
| --------------------- | ------- | ------------------------------------------------------------------------------------ |
| Docker Engine         | 25+     | `npm run test:integration`, `npm run test:e2e`, `npm run dev:up`, `npm run agent:up` |
| Docker Compose plugin | v2+     | `docker compose ...`. Your user must be in the `docker` group (or use sudo).         |

Unit tests (`npm test`, `cd gui && npm test`) do not need Docker.

## Required for GUI e2e tests only

| Component           | Install                                     | Why                                            |
| ------------------- | ------------------------------------------- | ---------------------------------------------- |
| Playwright Chromium | `cd gui && npx playwright install chromium` | `npm run test:e2e` (`@playwright/test` 1.64.0) |

Optional system packages Playwright suggests for headless Chromium: `fonts-freefont-ttf fonts-ipafont-gothic fonts-noto-color-emoji fonts-unifont fonts-wqy-zenhei xvfb`.

## Optional

| Component | Why                                                   |
| --------- | ----------------------------------------------------- |
| curl      | fetching installers, health checks                    |
| unzip     | inspecting backup ZIPs                                |
| ESPHome   | only if you build or flash the firmware in `esphome/` |

## Install steps (any machine)

1. Install Node 24, git, Docker + Compose, `build-essential`, `python3`.
2. `npm ci` at the repo root (installs all workspaces).
3. `cd gui && npx playwright install chromium` (only for e2e).
4. Verify:

```bash
npm run build && npm run lint && npm run format:check
npm test
(cd gui && npm test)
```

## Notes

- The `puppeteer` package runs an install script. npm 11 reports it as "not yet covered by allowScripts". The render service runs inside Docker with its own Chrome, so local tests do not need it.
- Do not copy `node_modules` between machines. It contains compiled binaries and symlinks that break. Always run `npm ci` on the new machine.
- Local data folders (`.agent-data/`, `backend/data/`) are runtime state, not requirements.
