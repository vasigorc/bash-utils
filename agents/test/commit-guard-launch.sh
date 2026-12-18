#!/usr/bin/env bash
# The commit rules in the prompts and the commit-guard extension flag of
# agent-role, against a stub herdr and a stub pi. Uses dry runs: no server or
# agents are started.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/proj"
export PATH="$tmp/bin:$PATH"
export AGENT_ROLES_CONFIG="$tmp/config.json" AGENT_ROLES_DIR="$root/agents/roles"
export XDG_CACHE_HOME="$tmp/cache" XDG_STATE_HOME="$tmp/state"
export AGENT_ROLES_STATE_DIR="$tmp/state/agent-roles"
export AGENT_ROLES_PI_DIR="$tmp/pi-agent" PI_CODING_AGENT_DIR="$tmp/user-agent"
export HERDR_ENV=1 HERDR_PANE_ID=caller HERDR_TAB_ID=wT:t2
unset AGENT_ROLES_PRESET AGENT_ROLES_EXT_DIR AGENT_ROLES_HERE_TRIES AGENT_ROLES_LOCK_TRIES \
  AGENT_ROLES_SCAN_PAUSE AGENT_ROLES_SWITCH_TRIES AGENT_ROLES_ASYNC AGENT_ROLES_ASYNC_MODE \
  AGENT_ROLES_ASYNC_DIR AGENT_ROLES_ASYNC_SESSION AGENT_ROLES_ASYNC_PREFIX \
  AGENT_ROLES_ASYNC_PID AGENT_ROLES_ASYNC_TOKEN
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
chmod +x "$tmp/bin/pi"

failures=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }
check() { local d=$1; shift; if "$@" >"$tmp/check.out" 2>&1; then pass "$d"; else fail "$d"; cat "$tmp/check.out"; fi; }
# line_of FILE PATTERN: the number of the first line that matches.
line_of() { grep -n -m1 -- "$2" "$1" | cut -d: -f1; }
# before FILE A B: pattern A is on an earlier line than pattern B.
before() {
  local a b
  a=$(line_of "$1" "$2") && b=$(line_of "$1" "$3") && [[ -n $a && -n $b ]] && ((a < b))
}
# prompt_of ARGS...: the prompt file that a dry run gives to the client.
prompt_of() { "$ar" "$@" --dry-run 2>/dev/null | sed -n 's/.*--append-system-prompt\(-file\)\{0,1\} \([^ ]*\).*/\2/p'; }
guard_flag() { grep -Eq -- '-e [^ ]*/commit-guard\.ts' <<<"$1"; }

ar=$root/agents/bin/agent-role
check 'COMMITS.md exists' test -s "$root/agents/shared/COMMITS.md"

# One prompt file for each agent name: give each mode its own name.
task=$(prompt_of dev --name cg-task)
chat=$(prompt_of dev --chat --name cg-chat)
orch=$(prompt_of orchestrator)

# Task prompt: base rules, commit rules, orchestrator framing, role body.
check 'task prompt has the commit rules' grep -q '^# Commit messages' "$task"
check 'task prompt: commit rules follow the base rules' before "$task" '^# Role agent: base rules' '^# Commit messages'
check 'task prompt: commit rules come before the task rules' before "$task" '^# Commit messages' 'An orchestrator started you'
check 'task prompt: commit rules come before the role' before "$task" '^# Commit messages' '^# Role: dev'
check 'task prompt has no chat rules' bash -c "! grep -q '^## Chat mode' '$task'"

# Chat prompt: the chat rules stay last.
check 'chat prompt has the commit rules' grep -q '^# Commit messages' "$chat"
check 'chat prompt: commit rules follow the base rules' before "$chat" '^# Role agent: base rules' '^# Commit messages'
check 'chat prompt: commit rules come before the role' before "$chat" '^# Commit messages' '^# Role: dev'
check 'chat prompt: commit rules come before the chat rules' before "$chat" '^# Commit messages' '^## Chat mode'
check 'chat prompt still ends with the chat rules' \
  bash -c "tail -n 7 '$chat' | grep -q '^## Chat mode'"

