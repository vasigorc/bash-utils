// Orchestrator side of async replies. Loaded by hw/ht and agent-role for a Pi
// orchestrator, or globally from ~/.pi/agent/extensions (see agents/install.sh).
//
// Watches <state>/replies/<prefix>/ for reply files from role agents. Each
// new reply wakes the orchestrator with a short message that names the agent,
// its status, and the reply file. The orchestrator reads the file. A watchdog
// warns when a task stays pending for too long. A reviewer task has a schedule
// of alerts instead (see dueStage). The extension only sends messages: it never
// stops an agent.
//
// The extension does nothing, and exports nothing, until a session starts in
// an interactive Pi terminal (session_start). It stays off in a role agent (a
// task or a chat agent, or any session in a role agent dir), so a global
// install is safe, and so is a probe such as `pi --list-models`.
//
// Only a running watcher can wake a session. When it is ready (directories,
// watcher file, watcher and timers are up), the extension writes
// <state>/watchers/<prefix>/<pid>.json (with the start time of this process and
// a random token) and exports AGENT_ROLES_ASYNC, AGENT_ROLES_ASYNC_PREFIX,
// AGENT_ROLES_ASYNC_PID, AGENT_ROLES_ASYNC_TOKEN and AGENT_ROLES_ASYNC_SESSION.
// agent-role --prompt checks the file, the process (pid and start time), the
// token and the session before it promises a wake. All go away at shutdown. The
// first scan of old replies runs only after that: a startup that fails has
// consumed no reply.
//
// A pending marker of mode sync belongs to a call with --wait: the caller
// waits in the foreground, so the watchdog does not look at it. (agent-role keeps
// those in sync/, not here; the check is for a marker of another version.)
//
// The marker of agent-role also names the role of the agent, its session (for
// the cost of the task) and, for a reviewer, a time limit (limit_minutes, with
// limit_set_at when agent-role --limit set it). A marker without a role (an
// older agent-role) is not a reviewer task. The last stage sent for a reviewer
// task is in stages/<prefix>/<marker file name>, so no other session, and no
// later one, sends it again.
//
// Every move of a reply, and every stage of a reviewer task, is made under the
// lock of its worker (withWorkerLock: locks/<prefix>/<name>.lock, the flock(2)
// lock that agent-role takes for --prompt, --limit and --stop). A locked worker
// is skipped until the next poll.
//
// A reply goes replies/ -> claiming/ (before its wake is sent: one watcher wins
// the rename) -> handled/ (when Pi has written the wake to the session
// transcript, at message_end). A wake that does not get there gives the reply
// back to replies/ (see the comment at inFlight), also at shutdown, and a claim
// of a watcher that was killed is given back by the next watcher.
// AGENT_ROLES_ACK_TIMEOUT_MS (default 30 s) is how long a wake that Pi has not
// taken can wait. A wake that Pi queued waits behind its turn.
//
// Ownership: agent-role --prompt records the Pi session of the caller in
// caller_session. A session with another id leaves the reply alone. A record
// without caller_session (older marker, or a hand-made file) belongs to every
// session of the tab.
//
// Environment:
//   AGENT_ROLE_PREFIX      tab prefix (default: from HERDR_TAB_ID, w4:t1 -> w4-t1)
//   AGENT_ROLES_STATE_DIR  state root (default ~/.local/state/agent-roles)
//   AGENT_ROLES_PI_DIR     Pi agent dir of role agents (default <state>/pi-agent)
//   AGENT_ROLES_WATCHDOG_MS  pending limit in ms (default 15 minutes). Not for
//                          the stages of a reviewer task.
// An empty value counts as not set.
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_WATCHDOG_MS = 15 * 60_000;
// How long a reply that was given back waits before its wake is sent again.
const RETRY_PAUSE_MS = 1_500;
// agent-role writes this file into every role agent dir it prepares.
const WORKER_DIR_MARKER = ".agent-roles-worker-dir";
const SAFE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Process-wide: this file can load twice (a global install and -e). Pi
// deduplicates extension paths with path.resolve, not realpath.
const ACTIVE = Symbol.for("agent-roles.orch-wake.active");
const TOKENS = Symbol.for("agent-roles.orch-wake.tokens");

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

// A string field, or "". Never an object: it would run its toString.
const strField = (obj: Record<string, unknown>, key: string): string =>
  typeof obj[key] === "string" ? (obj[key] as string) : "";

// The start time of a process (ps lstart), to tell it from a later process
// that has the same pid. "" when ps cannot say.
//
// ps lstart is locale-dependent: it is "Wed Dec  9 10:20:17 2026" under C but
// "Wed  9 Dec 10:20:17 2026" under an en_US-style locale. A record written in
// one locale and read in another would look like a different process, which
// must never declare a live watcher dead. So the value written is pinned to
// the C locale, and a record is compared tolerantly (procStartMatches).
function psLstart(pid: number, env: NodeJS.ProcessEnv): string {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env,
    }).trim();
  } catch {
    return "";
  }
}

// The locale-independent identity written to the watcher file.
export function getProcStart(pid: number): string {
  return psLstart(pid, { ...process.env, LC_ALL: "C", LANG: "C", LC_TIME: "C" });
}

// The ambient-locale form, for a record written by an already-running older
// process that did not pin the locale.
function getProcStartAmbient(pid: number): string {
  return psLstart(pid, process.env);
}

// Weekday, month, day, time, year, in a fixed order. The C form and a
// day-first form of the same instant map to the same string. An unexpected
// shape is returned unchanged.
export function canonProcStart(s: string): string {
  const t = s.split(/\s+/).filter(Boolean);
  if (t.length !== 5) return s;
  const [w, a, b, time, year] = t;
  const [month, day] = /^[A-Za-z]/.test(a) ? [a, b] : [b, a];
  return [w, month, day, time, year].join(" ");
}

