#!/usr/bin/env bash
# Exercise hw/ht with a stub herdr; never contact a server or start agents.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
export PATH="$tmp/bin:$PATH" XDG_CACHE_HOME="$tmp/cache"
export HERDR_ENV=1 HERDR_WORKSPACE_ID=wT HW_ORCHESTRATOR=pi HW_MODEL=
export HERDR_LOG="$tmp/herdr.log" START_FAIL=0

cat >"$tmp/bin/herdr" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'status server') echo 'status: running' ;;
  'workspace create' | 'tab create')
    printf '%s\n' "$*" >>"$HERDR_LOG.create"
    echo '{"result":{"root_pane":{"tab_id":"wT:t2","pane_id":"wT:p1"}}}' ;;
  'tab rename')
    shift 2; printf 'tab-rename %s\n' "$*" >>"$HERDR_LOG"
    [[ ${TAB_RENAME_FAIL:-0} != 1 ]] || exit 1 ;;
  'pane split') echo '{"result":{"pane":{"pane_id":"wT:p1J"}}}' ;;
  'pane run') printf 'run %s %s\n' "$3" "$4" >>"$HERDR_LOG" ;;
  'agent start')
    printf 'start %s %s\n' "$3" "$7" >>"$HERDR_LOG"
    printf '%s\n' "$*" >>"$HERDR_LOG.args"
    if [[ $START_FAIL == 1 ]]; then
      echo '{"error":{"code":"test_failure"}}'; exit 1
    fi
    echo '{"result":{}}' ;;
  'pane rename') printf 'rename %s %s\n' "$3" "$4" >>"$HERDR_LOG" ;;
  *) echo "Unexpected herdr call: $*" >&2; exit 1 ;;
esac
STUB
cat >"$tmp/bin/agent-role" <<'STUB'
#!/usr/bin/env bash
[[ $* == --init-fresh-tab ]] || { echo "Unexpected agent-role: $*" >&2; exit 1; }
printf '%s\n' "$HERDR_TAB_ID" >>"$HERDR_LOG.init"
printf 'init %s\n' "$HERDR_TAB_ID" >>"$HERDR_LOG"
STUB
chmod +x "$tmp/bin/herdr" "$tmp/bin/agent-role"

failures=0
for helper in hw ht; do
  : >"$HERDR_LOG" >"$HERDR_LOG.create"
  # The fresh-tab init comes first, then (hw only) the tab is named before
  # any pane or agent. ht passes --label to tab create instead.
  echo 'init wT:t2' >"$tmp/expected"
  [[ $helper != hw ]] || echo 'tab-rename wT:t2 main' >>"$tmp/expected"
  cat >>"$tmp/expected" <<'EXPECTED'
run wT:p1 nvim
start wt-t2-orch wT:p1J
rename wT:p1J wT:p1J · wt-t2-orch
EXPECTED
  if zsh -f -c 'source "$1"; "$2" "$3"' _ \
    "$root/terminals/herdr/herdr.zsh" "$helper" "$tmp" &&
    diff -u "$tmp/expected" "$HERDR_LOG"; then
    echo "PASS: $helper inits the tab, names it, and labels only the orchestrator after start"
  else
    echo "FAIL: $helper orchestrator label"
    failures=$((failures + 1))
  fi
done

# The tab or workspace is created with the directory name as its label.
for helper in hw ht; do
  : >"$HERDR_LOG" >"$HERDR_LOG.create"
  zsh -f -c 'source "$1"; "$2" "$3" "$4"' _ \
    "$root/terminals/herdr/herdr.zsh" "$helper" "$tmp" mylabel >/dev/null
  if grep -q -- '--label mylabel' "$HERDR_LOG.create"; then
    echo "PASS: $helper passes --label to the create call"
  else
    echo "FAIL: $helper create call has no --label"; cat "$HERDR_LOG.create"
    failures=$((failures + 1))
  fi
  if [[ $helper == ht ]] && grep -q '^tab-rename' "$HERDR_LOG"; then
    echo 'FAIL: ht called tab rename'
    failures=$((failures + 1))
  fi
done

# A Pi orchestrator loads the orch-wake extension. A Claude Code one does not.
: >"$HERDR_LOG.args"
zsh -f -c 'source "$1"; hw "$2"' _ "$root/terminals/herdr/herdr.zsh" "$tmp" >/dev/null
if grep -q -- "-e .*agents/pi/extensions/orch-wake.ts" "$HERDR_LOG.args"; then
  echo 'PASS: a Pi orchestrator loads orch-wake.ts'
else
  echo 'FAIL: a Pi orchestrator does not load orch-wake.ts'; cat "$HERDR_LOG.args"
  failures=$((failures + 1))
fi
: >"$HERDR_LOG.args"
zsh -f -c 'source "$1"; hw -o claude "$2"' _ "$root/terminals/herdr/herdr.zsh" "$tmp" >/dev/null
if grep -q orch-wake "$HERDR_LOG.args"; then
  echo 'FAIL: a Claude Code orchestrator loads orch-wake.ts'
  failures=$((failures + 1))
