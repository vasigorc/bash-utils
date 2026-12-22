#!/usr/bin/env bash
# agents/install.sh links: orch-wake.ts goes into the Pi extensions dir, a
# foreign link is backed up and never deleted, and --uninstall removes only
# our own links. A temporary HOME and install dir; the real HOME is not used.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
install=$root/agents/install.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
command -v rsync >/dev/null || { echo "SKIP: rsync is not installed"; exit 0; }

mkdir -p "$tmp/bin" "$tmp/home/.pi/agent" "$tmp/foreign"
# No herdr integration check against a real herdr.
printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp/bin/herdr"
chmod +x "$tmp/bin/herdr"
export PATH="$tmp/bin:$PATH" HOME="$tmp/home"
export AGENT_ROLES_HOME="$tmp/share" XDG_CONFIG_HOME="$tmp/config" ZSH_CUSTOM="$tmp/no-zsh"
export AGENT_ROLES_OVERLAY="$tmp/no-overlay"
unset XDG_DATA_HOME

dst=$HOME/.pi/agent/extensions/orch-wake.ts
src=$AGENT_ROLES_HOME/agents/pi/extensions/orch-wake.ts
handoff_dst=$HOME/.pi/agent/extensions/handoff.ts
handoff_src=$AGENT_ROLES_HOME/agents/pi/extensions/handoff.ts

failures=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }

out=$(bash "$install" 2>&1) || fail "install failed: $out"
[[ -L $dst && $(readlink "$dst") == "$src" && -f $dst ]] &&
  pass 'install links orch-wake.ts into ~/.pi/agent/extensions' || fail "no orch-wake link: $out"
[[ -L $handoff_dst && $(readlink "$handoff_dst") == "$handoff_src" && -f $handoff_dst ]] &&
  pass 'install links handoff.ts into ~/.pi/agent/extensions' || fail "no handoff link: $out"
missing_fp=""
for l in rust ruby typescript javascript go java; do
  [[ -s $AGENT_ROLES_HOME/agents/shared/fp/$l.md ]] || missing_fp+=" $l.md"
done
[[ -z $missing_fp ]] && pass 'the installed copy has shared/fp/*.md' || fail "missing in the copy:$missing_fp"
[[ -L $HOME/.local/bin/agent-role && -L $HOME/.pi/agent/skills/orchestrate ]] &&
  pass 'install still links agent-role and the skill' || fail 'other links missing'

out=$(bash "$install" 2>&1)
[[ $out == *"ok       $dst"* ]] && pass 'a second install leaves the link as it is' || fail "second install: $out"

# A link at exactly the managed target of the repo (an older install) is ours:
# relink, no backup.
ln -sfn "$root/agents/pi/extensions/orch-wake.ts" "$dst"
out=$(bash "$install" 2>&1)
[[ $(readlink "$dst") == "$src" && -z $(ls "$(dirname "$dst")" | grep '\.bak\.' || true) ]] &&
  pass 'a link to the managed target in the repo is replaced, with no backup' || fail "own relink: $out"

