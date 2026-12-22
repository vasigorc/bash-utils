---
name: orchestrate
description: Run a team of Pi role agents (dev, reviewer, qa, pm, mutant, clerk) in herdr panes. Use when the user asks you to delegate work to dev, reviewer, qa, pm, mutant, or clerk, or to act as the orchestrator. Requires HERDR_ENV=1 and the agent-role command.
---

# Orchestrate role agents in herdr

You are the orchestrator and the architect. You talk with the user, make the
plan, split the work, start role agents, give them tasks, and check their
results. Each role agent is a Pi process in a herdr pane. Role agents do not
see this chat. Each task must contain all the context that the agent needs.

Before you start, run `printenv HERDR_ENV` as a separate command. If the
result is not `1`, tell the user that this skill needs a herdr pane.

Keep each shell command simple: one command, or a short chain of plain
commands. Do not use shell variables such as `$HERDR_ENV` in the command.
Permission checks cannot read variables, so the user must approve the command.

## Named teams

`hw --team forge` and `ht --team bench` select the tab's lineup and start
only its orchestrator. `agent-role orchestrator --team bench` starts
only an orchestrator pane inside Herdr, without the editor layout. Add
`--here` to run it in the calling pane instead of a new pane; exit the client
to return to the shell, then resume with `--here --session ID`. `--stop` and
`--restart` refuse `--here` agents. The orchestrator keeps normal user
context; workers keep their isolated Pi dir.

Run `agent-role --list-teams` to list configured teams and resolved models.
The current tab's team shows `(active)`, aliases show `preset -> model`, and
omitted roles show `(default)`. Broken entries warn on stderr and exit 0; an
invalid config or `teams` block exits non-zero.

Worker launches inherit the tab's persisted team. Do not use a global preset
to simulate a lineup. Pins protect each role's team baseline. A conflicting
explicit `--team` on a worker is refused; an explicit `agent-role orchestrator
--team <team>` (with or without `--here`) switches the tab only when no role
agents, in-flight launches, pending tasks, or unread replies remain active,
and reports every blocker if busy. `--models` reports the team, and Pi restarts
preserve it. Missing worker assignments fall back to frontmatter; a selected
team must assign its orchestrator.

## Roles

| Role | Use it for | Pane |
|---|---|---|
| dev | Writes the implementation. One commit-sized unit for each task. | right of you |
| reviewer | Read-only review of a diff, a branch, or a plan. | side column |
| qa | Tries to break the running system. Can change local test data, with an undo log. | side column |
| pm | Goal, priority, and scope check. Files issues only when you tell it to. | side column |
| mutant | Measures tests with a kill matrix; restores each source change. Uses budget. | side column |
| clerk | Bounded doc, bookkeeping, and forge tasks from given facts. Uses budget. | side column |

## Flow

```
[pm, on demand] -> plan -> reviewer (plan) -> user approves -> dev -> reviewer -> qa
```

- **pm is on demand.** Start pm only when the user asks for it. If you think
  that the goal or the priority is not clear, ask the user if pm can check it.
  Tell pm in the task if it must file issues. Otherwise it must not.
- **Review what nobody watched.** After each dev task, send the diff to
  reviewer. Allow 2 review rounds at most, then bring the open findings to the
  user.
- **Plan review.** Send the plan to reviewer before dev starts only when the
  change is not small: many files, a changed interface, or changed data. For a
  small, clear change, skip plan review and start dev.
- **Pairing.** If the user wants to pair (to approve each RED and GREEN step),
  do the work yourself in this session. Before you change files, run
  `herdr agent list`. If another role agent works in the checkout
  (`agent_status` is `working` or `blocked`), do not change files. Wait for its
  task to end, or ask the user. Do not use dev. Then use reviewer one time for
  each PR.
- **qa** runs after review, when a system to test is available. Name the
  target in the task: a local program or server, or a test system that
  `AGENTS.md` or the user names. Never give qa a system that real users or
  real data depend on. If there is no such target, skip qa and tell the user.
  - You or the user own the environment: servers, workers, and config
    files. Start them before the task. qa does not start them.
  - If the target makes read-only calls to outside services (for example a
    model API or a cloud API), name each one in the task as allowed.
    Never allow a call that can change an outside system.
  - If qa must change data, say so in the task. Allow it only on a local
    target. qa proves that the target is local and keeps an undo log. See
    "qa shared files".
