// Role side of async replies. Loaded by agent-role in task mode only.
//
// When a task ends and the agent has settled, write its last reply to a file
// and remove the pending marker. The orchestrator's orch-wake extension reads
// the file. Chat agents (AGENT_ROLE_MODE=chat) and other Pi sessions do
// nothing.
//
// Environment (set by agent-role):
//   AGENT_ROLE_NAME    agent name, for example w4-t1-dev
//   AGENT_ROLE_PREFIX  tab prefix, for example w4-t1
//   AGENT_ROLE_MODE    task or chat
//   AGENT_ROLE_LAUNCH_ID  id of this launch of the worker, from agent-role
//   AGENT_ROLES_STATE_DIR  state root (default ~/.local/state/agent-roles)
// An empty value counts as not set.
//
// Files, all in <state>/<kind>/<prefix>/:
//   ready/<name>.json     {name, pid, proc_start, launch_id, started_at}, written
//                         when the session starts and removed at shutdown (only by
//                         the process that wrote it). agent-role --prompt sends an
//                         async task only to an agent with a live ready file: the
//                         pid is alive, proc_start is its start time, and
//                         launch_id is the one in the agent state file.
//   pending/<name>.<task_id>.json
//                         {name, started_at, task_id, mode, caller_session,
//                         caller_pane} written by agent-role --prompt, one file
//                         for each task. The caller fields can be missing. An older
//                         agent-role writes <name>.json. This extension removes
//                         the file of the task that it answered, and no other.
//                         A call with --wait keeps its marker in sync/, which this
//                         extension never reads (a sync marker here, mode sync,
//                         gets no reply file and is left alone).
//   replies/<name>.<task_id>.md, replies/<name>.<task_id>.json
//                         the reply text, and {name, status, reason, ended_at,
//                         task_id, caller_session, caller_pane}, written last.
//                         The last three are copied from the marker, so the
//                         right session wakes. A task has its own files, so a
//                         later task never overwrites them. A marker without
//                         task_id (an older agent-role) gives <name>.md and
//                         <name>.json.
//
// The reply belongs to the run that started it: agent_start takes a snapshot
// of the marker. A marker that appears in the middle of a run that a person
// started is not taken. A second agent_start before agent_settled (a retry or a
// queued run) never replaces the snapshot of an earlier run of the turn. Only
// "no marker" can become a marker then: a task that was queued behind a turn
// that a person started.
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const name = process.env.AGENT_ROLE_NAME || "";
const prefix = process.env.AGENT_ROLE_PREFIX || "";
const mode = process.env.AGENT_ROLE_MODE || "";
const launchId = process.env.AGENT_ROLE_LAUNCH_ID || "";
const stateRoot = path.resolve(
  process.env.AGENT_ROLES_STATE_DIR ||
    path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "agent-roles"),
);

// The start time of a process (ps lstart), to tell it from a later process
// that has the same pid. "" when ps cannot say.
//
// ps lstart is locale-dependent (see orch-wake.ts): pin the C locale so the
// ready file that agent-role compares against is the same shape everywhere.
export function getProcStart(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C", LANG: "C", LC_TIME: "C" },
    }).trim();
  } catch {
    return "";
  }
}

export type Status = "done" | "blocked" | "failed" | "unknown";

// The last non-empty line decides. "STATUS: done", or "STATUS: blocked - why".
export function parseStatus(text: string): { status: Status; reason: string } {
  const last = text.trimEnd().split("\n").pop()?.trim() ?? "";
  const m = /^STATUS:\s*(done|blocked|failed)(?:\s+-\s+(.*))?$/.exec(last);
  return m ? { status: m[1] as Status, reason: m[2] ?? "" } : { status: "unknown", reason: "no STATUS line" };
}

// A name, a prefix or a task id that is one safe path component.
const SAFE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const isSafeComponent = (s: unknown): s is string =>
  typeof s === "string" && SAFE_COMPONENT.test(s);

// Write a file so that a reader sees all of it or none of it. The temp file is
// new (O_EXCL, so never through a link) and goes away on an error.
export function writeAtomic(file: string, data: string): void {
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

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

interface PendingMarker {
  path: string;
  data: Record<string, unknown>;
}

// The marker as a plain object. Empty when it is corrupt or not an object.
function readMarker(file: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return isPlainObject(v) ? v : {};
  } catch {
    return {};
  }
}

