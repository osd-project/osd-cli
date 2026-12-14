#!/usr/bin/env bash
# Re-vendor contracts/schemas, contracts/fixtures and contracts/releases from
# the OSD specification repository (https://github.com/osd-project/open-service-directory),
# the normative source of the OSD contracts.
# Never edit contracts/ by hand.
#
# Usage: scripts/sync-contracts.sh <source-dir> [git-ref]   (git-ref default: origin/main)
# <source-dir> is a local checkout of osd-project/open-service-directory. If it is
# not given, $OSD_CONTRACTS_DIR is used. There is no default location.
set -euo pipefail
SRC="${1:-${OSD_CONTRACTS_DIR:-}}"
REF="${2:-origin/main}"
if [ -z "$SRC" ]; then
  echo "usage: scripts/sync-contracts.sh <source-dir> [git-ref]" >&2
  echo "  or set OSD_CONTRACTS_DIR to a local checkout of osd-project/open-service-directory" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

git -C "$SRC" fetch -q origin
SHA="$(git -C "$SRC" rev-parse "$REF")"

rm -rf "$ROOT/contracts/schemas" "$ROOT/contracts/fixtures" "$ROOT/contracts/releases"
mkdir -p "$ROOT/contracts"
git -C "$SRC" archive "$SHA" contracts/schemas contracts/fixtures contracts/releases | tar -x -C "$ROOT"

cat > "$ROOT/contracts/VENDORED.md" <<EOF
# Vendored OSD contracts

These files are a copy of the OSD contract sets (\`contracts/schemas/\`,
\`contracts/fixtures/\` and \`contracts/releases/\`), taken from the OSD
specification repository, https://github.com/osd-project/open-service-directory.
Do not edit them here.

To update: \`scripts/sync-contracts.sh <source-dir> [git-ref]\`

- Source commit: ${SHA}
- Synced: $(date -u +%Y-%m-%d)
EOF

echo "vendored contracts at ${SHA}"
