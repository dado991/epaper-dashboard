#!/usr/bin/env bash
#
# Validate ESPHome firmware configs using the official Docker image.
#
# This runs `esphome config <file>` inside ghcr.io/esphome/esphome so nothing is
# installed on the host. It is read-only: it only parses/validates the YAML and
# downloads any referenced remote components/fonts into a local cache. It never
# builds, flashes, or touches a device.
#
# Usage:
#   ./validate.sh                       # validate all dashboard configs in the
#                                       # default device dir
#   ./validate.sh file1.yaml file2.yaml # validate specific files (paths relative
#                                       # to the device dir, or absolute)
#   ESPHOME_TAG=beta ./validate.sh      # use a different image tag (e.g. to test
#                                       # a newer ESPHome before it hits :latest)
#   DEVICE_DIR="reTerminal E1001" ./validate.sh
#
# Secrets:
#   The configs use !secret. If a real secrets.yaml exists in the device dir it
#   is used as-is. Otherwise a temporary stub (with a valid 32-byte base64
#   encryption key) is generated for validation only and removed on exit. The
#   stub is enough for `config` to pass; it is NOT usable for a real build/flash.
#
# Requirements: docker.

set -euo pipefail

# --- Configuration -----------------------------------------------------------

# Image tag to use. Override with ESPHOME_TAG=... to test pre-release versions.
ESPHOME_TAG="${ESPHOME_TAG:-latest}"
IMAGE="ghcr.io/esphome/esphome:${ESPHOME_TAG}"

# Directory containing the device configs. Resolved relative to this script's
# location so the script works regardless of the caller's cwd.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEVICE_DIR_NAME="${DEVICE_DIR:-reTerminal E1001}"
DEVICE_DIR="${SCRIPT_DIR}/${DEVICE_DIR_NAME}"

# Default set of configs to validate when no files are passed on the CLI.
DEFAULT_GLOB="e1001_dashboard_*.yaml"

# --- Preconditions -----------------------------------------------------------

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is not installed or not on PATH." >&2
  exit 1
fi

if [[ ! -d "${DEVICE_DIR}" ]]; then
  echo "ERROR: device dir not found: ${DEVICE_DIR}" >&2
  exit 1
fi

# --- Secrets handling --------------------------------------------------------

SECRETS_FILE="${DEVICE_DIR}/secrets.yaml"
STUB_CREATED=0

cleanup() {
  # Remove the generated stub secrets (only if WE created it).
  if [[ "${STUB_CREATED}" == "1" && -f "${SECRETS_FILE}" ]]; then
    rm -f "${SECRETS_FILE}"
  fi
  # The container writes its cache as root; remove it with the container itself
  # so the host user isn't left with undeletable root-owned files.
  if [[ -d "${DEVICE_DIR}/.esphome" ]]; then
    docker run --rm -v "${DEVICE_DIR}":/config --entrypoint sh "${IMAGE}" \
      -c "rm -rf /config/.esphome" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [[ -f "${SECRETS_FILE}" ]]; then
  echo "Using existing secrets.yaml in ${DEVICE_DIR_NAME}."
else
  echo "No secrets.yaml found — generating a temporary stub for validation."
  # A valid HA API key must be exactly 32 bytes, base64-encoded.
  STUB_KEY="$(head -c 32 /dev/urandom | base64)"
  cat > "${SECRETS_FILE}" <<EOF
reterminal_e1001__image_url: "http://127.0.0.1:8081/image?device_token=stub"
reterminal_e1001__encryption_key: "${STUB_KEY}"
reterminal_e1001__ota_password: "stub-ota-password"
wifi_ssid: "stub-ssid"
wifi_password: "stub-password"
EOF
  STUB_CREATED=1
fi

# --- Determine which files to validate ---------------------------------------

declare -a FILES=()
if [[ $# -gt 0 ]]; then
  FILES=("$@")
else
  # Expand the default glob within the device dir.
  shopt -s nullglob
  for f in "${DEVICE_DIR}"/${DEFAULT_GLOB}; do
    FILES+=("$(basename "$f")")
  done
  shopt -u nullglob
fi

if [[ ${#FILES[@]} -eq 0 ]]; then
  echo "ERROR: no config files to validate (glob '${DEFAULT_GLOB}' matched nothing)." >&2
  exit 1
fi

# --- Report the image version -------------------------------------------------

IMAGE_VERSION="$(docker run --rm "${IMAGE}" version 2>/dev/null \
  | grep -E '^Version:' | awk '{print $2}' || true)"
echo "ESPHome image: ${IMAGE}  (version ${IMAGE_VERSION:-unknown})"
echo

# --- Validate each file -------------------------------------------------------

PASS=0
FAIL=0
declare -a FAILED_FILES=()

for file in "${FILES[@]}"; do
  # Allow either a bare filename (relative to device dir) or an absolute path.
  if [[ "${file}" = /* ]]; then
    rel="$(basename "${file}")"
  else
    rel="${file}"
  fi

  if [[ ! -f "${DEVICE_DIR}/${rel}" ]]; then
    echo "SKIP  ${rel}  (file not found)"
    continue
  fi

  echo "=============================================================="
  echo "Validating: ${rel}"
  echo "=============================================================="

  if docker run --rm \
      -v "${DEVICE_DIR}":/config \
      ghcr.io/esphome/esphome:"${ESPHOME_TAG}" config "${rel}" \
      > /tmp/esphome_validate_out.txt 2>&1; then
    # `esphome config` exits 0 and prints this line on success.
    if grep -q "Configuration is valid" /tmp/esphome_validate_out.txt; then
      echo "PASS  ${rel}"
      PASS=$((PASS + 1))
    else
      echo "PASS? ${rel}  (exit 0 but no 'Configuration is valid' line — check output)"
      tail -20 /tmp/esphome_validate_out.txt
      PASS=$((PASS + 1))
    fi
  else
    # Surface a concise reason (e.g. version too old, unknown model, schema err).
    echo "FAIL  ${rel}"
    grep -E "too old|Unknown|Invalid|Failed config|error" /tmp/esphome_validate_out.txt \
      | head -10 || tail -20 /tmp/esphome_validate_out.txt
    FAIL=$((FAIL + 1))
    FAILED_FILES+=("${rel}")
  fi
  echo
done

rm -f /tmp/esphome_validate_out.txt

# --- Summary ------------------------------------------------------------------

echo "=============================================================="
echo "Summary: ${PASS} passed, ${FAIL} failed"
if [[ ${FAIL} -gt 0 ]]; then
  echo "Failed: ${FAILED_FILES[*]}"
  echo "(A 'too old' failure just means the image predates the config's"
  echo " min_version — try ESPHOME_TAG=beta once the release is out.)"
  exit 1
fi
echo "All validated configs are valid."
