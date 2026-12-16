#!/usr/bin/env bash
# Sequential idle-only team switching for agent-role, against stub herdr/pi.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ar=$root/agents/bin/agent-role
tmp=$(mktemp -d)
# Keep every scratch file of agent-role (mktemp under TMPDIR) inside $tmp.
mkdir -p "$tmp/tmp"
export TMPDIR="$tmp/tmp"
bg_pids=()
chmod_paths=()
cleaned=0
# Idempotent: runs from EXIT and from signal traps (Bash 3.2 does not run the
# EXIT trap on HUP/INT/TERM).
cleanup() {
  local p
  ((!cleaned)) || return 0
  cleaned=1
  for p in "${bg_pids[@]+"${bg_pids[@]}"}"; do
    kill "$p" 2>/dev/null || true
    wait "$p" 2>/dev/null || true
  done
  for p in "${chmod_paths[@]+"${chmod_paths[@]}"}"; do
    chmod 755 "$p" 2>/dev/null || true
  done
  chmod -R u+rwx "$tmp" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'cleanup; exit 129' HUP
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

mkdir -p "$tmp/bin" "$tmp/roles" "$tmp/agents" "$tmp/work"
export PATH="$tmp/bin:$PATH"
export AGENT_ROLES_CONFIG="$tmp/config.json" AGENT_ROLES_DIR="$tmp/roles"
export XDG_CACHE_HOME="$tmp/cache" XDG_STATE_HOME="$tmp/state"
export AGENT_ROLES_STATE_DIR="$tmp/state/agent-roles"
export AGENT_ROLES_PI_DIR="$tmp/pi-agent" PI_CODING_AGENT_DIR="$tmp/user-agent"
export HERDR_ENV=1 HERDR_PANE_ID=w11:p1 HERDR_TAB_ID=w11:t1
export AGENTS="$tmp/agents" HERDR_LOG="$tmp/herdr.log" CLIENT_LOG="$tmp/client.log"
unset AGENT_ROLES_PRESET AGENT_ROLES_EXT_DIR AGENT_ROLES_HERE_TRIES AGENT_ROLES_LOCK_TRIES \
  AGENT_ROLES_SCAN_PAUSE AGENT_ROLES_SWITCH_TRIES AGENT_ROLES_ASYNC AGENT_ROLES_ASYNC_MODE \
  AGENT_ROLES_ASYNC_DIR AGENT_ROLES_ASYNC_SESSION AGENT_ROLES_ASYNC_PREFIX \
  AGENT_ROLES_ASYNC_PID AGENT_ROLES_ASYNC_TOKEN
mkdir -p "$PI_CODING_AGENT_DIR"
echo '{}' >"$PI_CODING_AGENT_DIR/settings.json"
cd "$tmp/work"

cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": {
    "coder": "anthropic/claude-sonnet-5-5",
    "strong": "anthropic/claude-opus-5-5:high",
    "critic": "openai/gpt-6.1-sol"
  },
  "pinned": ["reviewer"],
  "teams": {
    "primavera": {
      "orchestrator": "critic",
      "dev": "coder",
      "reviewer": "strong"
    },
    "core": {
      "orchestrator": "strong",
      "dev": "coder",
      "reviewer": "critic"
    }
  }
}
JSON
printf -- '---\npreset: coder\npane: right\n---\nDev.\n' >"$tmp/roles/dev.md"
printf -- '---\npreset: critic\npane: side\n---\nReviewer.\n' >"$tmp/roles/reviewer.md"

cat >"$tmp/bin/pi" <<'STUB'
#!/usr/bin/env bash
if [[ ${1:-} == --list-models ]]; then
  printf '%s\n' 'provider   model' \
    'anthropic  claude-sonnet-5-5' \
    'anthropic  claude-opus-5-5' \
    'openai     gpt-6.1-sol'
  exit 0
fi
printf 'pi %s\n' "$*" >>"$CLIENT_LOG"
exit 0
STUB

cat >"$tmp/bin/claude" <<'STUB'
#!/usr/bin/env bash
printf 'claude %s\n' "$*" >>"$CLIENT_LOG"
exit 0
STUB

