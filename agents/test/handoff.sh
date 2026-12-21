#!/usr/bin/env bash
# Unit tests of the handoff extension (no model, a fake Pi API).
set -euo pipefail
command -v node >/dev/null || { echo "SKIP: node is not installed"; exit 0; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/home"
export HOME="$tmp/home"
export XDG_STATE_HOME="$tmp/xdg-state"
export AGENT_ROLES_STATE_DIR="$tmp/state"
unset AGENT_ROLE_NAME AGENT_ROLE_MODE AGENT_ROLE_PREFIX AGENT_ROLES_DIR \
  AGENT_ROLES_EXT_DIR AGENT_ROLES_PI_DIR AGENT_ROLES_PRESET AGENT_ROLES_ASYNC \
  AGENT_ROLES_ASYNC_MODE AGENT_ROLES_ASYNC_DIR AGENT_ROLES_ASYNC_SESSION \
  AGENT_ROLES_ASYNC_PREFIX AGENT_ROLES_ASYNC_PID AGENT_ROLES_ASYNC_TOKEN
node "$(dirname "${BASH_SOURCE[0]}")/handoff.mjs"
