# Pre-merge test plan: `development-fixing-new-render-pipeling` into `main`

Scope: 248 files, about +27.5k / -5k lines, 4 Drizzle migrations, backup format v4,
new render pipeline (render-cache revisions, lazy vs scheduled modes), image formats
(png, jpeg, bmp24, bmp8), new widgets, layouts editor, events log, global config page,
mobile GUI, soak harness, security dependency upgrades (puppeteer 26, @fastify/static 11).

The plan is repeatable. Every case has an ID. A failure is logged with that ID, the
commit, and the reproduction data, then re-run by ID after the fix.

## 0. Rules of engagement

- Everything runs on the **agent stack** (`docker-compose.agent.yml`, `.agent-data/`,
  ports 18080/18081/18082, auth disabled). The dev and prod stacks are never touched.
- The soak and automated suites use their own projects and ports, so they can run alongside.
- Browser checks use firefox-devtools against `http://127.0.0.1:18080`.
- Outbound services (weather, finance, Immich, Home Assistant, calendar) are exercised
  with real public endpoints where no key is needed (Open-Meteo, MET Norway, public `.ics`)
  and with `immich_test_server/` for Immich. Anything needing a private key is marked
  **N/A-keys** and checked only for form validation and error handling.
- Language for the tests: run the UI once in `en` and once in `it` (cases marked **[it]**).

## 1. Test environment

| Item              | Value                                                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Commit under test | record `git rev-parse --short HEAD` in the run log                                                                                 |
| Base              | `main` (`git merge-base HEAD main` = `b154c95`)                                                                                    |
| Stack             | `npm run agent:up`                                                                                                                 |
| Data starts       | (A) empty sandbox, (B) seeded from dev volume (`FORCE=1 npm run agent:seed`), (C) restored from `old_backup_v1/v2-for_testing.zip` |
| Viewports         | desktop 1440x900, tablet 820x1180, phone 390x844 (`set_viewport_size`)                                                             |
| Run log           | `.agents/premerge/<UTC timestamp>/` (results.md, screenshots, logs, soak report)                                                   |

Reset commands:

```bash
npm run agent:down && rm -rf .agent-data && npm run agent:up      # fresh empty sandbox (A)
npm run agent:down && FORCE=1 npm run agent:seed && npm run agent:up   # seeded sandbox (B)
```

## 2. Phases

| Phase                              | Goal                                                        | Gate to continue                |
| ---------------------------------- | ----------------------------------------------------------- | ------------------------------- |
| P1 Static gates                    | build, lint, format, unit tests, knip, migration check      | all green                       |
| P2 Automated suites                | integration, e2e, soak                                      | all green, soak report reviewed |
| P3 Fleet setup                     | create 12 devices + dashboards + widgets by hand in the GUI | fleet complete                  |
| P4 Manual GUI sweep                | every menu and function in firefox-devtools                 | no open blocker                 |
| P5 Device / render behaviour       | image endpoint, formats, modes, caching                     | no open blocker                 |
| P6 Backup / restore / upgrade      | v1, v2, current round trip, migrations                      | no open blocker                 |
| P7 Security, isolation, resilience | auth boundary, render isolation, failures                   | no open blocker                 |
| P8 Sign-off                        | results summary, issue list, merge decision                 |                                 |

### P1 Static gates

| ID   | Step                                                                                                                                                         | Expected                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| S-01 | `git status` clean, `git fetch`, branch is not behind `main` in a conflicting way (`git merge --no-commit --no-ff main` in a throwaway worktree, then abort) | no conflicts, or conflicts listed     |
| S-02 | `npm ci && npm run build`                                                                                                                                    | exit 0                                |
| S-03 | `npm run lint` and `npm run format:check`                                                                                                                    | exit 0                                |
| S-04 | `npm test` (backend + render)                                                                                                                                | all pass                              |
| S-05 | `npm run test --workspace=gui -- --run`                                                                                                                      | all pass                              |
| S-06 | `npm run soak:typecheck`                                                                                                                                     | exit 0                                |
| S-07 | `npm run db:generate` from `backend/` produces no new migration (schema and migrations in sync)                                                              | no diff in `backend/drizzle/`         |
| S-08 | `npm audit --omit=dev`                                                                                                                                       | no high/critical, or documented       |
| S-09 | `docker compose -f docker-compose.yml config` and `docker build` of backend, render                                                                          | valid, builds on amd64 (arm64 via CI) |

