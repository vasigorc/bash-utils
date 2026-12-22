#!/usr/bin/env bash
# Async replies in agent-role: the pane environment, the role-reply extension,
# the pending marker of --prompt, and the clean-up. A stub herdr and a stub pi;
# no server or agents are started.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ar=$root/agents/bin/agent-role
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/agents" "$tmp/work"
export PATH="$tmp/bin:$PATH"
export AGENT_ROLES_CONFIG="$tmp/config.json" AGENT_ROLES_DIR="$root/agents/roles"
export XDG_CACHE_HOME="$tmp/cache"
export AGENT_ROLES_PI_DIR="$tmp/pi-agent" PI_CODING_AGENT_DIR="$tmp/user-agent"
export HERDR_ENV=1 HERDR_PANE_ID=caller HERDR_TAB_ID=wT:t2
export AGENTS="$tmp/agents" HERDR_LOG="$tmp/herdr.log"
export AGENT_ROLES_STATE_DIR="$tmp/state"
unset AGENT_ROLES_PRESET AGENT_ROLES_EXT_DIR AGENT_ROLES_HERE_TRIES AGENT_ROLES_LOCK_TRIES \
  AGENT_ROLES_SCAN_PAUSE AGENT_ROLES_SWITCH_TRIES AGENT_ROLES_ASYNC AGENT_ROLES_ASYNC_MODE \
  AGENT_ROLES_ASYNC_DIR AGENT_ROLES_ASYNC_SESSION AGENT_ROLES_ASYNC_PREFIX \
  AGENT_ROLES_ASYNC_PID AGENT_ROLES_ASYNC_TOKEN
mkdir -p "$PI_CODING_AGENT_DIR"
echo '{}' >"$PI_CODING_AGENT_DIR/settings.json"
cd "$tmp/work"

cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{"presets": {"coder": "anthropic/claude-sonnet-5-5", "strong": "anthropic/claude-opus-5-5:high",
  "critic": "openai/gpt-6.1-sol"}, "pinned": ["reviewer"]}
JSON
cat >"$tmp/bin/pi" <<'STUB'
#!/usr/bin/env bash
[[ $1 == --list-models ]] || { echo "unexpected pi call: $*" >&2; exit 1; }
printf '%s\n' 'provider   model' 'anthropic  claude-sonnet-5-5' \
  'anthropic  claude-opus-5-5' 'openai     gpt-6.1-sol'
