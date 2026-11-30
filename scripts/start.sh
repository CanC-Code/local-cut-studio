#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export TMPDIR="$REPO_DIR/.cache"
mkdir -p "$TMPDIR"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Warning: ffmpeg not found in PATH."
fi

exec python3 "$REPO_DIR/server/main.py"
