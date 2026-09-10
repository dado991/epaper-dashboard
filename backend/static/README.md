# Static Assets

This directory contains locally bundled fonts and icons used by the dashboard
HTML rendering pipeline. All assets here are served on the internal-only port
and referenced by the generated HTML via local paths — **no remote font or icon
requests are made during rendering** (Requirement 5.1, 10.3).

## Fonts

The `fonts/` directory holds the woff2 files for every family in
`FONT_FAMILIES` (see `backend/src/modules/widgets/providers/typography.ts`).
Each family ships a regular (400) file and, unless it is single-weight, a
bold (700) file, named `<Prefix>-Regular.woff2` / `<Prefix>-Bold.woff2` where
`<Prefix>` is the value in `FONT_FILE_MAP` (`templateEngine.ts`).

| Family | File prefix | Weights | Source |
|--------|-------------|---------|--------|
| Inter | `Inter` | 400, 700 | https://github.com/rsms/inter/releases |
| Roboto Slab | `RobotoSlab` | 400, 700 | Google Fonts |
| Bitter | `Bitter` | 400, 700 | Google Fonts |
| IBM Plex Sans | `IBMPlexSans` | 400, 700 | Google Fonts |
| IBM Plex Mono | `IBMPlexMono` | 400, 700 | Google Fonts |
| Literata | `Literata` | 400, 700 | Google Fonts |
| Archivo | `Archivo` | 400, 700 | Google Fonts |
| Space Grotesk | `SpaceGrotesk` | 400, 700 | Google Fonts |
| Public Sans | `PublicSans` | 400, 700 | Google Fonts |
| JetBrains Mono | `JetBrainsMono` | 400, 700\* | Google Fonts |
| Lora | `Lora` | 400, 700\* | Google Fonts |
| VT323 | `VT323` | 400 only | Google Fonts |
| Bebas Neue | `BebasNeue` | 400 only | Google Fonts |

All files use the Latin subset. The `latin` woff2 URL for each family can be
obtained from the Google Fonts CSS2 API with a browser `User-Agent`.

\* JetBrains Mono and Lora are distributed by Google as variable fonts: a
single woff2 covers the whole weight axis, so `-Bold.woff2` is a copy of
`-Regular.woff2` and the `@font-face` weight declaration selects the bold
instance. VT323 and Bebas Neue are single-weight (400 only) — they are listed
in `SINGLE_WEIGHT_FONTS` and get no bold `@font-face`; bold selection is
synthesized by the browser.

## Icons

Place the following file in `icons/`:

- `MaterialSymbolsOutlined.woff2` — Material Symbols Outlined variable font

Download from: https://github.com/nicolo-ribaudo/tc39-proposal-structs/blob/main/test/test.js
Or use the Google Fonts API to generate a static subset woff2 file.

## Docker

The Dockerfile copies this entire `static/` directory into the backend image
so it's available at runtime without any network fetch.
