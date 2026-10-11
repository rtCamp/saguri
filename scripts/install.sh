#!/bin/sh
# Build the internal Node distribution from a local checkout.
set -eu
command -v node >/dev/null 2>&1 || { printf 'Node 24+ is required\n' >&2; exit 1; }
node -e 'if(Number(process.versions.node.split(".")[0])<24)process.exit(1)'
saguri_source_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$saguri_source_dir"
npm ci
npm run build
cd dist
npm ci --omit=dev
printf 'Run: node %s/dist/packages/cli/src/bin.js help\n' "$saguri_source_dir"