// True when the recorded start time is that of pid: the C form, the ambient
// locale form, or any shape that canonicalizes to the same instant. False when
// it differs or cannot be read.
export function procStartMatches(pid: number, recorded: string): boolean {
  if (!recorded) return false;
  const now = getProcStart(pid);
  if (now && now === recorded) return true;
  const ambient = getProcStartAmbient(pid);
  if (ambient && ambient === recorded) return true;
  return now !== "" && canonProcStart(now) === canonProcStart(recorded);
}

// --- The lock of a worker: <state>/locks/<prefix>/<name>.lock --------------------
// A kernel lock, flock(2), on the open file: the lock that agent-role takes for
// --prompt and --stop (see acquire_task_lock there). It belongs to the open file
// description, so it is released when the fd is closed, when the process exits
// and when it is killed: there is no stale lock. The file is never removed.
// Node has no flock: perl (or python3) does it on our fd, passed as fd 3. The
// lock stays after the helper exits, because the fd is ours too.
const FLOCK_PERL = 'use Fcntl ":flock"; open(my $fh, ">&=", 3) or die $!; flock($fh, LOCK_EX | LOCK_NB) or exit 11;';
const FLOCK_PYTHON =
  "import fcntl, sys\ntry:\n    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept OSError:\n    sys.exit(11)";

// true: the lock on fd is ours. false: another holder has it, or there is no
// tool to lock with (then no move is made: agent-role cannot lock either).
function flockNb(fd: number): boolean {
  for (const [cmd, args] of [
    ["perl", ["-e", FLOCK_PERL]],
    ["python3", ["-c", FLOCK_PYTHON]],
  ] as [string, string[]][]) {
    try {
      execFileSync(cmd, args, { stdio: ["ignore", "ignore", "ignore", fd] });
      return true;
    } catch (e: any) {
      if (e?.code === "ENOENT") continue; // no such tool: try the next
      return false; // 11: busy (or the tool failed)
    }
  }
  return false;
}

// How long a wake can wait for Pi to take it, before it is sent again.
function ackLimit(raw: string | undefined): number {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : 30_000;
}

function watchdogLimit(raw: string | undefined): number {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : DEFAULT_WATCHDOG_MS;
}

// --- The schedule of a reviewer task ------------------------------------------
// A status message at 5 minutes, a question for the user 5 minutes before the
// limit, and at the limit (default 15 minutes, see agent-role --limit) the
// order to end the run. In this order: no stage goes out after a later one.
const STAGES = ["status", "ask", "end"] as const;
type Stage = (typeof STAGES)[number];
const REVIEW_STATUS_MIN = 5;
const REVIEW_ASK_BEFORE_MIN = 5;
const REVIEW_LIMIT_MIN = 15;

// The last stage sent for a task, and the limit that it was sent for.
interface SentStage {
  identity: string;
  limit: number;
  stage: Stage;
}

// The latest stage that is due at this age. A stage at 0 minutes or less does
// not exist: a limit of 5 minutes or less has no question. changedAtMs is the
// age of the task when agent-role --limit set this limit (NaN: not changed). If
// the question time had passed then, the user just answered: only the end comes.
function dueStage(ageMs: number, limit: number, changedAtMs: number): Stage | undefined {
  const due = (min: number) => min > 0 && ageMs >= min * 60_000;
  if (due(limit)) return "end";
  const askMin = limit - REVIEW_ASK_BEFORE_MIN;
  if (changedAtMs >= askMin * 60_000) return undefined;
  if (due(askMin)) return "ask";
  return due(REVIEW_STATUS_MIN) ? "status" : undefined;
}

function stageText(stage: Stage, name: string, ageMs: number, limit: number, cost: number | undefined): string {
  const spent = cost === undefined ? "cost unknown" : `cost so far $${cost.toFixed(2)}`;
  const head = `Reviewer ${name}: ${Math.round(ageMs / 60000)} minutes elapsed, ${spent}.`;
  switch (stage) {
    case "status":
      return (
        `${head} Look at its pane: herdr agent read ${name} --source recent-unwrapped --lines 60. ` +
        `Give the user one status line. Do not ask a question.`
      );
    case "ask":
      return (
        `${head} The limit is ${limit} minutes. Ask the user: continue, or stop? ` +
        `The reviewer continues to work until the user answers.`
      );
    case "end":
      return (
        `${head} The limit of ${limit} minutes is reached. End the run now: herdr agent send-keys ${name} esc. ` +
        `Then wait for it to stop: herdr agent wait ${name} --timeout 30000. ` +
        `If it still works, tell the user and give no follow-up. ` +
        `Else give one follow-up task that asks for the findings so far, with no new checks. ` +
        `If this task is that follow-up, do not give another one: tell the user. ` +
        `This is the last alert for this task.`
      );
  }
}

// The cost of one line of a Pi session file: an assistant message since `since`.
function lineCost(line: string, since: number): number {
  try {
    const e = JSON.parse(line);
    if (e?.type !== "message" || e.message?.role !== "assistant" || !(Date.parse(e.timestamp) >= since)) return 0;
    const total = e.message.usage?.cost?.total;
    return Number.isFinite(total) ? total : 0;
  } catch {
    return 0; // a half-written line
  }
}

// The cost of a task since `since`, from the session file of its agent:
// <session_dir>/sessions/<cwd>/<time>_<session>.jsonl. undefined: the file
// cannot be found or read. It reads the whole file: call it only for an alert.
function taskCost(info: Record<string, unknown>, since: number): number | undefined {
  const dir = strField(info, "session_dir");
  const session = strField(info, "session");
  if (!dir || !session) return undefined;
  try {
    const sessions = path.join(dir, "sessions");
    const file = fs.readdirSync(sessions, { recursive: true, encoding: "utf8" }).find((f) => {
      const base = path.basename(f);
      const sep = base.indexOf("_"); // the time has no "_", a session id can
      return sep > 0 && base.slice(sep + 1) === `${session}.jsonl`;
    });
    if (!file) return undefined;
    return fs
      .readFileSync(path.join(sessions, file), "utf8")
      .split("\n")
      .reduce((sum, line) => sum + lineCost(line, since), 0);
  } catch {
    return undefined;
  }
}

