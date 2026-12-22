#!/usr/bin/env bash
# The language files for the functional-style rules (shared/fp/*.md) and the
# language-neutral rules of dev.md and reviewer.md: structure checks only. No
# agent starts.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
fp=$root/agents/shared/fp
roles=$root/agents/roles
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export AGENT_ROLES_STATE_DIR="$tmp/state"
unset AGENT_ROLES_DIR AGENT_ROLES_EXT_DIR AGENT_ROLES_PRESET AGENT_ROLES_LOCK_TRIES \
  AGENT_ROLES_SCAN_PAUSE AGENT_ROLES_ASYNC AGENT_ROLES_ASYNC_MODE AGENT_ROLES_ASYNC_DIR \
  AGENT_ROLES_ASYNC_SESSION AGENT_ROLES_ASYNC_PREFIX AGENT_ROLES_ASYNC_PID AGENT_ROLES_ASYNC_TOKEN

failures=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }
check() { local d=$1; shift; if "$@" >"$tmp/check.out" 2>&1; then pass "$d"; else fail "$d"; cat "$tmp/check.out"; fi; }

langs=(rust ruby typescript javascript go java)
sections=$(printf '%s\n' '## Data' '## Immutability' '## Matching' '## Errors' \
  '## Iteration and recursion' '## Effects (time, randomness, environment)' '## Libraries')

for l in "${langs[@]}"; do
  f=$fp/$l.md
  check "$l.md exists" test -s "$f"
  [[ -s $f ]] || continue
  check "$l.md has no line of 80 columns or more" \
    bash -c '! awk "length >= 80 {f = 1} END {exit !f}" "$1"' _ "$f"
  check "$l.md has at most 55 lines" test "$(wc -l <"$f")" -le 55
  check "$l.md has the seven sections, in order" \
    test "$(grep '^## ' "$f")" = "$sections"
  check "$l.md has one title" test "$(grep -c '^# ' "$f")" = 1
  check "$l.md states the precedence" grep -q '^Precedence: AGENTS.md, then .*code base' "$f"
  check "$l.md names no environment tier" bash -c '! grep -qiE "staging|production" "$1"' _ "$f"
done

# Version gates next to the features that have one.
check 'ruby.md gates Data.define' grep -q 'Data.define.*3\.2' "$fp/ruby.md"
check 'typescript.md gates satisfies never' grep -q 'satisfies never.*4\.9' "$fp/typescript.md"
check 'go.md gates slices and iter' bash -c 'grep -q "1\.21" "$1" && grep -q "1\.23" "$1"' _ "$fp/go.md"
check 'java.md gates record, sealed and switch patterns' \
  bash -c 'grep -q "record.*16" "$1" && grep -q "sealed.*17" "$1" && grep -q "21" "$1"' _ "$fp/java.md"

# Stack-safe patterns: deep non-tail recursion and deep mutual recursion. The
# text is joined first, so a line wrap does not hide a phrase.
flat() { tr '\n' ' ' <"$1" | tr -s ' '; }
has() { flat "$1" | grep -q -- "$2"; }
check 'dev.md names the explicit work stack for deep non-tail recursion' \
  has "$roles/dev.md" 'explicit work stack'
check 'dev.md names a loop over a tagged state value for mutual recursion' \
  has "$roles/dev.md" 'loop over a tagged state value'
check 'dev.md names TailCalls' has "$roles/dev.md" 'scala.util.control.TailCalls'
check 'dev.md names Clojure trampoline' has "$roles/dev.md" 'Clojure `trampoline`'
check 'dev.md names DeepRecursiveFunction' has "$roles/dev.md" 'DeepRecursiveFunction'
check 'dev.md gates DeepRecursiveFunction' has "$roles/dev.md" 'DeepRecursiveFunction.* 1\.7'
check 'dev.md says the checked forms cover self-recursion only' \
  has "$roles/dev.md" 'cover only self-recursion'
check 'dev.md keeps a plain loop first for self tail recursion' \
  has "$roles/dev.md" 'plain loop'
check 'dev.md offers no trampoline for self tail recursion' \
  has "$roles/dev.md" 'not use a trampoline for self tail'