cat >"$tmp/bin/herdr" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
log() { printf '%s\n' "$*" >>"$HERDR_LOG"; }
case "$1 $2" in
  'agent list')
    if [[ ${HERDR_BUSY_ON_LOCK:-0} == 1 ]]; then
      # TOCTOU stub: idle until the tab binding lock exists, then busy.
      hex=$(printf '%s' "$HERDR_TAB_ID" | od -An -tx1 | tr -d ' \n')
      if [[ -d $AGENT_ROLES_STATE_DIR/tabs/$hex.json.lock ]]; then
        jq -n --arg t "$HERDR_TAB_ID" \
          '{result:{agents:[{pane_id:"w11:p3",tab_id:$t,agent:"pi",name:"w11-t1-dev"}]}}'
      else
        echo '{"result":{"agents":[]}}'
      fi
      exit 0
    fi
    if [[ ${LIST_FAIL:-0} == 1 ]]; then
      echo '{"error":{"code":"socket_error","message":"agent list failed"}}' >&2
      exit 1
    fi
    if [[ -n ${LIST_BODY:-} ]]; then
      printf '%s\n' "$LIST_BODY"
      exit 0
    fi
    echo '{"result":{"agents":[]}}' ;;
  'agent get')
    if [[ -f $AGENTS/$3 ]]; then
      jq -n --arg p "$(cat "$AGENTS/$3")" '{result:{agent:{pane_id:$p}}}'
    else
      echo '{"error":{"code":"agent_not_found"}}'
      exit 1
    fi ;;
  'agent start')
    log "start $3 $7"
    printf '%s\n' "$*" >"$HERDR_LOG.args"
    echo "$7" >"$AGENTS/$3"
    echo '{"result":{}}' ;;
  'agent rename')
    log "rename $3 $4"
    echo '{"result":{}}' ;;
  'pane split')
    [[ -z ${SPLIT_DELAY:-} ]] || sleep "$SPLIT_DELAY"
    n=$(($(cat "$AGENTS/.n" 2>/dev/null || echo 0) + 1))
    echo "$n" >"$AGENTS/.n"
    log "split $3 $5"
    echo "{\"result\":{\"pane\":{\"pane_id\":\"w11:p$((n + 10))\"}}}" ;;
  'pane rename') ;;
  'pane list')
    jq -n '{result:{panes:[]}}' ;;
  'pane process-info')
    echo '{"result":{"process_info":{"foreground_process_group_id":null}}}' ;;
  *)
    echo "unexpected herdr call: $*" >&2
    exit 1 ;;
esac
STUB
# mktemp wrapper: with FAIL_GUARD_MKTEMP=1, fail only guard staging (templates
# under launching/) and record a hit marker; otherwise delegate untouched.
cat >"$tmp/bin/mktemp" <<'STUB'
#!/usr/bin/env bash
if [[ ${FAIL_GUARD_MKTEMP:-0} == 1 && ${1:-} == "$AGENT_ROLES_STATE_DIR/launching/"* ]]; then
  : >"$GUARD_MKTEMP_HIT"
  echo "mktemp: injected failure: $1" >&2
  exit 1
fi
exec /usr/bin/mktemp "$@"
STUB
chmod +x "$tmp/bin/pi" "$tmp/bin/claude" "$tmp/bin/herdr" "$tmp/bin/mktemp"
export GUARD_MKTEMP_HIT="$tmp/guard-mktemp-hit"

cat >"$tmp/ptyrun.py" <<'PY'
import os, pty, select, signal, sys, time

out_path = sys.argv[1]
cmd = sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    try:
        os.execvp(cmd[0], cmd)
    except Exception as exc:
        os.write(2, str(exc).encode())
        os._exit(127)

out = open(out_path, "wb")
deadline = time.time() + 30
while time.time() < deadline:
    try:
        ready, _, _ = select.select([fd], [], [], max(0.0, deadline - time.time()))
    except OSError:
        break
    if not ready:
        break
    try:
        data = os.read(fd, 65536)
    except OSError:
        break
    if not data:
        break
    out.write(data)
out.close()
try:
    os.close(fd)
except OSError:
    pass

status = 0
try:
    reaped, status = os.waitpid(pid, os.WNOHANG)
except ChildProcessError:
    reaped = pid
if reaped == 0:
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    _, status = os.waitpid(pid, 0)

if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(0)
PY

