#!/usr/bin/env bash
# Shortcut for: npx skills add vispector/visual-qa --skill '*', then Chromium.
#   bash install.sh [--source /path/to/visual-qa] [npx skills add options]
set -euo pipefail

package="github:vispector/visual-qa#semver:^0.3"
source="vispector/visual-qa"
if [[ "${1:-}" == --source ]]; then
  [[ -n "${2:-}" ]] || { echo "Usage: bash install.sh [--source /path/to/visual-qa] [npx skills add options]" >&2; exit 2; }
  source="$(cd -- "$2" && pwd -P)"
  package="$source"
  (cd "$source" && npm ci --no-audit --no-fund)
  shift 2
fi

npx -y skills@1 add "$source" --skill '*' "$@"
npx -y --package="$package" vispector-ui-check --install-browser

if [[ "$package" == /* ]]; then
  printf 'Replay runs from the MCP server package. To use this checkout, start the local MCP server with: npx -y --package=%q vispector-local-mcp\n' "$package"
fi
