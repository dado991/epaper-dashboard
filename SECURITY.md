# Security Policy

## Reporting a vulnerability

Please report security issues privately through GitHub's
["Report a vulnerability"](../../security/advisories/new) feature on this
repository instead of opening a public issue. This is a hobby project, so
responses are best effort.

## Deployment notes

- Port **8081** (device image endpoint) is LAN-only and authenticated by a
  per-device token only. Never expose it to the internet.
- Port **8080** (admin GUI and API) should sit behind a reverse proxy with HTTPS.
- Never set `DISABLE_AUTH=true` outside local development.
- The render container has no internet access by design; keep it on the
  internal Docker network.
