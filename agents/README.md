# agents

Role agents for herdr. The orchestrator can be Pi or Claude Code. The role
agents are always Pi.

## Named teams

The machine-local config has one `teams` map. Each team maps role names to
preset aliases from `presets`, or to full `provider/model` identifiers.
Run `agent-role --list-teams` to print the configured teams and resolved
models. The current tab's team is marked `(active)`, preset aliases print as
`preset -> model`, and omitted roles show their role file preset with
`(default)`. Broken entries print inline markers with warnings on stderr and
still exit 0; an invalid config or `teams` block exits non-zero.
`config.example.json` includes these illustrative lineups:

| Team | orchestrator | dev | reviewer | qa | pm | mutant | clerk |
|---|---|---|---|---|---|---|---|
| forge | strong | coder | critic | critic | strong | budget | budget |
| bench | critic | budget | strong | coder | strong | budget | budget |

Starting a team starts only the selected member. Workers start on demand.
Without a team, existing frontmatter presets and defaults stay unchanged.
A missing worker assignment uses its frontmatter preset. A selected team
must assign its orchestrator. Unknown teams and malformed assignments fail
before panes are created. Presets remain machine-local; do not copy example
model choices over an existing config.

Selection is stored atomically under `AGENT_ROLES_STATE_DIR/tabs` (default
`$XDG_STATE_HOME/agent-roles`, or `~/.local/state/agent-roles`). Each Herdr tab
has its own byte-encoded key. Workers in that tab inherit the selection;
`--team` binds an unbound tab. A worker launch with a conflicting `--team` is
refused. An explicit `agent-role orchestrator --team <team>`, with or without
`--here`, switches a bound tab. It works only when the tab has no active role
agents, in-flight launches, pending tasks, or unread replies. If the tab is
busy, the command reports every blocker. New `hw`/`ht` tabs use only the
explicit team, never the caller's selection. Immediately after creation, the
helpers clear any binding from a previous use of that tab id, including for
plain (no-team) tabs. The internal `--init-fresh-tab` path is only for that
creation boundary; never use it to reset a live tab.
`--dry-run` shows the team and preset without binding or creating panes.

Tab incarnation is not verified: the inspected Herdr 0.9.5 installed docs do
not establish a lifetime-unique tab identifier. Tabs created outside `hw`/`ht`
can reuse persisted context. Inheritance prints a warning about this limit;
use `hw`/`ht` for fresh tabs rather than relying on plain-tab id uniqueness.
No unsupported Herdr identifier or server-start heuristic is used.

Pins protect the team's baseline: bench's reviewer can start on `strong`
without `--force`. Global `AGENT_ROLES_PRESET` does not override pinned roles.
`--models` includes team identity. Pi restart/model changes retain the team,
cwd and session, including an explicit saved no-team choice; a chat restart
stays in chat mode. Run restart/model changes in the agent's saved tab;
cross-tab operations are rejected before stop or prompt. Pinned restarts accept
aliases of the same resolved baseline model without `--force`.

For `hw`/`ht`, model precedence stays: explicit `-m` > `HW_MODEL` > team
assignment > client default. This also applies to `-r` member selection;
selecting a team does not suppress `HW_MODEL`.

The first-class orchestrator uses normal user Pi configuration and tools,
`ORCHESTRATOR.md`, `STYLE.md`, `COMMITS.md`, `orch-wake.ts`, and (with Pi)
`commit-guard.ts`, not worker isolation or reply rules. `--pane ID` reuses a
shell pane. Named-team `hw`/`ht` use this
launch path. Claude remains supported with `-o claude`; team model values
must be plain `anthropic/claude-*` identifiers with no thinking suffix.
Other providers fail before layout creation. Direct `--client claude` is
also supported, but Claude restart/model-switch commands are not supported.

## Quick start

| I want to… | Run |
|---|---|
| Start an orchestrator | `hw` (new workspace) or `ht` (new tab) |
| Select a named lineup | `hw --team forge` or `ht --team bench` |
| Start just an orchestrator in this tab | `agent-role orchestrator --team bench` |
| Start an agent in this pane, no split | `agent-role orchestrator --here` |
| Chat with a team member | `hw --team bench -r reviewer` |
| Chat with pm or qa in this tab | `agent-role pm --chat --focus` |
| Chat with one role in a new workspace | `hw -r pm` |
| Pick the model | `hw -m strong`, `agent-role qa --chat --focus --preset strong` |
| Stop a role agent | `agent-role --stop <name>` |

