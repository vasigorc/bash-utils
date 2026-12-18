#!/usr/bin/env bash
# Exercise the real clerk role and launcher with stub Pi and herdr only.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/work" "$tmp/user-agent" "$tmp/agents"
export PATH="$tmp/bin:$PATH" XDG_CACHE_HOME="$tmp/cache" XDG_STATE_HOME="$tmp/state"
export AGENT_ROLES_CONFIG="$tmp/config.json" AGENT_ROLES_DIR="$root/agents/roles"
export AGENT_ROLES_PI_DIR="$tmp/pi-agent" PI_CODING_AGENT_DIR="$tmp/user-agent"
export AGENT_ROLES_STATE_DIR="$tmp/state/agent-roles" HERDR_LOG="$tmp/herdr.log"
export AGENTS="$tmp/agents"
export HERDR_ENV=1 HERDR_TAB_ID=wT:t2 HERDR_PANE_ID=caller
unset AGENT_ROLES_PRESET AGENT_ROLES_EXT_DIR AGENT_ROLES_HERE_TRIES AGENT_ROLES_LOCK_TRIES \
  AGENT_ROLES_SCAN_PAUSE AGENT_ROLES_SWITCH_TRIES AGENT_ROLES_ASYNC AGENT_ROLES_ASYNC_MODE \
  AGENT_ROLES_ASYNC_DIR AGENT_ROLES_ASYNC_SESSION AGENT_ROLES_ASYNC_PREFIX \
  AGENT_ROLES_ASYNC_PID AGENT_ROLES_ASYNC_TOKEN AGENT_ROLE_NAME \
  AGENT_ROLE_PREFIX AGENT_ROLE_MODE AGENT_ROLE_LAUNCH_ID HW_MODEL HW_ORCHESTRATOR

cp "$root/agents/roles/config.example.json" "$AGENT_ROLES_CONFIG"

cat >"$tmp/bin/pi" <<'STUB'
#!/usr/bin/env bash
[[ " $* " == *" --list-models "* ]] || { echo "unexpected pi call: $*" >&2; exit 1; }
printf '%s\n' \
  'fireworks fireworks:accounts/fireworks/models/deepseek-v4p1-flash' \
  'anthropic claude-sonnet-5-5' \
  'anthropic claude-opus-5-5' \
  'openai gpt-6.1-sol' \
  'google gemini-4-neon'
STUB

cat >"$tmp/bin/herdr" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'agent get')
    [[ -f $AGENTS/$3 ]] || { echo '{"error":{"code":"agent_not_found"}}'; exit 1; }
    jq -n --arg p "$(cat "$AGENTS/$3")" '{result: {agent: {pane_id: $p}}}' ;;
  'agent list')
    [[ -n ${ORCH_SESSION:-} ]] || exit 1
    jq -n --arg f "$ORCH_SESSION" '{result: {agents: [{pane_id: "caller", name: null,
      agent_session: {kind: "path", value: $f}}]}}' ;;
  'pane list')
    echo '{"result":{"panes":[{"pane_id":"side-pane","tab_id":"wT:t2","label":"side","agent":{"name":"busy"}}]}}' ;;
  'pane split')
    echo "$*" >>"$HERDR_LOG"
    echo '{"result":{"pane":{"pane_id":"new-pane"}}}' ;;
  'pane rename'|'pane run')
    echo "$*" >>"$HERDR_LOG" ;;
  'agent start')
    echo "$*" >>"$HERDR_LOG"
    echo '{"result":{}}' ;;
  *)
    echo "Unexpected herdr call: $*" >&2
    exit 1 ;;
esac
STUB
chmod +x "$tmp/bin/pi" "$tmp/bin/herdr"

launch() { bash "$root/agents/bin/agent-role" "$@"; }

failures=0
check() {
  local description=$1
  shift
  if "$@" >"$tmp/check.out" 2>&1; then
    echo "PASS: $description"
  else
    echo "FAIL: $description"
    [[ ! -s $tmp/check.out ]] || cat "$tmp/check.out"
    failures=$((failures + 1))
  fi
}

# 1. --list discovers clerk without starting panes or agents.
if launch --list >"$tmp/list" 2>"$tmp/list.err"; then
  check 'clerk is discoverable' grep -qx 'clerk' "$tmp/list"
  check 'list omits prompt fragments' bash -c '! grep -q "^_" "$1"' _ "$tmp/list"
  check 'list starts no panes or agents' test ! -s "$HERDR_LOG"
