#!/usr/bin/env bash
# Tests for agent-role --list-teams (outside and inside Herdr, partial teams,
# warnings, config validation, control-char safety, strict standalone args,
# /bin/bash 3.2 compatibility, and help text).
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ar=$root/agents/bin/agent-role
tmp=$(mktemp -d)
mkdir -p "$tmp/tmp" "$tmp/bin" "$tmp/roles"
export TMPDIR="$tmp/tmp"
cleaned=0
cleanup() {
  ((!cleaned)) || return 0
  cleaned=1
  chmod -R u+rwx "$tmp" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'cleanup; exit 129' HUP
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

export PATH="$tmp/bin:$PATH"
export AGENT_ROLES_CONFIG="$tmp/config.json"
export AGENT_ROLES_DIR="$tmp/roles"
export AGENT_ROLES_STATE_DIR="$tmp/state/agent-roles"
export AGENT_ROLES_PI_DIR="$tmp/pi-agent"
export PI_CODING_AGENT_DIR="$tmp/user-agent"
export XDG_STATE_HOME="$tmp/state"
export XDG_CACHE_HOME="$tmp/cache"
unset AGENT_ROLES_PRESET AGENT_ROLES_EXT_DIR AGENT_ROLES_HERE_TRIES AGENT_ROLES_LOCK_TRIES \
  AGENT_ROLES_SCAN_PAUSE AGENT_ROLES_SWITCH_TRIES AGENT_ROLES_ASYNC AGENT_ROLES_ASYNC_MODE \
  AGENT_ROLES_ASYNC_DIR \
  AGENT_ROLES_ASYNC_SESSION AGENT_ROLES_ASYNC_PREFIX AGENT_ROLES_ASYNC_PID \
  AGENT_ROLES_ASYNC_TOKEN AGENT_ROLE_NAME AGENT_ROLE_PREFIX AGENT_ROLE_MODE \
  AGENT_ROLE_LAUNCH_ID HERDR_ENV HERDR_TAB_ID HERDR_PANE_ID

# Stub herdr that fails if invoked: --list-teams must never call herdr.
cat >"$tmp/bin/herdr" <<'STUB'
#!/usr/bin/env bash
echo "unexpected herdr call: $*" >&2
exit 99
STUB
chmod +x "$tmp/bin/herdr"
ln -s "$ar" "$tmp/bin/agent-role"

failures=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }

run_list() { # captures stdout in $tmp/out, stderr in $tmp/err, sets rc
  rc=0
  "$ar" "$@" >"$tmp/out" 2>"$tmp/err" || rc=$?
}

tab_hex() {
  printf '%s' "$1" | od -An -tx1 | tr -d ' \n'
}

write_base_roles() {
  chmod -R u+rwx "$tmp/roles" 2>/dev/null || true
  rm -rf "$tmp/roles"
  mkdir -p "$tmp/roles"
  printf -- 'Base rules.\n' >"$tmp/roles/_base.md"
  printf -- '---\npreset: coder\npane: right\n---\nDev.\n' >"$tmp/roles/dev.md"
  printf -- '---\npreset: critic\npane: side\n---\nReviewer.\n' >"$tmp/roles/reviewer.md"
}

assert_exact() { # label want_rc
  local label=$1 want_rc=$2 ok=1
  if ((rc != want_rc)); then
    echo "  rc: want $want_rc, got $rc" >&2
    ok=0
  fi
  if ! diff -u "$tmp/expected" "$tmp/out" >&2; then ok=0; fi
  if ! diff -u "$tmp/expected_err" "$tmp/err" >&2; then ok=0; fi
  if ((ok)); then pass "$label"; else fail "$label"; fi
}

# 1. Outside Herdr: preset aliases, direct models, team/role order, alignment,
#    blank line separator, no trailing blank line, and wider role name per team.
write_base_roles
printf -- '---\npreset: coder\npane: side\n---\nAuditor.\n' >"$tmp/roles/security-auditor.md"
cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": {
    "strong": "anthropic/claude-opus-5-5",
    "coder": "anthropic/claude-sonnet-5-5",
    "critic": "openai/gpt-6.1-sol"
  },
  "teams": {
    "core": {
      "dev": "coder",
      "orchestrator": "strong",
      "reviewer": "critic",
      "security-auditor": "openrouter/z-ai/glm-5.3:high"
    },
    "alpha": {
      "reviewer": "openai/gpt-6.1-sol",
      "dev": "anthropic/claude-sonnet-5-5",
      "orchestrator": "google/gemini-4-neon"
    }
  }
}
JSON
cat >"$tmp/expected" <<'OUT'
core
  orchestrator      strong -> anthropic/claude-opus-5-5
  dev               coder -> anthropic/claude-sonnet-5-5
  reviewer          critic -> openai/gpt-6.1-sol
  security-auditor  openrouter/z-ai/glm-5.3:high

