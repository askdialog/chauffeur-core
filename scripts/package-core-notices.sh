#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
out=$1
mkdir -p "$out"
for path in crates/chauffeur-dictation/vendor/LICENSE crates/chauffeur-dictation/vendor/ONNX-LICENSE LICENSE THIRD_PARTY_NOTICES.md sidecar/licenses/codex-LICENSE sidecar/licenses/codex-NOTICE sidecar/licenses/playwright-core-LICENSE sidecar/licenses/playwright-core-NOTICE sidecar/licenses/playwright-core-ThirdPartyNotices.txt sidecar/licenses/playwright-core-bundled-LICENSES.txt; do
  mkdir -p "$out/$(dirname "$path")"
  cp "$path" "$out/$path"
  chmod 644 "$out/$path"
done
find "$out" -type d -exec chmod 755 {} +