STUB
# An agent is a file in $AGENTS that holds its pane.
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
  'pane run') log "run $3" ;;
  'agent prompt')
    # STRICT_PROMPT=1: like herdr, refuse a name or a pane id that no agent has.
    if [[ ${STRICT_PROMPT:-0} == 1 ]]; then
      [[ -f $AGENTS/$3 ]] || grep -lqx -- "$3" "$AGENTS"/* 2>/dev/null ||
        { log "prompt-rejected $3"; echo '{"error":{"code":"agent_not_found"}}'; exit 1; }
    fi
    log "prompt $3 $4"
    (($# <= 4)) || log "promptopts ${*:5}"
    [[ -z ${PROMPT_HOOK:-} ]] || eval "$PROMPT_HOOK"
    [[ ${PROMPT_FAIL:-0} != 1 ]] || { echo '{"error":{"code":"test"}}'; exit 1; }
    echo '{"result":{}}' ;;
  'pane swap') log "swap $4 $6" ;;
  'pane split')
    log "split $3 $5"
    log "splitfull $*"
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

failures=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }
st=$AGENT_ROLES_STATE_DIR
handled_d=$st/handled/wt-t2
# agent-role writes one marker file for each task: pending/<p>/<name>.<task id>.json
# for an async task, and sync/<p>/<name>.<task id>.json for a --wait call. The
# older pending/<p>/<name>.json is the "legacy" file.
pend=$st/pending/wt-t2 syncd=$st/sync/wt-t2
legacy=$pend/wt-t2-dev.json
# The lock of a worker is a flock(2) lock on locks/<prefix>/<name>.lock. Helpers
# for the tests (perl is what agent-role uses; each helper is one process):
# - lockheld FILE: exit 0 when another holder has the lock.
# - lockhold FILE SECONDS: hold the lock, print "held", sleep. Killed: released.
# - cycler LOCKFILE A B STOPFILE: when it gets the lock, move A to B or back.
lockf=$st/locks/wt-t2/wt-t2-dev.lock
cat >"$tmp/bin/lockheld" <<'HELPER'
#!/usr/bin/env bash
exec perl -e 'use Fcntl ":flock"; open(my $fh, ">>", $ARGV[0]) or exit 2; exit(flock($fh, LOCK_EX | LOCK_NB) ? 1 : 0)' "$1"
HELPER
cat >"$tmp/bin/lockhold" <<'HELPER'
#!/usr/bin/env bash
mkdir -p "$(dirname "$1")"
exec perl -e 'use Fcntl ":flock"; open(my $fh, ">>", $ARGV[0]) or die $!; flock($fh, LOCK_EX) or die $!; $| = 1; print "held\n"; sleep $ARGV[1];' "$1" "$2"
HELPER
cat >"$tmp/bin/cycler" <<'HELPER'
#!/usr/bin/env bash
exec perl -e 'use Fcntl ":flock"; my ($lockf, $a, $b, $stop) = @ARGV; while (!-e $stop) { if (open(my $fh, ">>", $lockf)) { if (flock($fh, LOCK_EX | LOCK_NB)) { if (-f $a) { rename $a, $b } elsif (-f $b) { rename $b, $a } } close $fh; } select(undef, undef, undef, 0.01); }' "$@"
HELPER
chmod +x "$tmp/bin/lockheld" "$tmp/bin/lockhold" "$tmp/bin/cycler"
lock_held() { "$tmp/bin/lockheld" "$lockf"; }
lock_free() { ! lock_held; }
holder_pid=""
hold_lock() { # [seconds]: hold the lock of the worker in another process
  rm -f "$tmp/hold.out"
  "$tmp/bin/lockhold" "$lockf" "${1:-120}" >"$tmp/hold.out" &
  holder_pid=$!
  for _ in {1..100}; do [[ -s $tmp/hold.out ]] && break; sleep 0.05; done
}
kill_holder() { # SIGKILL: the kernel releases the lock
  [[ -z $holder_pid ]] || { kill -9 "$holder_pid" 2>/dev/null || true; wait "$holder_pid" 2>/dev/null || true; }
  holder_pid=""
}
markers() { ls "$pend"/wt-t2-dev.json "$pend"/wt-t2-dev.*.json "$syncd"/wt-t2-dev.*.json 2>/dev/null || true; }
cur_marker() { markers | head -n 1; }
clear_markers() { rm -f "$pend"/wt-t2-dev.json "$pend"/wt-t2-dev.*.json "$syncd"/wt-t2-dev.*.json; }
task() { "$ar" --prompt wt-t2-dev "$@" <<<'do the thing'; }
# A live watcher (orch-wake.ts) and a ready worker (role-reply.ts), as the
# extensions write them. This shell is the live process of both.
watcher_pid=$$
watcher_token=tok-live
proc_start() { ps -o lstart= -p "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'; }
# The other locale's shape of ps lstart: the month and the day swap places. An
# older process under another locale recorded this form for the same instant.
proc_start_other() { # pid
  LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' |
    awk '{ print $1, $3, $2, $4, $5 }'
}
mk_watcher() { # [session_id] [token] [proc_start]
  mkdir -p "$st/watchers/wt-t2"
  jq -nc --argjson pid "$watcher_pid" --arg s "${1:-}" --arg tok "${2-$watcher_token}" \
    --arg start "${3-$(proc_start "$watcher_pid")}" \
    '{prefix: "wt-t2", pid: $pid, proc_start: $start, token: $tok, session_id: $s, started_at: "x"}' \
    >"$st/watchers/wt-t2/$watcher_pid.json"
}
# The ready file of a worker, as role-reply.ts writes it: with the start time of
# its process (this shell) and the launch id of the state file.
mk_ready() { # [name] [pid] [launch_id] [proc_start]
  local n=${1:-wt-t2-dev} pid=${2:-$$} launch
  launch=${3-$(jq -r '.launch_id // ""' "$AGENT_ROLES_PI_DIR/role-agents/$n.json" 2>/dev/null || true)}
  mkdir -p "$st/ready/wt-t2"
  jq -nc --arg n "$n" --argjson pid "$pid" --arg l "$launch" --arg start "${4-$(proc_start "$pid" 2>/dev/null || true)}" \
    '{name: $n, pid: $pid, proc_start: $start, launch_id: $l, started_at: "x"}' >"$st/ready/wt-t2/$n.json"
}
# The environment that orch-wake.ts exports in an orchestrator session.
as_orch() {
  AGENT_ROLES_ASYNC=1 AGENT_ROLES_ASYNC_PREFIX=wt-t2 AGENT_ROLES_ASYNC_PID=$watcher_pid \
    AGENT_ROLES_ASYNC_TOKEN=$watcher_token "$@"
}
# Give a task as the orchestrator session $1 (empty: a session without an id).
task_as() { # session [prompt option...]
  local s=$1
  shift
  mk_watcher "$s"
  AGENT_ROLES_ASYNC_SESSION=$s as_orch task "$@"
}

# Environment and extension: task mode.
out=$("$ar" dev --dry-run)
[[ $out == *'AGENT_ROLE_NAME=wt-t2-dev'*'AGENT_ROLE_PREFIX=wt-t2'*'AGENT_ROLE_MODE=task'*"AGENT_ROLES_STATE_DIR=$st"* ]] &&
  pass 'task pane env names the agent, the prefix and the mode' || fail "task pane env: $out"
[[ $out == *'-e '*'pi/extensions/role-reply.ts'* ]] &&
  pass 'a task agent loads role-reply.ts' || fail 'role-reply.ts not loaded'
# The pane gets the state root that this script uses, and empty async variables,
# also when the caller has them set or has no AGENT_ROLES_STATE_DIR.
out=$(AGENT_ROLES_ASYNC=1 AGENT_ROLES_ASYNC_PREFIX=old AGENT_ROLES_ASYNC_PID=1 AGENT_ROLES_ASYNC_TOKEN=old AGENT_ROLES_ASYNC_SESSION=old "$ar" dev --dry-run)
[[ $out == *'pane env: '*"AGENT_ROLES_STATE_DIR=$st"' AGENT_ROLES_ASYNC= AGENT_ROLES_ASYNC_PREFIX= AGENT_ROLES_ASYNC_PID= AGENT_ROLES_ASYNC_TOKEN= AGENT_ROLES_ASYNC_SESSION='* ]] &&
  pass 'a worker pane clears the async variables of its caller' || fail "worker async env: $out"
out=$(env -u AGENT_ROLES_STATE_DIR XDG_STATE_HOME="$tmp/xdg" "$ar" dev --dry-run)
[[ $out == *"AGENT_ROLES_STATE_DIR=$tmp/xdg/agent-roles "* ]] &&
  pass 'the pane gets the resolved default state root' || fail "default state root: $out"
out=$(AGENT_ROLES_ASYNC=1 AGENT_ROLES_ASYNC_PID=1 AGENT_ROLES_ASYNC_TOKEN=old AGENT_ROLES_ASYNC_SESSION=old AGENT_ROLE_LAUNCH_ID=old "$ar" orchestrator --dry-run 2>&1)
[[ $out == *'pane env: '*'AGENT_ROLE_LAUNCH_ID= AGENT_ROLES_STATE_DIR='"$st"' AGENT_ROLES_ASYNC= AGENT_ROLES_ASYNC_PREFIX= AGENT_ROLES_ASYNC_PID= AGENT_ROLES_ASYNC_TOKEN= AGENT_ROLES_ASYNC_SESSION='* ]] &&
  pass 'an orchestrator pane clears the async variables, and gets the state root' || fail "orchestrator env: $out"
# The orchestrator loads orch-wake.ts when it is there, and starts without it
# (with a note) when it is not.
out=$("$ar" orchestrator --dry-run 2>/dev/null)
[[ $out == *'-e '*'pi/extensions/orch-wake.ts'* ]] &&
  pass 'an orchestrator loads orch-wake.ts' || fail "no orch-wake.ts: $out"
out=$(AGENT_ROLES_EXT_DIR=/nonexistent "$ar" orchestrator --dry-run 2>"$tmp/orch.err")
[[ $out != *orch-wake* && $out == *--append-system-prompt* && $(cat "$tmp/orch.err") == *'orch-wake.ts is missing'* ]] &&
  pass 'a missing orch-wake.ts is a note, not an -e option' || fail "missing orch-wake: $out / $(cat "$tmp/orch.err")"
out=$("$ar" dev --chat --dry-run)
[[ $out == *'AGENT_ROLE_MODE=chat'* && $out != *role-reply.ts* ]] &&
  pass 'a chat agent has mode chat and no role-reply.ts' || fail "chat: $out"
out=$(AGENT_ROLES_EXT_DIR=/nonexistent "$ar" dev --dry-run 2>&1)
[[ $out == *'role-reply.ts is missing'* ]] && pass 'a missing extension is a warning' || fail 'missing ext'


# A new pane gets the environment from herdr (--env), one option for each name.
: >"$HERDR_LOG"
"$ar" dev >/dev/null
full=$(grep '^splitfull' "$HERDR_LOG")
[[ $full == *'--env AGENT_ROLE_NAME=wt-t2-dev'*'--env AGENT_ROLE_PREFIX=wt-t2'*'--env AGENT_ROLE_MODE=task'* ]] &&
  pass 'a new pane gets the role environment with --env' || fail "split env: $full"
[[ $full == *"--env AGENT_ROLES_STATE_DIR=$st "*'--env AGENT_ROLES_ASYNC= '*'--env AGENT_ROLES_ASYNC_PREFIX= '*'--env AGENT_ROLES_ASYNC_PID= '*'--env AGENT_ROLES_ASYNC_TOKEN= '*'--env AGENT_ROLES_ASYNC_SESSION='* ]] &&
  pass 'a new pane gets the state root and empty async variables with --env' || fail "split async env: $full"
"$ar" --stop wt-t2-dev >/dev/null

# The worker dir is marked for good (a restored pane has no environment). The
# orchestrator's own Pi dir is not.
"$ar" orchestrator --dry-run >/dev/null 2>&1
[[ ! -e $PI_CODING_AGENT_DIR/.agent-roles-worker-dir ]] &&
  pass 'the user Pi dir gets no worker marker' || fail 'user dir marked'

# A new worker is not ready until role-reply.ts says so: an old ready file goes.
mk_ready
"$ar" dev >/dev/null
[[ -f $AGENT_ROLES_PI_DIR/.agent-roles-worker-dir ]] &&
  pass 'a launch marks the worker Pi dir' || fail 'no worker dir marker'
[[ ! -e $st/ready/wt-t2/wt-t2-dev.json ]] &&
  pass 'a launch removes a stale ready file' || fail 'stale ready file kept'

# --prompt as an orchestrator with a live watcher: marker, hint, herdr prompt.
mk_watcher; mk_ready
: >"$HERDR_LOG"
err=$(as_orch task 2>&1 >/dev/null)
marker=$(cur_marker)
[[ $marker == "$pend"/wt-t2-dev.*.json && $(jq -r .name "$marker") == wt-t2-dev && -n $(jq -r .started_at "$marker") &&
  $(jq -r .mode "$marker") == async && $marker == *".$(jq -r .task_id "$marker").json" ]] &&
  pass '--prompt writes the marker of its task id in pending/ when async' || fail "no marker: $marker"
[[ $err == *'async. Do not wait for wt-t2-dev. End your turn'* ]] &&
  pass '--prompt tells the orchestrator to end its turn' || fail "hint: $err"
grep -q '^prompt wt-t2-dev do the thing' "$HERDR_LOG" && pass 'the task goes to herdr' || fail 'task not sent'

# A new task clears the old reply files (the pending task is over).
clear_markers
mkdir -p "$st/replies/wt-t2" "$st/handled/wt-t2"
echo old >"$st/replies/wt-t2/wt-t2-dev.md"; echo '{}' >"$st/handled/wt-t2/wt-t2-dev.json"
as_orch task >/dev/null 2>&1
[[ ! -e $st/replies/wt-t2/wt-t2-dev.md && ! -e $st/handled/wt-t2/wt-t2-dev.json ]] &&
  pass 'a new task clears the old reply files' || fail 'old reply files kept'

# No marker: sync call, no ASYNC, a chat agent, a failed prompt, no state file.
clear_markers
task >/dev/null 2>&1
[[ -z $(markers) ]] && pass 'no marker without AGENT_ROLES_ASYNC' || fail 'marker without async'
err=$(task 2>&1 >/dev/null); [[ $err != *async* ]] && pass 'no hint without AGENT_ROLES_ASYNC' || fail 'hint without async'
as_orch task --wait --timeout 1000 >/dev/null 2>&1
[[ -z $(markers) ]] && pass 'no marker is left after --wait (a sync call)' || fail 'marker after --wait'
PROMPT_FAIL=1 as_orch task >/dev/null 2>&1 && rc=0 || rc=$?
[[ $rc != 0 && -z $(markers) ]] && pass 'a failed prompt leaves no marker and fails' || fail "failed prompt rc=$rc"
AGENT_ROLES_ASYNC=1 "$ar" --prompt no-such-agent <<<'x' >/dev/null 2>&1 || true
[[ ! -d $st/pending/no-such-agent ]] && pass 'an agent without a state file gets no marker' || fail 'marker without state'

# Stop clears everything.
as_orch task >/dev/null 2>&1
echo r >"$st/replies/wt-t2/wt-t2-dev.md"; echo '{}' >"$st/replies/wt-t2/wt-t2-dev.json"
mk_ready
[[ -n $(markers) ]] || fail 'no marker before --stop'
mkdir -p "$syncd" "$handled_d"
echo '{}' >"$syncd/wt-t2-dev.t-s.json"; echo '{}' >"$pend/wt-t2-dev.json"; echo '{}' >"$handled_d/wt-t2-dev.t-h.json"
echo '{}' >"$syncd/wt-t2-other.t-s.json"; echo '{}' >"$pend/wt-t2-other.t-1.json"
claiming_d=$st/claiming/wt-t2
mkdir -p "$claiming_d"
echo '{}' >"$claiming_d/wt-t2-dev.t-c.json.4242.0b1b7b3c-0000-4000-8000-000000000001"
echo '{}' >"$claiming_d/wt-t2-other.t-c.json.4242.0b1b7b3c-0000-4000-8000-000000000002"
stages_d=$st/stages/wt-t2
mkdir -p "$stages_d"
echo '{}' >"$stages_d/wt-t2-dev.t-g.json"; echo '{}' >"$stages_d/wt-t2-other.t-g.json"
"$ar" --stop wt-t2-dev >/dev/null
[[ $(ls -A "$stages_d") == wt-t2-other.t-g.json ]] &&
  pass '--stop clears the stages/ files of the agent only' || fail "stages after --stop: $(ls -A "$stages_d")"
rm -f "$stages_d"/*
[[ -z $(markers) && -z $(ls "$st/replies/wt-t2" 2>/dev/null) && ! -e $st/ready/wt-t2/wt-t2-dev.json &&
  -z $(ls "$handled_d" | grep wt-t2-dev || true) && -z $(ls "$claiming_d" | grep wt-t2-dev || true) ]] &&
  pass '--stop clears pending/, sync/, replies/, claiming/, handled/ and ready/' || fail "--stop left files: $(markers) $(ls "$handled_d" "$claiming_d")"
[[ -f $syncd/wt-t2-other.t-s.json && -f $pend/wt-t2-other.t-1.json && -f $lockf && $(lock_free && echo free) == free &&
  -f $claiming_d/wt-t2-other.t-c.json.4242.0b1b7b3c-0000-4000-8000-000000000002 ]] &&
  pass '--stop does not touch the files of another agent, and releases the lock' || fail '--stop touched another agent'
rm -f "$syncd/wt-t2-other.t-s.json" "$pend/wt-t2-other.t-1.json" "$claiming_d"/*
rm -f "$handled_d"/*

# A chat agent gets no marker, also with a live watcher and a ready file.
"$ar" dev --chat >/dev/null
mk_watcher; mk_ready
as_orch task >/dev/null 2>&1
[[ -z $(markers) ]] && pass 'a chat agent gets no marker' || fail 'marker for chat agent'
"$ar" --stop wt-t2-dev >/dev/null

# --- Task ids, owners and readiness -------------------------------------------
meta_dir=$AGENT_ROLES_PI_DIR/role-agents
agent_state=$meta_dir/wt-t2-dev.json
set_meta() { jq "$1" "$agent_state" >"$agent_state.tmp" && mv "$agent_state.tmp" "$agent_state"; }
marker_json() { jq -S -c . "$(cur_marker)"; }
prompts() { grep -c '^prompt wt-t2-dev' "$HERDR_LOG" || true; }
replies=$st/replies/wt-t2 handled=$st/handled/wt-t2
# Give a task that must be refused: nothing changes, nothing is sent.
refused() { # description needle command...
  local d=$1 needle=$2 rc=0 err
  shift 2
  : >"$HERDR_LOG"
  err=$("$@" 2>&1 >/dev/null) || rc=$?
  [[ $rc != 0 && $err == *"$needle"* && $(prompts) == 0 ]] && pass "$d" || fail "$d: rc=$rc err=$err prompts=$(prompts)"
}
# Give a task that is sent, but with no marker and no async hint.
sent_sync() { # description command...
  local d=$1 err
  shift
  clear_markers
  : >"$HERDR_LOG"
  err=$("$@" 2>&1 >/dev/null) || true
  [[ -z $(markers) && $err != *async* && $(prompts) == 1 ]] && pass "$d" || fail "$d: err=$err prompts=$(prompts) marker=$(ls "$st/pending/wt-t2" 2>/dev/null)"
}
dead_pid() { (exit 0) & local p=$!; wait "$p" || true; echo "$p"; }

"$ar" dev >/dev/null
[[ $(jq -r .reply_ext "$agent_state") == true ]] &&
  pass 'a worker with role-reply.ts records reply_ext true' || fail 'reply_ext not true'
mk_ready

task_as sess-1 >/dev/null 2>&1
marker=$(cur_marker)
tid1=$(jq -r .task_id "$marker")
[[ -n $tid1 && $marker == "$pend/wt-t2-dev.$tid1.json" && $(jq -r .caller_session "$marker") == sess-1 &&
  $(jq -r .caller_pane "$marker") == caller &&
  $(jq -r .name "$marker") == wt-t2-dev && -n $(jq -r .started_at "$marker") ]] &&
  pass 'the marker has task_id, caller_session and caller_pane' || fail "marker fields: $(cat "$marker")"
[[ $(ls -A "$pend") == "wt-t2-dev.$tid1.json" ]] &&
  pass 'no temporary file and no lock file stay in pending/ (the lock is in locks/)' || fail "pending/: $(ls -A "$pend")"
[[ -f $lockf ]] && lock_free && pass 'the lock file stays, and the lock is free' || fail 'lock file or lock state'
[[ ! -e $syncd || -z $(ls -A "$syncd") ]] && pass 'an async task writes nothing to sync/' || fail 'sync/ not empty'

# The pending marker reserves the worker: a second dispatch is refused, async or
# not, with or without --wait, from any session. Nothing changes, nothing is sent.
before=$(marker_json)
refused 'the owner is refused while its task is pending' 'pending task' task_as sess-1
refused 'another session is refused while a task is pending' 'pending task' task_as sess-2
refused 'a session without an id is refused while a task is pending' 'pending task' task_as ""
refused 'a --wait call is refused while a task is pending' 'pending task' task_as sess-1 --wait --timeout 1000
refused 'a sync call is refused while a task is pending' 'pending task' task
refused 'a stale async variable is refused while a task is pending' 'pending task' env AGENT_ROLES_ASYNC=1 "$ar" --prompt wt-t2-dev <<<'x'
[[ $(marker_json) == "$before" && $(ls -A "$pend") == "wt-t2-dev.$tid1.json" ]] &&
  pass 'a refused task leaves the marker as it was' || fail "marker changed: $(marker_json)"
err=$(task_as sess-2 2>&1 >/dev/null) || true
[[ $err == *'agent-role --stop wt-t2-dev'* ]] &&
  pass 'the refusal says how to clear the task' || fail "refusal text: $err"
clear_markers
# A marker that cannot be read, or has no owner, or is the older <name>.json,
# or sits in sync/, reserves the worker as well.
printf '{broken' >"$pend/wt-t2-dev.t-x.json"
refused 'a corrupt marker reserves the worker' 'pending task' task_as sess-2
clear_markers
printf '%s\n' '{"name":"wt-t2-dev","started_at":"2020-01-01T00:00:00Z"}' >"$legacy"
refused 'an older <name>.json marker (no task id, no owner) reserves the worker' 'pending task' task_as sess-2
refused 'an older <name>.json marker reserves it for a --wait call too' 'pending task' task_as sess-2 --wait --timeout 1000
clear_markers
mkdir -p "$syncd"
printf '%s\n' '{"name":"wt-t2-dev","mode":"sync"}' >"$syncd/wt-t2-dev.t-w.json"
refused 'a --wait reservation in sync/ reserves the worker for an async task' 'pending task' task_as sess-2
refused 'a --wait reservation in sync/ reserves the worker for a plain task' 'pending task' task
clear_markers

# An unread reply of another session (or any session, for a caller that has no
# id) blocks a new task. The files stay.
mkdir -p "$replies"
echo 'text one' >"$replies/wt-t2-dev.t-1.md"
echo '{"name":"wt-t2-dev","status":"done","caller_session":"sess-1","task_id":"t-1"}' >"$replies/wt-t2-dev.t-1.json"
refused 'an unread reply of another session blocks an async task' 'another session' task_as sess-2
refused 'an unread reply blocks a caller without an id' 'another session' task_as ""
refused 'an unread reply blocks a sync call' 'another session' task
refused 'an unread reply blocks a --wait call' 'another session' task_as sess-2 --wait --timeout 1000
echo 'old text' >"$replies/wt-t2-dev.md"
echo '{"name":"wt-t2-dev","status":"done","caller_session":"sess-1"}' >"$replies/wt-t2-dev.json"
rm -f "$replies/wt-t2-dev.t-1.json"
refused 'an unread reply with the older file name blocks too' 'another session' task_as sess-2
[[ -z $(markers) && -f $replies/wt-t2-dev.json && $(cat "$replies/wt-t2-dev.md") == 'old text' &&
  -f $replies/wt-t2-dev.t-1.md ]] &&
  pass 'a refused task deletes no reply file' || fail 'reply files changed'
rm -f "$replies"/*

# The owner of an unread reply can send. The unread reply and its text stay: the
# watcher has not claimed it yet. The files of a task with an id stay too, also
# when handled: a wake that is queued reads its .md after the next task went out.
# Only the handled reply of an older agent-role (no task id) goes.
echo 'unread' >"$replies/wt-t2-dev.t-1.md"
echo '{"name":"wt-t2-dev","status":"done","caller_session":"sess-1","task_id":"t-1"}' >"$replies/wt-t2-dev.t-1.json"
mkdir -p "$handled"
echo own >"$replies/wt-t2-dev.t-0.md"
echo '{"caller_session":"sess-1"}' >"$handled/wt-t2-dev.t-0.json"
echo theirs >"$replies/wt-t2-dev.t-7.md"
echo '{"caller_session":"sess-9"}' >"$handled/wt-t2-dev.t-7.json"
echo legacy >"$replies/wt-t2-dev.md"
echo '{}' >"$handled/wt-t2-dev.json"
task_as sess-1 >/dev/null 2>&1
[[ -n $(markers) ]] && pass 'the owner of an unread reply can send' || fail 'owner blocked by its own reply'
[[ -f $replies/wt-t2-dev.t-1.json && $(cat "$replies/wt-t2-dev.t-1.md") == unread ]] &&
  pass 'an unread reply and its text are not deleted' || fail 'unread reply deleted'
[[ $(cat "$replies/wt-t2-dev.t-0.md") == own && -f $handled/wt-t2-dev.t-0.json &&
  -f $replies/wt-t2-dev.t-7.md && -f $handled/wt-t2-dev.t-7.json ]] &&
  pass 'the .md and the handled file of a task with an id are kept for a queued wake' ||
  fail 'a reply of a task with an id was deleted by the next dispatch'
[[ ! -e $replies/wt-t2-dev.md && ! -e $handled/wt-t2-dev.json ]] &&
  pass 'a handled reply without a task id (older agent-role) goes' || fail 'old handled files kept'
clear_markers; rm -f "$replies"/* "$handled"/*
# A handled older reply of another session stays, and so does an unread one.
echo theirs >"$replies/wt-t2-dev.md"
echo '{"caller_session":"sess-9"}' >"$handled/wt-t2-dev.json"
task_as sess-1 >/dev/null 2>&1
[[ -f $replies/wt-t2-dev.md && -f $handled/wt-t2-dev.json ]] &&
  pass 'an older handled reply of another session stays' || fail 'older reply of another session deleted'
clear_markers; rm -f "$replies"/* "$handled"/*
# The next task goes out while the wake of the first reply is still queued:
# the first text file is there for the wake.
echo 'text of task one' >"$replies/wt-t2-dev.t-1.md"
echo '{"name":"wt-t2-dev","status":"done","caller_session":"sess-1","task_id":"t-1"}' >"$handled/wt-t2-dev.t-1.json"
task_as sess-1 >/dev/null 2>&1
[[ -n $(markers) && $(cat "$replies/wt-t2-dev.t-1.md") == 'text of task one' ]] &&
  pass 'a second task does not delete the .md of the first reply' || fail 'first .md deleted'
clear_markers; rm -f "$replies"/* "$handled"/*

# A reply that a watcher has claimed (claiming/) is still unread: it blocks
# another session, and the caller that owns it or has no owner does not delete
# its text file. The claim file is <name>[.<task id>].json.<pid>.<token>.<wake id>.
claiming_d=$st/claiming/wt-t2
mkdir -p "$claiming_d"
claim_new=$claiming_d/wt-t2-dev.t-1.json.4242.0b1b7b3c-0000-4000-8000-000000000001.0b1b7b3c-0000-4000-8000-0000000000a1
claim_old=$claiming_d/wt-t2-dev.json.4242.0b1b7b3c-0000-4000-8000-000000000001.0b1b7b3c-0000-4000-8000-0000000000a2
echo '{"name":"wt-t2-dev","status":"done","caller_session":"sess-1","task_id":"t-1"}' >"$claim_new"
echo 'text' >"$replies/wt-t2-dev.t-1.md"
refused 'a claimed reply of another session blocks an async task' 'another session' task_as sess-2
refused 'a claimed reply blocks a caller without an id' 'another session' task_as ""
refused 'a claimed reply blocks a sync call' 'another session' task
refused 'a claimed reply blocks a --wait call' 'another session' task_as sess-2 --wait --timeout 1000
rm -f "$claim_new"
echo '{"name":"wt-t2-dev","status":"done","caller_session":"sess-1"}' >"$claim_old"
refused 'a claimed reply with the older file name blocks too' 'another session' task_as sess-2
[[ -f $claim_old && $(cat "$replies/wt-t2-dev.t-1.md") == text && -z $(markers) ]] &&
  pass 'a refused task leaves the claim and the text file' || fail 'claim or text changed by a refused task'
rm -f "$claim_old" "$replies"/*
# The owner is not blocked by its own claim.
echo '{"name":"wt-t2-dev","status":"done","caller_session":"sess-1","task_id":"t-1"}' >"$claim_new"
task_as sess-1 >/dev/null 2>&1
[[ -n $(markers) && -f $claim_new ]] && pass 'the owner of a claimed reply can send, and the claim stays' || fail 'owner blocked by its claim'
clear_markers; rm -f "$claim_new"
# A legacy handled reply (older agent-role) is removed only with proof that it was
# handled, and not while a claim of that name exists.
mkdir -p "$handled"
echo legacy-text >"$replies/wt-t2-dev.md"; echo '{}' >"$handled/wt-t2-dev.json"
echo '{"name":"wt-t2-dev","status":"done"}' >"$claim_old"   # ownerless: does not block
task_as sess-1 >/dev/null 2>&1
[[ -n $(markers) && $(cat "$replies/wt-t2-dev.md") == legacy-text && -f $handled/wt-t2-dev.json && -f $claim_old ]] &&
  pass 'a claim of the older file name keeps its text file and the handled file' || fail 'older reply deleted during a claim'
clear_markers; rm -f "$claim_old" "$replies"/* "$handled"/*
echo 'text without proof' >"$replies/wt-t2-dev.md"   # no handled file: no proof
task_as sess-1 >/dev/null 2>&1
[[ -n $(markers) && $(cat "$replies/wt-t2-dev.md") == 'text without proof' ]] &&
  pass 'a text file with no handled file is not removed' || fail 'text file without proof removed'
clear_markers; rm -f "$replies"/*

# An unread reply without an owner does not block, and stays.
echo x >"$replies/wt-t2-dev.md"; echo '{"name":"wt-t2-dev"}' >"$replies/wt-t2-dev.json"
task_as sess-2 >/dev/null 2>&1
[[ -n $(markers) && -f $replies/wt-t2-dev.json && -f $replies/wt-t2-dev.md ]] &&
  pass 'an unread reply without an owner does not block, and stays' || fail 'legacy unread reply'
clear_markers; rm -f "$replies"/*

# An unread reply moves between replies/ and claiming/ while the check looks. The
# check scans replies/, claiming/ and replies/ again; AGENT_ROLES_SCAN_PAUSE waits
# between the scans, and the file moves in the pause.
scan_prompt() { # -> $tmp/scan.out, $tmp/scan.rc ; the pid in scan_pid
  rm -f "$tmp/scan.out" "$tmp/scan.rc"
  : >"$HERDR_LOG"
  ( rc=0; AGENT_ROLES_SCAN_PAUSE=0.6 "$ar" --prompt wt-t2-dev <<<x >"$tmp/scan.out" 2>&1 || rc=$?; echo $rc >"$tmp/scan.rc" ) &
  scan_pid=$!
}
scan_refused() { # description
  wait "$scan_pid" || true
  [[ $(cat "$tmp/scan.rc") != 0 && $(cat "$tmp/scan.out") == *'another session'* && $(prompts) == 0 && -z $(markers) ]] &&
    pass "$1" || fail "$1: rc=$(cat "$tmp/scan.rc") out=$(cat "$tmp/scan.out")"
}
claim_f=$claiming_d/wt-t2-dev.t-1.json.4242.0b1b7b3c-0000-4000-8000-000000000001.0b1b7b3c-0000-4000-8000-0000000000a3
owned='{"name":"wt-t2-dev","status":"done","caller_session":"sess-1","task_id":"t-1"}'
# A claim goes back to replies/ after the pass over replies/ and before the pass
# over claiming/: both passes miss it, the third finds it.
echo "$owned" >"$claim_f"; echo text >"$replies/wt-t2-dev.t-1.md"
scan_prompt; sleep 0.3
mv "$claim_f" "$replies/wt-t2-dev.t-1.json"
scan_refused 'a reply that moves from claiming/ to replies/ during the check is still refused'
rm -f "$replies"/* "$claiming_d"/*
# A reply is claimed after the pass over replies/: the second pass finds it.
scan_prompt; sleep 0.3
echo "$owned" >"$claim_f"
scan_refused 'a reply that appears in claiming/ after the first pass is still refused'
rm -f "$replies"/* "$claiming_d"/*
# The reply moves replies/ -> claiming/ -> replies/ across all three passes.
echo "$owned" >"$replies/wt-t2-dev.t-1.json"
scan_prompt; sleep 0.2
mv "$replies/wt-t2-dev.t-1.json" "$claim_f"; sleep 0.6
mv "$claim_f" "$replies/wt-t2-dev.t-1.json"
scan_refused 'a reply that moves around during the check is refused'
rm -f "$replies"/* "$claiming_d"/*

# A watcher of this version moves a reply only under the lock of the worker, the
# lock that --prompt holds while it checks. Here a watcher that keeps the rules
# moves one reply between replies/ and claiming/ all the time, whenever it gets the
# lock. The check, that holds the lock, must see the reply every time.
rm -f "$tmp/stop-cycler"
echo "$owned" >"$replies/wt-t2-dev.t-1.json"
"$tmp/bin/cycler" "$lockf" "$replies/wt-t2-dev.t-1.json" "$claim_f" "$tmp/stop-cycler" &
cycler_pid=$!
locked_ok=1
for i in 1 2 3 4 5; do
  rc=0
  err=$(AGENT_ROLES_SCAN_PAUSE=0.15 "$ar" --prompt wt-t2-dev <<<x 2>&1 >/dev/null) || rc=$?
  [[ $rc != 0 && $err == *'another session'* ]] || { locked_ok=0; fail "cycling watcher, try $i: rc=$rc err=$err"; }
done
touch "$tmp/stop-cycler"; wait "$cycler_pid" || true
((locked_ok)) && pass 'the check under the lock sees an unread reply every time, while a watcher moves it between replies/ and claiming/'
[[ -z $(ls -A "$pend") && -z $(markers) ]] && pass 'no marker and no lock left after the refusals' || fail "left: $(ls -A "$pend")"
rm -f "$replies"/* "$claiming_d"/* "$tmp/stop-cycler"

# No session id: the marker has no owner field at all (every session of the tab
# can get the reply).
mk_watcher
as_orch task >/dev/null 2>&1
marker=$(cur_marker)
[[ $(jq -r 'has("caller_session")' "$marker") == false && -n $(jq -r .task_id "$marker") ]] &&
  pass 'a caller without a session id writes no caller_session' || fail "no-session marker: $(cat "$marker")"
clear_markers

# A failed prompt removes the marker of its own task, and no other: the file of
# a task id is not the file of any other task.
PROMPT_FAIL=1 task_as sess-1 >/dev/null 2>&1 && rc=0 || rc=$?
[[ $rc != 0 && -z $(markers) ]] && pass 'a failed prompt removes its own marker' || fail "own marker kept: rc=$rc"
PROMPT_FAIL=1 PROMPT_HOOK="printf '%s\n' '{\"name\":\"wt-t2-dev\",\"task_id\":\"newer\"}' >'$pend/wt-t2-dev.newer.json'" \
  task_as sess-1 >/dev/null 2>&1 && rc=0 || rc=$?
[[ $rc != 0 && $(markers) == "$pend/wt-t2-dev.newer.json" && $(jq -r .task_id "$pend/wt-t2-dev.newer.json") == newer ]] &&
  pass 'a failed prompt keeps the marker of a newer task, and removes its own' || fail "newer marker removed: rc=$rc $(markers)"
# Even a newer task that reuses the older <name>.json path is not touched.
clear_markers
PROMPT_FAIL=1 PROMPT_HOOK="printf '%s\n' '{\"name\":\"wt-t2-dev\",\"task_id\":\"newer\"}' >'$legacy'" \
  task_as sess-1 >/dev/null 2>&1 && rc=0 || rc=$?
[[ $rc != 0 && $(markers) == "$legacy" ]] &&
  pass 'a failed prompt does not remove an older <name>.json that appeared' || fail "legacy marker removed: $(markers)"
[[ -z $(ls -A "$pend" | grep -v '^wt-t2-dev.json$' || true) ]] &&
  pass 'a failed prompt leaves no lock or temp file' || fail "pending/: $(ls -A "$pend")"
clear_markers

# The reservation lock is a flock(2) lock on locks/<prefix>/<name>.lock. A lock
# that another process holds stops every kind of dispatch (async, --wait, plain)
# and --stop, and nothing is changed. The lock file is never removed.
lock_env=(env AGENT_ROLES_LOCK_TRIES=3)
mk_watcher sess-1
hold_lock
refused 'a held lock stops an async task' 'holds' "${lock_env[@]}" AGENT_ROLES_ASYNC=1 AGENT_ROLES_ASYNC_PREFIX=wt-t2 \
  AGENT_ROLES_ASYNC_PID=$watcher_pid AGENT_ROLES_ASYNC_TOKEN=$watcher_token AGENT_ROLES_ASYNC_SESSION=sess-1 \
  "$ar" --prompt wt-t2-dev <<<'x'
refused 'a held lock stops a --wait call' 'holds' "${lock_env[@]}" "$ar" --prompt wt-t2-dev --wait --timeout 1000 <<<'x'
refused 'a held lock stops a plain call' 'holds' "${lock_env[@]}" "$ar" --prompt wt-t2-dev <<<'x'
err=$("${lock_env[@]}" "$ar" --prompt wt-t2-dev <<<'x' 2>&1) || true
[[ -f $lockf && -z $(markers) && $err == *"$lockf"* ]] && lock_held &&
  pass 'a held lock is left alone, and the message names the lock file' || fail "lock handling: $err"
kill_holder
lock_free && pass 'a holder that is killed (SIGKILL) releases the lock at once' || fail 'lock held by a dead holder'
task_as sess-1 >/dev/null 2>&1
[[ -n $(markers) && -f $lockf ]] && lock_free && pass 'the lock is released after the call, and the file stays' || fail 'lock left'
clear_markers
# --stop takes the lock too: a lock that another process holds stops it, and nothing is stopped.
hold_lock
mk_ready
mkdir -p "$syncd"; echo '{}' >"$syncd/wt-t2-dev.t-s.json"
: >"$HERDR_LOG"
err=$(AGENT_ROLES_LOCK_TRIES=3 "$ar" --stop wt-t2-dev 2>&1) && rc=0 || rc=$?
[[ $rc != 0 && $err == *"$lockf"* && -f $syncd/wt-t2-dev.t-s.json && -f $st/ready/wt-t2/wt-t2-dev.json &&
  -f $meta_dir/wt-t2-dev.json && $(grep -c '^close' "$HERDR_LOG" || true) == 0 ]] &&
  pass '--stop with a held lock fails cleanly: nothing is stopped or removed' || fail "stop under lock: rc=$rc $err"
kill_holder
clear_markers
if [[ $(id -u) != 0 ]]; then
  chmod 555 "$st/locks/wt-t2"
  refused 'a locks dir that cannot be written stops the task' 'cannot write' task_as sess-1
  chmod 755 "$st/locks/wt-t2"
  [[ -z $(markers) ]] && pass 'no marker after a write error' || fail 'marker after write error'
fi

# --- A holder that is killed leaves nothing -----------------------------------
# The kernel releases a flock(2) lock when the holder exits or is killed: no stale
# lock, no reaper, no timeout. Each command below waits on a live holder, and then
# goes through at once when the holder is killed (SIGKILL).
prompt_after_kill() { # description, then the prompt options
  local d=$1 err rc=0
  shift
  hold_lock
  : >"$HERDR_LOG"
  err=$(AGENT_ROLES_LOCK_TRIES=3 task_as sess-1 "$@" 2>&1 >/dev/null) || rc=$?
  # (a --wait prompt goes to the pane id, so count every prompt)
  [[ $rc != 0 && $err == *'holds'* && $(grep -c '^prompt ' "$HERDR_LOG" || true) == 0 ]] ||
    fail "$d: not stopped by a live holder: rc=$rc $err"
  kill_holder
  : >"$HERDR_LOG"
  rc=0
  err=$(AGENT_ROLES_LOCK_TRIES=3 task_as sess-1 "$@" 2>&1 >/dev/null) || rc=$?
  [[ $rc == 0 && $(grep -c '^prompt ' "$HERDR_LOG" || true) == 1 ]] && lock_free && pass "$d" ||
    fail "$d: rc=$rc err=$err log=$(cat "$HERDR_LOG")"
  clear_markers
}
prompt_after_kill 'a killed holder: an async prompt goes through at once'
prompt_after_kill 'a killed holder: a --wait prompt goes through at once' --wait --timeout 1000
hold_lock
err=$(AGENT_ROLES_LOCK_TRIES=3 "$ar" --stop wt-t2-dev 2>&1) && rc=0 || rc=$?
[[ $rc != 0 && $err == *'holds'* && -f $meta_dir/wt-t2-dev.json ]] || fail "stop not stopped by a live holder: $err"
kill_holder
"$ar" --stop wt-t2-dev >"$tmp/stop.out" 2>&1
[[ $(cat "$tmp/stop.out") == *'"stopped":"wt-t2-dev"'* && ! -e $AGENTS/wt-t2-dev && -z $(ls -A "$pend") ]] && lock_free &&
  pass 'a killed holder: --stop goes through at once, with no manual clean-up' || fail "stop after kill: $(cat "$tmp/stop.out")"
"$ar" dev >/dev/null
mk_watcher sess-1; mk_ready
# A holder that is another runtime (Node, as orch-wake.ts is) excludes agent-role, and
# its kill releases the lock the same way.
if command -v node >/dev/null; then
  cat >"$tmp/nodehold.mjs" <<'NODEHOLD'
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
const file = process.argv[2];
fs.mkdirSync(path.dirname(file), { recursive: true });
const fd = fs.openSync(file, "a+", 0o600);
execFileSync("perl", ["-e", 'use Fcntl ":flock"; open(my $fh, ">&=", 3) or die $!; flock($fh, LOCK_EX | LOCK_NB) or exit 11;'],
  { stdio: ["ignore", "ignore", "ignore", fd] });
console.log("held");
setInterval(() => {}, 1000);
NODEHOLD
  rm -f "$tmp/node.out"
  node "$tmp/nodehold.mjs" "$lockf" >"$tmp/node.out" &
  node_pid=$!
  for _ in {1..100}; do [[ -s $tmp/node.out ]] && break; sleep 0.05; done
  node_ok=1
  for cmd in 'task_as sess-1' 'task_as sess-1 --wait --timeout 1000' 'task'; do
    : >"$HERDR_LOG"
    rc=0
    err=$(AGENT_ROLES_LOCK_TRIES=3 $cmd 2>&1 >/dev/null) || rc=$?
    [[ $rc != 0 && $err == *'holds'* && $(prompts) == 0 ]] || { node_ok=0; fail "a Node holder did not stop '$cmd': rc=$rc $err"; }
  done
  err=$(AGENT_ROLES_LOCK_TRIES=3 "$ar" --stop wt-t2-dev 2>&1) && rc=0 || rc=$?
  [[ $rc != 0 && $err == *'holds'* && -f $meta_dir/wt-t2-dev.json ]] || { node_ok=0; fail "a Node holder did not stop --stop: $err"; }
  ((node_ok)) && pass 'a lock held by a Node process stops --prompt (async, --wait, plain) and --stop'
  kill -9 "$node_pid"; wait "$node_pid" 2>/dev/null || true
  : >"$HERDR_LOG"
  task_as sess-1 >/dev/null 2>&1
  [[ -n $(markers) && $(prompts) == 1 ]] && lock_free && pass 'killing the Node holder releases the lock for agent-role at once' || fail 'Node holder kill'
  clear_markers
else
  echo 'SKIP: node is not installed (a Node holder)'
fi
# 9>&-: a command that runs under the lock gets no fd 9, so a child that outlives the
# call (here a sleep that the herdr stub starts in the background) cannot keep the
# lock. The control shows that a child with fd 9 does keep it.
child_pid_file=$tmp/child.pid
rm -f "$child_pid_file"
PROMPT_HOOK='sleep 30 </dev/null >/dev/null 2>&1 & echo $! >"$HOOK_CHILD"' HOOK_CHILD=$child_pid_file task >/dev/null 2>&1
child=$(cat "$child_pid_file" 2>/dev/null || true)
[[ -n $child ]] && kill -0 "$child" 2>/dev/null && lock_free &&
  pass 'a background child of herdr does not keep the lock after the call' || fail 'a child kept the lock'
[[ -z $child ]] || kill -9 "$child" 2>/dev/null || true
rm -f "$child_pid_file"
bash -c 'exec 9>>"$1"; perl -e '"'"'use Fcntl ":flock"; open(my $fh, ">&=", 9) or die; flock($fh, LOCK_EX | LOCK_NB) or exit 11;'"'"' 9; sleep 30 </dev/null >/dev/null 2>&1 & echo $! >"$2"' _ "$lockf" "$child_pid_file"
child=$(cat "$child_pid_file")
lock_held && pass 'control: a child that has fd 9 keeps the lock after its parent is gone' || fail 'control: no child kept the lock'
kill -9 "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true
sleep 0.1
lock_free && pass 'control: and the kernel releases it when that child is killed' || fail 'control: lock held after kill'

# The async promise needs a live watcher. A stale AGENT_ROLES_ASYNC (the
# watcher is gone, or it never was in this tab) gives no marker and no hint, but
# the task is sent.
mk_watcher sess-1; mk_ready
# Each case changes one thing of a good setup (watcher of session sess-1).
good=(AGENT_ROLES_ASYNC_SESSION=sess-1)
clear_markers
err=$(as_orch env "${good[@]}" "$ar" --prompt wt-t2-dev <<<x 2>&1 >/dev/null) || true
[[ -n $(markers) && $err == *'async. Do not wait'* ]] && pass 'the good setup gives marker and hint' || fail "good setup: $err"
clear_markers
# ps lstart is locale-dependent: a watcher and a worker that recorded their
# start under another locale must still be ready. A live watcher is never
# called dead, so the task is sent as a normal async dispatch.
mk_watcher sess-1
jq --arg s "$(proc_start_other "$watcher_pid")" '.proc_start = $s' \
  "$st/watchers/wt-t2/$watcher_pid.json" >"$tmp/w.json" && mv "$tmp/w.json" "$st/watchers/wt-t2/$watcher_pid.json"
mk_ready
jq --arg s "$(proc_start_other "$$")" '.proc_start = $s' \
  "$st/ready/wt-t2/wt-t2-dev.json" >"$tmp/r.json" && mv "$tmp/r.json" "$st/ready/wt-t2/wt-t2-dev.json"
clear_markers
err=$(as_orch env LC_ALL=C "${good[@]}" "$ar" --prompt wt-t2-dev <<<x 2>&1 >/dev/null) || true
[[ -n $(markers) && $err == *'async. Do not wait'* ]] &&
  pass 'a record in another locale form still names a live watcher and worker' ||
  fail "mixed locale: $err"
clear_markers
# The tolerant match must not merge a different instant of the same pid.
mk_watcher sess-1
jq '.proc_start = "Thu Jan  1 00:00:00 1970"' \
  "$st/watchers/wt-t2/$watcher_pid.json" >"$tmp/w.json" && mv "$tmp/w.json" "$st/watchers/wt-t2/$watcher_pid.json"
mk_ready
err=$(as_orch env LC_ALL=C "${good[@]}" "$ar" --prompt wt-t2-dev <<<x 2>&1 >/dev/null) || true
[[ -z $(markers) && $err != *async* ]] &&
  pass 'a different start time of the same pid is still not ready' ||
  fail "reused pid in another locale: $err"
clear_markers
sent_sync 'no watcher pid: no marker and no hint' as_orch env -u AGENT_ROLES_ASYNC_PID "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
sent_sync 'an empty prefix: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_PREFIX= "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
sent_sync 'a dead watcher pid: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_PID=$(dead_pid) "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
sent_sync 'a pid that is not a number: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_PID='1 2' "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
sent_sync 'another tab: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_PREFIX=wt-other "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
sent_sync 'a session that differs from the watcher: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_SESSION=sess-2 "$ar" --prompt wt-t2-dev <<<x
sent_sync 'a caller without a session against a watcher with one: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_SESSION= "$ar" --prompt wt-t2-dev <<<x
mk_watcher ""
sent_sync 'a caller with a session against a watcher without one: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_SESSION=sess-1 "$ar" --prompt wt-t2-dev <<<x
err=$(as_orch env AGENT_ROLES_ASYNC_SESSION= "$ar" --prompt wt-t2-dev <<<x 2>&1 >/dev/null) || true
[[ -n $(markers) && $err == *'async. Do not wait'* ]] && pass 'an empty caller session matches a watcher with an empty session' || fail "empty sessions: $err"
clear_markers
mk_watcher sess-1
# The pid is live (this shell), but it is not the process of the watcher.
sent_sync 'a token that differs: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_TOKEN=tok-other "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
sent_sync 'no token: no marker and no hint' as_orch env -u AGENT_ROLES_ASYNC_TOKEN "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
mk_watcher sess-1 ""
sent_sync 'a watcher file with no token: no marker and no hint' as_orch env AGENT_ROLES_ASYNC_TOKEN= "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
mk_watcher sess-1 "$watcher_token" 'Thu Jan  1 00:00:00 1970'
sent_sync 'a live pid with another start time: no marker and no hint' as_orch env "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
mk_watcher sess-1 "$watcher_token" ""
sent_sync 'a watcher file with no start time: no marker and no hint' as_orch env "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
mk_watcher sess-1
rm -f "$st/watchers/wt-t2/$watcher_pid.json"
sent_sync 'no watcher file (the watcher shut down): no marker and no hint' as_orch env "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
mk_watcher sess-1; jq '.pid = 1' "$st/watchers/wt-t2/$watcher_pid.json" >"$tmp/w.json" && mv "$tmp/w.json" "$st/watchers/wt-t2/$watcher_pid.json"
sent_sync 'a watcher file of another pid: no marker and no hint' as_orch env "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
printf 'garbage' >"$st/watchers/wt-t2/$watcher_pid.json"
sent_sync 'an unreadable watcher file: no marker and no hint' as_orch env "${good[@]}" "$ar" --prompt wt-t2-dev <<<x
mk_watcher

# A worker is ready only with a live ready file of its own. A worker that herdr
# restored has a state file with reply_ext true, but no role-reply.ts.
rm -f "$st/ready/wt-t2/wt-t2-dev.json"
sent_sync 'a worker without a ready file: no marker and no hint' as_orch task
mk_ready wt-t2-dev "$(dead_pid)"
sent_sync 'a worker with a dead ready pid: no marker and no hint' as_orch task
# A live pid is not enough: the file must name this process and this launch.
mk_ready wt-t2-dev "$$" "" 'Thu Jan  1 00:00:00 1970'
sent_sync 'a live ready pid with another start time: no marker and no hint' as_orch task
mk_ready wt-t2-dev "$$" "" ""
sent_sync 'a ready file with no start time: no marker and no hint' as_orch task
mk_ready wt-t2-dev "$$" launch-of-an-older-start
sent_sync 'a ready file of another launch: no marker and no hint' as_orch task
mk_ready wt-t2-dev "$$" ""
sent_sync 'a ready file with no launch id (the state file has one): no marker and no hint' as_orch task
mk_ready
mk_ready wt-t2-other
cp "$st/ready/wt-t2/wt-t2-other.json" "$st/ready/wt-t2/wt-t2-dev.json"
sent_sync 'a ready file of another name: no marker and no hint' as_orch task
printf 'garbage' >"$st/ready/wt-t2/wt-t2-dev.json"
sent_sync 'an unreadable ready file: no marker and no hint' as_orch task
jq -nc '{name: "wt-t2-dev", pid: "12"}' >"$st/ready/wt-t2/wt-t2-dev.json"
sent_sync 'a ready pid that is not a number: no marker and no hint' as_orch task
mk_ready
err=$(as_orch task 2>&1 >/dev/null)
[[ -n $(markers) && $err == *'async. Do not wait'* ]] &&
  pass 'a live watcher and a ready worker: marker and hint' || fail "ready: $err"
clear_markers

# Another tab: the orchestrator cannot be woken by this agent, so no marker.
# A state file that says reply_ext false is not ready either; a state file
# without the key is older, and counts as ready.
set_meta '.reply_ext = false'
sent_sync 'reply_ext false: no marker and no hint' as_orch task
set_meta 'del(.reply_ext)'
err=$(as_orch task 2>&1 >/dev/null)
[[ -n $(markers) && $err == *'async. Do not wait'* ]] &&
  pass 'a state file without reply_ext is treated as ready' || fail "legacy meta: $err"
clear_markers
"$ar" --stop wt-t2-dev >/dev/null
AGENT_ROLES_EXT_DIR=/nonexistent "$ar" dev >/dev/null 2>&1
[[ $(jq -r .reply_ext "$agent_state") == false ]] &&
  pass 'a worker started without role-reply.ts records reply_ext false' || fail 'reply_ext not false'
mk_ready
sent_sync 'a worker without role-reply.ts gets no marker' as_orch task
"$ar" --stop wt-t2-dev >/dev/null
"$ar" dev --chat >/dev/null
[[ $(jq -r .reply_ext "$agent_state") == false ]] &&
  pass 'a chat agent records reply_ext false' || fail 'chat reply_ext'
"$ar" --stop wt-t2-dev >/dev/null

# Names and prefixes are one safe path component each.
: >"$HERDR_LOG"
for bad in ../x a/b -x .hidden; do
  err=$("$ar" --prompt "$bad" <<<x 2>&1) && rc=0 || rc=$?
  [[ $rc != 0 && $err == *'bad agent name'* && $(grep -c '^prompt' "$HERDR_LOG" || true) == 0 ]] &&
    pass "--prompt refuses the name '$bad'" || fail "name '$bad': rc=$rc $err"
done
mkdir -p "$meta_dir"
jq -nc '{name: "evil-agent", tab: "../evil", chat: false}' >"$meta_dir/evil-agent.json"
err=$(as_orch "$ar" --prompt evil-agent <<<x 2>&1) && rc=0 || rc=$?
[[ $rc != 0 && $err == *'bad tab prefix'* && ! -e $st/evil && $(grep -c '^prompt' "$HERDR_LOG" || true) == 0 ]] &&
  pass 'a state file with an unsafe tab prefix stops the task' || fail "unsafe prefix: rc=$rc $err"
rm -f "$meta_dir/evil-agent.json"

# --- Every dispatch is serialized ----------------------------------------------
# A --wait call holds the agent with a marker of mode sync, in sync/ (never in
# pending/: a worker of an older version reads only pending/), while it runs.
# The hook runs inside the herdr stub, that is, during the call.
"$ar" dev >/dev/null
mk_ready
mk_watcher sess-1
during=$tmp/during
rm -rf "$during"; mkdir -p "$during"
hook='cp "$HOOK_SYNC"/wt-t2-dev.*.json "$HOOK_OUT/marker.json"; ls -A "$HOOK_PEND" >"$HOOK_OUT/pending-ls"
  ! lockheld "$HOOK_LOCK" && echo no-lock >"$HOOK_OUT/lock";
  for k in async sync plain; do
    case $k in
      async) env AGENT_ROLES_ASYNC=1 AGENT_ROLES_ASYNC_PREFIX=wt-t2 AGENT_ROLES_ASYNC_PID=$HOOK_WPID AGENT_ROLES_ASYNC_TOKEN=$HOOK_TOKEN AGENT_ROLES_ASYNC_SESSION=sess-1 "$HOOK_AR" --prompt wt-t2-dev <<<nested ;;
      sync) "$HOOK_AR" --prompt wt-t2-dev --wait --timeout 1000 <<<nested ;;
      plain) "$HOOK_AR" --prompt wt-t2-dev <<<nested ;;
    esac >"$HOOK_OUT/$k.out" 2>&1 && echo 0 >"$HOOK_OUT/$k.rc" || echo $? >"$HOOK_OUT/$k.rc"
  done'
: >"$HERDR_LOG"
HOOK_SYNC=$syncd HOOK_PEND=$pend HOOK_OUT=$during HOOK_LOCK=$lockf HOOK_AR=$ar \
  HOOK_WPID=$watcher_pid HOOK_TOKEN=$watcher_token PROMPT_HOOK=$hook \
  task_as sess-1 --wait --timeout 1000 >/dev/null 2>&1
[[ $(jq -r .mode "$during/marker.json") == sync && -n $(jq -r .task_id "$during/marker.json") &&
  $(jq -r .name "$during/marker.json") == wt-t2-dev && -n $(jq -r .started_at "$during/marker.json") ]] &&
  pass 'a --wait call writes a sync reservation marker in sync/ while it runs' || fail "sync marker: $(cat "$during/marker.json" 2>/dev/null)"
[[ -z $(cat "$during/pending-ls") ]] &&
  pass 'pending/ is empty during a --wait call, so an older worker finds nothing' || fail "pending/ during --wait: $(cat "$during/pending-ls")"
[[ -e $during/lock ]] && pass 'the lock is released before the --wait prompt' || fail 'lock held during --wait'
for k in async sync plain; do
  [[ $(cat "$during/$k.rc") != 0 && $(cat "$during/$k.out") == *'pending task'* ]] &&
    pass "a $k dispatch is refused while a --wait call runs" || fail "$k during --wait: $(cat "$during/$k.out")"
done
[[ $(grep -c '^prompt wt-t2-dev nested' "$HERDR_LOG" || true) == 0 ]] &&
  pass 'nothing was sent during the --wait call' || fail 'a nested task was sent'
[[ -z $(markers) && -z $(ls -A "$pend") && -z $(ls -A "$syncd") ]] &&
  pass 'the sync marker and the lock are gone when the call ends' || fail "left: $(ls -A "$pend") $(ls -A "$syncd")"
# A failed --wait call removes its marker too, and so does a signal.
PROMPT_FAIL=1 task_as sess-1 --wait --timeout 1000 >/dev/null 2>&1 && rc=0 || rc=$?
[[ $rc != 0 && -z $(markers) && -z $(ls -A "$pend") ]] &&
  pass 'a failed --wait call leaves no marker and no lock' || fail 'failed --wait left files'
PROMPT_HOOK='kill -TERM $PPID; sleep 1' task_as sess-1 --wait --timeout 1000 >/dev/null 2>&1 || true
[[ -z $(markers) && -z $(ls -A "$pend") ]] &&
  pass 'a terminated --wait call removes its marker and lock' || fail "after TERM: $(ls -A "$pend")"
# A marker of another task is not the file of this call, so it is not removed.
mkdir -p "$syncd"
PROMPT_HOOK="printf '%s\n' '{\"name\":\"wt-t2-dev\",\"task_id\":\"newer\"}' >'$syncd/wt-t2-dev.newer.json'" \
  task_as sess-1 --wait --timeout 1000 >/dev/null 2>&1 || true
[[ $(markers) == "$syncd/wt-t2-dev.newer.json" ]] && pass 'a --wait call removes only its own marker' || fail "newer marker: $(markers)"
clear_markers
# A plain call holds the lock through the call, and leaves nothing.
PROMPT_HOOK='lockheld "$HOOK_LOCK" && echo held >"$HOOK_OUT/plain-lock"' HOOK_OUT=$during \
  HOOK_LOCK=$lockf task >/dev/null 2>&1
[[ -e $during/plain-lock && -z $(markers) && -z $(ls -A "$pend") ]] &&
  pass 'a plain call holds the lock through the prompt and leaves nothing' || fail 'plain call lock'

# A --wait prompt goes to the pane id of the worker (from its state file), not to
# its name. A stop plus a new launch under the same name cannot redirect it: the
# old pane is gone, and herdr refuses the prompt (STRICT_PROMPT makes the stub do
# so). An async or a plain prompt goes to the name, under the lock.
mk_watcher sess-1; mk_ready
: >"$HERDR_LOG"
task_as sess-1 --wait --timeout 1000 >/dev/null 2>&1
[[ $(grep -c '^prompt new-pane do the thing' "$HERDR_LOG" || true) == 1 && $(grep -c '^prompt wt-t2-dev' "$HERDR_LOG" || true) == 0 ]] &&
  pass 'a --wait prompt goes to the pane id of the worker, not to its name' || fail "wait target: $(cat "$HERDR_LOG")"
: >"$HERDR_LOG"
task_as sess-1 >/dev/null 2>&1
[[ $(grep -c '^prompt wt-t2-dev do the thing' "$HERDR_LOG" || true) == 1 ]] &&
  pass 'an async prompt goes to the name (it holds the lock through the submission)' || fail "async target: $(cat "$HERDR_LOG")"
clear_markers
: >"$HERDR_LOG"
task >/dev/null 2>&1
[[ $(grep -c '^prompt wt-t2-dev do the thing' "$HERDR_LOG" || true) == 1 ]] &&
  pass 'a plain prompt goes to the name' || fail "plain target: $(cat "$HERDR_LOG")"
# The pane of the state file is gone, but the name now names another worker.
set_meta '.pane = "old-closed-pane"'
: >"$HERDR_LOG"
rc=0
err=$(STRICT_PROMPT=1 task_as sess-1 --wait --timeout 1000 2>&1 >/dev/null) || rc=$?
[[ $rc != 0 && $(grep -c '^prompt-rejected old-closed-pane' "$HERDR_LOG" || true) == 1 &&
  $(grep -c '^prompt ' "$HERDR_LOG" || true) == 0 && -f $AGENTS/wt-t2-dev && -z $(markers) &&
  -z $(ls -A "$pend") ]] &&
  pass 'a --wait prompt to a closed pane fails, and never reaches a worker of the same name' ||
  fail "stale pane: rc=$rc err=$err log=$(cat "$HERDR_LOG")"
set_meta '.pane = "new-pane"'

# A --wait prompt fails closed when it has no pane to bind to, and nothing is sent
# or written. Same when the state file is gone once the lock is ours (a --stop
# had the lock first).
for edit in 'del(.pane)' '.pane = ""' '.pane = 7'; do
  set_meta "$edit"
  : >"$HERDR_LOG"
  rc=0
  err=$(task_as sess-1 --wait --timeout 1000 2>&1 >/dev/null) || rc=$?
  [[ $rc != 0 && $err == *'cannot read the pane id of wt-t2-dev'* && ! -s $HERDR_LOG && -z $(markers) &&
    -z $(ls -A "$pend") && ( ! -e $syncd || -z $(ls -A "$syncd") ) ]] &&
    pass "a --wait call with the pane '$edit' fails closed and sends nothing" || fail "no pane ($edit): rc=$rc err=$err log=$(cat "$HERDR_LOG")"
  set_meta '.pane = "new-pane"'
done
# Async and plain prompts go by name: they do not need the pane.
task_as sess-1 >/dev/null 2>&1
[[ -n $(markers) ]] && pass 'an async prompt does not need the pane id' || fail 'async prompt needs a pane'
clear_markers
# The worker is replaced while the call waits for the lock: another tab prefix,
# another launch, or another pane. The state file is the one of the new worker, so
# the call does not send to it: no marker (in the old or the new tab), no prompt.
cp "$agent_state" "$tmp/state.orig"
for edit in \
  '.tab = "w2:t2" | .pane = "other-pane" | .launch_id = "new-launch"' \
  '.launch_id = "new-launch"' \
  '.pane = "other-pane"'; do
  hold_lock
  rm -f "$tmp/repl.out" "$tmp/repl.rc"
  : >"$HERDR_LOG"
  ( rc=0; AGENT_ROLES_LOCK_TRIES=200 "$ar" --prompt wt-t2-dev <<<x >"$tmp/repl.out" 2>&1 || rc=$?; echo $rc >"$tmp/repl.rc" ) &
  repl_pid=$!
  sleep 0.4 # it waits for the lock
  jq "$edit" "$tmp/state.orig" >"$agent_state.new" && mv "$agent_state.new" "$agent_state"
  kill_holder
  wait "$repl_pid" || true
  [[ $(cat "$tmp/repl.rc") != 0 && $(cat "$tmp/repl.out") == *'was replaced while waiting for its lock (was wt-t2/new-pane, now '* &&
    ! -s $HERDR_LOG && -z $(markers) && -z $(ls -A "$pend") && ( ! -e $syncd || -z $(ls -A "$syncd") ) &&
    ! -e $st/pending/w2-t2 && ! -e $st/sync/w2-t2 ]] &&
    pass "a worker replaced while the call waits ($edit) is not sent to" ||
    fail "replaced worker ($edit): rc=$(cat "$tmp/repl.rc") out=$(cat "$tmp/repl.out") log=$(cat "$HERDR_LOG")"
  cp "$tmp/state.orig" "$agent_state"
done
[[ $(cat "$tmp/repl.out") == *'now wt-t2/other-pane'* ]] &&
  pass 'the refusal names the old and the new pane' || fail "message: $(cat "$tmp/repl.out")"
# The same worker, nothing changed: the call goes through.
task_as sess-1 >/dev/null 2>&1
[[ -n $(markers) ]] && pass 'a worker that is the same after the lock is sent to' || fail 'same worker refused'
clear_markers

hold_lock
rm -f "$tmp/gone.out" "$tmp/gone.rc"
: >"$HERDR_LOG"
( rc=0; AGENT_ROLES_LOCK_TRIES=200 "$ar" --prompt wt-t2-dev <<<x >"$tmp/gone.out" 2>&1 || rc=$?; echo $rc >"$tmp/gone.rc" ) &
gone_pid=$!
sleep 0.4              # it waits for the lock
rm -f "$agent_state"    # a --stop won the lock first, and removed the state file
kill_holder
wait "$gone_pid" || true
[[ $(cat "$tmp/gone.rc") != 0 && $(cat "$tmp/gone.out") == *'was stopped (state file is gone)'* && ! -s $HERDR_LOG &&
  -z $(markers) && -z $(ls -A "$pend") ]] &&
  pass 'a prompt that gets the lock after a stop fails closed, with no marker and no prompt' ||
  fail "gone state: rc=$(cat "$tmp/gone.rc") out=$(cat "$tmp/gone.out") log=$(cat "$HERDR_LOG")"
"$ar" --stop wt-t2-dev >/dev/null
"$ar" dev >/dev/null
mk_watcher sess-1; mk_ready

# An async prompt holds the lock through the submission. A --stop that starts
# while the prompt runs waits for the lock: it cannot remove the marker before
# the task is sent (and so a stop plus a new launch cannot let this command prompt
# the new worker). The stop runs when the prompt is done.
rm -rf "$during"; mkdir -p "$during"
mk_watcher sess-1; mk_ready
stophook='AGENT_ROLES_LOCK_TRIES=100 "$HOOK_AR" --stop wt-t2-dev >"$HOOK_OUT/stop.out" 2>&1 &
  echo $! >"$HOOK_OUT/stop.pid"
  sleep 0.6
  ls -A "$HOOK_PEND" >"$HOOK_OUT/pend-during"
  lockheld "$HOOK_LOCK" && echo held >"$HOOK_OUT/lock-held"
  kill -0 "$(cat "$HOOK_OUT/stop.pid")" 2>/dev/null && echo waiting >"$HOOK_OUT/stop-waiting"
  ls "$HOOK_PEND"/wt-t2-dev.*.json >"$HOOK_OUT/marker-during" 2>/dev/null
  grep -c "^close" "$HERDR_LOG" >"$HOOK_OUT/closes-during" || true'
: >"$HERDR_LOG"
err=$(HOOK_AR=$ar HOOK_OUT=$during HOOK_PEND=$pend HOOK_LOCK=$lockf HERDR_LOG=$HERDR_LOG \
  PROMPT_HOOK=$stophook task_as sess-1 2>&1 >/dev/null) || true
for _ in {1..100}; do grep -q stopped "$during/stop.out" 2>/dev/null && break; sleep 0.1; done
[[ -e $during/lock-held && -e $during/stop-waiting ]] &&
  pass 'a --stop that starts during an async prompt waits for the lock' || fail 'stop was not blocked during the prompt'
[[ $(grep -c . "$during/marker-during") == 1 && $(cat "$during/closes-during") == 0 ]] &&
  pass 'the marker is still there, and no pane was closed, while the prompt runs' || fail "during the prompt: $(cat "$during/marker-during") closes=$(cat "$during/closes-during")"
[[ $err == *'async. Do not wait for wt-t2-dev'* ]] &&
  pass 'the async hint comes with a marker that existed when the task was sent' || fail "hint: $err"
[[ $(cat "$during/stop.out") == *'"stopped":"wt-t2-dev"'* && -z $(markers) && ! -e $AGENTS/wt-t2-dev ]] &&
  pass 'the stop then runs and removes the marker and the agent' || fail "stop result: $(cat "$during/stop.out") $(markers)"
prompt_line=$(grep -n '^prompt wt-t2-dev' "$HERDR_LOG" | head -1 | cut -d: -f1)
close_line=$(grep -n '^close' "$HERDR_LOG" | head -1 | cut -d: -f1)
[[ -n $prompt_line && -n $close_line && $prompt_line -lt $close_line ]] &&
  pass 'the prompt was sent before the pane was closed' || fail "order: prompt line '$prompt_line', close line '$close_line'"
[[ -z $(ls -A "$pend") ]] && pass 'no lock or file is left after the stop' || fail "left: $(ls -A "$pend")"
"$ar" --stop wt-t2-dev >/dev/null

# --- Launch id --------------------------------------------------------------
: >"$HERDR_LOG"
"$ar" dev >/dev/null
id1=$(jq -r .launch_id "$agent_state")
full=$(grep '^splitfull' "$HERDR_LOG")
[[ -n $id1 && $full == *"--env AGENT_ROLE_LAUNCH_ID=$id1 "* ]] &&
  pass 'a launch id is in the pane environment and the state file' || fail "launch id: $id1 / $full"
"$ar" --stop wt-t2-dev >/dev/null
"$ar" dev >/dev/null
id2=$(jq -r .launch_id "$agent_state")
[[ -n $id2 && $id2 != "$id1" ]] && pass 'each launch has its own id' || fail "ids: $id1 $id2"
"$ar" --stop wt-t2-dev >/dev/null

# --- Names are checked before any state is touched ----------------------------
mkdir -p "$st/ready" "$st/pending"
echo keep >"$st/ready/escape.json"
echo keep >"$st/pending/escape.json"
: >"$HERDR_LOG"
for bad in ../escape 'a b' Dev 'x/y'; do
  err=$("$ar" dev --name "$bad" 2>&1) && rc=0 || rc=$?
  [[ $rc != 0 && $err == *'not valid'* && ! -s $HERDR_LOG ]] &&
    pass "a launch with the name '$bad' is refused before any herdr call" || fail "launch name '$bad': rc=$rc $err"
done
[[ $(cat "$st/ready/escape.json") == keep && $(cat "$st/pending/escape.json") == keep ]] &&
  pass 'a refused launch removes no state file' || fail 'a state file went'
for cmd in '--stop' '--restart'; do
  err=$("$ar" $cmd ../escape 2>&1) && rc=0 || rc=$?
  [[ $rc != 0 && $err == *'bad agent name'* && ! -s $HERDR_LOG ]] &&
    pass "$cmd refuses the name '../escape'" || fail "$cmd ../escape: rc=$rc $err"
done
err=$("$ar" --set-model ../escape coder 2>&1) && rc=0 || rc=$?
[[ $rc != 0 && $err == *'bad agent name'* ]] && pass '--set-model refuses a bad name' || fail "set-model: $err"
[[ $(cat "$st/ready/escape.json") == keep && $(cat "$st/pending/escape.json") == keep ]] &&
  pass '--stop and --restart with a bad name remove no state file' || fail 'a state file went on stop'
rm -f "$st/ready/escape.json" "$st/pending/escape.json"

# --- A relative state or agent dir is made absolute ---------------------------
mkdir -p "$tmp/rel"
# The physical dir: a relative path starts at pwd -P, as for Node's process.cwd().
rel_phys=$(cd -P "$tmp/rel" && pwd -P)
out=$(cd "$tmp/rel" && env AGENT_ROLES_STATE_DIR=./state//x AGENT_ROLES_PI_DIR=pi/dir "$ar" dev --dry-run --cwd "$tmp")
[[ $out == *"AGENT_ROLES_STATE_DIR=$rel_phys/state/x "* && $out == *"PI_CODING_AGENT_DIR=$rel_phys/pi/dir "* ]] &&
  pass 'a relative state dir and agent dir are made absolute before --cwd' || fail "relative dirs: $out"
# The worker and the caller then use one directory: a launch from another dir.
(cd "$tmp/rel" && env AGENT_ROLES_STATE_DIR=relstate "$ar" dev --cwd "$tmp" >/dev/null)
split_env=$(grep '^splitfull' "$HERDR_LOG" | tail -1)
[[ $split_env == *"--env AGENT_ROLES_STATE_DIR=$rel_phys/relstate "* ]] &&
  pass 'a launch with --cwd gives the pane the absolute state dir' || fail "split state dir: $split_env"
"$ar" --stop wt-t2-dev >/dev/null 2>&1 || true

# --- Path parity: agent-role and Node's path.resolve make the same path --------
# Text only, no link is followed: "/." is "/" (not empty), "/var/../usr" is
# "/usr", and <link>/.. is the parent of the link, not of its target.
if command -v node >/dev/null; then
  mkdir -p "$tmp/par/deep" "$tmp/target/inner"
  ln -s "$tmp/target/inner" "$tmp/par/link"
  par_dir=$(cd -P "$tmp/par" && pwd -P)
  parity_ok=1
  for p in / /. // /var/../usr /../.. /a/b/../../../c "$par_dir/link/../sibling" "$par_dir/./deep//x/" \
    a/./b/../c ./x//y/ ../up link/../side '.'; do
    got=$(cd -P "$tmp/par" && env AGENT_ROLES_STATE_DIR="$p" "$ar" dev --dry-run --cwd "$tmp" |
      sed -n 's/.*AGENT_ROLES_STATE_DIR=\([^ ]*\) .*/\1/p' | head -n 1)
    want=$(cd -P "$tmp/par" && node -e 'console.log(require("node:path").resolve(process.argv[1]))' "$p")
    [[ $got == "$want" && -n $got ]] || { parity_ok=0; fail "path parity for '$p': agent-role '$got', node '$want'"; }
  done
  ((parity_ok)) && pass 'agent-role makes the same absolute path as path.resolve (/., /var/../usr, <link>/.., relative)'
  [[ $(cd -P "$tmp/par" && env AGENT_ROLES_STATE_DIR=/. "$ar" dev --dry-run |
    sed -n 's/.*AGENT_ROLES_STATE_DIR=\([^ ]*\) .*/\1/p' | head -n 1) == / ]] &&
    pass 'the root stays "/", never an empty string' || fail 'the root became empty'
  # A shell that entered the dir through a link (cd without -P): $PWD is the
  # link, but Node's cwd is the target, so ".." is the parent of the target.
  logical_ok=1
  for p in . .. ../sibling a/./b/../c ./x//y/; do
    got=$(cd "$tmp/par/link" && [[ $PWD == "$tmp/par/link" || $PWD == */par/link ]] &&
      env AGENT_ROLES_STATE_DIR="$p" "$ar" dev --dry-run --cwd "$tmp" |
      sed -n 's/.*AGENT_ROLES_STATE_DIR=\([^ ]*\) .*/\1/p' | head -n 1)
    want=$(cd "$tmp/par/link" && node -e 'console.log(require("node:path").resolve(process.argv[1]))' "$p")
    [[ $got == "$want" && -n $got ]] || { logical_ok=0; fail "logical-link parity for '$p': agent-role '$got', node '$want'"; }
  done
  ((logical_ok)) && pass 'from a dir entered through a link, agent-role and path.resolve agree (., .., ../sibling, a/./b/../c)'
  [[ $(cd "$tmp/par/link" && node -e 'console.log(process.cwd())') == $(cd -P "$tmp/par/link" && pwd -P) ]] &&
    pass 'Node cwd is the physical dir, which agent-role uses (pwd -P)' || fail 'cwd is not physical'