check 'rust.md keeps the work stack in an Iterator' has "$fp/rust.md" 'implements `Iterator`'
check 'rust.md names the callers of that Iterator' has "$fp/rust.md" 'max_by'
check 'rust.md has a Done/More step enum for mutual recursion' \
  has "$fp/rust.md" 'Done(T).*More'
check 'rust.md warns about Box<dyn FnOnce> steps' has "$fp/rust.md" 'Box<dyn FnOnce>'
check 'rust.md keeps the tailcall lines' has "$fp/rust.md" '#\[tailcall\]'
# TypeScript and JavaScript have one file each.
check 'javascript.md gates toSorted' has "$fp/javascript.md" 'toSorted.*Node 20'
for l in typescript javascript; do
  check "$l.md has the shared-mutation rule for promises" \
    has "$fp/$l.md" 'Do not mutate an object or array that several promises share'
done
check 'javascript.md has the result shape' \
  has "$fp/javascript.md" '{ ok: true, value }.*{ ok: false, error }'
check 'javascript.md matches an error by code or instanceof and rethrows' \
  has "$fp/javascript.md" "err?\.code === 'ENOENT'.*instanceof.*[Rr]ethrow"
check 'javascript.md gates the error cause' \
  has "$fp/javascript.md" 'cause: err })` (Node 16\.9+)'
check 'typescript.md has no (types) mark' \
  bash -c '! grep -q "(types)" "$1"' _ "$fp/typescript.md"

# The match form must come after the phrase: the words "type switch",
# "sealed type" and "case/in" are in other sections of these files too.
for pair in 'typescript:switch. on the .kind. field' 'go:type switch.*see Matching' \
  'javascript:switch. on the .kind. field.*default. throws' \
  'java:sealed type.*see Matching' 'ruby:.case./.in..*see Matching'; do
  l=${pair%%:*}
  check "$l.md names mutual recursion" has "$fp/$l.md" 'mutual recursion'
  check "$l.md has the match form after the loop over a tagged state value" \
    has "$fp/$l.md" "loop over a tagged state value.*${pair#*:}"
done

# Neutral rules: dev.md and reviewer.md carry the pointer line. The other
# roles do not.
for r in dev reviewer; do
  check "$r.md has the {{FP_DIR}} pointer" grep -q 'read the language file in `{{FP_DIR}}`' "$roles/$r.md"
done
for r in pm qa mutant clerk; do
  check "$r.md has no pointer" bash -c '! grep -q "FP_DIR" "$1"' _ "$roles/$r.md"
done

# dev.md names a language only in the pointer item and the tail-call item. An
# item is a bullet with its continuation lines.
lang_items=$(awk '
  function flush() { if (item ~ /Rust|Ruby|TypeScript|JavaScript|Java|Go,|Go\.| Go / && item !~ /FP_DIR|tail-call/) print item; item = "" }
  /^$|^- |^#|^[0-9]+\. / { flush() }
  { item = item " " $0 }
  END { flush() }' "$roles/dev.md")
check 'dev.md names languages only in the pointer and tail-call items' test -z "$lang_items"
check 'dev.md has a tail-call item' grep -q 'tail-call' "$roles/dev.md"
check 'dev.md says to use a library only if the code base has it' grep -qi 'only if .*dependency' "$roles/dev.md"
check 'dev.md has the tagged-union rule' grep -qi 'tagged union' "$roles/dev.md"
check 'dev.md has the pattern-matching rule' grep -qi 'pattern matching' "$roles/dev.md"
check 'dev.md has the result-type rule' grep -qi 'result type or result union' "$roles/dev.md"

# reviewer.md: the priority order agrees with the precedence.
idiom=$(grep -n '^[0-9]*\. \*\*Idiomatic code' "$roles/reviewer.md" | cut -d: -f1 || true)
func=$(grep -n '^[0-9]*\. \*\*Functional style' "$roles/reviewer.md" | cut -d: -f1 || true)
check 'reviewer.md lists functional style before idiomatic code' \
  bash -c '[[ -n $1 && -n $2 ]] && (($1 < $2))' _ "$func" "$idiom"
check 'reviewer.md has the tagged-union rule' grep -qi 'tagged union' "$roles/reviewer.md"

((failures == 0)) || { echo "$failures fp language test(s) failed"; exit 1; }
echo "All fp language tests passed"
