#!/usr/bin/env bash
# The language-file pointer of dev and reviewer: agent-role replaces the
# {{FP_DIR}} token of the role file when it builds the prompt. Dry runs
# against a stub pi: no server or agents are started.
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
{"presets": {"coder": "anthropic/claude-sonnet-5-5", "strong": "anthropic/claude-sonnet-5-5",
  "critic": "anthropic/claude-sonnet-5-5", "budget": "anthropic/claude-sonnet-5-5"}, "pinned": []}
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

ar=$root/agents/bin/agent-role
# prompt_of ARGS...: the prompt file that a dry run gives to the client.
prompt_of() { "$ar" "$@" --dry-run 2>/dev/null | sed -n 's/.*--append-system-prompt\(-file\)\{0,1\} \([^ ]*\).*/\2/p'; }
# fp_path FILE: the path in the pointer line of a prompt. Empty when none.
fp_path() { sed -n 's/^read the language file in `\(.*\)`\.$/\1/p' "$1" | head -n 1; }
has_langs() { local l; for l in rust ruby typescript javascript go java; do [[ -s $1/$l.md ]] || return 1; done; }
phys() { (cd "$1" && pwd -P); }
absolute() { [[ $1 == /* ]]; }
is_fp_dir() { [[ -d $1 && $(cd "$1" && pwd -P) == "$2" ]] && has_langs "$1"; }

real_fp=$(phys "$root/agents")/shared/fp

# 1. The real role files: the pointer has an absolute path to the real dir.
for spec in 'dev' 'dev --chat' 'reviewer' 'reviewer --chat'; do
  # shellcheck disable=SC2086
  p=$(prompt_of $spec)
  d=$(fp_path "$p")
  check "'$spec' prompt has a pointer with an absolute path" absolute "$d"
  check "'$spec' pointer path is the shared/fp dir with the language files" is_fp_dir "$d" "$real_fp"
done

# 2. No prompt of any role keeps a raw token. Only dev and reviewer have the
# pointer line.
for role in dev reviewer pm qa mutant clerk orchestrator; do
  for mode in task chat; do
    args=("$role")
    [[ $mode == task ]] || args+=(--chat)
    [[ $role == orchestrator && $mode == chat ]] && continue
    p=$(prompt_of "${args[@]}")
    check "$role $mode prompt has no raw {{FP_DIR}} token" bash -c '! grep -q "{{FP_DIR}}" "$1"' _ "$p"
    case $role in
      dev | reviewer) check "$role $mode prompt has the pointer line" test -n "$(fp_path "$p")" ;;
      *) check "$role $mode prompt has no pointer line" bash -c '! grep -q "read the language file" "$1"' _ "$p" ;;
    esac
  done
done

# 3. AGENT_ROLES_DIR with a sibling shared/fp: the path points there. A dir
# name with &, backslash and a space comes out unchanged.
mk_alt() { # dir: roles and a shared/fp next to it
  mkdir -p "$1/roles" "$1/shared/fp"
  cp "$root/agents/roles/dev.md" "$root/agents/roles/reviewer.md" "$1/roles/"
  cp "$root/agents/shared/fp/"*.md "$1/shared/fp/"
}
check 'the repo has all the language files' has_langs "$root/agents/shared/fp"
fp_ready=0
has_langs "$root/agents/shared/fp" && fp_ready=1
if ((fp_ready)); then
for name in alt 'a&b\c d&e' '&' '\&' 'x/&/y' '{{FP_DIR}}'; do
  alt=$tmp/$name
  mk_alt "$alt"
  want=$(phys "$alt")/shared/fp
  # Bash 3.2 (macOS /bin/bash) and the bash on the PATH.
  for sh in /bin/bash bash; do
    command -v "$sh" >/dev/null || continue
    out=$(AGENT_ROLES_DIR=$alt/roles "$sh" "$ar" dev --dry-run 2>/dev/null)
    p=$(sed -n 's/.*--append-system-prompt\(-file\)\{0,1\} \([^ ]*\).*/\2/p' <<<"$out")
    got=$(fp_path "$p")
    [[ $got == "$want" ]] &&
      pass "$sh: the pointer path '${name}' comes out unchanged" ||
      fail "$sh: the pointer path '${name}': got '$got', want '$want'"
    if [[ $name == '{{FP_DIR}}' ]]; then
      # The token is in the path itself: one pointer line, so one token, and
      # the replacement does not loop on it.
      check "$sh: a path with the token has it only in the pointer line" \
        test "$(grep -c '{{FP_DIR}}' "$p")" = 1
    else
      check "$sh: '${name}' keeps no raw token" bash -c '! grep -q "{{FP_DIR}}" "$1"' _ "$p"
    fi
  done
done

# A symlinked AGENT_ROLES_DIR: the sibling shared/fp is the one next to the
# link target, as a physical path.
mk_alt "$tmp/real"
mkdir -p "$tmp/elsewhere"
ln -s "$tmp/real/roles" "$tmp/elsewhere/roles-link"
for sh in /bin/bash bash; do
  command -v "$sh" >/dev/null || continue
  err=$tmp/link.err
  out=$(AGENT_ROLES_DIR=$tmp/elsewhere/roles-link "$sh" "$ar" dev --dry-run 2>"$err")
  p=$(sed -n 's/.*--append-system-prompt\(-file\)\{0,1\} \([^ ]*\).*/\2/p' <<<"$out")
  check "$sh: a symlinked AGENT_ROLES_DIR finds the sibling shared/fp" \
    test "$(fp_path "$p")" = "$(phys "$tmp/real")/shared/fp"
  check "$sh: a symlinked AGENT_ROLES_DIR gives no missing note" bash -c '! grep -q missing "$1"' _ "$err"
done

# 4. AGENT_ROLES_DIR without a sibling shared/fp (a synthetic role dir): the
# path falls back to the dir next to agent-role, and the launch works.
mkdir -p "$tmp/synthetic/roles"
cp "$root/agents/roles/dev.md" "$root/agents/roles/reviewer.md" "$tmp/synthetic/roles/"
for role in dev reviewer; do
  p=$(AGENT_ROLES_DIR=$tmp/synthetic/roles prompt_of "$role")
  check "$role: the fallback path is the shared/fp dir next to agent-role" \
    is_fp_dir "$(fp_path "$p")" "$real_fp"
done
fi

# No shared/fp anywhere (not next to the roles, not next to agent-role): a note
# on stderr, the launch goes on, and no raw token stays in the prompt.
mkdir -p "$tmp/nofp"
cp -R "$root/agents" "$tmp/nofp/agents"
rm -rf "$tmp/nofp/agents/shared/fp"
for sh in /bin/bash bash; do
  command -v "$sh" >/dev/null || continue
  out=$(AGENT_ROLES_DIR=$tmp/nofp/agents/roles "$sh" "$tmp/nofp/agents/bin/agent-role" dev --dry-run 2>"$tmp/nofp.err") && rc=0 || rc=$?
  p=$(sed -n 's/.*--append-system-prompt\(-file\)\{0,1\} \([^ ]*\).*/\2/p' <<<"$out")
  check "$sh: without shared/fp the launch goes on" test "$rc" = 0
  check "$sh: without shared/fp there is a note on stderr" \
    grep -q 'agent-role: note: .*shared/fp is missing' "$tmp/nofp.err"
  check "$sh: without shared/fp no raw token stays in the prompt" \
    bash -c '! grep -q "{{FP_DIR}}" "$1"' _ "$p"
done

# 5. A role file without the token gets no pointer (the old role files).
mkdir -p "$tmp/old/roles"
printf '%s\n' '---' 'description: An old dev role file' 'preset: coder' 'tools: read, bash' 'pane: right' '---' '' \
  '# Role: dev' '' 'You are dev. This file has no pointer to a language file.' >"$tmp/old/roles/dev.md"
p=$(AGENT_ROLES_DIR=$tmp/old/roles prompt_of dev)
check 'a role file without the token gets no pointer' bash -c '! grep -q "read the language file" "$1"' _ "$p"
check 'a role file without the token keeps the role text' grep -q '^# Role: dev' "$p"

((failures == 0)) || { echo "$failures fp launch test(s) failed"; exit 1; }
echo "All fp launch tests passed"