function lastAssistantText(messages: any[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const parts = Array.isArray(m.content) ? m.content : [];
    const text = parts
      .filter((p: any) => p?.type === "text")
      .map((p: any) => p.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  if (mode !== "task" || !isSafeComponent(name) || !isSafeComponent(prefix)) return;

  const pendingDir = path.join(stateRoot, "pending", prefix);
  const ready = path.join(stateRoot, "ready", prefix, `${name}.json`);
  const repliesDir = path.join(stateRoot, "replies", prefix);
  let text = "";
  // The marker as it was when a run started: its file and its content, or null
  // when there was none. undefined: no run has started (a caller without
  // agent_start).
  let activePending: PendingMarker | null | undefined;
  const strOf = (obj: Record<string, unknown>, k: string) =>
    typeof obj[k] === "string" ? (obj[k] as string) : "";

  // The marker of a task for this agent: <name>.<task id>.json (agent-role
  // writes one file for each task), or <name>.json (an older agent-role). With
  // more than one, the first by name. null when there is none.
  function findPendingMarker(): PendingMarker | null {
    let files: string[];
    try {
      files = fs.readdirSync(pendingDir);
    } catch {
      return null;
    }
    const own = files
      .filter(
        (f) =>
          f === `${name}.json` ||
          (f.startsWith(`${name}.`) && f.endsWith(".json") && isSafeComponent(f.slice(name.length + 1, -5))),
      )
      .sort();
    if (own.length === 0) return null;
    const file = path.join(pendingDir, own[0]);
    if (!fs.existsSync(file)) return null;
    return { path: file, data: readMarker(file) };
  }

  // agent-role --prompt sends an async task only to an agent that is ready.
  pi.on("session_start", async () => {
    try {
      writeAtomic(
        ready,
        JSON.stringify({
          name,
          pid: process.pid,
          proc_start: getProcStart(process.pid),
          launch_id: launchId,
          started_at: new Date().toISOString(),
        }) + "\n",
      );
    } catch {
      /* not ready: agent-role then waits in the foreground */
    }
  });

  pi.on("session_shutdown", async () => {
    // Only the process that wrote the file removes it.
    if (readMarker(ready).pid === process.pid) fs.rmSync(ready, { force: true });
  });

  pi.on("agent_start", async () => {
    // A run of this turn has its snapshot already: keep it. Only a turn that had
    // no marker can pick one up (a task that was queued behind it).
    if (activePending) return;
    activePending = findPendingMarker();
  });

  // A run can be followed by retries or queued work. Keep the latest text.
  pi.on("agent_end", async (event: any) => {
    text = lastAssistantText(event.messages ?? []) ?? text;
  });

  pi.on("agent_settled", async (event: any) => {
    // The marker of the run that started. Without agent_start (a caller that
    // sends only agent_end and agent_settled), the marker that is there now.
    const snap = activePending !== undefined ? activePending : findPendingMarker();
    activePending = undefined;
    // No marker: a person typed in the pane. Nobody waits for a reply.
    if (snap === null) {
      text = "";
      return;
    }
    const marker = snap.data;
    // A --wait call (agent-role keeps those in sync/, so this is not expected):
    // the caller reads the pane, and agent-role removes the marker.
    if (strOf(marker, "mode") === "sync") {
      text = "";
      return;
    }
    const rawTaskId = strOf(marker, "task_id");
    // The task id in the name of the marker file, if there is one.
    const base0 = path.basename(snap.path);
    const legacyFile = base0 === `${name}.json`;
    const fileTaskId = legacyFile ? "" : base0.slice(name.length + 1, -5);
    // An unsafe task id would name a file outside replies/: use the id of the
    // file, or none.
    const taskId = isSafeComponent(rawTaskId) ? rawTaskId : fileTaskId;
    const owner: Record<string, string> = {};
    if (taskId) owner.task_id = taskId;
    for (const k of ["caller_session", "caller_pane"]) if (strOf(marker, k)) owner[k] = strOf(marker, k);
    const parsed = event.aborted
      ? { status: "unknown" as Status, reason: "aborted" }
      : parseStatus(text);
    const base = path.join(repliesDir, taskId ? `${name}.${taskId}` : name);
    writeAtomic(`${base}.md`, text ? `${text}\n` : "(no reply text)\n");
    writeAtomic(
      `${base}.json`,
      JSON.stringify({ name, ...parsed, ended_at: new Date().toISOString(), ...owner }) + "\n",
    );
    // The file of this task: no other task has its path. An older <name>.json is
    // shared by tasks, so a newer task can have replaced it: keep that one.
    if (!legacyFile || strOf(readMarker(snap.path), "task_id") === rawTaskId) {
      fs.rmSync(snap.path, { force: true });
    }
    text = "";
  });
}