### P2 Automated suites

| ID   | Command                                                                                            | Expected                                                                                                                                        |
| ---- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01 | `npm run test:integration`                                                                         | all pass                                                                                                                                        |
| A-02 | `npm run test:e2e`                                                                                 | all pass                                                                                                                                        |
| A-03 | **Run by the user** (memory-heavy): `npm run soak -- --duration 30m --scheduler-interval-ms 60000` | report in `.agents/soak/<ts>/`, no image-check failures, no stale images, no render timeouts, lazy and scheduled modes both within expectations |
| A-04 | (user-run) `npm run soak -- --seed 2` a second time with a different seed                          | same result (checks for flakiness)                                                                                                              |

### P3 Fleet of at least 10 devices

Create these 12 devices on the agent stack (names `PM-01`..`PM-12`). They cover every
format, algorithm, orientation, mode and page setup. Record each token in
`.agents/premerge/<ts>/fleet.json` (sandbox only, never committed).

| Dev   | Resolution | Orient.   | Color model / algorithm      | Format            | Mode      | Pages / schedule                      |
| ----- | ---------- | --------- | ---------------------------- | ----------------- | --------- | ------------------------------------- |
| PM-01 | 800x480    | landscape | 1-bit mono / dither          | png               | lazy      | 1 page, default dashboard             |
| PM-02 | 480x800    | portrait  | 1-bit mono / threshold (128) | png               | scheduled | 1 page                                |
| PM-03 | 296x128    | landscape | 1-bit mono / threshold       | bmp8              | lazy      | 1 page                                |
| PM-04 | 400x300    | landscape | 1-bit mono / dither          | bmp24             | scheduled | 1 page                                |
| PM-05 | 800x480    | landscape | grayscale4                   | png               | lazy      | 2 pages                               |
| PM-06 | 800x480    | landscape | dither4                      | jpeg (quality 60) | scheduled | 1 page                                |
| PM-07 | 600x448    | landscape | palette7 (color)             | png               | lazy      | 1 page                                |
| PM-08 | 1872x1404  | landscape | grayscale4                   | jpeg (quality 90) | scheduled | 1 page                                |
| PM-09 | 256x128    | landscape | none (full color)            | png               | lazy      | 1 page                                |
| PM-10 | 800x480    | landscape | 1-bit mono / dither          | png               | scheduled | 3 pages, time schedules per page      |
| PM-11 | 480x800    | portrait  | grayscale4                   | bmp8              | lazy      | 1 page, no dashboard assigned         |
| PM-12 | 800x480    | landscape | 1-bit mono / dither          | png               | lazy      | shares dashboard with PM-01 (fan-out) |

Dashboards (at least 8, one per layout preset family, mixing built-in and custom layouts):
single, 2x1, 1x3, 2x2, 1 large + 2 small, 3x3, one custom layout with edited dividers,
one portrait dashboard. Widgets (at least one of each type, plus duplicates with
different config): static_text, static_image, datetime, countdown, world_clocks,
google_calendar, immich, weather (Open-Meteo and MET Norway), finance, home_assistant.

The fleet is built by hand in the GUI. The exact names and settings in the tables above
make the setup repeatable.

### P4 Manual GUI sweep (firefox-devtools)

For each case: do the action, take a snapshot, check the browser console and the network
tab for errors (`get_firefox_output`, `evaluate_script`), take a screenshot on failure.

