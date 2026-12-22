# herdr agent workspaces

<!--toc:start-->

- [herdr agent workspaces](#herdr-agent-workspaces)
  - [What you get](#what-you-get)
  - [Before you start](#before-you-start)
  - [Start a layout with hw or ht](#start-a-layout-with-hw-or-ht)
  - [Work with the orchestrator](#work-with-the-orchestrator)
  - [Chat with one role](#chat-with-one-role)
  - [Start an agent in this pane](#start-an-agent-in-this-pane)
  - [Drive agents by hand](#drive-agents-by-hand)
  - [Close an agent's pane](#close-an-agents-pane)
  - [Troubleshooting](#troubleshooting)
  - [Test the setup](#test-the-setup)
  <!--toc:end-->

## Named lineups

Use `hw --team forge` or `ht --team bench` to select a lineup from the
machine-local agent-roles config. This creates the usual layout and starts
only its orchestrator. `hw --team bench -r reviewer` starts only that
worker in chat mode instead. Later workers inherit the tab's team.
Model precedence is explicit `-m` > `HW_MODEL` > team assignment > client
default; `--team` does not disable `HW_MODEL`.

The helpers initialize team context only after creating a fresh tab, so a
reused tab id cannot carry an old binding into this layout, even without
`--team`. Herdr tab incarnation is not verified. Tabs created outside these
helpers may reuse stale context; inheritance warns about that limitation.

For an orchestrator without the editor layout, run
`agent-role orchestrator --team bench` inside Herdr. Use `--pane ID` to
reuse an existing shell pane. Its Pi config, extensions and tools stay normal;
worker isolation and task reply rules do not apply to the orchestrator.

`--team` binds an unbound tab. A worker launch with a conflicting `--team` is
refused. An explicit `agent-role orchestrator --team <team>`, with or without
`--here`, switches a bound tab. It works only when the tab has no active role
agents, in-flight launches, pending tasks, or unread replies. If the tab is
busy, the command reports every blocker.
`agent-role reviewer --team forge --chat --dry-run` previews a launch without
binding the tab. See [the agent guide](../../agents/README.md#named-teams) for
config, pins, fallback and Claude compatibility rules.

## What you get

One herdr workspace or tab for each piece of work, with an orchestrator agent
and role agents in panes:

```text
+----------------+          +----------------+------+
| nvim           |          | nvim           | side |
+--------+-------+   --->   +--------+-------+      |
| orch   | dev   |          | orch   | dev   |      |
+--------+-------+          +--------+-------+------+
```

- The **orchestrator** (`orch`) is the agent that you talk with. It can be Pi
  or Claude Code. It plans the work and gives tasks to the role agents.
- The **role agents** are always Pi. dev opens right of the orchestrator.
  pm, qa, reviewer, mutant, and clerk open in the **side** column, one under
  the other.
- The side column is there only when you need it. The first of pm, qa,
  reviewer, mutant, or clerk makes it. When the last of them stops, it goes
  away and the layout returns to two rows.
- Writers for a checkout are dev, mutant, and any repo-writing clerk. Never
  let two writers work at the same time in one checkout, and never let a
  writer work while a read-only role works there. Never let any clerk work in
  the same checkout while dev or mutant works there. A clerk in another
  directory via `--cwd` may work while dev works. A forge-only or read-only
  clerk may work alongside reviewer, qa, or pm with before/after snapshots.
  mutant writes only temporary mutations and must restore them. Never let
  mutant work while another agent or anyone who runs tests uses that checkout.
- The role prompts, models, and the `agent-role` launcher are in
  [agents](../../agents/README.md).
- The project's `AGENTS.md` tells every agent which checks and tools to use.

The tmux-to-herdr setup itself is in
[herdr as a tmux replacement](./1-HerdrTmuxMigration.md).

## Before you start

1. Install herdr and jq, and run herdr outside tmux. See
   [Install](./1-HerdrTmuxMigration.md#install-alongside-tmux) and
   [Launching](./1-HerdrTmuxMigration.md#launching).
2. Install the agent integrations, so that herdr can see when an agent is
   working, blocked, or done:

   ```sh
   herdr integration install pi
   herdr integration install claude
   herdr integration status          # both must show "current"
   ```

3. From the root of this repo, run `agents/install.sh`. See
   [agents: Install](../../agents/README.md#install). Then open a new shell,
   so that `hw` is loaded.

## Start a layout with hw or ht

`hw` makes the layout in a new workspace. `ht` makes it in a new tab of the
current workspace. Both take the same options and arguments. `hw` names the
first tab `main`, so a tab auto-namer does not overwrite it.

```sh
hw                              # current directory, Pi orchestrator
hw ~/src/my-project my-project  # directory and label
hw -o claude -m sonnet          # Claude Code orchestrator on Sonnet
hw -m strong                    # Pi orchestrator on the strong preset
hw -r pm                        # no orchestrator: chat with pm (see below)
hw -h                           # usage
ht                              # the same, in a new tab of this workspace
```

| Option | Environment variable | Default | Meaning |
|---|---|---|---|
| `-o`, `--orchestrator` | `HW_ORCHESTRATOR` | `pi` | `pi` or `claude` |
| `-m`, `--model` | `HW_MODEL` | the orchestrator's own | orchestrator model (format below) |
| `-r`, `--role` | none | none | chat with this role, with no orchestrator (see [Chat with one role](#chat-with-one-role)) |

An option wins over its environment variable, and the variable wins over the
default. Use the variables for a machine default, for example
`export HW_ORCHESTRATOR=claude` in `~/.zshrc`.

The model format depends on the orchestrator:

| Orchestrator | Format | Examples | List them |
|---|---|---|---|
| `pi` | `provider/id`, with an optional `:thinking` level | `anthropic/claude-opus-5-5`, `openrouter/z-ai/glm-5.3:high` | `pi --list-models` |
| `claude` | an alias or a model id, with no provider | `sonnet`, `opus`, `claude-sonnet-5-5` | `claude --help` (see `--model`) |

`hw` and `ht` stop with a message if herdr or jq is not installed, or if the
herdr server is not running. You can run `hw` outside herdr, for example from
tmux. The workspace then appears in herdr, and `hw` tells you so. `ht` works
only in a herdr pane, and makes the tab in the workspace of that pane.

`hw` and `ht` open nvim at the top and start the orchestrator at the bottom.
Agent names start with the tab id in lower case, with `-` for `:`. For
example, in tab `w4:t2` the orchestrator is `w4-t2-orch` and dev is
`w4-t2-dev`. So each tab has its own agents, and two layouts in one workspace
do not clash. It gets two extra prompt files that no other agent gets:
`agents/shared/ORCHESTRATOR.md` and `agents/shared/STYLE.md` (ASD-STE100).

## Work with the orchestrator

Tell the orchestrator what you want. You do not need to name roles or the
`orchestrate` skill. For example:

> Add input validation to the signup form.

- When a task fits a role (`dev`, `reviewer`, `qa`, `mutant`, or `clerk`), the
  orchestrator loads the `orchestrate` skill and delegates by default.
- The orchestrator starts and stops the role agents with `agent-role`.
- pm runs only when you ask for it. pm files issues only when the orchestrator
  tells it to.
- **Approvals.** Claude Code asks before it runs a command that is not in its
  allowlist. A Pi extension can do the same. Answer in the orchestrator pane.
  Use one approver only: if two people or tools answer, a late Enter goes into
  the input box.
- **A Pi orchestrator does not wait.** After it gives a task, it ends its
  turn, so you can talk with it while the agent works. When the agent ends its
  task, a Pi extension (`agents/pi/extensions/orch-wake.ts`) wakes the
  orchestrator with a message. `hw`, `ht` and `agent-role orchestrator` load
  it, and `agents/install.sh` links it into `~/.pi/agent/extensions`, so a
  Pi session in your default Pi dir has it too, also after a herdr restart or
  `pi -r` (it does not bring back the orchestrator prompt: for that, start
  `agent-role orchestrator --session <id>`). Only the session that gave the
  task wakes. The orchestrator reads the reply from a file, not from the pane.
  If an agent has no reply for 15 minutes, a watchdog message arrives. A
  reviewer has messages at 5, 10 and 15 minutes instead (see "Reviewer time
  limit" in `agents/README.md`). After
  a herdr restart, a resumed worker has no reply extension until you run
  `agent-role --restart <name>`: `agent-role --prompt` then prints no `async`
  hint, and the orchestrator waits in the foreground.
- A Claude Code orchestrator still waits in the foreground, so it cannot talk
  with you during that time. See the "Waiting" part of the `orchestrate` skill.

### How the async reply works

| Step | Who | What |
|---|---|---|
| 1 | `agent-role --prompt NAME` | Writes `pending/<prefix>/NAME.<task_id>.json` (one file for each task, with the `task_id` and the `caller_session` of the orchestrator), sends the task, tells the orchestrator to end its turn. Only when a live watcher exists (`orch-wake.ts` sets `AGENT_ROLES_ASYNC*` and writes `watchers/<prefix>/<pid>.json` with its process start time and a token) and the agent is live with `role-reply.ts` (`ready/<prefix>/NAME.json`, with its start time and launch id). It refuses a task, also with `--wait`, for an agent that has a pending task, or an unread reply of another session. `--stop` takes the same per-agent lock, a `flock(2)` lock on `locks/<prefix>/NAME.lock` (needs perl or python3; the kernel frees it when the holder exits or is killed, so there is no stale lock). An async or plain prompt holds it until herdr has taken the task, so a stop (and a new launch of the same name) cannot remove the marker before the task is sent. A `--wait` call blocks for minutes, so it holds the lock only while it writes its `mode: sync` marker, `sync/<prefix>/NAME.<task_id>.json` (not in `pending/`), and then sends the task to the `pane_id` of the worker, not to its name: the pane is gone after a stop, so herdr refuses the prompt and a new worker with the same name never gets it. A state file without a pane id, or one that a stop removed while the call waited for the lock, stops the call: no marker, nothing sent. |
| 2 | `role-reply.ts` in the role agent | When the run that started with the marker has settled, writes `replies/<prefix>/NAME.<task_id>.md` (the reply) and then `NAME.<task_id>.json` (`status`, `reason`, and the `task_id` and `caller_session` of the marker), and removes the pending marker. |
| 3 | `orch-wake.ts` in the orchestrator | Sees `NAME.<task_id>.json` of its own session (or one with no `caller_session`), claims it (moves it to `claiming/<prefix>/`, so only one watcher can send its wake), and sends one message that wakes the orchestrator, also when it is busy (it waits for the end of the current turn). When the wake is in the session (the entry, and the line in the session file once there is one), the reply moves to `handled/`. If the wake fails, the turn is cancelled, or Pi stops first, it goes back to `replies/` and the wake is sent again. |

A killed watcher leaves its claim in `claiming/`. If the reply names another
session as its owner, or has no owner but the claim is tagged for another
session, the next watcher leaves it for that session to check against its own
transcript. That session moves it straight to `handled/` if the wake was
already persisted, or restores it to `replies/` otherwise. The next watcher
can recover a claim with neither an owner nor a session tag (including tag
`none`).

The files are in `~/.local/state/agent-roles/` (`AGENT_ROLES_STATE_DIR`). The
`status` is `done`, `blocked`, `failed` (from the `STATUS:` line of the reply),
or `unknown` (no line, or the task was aborted). A chat agent, or an agent that
a person gave a task in its pane, writes no reply files: only a task with a
pending marker does. `agent-role --stop` and `--restart` remove the files of
the agent.

### Without hw

Any Pi or Claude Code session in a herdr pane can be the orchestrator.
`install.sh` links the `orchestrate` skill for both, and `agent-role` is on
`PATH`. Outside herdr, the skill stops and says that it needs a herdr pane.

| Case | What to do |
|---|---|
| A session that runs already | Type `/skill:orchestrate` (Pi) or `/orchestrate` (Claude Code) at the start of a message, then give the task. Or ask for dev or reviewer, and the agent loads the skill itself. |
| A new session with the full prompt | `pi --append-system-prompt ~/.cache/agent-roles/orchestrator.md`, or `claude --append-system-prompt-file ~/.cache/agent-roles/orchestrator.md`. `hw` writes this file each time it runs. |

The skill alone does not give the orchestrator the `STYLE.md` writing rules
or the `ORCHESTRATOR.md` prompt. Only the full prompt gives them. In Pi,
`--append-system-prompt` replaces `APPEND_SYSTEM.md`.

## Chat with one role

To talk with one role agent yourself, with no orchestrator, run
`agent-role` with `--chat --focus` in a shell pane of the tab:

```sh
agent-role pm --chat --focus
agent-role qa --chat --focus --preset strong
agent-role mutant --chat --focus # plan a kill matrix; no concurrent checkout use
agent-role clerk --chat --focus  # bounded doc, bookkeeping, or forge tasks
```

`--chat` starts the role in chat mode. `--focus` moves the focus to the new
pane. The agent opens in its usual pane (dev right of the pane that runs the
command; pm, qa, reviewer, mutant, and clerk in the side column). The agent
talks like a normal chat. It does not end with a `STATUS:` line, and it does
not use its report format unless you ask for it. Its limits stay: it does not
commit, push or open PRs unless you tell it to.

Choose where the pane opens with `--pane`. `agent-role pm --chat --focus --pane down` works too:

| `--pane` | Where the new pane opens |
|---|---|
| `right` | Right of the pane that runs the command (default for dev) |
| `down`, `up`, `left` | Below, above, or left of that pane |
| `side` | In the side column (default for pm, qa, reviewer, mutant, and clerk) |
| `PANE_ID` | In that pane, if it is at a shell prompt |

herdr splits only right and down. For `up` and `left`, `agent-role` splits and
then swaps the new pane with the calling pane. Your pane keeps its process and
its focus. A restart repeats the placement.

If you added a pane with `down` and a side agent starts afterwards, the lower
panes join into one row, left to right, when the side column appears.

To start a new workspace for one role, with no orchestrator, use `hw -r`
(or `ht -r` for a new tab):

```sh
hw -r pm                 # nvim on top, pm below, focus in pm
hw -r qa -m strong       # -m is the preset of the role
hw -r mutant             # chat with mutant; exclusive checkout use for runs
hw -r clerk              # chat with clerk for doc or forge tasks
```

The lower pane runs the role in chat mode. The agent is named like any other
agent of the tab: in tab `w4:t2`, `hw -r pm` gives `w4-t2-pm`. Stop it with
`agent-role --stop w4-t2-pm`. `-o claude` does not work with `-r`, because role
agents are always Pi. `HW_ORCHESTRATOR=claude` does not matter here: there is
no orchestrator.

Chat mode is also in `agent-role`: `--chat` for the mode, `--focus` for the
focus. A chat agent and a task agent of the same role can run in one tab if
you give them different names (`--name`). `agent-role --restart` keeps chat
mode. Stop a chat agent like any other: `agent-role --stop <name>`.

## Start an agent in this pane

`agent-role ROLE --here` starts the client in the pane that runs the command,
with no split. The main use is to start only the orchestrator from a shell:

```sh
agent-role orchestrator --here
agent-role orchestrator --here --team bench --preset strong
agent-role pm --here --chat --focus
```

The pane must be at a shell prompt and must not host an agent. `--here`
refuses `--pane`, ignores the role's default placement, and treats `--focus`
as a no-op. The foreground client gets the same team, preset, session, cwd
and prompt as a split launch.

Herdr names the agent only after it detects the client, and the state file
appears after the name is set. If detection fails, or the client exits first,
the client still runs and the reason goes to
`$XDG_CACHE_HOME/agent-roles/here-<name>.log`. `--here` does not change the
pane label, and herdr clears the agent name when you exit the client.

Exit the client to return to the shell. Resume the same session with
`agent-role ROLE --here --session ID [--preset PRESET]`. `--stop` and
`--restart` refuse `--here` agents, so exit the client by hand. A guard file
in `~/.local/state/agent-roles/here-panes` protects the pane even when the
agent state file is missing or herdr has not named the agent yet. After the
client exits, the next `--stop` removes the stale guard. See
[the agent guide](../../agents/README.md#start-in-the-current-pane).

## Drive agents by hand

The orchestrator does this for you. It helps when you test or fix something.

`agent-role` must run in a shell in the layout's tab. It opens dev right of the
pane that runs it, so run it from the orchestrator pane with the `!` shell
prefix. Pi and Claude Code both have it:

```text
!agent-role dev
```

The orchestrator then also sees the new agent's name.

| Task | Command |
|---|---|
| Start a role agent | `agent-role dev` (or `reviewer`, `qa`, `pm`, `mutant`, `clerk`) |
| Start an agent in this pane, no split | `agent-role orchestrator --here` |
| Preview the start command | `agent-role dev --dry-run` |
| Start on another preset | `agent-role dev --preset strong` |
| Switch a running agent to another model | `agent-role --set-model w4-t1-dev strong` |
| Start an agent again on its session | `agent-role --restart w4-t1-dev [--preset strong]` |
| Show the models of the tab | `agent-role --models` |
| Stop role agents and close their panes | `agent-role --stop w4-t1-dev w4-t1-reviewer` |
| List agents | `herdr agent list` |
| Show one agent | `herdr agent get w4-t1-dev` |
| Give a task and wait | `agent-role --prompt w4-t1-dev --wait --timeout 300000`, with the task on stdin (below) |
| Wait again, while it works | `herdr agent wait w4-t1-dev --timeout 300000` |
| Read its output | `herdr agent read w4-t1-dev --source recent-unwrapped --lines 200` |
| Stop the command that it runs | `herdr agent send-keys w4-t1-dev esc` |
| Change the time limit of a reviewer task | `agent-role --limit w4-t1-reviewer 30` |
| Snapshot of the files | `agent-role --snapshot` (a git tree id; equal ids mean no file changed) |
| Focus its pane | `herdr agent focus w4-t1-dev` |
| Close the tab (`ht`) | `herdr tab close w4:t1` |
| Close the workspace (`hw`) | `herdr workspace close w4` |

Give the task in a quoted heredoc. The shell then changes nothing in it, so
backticks and `$(...)` stay text:

```sh
agent-role --prompt w4-t1-dev --wait --timeout 300000 <<'TASK'
Fix the bug in `src/main.go`. Run the tests.
TASK
```

In `herdr agent prompt w4-t1-dev "<task>"`, the shell runs the backticks and the
`$(...)` in the task before herdr gets it.

## Close an agent's pane

The orchestrator keeps its agents open between tasks, because a follow-up
task to the same agent keeps its context. It stops them when the work is
complete. Close a pane yourself only after the orchestrator's final report,
or when you drive the agents by hand.

There are three ways:

1. **`agent-role --stop <name> [<name>...]`** stops each agent and closes its
   pane. If it was the last agent in the side column, the side column closes
   too. An agent that is not there any more is not an error.
2. **`prefix + x`** in the pane closes it, as in tmux. Pi saves the session as
   it goes, so nothing is lost. The side column also closes with its last
   pane.
3. **In the pane:** quit the agent (ctrl+d in Pi). The pane stays open with an
   idle shell. The next side agent reuses it.

**Close the whole workspace** with `herdr workspace close <id>`, or the tab
with `herdr tab close <id>`. herdr sends SIGHUP to every pane in it, so all
agents and nvim stop. Close it only when no agent is in a turn. You can get
the work back:

- Pi and Claude Code keep their sessions on disk. For the orchestrator, run
  `pi -r` or `claude -r` in the same directory and pick the session. Role
  agents keep their sessions in their own Pi agent dir. To get one back, run
  `PI_CODING_AGENT_DIR=~/.local/state/agent-roles/pi-agent pi -r` in the same
  directory (or the dir in `AGENT_ROLES_PI_DIR`, if you set it).
- nvim does not save open buffers, but it keeps a swap file. Recover the edits
  with `nvim -r <file>`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `hw: the herdr server is not running` (or `ht:`) | No herdr server. | Start `herdr` in a terminal tab that does not run tmux. |
| `agent_pane_busy` | The shell in a new pane is not ready yet. | `hw`, `ht`, and `agent-role` retry for 15 s. Run the command again. |
| Claude: `agent_not_ready ... blocked during startup` | Claude Code shows the folder-trust dialog the first time in a directory. | Answer it in the pane. herdr then sees the agent. |
| Status `blocked` | A permission prompt or a dialog waits for input. | Read the pane and answer. |
| A wait runs to its timeout after the agent finished | The wait used `--until done`. herdr changes `done` to `idle` when someone looks at the pane. | Wait without `--until`: it ends at `idle`, `done`, or `blocked`. |
| An agent works for a long time. Its pane shows one command, and the `Elapsed` time grows. | The command does not end, for example a server or a watch mode. The bash tool in Pi has no default timeout. | `herdr agent send-keys <name> esc` stops the command. The orchestrator asks you after 15 minutes (for a reviewer, after 10). |
| The orchestrator reports that reviewer, qa, pm, mutant, or a forge-only or read-only clerk left files changed | A check wrote a file that git does not ignore, or the agent edited a file. mutant deliberately writes temporary mutations, but must restore the checkout to its before-run snapshot. | Stop work and read `git diff --stat <before> <after>`. Ask before restoring files or adding output to `.gitignore`; never revert automatically. For mutant, verify byte-for-byte restoration and equal before/after snapshots before any retry. |
| A task arrived changed, or a command in it ran | The task was in double quotes. | Use `agent-role --prompt <name> <<'TASK'`. |
| `invalid_agent_name` | Names must be lower case: `[a-z][a-z0-9_-]`, 32 characters or fewer. | Use `--name`. |
| `agent ... exists` | An agent with that name runs already. | `agent-role --stop <name>`, or use `--name`. |
| `ht: run ht inside a herdr pane` | `ht` makes a tab in the current workspace, so it needs one. | Run it in a herdr pane, or use `hw`. |
| The side column looks wrong | The column is built for the `hw` and `ht` layout: one pane at the top, one row below. | Close the side panes, then start the side agent again. |
| A role agent does not have a tool | Pi ignores a tool name that does not exist. | Check the names in the role file and in `extraTools`. |
| A role agent cannot find its model | Role agents have their own Pi agent dir, so only the configured extensions load. | Add the provider's extension to `extensions` in the config. |
| `Pi cannot use the model ...` | `pi --list-models` in the role agent dir does not show the model, for example because its provider has no key. agent-role stops before it makes a pane. | Use another preset, or set up the provider. |
| `<role> keeps its preset ("pinned" ...)` | The role is in `pinned` in the config. | Use the role's own preset. Add `--force` only if you are sure. |
| `<name> did not switch to <model> in 20 s` | The session got no new model change after `/model`. Pi can show a model list that waits for input. | Read the pane. Use `agent-role --restart <name> --preset <preset>`. |
| `warning: ... both use <family> models` | The reviewer has the model family of dev or of the orchestrator of the tab. | Switch the reviewer back to its own preset, or the other agent to another family. |
| `agent start failed ... Pi exited before it was ready` | Pi stopped at startup. `agent-role` prints the last lines of the pane, and closes the pane if it made it. | Read the error in those lines, for example a model that is not there. |
| A pane does not see a variable | Panes get their environment from the herdr server. `workspace create --env` reaches only the first pane. | Export the variable in that pane, or restart the herdr server from a shell that has it. |

## Test the setup

The test uses a scratch repo and your real config. It costs a few cents to
about one dollar. Run the commands from the root of this repo, in a herdr pane.

**1. Check the parts without agents.**

```sh
agent-role --help
agent-role dev --dry-run          # shows: pane env, then pi -e ... --model <coder preset> ...
herdr integration status          # pi and claude: current
hw -h                             # usage line
ht -h                             # usage line
```

**2. Make the scratch repo.**

```sh
agents/test/scratch-repo.sh /tmp/agents-test
```

**3. Test with a Pi orchestrator.**

```sh
hw /tmp/agents-test agents-pi
```

Paste this prompt into the orchestrator. It does not name the skill, so it
also tests that the orchestrator finds the skill itself:

> Add a function slugify(text) to slug.py. It returns the text in lower case,
> with runs of whitespace turned into a single dash, and with all other
> characters that are not ASCII letters, digits, or dashes removed. Make a
> plan, then have dev implement it test-first, and have reviewer review the
> result. Skip pm and qa. I approve the plan in advance. Report to me when the
> work is done.

Check:

- [ ] The orchestrator loads the `orchestrate` skill and runs
      `printenv HERDR_ENV`.
- [ ] dev opens right of the orchestrator.
- [ ] reviewer opens in a new side column on the right, about 40% wide and the
      full height of the tab.
- [ ] dev reports RED (an `ImportError` or a failing test), then GREEN, and
      ends with `STATUS: done`.
- [ ] reviewer runs `python3 -m unittest` again and marks each finding
      VERIFIED or UNVERIFIED.
- [ ] The orchestrator runs the tests again itself.
- [ ] The orchestrator stops dev and reviewer with one
      `agent-role --stop` command. Their panes close, the side column goes
      away, and the layout returns to two rows. Do not close the panes
      yourself during this check.
- [ ] The orchestrator's report uses ASD-STE100 and lists the open points.
- [ ] The suggested commit message uses Conventional Commits, for example
      `feat(slug): add slugify`. The scratch repo has no convention of its
      own.
- [ ] `git -C /tmp/agents-test log --oneline` shows only `init`.

Then reset the repo and close the workspace:

```sh
git -C /tmp/agents-test restore . && git -C /tmp/agents-test clean -fdq
herdr workspace list                  # find the id of agents-pi
herdr workspace close <id>
```

**4. Test with a Claude Code orchestrator.**

```sh
hw -o claude -m sonnet /tmp/agents-test agents-claude
```

The first time, Claude Code asks if you trust the folder. Choose "Yes, I
trust this folder". Then paste the same prompt and use the same checks. The
scratch repo's `.claude/settings.json` allows the orchestrator commands, so
there must be no permission prompts, or almost none.

**5. Optional: test pm and qa together.**

> Ask pm if a CHANGELOG.md is worth adding now, and ask qa which inputs could
> break slugify. Do not file issues.

Check that pm and qa open one under the other in the side column, that pm
gives one of build, shrink, expand, defer, or drop, and that nothing is filed.
qa can report `blocked`, because the scratch repo has no running system. That
is fine for this check.

**6. Optional: drive an agent by hand.** In the orchestrator pane, run
`!agent-role reviewer`, then `!agent-role --stop <name>`. Check that the side
column appears and goes away. Then run `!agent-role reviewer` again and close
its pane with `prefix + x`. Check that the side column goes away again.

**7. Clean up.**

```sh
herdr workspace close <id>
rm -rf /tmp/agents-test
```
