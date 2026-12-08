#!/bin/sh
# Builds moodle-mcp.mcpb: the compiled server plus its runtime dependencies only.
set -eu
cd "$(dirname "$0")/.."
rm -rf build/bundle
mkdir -p build/bundle
cp -R dist manifest.json package.json package-lock.json README.md build/bundle/
find build/bundle/dist -name '*.map' -delete
(cd build/bundle && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
npx -y @anthropic-ai/mcpb pack build/bundle moodle-mcp.mcpb