**Shell and navigation**

| ID   | Check                                                                                                                                                           |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G-01 | Sidebar lists every route (Devices, Widgets, Dashboards, Layouts, Events, Settings); active item highlights; direct URL load of each route works (SPA fallback) |
| G-02 | Phone viewport: sidebar collapses, no horizontal scroll on any page (`npm run verify:responsive --workspace=gui` as supplement)                                 |
| G-03 | Theme light/dark toggles and persists after reload; no unreadable contrast in either                                                                            |
| G-04 | Unknown URL shows a sane result, not a blank page                                                                                                               |
| G-05 | No console errors on first load of every route                                                                                                                  |

**Setup, login, settings** (empty sandbox with `DISABLE_AUTH` off is covered in P7; here auth is off)

| ID   | Check                                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------- |
| G-10 | Settings: change timezone, unit system, language (en/it), locale, theme, event retention (12/24/72/168); each persists after reload |
| G-11 | Invalid retention value is rejected by API (400)                                                                                    |
| G-12 | **[it]** Language switch translates the GUI and the rendered dashboards (date/time, calendar, weather, countdown)                   |
| G-13 | Locale formatting is independent of language (e.g. `it` language with `en` locale)                                                  |
| G-14 | Backup download from Settings (see P6)                                                                                              |

**Devices**

| ID   | Check                                                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| G-20 | Create device with every profile in the P3 table; invalid combos are blocked in the form (e.g. incompatible format for panel)                                |
| G-21 | Token is shown once; list afterwards does not show it; copy-to-clipboard works                                                                               |
| G-22 | Image URL shown matches `/api/image-url-base` and works from the image port                                                                                  |
| G-23 | Edit device: change name, resolution, profile, render mode, min interval; list reflects changes; the next image uses the new profile                         |
| G-24 | Regenerate key: old token returns 401/403, new token works                                                                                                   |
| G-25 | Delete device: confirm dialog, device gone, token invalid, events kept                                                                                       |
| G-26 | List with 12+ devices: sorting/layout OK, status/last-seen info correct, performance OK                                                                      |
| G-27 | Pages: add, reorder, delete page; page 0 cannot be removed; default dashboard per page                                                                       |
| G-28 | Schedule view: create, edit, delete, overlap, midnight crossing, all-week and per-weekday blocks; timeline popover works; timezone from Settings is honoured |
| G-29 | Device with no dashboard assigned shows a clear state and the image endpoint behaves as documented                                                           |

**Widgets**

| ID   | Check                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| G-30 | Create one widget of each type with valid config; preview image renders                                                              |
| G-31 | Each form validates required fields and bad values with a clear message (bad URL, bad coordinates, empty text, etc.)                 |
| G-32 | Typography controls (font, size, weight, alignment) change the preview                                                               |
| G-33 | static_image: upload png/jpg, oversize, wrong type, corrupt file; quota handling                                                     |
| G-34 | weather: geocoding city search (Nominatim), both providers, units follow settings                                                    |
| G-35 | google_calendar: public `.ics` URL via test-url, bad URL error                                                                       |
| G-36 | immich: against `immich_test_server/`, memories and albums modes, image cache                                                        |
| G-37 | finance and home_assistant forms (**N/A-keys** for live data: validate form, error rendering in preview)                             |
| G-38 | Clone widget, edit, delete (delete blocked or handled when used by a dashboard; check the message)                                   |
| G-39 | Manual refresh of a remote widget; min fetch interval and backoff visible; failed fetch shows last good data or a clear error widget |

**Layouts**

| ID   | Check                                                                                                                   |
| ---- | ----------------------------------------------------------------------------------------------------------------------- |
| G-40 | Layouts list shows 13 read-only built-ins; custom layouts editable                                                      |
| G-41 | Create layout from each preset; divider editor: drag, keyboard, numeric entry, min/max limits, touch on tablet viewport |
| G-42 | Edit a layout used by dashboards: affected dashboards list is shown; dashboards and devices re-render with new dividers |
| G-43 | Delete layout in use is blocked with a message; unused layout deletes                                                   |

