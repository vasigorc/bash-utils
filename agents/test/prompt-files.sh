#!/usr/bin/env bash
# The prompt file of a launch is named after the agent, so two agents never
# share a file, also when they run the same role from two agent-role trees or
# two roles dirs. Dry runs against a stub pi: no server or agents are started.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/proj"
export PATH="$tmp/bin:$PATH"
export AGENT_ROLES_CONFIG="$tmp/config.json"
export XDG_CACHE_HOME="$tmp/cache" XDG_STATE_HOME="$tmp/state"
export AGENT_ROLES_STATE_DIR="$tmp/state/agent-roles"
export AGENT_ROLES_PI_DIR="$tmp/pi-agent" PI_CODING_AGENT_DIR="$tmp/user-agent"
export HERDR_ENV=1 HERDR_PANE_ID=caller HERDR_TAB_ID=wT:t2
unset AGENT_ROLES_DIR AGENT_ROLES_PRESET AGENT_ROLES_EXT_DIR AGENT_ROLES_HERE_TRIES \
  AGENT_ROLES_LOCK_TRIES AGENT_ROLES_SCAN_PAUSE AGENT_ROLES_SWITCH_TRIES AGENT_ROLES_ASYNC \
  AGENT_ROLES_ASYNC_MODE AGENT_ROLES_ASYNC_DIR AGENT_ROLES_ASYNC_SESSION \
  AGENT_ROLES_ASYNC_PREFIX AGENT_ROLES_ASYNC_PID AGENT_ROLES_ASYNC_TOKEN
mkdir -p "$PI_CODING_AGENT_DIR"
echo '{}' >"$PI_CODING_AGENT_DIR/settings.json"
cd "$tmp/proj"

cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{"presets": {"coder": "anthropic/claude-sonnet-5-5"}, "pinned": []}
JSON
cat >"$tmp/bin/pi" <<'STUB'
#!/usr/bin/env bash
[[ $1 == --list-models ]] || { echo "unexpected pi call: $*" >&2; exit 1; }
printf '%s\n' 'provider   model' 'anthropic  claude-sonnet-5-5'
STUB
# An agent is a file in $AGENTS that holds its pane (a stub herdr).
export AGENTS=$tmp/agents HERDR_LOG=$tmp/herdr.log
mkdir -p "$AGENTS"
cat >"$tmp/bin/herdr" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
log() { printf '%s\n' "$*" >>"$HERDR_LOG"; }
case "$1 $2" in
  'agent get')
    [[ -f $AGENTS/$3 ]] || { echo '{"error":{"code":"agent_not_found"}}'; exit 1; }
    jq -n --arg p "$(cat "$AGENTS/$3")" '{result: {agent: {pane_id: $p}}}' ;;
  'agent start')
    log "start $*"
    echo "$7" >"$AGENTS/$3"
    echo '{"result":{}}' ;;
  'agent focus') log "focus $3" ;;
  'pane split')
    log "split $3 $5"
    echo '{"result":{"pane":{"pane_id":"new-pane"}}}' ;;
  'pane rename') ;;
  'pane close')
    log "close $3"
    grep -lx -- "$3" "$AGENTS"/* 2>/dev/null | xargs rm -f ;;
  'pane list') echo '{"result":{"panes":[]}}' ;;
  'agent list') exit 1 ;;
  *) echo "Unexpected herdr call: $*" >&2; exit 1 ;;
esac
STUB
chmod +x "$tmp/bin/pi" "$tmp/bin/herdr"
prompts=$XDG_CACHE_HOME/agent-roles/prompts

failures=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }
check() { local d=$1; shift; if "$@" >"$tmp/check.out" 2>&1; then pass "$d"; else fail "$d"; cat "$tmp/check.out"; fi; }

# Tree A is the repo. Tree B is a copy that builds other text: another role
# file and another orchestrator file.
copy=$tmp/copy
mkdir -p "$copy"
cp -R "$root/agents" "$copy/agents"
echo 'MARKER-B' >>"$copy/agents/roles/dev.md"
echo 'MARKER-B' >>"$copy/agents/shared/ORCHESTRATOR.md"

# launch TREE ARGS...: the dry run of the agent-role of a tree, with the roles
# dir of that tree. Prints the prompt path.
launch() {
  local tree=$1
  shift
  AGENT_ROLES_DIR=$tree/roles "$tree/bin/agent-role" "$@" --dry-run 2>/dev/null |
    sed -n 's/.*--append-system-prompt\(-file\)\{0,1\} \([^ ]*\).*/\2/p'
}
a=$root/agents
b=$copy/agents

