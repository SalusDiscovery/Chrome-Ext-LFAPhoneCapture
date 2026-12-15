#!/usr/bin/env bash
set -euo pipefail

# Syncs prebuilt WebAssembly and JS SDK files from C-Library-FastImageAnalysis
# into BOTH panel/vendor/fia/ (Chrome Side Panel) and docs/vendor/fia/ (HTTPS Phone PWA)
# plus shared row-formatter/hotkey utilities so both sides stay 100% self-contained.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
UPSTREAM_DEFAULT="$(cd "${REPO_ROOT}/.." && pwd)/C-Library-FastImageAnalysis"
UPSTREAM="${1:-${FIA_UPSTREAM_DIR:-${UPSTREAM_DEFAULT}}}"

if [[ ! -d "${UPSTREAM}/wasm/dist" || ! -d "${UPSTREAM}/wasm/js" ]]; then
  echo "ERROR: Could not find C-Library-FastImageAnalysis wasm artifacts at: ${UPSTREAM}" >&2
  exit 1
fi

GIT_SHA="$(git -C "${UPSTREAM}" rev-parse --short HEAD 2>/dev/null || echo "unknown")"
SYNC_UTC="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
WASM_BYTES="$(wc -c < "${UPSTREAM}/wasm/dist/lfa_computer.wasm" | tr -d ' ')"
WASM_HASH="$(cat "${UPSTREAM}/wasm/dist/lfa_computer.wasm" "${UPSTREAM}/wasm/js/"*.js "${REPO_ROOT}/shared/js/p2p-link.js" "${REPO_ROOT}/docs/js/phone-app.js" | shasum -a 256 | awk '{print substr($1,1,10)}')"

sync_target() {
  local dest="$1"
  mkdir -p "${dest}/dist" "${dest}/js"
  cp "${UPSTREAM}/wasm/dist/lfa_computer.js" "${dest}/dist/lfa_computer.js"
  cp "${UPSTREAM}/wasm/dist/lfa_computer.wasm" "${dest}/dist/lfa_computer.wasm"
  for f in fia-camera-source.js fia-viewport.js fia-stream.js fia-worker.js fia-overlay.js fia-plot.js; do
    cp "${UPSTREAM}/wasm/js/${f}" "${dest}/js/${f}"
  done
  cat > "${dest}/build-id.js" <<EOF
window.FIA_WASM_BUILD = "${WASM_HASH}";
EOF
  cat > "${dest}/VERSION.json" <<EOF
{
  "source_repo": "C-Library-FastImageAnalysis",
  "source_commit": "${GIT_SHA}",
  "wasm_hash": "${WASM_HASH}",
  "synced_utc": "${SYNC_UTC}",
  "wasm_bytes": ${WASM_BYTES}
}
EOF
}

sync_target "${REPO_ROOT}/panel/vendor/fia"
sync_target "${REPO_ROOT}/docs/vendor/fia"

# Stamp fresh cache-buster query strings on vendored FIA SDK lines in docs/index.html
# (app JS/CSS cache-busters are stamped automatically by tag_version.yml on every tag,
# avoiding merge conflicts between sync_fia_deps.sh and the version bot).
if [[ -f "${REPO_ROOT}/docs/index.html" ]]; then
  sed -E -i '' "s|(vendor/fia/[^\"'?]+)\\?v=[a-f0-9]+|\\1?v=${WASM_HASH}|g" "${REPO_ROOT}/docs/index.html"
fi

# Keep docs/js/ copies of shared browser modules in sync for GitHub Pages (/docs root)
mkdir -p "${REPO_ROOT}/docs/js"
for f in p2p-link.js; do
  if [[ -f "${REPO_ROOT}/shared/js/${f}" ]]; then
    cp "${REPO_ROOT}/shared/js/${f}" "${REPO_ROOT}/docs/js/${f}"
  fi
done

echo "Synced fia WASM (${WASM_BYTES} bytes, hash=${WASM_HASH}) + 5 JS SDK files (${GIT_SHA}) -> panel/vendor/fia & docs/vendor/fia"