else
  echo 'SKIP: node is not installed (path parity)'
fi

# --- The time limit of a reviewer task -----------------------------------------
# An extra reviewer: the marker takes the role from the state file, not the name.
rev=wt-t2-rev-tests
rev_state=$meta_dir/$rev.json
"$ar" reviewer --name "$rev" --pane right >/dev/null
"$ar" dev >/dev/null
mk_watcher sess-1; mk_ready; mk_ready "$rev"
rev_markers() { ls "$pend/$rev".*.json "$syncd/$rev".*.json 2>/dev/null || true; }
clear_rev() { rm -f "$pend/$rev".*.json "$syncd/$rev".*.json; }
# Give the reviewer a task as the orchestrator session sess-1.
rev_task() { AGENT_ROLES_ASYNC_SESSION=sess-1 as_orch "$ar" --prompt "$rev" "$@" <<<'review it'; }
# A command that must fail with this text, send nothing and leave the marker as it was.
rejected() { # description needle command...
  local d=$1 needle=$2 rc=0 err before after
  shift 2
  : >"$HERDR_LOG"
  before=$(rev_markers; cat "$pend"/*.json 2>/dev/null || true)
  err=$("$@" 2>&1 >/dev/null) || rc=$?
  after=$(rev_markers; cat "$pend"/*.json 2>/dev/null || true)
  [[ $rc != 0 && $err == *"$needle"* && $after == "$before" && $(grep -c '^prompt' "$HERDR_LOG" || true) == 0 ]] &&
    pass "$d" || fail "$d: rc=$rc err=$err log=$(cat "$HERDR_LOG")"
}

rev_task >/dev/null 2>&1
marker=$(rev_markers)
[[ $(jq -r .role "$marker") == reviewer && $(jq -r .session "$marker") == "$(jq -r .session "$rev_state")" &&
  $(jq -r .session_dir "$marker") == "$AGENT_ROLES_PI_DIR" && $(jq 'has("limit_minutes")' "$marker") == false ]] &&
  pass 'the marker has the role and the session of the agent, and no limit by default' || fail "marker: $(cat "$marker")"
clear_rev
: >"$HERDR_LOG"
rev_task --limit 20 >/dev/null 2>&1
marker=$(rev_markers)
[[ $(jq .limit_minutes "$marker") == 20 && $(jq 'has("limit_set_at")' "$marker") == false && $(grep -c "^prompt $rev review it" "$HERDR_LOG" || true) == 1 &&
  $(grep -c '^promptopts' "$HERDR_LOG" || true) == 0 ]] &&
  pass '--prompt --limit records the limit and does not pass it to herdr' || fail "limit: $(cat "$marker") $(cat "$HERDR_LOG")"
clear_rev
: >"$HERDR_LOG"
rev_task --until working --limit 7 --timeout 30000 >/dev/null 2>&1
[[ $(jq .limit_minutes "$(rev_markers)") == 7 && $(grep '^promptopts' "$HERDR_LOG") == 'promptopts --until working --timeout 30000' ]] &&
  pass 'the other options still go to herdr' || fail "options: $(cat "$HERDR_LOG")"
clear_rev

for bad in 0 -5 1.5 abc '' 05 '5 '; do
  rejected "--prompt refuses the limit '$bad' and sends nothing" 'positive whole number' rev_task --limit "$bad"
done
rejected '--limit without a value is refused' 'needs a number' rev_task --limit
rejected '--limit=5 is refused, not passed to herdr' '--limit MINUTES' rev_task --limit=5
rejected '--limit with --wait is refused' 'does not work with --wait' rev_task --limit 5 --wait
rejected '--limit for another role is refused' 'only for a reviewer' \
  env AGENT_ROLES_ASYNC_SESSION=sess-1 "$ar" --prompt wt-t2-dev --limit 5 <<<x
rejected '--limit without an async wake is refused' 'needs an async wake' "$ar" --prompt "$rev" --limit 5 <<<x
[[ -z $(rev_markers) ]] && pass 'a refused limit leaves no marker' || fail "marker left: $(rev_markers)"

# The limit of a running task.
rejected '--limit NAME without a pending task is refused' 'no pending async task' "$ar" --limit "$rev" 30
rev_task >/dev/null 2>&1
marker=$(rev_markers)
before=$(jq -S -c . "$marker")
out=$("$ar" --limit "$rev" 30)
[[ $(jq .limit_minutes "$marker") == 30 && $(jq -S -c 'del(.limit_minutes, .limit_set_at)' "$marker") == "$before" &&
  $(jq -c . <<<"$out") == "{\"name\":\"$rev\",\"limit_minutes\":30}" && $(ls -A "$pend") == "${marker##*/}" ]] &&
  pass '--limit NAME MINUTES changes only the limit of the pending task' || fail "set limit: $out $(cat "$marker")"
[[ $(jq '(.limit_set_at | fromdate) >= (.started_at | fromdate)' "$marker") == true ]] &&
  pass '--limit NAME records when the limit changed' || fail "limit_set_at: $(cat "$marker")"
"$ar" --limit "$rev" 45 >/dev/null
[[ $(jq .limit_minutes "$marker") == 45 ]] && pass 'the limit can change again' || fail 'second change'
for bad in 0 -1 2.5 x ''; do
  rejected "--limit NAME refuses '$bad'" 'positive whole number' "$ar" --limit "$rev" "$bad"
done
rejected '--limit NAME for an unknown agent is refused' 'no role agent' "$ar" --limit no-such-agent 30
rejected '--limit NAME refuses a bad name' 'bad agent name' "$ar" --limit ../x 30
saved_lockf=$lockf
lockf=$st/locks/wt-t2/$rev.lock
hold_lock
rejected '--limit NAME waits for the lock of the worker' 'holds the lock' env AGENT_ROLES_LOCK_TRIES=2 "$ar" --limit "$rev" 60
kill_holder
lockf=$saved_lockf
task_as sess-1 >/dev/null 2>&1
rejected '--limit NAME for a task of another role is refused' 'only a reviewer task' "$ar" --limit wt-t2-dev 30
clear_markers
# A marker that cannot be read: a clear message, no jq error, and no change.
cp "$marker" "$tmp/marker.saved"
for bad in '{broken' '' '[1]'; do
  printf '%s' "$bad" >"$marker"
  err=$("$ar" --limit "$rev" 60 2>&1) && rc=0 || rc=$?
  [[ $rc != 0 && $err == "agent-role: cannot read the pending marker of $rev: $marker" && $(cat "$marker") == "$bad" ]] &&
    pass "--limit on the marker '$bad' says that it cannot read it" || fail "corrupt marker '$bad': rc=$rc $err"
done
cp "$tmp/marker.saved" "$marker"
# The marker goes away just before --limit reads it, or just before it writes it.
mkdir -p "$tmp/vanish"
cat >"$tmp/vanish/jq" <<'STUB'
#!/usr/bin/env bash
# jq, but $VANISH_FILE goes just before a call on it with $VANISH_AT in the filter.
[[ ${!#} != "$VANISH_FILE" || "$*" != *"$VANISH_AT"* ]] || rm -f "$VANISH_FILE"
exec "$REAL_JQ" "$@"
STUB
chmod +x "$tmp/vanish/jq"
real_jq=$(command -v jq)
for at in .role .limit_minutes; do
  err=$(PATH="$tmp/vanish:$PATH" REAL_JQ=$real_jq VANISH_FILE=$marker VANISH_AT=$at "$ar" --limit "$rev" 60 2>&1) && rc=0 || rc=$?
  [[ $rc != 0 && $err == "agent-role: the task of $rev has ended. No limit to change." && -z $(ls -A "$pend") ]] &&
    pass "--limit reports an ended task when the marker goes before the $at call" || fail "vanish $at: rc=$rc $err"
  cp "$tmp/marker.saved" "$marker"
done
# role-reply.ts takes no lock: a task that ends during the change stays ended.
tid=$(jq -r .task_id "$marker")
for ended in "replies/wt-t2/$rev.$tid.json" "claiming/wt-t2/$rev.$tid.json.4242.x" "handled/wt-t2/$rev.$tid.json"; do
  cp "$marker" "$tmp/marker.saved"
  mkdir -p "$st/${ended%/*}"
  echo '{}' >"$st/$ended"
  err=$("$ar" --limit "$rev" 60 2>&1) && rc=0 || rc=$?
  [[ $rc != 0 && $err == *'has ended'* && ! -e $marker ]] &&
    pass "--limit does not bring back the marker of an ended task (${ended%%/*})" || fail "ended: rc=$rc $err"
  rm -f "$st/$ended"
  cp "$tmp/marker.saved" "$marker"
done
clear_rev
"$ar" --stop "$rev" wt-t2-dev >/dev/null

((failures == 0)) || { echo "$failures async reply test(s) failed"; exit 1; }
echo "All async reply tests passed"