alpha
  orchestrator      google/gemini-4-neon
  reviewer          openai/gpt-6.1-sol
  dev               anthropic/claude-sonnet-5-5
  security-auditor  coder -> anthropic/claude-sonnet-5-5 (default)
OUT
: >"$tmp/expected_err"
run_list --list-teams
assert_exact "outside herdr formatting, ordering, alignment, and default worker" 0

# Verify min-12 padding when no role exceeds 12 chars in a team.
write_base_roles
cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": {
    "strong": "anthropic/claude-opus-5-5",
    "coder": "anthropic/claude-sonnet-5-5",
    "critic": "openai/gpt-6.1-sol"
  },
  "teams": {
    "alpha": {
      "orchestrator": "google/gemini-4-neon",
      "dev": "anthropic/claude-sonnet-5-5",
      "reviewer": "openai/gpt-6.1-sol"
    },
    "core": {
      "orchestrator": "strong",
      "dev": "coder",
      "reviewer": "critic"
    }
  }
}
JSON
cat >"$tmp/expected" <<'OUT'
alpha
  orchestrator  google/gemini-4-neon
  dev           anthropic/claude-sonnet-5-5
  reviewer      openai/gpt-6.1-sol

core
  orchestrator  strong -> anthropic/claude-opus-5-5
  dev           coder -> anthropic/claude-sonnet-5-5
  reviewer      critic -> openai/gpt-6.1-sol
OUT
: >"$tmp/expected_err"
run_list --list-teams
assert_exact "12-char minimum column alignment and no trailing blank line" 0

# 2. Active tab detection: inside Herdr, HERDR_TAB_ID without HERDR_ENV,
#    non-matching team warning, unbound, broken symlink, directory, corrupt file.
tab_id="w5:t1"
tab_file="$AGENT_ROLES_STATE_DIR/tabs/$(tab_hex "$tab_id").json"
mkdir -p "${tab_file%/*}"
printf '{"team":"alpha","tab":"%s"}\n' "$tab_id" >"$tab_file"
cat >"$tmp/expected" <<'OUT'
alpha (active)
  orchestrator  google/gemini-4-neon
  dev           anthropic/claude-sonnet-5-5
  reviewer      openai/gpt-6.1-sol

core
  orchestrator  strong -> anthropic/claude-opus-5-5
  dev           coder -> anthropic/claude-sonnet-5-5
  reviewer      critic -> openai/gpt-6.1-sol
OUT
: >"$tmp/expected_err"
rc=0
HERDR_ENV=1 HERDR_TAB_ID="$tab_id" HERDR_PANE_ID="w5:p1" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "bound tab marks matching team (active) without incarnation note" 0

# HERDR_TAB_ID set with HERDR_ENV unset still marks (active).
rc=0
HERDR_TAB_ID="$tab_id" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "HERDR_TAB_ID set with HERDR_ENV unset marks (active)" 0

# Bound tab whose team is missing from config: warns once and still prints teams.
printf '{"team":"other","tab":"%s"}\n' "$tab_id" >"$tab_file"
cat >"$tmp/expected" <<'OUT'
alpha
  orchestrator  google/gemini-4-neon
  dev           anthropic/claude-sonnet-5-5
  reviewer      openai/gpt-6.1-sol

core
  orchestrator  strong -> anthropic/claude-opus-5-5
  dev           coder -> anthropic/claude-sonnet-5-5
  reviewer      critic -> openai/gpt-6.1-sol
OUT
printf "agent-role: warning: active tab team 'other' is not in %s\n" "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
rc=0
HERDR_ENV=1 HERDR_TAB_ID="$tab_id" HERDR_PANE_ID="w5:p1" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "bound tab with missing config team warns and prints teams" 0

# Unbound tab: marks none active, no warning.
rm -f "$tab_file"
: >"$tmp/expected_err"
rc=0
HERDR_ENV=1 HERDR_TAB_ID="$tab_id" HERDR_PANE_ID="w5:p1" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "unbound tab marks none active" 0