**Dashboards**

| ID   | Check                                                                                                                                    |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| G-50 | Create dashboard for each preset and a portrait one; slot assignment; same widget in two slots                                           |
| G-51 | Preview PNG matches device resolution; orientation correct                                                                               |
| G-52 | Edit: swap widgets, change layout, rename; thumbnail in list updates after render-relevant edits and does not update for unrelated edits |
| G-53 | Clone dashboard; delete dashboard in use by a device (blocked or handled)                                                                |
| G-54 | Manual refresh button on the dashboard and on the device (render-propagation tiers)                                                      |

**Events**

| ID   | Check                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------- |
| G-60 | Events list shows lifecycle, render outcome (with elapsed time), fetch, restore events from the actions above |
| G-61 | Filters by type, entity, time; pagination; entity-specific event panels on device/dashboard/widget edit pages |
| G-62 | Retention prune: set 12h, backdate rows via sqlite, confirm prune removes only old rows                       |
| G-63 | Deleted entity: its events remain readable                                                                    |

### P5 Device and render behaviour (API + image port 18081)

| ID   | Check                                                                                                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R-01 | For each of PM-01..PM-12: fetch the image; verify status, `Content-Type`, dimensions, format signature (PNG/JPEG/BMP header, 8-bit vs 24-bit BMP), and pixel-depth rules (1-bit has only 2 values, grayscale4 has 4, palette7 has 7) |
| R-02 | `ETag` + `If-None-Match` returns 304 while unchanged; changes after an edit                                                                                                                                                          |
| R-03 | `X-Render-Source` header values: cache vs fresh render, correct for lazy and scheduled                                                                                                                                               |
| R-04 | Lazy device: min-interval floor respected; a request inside the window serves the cached image; after an edit and the floor, the image is fresh                                                                                      |
| R-05 | Scheduled device: edit a widget, wait one scheduler tick, cache refreshes without a request                                                                                                                                          |
| R-06 | Edit during an in-flight render is never lost (edit, then fetch; image always reflects the edit; stale image is worse than an extra render)                                                                                          |
| R-07 | Fan-out: PM-01 and PM-12 share a dashboard; one edit invalidates both                                                                                                                                                                |
| R-08 | Multi-page device: the right page is served per schedule; page index parameter behaviour; fallback to default                                                                                                                        |
| R-09 | Concurrency: 12 devices requested at once, plus 30 from the soak; no 5xx, no timeouts, queue drains, render container memory stable                                                                                                  |
| R-10 | Invalid token, missing token, revoked token: 401/403, no info leak                                                                                                                                                                   |
| R-11 | Render service restart mid-load (`docker restart`): backend recovers, next request succeeds                                                                                                                                          |
| R-12 | Large panel PM-08 (1872x1404): render time, memory, within the 30 s timeout                                                                                                                                                          |
| R-13 | ESPHome: `esphome/` firmware config matches the image formats and URL shape the backend now serves (static review; flash test only if a device is at hand)                                                                           |

### P6 Backup, restore, upgrade

| ID   | Check                                                                                                                                                            |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B-01 | Export without secrets, with stripped secrets, with passphrase encryption                                                                                        |
| B-02 | Round trip: export from the 12-device sandbox, wipe the sandbox, restore, compare entity counts, tokens still valid, widget images present, previews regenerated |
| B-03 | Wrong passphrase, corrupt archive, truncated zip, unknown future format version: clear error, data untouched                                                     |
| B-04 | `old_backup_v1-for_testing.zip` restores through the transform chain to v4 (or is rejected with a clear message if the branch deliberately dropped it)           |
| B-05 | `old_backup_v2-for_testing.zip` same                                                                                                                             |
| B-06 | Restore progress page: states, completion, redirect, post-restore credentials page                                                                               |
| B-07 | Restore gate: during a restore, device image requests and renders behave as designed (restore has priority over image serving) and resume afterwards             |
| B-08 | Pre-restore safety snapshot is written to `backups/`                                                                                                             |

