# Idle-Only Sequential Team Switching in `agent-role`

Date: 2026-11-27
Status: Approved

## Problem

Named teams are persisted per Herdr tab in `$AGENT_ROLES_STATE_DIR/tabs/<hex-tab-id>.json` (`agents/bin/team-context.sh`) and are never released when an orchestrator exits. Reusing an existing tab for a different team with `agent-role orchestrator --here --team <new-team>` (or split-pane `agent-role orchestrator --team <new-team>`) fails with:

```text
agent-role: tab <tab> is bound to team '<old-team>', not '<new-team>'
```

even when every agent from `<old-team>` has exited and no tasks remain pending.

## Goals

- Allow sequential switching of a Herdr tab's named-team binding via any explicit `agent-role orchestrator --team <team>` (both `--here` and split-pane).
- Guarantee a tab never mixes active teams: refuse to switch if any role agent, in-flight launch, pending task, or unread reply from the tab is still active.
- Report **all** failed idle conditions in one failure message, with actionable remediation hints, and never stop agents or discard tasks automatically.
- Fail closed whenever Herdr or local state cannot be read or verified.
- Keep worker launches, implicit launches, and `--saved-team` operations strict.
- Remain Bash 3.2 compatible (`agents/bin/agent-role` runs under `/bin/bash`).

## Non-Goals

- Running multiple teams concurrently in one tab.
- Adding a separate `--switch-team` subcommand or flag.
- Clearing a tab back to "no team" (unbound).
- Changing `hw` / `ht` (fresh tabs already clear stale bindings via `--init-fresh-tab` and pass empty `HERDR_TAB_ID` to `--validate`).

## Design

### 1. Eligibility & Validation Order

A launch is eligible to switch an existing tab binding if and only if all of the following hold:
- `role == "orchestrator"`
- `saved_team == 0` (not `--saved-team` from `--restart` or `--set-model`)
- `team_opt` is explicitly provided and non-empty
- `$tab` is non-empty and currently bound to `$bound` with `$bound != "$team_opt"`

All other launches keep existing behavior:
- Worker roles (`dev`, `reviewer`, `qa`, `pm`, `mutant`) with a conflicting `--team` fail immediately.
- Launches without `--team` inherit `$bound` and continue printing the tab-incarnation note.
- `--saved-team` restores the saved agent's team without switching.

Validation order before mutating the tab binding:
1. Validate `$team_opt` against `config.json` (exists, well-formed assignments, role files, resolvable presets) in `select_team`.
2. Validate client, preset/pin, model format, prompt/tools, and `--here` constraints (TTY, valid agent name, pane free, writable guard dir).
3. Run a read-only `check_tab_idle` preflight (so busy tabs fail fast before `check_model` or pane operations, and so `--dry-run` / `--validate` report idle/busy status accurately without mutating state).
4. For real launches, run `check_model`, compute `skip`, warn on project extensions, and (for `--here`) stage `$meta_tmp`.
5. Enter `bind_team` under `$path.lock` as the single atomic commit point.

### 2. Idle Verification (`check_tab_idle`)

`check_tab_idle <tab> <from_team> <to_team>` inspects every source of active work for `$tab` (and its normalized prefix, lowercased with `:` replaced by `-`), accumulating **all** blockers before failing:

1. **Named Herdr agents in `$tab` (`herdr agent list`)**
   - Validate JSON shape: `.result` object, `.result.agents` array, and every entry is an object with non-empty string `pane_id`, non-empty string `tab_id`, and string-or-null `agent` and `name`.
   - Keeping `tab_id` validation in a dedicated `read_tab_agent_list` helper avoids breaking existing `--here` pane-check stubs that omit `tab_id`, while enforcing fail-closed behavior on tab-idle checks.
   - If `herdr agent list` fails or fails schema validation, record a fail-closed blocker (`cannot verify running agents in tab <tab>: <reason>`) and continue checking local state so all known blockers are reported.
   - Block on any entry with `.tab_id == $tab` and non-empty `.name`.
   - Unnamed entries (`name: null`, e.g. `CodeCompanion.nvim` in the `nvim` pane opened by `hw`/`ht`, or an unmanaged plain `pi`) do **not** block.

2. **Role metadata (`$meta/*.json`)**
   - Unreadable or corrupt JSON in `$meta/*.json` → record fail-closed blocker.
   - Entries with `.tab == $tab`: if `.name` appears in the validated Herdr agent list (even if its `tab_id` moved), ensure it is reported as a running-agent blocker (deduplicated by name).
   - Entries with `.tab == $tab` whose agent is not running in Herdr are stale metadata (e.g. from an exited `--here` orchestrator) and do **not** block.

3. **Live `--here` guards (`$here_dir/*.json`)**
   - Unreadable guard or missing string `name`/`pane`/`tab` → record fail-closed blocker.
   - Skip guards with `.tab != $tab`.
   - Check `here_guard_live "$f"` (PID alive + `ps lstart` matches; auto-cleans stale exited guards).
   - Live guard in `$tab` → record blocker (deduplicated if already listed by name, annotated with pane and PID). Catches a `--here` launch even before Herdr names the pane.