else
  echo 'PASS: a Claude Code orchestrator does not load orch-wake.ts'
fi

# A failed tab rename only warns: hw still inits the tab and starts the layout.
: >"$HERDR_LOG"
cat >"$tmp/expected" <<'EXPECTED'
init wT:t2
tab-rename wT:t2 main
run wT:p1 nvim
start wt-t2-orch wT:p1J
rename wT:p1J wT:p1J · wt-t2-orch
EXPECTED
if TAB_RENAME_FAIL=1 zsh -f -c 'source "$1"; hw "$2"' _ \
  "$root/terminals/herdr/herdr.zsh" "$tmp" >"$tmp/out" 2>"$tmp/err" &&
  grep -qx 'hw: warning: could not rename tab wT:t2' "$tmp/err" &&
  diff -u "$tmp/expected" "$HERDR_LOG"; then
  echo 'PASS: failed tab rename warns and hw finishes the layout'
else
  echo 'FAIL: failed tab rename must warn, not abort'; cat "$tmp/err" "$HERDR_LOG"
  failures=$((failures + 1))
fi

# The plain hw/ht orchestrator gets the commit rules after the writing style,
# and a Pi one loads the commit-guard extension.
prompt=$XDG_CACHE_HOME/agent-roles/orchestrator.md
: >"$HERDR_LOG.args"
zsh -f -c 'source "$1"; hw "$2"' _ "$root/terminals/herdr/herdr.zsh" "$tmp" >/dev/null
style_line=$(grep -n -m1 '^# Writing style: ASD-STE100' "$prompt" | cut -d: -f1 || true)
commits_line=$(grep -n -m1 '^# Commit messages' "$prompt" | cut -d: -f1 || true)
if [[ -n $style_line && -n $commits_line ]] && ((style_line < commits_line)); then
  echo 'PASS: the hw orchestrator prompt has the commit rules after the writing style'
else
  echo 'FAIL: the hw orchestrator prompt lacks the commit rules after the writing style'
  failures=$((failures + 1))
fi
if grep -q -- "-e .*agents/pi/extensions/commit-guard.ts" "$HERDR_LOG.args"; then
  echo 'PASS: a Pi orchestrator loads commit-guard.ts'
else
  echo 'FAIL: a Pi orchestrator does not load commit-guard.ts'; cat "$HERDR_LOG.args"
  failures=$((failures + 1))
fi
: >"$HERDR_LOG.args"
zsh -f -c 'source "$1"; hw -o claude "$2"' _ "$root/terminals/herdr/herdr.zsh" "$tmp" >/dev/null
if grep -q commit-guard "$HERDR_LOG.args"; then
  echo 'FAIL: a Claude Code orchestrator loads commit-guard.ts'
  failures=$((failures + 1))
else
  echo 'PASS: a Claude Code orchestrator does not load commit-guard.ts'
fi
if grep -q '^# Commit messages' "$prompt"; then
  echo 'PASS: the Claude Code orchestrator prompt has the commit rules'
else
  echo 'FAIL: the Claude Code orchestrator prompt lacks the commit rules'
  failures=$((failures + 1))
fi

# A copy of the repo without COMMITS.md and commit-guard.ts: a note on stderr
# for each, and hw goes on.
copy=$tmp/copy
mkdir -p "$copy/terminals/herdr"
cp -R "$root/agents" "$copy/agents"
cp "$root/terminals/herdr/herdr.zsh" "$copy/terminals/herdr/"
rm -f "$copy/agents/shared/COMMITS.md" "$copy/agents/pi/extensions/commit-guard.ts"
: >"$HERDR_LOG.args"
if zsh -f -c 'source "$1"; hw "$2"' _ "$copy/terminals/herdr/herdr.zsh" "$tmp" >/dev/null 2>"$tmp/err" &&
  grep -q 'hw: note: .*COMMITS.md is missing' "$tmp/err" &&
  grep -q 'hw: note: .*commit-guard.ts is missing' "$tmp/err" &&
  ! grep -q commit-guard "$HERDR_LOG.args"; then
  echo 'PASS: hw notes a missing COMMITS.md and commit-guard.ts, and goes on'
else
  echo 'FAIL: hw must note a missing COMMITS.md and commit-guard.ts, and go on'; cat "$tmp/err"
  failures=$((failures + 1))
fi

export START_FAIL=1
: >"$HERDR_LOG"
if zsh -f -c 'source "$1"; ht "$2"' _ \
  "$root/terminals/herdr/herdr.zsh" "$tmp" >"$tmp/out" 2>"$tmp/err"; then
  echo 'FAIL: ht accepted a failed agent start'
  failures=$((failures + 1))
elif grep -q '^rename ' "$HERDR_LOG"; then
  echo 'FAIL: ht renamed a pane after failed agent start'
  failures=$((failures + 1))
else
  echo 'PASS: failed start does not rename a pane'
fi

((failures == 0))
echo 'All orchestrator pane label tests passed'
