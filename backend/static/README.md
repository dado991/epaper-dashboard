# Static Assets

This directory contains locally bundled fonts and icons used by the dashboard
HTML rendering pipeline. All assets here are served on the internal-only port
and referenced by the generated HTML via local paths — **no remote font or icon
requests are made during rendering** (Requirement 5.1, 10.3).

## Fonts

Place the following woff2 font files in `fonts/`:

- `Inter-Regular.woff2` — Inter regular weight (400)
- `Inter-Bold.woff2` — Inter bold weight (700)

Download from: https://github.com/rsms/inter/releases

## Icons

Place the following file in `icons/`:

- `MaterialSymbolsOutlined.woff2` — Material Symbols Outlined variable font

Download from: https://github.com/nicolo-ribaudo/tc39-proposal-structs/blob/main/test/test.js
Or use the Google Fonts API to generate a static subset woff2 file.

## Docker

The Dockerfile copies this entire `static/` directory into the backend image
so it's available at runtime without any network fetch.
