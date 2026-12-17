#!/usr/bin/env bash
# Unit tests of the commit-guard extension (no model, a fake Pi API).
set -euo pipefail
command -v node >/dev/null || { echo "SKIP: node is not installed"; exit 0; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export AGENT_ROLES_STATE_DIR="$tmp/state"
unset AGENT_ROLES_DIR AGENT_ROLES_EXT_DIR AGENT_ROLES_PRESET AGENT_ROLES_LOCK_TRIES \
  AGENT_ROLES_SCAN_PAUSE AGENT_ROLES_ASYNC AGENT_ROLES_ASYNC_MODE AGENT_ROLES_ASYNC_DIR \
  AGENT_ROLES_ASYNC_SESSION AGENT_ROLES_ASYNC_PREFIX AGENT_ROLES_ASYNC_PID AGENT_ROLES_ASYNC_TOKEN
node "$(dirname "${BASH_SOURCE[0]}")/commit-guard.mjs"