In chat mode (`--chat`) there is no orchestrator and no `STATUS:` report.
You talk with the agent. `--focus` moves the focus to its pane. Run it inside
herdr.

| Path | What it is |
|---|---|
| `shared/ORCHESTRATOR.md` | Orchestrator prompt: default delegation to role agents, direct-work bounds, and ASD-STE100 reporting |
| `shared/STYLE.md` | ASD-STE100 writing rules for the orchestrator only |
| `shared/COMMITS.md` | Commit message rules (no `Co-authored-by:`, no AI attribution, no emoji, title and body form). Every role agent and the orchestrator get it, right after `_base.md` for a role agent and after `STYLE.md` for the orchestrator |
| `skills/orchestrate/SKILL.md` | Orchestrator rules and commands (Pi and Claude Code) |
| `shared/fp/{rust,ruby,typescript,javascript,go,java}.md` | Functional-style rules for one language each: data, immutability, matching, errors, iteration and recursion, effects, libraries. Only dev and reviewer are told to read them, on demand |
| `roles/_base.md` | Rules that every role agent gets |
| `roles/_task.md`, `roles/_chat.md` | Added by mode: `_task.md` (orchestrator and `STATUS:` report) by default, `_chat.md` (a person, no report) with `--chat` |
| `roles/{dev,reviewer,qa,pm,mutant,clerk}.md` | One role each: frontmatter (`preset`, `tools`, `pane`) and a prompt |
| `roles/config.example.json` | Example machine config: preset models, extensions, extra tools |
| `bin/agent-role` | Starts, stops and restarts role agents in herdr panes, changes their models, gives them tasks on stdin, and takes snapshots of the work tree |
| `pi/extensions/role-reply.ts`, `pi/extensions/orch-wake.ts` | Async replies: the role agent writes a reply file when a task ends, and the Pi orchestrator wakes up (see the herdr guide). `install.sh` links `orch-wake.ts` into `~/.pi/agent/extensions` |
| `pi/extensions/handoff.ts` | Interactive Pi extension that adds `/handoff [goal]` to transfer context into a fresh session, tracks compaction count in the footer, and warns on repeated compactions or stale cold resumes. It stays off in role agents and registers no LLM tools. `install.sh` links it into `~/.pi/agent/extensions` |
| `pi/extensions/commit-guard.ts` | Pi extension that checks the commit message rules. It blocks a `git commit` command whose text has a `Co-authored-by:` or AI attribution line or an emoji. After a real new commit it warns about the title and body form. It fails open. `agent-role` and plain `hw`/`ht` load it for every Pi agent. `install.sh` copies it with the other extensions but does not link it |
| `install.sh` | Links the tools into your home directory |
| `test/scratch-repo.sh` | Makes a tiny repo to test the setup |
| `test/*-labels.sh`, `test/presets-and-models.sh`, `test/chat-mode.sh`, `test/pane-placement.sh`, `test/current-pane.sh`, `test/solo-role.sh`, `test/async-replies.sh`, `test/async-extensions.sh`, `test/mutant-role.sh`, `test/clerk-role.sh`, `test/commit-guard-launch.sh`, `test/commit-guard.sh`, `test/handoff.sh`, `test/fp-launch.sh`, `test/fp-languages.sh`, `test/prompt-files.sh` | Tests of `agent-role` and `hw` with a stub herdr and a stub pi, and unit tests of the extensions with a fake Pi API |
| `test/install-links.sh` | Test of the links that `install.sh` makes, in a temporary home |
| `pi/settings.json` | Portable Pi settings (see `pi/README.md`) |

The project's `AGENTS.md` names the checks, the VCS and forge tools, and the
branch policy. The role files name none of them.

How to use `hw` and `ht`, drive agents by hand, fix problems, and test the
setup:
[herdr agent workspaces](../terminals/herdr/2-HerdrAgentWorkspaces.md).

## Start in the current pane

`agent-role ROLE --here` starts the client in the calling herdr pane, with no
split and no new tab. The main use is to start only the orchestrator from a
shell pane:

