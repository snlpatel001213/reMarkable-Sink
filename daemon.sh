#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

NODE_BIN="${NODE_BIN:-/Users/supatel/.nvm/versions/node/v22.22.2/bin/node}"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node)"
fi

exec "$NODE_BIN" "$SCRIPT_DIR/index.js"