// Write a file so that a reader sees all of it or none of it. The temp file is
// new (O_EXCL, so never through a link) and goes away on an error.
function writeAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    let fd: number;
    try {
      fd = fs.openSync(tmp, "wx", 0o600);
    } catch (e: any) {
      if (e?.code === "EEXIST" && attempt < 10) continue;
      throw e;
    }
    try {
      fs.writeSync(fd, data);
      fs.closeSync(fd);
      fd = -1;
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already closed */
        }
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* nothing to remove */
      }
      throw e;
    }
  }
}

// The path with links resolved. A file or dir that is not there yet (Pi writes
// the session file late) keeps its name below the nearest dir that is there.
function realPath(plain: string): string {
  const rest: string[] = [];
  for (let cur = plain; ; cur = path.dirname(cur)) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch {
      if (path.dirname(cur) === cur) return plain;
      rest.push(path.basename(cur));
    }
  }
}

// The paths that name this file: as given, and with links resolved.
function pathForms(p: string): string[] {
  const plain = path.resolve(p);
  return [...new Set([plain, realPath(plain)])];
}

// True when file is dir or is below it. The trailing separator keeps
// pi-agent2 out of pi-agent.
const inside = (file: string, dir: string): boolean =>
  `${file}${path.sep}`.startsWith(`${dir}${path.sep}`);

