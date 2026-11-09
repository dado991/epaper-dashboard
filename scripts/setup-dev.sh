#!/usr/bin/env bash
# Sets up a Debian/Ubuntu workstation for epaper-dashboard development.
# See docs/DEV-REQUIREMENTS.md. Safe to re-run.
set -euo pipefail

NODE_MAJOR=24
NODE_DIR="$HOME/.local/node"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

SUDO=""
if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi

echo "==> System packages (needs sudo)"
$SUDO apt-get update
$SUDO apt-get install -y --no-install-recommends \
  build-essential python3 git curl ca-certificates xz-utils unzip

if ! command -v docker >/dev/null 2>&1; then
  echo "==> Docker not found. Install Docker Engine + Compose plugin:"
  echo "    https://docs.docker.com/engine/install/"
  echo "    then: sudo usermod -aG docker \$USER (log out and back in)"
fi

echo "==> Node.js ${NODE_MAJOR}"
if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge "$NODE_MAJOR" ]; then
  echo "Node $(node -v) already installed"
else
  VERSION="$(curl -fsSL https://nodejs.org/dist/index.json | python3 -c "
import json, sys
print(next(r['version'] for r in json.load(sys.stdin) if r['version'].startswith('v${NODE_MAJOR}.')))")"
  ARCH="$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')"
  TARBALL="node-${VERSION}-linux-${ARCH}.tar.xz"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  curl -fsSL -o "$TMP/$TARBALL" "https://nodejs.org/dist/${VERSION}/${TARBALL}"
  (cd "$TMP" && curl -fsSL "https://nodejs.org/dist/${VERSION}/SHASUMS256.txt" | grep " ${TARBALL}\$" | sha256sum -c -)
  mkdir -p "$NODE_DIR"
  tar -xJf "$TMP/$TARBALL" -C "$NODE_DIR" --strip-components=1
  export PATH="$NODE_DIR/bin:$PATH"
  if ! grep -q '.local/node/bin' "$HOME/.bashrc" 2>/dev/null; then
    echo 'export PATH="$HOME/.local/node/bin:$PATH"' >> "$HOME/.bashrc"
  fi
  echo "Installed Node $(node -v) in $NODE_DIR (open a new shell to pick up PATH)"
fi

echo "==> npm dependencies"
cd "$REPO_ROOT"
rm -rf node_modules backend/node_modules gui/node_modules render/node_modules
npm ci

echo "==> Playwright Chromium (GUI e2e tests)"
(cd gui && npx playwright install chromium)

echo "==> Done. Verify with: npm run build && npm run lint && npm test"