for mode in task chat; do
  extra=()
  [[ $mode == task ]] || extra=(--chat)
  pa=$(launch "$a" dev "${extra[@]+"${extra[@]}"}" --name wt-t2-one)
  pb=$(launch "$b" dev "${extra[@]+"${extra[@]}"}" --name wt-t2-two)
  check "$mode: two agents of one role get two prompt files" test -n "$pa" -a -n "$pb" -a "$pa" != "$pb"
  check "$mode: the first file is named after its agent" test "$pa" = "$prompts/wt-t2-one.dry-run.md"
  check "$mode: the second file is named after its agent" test "$pb" = "$prompts/wt-t2-two.dry-run.md"
  check "$mode: the second launch does not change the first file" bash -c '! grep -q MARKER-B "$1"' _ "$pa"
  check "$mode: the second file has its own text" grep -q MARKER-B "$pb"
  check "$mode: the first file keeps the role text" grep -q '^# Role: dev' "$pa"
done

# The orchestrator too.
oa=$(launch "$a" orchestrator --name wt-t2-orch-a)
ob=$(launch "$b" orchestrator --name wt-t2-orch-b)
check 'two orchestrators get two prompt files' test -n "$oa" -a -n "$ob" -a "$oa" != "$ob"
check 'an orchestrator file is named after its agent' test "$oa" = "$prompts/wt-t2-orch-a.dry-run.md"
check 'the first orchestrator file is not changed by the second launch' bash -c '! grep -q MARKER-B "$1"' _ "$oa"
check 'the second orchestrator file has its own text' grep -q MARKER-B "$ob"

# --here uses the same file name, and the path in the client args is the file
# that fg_job looks for in the process argv.
ph=$(launch "$a" dev --here --name wt-t2-here)
check '--here names the prompt file after the agent' test "$ph" = "$prompts/wt-t2-here.dry-run.md"
out=$("$a/bin/agent-role" dev --name wt-t2-argv --dry-run 2>/dev/null)
check 'the dry-run args hold the prompt path of the agent' grep -Fq -- "--append-system-prompt $prompts/wt-t2-argv.dry-run.md" <<<"$out"

# The default name is the tab prefix and the role.
pd=$(launch "$a" dev)
check 'the default name gives the prompt file name' test "$pd" = "$prompts/wt-t2-dev.dry-run.md"

# ---- Real launches, against the stub herdr.
# rlaunch TREE ARGS...: a real launch with the agent-role and roles of a tree.
rlaunch() {
  local tree=$1
  shift
  AGENT_ROLES_DIR=$tree/roles "$tree/bin/agent-role" "$@" --cwd "$tmp/proj"
}

# Two agents of one role from two trees: two files, each with its own text.
rlaunch "$a" dev --name wt-t2-r1 >/dev/null
rlaunch "$b" dev --name wt-t2-r2 >/dev/null
check 'a real launch writes its prompt under prompts/, named after the agent' test -s "$prompts/wt-t2-r1.md"
check 'two real launches of one role have two files' test -s "$prompts/wt-t2-r2.md"
check 'the first real file has no text of the second tree' bash -c '! grep -q MARKER-B "$1"' _ "$prompts/wt-t2-r1.md"
check 'the second real file has its own text' grep -q MARKER-B "$prompts/wt-t2-r2.md"
check 'the herdr start gets the prompt file of the agent' grep -Fq -- "--append-system-prompt $prompts/wt-t2-r2.md" "$HERDR_LOG"
check 'a real launch leaves no file in the cache root' bash -c '! ls "$1"/wt-t2-r*.md >/dev/null 2>&1' _ "$XDG_CACHE_HOME/agent-roles"