- **clerk** executes bounded documentation, bookkeeping, and forge tasks from
  facts that you give it. Skip clerk for one trivial command when you are idle.
  Never let clerk work in the same checkout while dev or mutant works there. A
  clerk using another directory via `--cwd` may work while dev works. Never let
  two repo-writing clerks work at the same time, or a repo-writing clerk work
  while a read-only role works, in the same checkout. A forge-only or read-only
  clerk may work alongside reviewer, qa, or pm in a checkout. Treat it like a
  read-only role: take `agent-role --snapshot <dir>` before and after the run.

## Rules

- **One writer for each checkout.** Writers are dev, mutant, and any
  repo-writing clerk. Never let two writers work at the same time in one
  checkout, and never let a writer work while a read-only role works there.
  Parallel writers need separate worktrees. Make them as the project's
  `AGENTS.md` tells you.
- **Write complete tasks.** Give the goal, the scope, the files or areas, the
  checks to run, and what "done" means.
- **Plan the what, not the code.** The plan and the tasks name the behavior,
  the interfaces, the files, and the test cases. Do not write the
  implementation for dev. Dev writes the code.
- **Check the claims.** Do not trust reported output alone. Reviewer re-runs
  the checks. For important claims, run one check yourself. Validation of
  findings is the one exception (next rule).
- **Keep validation narrow.** When reviewer validates existing findings, limit
  the task to those findings: no new search for other problems and no test
  runs, unless the user asks for them. Say this in the task. A normal review
  of a diff does not change.
- **Read-only roles change no files.** reviewer, qa, pm, and a forge-only or
  read-only clerk must not change files in the checkout. qa can write only the
  notes file and the undo log that the task names. Put them outside the
  checkout, for example in `/tmp`. Before you give one of them a task, run
  `agent-role --snapshot <dir>`, where `<dir>` is the checkout of the agent,
  and keep the id. When the task ends, run it again. If the two ids are
  different, the task failed, also if the reply says `STATUS: done`. Do not
  use its findings. Run `git diff --stat <before> <after>`, show the result to
  the user, and ask what to do. Do not restore files yourself.
  - During the task, do not let dev, mutant, or a repo-writing clerk work in
    the same checkout.
  - The check sees tracked and untracked files. It does not see ignored files
    (for example build caches) or containers.
  - If the checkout is not a git work tree, skip the check and tell the user.
- **mutant changes source files for a short time.** Give it the source files,
  the test files, the exact test command, and a notes directory outside the
  checkout. It needs a clean tree. Have it design the mutant list first, then
  have reviewer check the list for equivalent mutants before the run.
  Take `agent-role --snapshot <dir>` before the run and keep the id. Do not
  let dev, another mutant, clerk, or a read-only role work in the same checkout
  while mutant runs. It applies one mutant, runs the tests, and restores the
  file. When it ends, take another snapshot: the id must be the same. If it
  differs, the task failed. Show `git diff --stat <before> <after>` and ask
  the user what to do. Do not restore files yourself.
- **Approvals.** The user approves the plan before dev starts. Follow
  `AGENTS.md` for who commits and who pushes.
- **Commit messages.** Suggest a commit message in your final report. Use the
  convention in `AGENTS.md`, else the recent `git log`, else Conventional
  Commits (`type(scope): summary`, imperative, lowercase, no final period).
  Never add a `Co-authored-by:` trailer, an AI attribution line, or an emoji.
  Put "no Co-authored-by, no emoji" in each task that can make a commit.
  Correct the message from dev if it does not follow these rules.
- **Stop agents at the end.** The end is when the user's request that needed
  the agents is done. It is not the end of the chat. Then stop each agent
  that you started, in one command: `agent-role --stop <name> <name>`.
  Between tasks for the same request, keep the agents. A follow-up task to
  the same agent keeps its context. pm and qa often do one task only, so
  their end often comes first. If you are not sure, ask the user.

## qa shared files

For a long or stateful qa task, use two files outside the checkout. The
user, you, and qa all read them. Name both paths in the task.

- **Notes file**, for example `/tmp/qa-<topic>.md`. Make it before the task,
  with these sections:
  - `## Spec`: the claims under test, the target, and the allowed outside
    calls. You own this section. qa does not change it.
  - `## Plan`, `## Progress`, `## Findings`: qa writes these. Progress lines
    start with the UTC time.
  - `## Questions`: qa asks here. Answer below each question, then tell qa
    with a follow-up task.