else
  echo 'FAIL: agent-role --list'
  cat "$tmp/list.err"
  failures=$((failures + 1))
fi

# 2. --list-teams prints clerk for both core and primavera.
if launch --list-teams >"$tmp/teams" 2>"$tmp/teams.err"; then
  check 'list-teams has no stderr warnings' test ! -s "$tmp/teams.err"
  awk '/^core$/{f=1;next} /^$/{f=0} f' "$tmp/teams" >"$tmp/team-core"
  awk '/^primavera$/{f=1;next} /^$/{f=0} f' "$tmp/teams" >"$tmp/team-primavera"
  check 'list-teams prints clerk for core' grep -Eq '^  clerk[[:space:]]+budget -> fireworks/fireworks:accounts/fireworks/models/deepseek-v4p1-flash$' "$tmp/team-core"
  check 'list-teams prints clerk for primavera' grep -Eq '^  clerk[[:space:]]+budget -> fireworks/fireworks:accounts/fireworks/models/deepseek-v4p1-flash$' "$tmp/team-primavera"
  check 'both example teams assign clerk budget' jq -e '.teams.core.clerk == "budget" and .teams.primavera.clerk == "budget"' "$AGENT_ROLES_CONFIG"
else
  echo 'FAIL: agent-role --list-teams'
  cat "$tmp/teams.err"
  failures=$((failures + 1))
fi

# 3. --dry-run for none, core, and primavera.
for team in none core primavera; do
  args=()
  [[ $team == none ]] || args=(--team "$team")
  if launch clerk ${args[@]+"${args[@]}"} --dry-run >"$tmp/dry" 2>"$tmp/err"; then
    check "$team uses budget" grep -q "team: $team; preset: budget" "$tmp/dry"
    check "$team uses approved budget model" grep -q -- '--model fireworks/fireworks:accounts/fireworks/models/deepseek-v4p1-flash' "$tmp/dry"
    check "$team uses side placement" grep -Fq '\<side\>' "$tmp/dry"
    check "$team keeps worker isolation" grep -Fq "PI_CODING_AGENT_DIR=$AGENT_ROLES_PI_DIR" "$tmp/dry"
  else
    echo "FAIL: $team clerk dry-run"
    cat "$tmp/err"
    failures=$((failures + 1))
  fi
done

# 4. Team assignment overrides frontmatter; omitting it falls back to budget.
jq '.teams.core.clerk = "critic"' "$AGENT_ROLES_CONFIG" >"$tmp/override.json"
if AGENT_ROLES_CONFIG="$tmp/override.json" launch clerk --team core --dry-run >"$tmp/override" 2>&1; then
  check 'team assignment overrides frontmatter preset' grep -q 'team: core; preset: critic' "$tmp/override"
  check 'team override resolves critic model' grep -q -- '--model openai/gpt-6.1-sol' "$tmp/override"
else
  echo 'FAIL: clerk team override dry-run'
  cat "$tmp/override"
  failures=$((failures + 1))
fi

jq 'del(.teams.core.clerk)' "$AGENT_ROLES_CONFIG" >"$tmp/fallback.json"
if AGENT_ROLES_CONFIG="$tmp/fallback.json" launch clerk --team core --dry-run >"$tmp/fallback" 2>&1; then
  check 'missing team assignment falls back to budget' grep -q 'team: core; preset: budget' "$tmp/fallback"
  check 'fallback resolves budget model' grep -q -- '--model fireworks/fireworks:accounts/fireworks/models/deepseek-v4p1-flash' "$tmp/fallback"
else
  echo 'FAIL: clerk fallback dry-run'
  cat "$tmp/fallback"
  failures=$((failures + 1))
fi