failures=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1" >&2; failures=$((failures + 1)); }
tab_hex() { printf '%s' "$1" | od -An -tx1 | tr -d ' \n'; }
tab_file() { printf '%s/tabs/%s.json\n' "$AGENT_ROLES_STATE_DIR" "$(tab_hex "$1")"; }
bound_team() { jq -r '.team // empty' "$(tab_file "$1")" 2>/dev/null || true; }
proc_started() { ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//;s/ *$//' || true; }
# The other locale's shape of ps lstart: the month and the day swap places.
proc_started_other() { # pid
  LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//;s/ *$//' |
    awk '{ print $1, $3, $2, $4, $5 }'
}
set_binding() {
  mkdir -p "$AGENT_ROLES_STATE_DIR/tabs"
  jq -n --arg team "$2" --arg tab "$1" '{$team, $tab}' >"$(tab_file "$1")"
}
# Restore w11:t1 to an idle tab bound to primavera: no blockers, no leftovers
# from earlier subtests, and every chmod'ed directory writable again.
reset_t1_idle() {
  local hex
  hex=$(tab_hex w11:t1)
  chmod 700 "$AGENT_ROLES_STATE_DIR/pending/w11-t1" "$AGENT_ROLES_STATE_DIR/replies/w11-t1" \
    "$AGENT_ROLES_STATE_DIR/launching/$hex" 2>/dev/null || true
  rm -f "$AGENT_ROLES_STATE_DIR/pending/w11-t1"/*.json "$AGENT_ROLES_STATE_DIR/replies/w11-t1"/*.json \
    "$AGENT_ROLES_STATE_DIR/launching/$hex"/*.json "$here_dir/$(tab_hex w11:p1).json" \
    "$here_dir/broken.json" "$meta"/w11-t1-*.json "$meta/broken.json" "$AGENTS/w11-t1-orch"
  rmdir "$AGENT_ROLES_STATE_DIR/launching/$hex" 2>/dev/null || true
  rm -rf "$AGENT_ROLES_STATE_DIR/tabs/$hex.json.lock"
  set_binding w11:t1 primavera
}
start_sleeper() {
  sleep 60 >/dev/null 2>&1 &
  last_sleeper=$!
  bg_pids+=("$last_sleeper")
}

meta=$AGENT_ROLES_PI_DIR/role-agents
here_dir=$AGENT_ROLES_STATE_DIR/here-panes

# 1. Idle tab switch via orchestrator --here --team core.
# Include: stale role metadata, stale --here guard (dead PID), handled reply
# + remaining .md file, non-role unnamed agents in this tab (CodeCompanion.nvim,
# plain pi), and an unrelated tab binding + metadata that must remain intact.
set_binding w11:t1 primavera
set_binding w11:t2 primavera
mkdir -p "$meta" "$here_dir" "$AGENT_ROLES_STATE_DIR/handled/w11-t1" "$AGENT_ROLES_STATE_DIR/replies/w11-t1"
jq -n '{name:"w11-t1-orch", role:"orchestrator", tab:"w11:t1", team:"primavera", pane:"w11:p1"}' >"$meta/w11-t1-orch.json"
jq -n '{name:"w11-t1-dev", role:"dev", tab:"w11:t1", team:"primavera", pane:"w11:p2"}' >"$meta/w11-t1-dev.json"
jq -n '{name:"w11-t2-orch", role:"orchestrator", tab:"w11:t2", team:"primavera", pane:"w11:p9"}' >"$meta/w11-t2-orch.json"
jq -n '{name:"w11-t1-orch", pane:"w11:p1", pid:999999, started:"Mon Jan  1 00:00:00 2020", tab:"w11:t1"}' \
  >"$here_dir/$(tab_hex w11:p1).json"
mkdir -p "$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)"
jq -n '{name:"w11-t1-dead", role:"dev", team:"primavera", tab:"w11:t1", pid:999998, started:"Mon Jan  1 00:00:00 2020"}' \
  >"$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)/999998.json"
jq -n '{name:"w11-t1-dev", status:"done"}' >"$AGENT_ROLES_STATE_DIR/handled/w11-t1/w11-t1-dev.json"
printf 'old reply text\n' >"$AGENT_ROLES_STATE_DIR/replies/w11-t1/w11-t1-dev.md"

LIST_BODY='{"result":{"agents":[
  {"pane_id":"w11:p0","tab_id":"w11:t1","agent":"CodeCompanion.nvim","name":null},
  {"pane_id":"w11:p8","tab_id":"w11:t1","agent":"pi","name":null}
]}}'
: >"$HERDR_LOG"; : >"$CLIENT_LOG"
if LIST_BODY=$LIST_BODY python3 "$tmp/ptyrun.py" "$tmp/out" "$ar" orchestrator --here --team core; then
  pass 'idle tab switches with orchestrator --here --team core'
else
  fail "idle --here switch failed: $(cat "$tmp/out")"
fi
[[ $(bound_team w11:t1) == core ]] && pass 'tab binding updated to core' || fail "binding is $(bound_team w11:t1)"
grep -q "switched tab w11:t1 from team 'primavera' to 'core'" "$tmp/out" &&
  pass 'switch message printed' || fail "missing switch message: $(cat "$tmp/out")"
! grep -q "inheriting team 'primavera'" "$tmp/out" &&
  pass 'no misleading inheriting note on switch' || fail 'printed inheriting note on switch'
[[ ! -e $meta/w11-t1-dev.json && ! -e $meta/w11-t1-orch.json ]] &&
  pass 'stale metadata for switched tab pruned' || fail 'stale metadata not pruned'
[[ ! -e $AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)/999998.json ]] &&
  pass 'stale dead-PID launch marker auto-cleaned' || fail 'stale launch marker left behind'
[[ $(bound_team w11:t2) == primavera && -e $meta/w11-t2-orch.json ]] &&
  pass 'other tab binding and metadata preserved' || fail 'other tab touched'
grep -q 'claude-opus-5-5:high' "$CLIENT_LOG" &&
  pass '--here switched client launched with core model' || fail "client log: $(cat "$CLIENT_LOG")"

# 2. Idle tab switch via split-pane orchestrator --team primavera.
: >"$HERDR_LOG"
if out=$("$ar" orchestrator --team primavera 2>"$tmp/err"); then
  pass 'idle tab switches with split-pane orchestrator --team primavera'
else
  fail "split-pane switch failed: $(cat "$tmp/err")"
fi
[[ $(bound_team w11:t1) == primavera ]] && pass 'split-pane switch updated binding to primavera' || fail "binding: $(bound_team w11:t1)"
grep -q 'gpt-6.1-sol' "$HERDR_LOG.args" && pass 'split-pane orchestrator uses primavera model' || fail "args: $(cat "$HERDR_LOG.args")"
[[ ! -d $AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1) ]] &&
  pass 'in-flight launch guard cleaned up on exit' || fail 'launch guard leaked'
rm -f "$AGENTS/w11-t1-orch" "$meta/w11-t1-orch.json"

# 3. Multi-blocker refusal: report ALL active conditions, leave binding untouched.
set_binding w11:t1 primavera
start_sleeper; p_here=$last_sleeper
start_sleeper; p_launch=$last_sleeper
mkdir -p "$here_dir" "$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)" \
  "$AGENT_ROLES_STATE_DIR/pending/w11-t1" "$AGENT_ROLES_STATE_DIR/replies/w11-t1"
jq -n --argjson pid "$p_here" --arg started "$(proc_started "$p_here")" \
  '{name:"w11-t1-orch", pane:"w11:p1", pid:$pid, started:$started, tab:"w11:t1"}' \
  >"$here_dir/$(tab_hex w11:p1).json"
jq -n --argjson pid "$p_launch" --arg started "$(proc_started "$p_launch")" \
  '{name:"w11-t1-qa", role:"qa", team:"primavera", tab:"w11:t1", pid:$pid, started:$started}' \
  >"$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)/$p_launch.json"
jq -n '{name:"w11-t1-dev", started_at:"2026-11-27T00:00:00Z"}' \
  >"$AGENT_ROLES_STATE_DIR/pending/w11-t1/w11-t1-dev.json"
jq -n '{name:"w11-t1-pm", status:"done"}' \
  >"$AGENT_ROLES_STATE_DIR/replies/w11-t1/w11-t1-pm.json"

BUSY_LIST='{"result":{"agents":[
  {"pane_id":"w11:p3","tab_id":"w11:t1","agent":"pi","name":"w11-t1-reviewer"}
]}}'
: >"$HERDR_LOG"
if LIST_BODY=$BUSY_LIST "$ar" orchestrator --team core >"$tmp/out" 2>"$tmp/err"; then
  fail 'busy tab unexpectedly switched (split-pane)'
else
  err=$(cat "$tmp/err")
  ok=1
  for needle in w11-t1-reviewer w11-t1-orch w11-t1-qa w11-t1-dev w11-t1-pm 'agent-role --stop'; do
    grep -q "$needle" <<<"$err" || { fail "missing blocker '$needle' in: $err"; ok=0; }
  done
  ((ok)) && pass 'split-pane refusal reports all 5 blockers and remediation'
fi
[[ $(bound_team w11:t1) == primavera ]] && pass 'busy split-pane refusal kept primavera binding' || fail 'binding mutated on busy refusal'
[[ ! -s $HERDR_LOG ]] && pass 'busy split-pane refusal created no panes' || fail "unexpected herdr calls: $(cat "$HERDR_LOG")"

# Same multi-blocker check via --here (PTY).
if LIST_BODY=$BUSY_LIST python3 "$tmp/ptyrun.py" "$tmp/out" "$ar" orchestrator --here --team core; then
  fail 'busy tab unexpectedly switched (--here)'
else
  out=$(cat "$tmp/out")
  ok=1
  for needle in w11-t1-reviewer w11-t1-orch w11-t1-qa w11-t1-dev w11-t1-pm; do
    grep -q "$needle" <<<"$out" || { fail "missing --here blocker '$needle' in: $out"; ok=0; }
  done
  ((ok)) && pass '--here refusal reports all 5 blockers'
fi
[[ $(bound_team w11:t1) == primavera ]] && pass 'busy --here refusal kept primavera binding' || fail 'binding mutated on --here refusal'

# Clean up w11:t1 blockers for next tests.
rm -f "$here_dir/$(tab_hex w11:p1).json" \
  "$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)/$p_launch.json" \
  "$AGENT_ROLES_STATE_DIR/pending/w11-t1/w11-t1-dev.json" \
  "$AGENT_ROLES_STATE_DIR/replies/w11-t1/w11-t1-pm.json"

# 3b. A call with --wait holds its agent with a reservation in sync/<prefix>/ (not
# in pending/). It blocks the switch like a pending task does.
set_binding w11:t1 primavera
mkdir -p "$AGENT_ROLES_STATE_DIR/sync/w11-t1"
jq -n '{name:"w11-t1-dev", task_id:"t-1", mode:"sync", started_at:"2026-11-27T00:00:00Z"}' \
  >"$AGENT_ROLES_STATE_DIR/sync/w11-t1/w11-t1-dev.t-1.json"
printf '{broken' >"$AGENT_ROLES_STATE_DIR/sync/w11-t1/w11-t1-qa.t-2.json"
: >"$HERDR_LOG"
if LIST_BODY='{"result":{"agents":[]}}' "$ar" orchestrator --team core >"$tmp/out" 2>"$tmp/err"; then
  fail 'a --wait reservation did not block the switch'
else
  err=$(cat "$tmp/err")
  [[ $err == *'waiting task (--wait): w11-t1-dev'* && $err == *'waiting task (unreadable): w11-t1-qa'* && $err == *'agent-role --stop'* ]] &&
    pass 'a sync/ reservation blocks the team switch, readable or not' || fail "sync blocker text: $err"
fi
[[ $(bound_team w11:t1) == primavera && ! -s $HERDR_LOG ]] &&
  pass 'the refusal for a sync/ reservation changes nothing' || fail 'switch side effects with a sync reservation'
rm -f "$AGENT_ROLES_STATE_DIR/sync/w11-t1"/*.json
rmdir "$AGENT_ROLES_STATE_DIR/sync/w11-t1" "$AGENT_ROLES_STATE_DIR/sync" 2>/dev/null || true

# 3c. A reply that a watcher has claimed (claiming/<prefix>/<name>.<task id>.json.<pid>.<wake id>)
# is still being delivered: it blocks the switch like an unread reply does.
set_binding w11:t1 primavera
mkdir -p "$AGENT_ROLES_STATE_DIR/claiming/w11-t1"
jq -n '{name:"w11-t1-dev", status:"done", task_id:"t-1"}' \
  >"$AGENT_ROLES_STATE_DIR/claiming/w11-t1/w11-t1-dev.t-1.json.4242.0b1b7b3c-0000-4000-8000-000000000001"
printf '{broken' >"$AGENT_ROLES_STATE_DIR/claiming/w11-t1/w11-t1-qa.t-2.json.4242.0b1b7b3c-0000-4000-8000-000000000002"
: >"$HERDR_LOG"
if LIST_BODY='{"result":{"agents":[]}}' "$ar" orchestrator --team core >"$tmp/out" 2>"$tmp/err"; then
  fail 'a claimed reply did not block the switch'
else
  err=$(cat "$tmp/err")
  [[ $err == *'reply being delivered: w11-t1-dev'* && $err == *'reply being delivered (unreadable): w11-t1-qa'* && $err == *'agent-role --stop'* ]] &&
    pass 'a claiming/ reply blocks the team switch, readable or not' || fail "claiming blocker text: $err"
fi
[[ $(bound_team w11:t1) == primavera && ! -s $HERDR_LOG ]] &&
  pass 'the refusal for a claimed reply changes nothing' || fail 'switch side effects with a claimed reply'
rm -f "$AGENT_ROLES_STATE_DIR/claiming/w11-t1"/*
rmdir "$AGENT_ROLES_STATE_DIR/claiming/w11-t1" "$AGENT_ROLES_STATE_DIR/claiming" 2>/dev/null || true

# 4. Active agents/tasks in another tab (w11:t2) do NOT block switching w11:t1.
mkdir -p "$AGENT_ROLES_STATE_DIR/pending/w11-t2" "$AGENT_ROLES_STATE_DIR/replies/w11-t2"
jq -n --argjson pid "$p_here" --arg started "$(proc_started "$p_here")" \
  '{name:"w11-t2-orch", pane:"w11:p9", pid:$pid, started:$started, tab:"w11:t2"}' \
  >"$here_dir/$(tab_hex w11:p9).json"
jq -n '{name:"w11-t2-dev"}' >"$AGENT_ROLES_STATE_DIR/pending/w11-t2/w11-t2-dev.json"
jq -n '{name:"w11-t2-pm"}' >"$AGENT_ROLES_STATE_DIR/replies/w11-t2/w11-t2-pm.json"
OTHER_TAB_LIST='{"result":{"agents":[
  {"pane_id":"w11:p9","tab_id":"w11:t2","agent":"pi","name":"w11-t2-orch"}
]}}'
if LIST_BODY=$OTHER_TAB_LIST "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  pass 'active work in another tab does not block switching this tab'
else
  fail "other tab falsely blocked switch: $(cat "$tmp/err")"
fi
[[ $(bound_team w11:t1) == core ]] && pass 'w11:t1 switched while w11:t2 busy' || fail 'w11:t1 did not switch'
rm -f "$AGENTS/w11-t1-orch" "$meta/w11-t1-orch.json"

# 4b. PID reuse: a live PID whose recorded start time does not match is a stale
# guard (recycled PID), not a blocker. It must be discarded, not refuse the switch.
STALE_STARTED='Mon Jan  1 00:00:00 2020'
reset_t1_idle
start_sleeper; p_reused=$last_sleeper
real_started=$(proc_started "$p_reused")
[[ -n $real_started && $real_started != "$STALE_STARTED" ]] &&
  pass 'sleeper has a real start time distinct from the fake one' ||
  fail "sleeper start time unusable: '$real_started'"
kill -0 "$p_reused" 2>/dev/null && pass 'sleeper is live before --here launch' || fail 'sleeper not live before --here launch'
here_guard=$here_dir/$(tab_hex w11:p1).json
jq -n --argjson pid "$p_reused" --arg started "$STALE_STARTED" \
  '{name:"w11-t1-orch", pane:"w11:p1", pid:$pid, started:$started, tab:"w11:t1"}' \
  >"$here_guard"
if python3 "$tmp/ptyrun.py" "$tmp/out" "$ar" orchestrator --here --team core; then
  pass '--here switch ignores live PID with mismatched start time (recycled PID)'
else
  fail "recycled-PID --here guard blocked switch: $(cat "$tmp/out")"
fi
[[ $(bound_team w11:t1) == core ]] && pass 'recycled-PID --here switch updated binding to core' || fail "binding is $(bound_team w11:t1)"
kill -0 "$p_reused" 2>/dev/null && pass 'sleeper still live after --here launch' || fail 'sleeper died during --here launch'
[[ -f $here_guard ]] && jq -e --argjson old "$p_reused" --arg fake "$STALE_STARTED" \
  '(.pid | type) == "number" and .pid != $old and .started != $fake' "$here_guard" >/dev/null 2>&1 &&
  pass 'recycled-PID --here guard replaced by a valid new guard' ||
  fail "recycled-PID --here guard missing or not replaced: $(cat "$here_guard" 2>/dev/null || echo '<missing>')"

reset_t1_idle
kill -0 "$p_reused" 2>/dev/null && pass 'sleeper is live before split-pane launch' || fail 'sleeper not live before split-pane launch'
mkdir -p "$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)"
jq -n --argjson pid "$p_reused" --arg started "$STALE_STARTED" \
  '{name:"w11-t1-qa", role:"qa", team:"primavera", tab:"w11:t1", pid:$pid, started:$started}' \
  >"$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)/$p_reused.json"
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  pass 'split-pane switch ignores live-PID launch marker with mismatched start time'
else
  fail "recycled-PID launch marker blocked switch: $(cat "$tmp/err")"
fi
[[ $(bound_team w11:t1) == core ]] && pass 'recycled-PID launch switch updated binding to core' || fail "binding is $(bound_team w11:t1)"
kill -0 "$p_reused" 2>/dev/null && pass 'sleeper still live after split-pane launch' || fail 'sleeper died during split-pane launch'
[[ ! -e $AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)/$p_reused.json ]] &&
  pass 'recycled-PID launch marker removed' || fail 'recycled-PID launch marker still present'

# 4c. A live --here guard whose start time was recorded in another locale form
# is still live: the switch must refuse and keep the binding. A record in one
# locale must never discard a live guard written in another.
reset_t1_idle
start_sleeper; p_locale=$last_sleeper
here_guard=$here_dir/$(tab_hex w11:p1).json
jq -n --argjson pid "$p_locale" --arg started "$(proc_started_other "$p_locale")" \
  '{name:"w11-t1-orch", pane:"w11:p1", pid:$pid, started:$started, tab:"w11:t1"}' \
  >"$here_guard"
: >"$HERDR_LOG"
if LIST_BODY='{"result":{"agents":[]}}' "$ar" orchestrator --team core >"$tmp/out" 2>"$tmp/err"; then
  fail 'a live --here guard in another locale form did not block the switch'
else
  grep -q 'running --here agent: w11-t1-orch' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'a live --here guard in another locale form blocks the switch' ||
    fail "mixed-locale guard: $(cat "$tmp/err")"
fi
[[ -s $HERDR_LOG ]] && fail "mixed-locale guard created herdr calls: $(cat "$HERDR_LOG")" || true
[[ -f $here_guard ]] && pass 'mixed-locale live guard stays on disk' || fail 'mixed-locale live guard was discarded'
rm -f "$here_guard"

# 5. Fail-closed checks: errors and corrupt/unreadable state refuse and preserve binding.
# Each subtest starts from a fresh idle primavera tab, so a fail-open bug in one
# cannot cascade into the next.
reset_t1_idle
if LIST_FAIL=1 "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'herdr agent list failure allowed switch'
else
  grep -q 'cannot verify running agents' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'herdr agent list failure fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi

reset_t1_idle
NO_TAB_ID='{"result":{"agents":[{"pane_id":"w11:p3","agent":"pi","name":"w11-t1-dev"}]}}'
if LIST_BODY=$NO_TAB_ID "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'missing tab_id in agent list allowed switch'
else
  grep -q 'unexpected agent list' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'missing tab_id in agent list fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi

reset_t1_idle
printf '{broken' >"$meta/broken.json"
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'corrupt metadata allowed switch'
else
  grep -q 'unreadable agent state file' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'corrupt metadata fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi
rm -f "$meta/broken.json"

reset_t1_idle
printf '{broken' >"$here_dir/broken.json"
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'corrupt --here guard allowed switch'
else
  grep -q 'unreadable --here guard' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'corrupt --here guard fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi
rm -f "$here_dir/broken.json"

reset_t1_idle
mkdir -p "$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)"
printf '{broken' >"$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)/broken.json"
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'corrupt launch marker allowed switch'
else
  grep -q 'unreadable launch marker' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'corrupt launch marker fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi
rm -f "$AGENT_ROLES_STATE_DIR/launching/$(tab_hex w11:t1)/broken.json"

reset_t1_idle
mkdir -p "$AGENT_ROLES_STATE_DIR/pending/w11-t1"
printf '{broken' >"$AGENT_ROLES_STATE_DIR/pending/w11-t1/w11-t1-dev.json"
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'corrupt pending task marker allowed switch'
else
  grep -q 'pending task (unreadable)' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'corrupt pending task marker fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi
rm -f "$AGENT_ROLES_STATE_DIR/pending/w11-t1/w11-t1-dev.json"

reset_t1_idle
mkdir -p "$AGENT_ROLES_STATE_DIR/pending/w11-t1"
chmod 000 "$AGENT_ROLES_STATE_DIR/pending/w11-t1"
chmod_paths+=("$AGENT_ROLES_STATE_DIR/pending/w11-t1")
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'unreadable pending dir allowed switch'
else
  grep -q 'unreadable pending tasks directory' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'unreadable pending dir fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi
chmod 755 "$AGENT_ROLES_STATE_DIR/pending/w11-t1"

reset_t1_idle
mkdir -p "$AGENT_ROLES_STATE_DIR/replies/w11-t1"
printf '{bad' >"$AGENT_ROLES_STATE_DIR/replies/w11-t1/w11-t1-dev.json"
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'corrupt unread reply marker allowed switch'
else
  grep -q 'unread reply (unreadable)' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'corrupt unread reply marker fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi
rm -f "$AGENT_ROLES_STATE_DIR/replies/w11-t1/w11-t1-dev.json"

reset_t1_idle
mkdir -p "$AGENT_ROLES_STATE_DIR/replies/w11-t1"
chmod 000 "$AGENT_ROLES_STATE_DIR/replies/w11-t1"
chmod_paths+=("$AGENT_ROLES_STATE_DIR/replies/w11-t1")
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'unreadable replies dir allowed switch'
else
  grep -q 'unreadable replies directory' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'unreadable replies dir fails closed' || fail "unexpected error: $(cat "$tmp/err")"
fi
chmod 755 "$AGENT_ROLES_STATE_DIR/replies/w11-t1"

# 6. Strictness preserved: workers, unknown team, incompatible client.
set_binding w11:t1 primavera
if "$ar" dev --team core >/dev/null 2>"$tmp/err"; then
  fail 'worker launch switched idle tab'
else
  grep -q "bound to team 'primavera', not 'core'" "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'worker launch still refused on idle conflicting tab' || fail "unexpected worker error: $(cat "$tmp/err")"
fi

if "$ar" orchestrator --team nonexistent >/dev/null 2>"$tmp/err"; then
  fail 'unknown team accepted'
else
  grep -q "unknown team 'nonexistent'" "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass 'unknown team fails cleanly without touching binding' || fail "unexpected error: $(cat "$tmp/err")"
fi

set_binding w11:t1 core
if "$ar" orchestrator --team primavera --client claude >/dev/null 2>"$tmp/err"; then
  fail 'non-Anthropic claude orchestrator switched tab'
else
  grep -q 'Claude cannot use' "$tmp/err" && [[ $(bound_team w11:t1) == core ]] &&
    pass 'incompatible client fails before touching binding' || fail "unexpected error: $(cat "$tmp/err")"
fi

# 7. --dry-run and --validate on conflicting tab (idle vs busy).
set_binding w11:t1 primavera
jq -n '{name:"w11-t1-old", role:"dev", tab:"w11:t1", team:"primavera", pane:"w11:p2"}' >"$meta/w11-t1-old.json"
if out=$("$ar" orchestrator --team core --dry-run 2>"$tmp/err"); then
  grep -q "dry-run: would switch tab w11:t1 from team 'primavera' to 'core'" "$tmp/err" &&
    [[ $(bound_team w11:t1) == primavera ]] &&
    [[ -e $meta/w11-t1-old.json ]] &&
    pass '--dry-run reports switch without mutating binding or metadata' ||
    fail "dry-run check failed: err=$(cat "$tmp/err") bound=$(bound_team w11:t1)"
else
  fail "dry-run on idle tab failed: $(cat "$tmp/err")"
fi

if "$ar" orchestrator --team core --validate >/dev/null 2>"$tmp/err"; then
  [[ $(bound_team w11:t1) == primavera && -e $meta/w11-t1-old.json ]] &&
    pass '--validate on idle tab succeeds without mutating binding or metadata' ||
    fail '--validate mutated state'
else
  fail "--validate on idle tab failed: $(cat "$tmp/err")"
fi

if LIST_BODY=$BUSY_LIST "$ar" orchestrator --team core --dry-run >/dev/null 2>"$tmp/err"; then
  fail '--dry-run on busy tab succeeded'
else
  grep -q 'w11-t1-reviewer' "$tmp/err" && [[ $(bound_team w11:t1) == primavera ]] &&
    pass '--dry-run on busy tab fails with blockers and keeps binding' ||
    fail "unexpected busy dry-run error: $(cat "$tmp/err")"
fi
rm -f "$meta/w11-t1-old.json"

# 8. Concurrency race: simultaneous worker launch (primavera) vs orchestrator switch (core).
# Neither order may allow both launches to succeed into mixed teams.
set_binding w11:t1 primavera
rm -f "$AGENTS/w11-t1-dev" "$AGENTS/w11-t1-orch" "$meta/w11-t1-dev.json" "$meta/w11-t1-orch.json"
SPLIT_DELAY=0.4 "$ar" dev >"$tmp/race-dev.out" 2>"$tmp/race-dev.err" &
pid_dev=$!
sleep 0.1
SPLIT_DELAY=0.2 "$ar" orchestrator --team core >"$tmp/race-orch.out" 2>"$tmp/race-orch.err" &
pid_orch=$!
rc_dev=0; wait "$pid_dev" || rc_dev=$?
rc_orch=0; wait "$pid_orch" || rc_orch=$?
if ((rc_dev == 0 && rc_orch == 0)); then
  fail 'concurrency race allowed both primavera worker and core orchestrator switch to succeed'
elif ((rc_dev == 0 && rc_orch != 0)) && [[ $(bound_team w11:t1) == primavera ]] &&
  grep -q 'launch in progress: w11-t1-dev' "$tmp/race-orch.err"; then
  pass 'concurrency race blocked switch during in-flight worker launch'
elif ((rc_orch == 0 && rc_dev != 0)) && [[ $(bound_team w11:t1) == core ]]; then
  pass 'concurrency race blocked worker after switch won lock'
else
  fail "unexpected concurrency outcome: rc_dev=$rc_dev rc_orch=$rc_orch bound=$(bound_team w11:t1) dev_err=$(cat "$tmp/race-dev.err") orch_err=$(cat "$tmp/race-orch.err")"
fi

# 9. Orphaned pending/reply markers (without state file) can be cleared with --stop.
set_binding w11:t1 primavera
rm -f "$AGENTS/w11-t1-orch" "$meta/w11-t1-orch.json" "$meta/w11-t1-orphan.json"
mkdir -p "$AGENT_ROLES_STATE_DIR/pending/w11-t1" "$AGENT_ROLES_STATE_DIR/replies/w11-t1"
jq -n '{name:"w11-t1-orphan", started_at:"2026-11-27T00:00:00Z"}' \
  >"$AGENT_ROLES_STATE_DIR/pending/w11-t1/w11-t1-orphan.json"
jq -n '{name:"w11-t1-orphan", status:"done"}' \
  >"$AGENT_ROLES_STATE_DIR/replies/w11-t1/w11-t1-orphan.json"
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  fail 'orphaned markers did not block switch'
else
  pass 'orphaned markers block switch'
fi
"$ar" --stop w11-t1-orphan >/dev/null
if "$ar" orchestrator --team core >/dev/null 2>"$tmp/err"; then
  [[ $(bound_team w11:t1) == core ]] &&
    pass '--stop cleared orphaned markers and switch succeeded' || fail 'switch did not bind core after --stop'
else
  fail "switch still failed after --stop: $(cat "$tmp/err")"
fi
rm -f "$AGENTS/w11-t1-orch" "$meta/w11-t1-orch.json"

# 10. Reverse concurrency race: orchestrator switch wins lock, concurrent worker is refused.
set_binding w11:t1 primavera
rm -f "$AGENTS/w11-t1-dev" "$AGENTS/w11-t1-orch" "$meta/w11-t1-dev.json" "$meta/w11-t1-orch.json"
SPLIT_DELAY=0.4 "$ar" orchestrator --team core >"$tmp/race2-orch.out" 2>"$tmp/race2-orch.err" &
pid_orch=$!
sleep 0.1
SPLIT_DELAY=0.2 "$ar" dev >"$tmp/race2-dev.out" 2>"$tmp/race2-dev.err" &
pid_dev=$!
rc_orch=0; wait "$pid_orch" || rc_orch=$?
rc_dev=0; wait "$pid_dev" || rc_dev=$?
if ((rc_orch == 0 && rc_dev != 0)) && [[ $(bound_team w11:t1) == core ]]; then
  pass 'reverse concurrency race blocked primavera worker after core switch'
elif ((rc_dev == 0 && rc_orch != 0)) && [[ $(bound_team w11:t1) == primavera ]]; then
  pass 'reverse concurrency race blocked switch when worker won lock'
else
  fail "unexpected reverse race: rc_orch=$rc_orch rc_dev=$rc_dev bound=$(bound_team w11:t1) dev_err=$(cat "$tmp/race2-dev.err") orch_err=$(cat "$tmp/race2-orch.err")"
fi

# 11. TOCTOU: tab looks idle at preflight, becomes busy once the binding lock is
# held. Only bind_team's under-lock recheck can catch it. Deterministic: the stub
# herdr keys off the lock directory, not timing.
reset_t1_idle
: >"$HERDR_LOG"
if HERDR_BUSY_ON_LOCK=1 "$ar" orchestrator --team core >"$tmp/out" 2>"$tmp/err"; then
  fail 'agent appearing under the tab lock did not refuse the switch'
else
  grep -q 'w11-t1-dev' "$tmp/err" &&
    pass 'under-lock recheck refuses switch and reports the running agent' || fail "unexpected error: $(cat "$tmp/err")"
fi
[[ $(bound_team w11:t1) == primavera ]] && pass 'under-lock refusal kept primavera binding' || fail "binding is $(bound_team w11:t1)"
! grep -q 'split' "$HERDR_LOG" && pass 'under-lock refusal split no pane' || fail "herdr calls: $(cat "$HERDR_LOG")"
[[ ! -e $(tab_file w11:t1).lock ]] && pass 'under-lock refusal released the tab lock' || fail 'tab lock leaked'

# 12. Guard staging failure leaves the binding untouched. The mktemp wrapper
# fails only the guard's mktemp (under launching/) and records a hit marker, so
# the test proves staging was reached and works the same as root.
reset_t1_idle
rm -f "$GUARD_MKTEMP_HIT"
: >"$HERDR_LOG"
rc=0; FAIL_GUARD_MKTEMP=1 "$ar" orchestrator --team core >"$tmp/out" 2>"$tmp/err" || rc=$?
((rc != 0)) && pass 'guard staging failure fails the launch' || fail 'launch succeeded despite guard mktemp failure'
[[ -e $GUARD_MKTEMP_HIT ]] &&
  pass 'guard staging was reached (mktemp hit marker)' || fail "guard mktemp never reached: $(cat "$tmp/err")"
[[ $(bound_team w11:t1) == primavera ]] &&
  pass 'guard staging failure did not commit the new binding' || fail "binding is $(bound_team w11:t1)"
leftovers=$(ls -A "$AGENT_ROLES_STATE_DIR/tabs" | grep -v '\.json$' || true)
[[ -z $leftovers ]] &&
  pass 'guard staging failure left no lock or temp binding file' || fail "leftovers in tabs/: $leftovers"
! grep -q 'split' "$HERDR_LOG" && pass 'guard staging failure split no pane' || fail "herdr calls: $(cat "$HERDR_LOG")"

if ((failures)); then
  echo "$failures test(s) failed" >&2
  exit 1
fi
echo 'All team switch tests passed'