```sh
agent-role orchestrator --here
agent-role orchestrator --here --team bench --preset strong
agent-role pm --here --chat --focus --session pm-20260101
```

The foreground client gets the same role, team, preset, session, cwd and
prompt as a split launch. An orchestrator keeps normal user Pi context,
`STYLE.md`, `COMMITS.md`, `orch-wake.ts` and `commit-guard.ts`. Workers keep
their isolated Pi agent dir, their reply rules and the commit rules. Pi and Claude Code are both supported for the
orchestrator.

`--here` needs a terminal on stdin and stdout, and the pane must not host an
agent. It refuses `--pane` in either option order, ignores the role's default
placement, and treats `--focus` as a no-op. `--dry-run` and `--validate`
print the foreground `env ... pi ...` command and start nothing.

Herdr names the agent only after it detects the client in the pane. Detection
is bounded (`AGENT_ROLES_HERE_TRIES` polls, 0.2 s apart, default 100). The
state file appears only after the name is set, so `--models` never lists an
agent that herdr does not know. If detection times out, or the client exits
first, no state file is written and the reason goes to
`$XDG_CACHE_HOME/agent-roles/here-<name>.log`. The launch JSON is printed
before the client starts; it does not prove readiness. `--here` does not
relabel the pane: when you exit the client, herdr clears the agent name and
the pane keeps its shell label.

Exit the client to return to the shell, then resume the same session with:

```sh
agent-role ROLE --here --session ID [--preset PRESET]
```

Because the agent lives in your shell pane, `--stop`, `--restart` and the
model-change restart fallback refuse `--here` agents before any pane closes.
For a batch `--stop`, every name is checked before any pane closes.
`--set-model` still uses the live `/model` path when the agent has a session;
it refuses the restart fallback when the agent has had no task yet.

The protection does not depend on the agent state file. Before the client
starts, `--here` writes a small guard file for the pane in
`$AGENT_ROLES_STATE_DIR/here-panes` (default
`~/.local/state/agent-roles/here-panes`). It holds the agent name, the pane
and the client process id. While that client runs, a stop or restart refuses
when the name or the pane matches, even if the state file is missing or
corrupt, if herdr has not named the agent yet (a name herdr does not know is
not proof of exit), or if the agent got another name. If herdr cannot be read
while a guard is live, a stop refuses too. A second `--here` in a guarded pane
refuses.

After the client exits, the guard is stale. The next stop or check removes it,
so `--stop NAME` then cleans up the old state and closes no pane. Limits: a
guard is stale when its process is gone or its start time differs, so a pid
that the system reused does not keep it. A guard that cannot be read is never
treated as stale: the error names the file, and you remove it when no `--here`
client runs. Closing the pane by hand (`prefix + x`) is not blocked.

## Mutant test measurer

`mutant` builds a kill matrix: which tests catch which small source changes.
It uses the `budget` preset in either example team, or the role's budget
fallback when a team has no explicit mutant assignment.

Give it the source files, the test files, the exact test command, and a
notes directory outside the checkout. It requires a clean tree. Have
reviewer check its proposed mutant list before the run. While it runs, no
dev, other mutant, clerk, or read-only role may use that checkout. Take
snapshots before and after the run; their ids must match. The role restores
every source change byte for byte and reports evidence; it never edits tests.

## Clerk role

`clerk` handles bounded documentation, bookkeeping, and forge tasks from given
facts. It uses the `budget` preset by default and opens in the `side` column.
It never writes application code or makes design decisions.

A repo-writing `clerk` counts as a checkout writer alongside `dev` and
`mutant`. Never let two writers work at the same time in one checkout, and
never let a writer work while a read-only role works there. Never let any
`clerk` work in the same checkout while `dev` or `mutant` works there. A
`clerk` using another directory via `--cwd` may work while `dev` works. A
forge-only or read-only `clerk` may work alongside `reviewer`, `qa`, or `pm`.
Treat it like a read-only role: take a snapshot before and after the run. If
the ids differ, show `git diff --stat`, ask what to do, and never revert
files yourself.


## Reviewer time limit