# 5. Task mode and --chat mode start with exact tools and prompt.
for mode in task chat; do
  args=()
  [[ $mode == task ]] || args=(--chat)
  : >"$HERDR_LOG"
  if launch clerk ${args[@]+"${args[@]}"} --cwd "$tmp/work" >"$tmp/start" 2>"$tmp/err"; then
    check "$mode splits below side column" grep -q '^pane split side-pane --direction down' "$HERDR_LOG"
    check "$mode exports worker mode" grep -q "AGENT_ROLE_MODE=$mode" "$HERDR_LOG"
    check "$mode uses isolated worker dir" grep -Fq "PI_CODING_AGENT_DIR=$AGENT_ROLES_PI_DIR" "$HERDR_LOG"
    check "$mode gets exact clerk tools" grep -q -- '--tools read,edit,write,grep,find,ls,bash' "$HERDR_LOG"
    if [[ $mode == task ]]; then
      check 'task has reply extension' grep -q 'role-reply.ts' "$HERDR_LOG"
      prompt="$tmp/cache/agent-roles/prompts/wt-t2-clerk.md"
      check 'task has STATUS contract' grep -q 'STATUS:' "$prompt"
    else
      check 'chat has no task reply extension' bash -c '! grep -q role-reply.ts "$1"' _ "$HERDR_LOG"
      prompt="$tmp/cache/agent-roles/prompts/wt-t2-clerk.md"
      check 'chat gets chat rules' grep -q 'You talk directly with a person' "$prompt"
    fi
    check "$mode includes clerk role" grep -q 'You are clerk.' "$prompt"
    check "$mode has lean worker settings" jq -e '.packages == [] and (.extensions | length > 0 and all(startswith("-builtin:")))' "$AGENT_ROLES_PI_DIR/settings.json"
  else
    echo "FAIL: clerk $mode start"
    cat "$tmp/err"
    failures=$((failures + 1))
  fi
done

# 6. warn_families does not warn when clerk shares a model family with
#    reviewer, orchestrator, or dev.
meta="$AGENT_ROLES_PI_DIR/role-agents"
mkdir -p "$meta"
rm -f "$meta"/*.json "$AGENTS"/*
write_state() {
  local name=$1 role=$2 preset=$3 model=$4 pane=$5
  jq -n --arg n "$name" --arg r "$role" --arg p "$preset" --arg m "$model" \
    --arg t "$HERDR_TAB_ID" --arg s "${name}-1" --arg w "$tmp/work" --arg pane "$pane" \
    '{name:$n, role:$r, preset:$p, model:$m, tab:$t, session:$s, cwd:$w, pane:$pane, skip:0}' \
    >"$meta/$name.json"
  printf '%s\n' "$pane" >"$AGENTS/$name"
}

export ORCH_SESSION="$tmp/orch.jsonl"
printf '%s\n' '{"type":"message","message":{"role":"assistant","provider":"google","model":"gemini-4-neon","timestamp":1767261660000}}' >"$ORCH_SESSION"
write_state "wt-t2-dev" "dev" "coder" "anthropic/claude-sonnet-5-5" "pane-dev"
write_state "wt-t2-reviewer" "reviewer" "critic" "openai/gpt-6.1-sol" "pane-rev"

for pair in \
  "reviewer:openai/gpt-6.1-sol:openai" \
  "orchestrator:google/gemini-4-neon:google" \
  "dev:anthropic/claude-sonnet-5-5:anthropic"; do
  other=${pair%%:*}
  rest=${pair#*:}
  model=${rest%%:*}
  fam=${rest#*:}
  write_state "wt-t2-clerk" "clerk" "budget" "$model" "pane-clerk"
  if launch --models >"$tmp/models.out" 2>"$tmp/models.err"; then
    check "models lists clerk ($fam)" grep -q "\"name\":\"wt-t2-clerk\",\"role\":\"clerk\".*\"family\":\"$fam\"" "$tmp/models.out"
    check "no family warning when clerk shares $fam with $other" bash -c '! grep -q "warning:" "$1"' _ "$tmp/models.err"
  else
    echo "FAIL: --models when clerk shares $fam with $other"
    cat "$tmp/models.err"
    failures=$((failures + 1))
  fi
done

# 7. Explicit /bin/bash (macOS Bash 3.2) smoke check when present.
if [[ -x /bin/bash ]]; then
  if /bin/bash "$root/agents/bin/agent-role" clerk --team primavera --dry-run >"$tmp/b32" 2>"$tmp/b32.err"; then
    check '/bin/bash runs clerk --dry-run cleanly' grep -q 'team: primavera; preset: budget' "$tmp/b32"
  else
    echo 'FAIL: /bin/bash clerk --dry-run'
    cat "$tmp/b32.err"
    failures=$((failures + 1))
  fi
fi

((failures == 0)) || { echo "$failures test(s) failed"; exit 1; }
echo 'All clerk role tests passed'