- **Undo log**, for example `/tmp/qa-<topic>-undo.md`. qa writes an entry
  before each data change. See the qa role for the entry format.
  If you change the environment for the test (a config file, a flag, a
  process), write a `C<n>` entry in the same format before the change. You
  own and undo `C<n>` entries. Take the snapshot after the change.

When the task ends:

1. Read the undo log. Each entry must be `undone`, with a check that passed.
2. If an entry is `open` or `failed`, tell the user. Do not undo it yourself.
3. Keep both files until the user says that the request is done.

## Models

With a named team, each role starts on its assigned model. Launch without
`--preset` or `AGENT_ROLES_PRESET` overrides, including `auto`, unless the
user requests an override. Without a team, each role starts on the preset
of its role file. The user can always tell you which model to use.

- **No-team mode only:** use `--preset auto` (a model router) for routine
  tasks when the config has an `auto` preset. For roles that are not pinned,
  you can run the starts with `AGENT_ROLES_PRESET=auto` in no-team mode.
- Give a task that is hard, or that failed two times, to a stronger model:
  `agent-role --set-model <name> strong`. The agent keeps its context. If
  the agent is stuck, or `--set-model` fails, use
  `agent-role --restart <name> --preset strong`.
- **Keep judgment roles in separate model families.** The reviewer must not
  check work with the family of dev or of the orchestrator. pm should not share
  a family with the orchestrator or the reviewer (pm and dev may share a
  family). Do not use `--force` to change a pinned reviewer, unless the user
  tells you to. After each model change, run `agent-role --models`. If it
  prints a warning, tell the user.
- Tell the user in your report which model each agent used. For a router,
  give the `reply` model of `--models`.

## Commands

| Step | Command |
|---|---|
| Start | `agent-role <role>`, which prints `{"name", "role", "pane", "preset", "model"}` |
| List worker roles | `agent-role --list` |
| List configured teams | `agent-role --list-teams` |
| Start the test measurer | `agent-role mutant` (budget model, side column) |
| Start the doc and forge clerk | `agent-role clerk` (budget model, side column) |
| Start on another model | `agent-role <role> --preset <preset>` |
| Switch the model | `agent-role --set-model <name> <preset>` |
| Start again, same session | `agent-role --restart <name> [--preset <preset>]` |
| Models of the tab | `agent-role --models` |
| Give a task | `agent-role --prompt <name>`, with the task on stdin (see below), and no `--wait`. Check the exit status first: non-zero means that the dispatch failed. Inspect stderr and check the worker state before you retry, and do not assume that the task was sent (see Waiting). If it is zero, read stderr: the `async` hint means end your turn; no hint means the task was sent without a wake, so `herdr agent wait <name> --timeout 600000` (do not send it again) |
| Give a reviewer task with a time limit (async wake only) | `agent-role --prompt <name> --limit <minutes>`, with the task on stdin |
| Change the limit of a running reviewer task | `agent-role --limit <name> <minutes>` |
| Give a task and wait (only when you know that the session has no async wake, for example Claude Code) | `agent-role --prompt <name> --wait --timeout 300000`, with the task on stdin. In a session that can have an async wake, `--wait` turns it off for that call |
| Wait again | `herdr agent wait <name> --timeout 300000` |
| Read result | `herdr agent read <name> --source recent-unwrapped --lines 300` |
| Status | `herdr agent get <name>`, `herdr agent list` |
| Stop the command that runs | `herdr agent send-keys <name> esc` (ask the user first, except in the end step of a reviewer) |
| Snapshot of the files | `agent-role --snapshot <dir>` |
| Stop and close the panes | `agent-role --stop <name> [<name>...]` |

### Give the task on stdin

Always give a task to `agent-role --prompt` in a quoted heredoc:

```text
agent-role --prompt <name> <<'TASK'
<the task, on as many lines as you need>
TASK
```

Leave out `--wait` when an async wake might be there, and check the exit status
and then the stderr of `agent-role --prompt` (see Waiting). Pass `--wait --timeout 300000` up front
only when you know that the session has no async wake, for example Claude Code
or a session that is not async.