With async replies, a reviewer task has a time limit, 15 minutes by default.
`orch-wake.ts` sends the orchestrator a status at 5 minutes, a question for
you (continue, or stop?) 5 minutes before the limit, and at the limit the
order to end the run. It only sends messages: the orchestrator stops the
agent. Each message gives the elapsed time and the cost of the task, from the
session file of the agent, or `cost unknown`. Each other role gets one alert
after 15 minutes (`AGENT_ROLES_WATCHDOG_MS`).

| Command | What it does |
|---|---|
| `agent-role --prompt NAME --limit 30` | Gives a reviewer task with a limit of 30 minutes. It needs the async wake, so it does not work with `--wait` |
| `agent-role --limit NAME 45` | Changes the limit of the pending task of a reviewer. The minutes count from the start of the task. If the new limit minus 5 minutes has passed by then, no question comes: only the end |

Both commands refuse an agent that is not a reviewer. The stages and what the
orchestrator does at each one are in the `orchestrate` skill.

## Install

From the root of this repo:

```sh
agents/install.sh --dry-run   # show what it will do
agents/install.sh
```

The script finds the repo from its own location, so the repo can live
anywhere. You can run it again at any time. It makes these links:

| Link | Points to | Made only if |
|---|---|---|
| `~/.local/bin/agent-role` | `agents/bin/agent-role` | always |
| `~/.pi/agent/skills/orchestrate` | `agents/skills/orchestrate` | `~/.pi/agent` exists |
| `~/.claude/skills/orchestrate` | `agents/skills/orchestrate` | `~/.claude` exists |
| `~/.pi/agent/extensions/orch-wake.ts` | `agents/pi/extensions/orch-wake.ts` | `~/.pi/agent` exists |
| `~/.pi/agent/extensions/handoff.ts` | `agents/pi/extensions/handoff.ts` | `~/.pi/agent` exists |
| `$ZSH_CUSTOM/herdr.zsh` | `terminals/herdr/herdr.zsh` | oh-my-zsh is installed |

oh-my-zsh loads `$ZSH_CUSTOM/*.zsh`, so `hw` and `ht` need no line in
`~/.zshrc`.
Without oh-my-zsh, the script prints the `source` line to add.

It also copies `roles/config.example.json` to
`~/.config/agent-roles/config.json` if that file does not exist. Edit it for
the machine:

- `presets`: the model for each preset (`coder`, `strong`, `critic`,
  `budget`). Keep `critic` in a different model family from `coder`.
  `budget` is a cheap model for mechanical work, such as the mutant and clerk
  roles.
  You can add more presets, for example `auto` for a model router. See
  [Models](#models).
- `pinned`: roles that keep the preset of their role file, for example
  `["reviewer"]`. To change the preset of a pinned role, add `--force`.
- `extensions`: the extensions that role agents load, with `-e`. Keep
  `herdr-agent-state.ts` so that herdr can see the agent state. Add the
  extensions that your model providers need. Do not add an extension that
  your Pi install puts in each agent dir: Pi can load both copies and stop.
  Built-in extensions, such as `builtin:mcp`, load only if they are in this
  list (a trusted project can add more, see below).
- `extraTools`: more tools for a role, for example
  `{"qa": ["chrome_navigate_page"]}`.

To remove the links: `agents/install.sh --uninstall`. The config stays.

## Models

Each role file names a preset. The config gives the model of each preset.
To use another model, give a preset name or a `provider/id`:

| Command | What it does |
|---|---|
| `agent-role dev --preset strong` | Starts dev on the `strong` model |
| `agent-role --list` | Lists the available worker roles |
| `agent-role --list-teams` | Lists the configured named teams and their model lineups |
| `agent-role mutant` | Starts the test measurer on `budget` in the side column |
| `agent-role clerk` | Starts the doc and forge clerk on `budget` in the side column |
| `agent-role mutant --team bench --dry-run` | Shows the team model and launch without starting an agent |
| `AGENT_ROLES_PRESET=auto agent-role dev` | Starts each role that is not pinned on `auto` |
| `agent-role --set-model NAME strong` | Switches a running agent with the Pi command `/model`. The session stays. This works also while the agent works: the next model request uses the new model. An agent that has had no task yet starts again in a new pane, as with `--restart`, and the command prints the new start |
| `agent-role --restart NAME --preset strong` | Stops the agent and starts it again on the same session, in a new pane. Use it when the agent is stuck |
| `agent-role --models` | Shows the model of each role agent of the tab and of the orchestrator |
| `hw -m strong` | Starts a Pi orchestrator on the `strong` model |

agent-role stops before it makes a pane when Pi cannot use the model, for
example when no key for its provider is set. On a machine whose config has
no `auto` preset, `--preset auto` stops with an error.

A router picks the model for each request. `--models` shows the model of
the last reply in `reply`, so you can see which model the router used.

The reviewer must not check work with the model family that made it, and pm
should stay independent of both the orchestrator and the reviewer. `--models`,
`--set-model` and each start print a warning when the reviewer has the family
of dev or of the orchestrator, or when pm shares a family with the orchestrator
or the reviewer (pm and dev may share a family). Put `reviewer` in `pinned`, so
that `AGENT_ROLES_PRESET` and a `--preset` by mistake do not change it.

agent-role keeps one state file for each role agent in
`~/.local/state/agent-roles/pi-agent/role-agents/`. `--stop` removes it.
Each start gives the session an id (`NAME-YYYYMMDDhhmmss`), so that
`--restart` and `--models` can find the session file. Pi prints a warning
before it starts a session with a new id. This is normal.

## Role agent dir

Role agents do not use `~/.pi/agent`. `agent-role` gives them their own Pi
agent dir, `~/.local/state/agent-roles/pi-agent` (set another one with
`AGENT_ROLES_PI_DIR`). Each new pane gets it in `PI_CODING_AGENT_DIR`. A pane
that is there already gets it with `export`, and its shell keeps it.

So Pi does not find your extensions, packages, skills and prompts in
`~/.pi/agent`. From outside the project, only the config extensions load,
and the extensions that a managed Pi install adds to each agent dir. This is
why `agent-role` does not use `-ne`: a managed install can refuse it.

Before each start, `agent-role` links `auth.json`, `models.json`,
`keybindings.json`, `trust.json` and `AGENTS.md` from `~/.pi/agent`. It copies
`theme`, `tuiMode`, `terminal`, `hideThinkingBlock` and `defaultThinkingLevel`
from your settings. Role agents therefore trust the same projects as you, and
a trust choice in a role agent changes your file.

In a project that you trust, a role agent also loads the project's own
`.pi` resources: skills, prompts, settings, and extensions. `-ne` used to
block project extensions, and Pi has no setting that blocks only them.
`agent-role` prints a note at start when the project `.pi` adds extensions
or packages.

`auth.json` and `trust.json` are links to your files. Pi locks a file by
the path it opens, so your Pi and a role agent use two locks for the same
file. When both write at the same time, one write can be lost:

- `trust.json` changes only when you answer a trust prompt. A lost write
  means that Pi asks again later.
- `auth.json` changes when Pi refreshes an OAuth token or you log in. A
  lost write can keep an old token. Run `/login` again if a provider stops.
  With API keys from the environment, the file does not change.

Do not copy `auth.json` instead: a token refresh in a copy makes the token
in your file invalid.

Role sessions are in the role agent dir. `/resume` in your own Pi does not
show them.

### After a herdr restart

After a server restart, herdr resumes each agent pane that reported a
session (`[session] resume_agents_on_restore`, on by default). For Pi, it
runs `pi --session <path>` in a new shell. That shell has no
`PI_CODING_AGENT_DIR`, so a resumed role agent uses `~/.pi/agent` and loads
all your packages, a command guard too. It also does not get what
`agent-role` gives at start: the role prompt, the `--tools` list, the reply
extension, `commit-guard.ts` and the config extensions. Its session file stays in the role
agent dir, so it still looks like the same role agent.

So after a herdr restart, restart each role agent with
`agent-role --restart <name>`. It stops the resumed agent, keeps its session,
and starts it again with the role agent dir, the prompt and the tools, and
attaches `role-reply.ts` and `commit-guard.ts` again. `agent-role <role>` is not the same: it
starts a new worker with a fresh session (and refuses while an agent of that
name still exists, so stop the resumed one first with `agent-role --stop`).

A resumed worker pane has no `role-reply.ts`, so it writes no reply files and
no ready file. Until it is restarted, `agent-role --prompt` gives it no async
marker and prints no async hint. The orchestrator then waits in the
foreground (`herdr agent wait`, or `--wait`).

#### Async wake of the orchestrator

`install.sh` links `pi/extensions/orch-wake.ts` into
`~/.pi/agent/extensions`. A Pi orchestrator in your default Pi profile (the
same tab and the same state root) then wakes on async replies after a herdr
restart and after `pi -r`, without `hw`, `ht` or `agent-role orchestrator`:
the extension starts again with the session and reads the replies that came
in the meantime. It does not bring back the orchestrator system prompt
(`ORCHESTRATOR.md`, `STYLE.md` and `COMMITS.md`) that
`--append-system-prompt` gave at start. To get the prompt too, start the orchestrator again with
`agent-role orchestrator --session <id>`.

Each task records the Pi session that gave it, so only that session wakes (a
`/new` session does not take the reply of the old one). Every reply has its
own files, `<name>.<task id>.json` and `.md`. They stay when the next task
goes out, so a wake that is still queued finds its text; `agent-role --stop`
removes them. A running watcher writes `watchers/<prefix>/<pid>.json` in the
state root (its start time, a token that its session gets, and the session
id), and a worker with `role-reply.ts` writes `ready/<prefix>/<name>.json`
(its start time and the launch id that `agent-role` gave it). `agent-role
--prompt` promises a wake only when both match a live process, the token and
the exact session, so a stale `AGENT_ROLES_ASYNC` in a shell, or a reused
pid, never makes it write a marker.

Every `--prompt` to an agent takes a lock for that agent (`--stop` and
`--limit` take it too). An async task leaves the marker `pending/<prefix>/<name>.<task id>.json`,
and a call with `--wait` leaves `sync/<prefix>/<name>.<task id>.json`. The
marker holds the agent while the task runs: another `--prompt` is refused
until the task ends or `agent-role --stop <name>` clears it, and a tab with
such a marker does not switch teams. One file for each task id means that a
task removes only its own marker. The `--wait` marker is in its own dir, so a
worker of an older version, which reads only `pending/`, never takes a
`--wait` call for a task. It goes when the call ends, and the watchdog does not
look at it. The `pending/` marker also names the role and the session of the
agent, and a reviewer limit. The watcher keeps the last stage that it sent for
a reviewer task in `stages/<prefix>/`, so a new session does not send it again. An async or plain prompt holds the lock until herdr has taken the
task (it returns at once), so a `--stop` that starts meanwhile waits and
cannot remove the marker before the task is sent. A `--wait` prompt holds it
only until its marker is written (it blocks for minutes), and sends the task to
the worker's `pane_id`, not to its name: after a stop the pane is gone, so herdr
refuses the prompt, and a new worker with the same name never gets it. A
state file without a pane id, or one that a `--stop` removed while the call
waited for the lock, stops the call before it writes a marker or sends
anything.

The lock is a kernel lock, `flock(2)`, on the file
`<state>/locks/<prefix>/<name>.lock`. `agent-role` opens it on fd 9 and asks
perl (python3 if there is no perl) for `LOCK_EX | LOCK_NB`; the lock belongs to
the open file description, so it stays while fd 9 is open. Closing the fd
releases it, and so does the kernel when the process exits or is killed
(`SIGKILL` too): there is no stale lock, no reaper and no timeout to tune. The
file is never removed, so every contender locks the same inode. `herdr`, which
runs under the lock, gets `9>&-`, so it cannot keep the lock after the command
is done. `pending/` has only the markers. A lock that stays busy for
`AGENT_ROLES_LOCK_TRIES` tries (0.05 s each, default 100) stops a command with
a message that names the lock file. `agent-role` needs perl or python3 for
this.

The watcher moves a reply only under the lock of its worker, the same
`locks/<prefix>/<name>.lock` that `--prompt`, `--limit` and `--stop` hold (Node takes it
through perl or python3, on its own fd). It never waits
for it: a locked worker is skipped, and the move is tried at the next poll. So
the check that `--prompt` makes for unread replies sees a state that does not
change. And `--prompt` stops if the state file of the worker is not the one it
looked at before it got the lock (another tab prefix, launch or pane): the
worker was replaced.

A reply moves `replies/` to `claiming/` (the watcher claims it by rename before
its wake, so two watchers never send one wake) to `handled/` (when the session
has the wake as an entry and, when the session has a file, the file has its
line: Pi runs the extensions at `message_end` before it appends the entry, and
keeps a fresh session in memory until the first message writes the file, so
the watcher looks at both, and a shutdown before that gives the reply back).
A move that fails (a transient error) is tried again, and the wake is not sent
again. The claim
file name has the pid and a token of the watcher, so the claim of a watcher
that died is given back also when a new watcher got its pid, or moved to
`handled/` when the resumed session already has that wake. After the rename,
the watcher reads the claimed file again, where no publisher can touch it: if
it is not a reply of this session (an older `agent-role`, without the lock, put
another one there), it goes back and no wake is sent. A claim carries a hash
tag of the session that delivered it, and the reply may name its owner:
another session leaves it in `claiming/` for the session that can compare it
with its own transcript. A session without a transcript file (`pi
--no-session`) has tag `none`: any session can recover its claims. A wake that
fails, a turn that is cancelled, or a shutdown gives it back to `replies/`; the
claim of a watcher that was killed is given back by the next one. A claimed
reply is still unread: it blocks a team switch.

The extension stays off in role agents, also in a resumed worker pane that
loads `~/.pi/agent`: it checks the session file (a role agent dir, or a dir
with the `.agent-roles-worker-dir` file that `agent-role` writes), the role
mode, and whether Pi runs in a terminal (not rpc, json or print). When `-e`
and the global link load the same file, one watcher runs for each session. A
custom `PI_CODING_AGENT_DIR` does not load the global link: start that
orchestrator with `agent-role orchestrator`, or link the file there.

To see if a role session ran with your agent dir, count its custom entries.
Entries that only your packages write show that it did:

```shell
jq -r 'select(.type == "custom" or .type == "custom_message") | .customType' <session.jsonl> | sort | uniq -c
```

## Orchestrator prompt

Only the orchestrator gets `ORCHESTRATOR.md` and `STYLE.md`. `hw` and `ht`
start it with `--append-system-prompt` (Pi) or `--append-system-prompt-file`
(Claude Code). Role agents and Pi sessions outside `hw` and `ht` do not get
them.

`COMMITS.md` (the commit message rules) goes to every agent that `agent-role`
or plain `hw`/`ht` starts. The orchestrator gets it after `STYLE.md`. A role
agent gets it right after `_base.md`, and `_chat.md` stays last. If the file
is missing, a note goes to stderr and the start goes on. Pi agents also load
`pi/extensions/commit-guard.ts`; Claude Code has no such extension.

`agent-role` writes the prompt of each agent to
`$XDG_CACHE_HOME/agent-roles/prompts/<name>.md` (default `~/.cache`), named
after the agent. Two agents never share a prompt file, also when they run one
role from two `agent-role` trees or two roles dirs. A real launch writes the
file only after all its checks have passed, so a refused launch (for example
a name that is in use) never changes the file of a running agent. `--dry-run`
writes `<name>.dry-run.md` instead, and `--validate` writes no file. Older
files named after a role (`dev.md`, `dev.chat.md`, `orchestrator.md`) in the
cache dir are not used any more. The plain `hw`/`ht` orchestrator still
writes `$XDG_CACHE_HOME/agent-roles/orchestrator.md`, outside `prompts/`.

The language files in `shared/fp/` are not in any prompt. `dev.md` and
`reviewer.md` have a pointer line with the token `{{FP_DIR}}`. When
`agent-role` builds the prompt of a role, it replaces the token by the
absolute path of the dir. It uses `shared/fp` next to the roles dir (so
`AGENT_ROLES_DIR` can bring its own), else the one next to `agent-role`. The
replacement does not use `sed` or `${s//pat/rep}`: a path can hold `&`, `\`
or `/`. A role file without the token (an older one) gets no pointer. The
other roles and the orchestrator get none. The order of priority in the
files is: `AGENTS.md`, the practice of the code base, functional style,
general idiom.

## Notes

- `--append-system-prompt` replaces `APPEND_SYSTEM.md`. It does not add to
  it. A Pi orchestrator from `hw` or `ht` therefore ignores any
  `APPEND_SYSTEM.md`.
- A project `.pi/APPEND_SYSTEM.md` replaces `~/.pi/agent/APPEND_SYSTEM.md`.
- Pi ignores a name in `--tools` that is not a tool. It shows no error. Check
  the tool names in `extraTools`.