# Orchestrator prompt: after the writing style.
check 'orchestrator prompt has the commit rules' grep -q '^# Commit messages' "$orch"
check 'orchestrator prompt: commit rules follow the writing style' \
  before "$orch" '^# Writing style: ASD-STE100' '^# Commit messages'
check 'orchestrator prompt keeps its own rules first' \
  before "$orch" 'orchestrator' '^# Writing style: ASD-STE100'

# The extension flag, from the default extension dir.
for spec in 'dev' 'dev --chat' 'orchestrator'; do
  # shellcheck disable=SC2086
  out=$("$ar" $spec --dry-run 2>/dev/null)
  check "pi agent '$spec' loads commit-guard.ts" guard_flag "$out"
done
out=$("$ar" orchestrator --client claude --dry-run 2>/dev/null) && rc=0 || rc=$?
check 'a claude orchestrator dry run succeeds' test "$rc" = 0
check 'a claude orchestrator gets its prompt as a file' grep -q -- '--append-system-prompt-file' <<<"$out"
check 'a claude orchestrator does not load commit-guard.ts' bash -c '! grep -q commit-guard <<<"$1"' _ "$out"

# AGENT_ROLES_EXT_DIR gives the extension dir.
ext=$tmp/ext
mkdir -p "$ext"
touch "$ext/role-reply.ts" "$ext/orch-wake.ts" "$ext/commit-guard.ts"
for spec in 'dev' 'dev --chat' 'orchestrator'; do
  # shellcheck disable=SC2086
  out=$(AGENT_ROLES_EXT_DIR=$ext "$ar" $spec --dry-run 2>/dev/null)
  check "'$spec' uses commit-guard.ts of AGENT_ROLES_EXT_DIR" grep -Fq -- "-e $ext/commit-guard.ts" <<<"$out"
done

# A missing extension file is a note on stderr. The start goes on.
rm "$ext/commit-guard.ts"
for spec in 'dev' 'dev --chat' 'orchestrator'; do
  # shellcheck disable=SC2086
  AGENT_ROLES_EXT_DIR=$ext "$ar" $spec --dry-run >"$tmp/out" 2>"$tmp/err" && rc=0 || rc=$?
  check "'$spec' goes on without commit-guard.ts" test "$rc" = 0
  check "'$spec' says that commit-guard.ts is missing" grep -q 'agent-role: note: .*commit-guard.ts is missing' "$tmp/err"
  check "'$spec' does not pass a missing extension" bash -c '! grep -q commit-guard "$1"' _ "$tmp/out"
done

# A missing COMMITS.md is a note on stderr. The prompt is made without it.
copy=$tmp/copy
mkdir -p "$copy"
cp -R "$root/agents" "$copy/agents"
rm -f "$copy/agents/shared/COMMITS.md"
for spec in 'dev' 'dev --chat' 'orchestrator'; do
  # shellcheck disable=SC2086
  AGENT_ROLES_DIR=$copy/agents/roles "$copy/agents/bin/agent-role" $spec --dry-run >"$tmp/out" 2>"$tmp/err" && rc=0 || rc=$?
  check "'$spec' goes on without COMMITS.md" test "$rc" = 0
  check "'$spec' says that COMMITS.md is missing" grep -q 'agent-role: note: .*COMMITS.md is missing' "$tmp/err"
  p=$(sed -n 's/.*--append-system-prompt\(-file\)\{0,1\} \([^ ]*\).*/\2/p' "$tmp/out")
  check "'$spec' prompt exists and has no commit rules without COMMITS.md" \
    bash -c 'test -s "$1" && ! grep -q "^# Commit messages" "$1"' _ "$p"
done

# macOS /bin/bash (3.2).
if [[ -x /bin/bash ]]; then
  for spec in 'dev' 'dev --chat' 'orchestrator'; do
    # shellcheck disable=SC2086
    out=$(/bin/bash "$ar" $spec --dry-run 2>&1) && rc=0 || rc=$?
    check "/bin/bash runs '$spec' --dry-run" test "$rc" = 0
    check "/bin/bash '$spec' loads commit-guard.ts" guard_flag "$out"
  done
fi

((failures == 0)) || { echo "$failures commit-guard launch test(s) failed"; exit 1; }
echo "All commit-guard launch tests passed"