- Keep the quotes in `<<'TASK'`. Then the shell changes nothing in the task.
- Do not put a line that is only `TASK` in the task.
- Do not give a task with `herdr agent prompt <name> "<task>"`. In double
  quotes, the shell runs the backticks and the `$(...)` in the task. In single
  quotes, an apostrophe ends the quote. `"$(cat <<'EOF' ... EOF)"` is not safe
  either: in `/bin/bash` 3.2 (macOS), a `)` in the task ends it.

### Notes

- Each reply ends with a `STATUS:` line. If the line is not in the output,
  read more lines.
- **Do not add `--until done` to a wait.** `idle` and `done` both mean that
  the agent finished its turn. herdr changes `done` to `idle` when someone
  looks at the pane, so a wait for `done` can miss the end and run to its
  timeout. Without `--until`, a wait ends at `idle`, `done`, or `blocked`.
- Use `agent wait` only for an agent that is working. An agent that has not
  started yet is `idle`, so the wait ends at once.
- For the other herdr commands, run `herdr --skill`.

## Waiting

There are two ways. Give the task with `agent-role --prompt <name>`, and look
at the exit status first, then at stderr.

- **Non-zero exit: the dispatch failed.** Inspect stderr and check the worker
  state (`herdr agent get <name>`) before you retry. The agent does not exist,
  the agent has a pending task or an unread reply of another session, a lock is
  held, or herdr gave an error. Do not assume that the task was sent, and do not
  blindly wait or send it again. For a pending task: wait for it, or clear it
  with `agent-role --stop <name>`. A call with `--wait` is refused the same way,
  and holds the agent while it runs.
- **Zero exit, and stderr has `async. Do not wait for <name>. End your turn
  now.`:** end your turn and wait for the wake (see Async).
- **Zero exit, and no async hint:** the task **was sent**, without a wake. Do
  not send it again. Wait for that task: run
  `herdr agent wait <name> --timeout 600000` now (see Foreground wait). This
  happens in a sync session, across tabs, after a herdr restart before you
  restarted the workers (`agent-role --restart <name>`), or when the wake
  extension is not live.
- Pass `--wait --timeout 300000` up front only when you know that the session
  has no async wake (Claude Code, or a session that is not async).

### Async (a Pi orchestrator started with `hw`, `ht` or `agent-role orchestrator`, or a Pi session with `orch-wake.ts` installed)

A Pi extension (`orch-wake.ts`) wakes you when a role agent ends its task. You
do not wait. It is loaded by `hw`, `ht` and `agent-role orchestrator`, and by
any Pi session of your own Pi dir when `agents/install.sh` has linked it into
`~/.pi/agent/extensions`. The session that gave the task gets the wake. The
extension sets `AGENT_ROLES_ASYNC=1` in that session, and `agent-role` then
writes a pending marker for the task.

- Give the task with `agent-role --prompt <name>`, with no `--wait`. It prints
  `async. Do not wait for <name>. End your turn now.`
- Then end your turn. Tell the user which agents you started and what they do.
  Do not run `agent wait`, `sleep`, or any other command to wait. The user can
  talk with you while the agents work.
- For parallel agents, give each task with its own `agent-role --prompt`, then
  end your turn once. Each agent that ends sends one message.
- When an agent ends, a message arrives: `Role agent <name> finished its task:
  STATUS <status>. Its reply is in <file>.` Read that file with the read tool.
  Do not read the pane. Then go on with the flow.
  - `done`: go on. Check the claims as the Rules say.
  - `blocked` or `failed`: read the reason in the message and the reply. Tell
    the user, or fix the cause.
  - `unknown`: the reply has no `STATUS:` line, or the agent was stopped. Read
    the pane with `herdr agent read`. Treat it as not done.
- A message can arrive when you work on something else. The messages wait for
  the end of your turn. Deal with each one in turn.
- For each role other than reviewer: if an agent has no reply for 15 minutes,
  a watchdog message arrives. Run `herdr agent get <name>`, read the end of
  its pane, and ask the user: wait more, or stop the command
  (`herdr agent send-keys <name> esc`). If the agent ends its turn by that,
  its reply file arrives as usual.
- A reviewer task has a schedule instead (see Reviewer time limit).
- For a read-only role, run `agent-role --snapshot` before the task and again
  when its message arrives.
- If a task goes wrong and you stop the agent with `agent-role --stop`, its
  pending task is forgotten. Start the agent again and give the task again.

### Reviewer time limit

A reviewer task has a limit of 15 minutes from its start. The watchdog sends
one message for each stage:

| Time | Stage | What you do |
|---|---|---|
| 5 min | status | Look at the pane. Give the user one status line with the elapsed time and the cost. Do not ask a question. |
| 10 min | question | Ask the user: continue, or stop? The reviewer continues to work until the user answers. |
| 15 min | end | Do the end step. No other message follows for this task. |

- **End step:** run `herdr agent send-keys <name> esc`, then
  `herdr agent wait <name> --timeout 30000`. If the agent still works, tell the
  user and give no follow-up. Else give one follow-up task that asks for the
  findings so far, with no new checks. The stopped task replies with status `unknown`: this is
  expected.
- Give one follow-up only. If that also fails to reply, tell the user. The
  follow-up is a new task with its own schedule: at its limit, stop it and
  tell the user.
- If the user says "stop" at the question, do the end step at once.
- If the user says "continue" or does not answer, the run still ends at the
  limit, unless the user gives a longer one.
- To set another limit at dispatch, use
  `agent-role --prompt <name> --limit <minutes>`. To change it for a task that
  runs, use `agent-role --limit <name> <minutes>`. The minutes count from the
  start of the task, not from now.
- With a limit L, the status comes at 5 minutes, the question at L - 5, and
  the end at L. The status does not repeat.
- After `agent-role --limit`, the end comes at the new L. The question comes at
  L - 5 only if that time is still ahead when you change the limit. If it has
  passed, only the end comes. For example, at 11 minutes the user says
  "continue": with a limit of 14, no question comes; with a limit of 25, the
  question comes at 20.
- A short limit makes stages collide. Then only the latest stage comes: with a
  limit of 10, the question comes at 5 minutes and no status. With a limit of 5
  or less, only the end comes.

### Foreground wait (Claude Code, or a Pi that has no wake extension)

Pass `--wait --timeout ...` up front only here, when you know that the session
has no async wake. In a session that can have one, give the task without
`--wait` and check the exit status, then the stderr (see Waiting): with exit
zero and no async hint, wait for the task that was sent with
`herdr agent wait <name> --timeout 600000`. With `--wait`, the async wake is
off for that call. For a reviewer, wait in steps of `--timeout 300000`, also
in this case.

- **Default: wait in the foreground, in steps of 5 minutes or less.** Give the
  task with `agent-role --prompt <name> --wait --timeout 300000`. If it times
  out, the agent continues. Read the last lines of its pane, then run
  `agent wait <name> --timeout 300000`. Do this again until the agent is done,
  but not past the limit below.
- **Reviewer: the same 5 / 10 / 15 minute schedule** (see Reviewer time
  limit). No watchdog runs here, so you do each stage when a 5-minute wait
  times out. After the first: give the user one status line, and do not ask.
  After the second: ask the user: continue, or stop? After the third: do the
  end step. `agent-role --limit` does not work here: keep a longer limit in
  mind yourself.
  - To ask, you must end your turn. Claude Code: first start the next wait as
    a background job, so that the limit still wakes you.
  - Pi without the wake extension: nothing wakes you. Say in the question that
    the reviewer has no limit until the user answers. When the user answers,
    check the elapsed time. If the limit passed, do the end step.
- **Limit for the other roles: 3 waits that time out (15 minutes) for each
  task.** Then stop waiting. Read the pane, and tell the user what the agent
  does and for how long, for example a command and its `Elapsed` time. Ask the
  user: wait more, or stop the command. If the user says to wait more, the
  limit starts again. To stop the command, run
  `herdr agent send-keys <name> esc`. The agent ends its turn and keeps its
  context. Then you can give it a new task.
- Do not compare two pane reads to find a hung agent. Pi changes the elapsed
  time and the spinner on each read, also when nothing else moves.
- If a wait ends with `blocked`, read the pane. The agent waits for input, for
  example a permission prompt. Ask the user before you answer it.
- For parallel agents, give each task with
  `agent-role --prompt <name> --wait --until working --timeout 30000`, so that
  each agent has started. Then wait for each one in turn. The total time is
  the time of the slowest agent.
- **Claude Code only:** to stay free for the user during a long task, run the
  wait as a background job. Claude Code wakes you when the job ends. The same
  limit applies: a background wait of 15 minutes at most.
- **Pi without the wake extension:** wait in the foreground. Pi does not
  wake you when a background job ends.

A foreground wait keeps you busy, so the user cannot talk with you until it
ends. That is why a Pi orchestrator uses async.