// True when a parent dir (up to 5 levels) of the file has the worker marker.
// Pi keeps sessions in <agent dir>/sessions/<cwd>/<file>, so 5 is enough.
function underMarkedDir(file: string): boolean {
  for (const form of pathForms(file)) {
    let dir = path.dirname(form);
    for (let i = 0; i < 5; i++) {
      if (fs.existsSync(path.join(dir, WORKER_DIR_MARKER))) return true;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return false;
}

export default function (pi: ExtensionAPI) {
  const prefix =
    process.env.AGENT_ROLE_PREFIX ||
    (process.env.HERDR_TAB_ID || "").toLowerCase().replace(/[^a-z0-9]/g, "-");
  // An empty prefix: not in a herdr tab. A mode: an active role agent. An
  // unsafe prefix would reach outside the state dirs.
  if (!prefix || !SAFE_COMPONENT.test(prefix) || process.env.AGENT_ROLE_MODE) return;
  const xdgState = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const stateRoot = path.resolve(
    process.env.AGENT_ROLES_STATE_DIR || path.join(xdgState, "agent-roles"),
  );
  // Every place where agent-role can keep the Pi dir of role agents.
  const workerDirs = [
    ...(process.env.AGENT_ROLES_PI_DIR ? [process.env.AGENT_ROLES_PI_DIR] : []),
    path.join(stateRoot, "pi-agent"),
    path.join(xdgState, "agent-roles", "pi-agent"),
  ].flatMap(pathForms);
  const watchdogMs = watchdogLimit(process.env.AGENT_ROLES_WATCHDOG_MS);
  const repliesDir = path.join(stateRoot, "replies", prefix);
  const handledDir = path.join(stateRoot, "handled", prefix);
  const claimingDir = path.join(stateRoot, "claiming", prefix);
  const locksDir = path.join(stateRoot, "locks", prefix);
  const pendingDir = path.join(stateRoot, "pending", prefix);
  const stagesDir = path.join(stateRoot, "stages", prefix);
  const watcherFile = path.join(stateRoot, "watchers", prefix, `${process.pid}.json`);
  // The last task identity of each pending file that got a watchdog alert.
  const alerted = new Map<string, string>();
  // The last stage sent for each reviewer task, also in stagesDir.
  const sentStages = new Map<string, SentStage>();
  let timers: ReturnType<typeof setInterval>[] = [];
  let watcher: fs.FSWatcher | undefined;
  let sessionId = "";
  let activeKey: string | undefined; // set only when this instance took the key
  let wroteWatcherFile = false;
  let exported = false;
  // The session manager of this session (to see what Pi has appended), and the
  // token of this start. The tokens of the live watchers of this process are in a
  // process-wide set (a test, or a runtime, can have more than one).
  let sessionManager: any;
  let watcherToken = "";
  // 12 hex digits of a hash of the session id, in the name of each claim.
  let mySessionTag = "none";
  const liveTokens = (): Set<string> =>
    ((globalThis as any)[TOKENS] ??= new Set<string>());

  // How a reply gets from replies/ to handled/, in three steps:
  //  1. Claim: before the wake is sent, the reply moves (rename: only one
  //     watcher can win it) to
  //     claiming/<prefix>/<file>.<pid>.<watcher token>.<wake id>. A watcher that
  //     loses the rename sends nothing, so two watchers never send a wake for one
  //     reply. The reply is claimed on disk, and can be given back. The token is
  //     new for each session start, so a new watcher that got the pid of a dead
  //     one still knows that the claims of the dead one are not its own.
  //  2. Send: pi.sendMessage returns nothing, and Pi drops its async errors. The
  //     events tell what happened. custom_message_queued (Pi was busy) and
  //     message_start (Pi was idle) only say that Pi has the message: not yet in
  //     the transcript, so a stop now would lose it.
  //  3. Commit: message_end says that the message ended, but Pi (1.7) runs the
  //     extensions at message_end BEFORE it appends the custom_message entry to
  //     the session. So the claim moves to handled/ only when the session has an
  //     entry with this wake id (isWakePersisted): checked at message_end, right
  //     after it (microtask, setImmediate), at each scan, at agent_settled and
  //     before a shutdown gives claims back. Without a session manager that can
  //     list entries (a bare test API), message_end is the proof.
  // Any other end gives the claim back to replies/ (restoreClaim): the send
  // throws or rejects, work_item_end says error for a wake that Pi had not
  // taken, agent_settled comes with a queued wake that never reached the
  // transcript (the turn ended, and its follow-up queue with it), the session
  // shuts down or starts again. A wake that Pi never took, and that no event
  // followed, is given back after ackTimeoutMs. A queued wake waits behind the
  // turn for as long as it takes. After a kill, the claim of a dead watcher is
  // given back by reclaimOrphanedClaims.
  const ackTimeoutMs = ackLimit(process.env.AGENT_ROLES_ACK_TIMEOUT_MS);
  interface InFlight {
    file: string;
    jsonPath: string;
    claimPath: string;
    handledPath: string;
    sentAt: number;
    queued: boolean; // Pi has the message (queued, or started in a run)
    ended: boolean; // message_end came: persisted yet, or soon
    needsRestore: boolean; // keep the reply published until a consumer removes the recovery claim
  }
  const inFlight = new Map<string, InFlight>();
  // A reply that was given back is sent again after a pause, not at once: the
  // directory watcher sees the file come back, and a runtime that fails every
  // time would be asked again in a tight loop.
  const retryAt = new Map<string, number>();

  // Every move of a reply between replies/, claiming/ and handled/ happens under
  // the lock of its worker: locks/<prefix>/<name>.lock, the flock(2) lock that
  // agent-role --prompt and --stop hold. While agent-role holds it, its check of
  // the replies of that worker sees a frozen state. The lock is never waited for: a worker that is locked is skipped, and
  // its move is tried again at the next poll (agent-role holds it for a moment).
  // The worker is the name in the file name: <name>.json, <name>.<task id>.json,
  // and the claim of either.
  // The lock is the flock(2) lock of agent-role (see flockNb). Closing the fd
  // releases it; the file stays.
  const workerOf = (file: string): string => file.split(".")[0];
  function withWorkerLock<T>(worker: string, fn: () => T): { locked: boolean; result?: T } {
    if (!SAFE_COMPONENT.test(worker)) return { locked: false };
    let fd: number;
    try {
      fs.mkdirSync(locksDir, { recursive: true });
      fd = fs.openSync(path.join(locksDir, `${worker}.lock`), "a+", 0o600);
    } catch {
      return { locked: false };
    }
    try {
      if (!flockNb(fd)) return { locked: false }; // agent-role has it: next poll
      return { locked: true, result: fn() };
    } finally {
      fs.closeSync(fd);
    }
  }

  const tryStat = (file: string) => fs.statSync(file, { throwIfNoEntry: false });
  const sameInode = (a: fs.Stats, b: fs.Stats | undefined): boolean =>
    b !== undefined && a.dev === b.dev && a.ino === b.ino;

  // Publish without replacing a reply. A legacy publisher can replace the link
  // at any time, so keep the recovery claim even after a successful link. Only
  // a consumer that has captured the inode may remove the recovery sibling.
  function publishRecoveryLink(claimPath: string, jsonPath: string): "published" | "occupied" | "gone" {
    const claim = tryStat(claimPath);
    if (!claim) return "gone";
    if (sameInode(claim, tryStat(jsonPath))) return "published";
    try {
      fs.linkSync(claimPath, jsonPath);
      return "published";
    } catch (e: any) {
      if (e?.code === "EEXIST") return sameInode(claim, tryStat(jsonPath)) ? "published" : "occupied";
      if (e?.code === "ENOENT" && !fs.existsSync(claimPath)) return "gone";
      throw e;
    }
  }

  // Retry even after successful publication: a legacy publisher could replace
  // the reply. Stop tracking once a consumer or agent-role --stop removes the claim.
  function restoreClaim(wakeId: string) {
    const entry = inFlight.get(wakeId);
    if (!entry) return;
    if (!entry.needsRestore) retryAt.set(entry.file, Date.now() + RETRY_PAUSE_MS);
    entry.needsRestore = true;
    withWorkerLock(workerOf(entry.file), () => {
      try {
        if (publishRecoveryLink(entry.claimPath, entry.jsonPath) === "gone") inFlight.delete(wakeId);
      } catch {
        // Try again on the next poll.
      }
    });
  }

  function retryPendingRestores() {
    for (const [id, e] of [...inFlight]) if (e.needsRestore) restoreClaim(id);
  }

  // True when the wake is in the session, and on disk when the session has a
  // file: the session has the wake as a custom_message entry in getEntries(), and
  // the session file has a line for it. Pi keeps a fresh session in memory until
  // the first user or assistant message writes the file, so the entry alone is
  // not enough: a stop before that would lose it. A manager that cannot list
  // entries: message_end is all there is to go by.
  function isWakePersisted(wakeId: string, entry?: InFlight): boolean {
    const sm = sessionManager;
    if (typeof sm?.getEntries !== "function") return entry?.ended === true;
    try {
      const entries = sm.getEntries();
      if (!Array.isArray(entries)) return false;
      let inSession = false;
      for (let i = entries.length - 1; i >= 0 && !inSession; i--) {
        const e = entries[i];
        inSession = e?.type === "custom_message" && e?.details?.wakeId === wakeId;
      }
      if (!inSession) return false;
      const sf = typeof sm.getSessionFile === "function" ? sm.getSessionFile() : undefined;
      if (typeof sf !== "string" || sf.length === 0) return true; // no file: in memory only
      let raw: string;
      try {
        raw = fs.readFileSync(sf, "utf8");
      } catch {
        return false; // not written yet
      }
      if (!raw.includes(wakeId)) return false;
      for (const line of raw.split("\n")) {
        if (!line.includes(wakeId)) continue;
        try {
          const o = JSON.parse(line);
          if (o?.type === "custom_message" && o?.details?.wakeId === wakeId) return true;
        } catch {
          /* a half-written line: not yet */
        }
      }
    } catch {
      /* cannot tell: not persisted */
    }
    return false;
  }

  // The wake is in the session and on disk: Pi has it. Never given back, even if
  // the move to handled/ failed: that is tried again.
  const isDelivered = (id: string, e: InFlight): boolean =>
    e.ended && !e.needsRestore && isWakePersisted(id, e);

  // Commit every wake whose message ended and is in the session (and on disk).
  function tryCommitEnded() {
    for (const [id, e] of [...inFlight]) if (isDelivered(id, e)) commitClaim(id);
  }

  // The wake is persisted: the reply is handled. The wake stays in flight until
  // the move worked, or the claim is gone (ENOENT): it is not sent again, and the
  // move is tried again at the next tryCommitEnded (a poll, agent_settled,
  // shutdown) after another error.
  function commitClaim(wakeId: string) {
    const entry = inFlight.get(wakeId);
    if (!entry) return;
    const r = withWorkerLock(workerOf(entry.file), () => {
      try {
        fs.mkdirSync(handledDir, { recursive: true });
        fs.renameSync(entry.claimPath, entry.handledPath);
      } catch (e: any) {
        return e?.code === "ENOENT" ? "gone" : "failed";
      }
      return "moved";
    });
    if (!r.locked || r.result === "failed") {
      entry.ended = true; // tried again at the next tryCommitEnded
      return;
    }
    inFlight.delete(wakeId);
  }

  // A wake that Pi never took and that no event followed.
  function restoreStale() {
    const now = Date.now();
    for (const [id, e] of [...inFlight]) {
      if (!e.needsRestore && !e.queued && now - e.sentAt >= ackTimeoutMs && !isDelivered(id, e)) restoreClaim(id);
    }
  }

  function restoreAll(onlyUnqueued = false) {
    for (const [id, e] of [...inFlight]) {
      if ((!onlyUnqueued || !e.queued) && !isDelivered(id, e)) restoreClaim(id);
    }
  }

  // Claims of a watcher that is gone (a kill): give them back. A claim is
  // <file>.json.<pid>.<watcher token>.<session tag>.<wake id> (an older version
  // wrote <file>.json.<pid>.<watcher token>.<wake id>, or with no token
  // <file>.json.<pid>.<wake id>). The session tag is 12 hex digits of a hash of
  // the session id, or "none". A claim is reconciled only by the session that
  // delivered it: with another owner in the reply (caller_session), or with
  // another session tag, it stays in claiming/ for that session, which compares
  // it with its own transcript when it resumes (this one has no way to know
  // whether the wake is in that transcript, and a give-back could send a wake
  // twice). The watcher is live only when
  // it is this one (same pid, our token, and the wake is in flight, or the token
  // is of another live watcher in this process), or when its pid is alive, a
  // watcher file of that pid has the start time of that process, and the same
  // token. A reused pid, also one of a new watcher, has none of that: the claim
  // goes back to replies/ at once.
  function reclaimOrphanedClaims() {
    let names: string[] = [];
    try {
      names = fs.readdirSync(claimingDir);
    } catch {
      return;
    }
    for (const n of names) {
      try {
        const m =
          /^(?<file>.+\.json)\.(?<pid>[1-9][0-9]*)\.(?<token>[0-9a-f-]{36})\.(?<tag>[0-9a-f]{12}|none)\.(?<wake>[0-9a-f-]{36})$/.exec(n) ??
          /^(?<file>.+\.json)\.(?<pid>[1-9][0-9]*)\.(?<token>[0-9a-f-]{36})\.(?<wake>[0-9a-f-]{36})$/.exec(n) ??
          /^(?<file>.+\.json)\.(?<pid>[1-9][0-9]*)\.(?<wake>[0-9a-f-]{36})$/.exec(n);
        if (!m?.groups) continue;
        const origFile = m.groups.file;
        const pid = Number(m.groups.pid);
        const token: string | undefined = m.groups.token;
        const tag: string | undefined = m.groups.tag;
        const wakeId = m.groups.wake;
        if (pid === process.pid) {
          if (token !== undefined && token === watcherToken && inFlight.has(wakeId)) continue;
          if (token !== undefined && liveTokens().has(token)) continue; // another watcher here
        } else if (pidIsWatcher(pid, token)) {
          continue;
        }
        // The wake is in this session already (a resumed session: the previous
        // watcher died before the move to handled/): handled, not given back.
        // Otherwise back to replies/. Under the lock of the worker; if it is
        // locked, the next scan does it.
        const claim = path.join(claimingDir, n);
        withWorkerLock(workerOf(origFile), () => {
          if (!fs.existsSync(claim)) return;
          // Another session's claim stays for that session.
          const info = readRecord(claim);
          const owner = info ? strField(info, "caller_session") : "";
          if (owner !== "" && owner !== sessionId) return;
          if (owner === "" && tag !== undefined && tag !== "none" && tag !== mySessionTag) return;
          if (isWakePersisted(wakeId)) {
            fs.mkdirSync(handledDir, { recursive: true });
            fs.renameSync(claim, path.join(handledDir, origFile));
          } else {
            publishRecoveryLink(claim, path.join(repliesDir, origFile));
          }
        });
      } catch {
        continue;
      }
    }
  }

  function pidIsWatcher(pid: number, token: string | undefined): boolean {
    try {
      process.kill(pid, 0);
    } catch (e: any) {
      if (e?.code !== "EPERM") return false; // ESRCH: gone
    }
    const rec = readRecord(path.join(stateRoot, "watchers", prefix, `${pid}.json`));
    const start = rec ? strField(rec, "proc_start") : "";
    if (start === "" || !procStartMatches(pid, start)) return false;
    return token === undefined || (rec !== undefined && strField(rec, "token") === token);
  }

  const wakeId = (ev: any): string | undefined => {
    const id = ev?.message?.details?.wakeId;
    return typeof id === "string" ? id : undefined;
  };
  // Pi has the message. Not in the transcript yet: no commit.
  const markQueued = (ev: any) => {
    const id = wakeId(ev);
    const entry = id ? inFlight.get(id) : undefined;
    if (entry) entry.queued = true;
  };
  (pi as any).on("custom_message_queued", markQueued);
  (pi as any).on("message_start", markQueued);
  (pi as any).on("message_end", (ev: any) => {
    const id = wakeId(ev);
    const entry = id ? inFlight.get(id) : undefined;
    if (!id || !entry) return;
    entry.ended = true;
    tryCommitEnded();
    // Pi appends the entry right after the extensions return: look again.
    if (inFlight.has(id)) {
      queueMicrotask(tryCommitEnded);
      setImmediate(tryCommitEnded);
    }
  });
  (pi as any).on("work_item_end", (ev: any) => {
    // A run that did not start: Pi never took what was not queued.
    if (ev?.outcome === "error") restoreAll(true);
  });
  (pi as any).on("agent_settled", () => {
    tryCommitEnded();
    // The turn is over, and so is its follow-up queue: a wake that was queued
    // and never reached the transcript was dropped or cancelled.
    for (const [id, e] of [...inFlight]) if (e.queued && !isDelivered(id, e)) restoreClaim(id);
  });

  // Returns what pi.sendMessage returns (nothing, in Pi 1.7, but a runtime can
  // give a promise).
  const wake = (content: string, kind: string, details?: Record<string, unknown>): unknown =>
    // followUp: wait for the current turn and its tool calls. Idle: start now.
    pi.sendMessage(
      { customType: kind, content, display: true, ...(details ? { details } : {}) },
      { triggerTurn: true, deliverAs: "followUp" },
    );

  // A record with caller_session belongs to that session only. A session that
  // has no id never takes it. A record without one belongs to the tab.
  function ownsRecord(rec: Record<string, unknown>): boolean {
    const callerSession = strField(rec, "caller_session");
    if (callerSession) return sessionId !== "" && callerSession === sessionId;
    return true;
  }

  // A reply that this session may take: a plain object, with a name and a status
  // that are strings, and that this session owns.
  function readReplyInfo(file: string): Record<string, unknown> | undefined {
    const info = readRecord(file);
    if (!info || !ownsRecord(info)) return undefined;
    if (!strField(info, "name") || !strField(info, "status")) return undefined;
    return info;
  }

  function readRecord(file: string): Record<string, unknown> | undefined {
    try {
      const v: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      return isPlainObject(v) ? v : undefined;
    } catch {
      return undefined; // half-written is impossible (atomic), but be safe
    }
  }

  // Under the worker lock, remove recovery links for the inode we actually
  // claimed. If a sibling cannot be removed, give the claim back:
  // a later orphan recovery could otherwise publish that sibling again.
  function unlinkClaimSiblings(claimPath: string) {
    const st = fs.statSync(claimPath);
    if (st.nlink <= 1) return;
    for (const name of fs.readdirSync(claimingDir)) {
      const sibling = path.join(claimingDir, name);
      if (sibling === claimPath) continue;
      try {
        if (sameInode(st, tryStat(sibling))) fs.unlinkSync(sibling);
      } catch (e: any) {
        if (e?.code !== "ENOENT") throw e; // an entry for another worker can disappear
      }
    }
  }

  // One bad file must never stop the scan of the others.
  function scanReplies() {
    tryCommitEnded();
    retryPendingRestores();
    reclaimOrphanedClaims();
    let files: string[] = [];
    try {
      files = fs.readdirSync(repliesDir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      return;
    }
    restoreStale();
    for (const f of files) {
      try {
        if ((retryAt.get(f) ?? 0) > Date.now()) continue;
        retryAt.delete(f);
        const jsonPath = path.join(repliesDir, f);
        // A look before the lock: what is not ours is skipped without taking it.
        if (!readReplyInfo(jsonPath)) continue;
        // Claim it before the wake: one rename, and one winner. If another
        // watcher took it, send nothing. Under the lock of the worker (a worker
        // that is locked waits for the next poll). A publisher that does not take
        // the lock (an older agent-role) can put another file at jsonPath between
        // a read and the rename. So the file is read again where it is private,
        // at claimPath, after the rename: if it is not a reply of this session, it
        // goes back, and no wake is sent. The wake says what that read says.
        const id = crypto.randomUUID();
        const claimPath = path.join(claimingDir, `${f}.${process.pid}.${watcherToken}.${mySessionTag}.${id}`);
        const claimed = withWorkerLock(workerOf(f), () => {
          try {
            if (!readReplyInfo(jsonPath)) return undefined; // not ours: untouched
            fs.mkdirSync(claimingDir, { recursive: true });
            fs.renameSync(jsonPath, claimPath);
          } catch {
            return undefined;
          }
          const claimedInfo = readReplyInfo(claimPath);
          if (claimedInfo) {
            try {
              unlinkClaimSiblings(claimPath);
              return claimedInfo;
            } catch {
              // Give the claim back below without sending a wake.
            }
          }
          // Keep tracking any surviving claim, even when publication succeeds.
          try {
            if (publishRecoveryLink(claimPath, jsonPath) === "gone") return undefined;
          } catch {
            // Try again on the next poll.
          }
          if (claimedInfo) retryAt.set(f, Date.now() + RETRY_PAUSE_MS); // sibling cleanup failed
          inFlight.set(id, {
            file: f,
            jsonPath,
            claimPath,
            handledPath: path.join(handledDir, f),
            sentAt: Date.now(),
            queued: false,
            ended: false,
            needsRestore: true,
          });
          return undefined;
        });
        const info = claimed.result;
        if (!claimed.locked || !info) continue;
        const name = strField(info, "name");
        const status = strField(info, "status");
        // The text file has the name of the JSON file: <name>[.<task id>].md
        const md = path.join(repliesDir, f.replace(/\.json$/, ".md"));
        const reason = strField(info, "reason");
        const why = reason ? ` (${reason})` : "";
        // In flight before the call: Pi can take the message inside it.
        inFlight.set(id, {
          file: f,
          jsonPath,
          claimPath,
          handledPath: path.join(handledDir, f),
          sentAt: Date.now(),
          queued: false,
          ended: false,
          needsRestore: false,
        });
        let result: unknown;
        try {
          result = wake(
            `Role agent ${name} finished its task: STATUS ${status}${why}. ` +
              `Its reply is in ${md}. Read that file now. Do not read the pane.`,
            "agent-role-reply",
            { wakeId: id, file: f },
          );
        } catch {
          restoreClaim(id); // back in replies/: a later scan sends it again
          continue;
        }
        if (result && typeof (result as any).then === "function") {
          (result as Promise<unknown>).then(undefined, () => restoreClaim(id));
        }
      } catch {
        continue;
      }
    }
  }

  function readSentStage(file: string): SentStage | undefined {
    const rec = readRecord(path.join(stagesDir, file));
    const stage = STAGES.find((s) => s === rec?.stage);
    if (!rec || !stage || typeof rec.limit !== "number") return undefined;
    return { identity: strField(rec, "identity"), limit: rec.limit, stage };
  }

  // The stage of a reviewer task that is due and not sent yet.
  function unsentStage(file: string, info: Record<string, unknown>, identity: string): SentStage | undefined {
    const since = Date.parse(strField(info, "started_at"));
    const minutes = info.limit_minutes;
    const limit = typeof minutes === "number" && minutes > 0 ? minutes : REVIEW_LIMIT_MIN;
    const stage = dueStage(Date.now() - since, limit, Date.parse(strField(info, "limit_set_at")) - since);
    if (!stage) return undefined;
    // After a change of the limit, the question and the end can go out again.
    const rank = (last: SentStage | undefined) =>
      last?.identity === identity ? STAGES.indexOf(last.limit === limit ? last.stage : "status") : -1;
    // The later of the two: another session can have sent more than this one,
    // and this one can have failed to write the file.
    const sent = Math.max(rank(sentStages.get(file)), rank(readSentStage(file)));
    return STAGES.indexOf(stage) > sent ? { identity, limit, stage } : undefined;
  }

  // Send that stage. The check, the wake and the record are one step under the
  // lock of the worker, so two sessions do not both send it.
  function alertReviewer(file: string, info: Record<string, unknown>, name: string, identity: string) {
    if (!unsentStage(file, info, identity)) return; // no lock for a poll with nothing to send
    withWorkerLock(workerOf(file), () => {
      // Read again: the task can have ended, or --limit can have run.
      const current = readRecord(path.join(pendingDir, file));
      const next = current && unsentStage(file, current, identity);
      if (!current || !next) return;
      const since = Date.parse(strField(current, "started_at"));
      wake(stageText(next.stage, name, Date.now() - since, next.limit, taskCost(current, since)), "agent-watchdog");
      sentStages.set(file, next); // after the wake: a failed wake alerts again
      try {
        writeAtomic(path.join(stagesDir, file), JSON.stringify(next) + "\n");
      } catch {
        /* sentStages still has it for this session */
      }
    });
  }

  // Forget the stages of the tasks that are over.
  function pruneStages() {
    try {
      for (const f of fs.readdirSync(stagesDir)) {
        if (f.endsWith(".json") && !fs.existsSync(path.join(pendingDir, f))) {
          fs.rmSync(path.join(stagesDir, f), { force: true });
        }
      }
    } catch {
      /* no stages yet; else the next scan tries again */
    }
  }

  function scanPending() {
    let files: string[] = [];
    try {
      files = fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    for (const f of [...alerted.keys()]) if (!files.includes(f)) alerted.delete(f);
    for (const f of [...sentStages.keys()]) if (!files.includes(f)) sentStages.delete(f);
    pruneStages();
    for (const f of files) {
      try {
        const info = readRecord(path.join(pendingDir, f));
        if (!info || !ownsRecord(info)) continue;
        // A --wait call: its caller waits in the foreground.
        if (strField(info, "mode") === "sync") continue;
        // A new task of the same agent is a new identity: it can alert again.
        const identity = strField(info, "task_id") || strField(info, "started_at");
        const age = Date.now() - Date.parse(strField(info, "started_at"));
        if (!Number.isFinite(age)) continue;
        // The file is <name>.<task id>.json, or <name>.json (an older agent-role).
        const name = strField(info, "name") || f.replace(/\.json$/, "").split(".")[0];
        if (strField(info, "role") === "reviewer") {
          alertReviewer(f, info, name, identity);
          continue;
        }
        if (alerted.get(f) === identity || age < watchdogMs) continue;
        wake(
          `Role agent ${name} has had no reply for ${Math.round(age / 60000)} minutes. ` +
            `Check it: herdr agent get ${name}. Then ask the user what to do.`,
          "agent-watchdog",
        );
        alerted.set(f, identity); // after the wake: a failed wake alerts again
      } catch {
        continue;
      }
    }
  }

  // Undo everything session_start did. Safe to call at any time.
  function deactivate() {
    watcher?.close();
    watcher = undefined;
    timers.forEach(clearInterval);
    timers = [];
    alerted.clear();
    sentStages.clear();
    // A wake that is in the session is handled. Every other, also a queued one or
    // one whose message ended but was not appended: its reply goes back to
    // replies/, and the next session sends the wake again.
    tryCommitEnded();
    restoreAll();
    // Recovery claims stay on disk, whether or not publication succeeded. The
    // next watcher can publish them again if necessary, using orphan recovery.
    inFlight.clear();
    sessionManager = undefined;
    if (watcherToken) liveTokens().delete(watcherToken);
    retryAt.clear(); // a new session sends them at once
    if (wroteWatcherFile) {
      try {
        fs.rmSync(watcherFile, { force: true });
      } catch {
        /* the pid check of agent-role covers a file that stays */
      }
      wroteWatcherFile = false;
    }
    if (exported) {
      delete process.env.AGENT_ROLES_ASYNC;
      delete process.env.AGENT_ROLES_ASYNC_PREFIX;
      delete process.env.AGENT_ROLES_ASYNC_PID;
      delete process.env.AGENT_ROLES_ASYNC_TOKEN;
      delete process.env.AGENT_ROLES_ASYNC_SESSION;
      exported = false;
    }
    if (activeKey !== undefined) {
      (globalThis as any)[ACTIVE]?.delete(activeKey);
      activeKey = undefined;
    }
  }

  // True when the session is a person at a Pi terminal, not a role agent.
  function isInteractiveOrchestrator(ctx: any): boolean {
    if (process.env.AGENT_ROLE_MODE) return false;
    if (ctx?.hasUI === false) return false;
    // rpc, json and print sessions have no person at a terminal.
    if (typeof ctx?.mode === "string" && ctx.mode !== "tui") return false;
    // A restored pane of a role agent has no AGENT_ROLE_MODE. Its session file
    // is in a role agent dir.
    const sessionFile = ctx?.sessionManager?.getSessionFile?.();
    if (typeof sessionFile === "string" && sessionFile) {
      if (pathForms(sessionFile).some((file) => workerDirs.some((dir) => inside(file, dir)))) return false;
      if (underMarkedDir(sessionFile)) return false;
    }
    return true;
  }

  pi.on("session_start", async (_event: any, ctx: any) => {
    // /new, /resume, /reload and /fork start again: begin from nothing.
    deactivate();
    if (!isInteractiveOrchestrator(ctx)) return;
    sessionId = String(ctx?.sessionManager?.getSessionId?.() || "");
    // One watcher for each (state, tab, session) in this process.
    const key = `${stateRoot}\0${prefix}\0${sessionId}`;
    const registry: Set<string> = ((globalThis as any)[ACTIVE] ??= new Set<string>());
    if (registry.has(key)) return;
    registry.add(key);
    activeKey = key;
    sessionManager = ctx?.sessionManager;
    // The tag binds a claim to a session that has a transcript to look in. A
    // session without a file (pi --no-session) has none, so its claims are
    // for anyone: otherwise they would stay in claiming/ for good.
    const sf = typeof sessionManager?.getSessionFile === "function" ? sessionManager.getSessionFile() : undefined;
    const hasTranscript = typeof sf === "string" && sf.length > 0;
    mySessionTag =
      sessionId && hasTranscript
        ? crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 12)
        : "none";
    watcherToken = crypto.randomUUID();
    liveTokens().add(watcherToken);
    const token = watcherToken;
    try {
      // 1. The dirs.
      fs.mkdirSync(repliesDir, { recursive: true });
      fs.mkdirSync(pendingDir, { recursive: true });
      fs.mkdirSync(claimingDir, { recursive: true });
      // 2. The watcher file. A reply that comes from now on finds a watcher.
      writeAtomic(
        watcherFile,
        JSON.stringify({
          prefix,
          pid: process.pid,
          proc_start: getProcStart(process.pid),
          token,
          session_id: sessionId,
          started_at: new Date().toISOString(),
        }) + "\n",
      );
      wroteWatcherFile = true;
      // 3. The watcher and the timers.
      try {
        const w = fs.watch(repliesDir, () => scanReplies());
        watcher = w;
        // macOS reports a full FSEvents table (EMFILE) as an event, not a throw.
        // With no listener it is an uncaught exception that ends pi.
        w.on("error", () => {
          try {
            w.close();
          } catch {
            /* already closed */
          }
          if (watcher === w) watcher = undefined;
        });
      } catch {
        /* the poll below still works */
      }
      // The poll is a safety net: fs.watch can miss events.
      timers.push(setInterval(scanReplies, 2000).unref());
      timers.push(setInterval(scanPending, Math.min(60_000, Math.max(500, watchdogMs / 4))).unref());
    } catch (e) {
      // Nothing was scanned: no reply was taken.
      deactivate();
      throw e;
    }
    // 4. Tell agent-role (run by the bash tool, which inherits this environment)
    // that a reply wakes this session. It then writes pending markers and tells
    // the orchestrator to end its turn instead of waiting.
    process.env.AGENT_ROLES_ASYNC = "1";
    process.env.AGENT_ROLES_ASYNC_PREFIX = prefix;
    process.env.AGENT_ROLES_ASYNC_PID = String(process.pid);
    process.env.AGENT_ROLES_ASYNC_TOKEN = token;
    if (sessionId) process.env.AGENT_ROLES_ASYNC_SESSION = sessionId;
    else delete process.env.AGENT_ROLES_ASYNC_SESSION;
    exported = true;
    // 5. Only now the first scan: replies that came while this session was
    // closed, and pending tasks that are already old. A scan never throws.
    scanReplies();
    scanPending();
  });

  pi.on("session_shutdown", async () => {
    // deactivate commits the wakes that are in the session, and gives back the rest.
    deactivate();
  });
}
