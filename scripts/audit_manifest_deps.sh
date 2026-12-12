#!/usr/bin/env bash
#
# Audit the runtime dependencies declared in the integration manifest.
#
# Home Assistant installs only the manifest "requirements" on users' systems,
# so that list is what we audit. The test requirements pull in all of Home
# Assistant and are deliberately not audited here.
#
# Usage:
#   ./scripts/audit_manifest_deps.sh
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$REPO_ROOT/custom_components/alexa_shopping_categoriser/manifest.json"

REQ_FILE="$(mktemp -t manifest-requirements.XXXXXX)"
trap 'rm -f "$REQ_FILE"' EXIT

jq -r '.requirements // [] | .[]' "$MANIFEST" > "$REQ_FILE"

if [[ ! -s "$REQ_FILE" ]]; then
  echo "manifest.json declares no requirements; nothing to audit."
  exit 0
fi

uvx pip-audit --progress-spinner off -r "$REQ_FILE"