# Broken symlink tab binding: treated as unbound (matches select_team), no warning.
ln -s "$tmp/does-not-exist.json" "$tab_file"
: >"$tmp/expected_err"
rc=0
HERDR_ENV=1 HERDR_TAB_ID="$tab_id" HERDR_PANE_ID="w5:p1" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "broken symlink tab binding is treated as unbound" 0
rm -f "$tab_file"

# Directory at tab binding path: warns invalid tab team context and prints teams.
mkdir -p "$tab_file"
printf "agent-role: warning: invalid tab team context: %s\n" "$tab_file" >"$tmp/expected_err"
rc=0
HERDR_ENV=1 HERDR_TAB_ID="$tab_id" HERDR_PANE_ID="w5:p1" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "directory tab binding warns invalid tab team context" 0
rmdir "$tab_file"

# Corrupt tab binding file: warns on stderr and still prints teams.
printf '{corrupt\n' >"$tab_file"
printf "agent-role: warning: invalid tab team context: %s\n" "$tab_file" >"$tmp/expected_err"
rc=0
HERDR_ENV=1 HERDR_TAB_ID="$tab_id" HERDR_PANE_ID="w5:p1" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "corrupt tab binding warns and prints teams" 0
rm -f "$tab_file"

# 3. Partial teams: default roles warned ONCE across multiple teams, including
#    missing frontmatter preset, missing preset alias, and unreadable role file.
write_base_roles
printf -- '---\npreset: google/gemini-4-neon\npane: side\n---\nQA.\n' >"$tmp/roles/qa.md"
printf -- '---\npreset: missing-def\npane: side\n---\nMissing preset.\n' >"$tmp/roles/miss.md"
printf -- '---\npreset: coder\npane: side\n---\nSecret.\n' >"$tmp/roles/secret.md"
printf -- '---\npane: side\n---\nNo preset.\n' >"$tmp/roles/zzz.md"
chmod 000 "$tmp/roles/secret.md"
cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": {
    "strong": "anthropic/claude-opus-5-5",
    "coder": "anthropic/claude-sonnet-5-5",
    "critic": "openai/gpt-6.1-sol"
  },
  "teams": {
    "partial1": {
      "orchestrator": "strong",
      "reviewer": "critic"
    },
    "partial2": {
      "orchestrator": "critic",
      "reviewer": "strong"
    }
  }
}
JSON
cat >"$tmp/expected" <<'OUT'
partial1
  orchestrator  strong -> anthropic/claude-opus-5-5
  reviewer      critic -> openai/gpt-6.1-sol
  dev           coder -> anthropic/claude-sonnet-5-5 (default)
  miss          missing-def (missing preset) (default)
  qa            google/gemini-4-neon (default)
  secret        (unreadable) (default)
  zzz           (no preset) (default)

partial2
  orchestrator  critic -> openai/gpt-6.1-sol
  reviewer      strong -> anthropic/claude-opus-5-5
  dev           coder -> anthropic/claude-sonnet-5-5 (default)
  miss          missing-def (missing preset) (default)
  qa            google/gemini-4-neon (default)
  secret        (unreadable) (default)
  zzz           (no preset) (default)
OUT
cat >"$tmp/expected_err" <<ERR
agent-role: warning: role 'miss': preset 'missing-def' is not in $AGENT_ROLES_CONFIG
agent-role: warning: unreadable role file: $tmp/roles/secret.md
agent-role: warning: role 'zzz' has no preset in $tmp/roles/zzz.md
ERR
run_list --list-teams
assert_exact "partial teams warn once across teams for missing/unreadable defaults" 0
chmod 644 "$tmp/roles/secret.md"