# Any other link is foreign, also one that only starts with the install dir or
# the repo path: it is kept as a backup.
for foreign_target in "$AGENT_ROLES_HOME/../unrelated.ts" "$AGENT_ROLES_HOME/agents/pi/extensions/old-name.ts" \
  "$root/agents/README.md" "$root/agents/pi/extensions/role-reply.ts"; do
  rm -f "$(dirname "$dst")"/orch-wake.ts.bak.*
  ln -sfn "$foreign_target" "$dst"
  out=$(bash "$install" 2>&1)
  backups=("$(dirname "$dst")"/orch-wake.ts.bak.*)
  [[ $(readlink "$dst") == "$src" && ${#backups[@]} == 1 && -L ${backups[0]} &&
    $(readlink "${backups[0]}") == "$foreign_target" ]] &&
    pass "a link to ${foreign_target#"$tmp"/} is foreign and backed up" || fail "foreign $foreign_target: $out"
  [[ -f $root/agents/README.md && -f $root/agents/pi/extensions/role-reply.ts ]] || fail 'a repo file was touched'
done
rm -f "$(dirname "$dst")"/orch-wake.ts.bak.*

# A link that points elsewhere is not ours: keep it as a backup.
echo foreign >"$tmp/foreign/orch-wake.ts"
ln -sfn "$tmp/foreign/orch-wake.ts" "$dst"
out=$(bash "$install" 2>&1)
backups=("$(dirname "$dst")"/orch-wake.ts.bak.*)
[[ $(readlink "$dst") == "$src" && ${#backups[@]} == 1 && -L ${backups[0]} &&
  $(readlink "${backups[0]}") == "$tmp/foreign/orch-wake.ts" && $(cat "$tmp/foreign/orch-wake.ts") == foreign ]] &&
  pass 'a foreign link is backed up, not deleted' || fail "foreign link: $out ${backups[*]}"
[[ $out == *backup* ]] && pass 'the backup is reported' || fail "no backup line: $out"

# A dangling foreign link is kept too.
rm -f "$dst" "${backups[@]}"
ln -s "$tmp/foreign/gone.ts" "$dst"
out=$(bash "$install" 2>&1)
backups=("$(dirname "$dst")"/orch-wake.ts.bak.*)
[[ $(readlink "$dst") == "$src" && ${#backups[@]} == 1 && -L ${backups[0]} ]] &&
  pass 'a dangling foreign link is backed up' || fail "dangling link: $out"

# A real file in the way is backed up (as before).
rm -f "$dst" "${backups[@]}"
echo mine >"$dst"
out=$(bash "$install" 2>&1)
backups=("$(dirname "$dst")"/orch-wake.ts.bak.*)
[[ -L $dst && ${#backups[@]} == 1 && $(cat "${backups[0]}") == mine ]] &&
  pass 'a real file in the way is backed up' || fail "real file: $out"

# Two backups in the same second do not overwrite each other. A fixed clock
# makes every backup name the same.
mkdir -p "$tmp/fixed"
printf '#!/usr/bin/env bash\necho 20200101000000\n' >"$tmp/fixed/date"
chmod +x "$tmp/fixed/date"
rm -f "$dst"
echo first >"$dst"
PATH="$tmp/fixed:$PATH" bash "$install" >/dev/null 2>&1
ln -s "$tmp/foreign/orch-wake.ts" "$dst.next" && mv "$dst.next" "$dst"
PATH="$tmp/fixed:$PATH" bash "$install" >/dev/null 2>&1
echo third >"$dst.next" && rm -f "$dst" && mv "$dst.next" "$dst"
PATH="$tmp/fixed:$PATH" bash "$install" >/dev/null 2>&1
b=$dst.bak.20200101000000
[[ $(cat "$b") == first && -L $b.1 && $(readlink "$b.1") == "$tmp/foreign/orch-wake.ts" && $(cat "$b.2") == third ]] &&
  pass 'backups in the same second get a new name' || fail "same-second backups: $(ls "$(dirname "$dst")")"
rm -f "$b" "$b.1" "$b.2"

# --uninstall removes our links and leaves a foreign link.
out=$(bash "$install" --uninstall 2>&1)
[[ ! -e $dst && ! -L $dst && ! -e $handoff_dst && ! -L $handoff_dst && ! -L $HOME/.local/bin/agent-role ]] &&
  pass '--uninstall removes the orch-wake and handoff links' || fail "uninstall: $out"
ln -s "$tmp/foreign/orch-wake.ts" "$dst"
bash "$install" --uninstall >/dev/null 2>&1
[[ $(readlink "$dst") == "$tmp/foreign/orch-wake.ts" ]] &&
  pass '--uninstall keeps a foreign link' || fail '--uninstall removed a foreign link'

# Without ~/.pi/agent nothing is created there.
rm -rf "$HOME/.pi"
out=$(bash "$install" 2>&1)
[[ ! -e $HOME/.pi && $out == *"skipped  $dst"* ]] &&
  pass 'no ~/.pi/agent: the link is skipped' || fail "no pi dir: $out"

((failures == 0)) || { echo "$failures install link test(s) failed"; exit 1; }
echo "All install link tests passed"