# A refused launch leaves the prompt file of the live agent as it is.
live=$prompts/wt-t2-r1.md
before=$(cksum <"$live")
if rlaunch "$b" dev --name wt-t2-r1 >/dev/null 2>"$tmp/refused.err"; then rc=0; else rc=$?; fi
check 'a launch with a name in use is refused' test "$rc" != 0
check 'the refusal says that the agent exists' grep -q 'exists' "$tmp/refused.err"
check 'a refused duplicate-name launch leaves the prompt file unchanged' test "$(cksum <"$live")" = "$before"
if rlaunch "$b" dev --chat --name wt-t2-r1 >/dev/null 2>&1; then rc=0; else rc=$?; fi
check 'a chat launch with the name of a running task agent is refused' test "$rc" != 0
check 'a refused chat launch leaves the prompt file unchanged' test "$(cksum <"$live")" = "$before"

# --dry-run does not change the real file of the name.
"$b/bin/agent-role" dev --name wt-t2-r1 --dry-run >"$tmp/dry.out" 2>/dev/null
AGENT_ROLES_DIR=$b/roles "$b/bin/agent-role" dev --name wt-t2-r1 --dry-run >"$tmp/dry.out" 2>/dev/null
check '--dry-run does not change the real prompt file of the name' test "$(cksum <"$live")" = "$before"
check '--dry-run shows its own path in the args' grep -Fq -- "--append-system-prompt $prompts/wt-t2-r1.dry-run.md" "$tmp/dry.out"

# --validate writes no prompt file at all.
"$a/bin/agent-role" dev --name wt-t2-val --validate >/dev/null 2>&1
check '--validate writes no prompt file' bash -c '! ls "$1"/wt-t2-val* >/dev/null 2>&1' _ "$prompts"

# A restart of a custom-named agent does not touch the default name file, in
# the cache root or in prompts/ (its --validate used the default name).
printf 'SENTINEL\n' >"$prompts/wt-t2-dev.md"
printf 'SENTINEL\n' >"$XDG_CACHE_HOME/agent-roles/wt-t2-dev.md"
rlaunch "$a" dev --chat --name wt-t2-cust >/dev/null
"$a/bin/agent-role" --restart wt-t2-cust >/dev/null 2>"$tmp/restart.err" || cat "$tmp/restart.err"
check 'a restart does not touch the default name file in prompts/' test "$(cat "$prompts/wt-t2-dev.md")" = SENTINEL
check 'a restart does not touch the default name file in the cache root' test "$(cat "$XDG_CACHE_HOME/agent-roles/wt-t2-dev.md")" = SENTINEL
check 'a restart keeps the chat prompt of its agent' grep -q 'There is no orchestrator' "$prompts/wt-t2-cust.md"

# The preflight of a restart is for the agent that restarts: it gets the name
# and the chat mode. A tree without _chat.md must refuse the restart of a chat
# agent before the old agent stops.
c=$tmp/copy-c
mkdir -p "$c"
cp -R "$root/agents" "$c/agents"
rm -f "$c/agents/roles/_chat.md"
rlaunch "$a" dev --chat --name wt-t2-chat2 >/dev/null
if AGENT_ROLES_DIR=$c/agents/roles "$c/agents/bin/agent-role" --restart wt-t2-chat2 >/dev/null 2>&1; then rc=0; else rc=$?; fi
check 'a restart that cannot build the chat prompt fails' test "$rc" != 0
check 'a failed preflight leaves the old agent running' test -f "$AGENTS/wt-t2-chat2"

# An agent named orchestrator does not touch the file of the plain hw/ht path.
printf 'SENTINEL\n' >"$XDG_CACHE_HOME/agent-roles/orchestrator.md"
rlaunch "$a" orchestrator --name orchestrator >/dev/null
check 'an agent named orchestrator leaves cache/orchestrator.md alone' test "$(cat "$XDG_CACHE_HOME/agent-roles/orchestrator.md")" = SENTINEL
check 'an agent named orchestrator has its file in prompts/' grep -q 'ORCHESTRATOR\|orchestrator' "$prompts/orchestrator.md"

((failures == 0)) || { echo "$failures prompt file test(s) failed"; exit 1; }
echo "All prompt file tests passed"