# 4. Empty roles directory (only _base.md, and truly empty dir).
rm -f "$tmp/roles"/*.md
printf -- 'Base rules.\n' >"$tmp/roles/_base.md"
cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": { "strong": "anthropic/claude-opus-5-5" },
  "teams": { "solo": { "orchestrator": "strong" } }
}
JSON
cat >"$tmp/expected" <<'OUT'
solo
  orchestrator  strong -> anthropic/claude-opus-5-5
OUT
: >"$tmp/expected_err"
run_list --list-teams
assert_exact "roles dir with only _base.md succeeds cleanly" 0

rm -f "$tmp/roles"/*.md
run_list --list-teams
assert_exact "completely empty roles dir succeeds cleanly" 0

# 5. Absent, null, and empty .teams exit 0 with empty stdout and stderr when unbound,
#    and still warn on stale or corrupt tab binding when bound.
write_base_roles
: >"$tmp/expected"
: >"$tmp/expected_err"
for case_name in absent null empty; do
  case $case_name in
    absent) printf '{"presets":{"coder":"anthropic/claude-sonnet-5-5"}}\n' >"$AGENT_ROLES_CONFIG" ;;
    null)   printf '{"presets":{},"teams":null}\n' >"$AGENT_ROLES_CONFIG" ;;
    empty)  printf '{"presets":{},"teams":{}}\n' >"$AGENT_ROLES_CONFIG" ;;
  esac
  run_list --list-teams
  assert_exact ".teams $case_name prints nothing and exits 0" 0
done

printf '{"presets":{},"teams":{}}\n' >"$AGENT_ROLES_CONFIG"
printf '{"team":"alpha","tab":"%s"}\n' "$tab_id" >"$tab_file"
: >"$tmp/expected"
printf "agent-role: warning: active tab team 'alpha' is not in %s\n" "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
rc=0
HERDR_TAB_ID="$tab_id" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "bound tab warns on stale team even when .teams is {}" 0

printf '{corrupt\n' >"$tab_file"
printf "agent-role: warning: invalid tab team context: %s\n" "$tab_file" >"$tmp/expected_err"
rc=0
HERDR_TAB_ID="$tab_id" "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
assert_exact "corrupt tab binding warns even when .teams is {}" 0
rm -f "$tab_file"

# 6. Fatal config errors exit non-zero with exact stderr and no stdout.
: >"$tmp/expected"
rm -f "$AGENT_ROLES_CONFIG"
printf 'agent-role: no config: %s (run agents/install.sh)\n' "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "missing config fails with clear stderr" 1

printf '{"teams":{}}\n' >"$AGENT_ROLES_CONFIG"
chmod 000 "$AGENT_ROLES_CONFIG"
printf 'agent-role: unreadable config: %s\n' "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "unreadable config fails with clear stderr" 1
chmod 644 "$AGENT_ROLES_CONFIG"

printf '{bad json\n' >"$AGENT_ROLES_CONFIG"
run_list --list-teams
if ((rc == 1)) && [[ ! -s $tmp/out ]] &&
  grep -q "parse error" "$tmp/err" &&
  grep -qx "agent-role: invalid config: $AGENT_ROLES_CONFIG" "$tmp/err"; then
  pass "invalid JSON config keeps jq stderr and dies with invalid config"
else
  fail "invalid JSON config (rc=$rc)"
  cat "$tmp/err" >&2
fi

printf '[]\n' >"$AGENT_ROLES_CONFIG"
printf 'agent-role: invalid config: %s\n' "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "non-object config fails with clear stderr" 1

: >"$AGENT_ROLES_CONFIG"
printf 'agent-role: invalid config: %s\n' "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "empty config file fails with clear stderr" 1

printf '{"teams":[]}\n' >"$AGENT_ROLES_CONFIG"
printf 'agent-role: invalid teams in %s\n' "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "non-object .teams fails with clear stderr" 1

printf '{"teams":{"ok":{"orchestrator":"a/b"},"bad":"oops"}}\n' >"$AGENT_ROLES_CONFIG"
printf "agent-role: malformed team 'bad' in %s\n" "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "non-object team value fails before printing" 1

printf '{"teams":{"ok":{"orchestrator":"a/b"},"bad\\nname":{"orchestrator":"a/b"}}}\n' >"$AGENT_ROLES_CONFIG"
printf 'agent-role: malformed team name in %s\n' "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "team name with newline fails before printing" 1

printf '{"teams":{"":{"orchestrator":"a/b"}}}\n' >"$AGENT_ROLES_CONFIG"
printf 'agent-role: malformed team name in %s\n' "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "empty team name fails before printing" 1

# 7. Non-fatal assignment warnings: missing orchestrator, invalid orchestrator,
#    missing preset, missing role file, invalid role keys, malformed/empty/non-string
#    values, and control characters in role keys, direct models, and preset targets.
write_base_roles
cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": {
    "coder": "anthropic/claude-sonnet-5-5",
    "broken": "no-slash-here",
    "ctrlpreset": "anthropic/claude\nevil"
  },
  "teams": {
    "issues": {
      "dev": "no-such-preset",
      "reviewer": "broken",
      "ghost": "coder",
      "badmodel": "anthropic/claude bad",
      "emptyval": "",
      "numval": 42
    },
    "badkeys": {
      "orchestrator": "anthropic/bad model",
      "./dev": "coder",
      "dev.v2": "coder",
      "dev\nevil": "coder",
      "dev\n": "coder",
      "reviewer": "anthropic/claude\nevil"
    },
    "badorch": {
      "orchestrator": 123,
      "dev": "ctrlpreset",
      "reviewer": "coder"
    }
  }
}
JSON
cat >"$tmp/expected" <<'OUT'
issues
  orchestrator  (missing)
  dev           no-such-preset (missing preset)
  reviewer      broken (missing preset)
  ghost         coder -> anthropic/claude-sonnet-5-5 (no role file)
  badmodel      anthropic/claude bad (invalid) (no role file)
  emptyval      (invalid) (no role file)
  numval        (invalid) (no role file)

badkeys
  orchestrator  anthropic/bad model (invalid)
  ./dev         (invalid role name)
  dev.v2        (invalid role name)
  "dev\nevil"   (invalid role name)
  "dev\n"       (invalid role name)
  reviewer      "anthropic/claude\nevil" (invalid)
  dev           coder -> anthropic/claude-sonnet-5-5 (default)

badorch
  orchestrator  (invalid)
  dev           ctrlpreset (missing preset)
  reviewer      coder -> anthropic/claude-sonnet-5-5
OUT
cat >"$tmp/expected_err" <<ERR
agent-role: warning: team 'issues' has no orchestrator assignment
agent-role: warning: team 'issues': preset 'no-such-preset' for 'dev' is not in $AGENT_ROLES_CONFIG
agent-role: warning: team 'issues': preset 'broken' for 'reviewer' is not in $AGENT_ROLES_CONFIG
agent-role: warning: team 'issues': no role file for 'ghost'
agent-role: warning: team 'issues': invalid model assignment 'anthropic/claude bad' for 'badmodel'
agent-role: warning: team 'issues': no role file for 'badmodel'
agent-role: warning: team 'issues': invalid assignment for 'emptyval'
agent-role: warning: team 'issues': no role file for 'emptyval'
agent-role: warning: team 'issues': invalid assignment for 'numval'
agent-role: warning: team 'issues': no role file for 'numval'
agent-role: warning: team 'badkeys': invalid model assignment 'anthropic/bad model' for 'orchestrator'
agent-role: warning: team 'badkeys': invalid role name './dev'
agent-role: warning: team 'badkeys': invalid role name 'dev.v2'
agent-role: warning: team 'badkeys': invalid role name '"dev\nevil"'
agent-role: warning: team 'badkeys': invalid role name '"dev\n"'
agent-role: warning: team 'badkeys': invalid model assignment '"anthropic/claude\nevil"' for 'reviewer'
agent-role: warning: team 'badorch': invalid assignment for 'orchestrator'
agent-role: warning: team 'badorch': preset 'ctrlpreset' for 'dev' is not in $AGENT_ROLES_CONFIG
ERR
run_list --list-teams
assert_exact "non-fatal warnings, invalid role keys, bad orchestrator, and control-char safety" 0

# Default role file whose preset: line contains a control character (CRLF).
write_base_roles
printf -- '---\npreset: strong\r\n---\nCRLF preset.\n' >"$tmp/roles/crlf.md"
cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": {
    "strong": "anthropic/claude-opus-5-5",
    "coder": "anthropic/claude-sonnet-5-5",
    "critic": "openai/gpt-6.1-sol"
  },
  "teams": {
    "t1": {
      "orchestrator": "strong",
      "dev": "coder",
      "reviewer": "critic"
    }
  }
}
JSON
cat >"$tmp/expected" <<'OUT'
t1
  orchestrator  strong -> anthropic/claude-opus-5-5
  dev           coder -> anthropic/claude-sonnet-5-5
  reviewer      critic -> openai/gpt-6.1-sol
  crlf          "strong\r" (missing preset) (default)
OUT
printf 'agent-role: warning: role '\''crlf'\'': preset '\''"strong\\r"'\'' is not in %s\n' "$AGENT_ROLES_CONFIG" >"$tmp/expected_err"
run_list --list-teams
assert_exact "default role frontmatter preset with control char stays single-line" 0

# 8. Extra arguments before or after --list-teams exit non-zero with exact stderr.
printf '{"presets":{},"teams":{}}\n' >"$AGENT_ROLES_CONFIG"
: >"$tmp/expected"
printf 'agent-role: --list-teams takes no arguments\n' >"$tmp/expected_err"
for bad_case in \
  "--list-teams extra" \
  "dev --list-teams" \
  "--chat --list-teams" \
  "--team core --list-teams" \
  "--list-teams --chat" \
  "--list-teams --help"; do
  # shellcheck disable=SC2086
  run_list $bad_case
  assert_exact "rejects extra args: $bad_case" 1
done

# 9. Explicit /bin/bash (macOS Bash 3.2) tests: clean, warnings, and empty roles.
if [[ -x /bin/bash ]]; then
  write_base_roles
  cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": { "strong": "anthropic/claude-opus-5-5", "coder": "anthropic/claude-sonnet-5-5", "critic": "openai/gpt-6.1-sol" },
  "teams": { "core": { "orchestrator": "strong" } }
}
JSON
  cat >"$tmp/expected" <<'OUT'
core
  orchestrator  strong -> anthropic/claude-opus-5-5
  dev           coder -> anthropic/claude-sonnet-5-5 (default)
  reviewer      critic -> openai/gpt-6.1-sol (default)
OUT
  : >"$tmp/expected_err"
  rc=0
  /bin/bash "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
  assert_exact "/bin/bash runs --list-teams cleanly" 0

  # Warning case under /bin/bash: trailing-newline role key, missing preset, CRLF default.
  printf -- '---\npreset: strong\r\n---\nCRLF.\n' >"$tmp/roles/crlf.md"
  cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": { "strong": "anthropic/claude-opus-5-5", "coder": "anthropic/claude-sonnet-5-5", "critic": "openai/gpt-6.1-sol" },
  "teams": {
    "warn": {
      "orchestrator": "strong",
      "dev\n": "coder",
      "reviewer": "missing"
    }
  }
}
JSON
  cat >"$tmp/expected" <<'OUT'
warn
  orchestrator  strong -> anthropic/claude-opus-5-5
  "dev\n"       (invalid role name)
  reviewer      missing (missing preset)
  crlf          "strong\r" (missing preset) (default)
  dev           coder -> anthropic/claude-sonnet-5-5 (default)
OUT
  cat >"$tmp/expected_err" <<ERR
agent-role: warning: team 'warn': invalid role name '"dev\n"'
agent-role: warning: team 'warn': preset 'missing' for 'reviewer' is not in $AGENT_ROLES_CONFIG
agent-role: warning: role 'crlf': preset '"strong\r"' is not in $AGENT_ROLES_CONFIG
ERR
  rc=0
  /bin/bash "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
  assert_exact "/bin/bash handles warnings and control chars cleanly" 0

  # Empty roles dir under /bin/bash (set -u array guard).
  rm -f "$tmp/roles"/*.md
  cat >"$AGENT_ROLES_CONFIG" <<'JSON'
{
  "presets": { "strong": "anthropic/claude-opus-5-5" },
  "teams": { "solo": { "orchestrator": "strong" } }
}
JSON
  cat >"$tmp/expected" <<'OUT'
solo
  orchestrator  strong -> anthropic/claude-opus-5-5
OUT
  : >"$tmp/expected_err"
  rc=0
  /bin/bash "$ar" --list-teams >"$tmp/out" 2>"$tmp/err" || rc=$?
  assert_exact "/bin/bash handles empty roles dir cleanly" 0
fi

# 10. Help checks: agent-role --help, hw --help, ht --help.
run_list --help
if ((rc == 0)) && grep -q -- "--list-teams" "$tmp/out" && [[ ! -s $tmp/err ]]; then
  pass "agent-role --help mentions --list-teams"
else
  fail "agent-role --help missing --list-teams"
fi

helper() { zsh -f -c 'source "$1"; shift; "$@"' _ "$root/terminals/herdr/herdr.zsh" "$@"; }
for h in hw ht; do
  if helper "$h" --help | grep -q "agent-role --list-teams"; then
    pass "$h --help mentions agent-role --list-teams"
  else
    fail "$h --help missing agent-role --list-teams"
  fi
done

((failures == 0)) || { echo "$failures list-teams tests failed"; exit 1; }
echo "All list-teams tests passed"