4. **In-flight launches (`$state_root/launching/<hex-tab>/*.json`)**
   - Every teamed launch writes a per-PID JSON marker (`{name, role, team, tab, pid, started}`) while holding `$path.lock` before starting Herdr pane/agent work, and removes it on `EXIT`.
   - During `check_tab_idle`, inspect `$state_root/launching/<hex-tab>/*.json`:
     - Unreadable/corrupt marker → record fail-closed blocker.
     - Live PID + matching `lstart` (excluding current `$$`) → record blocker (`launch in progress: <name> (<role>, team <team>, pid <pid>)`).
     - Dead/reused PID → auto-clean stale marker.

5. **Async task state (`pending/<prefix>/` and `replies/<prefix>/`)**
   - Unreadable `pending/<prefix>` or `replies/<prefix>` directory → record fail-closed blocker.
   - Any `$state_root/pending/<prefix>/*.json` → record blocker (`pending task: <name>`).
   - Any `$state_root/replies/<prefix>/*.json` → record blocker (`unread reply: <name>`), since `orch-wake.ts` processes `replies/<prefix>/*.json` on startup and moves handled markers to `handled/<prefix>/*.json` while leaving `replies/<prefix>/*.md` on disk.
   - `replies/<prefix>/*.md` and `handled/<prefix>/*.json` are already-handled historical artifacts and do **not** block.

When one or more blockers are recorded, `check_tab_idle` prints a clear multi-line message to stderr naming `<tab>`, `<from_team>`, `<to_team>`, every blocker line, and remediation hints (exit `--here` clients, or run `agent-role --stop <name>` which also clears orphaned `pending`/`replies` markers), then exits non-zero.

### 3. Atomicity, Reservations, Cleanup, and `--dry-run`

Inside `bind_team` (holding `$path.lock`):
1. Re-read `$path` (if it exists):
   - Unbound → write `{"team": $team, "tab": $tab}` via `mktemp` + `mv`.
   - Bound to `$team` → no-op on `$path`.
   - Bound to `$bound != "$team"`:
     - If not switch-eligible (`role != orchestrator || saved_team != 0 || team_opt == ""`) → die with `tab $tab is already bound to team '$bound', not '$team'`.
     - If switch-eligible → re-run `check_tab_idle "$tab" "$bound" "$team"`. If blocked, exit non-zero leaving `$path` untouched.
     - Atomically replace `$path` via `mktemp` + `mv`.
     - Prune stale `$meta/*.json` files where `.tab == $tab` (verified not running by `check_tab_idle`), preventing stale `--restart <old-worker>` from colliding later. Leave other tabs untouched.
     - Print `agent-role: switched tab $tab from team '$bound' to '$team'.` to stderr.
2. Still holding `$path.lock`, write the launch reservation if configured by `agent-role`:
   - `--here` launch (`here_guard_file` set): atomically write `$here_guard_file` (`mktemp` + `mv`) with `{name, pane, pid: $$, started, tab}`.
   - Split-pane launch (`launch_guard_file` set): atomically write `$launch_guard_file` (`mktemp` + `mv`) with `{name, role, team, tab, pid: $$, started}`.
   - Standalone callers of `team-context.sh` (such as `agents/test/team-context-lock.sh`) leave both variables unset and incur no extra files or dependencies.
3. Release `$path.lock`.

`agent-role` installs an `EXIT` cleanup trap before `bind_team` that removes `$launch_guard_file`, `$lines`, and (if `--here` dies before `exec`) `$meta_tmp` and `$here_guard_file`. On successful `exec` in `--here` mode, POSIX/Bash does not run the `EXIT` trap, so `$here_guard_file` stays live for the exec'd client and `$meta_tmp` is owned by `here_helper`.

For `--dry-run` / `--validate`:
- If `switch_from` is non-empty, run `check_tab_idle "$tab" "$switch_from" "$team"` (read-only).
- If idle, do not modify `$path` or `$meta`; print `agent-role: note: dry-run: would switch tab $tab from team '$switch_from' to '$team'.` to stderr (when `dry == 1`).

### 4. Stderr Feedback

- Suppress the misleading `inheriting team '<old>' by tab id...` note when `team_opt` is explicitly provided and differs from `$bound` (since the launch is switching or refusing to switch, not inheriting). Keep the note unchanged when inheriting without `--team`.

### 5. Verification

Add `agents/test/team-switch.sh` covering:
- Idle switch via `--here` and via split-pane `orchestrator --team <new>`, verifying `$path` update, stale metadata cleanup for `$tab`, and preservation of other tabs.
- Non-role agents (`name: null`, e.g. `CodeCompanion.nvim`) and handled replies (`replies/*.md`, `handled/*.json`) do not block.
- Stale metadata and stale `--here` / launch guards (dead PID) do not block.
- Multi-blocker failure reporting (named agent + live `--here` guard + pending task + unread reply + in-flight launch guard all reported in one run, binding untouched).
- Fail-closed behavior on `herdr agent list` error, missing `tab_id` in agent list, corrupt `$meta/*.json`, corrupt `$here_dir/*.json`, corrupt launch marker, unreadable `pending/` or `replies/` dir.
- Strict rejection of worker launches (`dev --team <new>`), unknown/malformed target team, and incompatible `--client claude` before touching the binding.
- `--dry-run` and `--validate` on idle vs busy conflicting tabs (read-only, no mutation).
- Concurrency test: simultaneous worker launch and orchestrator switch in the same tab never produce mixed teams.
- Run the entire `agents/test/` suite and `bash -n` on modified scripts.