### P7 Security, isolation, resilience

| ID   | Check                                                                                                                                                                                                                                          |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| X-01 | Auth on (`DISABLE_AUTH` unset on a throwaway stack, e.g. the integration stack): setup wizard once only (second `POST /api/setup` is 409), login, logout, bad password, session cookie flags, every `/api/*` route returns 401 without session |
| X-02 | 8080 never accepts a device token as auth; 8081 never serves admin routes or accepts a session                                                                                                                                                 |
| X-03 | Render container has no internet (`docker compose exec render node -e "fetch('https://example.com')..."` fails); `networkIsolation.test.ts` passes                                                                                             |
| X-04 | Port 8082 not published on a non-agent stack; agent ports bound to 127.0.0.1 only                                                                                                                                                              |
| X-05 | Secrets never appear in logs, events, API responses (widget config for HA token, API keys), or unencrypted backups when stripped                                                                                                               |
| X-06 | Input handling: oversize upload, path traversal in image names, SQL-ish and HTML in text widgets (rendered escaped), huge widget text                                                                                                          |
| X-07 | Outage handling: block the external host (e.g. bad DNS for the weather URL); widgets degrade, render continues, events record the failure                                                                                                      |
| X-08 | Backend restart with data: scheduler resumes, no duplicate renders                                                                                                                                                                             |
| X-09 | Container logs for the whole run: no unhandled rejections, no repeated errors (`npm run agent:logs` captured to the run folder)                                                                                                                |

## 3. Pass criteria for merge

- P1 and P2 fully green. Soak twice with no image-check failures.
- No open **blocker** or **major** issue in P3 to P7.
- Minor issues are listed in the PR description with owners.
- Any documented, deliberate break (backup v1/v2, migrations) is reflected in the README.

## 4. Issue logging (repeatability)

Each failure becomes `.agents/premerge/<ts>/issues/ISSUE-NNN.md`:

```
ID: ISSUE-NNN        Case: G-23        Severity: blocker | major | minor
Commit: <sha>        Data start: A | B | C        Viewport/locale: ...
Steps: (exact clicks/requests, device and dashboard names from fleet.json)
Expected / Actual:
Evidence: screenshot, console output, container log excerpt, event ids
Fix commit: <sha>    Re-test result: pass | fail (date)
```

After a fix: rebuild with `npm run agent:up`, re-run the failing case ID, then re-run the
cases listed under "related" plus P1 and A-01. Regression sweep before sign-off: full P4
smoke subset (G-01, G-20, G-30, G-50, G-60) and R-01.

## 5. Results template (`results.md`)

| Case | Result (pass/fail/N/A) | Issue | Notes |
| ---- | ---------------------- | ----- | ----- |

## 6. Decisions taken

1. **No seed script.** The whole fleet, widgets, layouts and dashboards are created by hand
   through the real GUI in Firefox (firefox-devtools). The API is used only for read-only
   checks (image port headers and bytes, `GET` state) and for sqlite inspection.
2. **External data.**
   - Immich: the server in `immich_test_server` (gitignored; read at test time, never copied
     into docs, logs or commits).
   - Finance: key in `financeapi_key_for_test` (gitignored).
   - Home Assistant and calendar: synthetic, from `tests/premerge/mock-services.ts`
     (`npx tsx tests/premerge/mock-services.ts`, reached from the backend container through
     the Docker network gateway). Use `POST /_set/<entity>` to change a state during tests.
3. **No migration upgrade test (B-09 dropped).**
4. **Issues are reported, not fixed.** Each goes to `.agents/premerge/<ts>/issues/` and we
   decide together.
