// Unit tests for pi/extensions/role-reply.ts and orch-wake.ts, with a fake
// Pi API. No model is called. Run: node test/async-extensions.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import crypto from "node:crypto";

const root = path.resolve(import.meta.dirname, "../pi/extensions");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "async-ext-"));
let n = 0;
let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL: ${name}\n${e.stack}`);
  }
}

// Load an extension with this environment. Each load is a new module.
async function load(file, env) {
  const state = fs.mkdtempSync(path.join(tmp, "state-"));
  for (const k of Object.keys(process.env)) if (k.startsWith("AGENT_ROLE")) delete process.env[k];
  Object.assign(process.env, { AGENT_ROLES_STATE_DIR: state }, env);
  const mod = await import(`${root}/${file}?case=${n++}`);
  const handlers = {};
  const sent = [];
  const pi = {
    on: (ev, fn) => (handlers[ev] = fn),
    // As in Pi 1.7: sendMessage returns nothing. This is the whole delivery of a
    // message to a busy Pi: custom_message_queued at once, and message_end when
    // Pi has written the message to the session transcript. A test that wants
    // another path (idle, queue only, a failure) sets pi.sendMessage itself.
    sendMessage: (msg, opts) => {
      sent.push({ msg, opts });
      handlers.custom_message_queued?.({
        type: "custom_message_queued",
        message: msg,
        deliverAs: opts?.deliverAs || "followUp",
      });
      handlers.message_end?.({ type: "message_end", message: msg });
    },
  };
  mod.default(pi);
  return { mod, handlers, sent, pi, state: env.AGENT_ROLES_STATE_DIR ?? state };
}
// The Pi context of a session_start: an interactive session with this id and file.
const ctx = (sessionId, file) => ({
  hasUI: true,
  sessionManager: { getSessionId: () => sessionId, getSessionFile: () => file },
});
const ACTIVE = Symbol.for("agent-roles.orch-wake.active");
const activeKeys = () => [...(globalThis[ACTIVE] ?? [])];
const asyncEnv = () => ["AGENT_ROLES_ASYNC", "AGENT_ROLES_ASYNC_PREFIX", "AGENT_ROLES_ASYNC_SESSION"]
  .map((k) => process.env[k]);
const asyncPid = () => process.env.AGENT_ROLES_ASYNC_PID;
// Run fn with these environment values, then restore them.
async function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
// The C-locale form of ps lstart: the process identity the extensions write.
const lstartC = (pid) =>
  spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", LANG: "C", LC_TIME: "C" },
  }).stdout.trim();
// The other locale's shape of ps lstart: the month and the day swap places.
// The same instant as the C form, a different string, as an older process under
// another locale would have recorded it.
const swapDayMonth = (s) => {
  const t = s.split(/\s+/).filter(Boolean);
  if (t.length !== 5) return s;
  const [w, a, b, time, year] = t;
  return [w, b, a, time, year].join(" ");
};
// The marker of a task, as agent-role writes it: one file for each task id
// (<name>.<task_id>.json). Without a safe task id: the older <name>.json.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const pendingFile = (state, prefix, name, startedAt = new Date().toISOString(), extra = {}) => {
  const id = typeof extra.task_id === "string" && SAFE_ID.test(extra.task_id) ? `.${extra.task_id}` : "";
  const f = path.join(state, "pending", prefix, `${name}${id}.json`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ name, started_at: startedAt, ...extra }));
  return f;
};
// The older <name>.json, also when the content has a task id.
const legacyPendingFile = (state, prefix, name, startedAt = new Date().toISOString(), extra = {}) => {
  const f = path.join(state, "pending", prefix, `${name}.json`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ name, started_at: startedAt, ...extra }));
  return f;
};
const taskEnv = { AGENT_ROLE_NAME: "w4-t1-dev", AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLE_MODE: "task" };

// --- role-reply -----------------------------------------------------------
await test("parseStatus reads the last line", async () => {
  const { mod } = await load("role-reply.ts", taskEnv);
  assert.deepEqual(mod.parseStatus("a\nSTATUS: done\n"), { status: "done", reason: "" });
  assert.deepEqual(mod.parseStatus("STATUS: blocked - need a key"), { status: "blocked", reason: "need a key" });
  assert.deepEqual(mod.parseStatus("x\nSTATUS: failed - tests red\n\n"), { status: "failed", reason: "tests red" });
  assert.equal(mod.parseStatus("STATUS: done\nand more text").status, "unknown");
  assert.equal(mod.parseStatus("STATUS: maybe").status, "unknown");
  assert.equal(mod.parseStatus("").status, "unknown");
});

await test("a task reply writes the files and removes the marker", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const marker = pendingFile(state, "w4-t1", "w4-t1-dev");
  await handlers.agent_end({ messages: [{ role: "user", content: [] }, assistant("Did it.\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  const dir = path.join(state, "replies", "w4-t1");
  assert.equal(fs.readFileSync(path.join(dir, "w4-t1-dev.md"), "utf8"), "Did it.\nSTATUS: done\n");
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "w4-t1-dev.json"), "utf8"));
  assert.deepEqual([meta.name, meta.status, meta.reason], ["w4-t1-dev", "done", ""]);
  assert.ok(Date.parse(meta.ended_at) > 0);
  assert.ok(!fs.existsSync(marker));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["w4-t1-dev.json", "w4-t1-dev.md"], "no temp files left");
});

await test("the last assistant text of several runs wins", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  pendingFile(state, "w4-t1", "w4-t1-dev");
  await handlers.agent_end({ messages: [assistant("first")] });
  await handlers.agent_end({ messages: [assistant("second\nSTATUS: failed - boom")] });
  await handlers.agent_settled({ aborted: false });
  const meta = JSON.parse(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.json"), "utf8"));
  assert.deepEqual([meta.status, meta.reason], ["failed", "boom"]);
});

await test("an aborted task is unknown with reason aborted", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  pendingFile(state, "w4-t1", "w4-t1-dev");
  await handlers.agent_end({ messages: [assistant("half\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: true });
  const meta = JSON.parse(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.json"), "utf8"));
  assert.deepEqual([meta.status, meta.reason], ["unknown", "aborted"]);
});

await test("no marker: a person typed, so nothing is written", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  await handlers.agent_end({ messages: [assistant("hi\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.ok(!fs.existsSync(path.join(state, "replies")));
});

await test("a chat agent registers nothing", async () => {
  const { handlers } = await load("role-reply.ts", { ...taskEnv, AGENT_ROLE_MODE: "chat" });
  assert.deepEqual(Object.keys(handlers), []);
});

await test("a second task writes a second reply and keeps no old text", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  pendingFile(state, "w4-t1", "w4-t1-dev");
  await handlers.agent_end({ messages: [assistant("one\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  pendingFile(state, "w4-t1", "w4-t1-dev");
  await handlers.agent_end({ messages: [] });
  await handlers.agent_settled({ aborted: false });
  assert.equal(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.md"), "utf8"), "(no reply text)\n");
});

// --- orch-wake ------------------------------------------------------------
// A reply of a task with a task_id has its own files: <name>.<task_id>.{md,json}.
const reply = (state, prefix, name, status, reason = "", text = "reply text\n", extra = {}) => {
  const dir = path.join(state, "replies", prefix);
  fs.mkdirSync(dir, { recursive: true });
  const base = extra.task_id ? `${name}.${extra.task_id}` : name;
  fs.writeFileSync(path.join(dir, `${base}.md`), text);
  fs.writeFileSync(path.join(dir, `${base}.json`), JSON.stringify({ name, status, reason, ended_at: "x", ...extra }));
};
const watcherFiles = (state, prefix) => {
  try {
    return fs.readdirSync(path.join(state, "watchers", prefix)).sort();
  } catch {
    return [];
  }
};
const until = async (cond, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
};

await test("the orchestrator launch environment enables tab-scoped async wake", async () => {
  const launch = fs.mkdtempSync(path.join(tmp, "launch-"));
  const bin = path.join(launch, "bin");
  const userDir = path.join(launch, "user-agent");
  const workerDir = path.join(launch, "worker-agent");
  const envFile = path.join(launch, "pane-env.json");
  fs.mkdirSync(bin);
  fs.mkdirSync(userDir);
  fs.writeFileSync(path.join(launch, "config.json"), "{}");
  // Execute the exact export sent to a reused pane (the hw/ht launch path).
  // All herdr calls are stubbed; no server or real Pi session is started.
  fs.writeFileSync(path.join(bin, "herdr"), `#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'agent get') exit 1 ;;
  'pane list') echo '{"result":{"panes":[]}}' ;;
  'pane rename') ;;
  'pane run') bash -c "$4; exec \\"$WAKE_NODE\\" -p 'JSON.stringify(process.env)'" >"$WAKE_ENV_FILE" ;;
  'agent start') echo '{"result":{}}' ;;
  *) echo "Unexpected herdr call: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith("AGENT_ROLE")));
  const result = spawnSync("bash", [path.resolve(root, "../../bin/agent-role"),
    "orchestrator", "--pane", "caller", "--cwd", launch], {
    encoding: "utf8",
    env: { ...env, HOME: launch, PATH: `${bin}:${process.env.PATH}`,
      XDG_CACHE_HOME: path.join(launch, "cache"), XDG_STATE_HOME: path.join(launch, "state"),
      AGENT_ROLES_CONFIG: path.join(launch, "config.json"),
      PI_CODING_AGENT_DIR: userDir, AGENT_ROLES_PI_DIR: workerDir,
      HERDR_ENV: "1", HERDR_TAB_ID: "wT:t2", HERDR_PANE_ID: "caller",
      AGENT_ROLE_NAME: "old-worker", AGENT_ROLE_MODE: "task", AGENT_ROLE_PREFIX: "old-tab",
      AGENT_ROLES_ASYNC: "1", AGENT_ROLES_ASYNC_PREFIX: "old-tab", AGENT_ROLES_ASYNC_SESSION: "old-session",
      AGENT_ROLES_ASYNC_PID: "999999",
      WAKE_NODE: process.execPath, WAKE_ENV_FILE: envFile },
  });
  assert.equal(result.status, 0, result.stderr);
  const paneEnv = JSON.parse(fs.readFileSync(envFile, "utf8"));
  assert.equal(paneEnv.AGENT_ROLE_PREFIX, "wt-t2");
  assert.equal(paneEnv.PI_CODING_AGENT_DIR, userDir);
  assert.equal(paneEnv.AGENT_ROLE_NAME, "");
  assert.equal(paneEnv.AGENT_ROLE_MODE, "");
  // The pane gets the state root that agent-role uses, and no async variables
  // of its caller.
  assert.equal(paneEnv.AGENT_ROLES_STATE_DIR, path.join(launch, "state", "agent-roles"));
  assert.deepEqual(
    [paneEnv.AGENT_ROLES_ASYNC, paneEnv.AGENT_ROLES_ASYNC_PREFIX, paneEnv.AGENT_ROLES_ASYNC_PID,
      paneEnv.AGENT_ROLES_ASYNC_SESSION],
    ["", "", "", ""],
  );
  const { handlers, sent, state } = await load("orch-wake.ts", paneEnv);
  assert.ok(!process.env.AGENT_ROLES_ASYNC, "not exported when the factory loads");
  try {
    await handlers.session_start({}, ctx("orch-session"));
    assert.deepEqual(asyncEnv(), ["1", "wt-t2", "orch-session"]);
    reply(state, "wt-t3", "wt-t3-dev", "done");
    reply(state, "wt-t2", "wt-t2-dev", "done");
    await until(() => sent.length > 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0].msg.content, /wt-t2-dev finished/);
    assert.deepEqual(sent[0].opts, { triggerTurn: true, deliverAs: "followUp" });
    assert.ok(fs.existsSync(path.join(state, "replies/wt-t3/wt-t3-dev.json")));
  } finally {
    await handlers.session_shutdown();
  }
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
});

await test("orch-wake sets AGENT_ROLES_ASYNC and wakes once for a reply", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  assert.equal(process.env.AGENT_ROLES_ASYNC, undefined, "not set at load: pi --list-models stays clean");
  assert.deepEqual(activeKeys(), []);
  await handlers.session_start();
  assert.deepEqual(asyncEnv(), ["1", "w4-t1", undefined], "set by session_start; no session id");
  reply(state, "w4-t1", "w4-t1-dev", "blocked", "need a key");
  await until(() => sent.length > 0);
  await sleep(2500); // a second scan must not wake again
  assert.equal(sent.length, 1);
  const { msg, opts } = sent[0];
  assert.deepEqual(opts, { triggerTurn: true, deliverAs: "followUp" });
  assert.match(msg.content, /w4-t1-dev finished.*STATUS blocked \(need a key\)/);
  assert.ok(msg.content.includes(path.join(state, "replies/w4-t1/w4-t1-dev.md")));
  assert.ok(fs.existsSync(path.join(state, "handled/w4-t1/w4-t1-dev.json")));
  assert.ok(!fs.existsSync(path.join(state, "replies/w4-t1/w4-t1-dev.json")));
  assert.ok(fs.existsSync(path.join(state, "replies/w4-t1/w4-t1-dev.md")), "reply text stays");
  await handlers.session_shutdown();
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined], "cleared at shutdown");
  assert.deepEqual(activeKeys(), []);
});

await test("an error event of the directory watcher (EMFILE) does not end Pi; the poll still wakes", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const realWatch = fs.watch;
  let watcher;
  fs.watch = (...args) => (watcher = realWatch(...args));
  syncBuiltinESMExports();
  try {
    await handlers.session_start();
  } finally {
    fs.watch = realWatch;
    syncBuiltinESMExports();
  }
  try {
    assert.ok(watcher, "the session watches the replies dir");
    // With no listener, emit throws: in Pi that is the uncaught exception.
    watcher.emit("error", Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" }));
    reply(state, "w4-t1", "w4-t1-dev", "done");
    await until(() => sent.length > 0);
    assert.equal(sent.length, 1);
  } finally {
    await handlers.session_shutdown();
  }
});

await test("two replies wake twice, in name order", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  await handlers.session_start();
  reply(state, "w4-t1", "w4-t1-qa", "done");
  reply(state, "w4-t1", "w4-t1-dev", "done");
  await until(() => sent.length >= 2);
  assert.equal(sent.length, 2);
  assert.match(sent[0].msg.content, /w4-t1-dev/);
  assert.match(sent[1].msg.content, /w4-t1-qa/);
  await handlers.session_shutdown();
});

await test("replies that came before the session started wake it at start", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done");
  await handlers.session_start();
  assert.equal(sent.length, 1);
  await handlers.session_shutdown();
});

await test("replies of another tab do not wake this one", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  await handlers.session_start();
  reply(state, "w9-t9", "w9-t9-dev", "done");
  await sleep(2500);
  assert.equal(sent.length, 0);
  await handlers.session_shutdown();
});

await test("the prefix comes from HERDR_TAB_ID when AGENT_ROLE_PREFIX is not set", async () => {
  process.env.HERDR_TAB_ID = "wT:t2";
  const { handlers, sent, state } = await load("orch-wake.ts", {});
  reply(state, "wt-t2", "wt-t2-dev", "done");
  await handlers.session_start();
  assert.equal(sent.length, 1);
  await handlers.session_shutdown();
  delete process.env.HERDR_TAB_ID;
});

await test("the watchdog warns once about an old pending task", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", {
    AGENT_ROLE_PREFIX: "w4-t1",
    AGENT_ROLES_WATCHDOG_MS: "4000",
  });
  pendingFile(state, "w4-t1", "w4-t1-dev", new Date(Date.now() - 10000).toISOString());
  pendingFile(state, "w4-t1", "w4-t1-qa"); // new: no warning yet
  await handlers.session_start();
  await until(() => sent.length > 0);
  await sleep(1600); // two more checks: no second warning for dev, none for qa
  assert.equal(sent.length, 1);
  assert.match(sent[0].msg.content, /w4-t1-dev has had no reply/);
  assert.equal(sent[0].msg.customType, "agent-watchdog");
  await handlers.session_shutdown();
});

await test("no prefix: the extension does nothing", async () => {
  delete process.env.HERDR_TAB_ID;
  const { handlers } = await load("orch-wake.ts", {});
  assert.deepEqual(Object.keys(handlers), []);
});

// --- orch-wake: environment, activation, ownership -------------------------
await test("an empty AGENT_ROLE_PREFIX falls back to HERDR_TAB_ID", async () => {
  await withEnv({ HERDR_TAB_ID: "wT:t2" }, async () => {
    const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "" });
    reply(state, "wt-t2", "wt-t2-dev", "done");
    await handlers.session_start();
    assert.equal(sent.length, 1);
    assert.equal(process.env.AGENT_ROLES_ASYNC_PREFIX, "wt-t2");
    await handlers.session_shutdown();
  });
});

await test("an empty prefix and no tab id: nothing is registered", async () => {
  await withEnv({ HERDR_TAB_ID: "" }, async () => {
    const { handlers } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "" });
    assert.deepEqual(Object.keys(handlers), []);
    assert.equal(process.env.AGENT_ROLES_ASYNC, undefined);
  });
});

await test("an empty AGENT_ROLES_STATE_DIR falls back to XDG_STATE_HOME, then to HOME", async () => {
  const xdg = fs.mkdtempSync(path.join(tmp, "xdg-"));
  await withEnv({ XDG_STATE_HOME: xdg }, async () => {
    const { handlers, sent } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: "" });
    reply(path.join(xdg, "agent-roles"), "w4-t1", "w4-t1-dev", "done");
    await handlers.session_start();
    assert.equal(sent.length, 1);
    await handlers.session_shutdown();
  });
  const home = fs.mkdtempSync(path.join(tmp, "home-"));
  await withEnv({ XDG_STATE_HOME: "", HOME: home }, async () => {
    const { handlers, sent } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: "" });
    reply(path.join(home, ".local/state/agent-roles"), "w4-t1", "w4-t1-dev", "done");
    await handlers.session_start();
    assert.equal(sent.length, 1);
    await handlers.session_shutdown();
  });
});

await test("an invalid AGENT_ROLES_WATCHDOG_MS gives the default, not an alert at once", async () => {
  for (const bad of ["", "abc", "0", "-5"]) {
    const { handlers, sent, state } = await load("orch-wake.ts", {
      AGENT_ROLE_PREFIX: "w4-t1",
      AGENT_ROLES_WATCHDOG_MS: bad,
    });
    pendingFile(state, "w4-t1", "w4-t1-dev", new Date(Date.now() - 10000).toISOString());
    await handlers.session_start();
    await sleep(1300);
    assert.equal(sent.length, 0, `limit "${bad}" must not alert for a 10 s old task`);
    await handlers.session_shutdown();
  }
});

await test("AGENT_ROLE_MODE set: an active role agent never activates orch-wake", async () => {
  const { handlers, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLE_MODE: "task" });
  assert.deepEqual(Object.keys(handlers), []);
  assert.equal(process.env.AGENT_ROLES_ASYNC, undefined);
  assert.ok(!fs.existsSync(path.join(state, "replies")));
});

await test("AGENT_ROLE_MODE set after load: session_start does not activate", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done");
  process.env.AGENT_ROLE_MODE = "chat";
  await handlers.session_start({}, ctx("s1"));
  assert.equal(process.env.AGENT_ROLES_ASYNC, undefined);
  assert.equal(sent.length, 0);
  assert.ok(fs.existsSync(path.join(state, "replies/w4-t1/w4-t1-dev.json")));
  await handlers.session_shutdown();
});

await test("a non-interactive session (hasUI false) does not activate", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done");
  await handlers.session_start({}, { ...ctx("s1"), hasUI: false });
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
  assert.deepEqual(activeKeys(), []);
  assert.equal(sent.length, 0);
  assert.ok(fs.existsSync(path.join(state, "replies/w4-t1/w4-t1-dev.json")));
  await handlers.session_shutdown();
  // Without a context (a fake API) the session still starts.
  await handlers.session_start();
  assert.equal(sent.length, 1);
  await handlers.session_shutdown();
});

await test("a session file in the worker Pi dir does not activate; pi-agent2 is not excluded", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done");
  const worker = path.join(state, "pi-agent", "sessions", "a.jsonl");
  await handlers.session_start({}, ctx("s1", worker));
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
  assert.equal(sent.length, 0);
  assert.ok(fs.existsSync(path.join(state, "replies/w4-t1/w4-t1-dev.json")));
  await handlers.session_shutdown();
  // A sibling dir whose name starts the same is not the worker dir.
  await handlers.session_start({}, ctx("s1", path.join(state, "pi-agent2", "sessions", "a.jsonl")));
  assert.equal(process.env.AGENT_ROLES_ASYNC, "1");
  assert.equal(sent.length, 1);
  await handlers.session_shutdown();
});

await test("AGENT_ROLES_PI_DIR and links to the worker dir are excluded", async () => {
  const base = fs.mkdtempSync(path.join(tmp, "pidir-"));
  const real = path.join(base, "real-workers");
  fs.mkdirSync(path.join(real, "sessions"), { recursive: true });
  fs.symlinkSync(real, path.join(base, "link"));
  const own = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_PI_DIR: real });
  await own.handlers.session_start({}, ctx("s1", path.join(real, "sessions", "a.jsonl")));
  assert.equal(process.env.AGENT_ROLES_ASYNC, undefined, "a file in AGENT_ROLES_PI_DIR");
  await own.handlers.session_shutdown();
  const viaLink = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_PI_DIR: real });
  await viaLink.handlers.session_start({}, ctx("s1", path.join(base, "link", "sessions", "a.jsonl")));
  assert.equal(process.env.AGENT_ROLES_ASYNC, undefined, "a file below a link to it");
  await viaLink.handlers.session_shutdown();
  const other = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_PI_DIR: real });
  await other.handlers.session_start({}, ctx("s1", path.join(base, "real-workers2", "a.jsonl")));
  assert.equal(process.env.AGENT_ROLES_ASYNC, "1");
  await other.handlers.session_shutdown();
});

await test("caller_session: only the owner session wakes and claims the reply", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1", task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1);
  assert.ok(fs.existsSync(path.join(state, "handled/w4-t1/w4-t1-dev.t-1.json")));
  assert.ok(!fs.existsSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.json")));
  await handlers.session_shutdown();
});

await test("caller_session: another session, or a session without an id, leaves the reply alone", async () => {
  const other = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const noId = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  for (const [h, id] of [[other, "s2"], [noId, ""]]) {
    reply(h.state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
    await h.handlers.session_start({}, ctx(id));
  }
  assert.equal(process.env.AGENT_ROLES_ASYNC_SESSION, undefined);
  await sleep(2500); // the watcher and one poll
  for (const h of [other, noId]) {
    assert.equal(h.sent.length, 0);
    assert.ok(fs.existsSync(path.join(h.state, "replies/w4-t1/w4-t1-dev.json")), "stays in replies/");
    assert.ok(!fs.existsSync(path.join(h.state, "handled")));
    await h.handlers.session_shutdown();
  }
});

await test("a reply without caller_session wakes any session of the tab", async () => {
  const withId = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(withId.state, "w4-t1", "w4-t1-dev", "done");
  await withId.handlers.session_start({}, ctx("s9"));
  assert.equal(withId.sent.length, 1);
  await withId.handlers.session_shutdown();
  const noId = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(noId.state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "" });
  await noId.handlers.session_start({}, ctx(""));
  assert.equal(noId.sent.length, 1);
  await noId.handlers.session_shutdown();
});

await test("the watchdog respects caller_session", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", {
    AGENT_ROLE_PREFIX: "w4-t1",
    AGENT_ROLES_WATCHDOG_MS: "4000",
  });
  const old = new Date(Date.now() - 10000).toISOString();
  pendingFile(state, "w4-t1", "w4-t1-dev", old, { caller_session: "s1" });
  pendingFile(state, "w4-t1", "w4-t1-qa", old, { caller_session: "s2" });
  pendingFile(state, "w4-t1", "w4-t1-pm", old); // no owner: the tab
  await handlers.session_start({}, ctx("s1"));
  await until(() => sent.length >= 2);
  await sleep(1600);
  assert.deepEqual(sent.map((s) => s.msg.content.match(/w4-t1-\w+/)[0]).sort(), ["w4-t1-dev", "w4-t1-pm"]);
  await handlers.session_shutdown();
});

await test("the watchdog alerts again when a new task of the same agent stalls", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", {
    AGENT_ROLE_PREFIX: "w4-t1",
    AGENT_ROLES_WATCHDOG_MS: "4000",
  });
  const old = () => new Date(Date.now() - 10000).toISOString();
  pendingFile(state, "w4-t1", "w4-t1-dev", old(), { task_id: "t-1" });
  await handlers.session_start();
  await until(() => sent.length >= 1);
  assert.equal(sent.length, 1);
  pendingFile(state, "w4-t1", "w4-t1-dev", old(), { task_id: "t-2" }); // a new task
  await until(() => sent.length >= 2);
  assert.equal(sent.length, 2, "a new task_id alerts again");
  // Older markers have no task_id: a new started_at is a new task.
  pendingFile(state, "w4-t1", "w4-t1-dev", new Date(Date.now() - 20000).toISOString());
  await until(() => sent.length >= 3);
  assert.equal(sent.length, 3, "a new started_at alerts again");
  await sleep(2100); // same identity: no more alerts
  assert.equal(sent.length, 3);
  await handlers.session_shutdown();
});

await test("malformed, null and array JSON do not stop the scan of valid files", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", {
    AGENT_ROLE_PREFIX: "w4-t1",
    AGENT_ROLES_WATCHDOG_MS: "4000",
  });
  const rdir = path.join(state, "replies/w4-t1");
  const pdir = path.join(state, "pending/w4-t1");
  fs.mkdirSync(rdir, { recursive: true });
  fs.mkdirSync(pdir, { recursive: true });
  for (const [dir, base] of [[rdir, "a"], [pdir, "a"]]) {
    fs.writeFileSync(path.join(dir, `${base}-bad.json`), "{broken");
    fs.writeFileSync(path.join(dir, `${base}-null.json`), "null");
    fs.writeFileSync(path.join(dir, `${base}-array.json`), "[1]");
    fs.writeFileSync(path.join(dir, `${base}-str.json`), '"text"');
  }
  reply(state, "w4-t1", "z-dev", "done");
  pendingFile(state, "w4-t1", "z-qa", new Date(Date.now() - 10000).toISOString());
  await handlers.session_start({}, ctx("s1"));
  await until(() => sent.length >= 2);
  assert.deepEqual(sent.map((s) => s.msg.customType).sort(), ["agent-role-reply", "agent-watchdog"]);
  assert.ok(fs.existsSync(path.join(rdir, "a-null.json")), "a bad file stays");
  await handlers.session_shutdown();
});

await test("loading the file twice for one session wakes once and cleans up", async () => {
  const state = fs.mkdtempSync(path.join(tmp, "dup-"));
  const env = { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state };
  const a = await load("orch-wake.ts", env);
  const b = await load("orch-wake.ts", env);
  reply(state, "w4-t1", "w4-t1-dev", "done");
  await a.handlers.session_start({}, ctx("s1"));
  await b.handlers.session_start({}, ctx("s1"));
  assert.equal(activeKeys().length, 1);
  reply(state, "w4-t1", "w4-t1-qa", "done");
  await until(() => a.sent.length + b.sent.length >= 2);
  await sleep(2500);
  assert.equal(a.sent.length + b.sent.length, 2, "each reply wakes once");
  assert.equal(b.sent.length, 0, "the second load never activated");
  // The loser does not clear what the owner set.
  await b.handlers.session_shutdown();
  assert.deepEqual(asyncEnv(), ["1", "w4-t1", "s1"]);
  assert.equal(activeKeys().length, 1);
  await a.handlers.session_shutdown();
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
  assert.deepEqual(activeKeys(), []);
  // The key is free again: a later session starts cleanly.
  await b.handlers.session_start({}, ctx("s1"));
  assert.equal(process.env.AGENT_ROLES_ASYNC, "1");
  assert.equal(activeKeys().length, 1);
  await b.handlers.session_shutdown();
  assert.deepEqual(activeKeys(), []);
});

await test("a second session_start (/new, /resume) starts from nothing", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  await handlers.session_start({}, ctx("s1"));
  assert.deepEqual(asyncEnv(), ["1", "w4-t1", "s1"]);
  // No shutdown between: the old watcher, timers and key go away.
  await handlers.session_start({}, ctx("s2"));
  assert.deepEqual(asyncEnv(), ["1", "w4-t1", "s2"]);
  assert.equal(activeKeys().length, 1);
  assert.ok(activeKeys()[0].endsWith("\0s2"));
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  reply(state, "w4-t1", "w4-t1-qa", "done", "", "x\n", { caller_session: "s2" });
  await until(() => sent.length >= 1);
  await sleep(2500);
  assert.equal(sent.length, 1, "one watcher, and only for s2");
  assert.match(sent[0].msg.content, /w4-t1-qa/);
  // A session without an id drops the old id from the environment.
  await handlers.session_start({}, ctx(""));
  assert.deepEqual(asyncEnv(), ["1", "w4-t1", undefined]);
  // A worker session after an interactive one switches everything off.
  await handlers.session_start({}, ctx("s3", path.join(state, "pi-agent", "x.jsonl")));
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
  assert.deepEqual(activeKeys(), []);
  await handlers.session_shutdown();
});

// --- role-reply: environment and ownership ---------------------------------
await test("role-reply: an empty name, prefix or mode registers nothing", async () => {
  for (const key of ["AGENT_ROLE_NAME", "AGENT_ROLE_PREFIX", "AGENT_ROLE_MODE"]) {
    const { handlers } = await load("role-reply.ts", { ...taskEnv, [key]: "" });
    assert.deepEqual(Object.keys(handlers), [], `${key} is empty`);
  }
});

await test("role-reply: an empty state dir falls back to XDG_STATE_HOME, then to HOME", async () => {
  const xdg = fs.mkdtempSync(path.join(tmp, "xdg-"));
  await withEnv({ XDG_STATE_HOME: xdg }, async () => {
    const { handlers } = await load("role-reply.ts", { ...taskEnv, AGENT_ROLES_STATE_DIR: "" });
    pendingFile(path.join(xdg, "agent-roles"), "w4-t1", "w4-t1-dev");
    await handlers.agent_end({ messages: [assistant("a\nSTATUS: done")] });
    await handlers.agent_settled({ aborted: false });
    assert.ok(fs.existsSync(path.join(xdg, "agent-roles/replies/w4-t1/w4-t1-dev.json")));
  });
  const home = fs.mkdtempSync(path.join(tmp, "home-"));
  await withEnv({ XDG_STATE_HOME: "", HOME: home }, async () => {
    const { handlers } = await load("role-reply.ts", { ...taskEnv, AGENT_ROLES_STATE_DIR: "" });
    pendingFile(path.join(home, ".local/state/agent-roles"), "w4-t1", "w4-t1-dev");
    await handlers.agent_end({ messages: [assistant("a\nSTATUS: done")] });
    await handlers.agent_settled({ aborted: false });
    assert.ok(fs.existsSync(path.join(home, ".local/state/agent-roles/replies/w4-t1/w4-t1-dev.json")));
  });
});

await test("role-reply copies task_id, caller_session and caller_pane to the reply", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const marker = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, {
    task_id: "t-1", caller_session: "s1", caller_pane: "p-3",
  });
  await handlers.agent_end({ messages: [assistant("Did it.\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  const meta = JSON.parse(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.json"), "utf8"));
  assert.deepEqual([meta.task_id, meta.caller_session, meta.caller_pane], ["t-1", "s1", "p-3"]);
  assert.equal(meta.status, "done");
  assert.ok(!fs.existsSync(marker));
});

await test("role-reply leaves out owner fields that the marker does not have", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "", caller_session: 7 });
  await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  const meta = JSON.parse(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.json"), "utf8"));
  assert.deepEqual(Object.keys(meta).sort(), ["ended_at", "name", "reason", "status"]);
});

await test("role-reply does not crash on a corrupt or non-object marker", async () => {
  for (const content of ["{broken", "null", "[1]", '"s"']) {
    const { handlers, state } = await load("role-reply.ts", taskEnv);
    const marker = pendingFile(state, "w4-t1", "w4-t1-dev");
    fs.writeFileSync(marker, content);
    await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
    await handlers.agent_settled({ aborted: false });
    const meta = JSON.parse(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.json"), "utf8"));
    assert.equal(meta.status, "done", content);
    assert.ok(!fs.existsSync(marker), `${content}: the marker goes`);
  }
});

await test("role-reply keeps a newer marker whose task_id changed during the reply", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const marker = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-1", caller_session: "s1" });
  const replyJson = path.join(state, "replies/w4-t1/w4-t1-dev.t-1.json");
  // A new --prompt lands when the reply file is written, before the marker is removed.
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    realRename(from, to);
    if (to === replyJson) pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-2", caller_session: "s1" });
  };
  syncBuiltinESMExports();
  try {
    await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
    await handlers.agent_settled({ aborted: false });
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.equal(JSON.parse(fs.readFileSync(replyJson, "utf8")).task_id, "t-1");
  // Each task has its own marker file: t-1 goes, t-2 is not touched.
  assert.ok(!fs.existsSync(marker), "the marker of the answered task goes");
  const newer = path.join(path.dirname(marker), "w4-t1-dev.t-2.json");
  assert.equal(JSON.parse(fs.readFileSync(newer, "utf8")).task_id, "t-2", "the newer marker stays");
});

await test("role-reply: the older <name>.json is removed only when it is still the same task", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const marker = legacyPendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-1" });
  const replyJson = path.join(state, "replies/w4-t1/w4-t1-dev.t-1.json");
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    realRename(from, to);
    // A newer task writes the same older file name in the middle of the reply.
    if (to === replyJson) legacyPendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-2" });
  };
  syncBuiltinESMExports();
  try {
    await handlers.agent_start({});
    await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
    await handlers.agent_settled({ aborted: false });
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.equal(JSON.parse(fs.readFileSync(marker, "utf8")).task_id, "t-2", "the newer task keeps its marker");
  // The same task: the file goes.
  const same = legacyPendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-3" });
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("y\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.ok(!fs.existsSync(same));
});

await test("role-reply removes the marker of the task that it answered, by its own path", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const one = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-1" });
  const other = pendingFile(state, "w4-t1", "w4-t1-qa", undefined, { task_id: "t-1" }); // another agent
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.ok(!fs.existsSync(one));
  assert.ok(fs.existsSync(other), "a marker of another agent is not read or removed");
  assert.deepEqual(fs.readdirSync(path.join(state, "replies/w4-t1")).sort(), ["w4-t1-dev.t-1.json", "w4-t1-dev.t-1.md"]);
});

await test("role-reply does not read the sync directory", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const f = path.join(state, "sync/w4-t1/w4-t1-dev.t-1.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ name: "w4-t1-dev", task_id: "t-1", mode: "sync" }));
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.ok(!fs.existsSync(path.join(state, "replies")), "no reply for a --wait call");
  assert.ok(fs.existsSync(f), "its marker stays for agent-role");
});

// --- Review fixes: watchdog default, readiness, exclusion, validation -----
await test("the watchdog default is 15 minutes", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  pendingFile(state, "w4-t1", "w4-t1-dev", new Date(Date.now() - 14 * 60000).toISOString());
  pendingFile(state, "w4-t1", "w4-t1-qa", new Date(Date.now() - 16 * 60000).toISOString());
  await handlers.session_start({}, ctx("s1")); // the first scan runs at start
  assert.equal(sent.length, 1);
  assert.match(sent[0].msg.content, /w4-t1-qa has had no reply for 16 minutes/);
  await handlers.session_shutdown();
});

await test("a started watcher writes its file and the environment, shutdown removes both", async () => {
  const { handlers, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  assert.deepEqual(watcherFiles(state, "w4-t1"), [], "nothing at load");
  await handlers.session_start({}, ctx("s1"));
  assert.deepEqual(watcherFiles(state, "w4-t1"), [`${process.pid}.json`]);
  const rec = JSON.parse(fs.readFileSync(path.join(state, "watchers/w4-t1", `${process.pid}.json`), "utf8"));
  assert.deepEqual([rec.prefix, rec.pid, rec.session_id], ["w4-t1", process.pid, "s1"]);
  assert.ok(Date.parse(rec.started_at) > 0);
  assert.deepEqual(asyncEnv(), ["1", "w4-t1", "s1"]);
  assert.equal(asyncPid(), String(process.pid));
  // Start again: the file and the variables are for the new session.
  await handlers.session_start({}, ctx("s2"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, "watchers/w4-t1", `${process.pid}.json`), "utf8")).session_id, "s2");
  await handlers.session_shutdown();
  assert.deepEqual(watcherFiles(state, "w4-t1"), []);
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
  assert.equal(asyncPid(), undefined);
});

await test("a session that bails out leaves no watcher file", async () => {
  const { handlers, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  await handlers.session_start({}, { ...ctx("s1"), hasUI: false });
  await handlers.session_start({}, { ...ctx("s1"), mode: "rpc" });
  assert.deepEqual(watcherFiles(state, "w4-t1"), []);
  assert.equal(asyncPid(), undefined);
});

await test("a failed startup tears down and leaves AGENT_ROLES_ASYNC unset", async () => {
  const { handlers, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  fs.writeFileSync(path.join(state, "replies"), "a file where the dir should be");
  await assert.rejects(() => handlers.session_start({}, ctx("s1")));
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
  assert.equal(asyncPid(), undefined);
  assert.deepEqual(activeKeys(), []);
  assert.deepEqual(watcherFiles(state, "w4-t1"), []);
  await handlers.session_shutdown();
});

await test("an unsafe prefix registers nothing", async () => {
  for (const bad of ["../evil", "a/b", "..", "-x", ".hidden"]) {
    const { handlers } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: bad });
    assert.deepEqual(Object.keys(handlers), [], bad);
  }
});

await test("a rpc, json or print session does not activate; a tui session does", async () => {
  const { handlers, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  for (const mode of ["rpc", "json", "print"]) {
    await handlers.session_start({}, { ...ctx("s1"), mode, hasUI: true });
    assert.equal(process.env.AGENT_ROLES_ASYNC, undefined, mode);
    assert.deepEqual(watcherFiles(state, "w4-t1"), [], mode);
  }
  await handlers.session_start({}, { ...ctx("s1"), mode: "tui" });
  assert.equal(process.env.AGENT_ROLES_ASYNC, "1");
  await handlers.session_shutdown();
});

await test("the default worker dir under XDG_STATE_HOME is excluded with a custom state dir", async () => {
  const xdg = fs.mkdtempSync(path.join(tmp, "xdg-"));
  await withEnv({ XDG_STATE_HOME: xdg }, async () => {
    const { handlers, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
    assert.ok(!state.startsWith(xdg));
    const file = path.join(xdg, "agent-roles", "pi-agent", "sessions", "cwd", "a.jsonl");
    await handlers.session_start({}, ctx("s1", file));
    assert.equal(process.env.AGENT_ROLES_ASYNC, undefined);
    // Another dir of agent-roles is not a worker dir.
    await handlers.session_start({}, ctx("s1", path.join(xdg, "agent-roles", "other", "a.jsonl")));
    assert.equal(process.env.AGENT_ROLES_ASYNC, "1");
    await handlers.session_shutdown();
  });
});

await test("a custom worker dir with the worker marker is excluded without any variable", async () => {
  const base = fs.mkdtempSync(path.join(tmp, "marked-"));
  const agentDir = path.join(base, "somewhere", "agent");
  fs.mkdirSync(path.join(agentDir, "sessions", "cwd-encoded"), { recursive: true });
  const file = path.join(agentDir, "sessions", "cwd-encoded", "a.jsonl");
  const { handlers } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  // No marker yet: an ordinary Pi dir.
  await handlers.session_start({}, ctx("s1", file));
  assert.equal(process.env.AGENT_ROLES_ASYNC, "1");
  fs.writeFileSync(path.join(agentDir, ".agent-roles-worker-dir"), "x\n");
  await handlers.session_start({}, ctx("s1", file));
  assert.equal(process.env.AGENT_ROLES_ASYNC, undefined);
  // The session file need not exist yet, and a link to the dir counts.
  fs.symlinkSync(agentDir, path.join(base, "link"));
  await handlers.session_start({}, ctx("s1", path.join(base, "link", "sessions", "cwd-encoded", "new.jsonl")));
  assert.equal(process.env.AGENT_ROLES_ASYNC, undefined);
  await handlers.session_shutdown();
});

await test("hostile JSON does not break startup or block valid replies", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", {
    AGENT_ROLE_PREFIX: "w4-t1",
    AGENT_ROLES_WATCHDOG_MS: "4000",
  });
  const rdir = path.join(state, "replies/w4-t1");
  fs.mkdirSync(rdir, { recursive: true });
  const hostile = [
    { name: "a1", status: "done", reason: { toString: null } },
    { name: { toString: null }, status: "done" },
    { name: "a3", status: { toString: null } },
    { name: "a4", status: 7 },
    { status: "done" },
    { name: "a6", status: "done", caller_session: { toString: null } },
  ];
  hostile.forEach((rec, i) => fs.writeFileSync(path.join(rdir, `a${i}.json`), JSON.stringify(rec)));
  const old = new Date(Date.now() - 10000).toISOString();
  const pdir = path.join(state, "pending/w4-t1");
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, "p0.json"), JSON.stringify({ name: { toString: null }, started_at: old }));
  fs.writeFileSync(path.join(pdir, "p1.json"), JSON.stringify({ name: "p1", started_at: { toString: null } }));
  reply(state, "w4-t1", "z-dev", "done");
  pendingFile(state, "w4-t1", "z-qa", old);
  await handlers.session_start({}, ctx("s1"));
  assert.equal(process.env.AGENT_ROLES_ASYNC, "1", "startup went through");
  const texts = sent.map((s) => s.msg.content);
  assert.ok(texts.some((t) => /z-dev finished/.test(t)), "the valid reply wakes");
  assert.ok(texts.some((t) => /z-qa has had no reply/.test(t)), "the valid pending alerts");
  // A reason or an owner that is not a string counts as empty: no text from it.
  assert.ok(texts.some((t) => /a1 finished its task: STATUS done\. Its reply/.test(t)));
  assert.ok(texts.some((t) => /a6 finished/.test(t)));
  assert.ok(texts.every((t) => !/\[object|undefined|null/.test(t)), texts.join("\n"));
  // A name or a status that is not a string is not claimed: the file stays.
  for (const stays of ["a1", "a2", "a3", "a4"]) assert.ok(fs.existsSync(path.join(rdir, `${stays}.json`)), stays);
  assert.ok(!fs.existsSync(path.join(rdir, "a0.json")) && !fs.existsSync(path.join(rdir, "a5.json")));
  reply(state, "w4-t1", "y-dev", "done");
  await until(() => sent.some((s) => /y-dev finished/.test(s.msg.content)));
  assert.ok(sent.some((s) => /y-dev finished/.test(s.msg.content)), "a later reply wakes");
  await handlers.session_shutdown();
});

await test("a reply whose name or status is not a string stays in replies/", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const rdir = path.join(state, "replies/w4-t1");
  fs.mkdirSync(rdir, { recursive: true });
  fs.writeFileSync(path.join(rdir, "bad-name.json"), JSON.stringify({ name: { toString: null }, status: "done" }));
  fs.writeFileSync(path.join(rdir, "bad-status.json"), JSON.stringify({ name: "x", status: ["done"] }));
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 0);
  assert.deepEqual(fs.readdirSync(rdir).sort(), ["bad-name.json", "bad-status.json"]);
  assert.ok(!fs.existsSync(path.join(state, "handled")));
  await handlers.session_shutdown();
});

await test("a reply of another task cannot be claimed by this session, and each has its own text", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "text one\n", { caller_session: "s1", task_id: "t-1" });
  reply(state, "w4-t1", "w4-t1-dev", "failed", "boom", "text two\n", { caller_session: "s2", task_id: "t-2" });
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1);
  const md = path.join(state, "replies/w4-t1/w4-t1-dev.t-1.md");
  assert.ok(sent[0].msg.content.includes(md), sent[0].msg.content);
  assert.equal(fs.readFileSync(md, "utf8"), "text one\n");
  assert.ok(fs.existsSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-2.json")), "s2 keeps its reply");
  assert.equal(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-2.md"), "utf8"), "text two\n");
  await handlers.session_shutdown();
  // The other session claims its own pair, with its own text file.
  await handlers.session_start({}, ctx("s2"));
  assert.equal(sent.length, 2);
  assert.ok(sent[1].msg.content.includes(path.join(state, "replies/w4-t1/w4-t1-dev.t-2.md")));
  assert.match(sent[1].msg.content, /STATUS failed \(boom\)/);
  await handlers.session_shutdown();
});

// --- role-reply: start-bound settlement, task paths, readiness ---------------
await test("role-reply: unsafe name or prefix registers nothing", async () => {
  for (const [key, bad] of [["AGENT_ROLE_NAME", "../x"], ["AGENT_ROLE_NAME", "a/b"], ["AGENT_ROLE_NAME", "-x"],
    ["AGENT_ROLE_PREFIX", "../x"], ["AGENT_ROLE_PREFIX", ".."], ["AGENT_ROLE_PREFIX", "a/b"]]) {
    const { handlers } = await load("role-reply.ts", { ...taskEnv, [key]: bad });
    assert.deepEqual(Object.keys(handlers), [], `${key}=${bad}`);
  }
});

await test("role-reply writes one pair of files for each task_id", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const dir = path.join(state, "replies/w4-t1");
  for (const id of ["t-1", "t-2"]) {
    pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: id, caller_session: `s-${id}` });
    await handlers.agent_start({});
    await handlers.agent_end({ messages: [assistant(`reply ${id}\nSTATUS: done`)] });
    await handlers.agent_settled({ aborted: false });
  }
  assert.deepEqual(fs.readdirSync(dir).sort(),
    ["w4-t1-dev.t-1.json", "w4-t1-dev.t-1.md", "w4-t1-dev.t-2.json", "w4-t1-dev.t-2.md"]);
  assert.equal(fs.readFileSync(path.join(dir, "w4-t1-dev.t-1.md"), "utf8"), "reply t-1\nSTATUS: done\n");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "w4-t1-dev.t-1.json"), "utf8")).caller_session, "s-t-1");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "w4-t1-dev.t-2.json"), "utf8")).caller_session, "s-t-2");
});

await test("role-reply: a marker without task_id uses the older file names", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  pendingFile(state, "w4-t1", "w4-t1-dev");
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.deepEqual(fs.readdirSync(path.join(state, "replies/w4-t1")).sort(), ["w4-t1-dev.json", "w4-t1-dev.md"]);
});

await test("role-reply: an unsafe task_id does not leave replies/", async () => {
  for (const bad of ["../../escape", "a/b", "..", "-x"]) {
    const { handlers, state } = await load("role-reply.ts", taskEnv);
    const marker = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: bad });
    await handlers.agent_start({});
    await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
    await handlers.agent_settled({ aborted: false });
    const dir = path.join(state, "replies/w4-t1");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["w4-t1-dev.json", "w4-t1-dev.md"], bad);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "w4-t1-dev.json"), "utf8")).task_id, undefined);
    assert.ok(!fs.existsSync(path.join(state, "escape.json")) && !fs.existsSync(path.join(state, "..", "escape.json")));
    assert.ok(!fs.existsSync(marker), `${bad}: the marker that we answered goes`);
  }
});

await test("role-reply binds the reply to the marker that was there at agent_start", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const marker = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-1", caller_session: "s1" });
  await handlers.agent_start({});
  // A second marker replaces it in the middle of the run.
  pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-2", caller_session: "s2" });
  await handlers.agent_end({ messages: [assistant("answer one\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  const dir = path.join(state, "replies/w4-t1");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["w4-t1-dev.t-1.json", "w4-t1-dev.t-1.md"], "answers t-1 only");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "w4-t1-dev.t-1.json"), "utf8")).caller_session, "s1");
  const marker2 = path.join(path.dirname(marker), "w4-t1-dev.t-2.json");
  assert.equal(JSON.parse(fs.readFileSync(marker2, "utf8")).task_id, "t-2", "the marker of t-2 stays");
  assert.ok(!fs.existsSync(marker));
  // The next run answers t-2, not t-1.
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("answer two\nSTATUS: failed - no")] });
  await handlers.agent_settled({ aborted: false });
  assert.equal(fs.readFileSync(path.join(dir, "w4-t1-dev.t-2.md"), "utf8"), "answer two\nSTATUS: failed - no\n");
  assert.ok(!fs.existsSync(marker2));
});

await test("role-reply: a turn a person started is not taken by a marker that comes later", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  await handlers.agent_start({}); // no marker
  const marker = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-9", caller_session: "s1" });
  await handlers.agent_end({ messages: [assistant("human talk\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.ok(!fs.existsSync(path.join(state, "replies")), "no reply for a person's turn");
  assert.ok(fs.existsSync(marker), "the marker waits for its own run");
  // The run of the task: the text of the human turn does not leak into it.
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [] });
  await handlers.agent_settled({ aborted: false });
  assert.equal(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-9.md"), "utf8"), "(no reply text)\n");
});

await test("role-reply: a retry in the same turn keeps the marker of the first run", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-1" });
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("first")] });
  await handlers.agent_start({}); // a retry: the marker is still there
  await handlers.agent_end({ messages: [assistant("second\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.equal(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.md"), "utf8"), "second\nSTATUS: done\n");
});

await test("role-reply writes its ready file at session_start and removes only its own", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const ready = path.join(state, "ready/w4-t1/w4-t1-dev.json");
  assert.ok(!fs.existsSync(ready), "nothing at load");
  await handlers.session_start({}, {});
  const rec = JSON.parse(fs.readFileSync(ready, "utf8"));
  assert.deepEqual([rec.name, rec.pid], ["w4-t1-dev", process.pid]);
  assert.ok(Date.parse(rec.started_at) > 0);
  assert.deepEqual(fs.readdirSync(path.dirname(ready)), ["w4-t1-dev.json"], "no temp file");
  await handlers.session_shutdown();
  assert.ok(!fs.existsSync(ready));
  // A file of another process stays.
  fs.mkdirSync(path.dirname(ready), { recursive: true });
  fs.writeFileSync(ready, JSON.stringify({ name: "w4-t1-dev", pid: process.pid + 1 }));
  await handlers.session_shutdown();
  assert.ok(fs.existsSync(ready), "another pid: kept");
  fs.writeFileSync(ready, "not json");
  await handlers.session_shutdown();
  assert.ok(fs.existsSync(ready), "unreadable: kept");
});

await test("a chat agent writes no ready file", async () => {
  const { handlers, state } = await load("role-reply.ts", { ...taskEnv, AGENT_ROLE_MODE: "chat" });
  assert.deepEqual(Object.keys(handlers), []);
  assert.ok(!fs.existsSync(path.join(state, "ready")));
});

await test("writeAtomic never writes through a link at its temp path", async () => {
  const { mod, state } = await load("role-reply.ts", taskEnv);
  const victim = path.join(state, "victim.txt");
  fs.writeFileSync(victim, "keep me");
  const target = path.join(state, "out.json");
  const fixed = Buffer.from("0102030405ff", "hex");
  const realRandom = crypto.randomBytes;
  let calls = 0;
  crypto.randomBytes = (n) => (calls++ === 0 ? fixed : realRandom(n));
  syncBuiltinESMExports();
  try {
    // The first temp name is now known. Someone puts a link there.
    fs.symlinkSync(victim, `${target}.tmp-${process.pid}-${fixed.toString("hex")}`);
    mod.writeAtomic(target, "new data");
  } finally {
    crypto.randomBytes = realRandom;
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(victim, "utf8"), "keep me", "the link target is not written");
  assert.equal(fs.readFileSync(target, "utf8"), "new data");
  assert.ok(calls >= 2, "it took another temp name");
});

await test("writeAtomic removes its temp file when the rename fails", async () => {
  const { mod, state } = await load("role-reply.ts", taskEnv);
  const target = path.join(state, "adir");
  fs.mkdirSync(path.join(target, "inside"), { recursive: true }); // a rename onto a non-empty dir fails
  assert.throws(() => mod.writeAtomic(target, "data"));
  assert.deepEqual(fs.readdirSync(state).filter((f) => f.includes(".tmp-")), []);
});

// --- Review round 3: serialization, readiness binding, startup order -------
await test("role-reply: a second agent_start before agent_settled keeps the first snapshot", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const marker = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-1", caller_session: "s1" });
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("first")] });
  // A fresh lookup would pick t-0 because it sorts before the snapshotted t-1.
  const otherMarker = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-0", caller_session: "s2" });
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("second\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  const dir = path.join(state, "replies/w4-t1");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["w4-t1-dev.t-1.json", "w4-t1-dev.t-1.md"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "w4-t1-dev.t-1.json"), "utf8")).caller_session, "s1");
  assert.ok(!fs.existsSync(marker));
  assert.equal(JSON.parse(fs.readFileSync(otherMarker, "utf8")).task_id, "t-0", "the marker of t-0 stays");
});

await test("role-reply: a task queued behind a person's turn is picked up by the next run", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  await handlers.agent_start({}); // a person's turn: no marker
  pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-5" });
  await handlers.agent_end({ messages: [assistant("talk")] });
  await handlers.agent_start({}); // the queued task starts
  await handlers.agent_end({ messages: [assistant("done it\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.equal(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-5.md"), "utf8"), "done it\nSTATUS: done\n");
});

await test("role-reply writes no reply for a sync marker and leaves it alone", async () => {
  const { handlers, state } = await load("role-reply.ts", taskEnv);
  const marker = pendingFile(state, "w4-t1", "w4-t1-dev", undefined, { task_id: "t-1", mode: "sync" });
  await handlers.agent_start({});
  await handlers.agent_end({ messages: [assistant("x\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.ok(!fs.existsSync(path.join(state, "replies")), "no reply files");
  assert.equal(JSON.parse(fs.readFileSync(marker, "utf8")).mode, "sync", "agent-role removes it");
  // Without agent_start too.
  await handlers.agent_end({ messages: [assistant("y\nSTATUS: done")] });
  await handlers.agent_settled({ aborted: false });
  assert.ok(!fs.existsSync(path.join(state, "replies")));
});

await test("the watchdog ignores a sync marker and still alerts for an async one", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_WATCHDOG_MS: "4000" });
  const old = new Date(Date.now() - 20000).toISOString();
  pendingFile(state, "w4-t1", "w4-t1-dev", old, { task_id: "t-1", mode: "sync" });
  pendingFile(state, "w4-t1", "w4-t1-qa", old, { task_id: "t-2", mode: "async" });
  await handlers.session_start({}, ctx("s1"));
  await until(() => sent.length >= 1);
  await sleep(1500);
  assert.equal(sent.length, 1);
  assert.match(sent[0].msg.content, /w4-t1-qa has had no reply/);
  await handlers.session_shutdown();
});

await test("the ready file binds the worker to its start time and launch id", async () => {
  const { mod, handlers, state } = await load("role-reply.ts", { ...taskEnv, AGENT_ROLE_LAUNCH_ID: "launch-7" });
  await handlers.session_start({}, {});
  const rec = JSON.parse(fs.readFileSync(path.join(state, "ready/w4-t1/w4-t1-dev.json"), "utf8"));
  const ps = lstartC(process.pid);
  assert.ok(ps.length > 10);
  assert.equal(rec.proc_start, ps);
  assert.equal(mod.getProcStart(process.pid), ps);
  assert.equal(mod.getProcStart(spawnSync("true").pid), "", "a pid that is gone gives an empty string");
  assert.equal(rec.launch_id, "launch-7");
  await handlers.session_shutdown();
  const none = await load("role-reply.ts", taskEnv);
  await none.handlers.session_start({}, {});
  assert.equal(JSON.parse(fs.readFileSync(path.join(none.state, "ready/w4-t1/w4-t1-dev.json"), "utf8")).launch_id, "");
});

await test("role-reply resolves a relative state dir once", async () => {
  const rel = path.relative(process.cwd(), path.join(tmp, "relstate"));
  const { handlers } = await load("role-reply.ts", { ...taskEnv, AGENT_ROLES_STATE_DIR: rel });
  await handlers.session_start({}, {});
  assert.ok(fs.existsSync(path.join(tmp, "relstate/ready/w4-t1/w4-t1-dev.json")));
});

await test("the watcher file binds the process start time and a token that the session gets", async () => {
  const { handlers, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  await handlers.session_start({}, ctx("s1"));
  const rec = JSON.parse(fs.readFileSync(path.join(state, "watchers/w4-t1", `${process.pid}.json`), "utf8"));
  const ps = lstartC(process.pid);
  assert.equal(rec.proc_start, ps);
  assert.match(rec.token, /^[0-9a-f-]{36}$/);
  assert.equal(process.env.AGENT_ROLES_ASYNC_TOKEN, rec.token);
  await handlers.session_start({}, ctx("s2")); // a new session: a new token
  const rec2 = JSON.parse(fs.readFileSync(path.join(state, "watchers/w4-t1", `${process.pid}.json`), "utf8"));
  assert.notEqual(rec2.token, rec.token);
  assert.equal(process.env.AGENT_ROLES_ASYNC_TOKEN, rec2.token);
  await handlers.session_shutdown();
  assert.equal(process.env.AGENT_ROLES_ASYNC_TOKEN, undefined);
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
  assert.equal(asyncPid(), undefined);
});

// Regression: ps lstart is locale-dependent. A record written by a live watcher
// in the C form and read by a process under another locale (or the other way
// round) must not look like a different process. A live watcher is never
// declared dead, so its in-flight claim is never stolen.
await test("a live watcher recorded in another locale form is not treated as dead", async () => {
  await withEnv({ LC_ALL: "C", LANG: "C", LC_TIME: "C" }, async () => {
    const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
    const dir = path.join(state, "claiming/w4-t1");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(state, "watchers/w4-t1"), { recursive: true });
    const live = process.ppid;
    const cForm = lstartC(live);
    const other = swapDayMonth(cForm);
    assert.ok(cForm.length > 10 && other !== cForm, `the two locale forms differ: '${cForm}' vs '${other}'`);
    const token = crypto.randomUUID();
    fs.writeFileSync(
      path.join(state, "watchers/w4-t1", `${live}.json`),
      JSON.stringify({ pid: live, proc_start: other, token }),
    );
    const claim = path.join(dir, `w4-t1-dev.t-1.json.${live}.${token}.${crypto.randomUUID()}`);
    fs.writeFileSync(claim, JSON.stringify({ name: "w4-t1-dev", status: "done", task_id: "t-1" }));
    await handlers.session_start({}, ctx("s1"));
    assert.equal(sent.length, 0, "the claim of the live watcher is not taken");
    assert.ok(fs.existsSync(claim), "the in-flight claim stays");
    await handlers.session_shutdown();
  });
});

// The tolerant match must not merge two different instants of one pid: a reused
// pid still loses its stale claim.
await test("a watcher record with the same pid but another start is still reused", async () => {
  await withEnv({ LC_ALL: "C", LANG: "C", LC_TIME: "C" }, async () => {
    const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
    const dir = path.join(state, "claiming/w4-t1");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(state, "watchers/w4-t1"), { recursive: true });
    fs.mkdirSync(path.join(state, "replies/w4-t1"), { recursive: true });
    const live = process.ppid;
    const token = crypto.randomUUID();
    fs.writeFileSync(
      path.join(state, "watchers/w4-t1", `${live}.json`),
      JSON.stringify({ pid: live, proc_start: "Thu Jan  1 00:00:00 1970", token }),
    );
    fs.writeFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.md"), "the text\n");
    const claim = path.join(dir, `w4-t1-dev.t-1.json.${live}.${token}.${crypto.randomUUID()}`);
    fs.writeFileSync(claim, JSON.stringify({ name: "w4-t1-dev", status: "done", task_id: "t-1" }));
    await handlers.session_start({}, ctx("s1"));
    assert.equal(sent.length, 1, "the claim of the reused pid is taken");
    assert.ok(!fs.existsSync(claim), "the stale claim is gone");
    await handlers.session_shutdown();
  });
});

await test("a failed watcher file leaves the unread replies where they are", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done");
  fs.writeFileSync(path.join(state, "watchers"), "a file where the dir should be");
  await assert.rejects(() => handlers.session_start({}, ctx("s1")));
  assert.equal(sent.length, 0);
  assert.ok(fs.existsSync(path.join(state, "replies/w4-t1/w4-t1-dev.json")), "still unread");
  assert.ok(!fs.existsSync(path.join(state, "handled")));
  assert.deepEqual(asyncEnv(), [undefined, undefined, undefined]);
  assert.equal(process.env.AGENT_ROLES_ASYNC_TOKEN, undefined);
  assert.deepEqual(activeKeys(), []);
  await handlers.session_shutdown();
});

await test("the watcher file and the environment are there before the first scan", async () => {
  const { handlers, pi, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done");
  let seen;
  pi.sendMessage = () => {
    seen = { files: watcherFiles(state, "w4-t1"), env: process.env.AGENT_ROLES_ASYNC, token: process.env.AGENT_ROLES_ASYNC_TOKEN };
  };
  await handlers.session_start({}, ctx("s1"));
  assert.deepEqual(seen.files, [`${process.pid}.json`], "a watcher is published when the scan wakes");
  assert.equal(seen.env, "1");
  assert.ok(seen.token);
  await handlers.session_shutdown();
});

// --- Round 5: replies/ -> claiming/ -> handled/ ------------------------------------
// A reply is claimed on disk before its wake, and handled only when Pi has written
// the wake to the transcript (message_end).
const inReplies = (state, f = "w4-t1-dev.t-1.json") => fs.existsSync(path.join(state, "replies/w4-t1", f));
const inHandled = (state, f = "w4-t1-dev.t-1.json") => fs.existsSync(path.join(state, "handled/w4-t1", f));
const claims = (state) => {
  try {
    return fs.readdirSync(path.join(state, "claiming/w4-t1")).sort();
  } catch {
    return [];
  }
};
const inClaiming = (state) => claims(state).length > 0;
// The default for a busy Pi, but by hand: queued, and then the transcript.
const delivered = (handlers, msg) => {
  handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
  handlers.message_end({ type: "message_end", message: msg });
};

await test("the wake message carries its id and file, and the transcript commits the reply", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s1" });
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1);
  const { msg, opts } = sent[0];
  assert.equal(msg.customType, "agent-role-reply");
  assert.equal(msg.display, true);
  assert.match(msg.details.wakeId, /^[0-9a-f-]{36}$/);
  assert.equal(msg.details.file, "w4-t1-dev.t-1.json");
  assert.deepEqual(opts, { triggerTurn: true, deliverAs: "followUp" });
  assert.ok(inHandled(state) && !inReplies(state) && !inClaiming(state), "committed at message_end");
  await handlers.session_shutdown();
});

await test("the claim is on disk before the wake is sent, and only queued is not the transcript", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  let during;
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    during = { claims: claims(state), replies: inReplies(state), handled: inHandled(state) };
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg }); // queue only
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  // A session with a transcript file: its claims carry its tag.
  await handlers.session_start({}, ctx("s1", path.join(tmp, `session-${n++}.jsonl`)));
  assert.equal(during.claims.length, 1, "claimed when sendMessage runs");
  // <file>.<pid>.<watcher token>.<wake id>: the token is the one in the watcher file.
  const token = JSON.parse(fs.readFileSync(path.join(state, "watchers/w4-t1", `${process.pid}.json`), "utf8")).token;
  // <file>.<pid>.<watcher token>.<session tag>.<wake id>; the tag is 12 hex digits of
  // a hash of the session id.
  const tag = crypto.createHash("sha256").update("s1").digest("hex").slice(0, 12);
  assert.equal(during.claims[0], `w4-t1-dev.t-1.json.${process.pid}.${token}.${tag}.${sent[0].msg.details.wakeId}`);
  assert.ok(!during.replies && !during.handled);
  assert.ok(inClaiming(state) && !inReplies(state) && !inHandled(state), "queued is not committed");
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, "claiming/w4-t1", claims(state)[0]), "utf8")).status, "done");
  handlers.message_end({ message: sent[0].msg });
  assert.ok(inHandled(state) && !inClaiming(state));
  assert.equal(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.md"), "utf8"), "x\n", "the text stays");
  await handlers.session_shutdown();
});

await test("queue only, then shutdown: the claim goes back to replies/ and a new watcher sends the wake", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg }); // never message_end
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s1" });
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1);
  assert.ok(inClaiming(state));
  await handlers.session_shutdown(); // Pi stops before the transcript has the wake
  assert.ok(inReplies(state) && inClaiming(state) && !inHandled(state), "published with a recovery claim, not handled");
  handlers.message_end({ message: sent[0].msg }); // a late event of the old session: nothing
  assert.ok(inReplies(state) && !inHandled(state));
  // The restart: a new watcher (the same session resumed) replays the wake.
  const again = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  await again.handlers.session_start({}, ctx("s1"));
  assert.equal(again.sent.length, 1, "the wake is replayed");
  assert.ok(inHandled(state) && !inReplies(state) && !inClaiming(state));
  await again.handlers.session_shutdown();
});

await test("an idle Pi: message_start does not commit, message_end does, and a poll does not send twice", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  pi.sendMessage = (msg, opts) => void sent.push({ msg, opts }); // no queue event: Pi is idle
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1);
  assert.ok(inClaiming(state) && !inReplies(state) && !inHandled(state), "claimed, not handled yet");
  await sleep(2600); // a poll runs: the claim is not in replies/, so it is not sent again
  assert.equal(sent.length, 1);
  // Other messages do not commit it.
  handlers.message_end({ message: { role: "user", content: "hi" } });
  handlers.message_end({ message: { details: { wakeId: "not-ours" } } });
  handlers.message_end({});
  handlers.message_start({ type: "message_start", message: sent[0].msg }); // the run starts
  assert.ok(inClaiming(state) && !inHandled(state), "message_start is not the transcript");
  handlers.message_end({ type: "message_end", message: sent[0].msg });
  assert.ok(inHandled(state) && !inClaiming(state), "message_end committed it");
  assert.equal(fs.readFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.md"), "utf8"), "x\n", "the text stays");
  handlers.message_end({ type: "message_end", message: sent[0].msg }); // a second commit: nothing
  await handlers.session_shutdown();
});

await test("Pi drops an async error (work_item_end with outcome error): the reply is restored and sent again", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  let fail = true;
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    if (fail) setTimeout(() => handlers.work_item_end({ type: "work_item_end", outcome: "error" }), 20);
    else delivered(handlers, msg);
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  await sleep(100);
  assert.equal(sent.length, 1);
  assert.ok(inReplies(state) && inClaiming(state) && !inHandled(state), "restored with a recovery claim after the error");
  await until(() => sent.length >= 2); // the next scan sends it again
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].msg.details.wakeId, sent[1].msg.details.wakeId, "a new wake id");
  // The transcript of the first, failed wake does nothing now.
  handlers.message_end({ message: sent[0].msg });
  assert.ok(!inHandled(state));
  fail = false;
  await until(() => inHandled(state), 6000);
  assert.ok(inHandled(state) && !inReplies(state) && !inClaiming(state));
  await handlers.session_shutdown();
});

await test("work_item_end with another outcome, or for a queued wake, does not restore", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  handlers.work_item_end({ type: "work_item_end", outcome: "ok" });
  handlers.work_item_end({});
  handlers.work_item_end({ type: "work_item_end", outcome: "error" }); // not for a queued wake
  await sleep(2600);
  assert.equal(sent.length, 1, "still claimed: no second wake");
  assert.ok(inClaiming(state) && !inReplies(state));
  await handlers.session_shutdown();
});

await test("a wake that Pi never took is restored after the ack timeout and sent again", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", {
    AGENT_ROLE_PREFIX: "w4-t1",
    AGENT_ROLES_ACK_TIMEOUT_MS: "300",
  });
  pi.sendMessage = (msg, opts) => void sent.push({ msg, opts }); // silent: no event at all
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1);
  await until(() => sent.length >= 2, 6000);
  assert.equal(sent.length, 2, "sent again after the timeout");
  assert.ok(inClaiming(state) && !inHandled(state), "claimed again for the second wake");
  delivered(handlers, sent[1].msg);
  assert.ok(inHandled(state) && !inClaiming(state));
  await sleep(2600);
  assert.equal(sent.length, 2, "committed: nothing more");
  await handlers.session_shutdown();
});

await test("a queued wake waits behind a long turn: no early retry, and the transcript commits it", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", {
    AGENT_ROLE_PREFIX: "w4-t1",
    AGENT_ROLES_ACK_TIMEOUT_MS: "300", // short: a queued wake must not be sent again for it
  });
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  await sleep(2700); // polls run, far past the timeout
  assert.equal(sent.length, 1, "no second wake while the follow-up waits");
  assert.ok(inClaiming(state));
  handlers.message_end({ message: sent[0].msg }); // the turn ended, the follow-up ran
  handlers.agent_settled({ type: "agent_settled" });
  assert.ok(inHandled(state) && !inClaiming(state) && !inReplies(state));
  await handlers.session_shutdown();
});

await test("a queued wake that never reaches the transcript is restored when the turn settles", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  let drop = true;
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    if (!drop) handlers.message_end({ type: "message_end", message: msg });
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  assert.ok(inClaiming(state));
  handlers.agent_settled({ type: "agent_settled" }); // the follow-up was cancelled with the turn
  assert.ok(inReplies(state) && inClaiming(state) && !inHandled(state), "restored with a recovery claim");
  drop = false;
  await until(() => sent.length >= 2); // the next scan sends it again
  assert.equal(sent.length, 2);
  assert.ok(inHandled(state) && !inReplies(state));
  await handlers.session_shutdown();
});

await test("agent_settled leaves a wake that Pi has not queued yet", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  pi.sendMessage = (msg, opts) => void sent.push({ msg, opts }); // idle Pi: the run starts later
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  handlers.agent_settled({ type: "agent_settled" });
  assert.ok(inClaiming(state), "not restored: it would be sent twice");
  delivered(handlers, sent[0].msg);
  assert.ok(inHandled(state));
  await handlers.session_shutdown();
});

await test("a wake that throws leaves the reply in replies/ and is sent again", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  let boom = true;
  pi.sendMessage = (msg, opts) => {
    if (boom) throw new Error("sendMessage failed");
    sent.push({ msg, opts });
    delivered(handlers, msg);
  };
  await handlers.session_start({}, ctx("s1"));
  assert.ok(inReplies(state) && inClaiming(state) && !inHandled(state), "restored with a recovery claim");
  assert.equal(sent.length, 0);
  boom = false; // the next poll sends it, once
  await until(() => sent.length > 0);
  await sleep(2300);
  assert.equal(sent.length, 1);
  assert.ok(inHandled(state) && !inReplies(state));
  await handlers.session_shutdown();
});

await test("a wake whose promise rejects leaves the reply in replies/ and is sent again", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  let reject = true;
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    if (reject) return Promise.reject(new Error("async failure"));
    delivered(handlers, msg);
  };
  await handlers.session_start({}, ctx("s1"));
  await sleep(50);
  assert.ok(inReplies(state) && inClaiming(state) && !inHandled(state), "restored with a recovery claim");
  reject = false;
  await until(() => sent.length >= 2);
  assert.equal(sent.length, 2);
  assert.ok(inHandled(state) && !inReplies(state));
  await handlers.session_shutdown();
});

await test("an unacknowledged reply stays for the next session", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  pi.sendMessage = (msg, opts) => void sent.push({ msg, opts });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s1" });
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1);
  await handlers.session_shutdown(); // in flight, never in the transcript
  assert.ok(inReplies(state) && inClaiming(state) && !inHandled(state));
  // A late message_end of the old session does nothing.
  handlers.message_end({ message: sent[0].msg });
  assert.ok(inReplies(state));
  // The next session of the owner wakes again, and Pi takes it.
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    delivered(handlers, msg);
  };
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 2);
  assert.ok(inHandled(state) && !inReplies(state));
  await handlers.session_shutdown();
});

await test("a second session_start restores the claim of the first", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  pi.sendMessage = (msg, opts) => void sent.push({ msg, opts });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  assert.ok(inClaiming(state));
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    delivered(handlers, msg);
  };
  await handlers.session_start({}, ctx("s2")); // /new: starts from nothing, replays
  assert.equal(sent.length, 2);
  assert.ok(inHandled(state) && !inClaiming(state));
  await handlers.session_shutdown();
});

await test("two watchers on one ownerless reply send exactly one wake", async () => {
  const state = fs.mkdtempSync(path.join(tmp, "race-"));
  const env = { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state };
  const a = await load("orch-wake.ts", env);
  const b = await load("orch-wake.ts", env);
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" }); // no caller_session
  // Different sessions of one tab; both scan at once.
  await a.handlers.session_start({}, ctx("sess-a"));
  await b.handlers.session_start({}, ctx("sess-b"));
  await sleep(2600);
  assert.equal(a.sent.length + b.sent.length, 1, "exactly one wake across both watchers");
  assert.ok(inHandled(state) && !inReplies(state) && !inClaiming(state));
  await a.handlers.session_shutdown();
  await b.handlers.session_shutdown();
  // Both watchers in one scan, before either one has seen the file go.
  const state2 = fs.mkdtempSync(path.join(tmp, "race-"));
  const env2 = { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state2 };
  const c = await load("orch-wake.ts", env2);
  const d = await load("orch-wake.ts", env2);
  for (const x of [c, d]) x.pi.sendMessage = (msg, opts) => void x.sent.push({ msg, opts }); // slow: queue only
  reply(state2, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-2" });
  await Promise.all([c.handlers.session_start({}, ctx("sess-c")), d.handlers.session_start({}, ctx("sess-d"))]);
  assert.equal(c.sent.length + d.sent.length, 1, "the loser of the rename sends nothing");
  await c.handlers.session_shutdown();
  await d.handlers.session_shutdown();
});

await test("a watcher that loses the claim rename sends no wake", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    // The other watcher got there first.
    if (String(to).includes(`${path.sep}claiming${path.sep}`)) {
      realRename(from, path.join(state, "stolen"));
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1"));
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.equal(sent.length, 0, "no wake for a reply that another watcher took");
  assert.ok(!inClaiming(state));
  await handlers.session_shutdown();
});

await test("a claim of a watcher that was killed is recovered and delivered", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const dir = path.join(state, "claiming/w4-t1");
  fs.mkdirSync(dir, { recursive: true });
  const rec = { name: "w4-t1-dev", status: "done", reason: "", caller_session: "s1", task_id: "t-1" };
  fs.mkdirSync(path.join(state, "replies/w4-t1"), { recursive: true });
  fs.writeFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.md"), "the text\n");
  const dead = spawnSync("true").pid; // a pid that is gone
  const claim = path.join(dir, `w4-t1-dev.t-1.json.${dead}.${crypto.randomUUID()}`);
  fs.writeFileSync(claim, JSON.stringify(rec));
  // Not claims: other names are left alone.
  fs.writeFileSync(path.join(dir, "note.txt"), "x");
  fs.writeFileSync(path.join(dir, `w4-t1-qa.t-2.json.notapid.${crypto.randomUUID()}`), JSON.stringify(rec));
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1, "the recovered reply is delivered");
  assert.ok(sent[0].msg.content.includes("w4-t1-dev.t-1.md"));
  assert.ok(inHandled(state) && !inReplies(state));
  assert.ok(!fs.existsSync(claim));
  assert.equal(claims(state).length, 2, "a note and a name without a pid stay");
  assert.ok(claims(state).includes("note.txt"));
  await handlers.session_shutdown();
});

await test("a claim of a live watcher is not taken, a claim of a reused pid is", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const dir = path.join(state, "claiming/w4-t1");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(state, "watchers/w4-t1"), { recursive: true });
  const rec = { name: "w4-t1-dev", status: "done", task_id: "t-1" };
  // A live process (the parent of this test). Its pid is in two claims, and the
  // watcher file names another start time: the pid was reused, so the claims are
  // orphans.
  const live = process.ppid;
  const start = spawnSync("ps", ["-o", "lstart=", "-p", String(live)], { encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(path.join(state, "watchers/w4-t1", `${live}.json`), JSON.stringify({ pid: live, proc_start: "Thu Jan  1 00:00:00 1970" }));
  fs.writeFileSync(path.join(dir, `w4-t1-dev.t-1.json.${live}.${crypto.randomUUID()}`), JSON.stringify(rec));
  fs.writeFileSync(path.join(dir, `w4-t1-qa.t-2.json.${live}.${crypto.randomUUID()}`), JSON.stringify({ ...rec, name: "w4-t1-qa", task_id: "t-2" }));
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 2, "both are taken: the watcher file does not match the process");
  fs.writeFileSync(path.join(state, "watchers/w4-t1", `${live}.json`), JSON.stringify({ pid: live, proc_start: start }));
  const again = path.join(dir, `w4-t1-pm.t-3.json.${live}.${crypto.randomUUID()}`);
  fs.writeFileSync(again, JSON.stringify({ ...rec, name: "w4-t1-pm", task_id: "t-3" }));
  await sleep(2600);
  assert.equal(sent.length, 2, "a claim of a live watcher (the start time matches) stays");
  assert.ok(fs.existsSync(again));
  await handlers.session_shutdown();
});

await test("a claim with the pid of this process and an old watcher token is recovered at once", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const dir = path.join(state, "claiming/w4-t1");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(state, "replies/w4-t1"), { recursive: true });
  fs.writeFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.md"), "the text\n");
  // A watcher died. This new watcher has its pid (the pid was reused), but not
  // its token: the claim is not ours.
  const oldToken = crypto.randomUUID();
  const oldClaim = path.join(dir, `w4-t1-dev.t-1.json.${process.pid}.${oldToken}.${crypto.randomUUID()}`);
  fs.writeFileSync(oldClaim, JSON.stringify({ name: "w4-t1-dev", status: "done", task_id: "t-1" }));
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1, "the claim of the dead watcher is delivered");
  assert.ok(!fs.existsSync(oldClaim));
  assert.ok(inHandled(state) && !inReplies(state) && !inClaiming(state));
  // The same for a claim that has no token (an older version) and our pid.
  const legacy = path.join(dir, `w4-t1-qa.t-2.json.${process.pid}.${crypto.randomUUID()}`);
  fs.writeFileSync(legacy, JSON.stringify({ name: "w4-t1-qa", status: "done", task_id: "t-2" }));
  await until(() => sent.length >= 2, 5000);
  assert.equal(sent.length, 2);
  await handlers.session_shutdown();
});

await test("a claim of a live watcher needs its pid, start time and token", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const dir = path.join(state, "claiming/w4-t1");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(state, "watchers/w4-t1"), { recursive: true });
  const live = process.ppid;
  const start = spawnSync("ps", ["-o", "lstart=", "-p", String(live)], { encoding: "utf8" }).stdout.trim();
  const tokenA = crypto.randomUUID();
  const tokenB = crypto.randomUUID();
  fs.writeFileSync(path.join(state, "watchers/w4-t1", `${live}.json`), JSON.stringify({ pid: live, proc_start: start, token: tokenA }));
  const mk = (name, id, token) => {
    const f = path.join(dir, `${name}.${id}.json.${live}.${token}.${crypto.randomUUID()}`);
    fs.writeFileSync(f, JSON.stringify({ name, status: "done", task_id: id }));
    return f;
  };
  const mine = mk("w4-t1-dev", "t-1", tokenA); // the live watcher: its token
  const reused = mk("w4-t1-qa", "t-2", tokenB); // a new watcher got this pid: another token
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1, "only the claim with another token is taken");
  assert.match(sent[0].msg.content, /w4-t1-qa/);
  assert.ok(fs.existsSync(mine), "the claim of the live watcher stays");
  assert.ok(!fs.existsSync(reused));
  await handlers.session_shutdown();
});

const entriesOf = () => {
  const list = [];
  return {
    list,
    ctx: (id) => ({
      hasUI: true,
      sessionManager: { getSessionId: () => id, getSessionFile: () => undefined, getEntries: () => list },
    }),
  };
};
const customEntry = (msg) => ({ type: "custom_message", customType: msg.customType, details: msg.details });

await test("message_end alone does not commit: the wake must be in the session entries", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const session = entriesOf();
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    handlers.message_end({ type: "message_end", message: msg }); // Pi appends only after this
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, session.ctx("s1"));
  assert.equal(sent.length, 1);
  assert.ok(inClaiming(state) && !inHandled(state) && !inReplies(state), "right after message_end: still claimed");
  session.list.push(customEntry(sent[0].msg)); // Pi appends the entry
  await new Promise((r) => setImmediate(r));
  assert.ok(inHandled(state) && !inClaiming(state), "the entry is there: committed");
  await handlers.session_shutdown();
});

await test("the entry that appears in the same turn as message_end commits at once", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const session = entriesOf();
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    handlers.message_end({ type: "message_end", message: msg });
    session.list.push(customEntry(msg)); // appended right after the handlers returned
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, session.ctx("s1"));
  await new Promise((r) => queueMicrotask(r));
  assert.ok(inHandled(state) && !inClaiming(state));
  await handlers.session_shutdown();
});

await test("a stop after message_end but before the append gives the reply back, and a restart replays it", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const session = entriesOf();
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    handlers.message_end({ type: "message_end", message: msg }); // and Pi stops before it appends
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s1" });
  await handlers.session_start({}, session.ctx("s1"));
  assert.ok(inClaiming(state) && !inHandled(state));
  await handlers.session_shutdown(); // no entry: the wake is not in the session
  assert.ok(inReplies(state) && inClaiming(state) && !inHandled(state), "restored with a recovery claim, not handled");
  // The restart (the session resumed): the wake is sent again, and now persisted.
  const again = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const session2 = entriesOf();
  again.pi.sendMessage = (msg, opts) => {
    again.sent.push({ msg, opts });
    again.handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    session2.list.push(customEntry(msg));
    again.handlers.message_end({ type: "message_end", message: msg });
  };
  await again.handlers.session_start({}, session2.ctx("s1"));
  assert.equal(again.sent.length, 1, "replayed");
  assert.ok(inHandled(state) && !inReplies(state) && !inClaiming(state));
  await again.handlers.session_shutdown();
});

// A fresh Pi session keeps its entries in memory until the first user or assistant
// message writes the session file. getEntries() has the wake, the file has not.
await test("a wake that is in memory but not in the session file is not committed", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const file = path.join(tmp, `session-${n++}.jsonl`); // not written yet
  const session = entriesOf();
  const fileCtx = (id) => ({
    hasUI: true,
    sessionManager: { getSessionId: () => id, getSessionFile: () => file, getEntries: () => session.list },
  });
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    session.list.push(customEntry(msg)); // in memory
    handlers.message_end({ type: "message_end", message: msg });
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s1" });
  await handlers.session_start({}, fileCtx("s1"));
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1);
  assert.ok(inClaiming(state) && !inHandled(state) && !inReplies(state), "in memory only: still claimed");
  // A file that has other lines but not the wake: still not.
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "s1" }) + "\n" +
    JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }) + "\n");
  handlers.agent_settled({ type: "agent_settled" });
  assert.ok(inReplies(state) || inClaiming(state), "not handled");
  assert.ok(!inHandled(state));
  await handlers.session_shutdown(); // Pi exits before the first flush that has the wake
  assert.ok(inReplies(state) && inClaiming(state) && !inHandled(state), "restored with a recovery claim");
  // The restart replays it. This time the file gets the line, and then it commits.
  const again = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const session2 = entriesOf();
  const file2 = path.join(tmp, `session-${n++}.jsonl`);
  again.pi.sendMessage = (msg, opts) => {
    again.sent.push({ msg, opts });
    again.handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    session2.list.push(customEntry(msg));
    again.handlers.message_end({ type: "message_end", message: msg });
  };
  await again.handlers.session_start({}, {
    hasUI: true,
    sessionManager: { getSessionId: () => "s1", getSessionFile: () => file2, getEntries: () => session2.list },
  });
  assert.equal(again.sent.length, 1, "replayed");
  assert.ok(inClaiming(state) && !inHandled(state), "the file has no line yet");
  fs.writeFileSync(file2, JSON.stringify({ type: "custom_message", customType: "agent-role-reply", details: again.sent[0].msg.details }) + "\n");
  again.handlers.agent_settled({ type: "agent_settled" });
  assert.ok(inHandled(state) && !inClaiming(state) && !inReplies(state), "the file has the line: committed");
  await again.handlers.session_shutdown();
});

await test("a line in the session file for the wake id is checked as JSON, not as text", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const file = path.join(tmp, `session-${n++}.jsonl`);
  const session = entriesOf();
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    session.list.push(customEntry(msg));
    handlers.message_end({ type: "message_end", message: msg });
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, {
    hasUI: true,
    sessionManager: { getSessionId: () => "s1", getSessionFile: () => file, getEntries: () => session.list },
  });
  const id = sent[0].msg.details.wakeId;
  // The id is in the file, but as text of a user message, and in a half line.
  fs.writeFileSync(file, JSON.stringify({ type: "message", message: { content: `see ${id}` } }) + "\n" + `{"type":"custom_message","details":{"wakeId":"${id}"`);
  handlers.agent_settled({ type: "agent_settled" });
  assert.ok(!inHandled(state), "not a custom_message line");
  fs.appendFileSync(file, "}}\n"); // the line is whole now
  handlers.agent_settled({ type: "agent_settled" });
  assert.ok(inHandled(state), "the whole line commits");
  await handlers.session_shutdown();
});

await test("a transient rename error at the commit sends no second wake and the next poll commits", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  const realRename = fs.renameSync;
  let failed = 0;
  fs.renameSync = (from, to) => {
    // Every move to handled/ fails while the patch is on: message_end, its two
    // looks right after it, and the scan that the directory watcher starts.
    if (String(to).includes(`${path.sep}handled${path.sep}`)) {
      failed++;
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1")); // default harness: queued, then message_end
    await sleep(50); // the microtask and the setImmediate look
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.ok(failed >= 3, `the commit was tried ${failed} times`);
  assert.equal(sent.length, 1);
  assert.ok(inClaiming(state) && !inHandled(state) && !inReplies(state), "still claimed: the move failed");
  await until(() => inHandled(state), 6000); // a poll commits it
  assert.ok(inHandled(state) && !inClaiming(state) && !inReplies(state));
  await sleep(300);
  assert.equal(sent.length, 1, "no second wake");
  await handlers.session_shutdown();
});

await test("a transient link error at the give-back keeps the wake in flight until it works", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  let boom = true;
  pi.sendMessage = (msg, opts) => {
    if (boom) throw new Error("sendMessage failed");
    sent.push({ msg, opts });
    delivered(handlers, msg);
  };
  // The give-back publishes a hard link in replies/.
  const realLink = fs.linkSync;
  let failed = 0;
  fs.linkSync = (from, to) => {
    if (failed === 0 && String(from).includes(`${path.sep}claiming${path.sep}`)) {
      failed++;
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    return realLink(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1"));
  } finally {
    fs.linkSync = realLink;
    syncBuiltinESMExports();
  }
  assert.equal(failed, 1);
  assert.ok(inClaiming(state) && !inReplies(state), "the give-back failed: the claim is still there");
  boom = false;
  await until(() => inHandled(state), 9000); // a poll gives it back, and then sends it
  assert.equal(sent.length, 1, "one wake in the end");
  assert.ok(inHandled(state) && !inClaiming(state) && !inReplies(state));
  await handlers.session_shutdown();
});

await test("a shutdown commits a wake whose entry is in the session, and gives back the others", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const session = entriesOf();
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    handlers.message_end({ type: "message_end", message: msg });
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "y\n", { task_id: "t-2" });
  await handlers.session_start({}, session.ctx("s1"));
  assert.equal(sent.length, 2);
  session.list.push(customEntry(sent[0].msg)); // only the first was appended
  await handlers.session_shutdown();
  assert.ok(inHandled(state, "w4-t1-dev.t-1.json") && !inReplies(state, "w4-t1-dev.t-1.json"));
  assert.ok(inReplies(state, "w4-t1-dev.t-2.json") && !inHandled(state, "w4-t1-dev.t-2.json"));
});

await test("a session manager that cannot list entries: message_end is the proof", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, { hasUI: true, sessionManager: { getSessionId: () => "s1" } });
  assert.equal(sent.length, 1);
  assert.ok(inHandled(state) && !inClaiming(state));
  await handlers.session_shutdown();
});

// --- Round 7: every move is under the lock of the worker ------------------------
// The lock of a worker: a flock(2) lock on <state>/locks/<prefix>/<name>.lock, the
// lock that agent-role takes (see orch-wake.ts, flockNb). Helpers:
const FLOCK_HOLD_PERL =
  'use Fcntl ":flock"; open(my $fh, ">>", $ARGV[0]) or die $!; flock($fh, LOCK_EX) or die $!; $| = 1; print "held\n"; sleep $ARGV[1];';
const lockFile = (state, name = "w4-t1-dev") => {
  const f = path.join(state, "locks/w4-t1", `${name}.lock`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  return f;
};
// Is the lock held by someone else? (a try on a new fd, released at once)
const lockBusy = (file) => {
  const r = spawnSync("perl", ["-e", 'use Fcntl ":flock"; open(my $fh, ">>", $ARGV[0]) or exit 2; exit(flock($fh, LOCK_EX | LOCK_NB) ? 1 : 0)', file]);
  return r.status === 0;
};
// Hold the lock in another process: a perl, or a bash that does what agent-role does
// (exec 9>>file, then flock on fd 9). release() is SIGKILL: the kernel frees the lock.
async function holdLock(state, name = "w4-t1-dev", kind = "perl") {
  const file = lockFile(state, name);
  const child =
    kind === "bash"
      ? spawn("bash", ["-c", 'exec 9>>"$1"; perl -e \'use Fcntl ":flock"; open(my $fh, ">&=", 9) or die; flock($fh, LOCK_EX | LOCK_NB) or exit 11;\' 9 && echo held && exec perl -e "sleep 120"', "_", file], { stdio: ["ignore", "pipe", "ignore"] })
      : spawn("perl", ["-e", FLOCK_HOLD_PERL, file, "120"], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", () => reject(new Error("the holder exited")));
  });
  return {
    file,
    child,
    release: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const gone = new Promise((r) => child.once("exit", r));
        child.kill("SIGKILL");
        await gone;
      }
    },
  };
}
// Hold it in this process, on an fd of its own: closing the fd is the release.
function nodeHold(state, name = "w4-t1-dev") {
  const fd = fs.openSync(lockFile(state, name), "a+", 0o600);
  execFileSync("perl", ["-e", 'use Fcntl ":flock"; open(my $fh, ">&=", 3) or die $!; flock($fh, LOCK_EX | LOCK_NB) or exit 11;'], { stdio: ["ignore", "ignore", "ignore", fd] });
  return { release: () => fs.closeSync(fd) };
}

await test("while another process holds the lock of a worker, no reply of it is claimed", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  reply(state, "w4-t1", "w4-t1-qa", "done", "", "y\n", { task_id: "t-2" });
  const hold = await holdLock(state, "w4-t1-dev", "bash"); // agent-role --prompt of w4-t1-dev is checking
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 1, "the other worker is not locked: its reply is delivered");
  assert.match(sent[0].msg.content, /w4-t1-qa/);
  await sleep(2600); // polls
  assert.equal(sent.length, 1);
  assert.ok(inReplies(state) && !inClaiming(state) && !inHandled(state), "the reply of the locked worker did not move");
  assert.ok(lockBusy(hold.file), "the lock of agent-role is still held");
  await hold.release(); // kill -9: the lock is free at once
  assert.ok(!lockBusy(hold.file));
  await until(() => sent.length >= 2, 5000); // the next poll
  assert.equal(sent.length, 2);
  assert.match(sent[1].msg.content, /w4-t1-dev/);
  assert.ok(inHandled(state) && !inReplies(state));
  assert.ok(fs.existsSync(hold.file) && !lockBusy(hold.file), "the watcher released its lock, and the file stays");
  await handlers.session_shutdown();
});

await test("a holder that is killed (SIGKILL) frees the lock: the reply goes out with no clean-up", async () => {
  for (const kind of ["perl", "bash"]) {
    const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
    reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
    const hold = await holdLock(state, "w4-t1-dev", kind);
    await handlers.session_start({}, ctx("s1"));
    assert.equal(sent.length, 0, `${kind}: held`);
    await hold.release();
    await until(() => sent.length >= 1, 5000);
    assert.equal(sent.length, 1, `${kind}: delivered after the kill`);
    assert.ok(inHandled(state));
    await handlers.session_shutdown();
  }
});

await test("a commit waits for the lock of the worker, and no second wake is sent", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  let hold;
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    hold = nodeHold(state); // agent-role takes the lock while Pi takes the wake
    delivered(handlers, msg);
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  await new Promise((r) => setImmediate(r));
  assert.ok(inClaiming(state) && !inHandled(state), "locked: not committed");
  hold.release();
  await until(() => inHandled(state), 5000);
  assert.ok(inHandled(state) && !inClaiming(state));
  assert.equal(sent.length, 1);
  await handlers.session_shutdown();
});

await test("a give-back waits for the lock of the worker, and a shutdown leaves the claim", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  let hold;
  let boom = true;
  pi.sendMessage = (msg, opts) => {
    if (boom) {
      hold = nodeHold(state);
      throw new Error("sendMessage failed");
    }
    sent.push({ msg, opts });
    delivered(handlers, msg);
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  await handlers.session_start({}, ctx("s1"));
  assert.ok(inClaiming(state) && !inReplies(state), "locked: not given back");
  boom = false;
  hold.release();
  await until(() => inHandled(state), 9000); // the poll gives it back, then sends it
  assert.equal(sent.length, 1);
  assert.ok(inHandled(state) && !inClaiming(state) && !inReplies(state));
  await handlers.session_shutdown();
  // A shutdown with the worker locked leaves the claim for the next watcher.
  const two = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  two.pi.sendMessage = (msg, opts) => void two.sent.push({ msg, opts }); // idle: no events
  reply(two.state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s1" });
  await two.handlers.session_start({}, ctx("s1"));
  assert.ok(inClaiming(two.state));
  const hold2 = nodeHold(two.state);
  await two.handlers.session_shutdown();
  assert.ok(inClaiming(two.state) && !inReplies(two.state), "locked at shutdown: the claim stays");
  hold2.release();
  const three = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: two.state });
  await three.handlers.session_start({}, ctx("s1")); // the new watcher gives it back, and sends it
  assert.equal(three.sent.length, 1);
  assert.ok(inHandled(two.state) && !inClaiming(two.state));
  await three.handlers.session_shutdown();
});

await test("an orphaned claim is recovered only under the lock of its worker", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const dir = path.join(state, "claiming/w4-t1");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(state, "replies/w4-t1"), { recursive: true });
  fs.writeFileSync(path.join(state, "replies/w4-t1/w4-t1-dev.t-1.md"), "the text\n");
  const claim = path.join(dir, `w4-t1-dev.t-1.json.${spawnSync("true").pid}.${crypto.randomUUID()}`);
  fs.writeFileSync(claim, JSON.stringify({ name: "w4-t1-dev", status: "done", task_id: "t-1" }));
  const hold = await holdLock(state, "w4-t1-dev");
  await handlers.session_start({}, ctx("s1"));
  await sleep(2300);
  assert.equal(sent.length, 0);
  assert.ok(fs.existsSync(claim), "locked: the claim was not touched");
  await hold.release();
  await until(() => sent.length >= 1, 5000);
  assert.equal(sent.length, 1);
  assert.ok(inHandled(state) && !fs.existsSync(claim));
  await handlers.session_shutdown();
});

await test("a reply that another session put in place while the lock was taken is not claimed", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  // A legacy <name>.json of s1 ...
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realOpen = fs.openSync;
  let swapped = 0;
  fs.openSync = (p, ...rest) => {
    // ... is another reply (of s2) right when s1 takes the lock of the worker.
    if (String(p).endsWith("w4-t1-dev.lock") && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify({ name: "w4-t1-dev", status: "failed", reason: "theirs", caller_session: "s2" }));
    }
    return realOpen(p, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1"));
  } finally {
    fs.openSync = realOpen;
    syncBuiltinESMExports();
  }
  assert.equal(swapped, 1);
  assert.equal(sent.length, 0, "no wake for a reply of s2");
  assert.ok(!inClaiming(state) && inReplies(state, "w4-t1-dev.json"), "the reply of s2 stays where it is");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).caller_session, "s2");
  await handlers.session_shutdown();
  // And a reply that was replaced by an invalid one is not claimed either.
  const two = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(two.state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file2 = path.join(two.state, "replies/w4-t1/w4-t1-dev.json");
  swapped = 0;
  fs.openSync = (p, ...rest) => {
    if (String(p).endsWith("w4-t1-dev.lock") && swapped++ === 0) fs.writeFileSync(file2, JSON.stringify({ name: { toString: null }, status: "done" }));
    return realOpen(p, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await two.handlers.session_start({}, ctx("s1"));
  } finally {
    fs.openSync = realOpen;
    syncBuiltinESMExports();
  }
  assert.equal(two.sent.length, 0);
  assert.ok(fs.existsSync(file2) && !inClaiming(two.state));
  await two.handlers.session_shutdown();
});

// The wake message is built from the read under the lock.
await test("the wake says what the reply says under the lock", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realOpen = fs.openSync;
  let swapped = 0;
  fs.openSync = (p, ...rest) => {
    if (String(p).endsWith("w4-t1-dev.lock") && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify({ name: "w4-t1-dev", status: "blocked", reason: "fresh", caller_session: "s1" }));
    }
    return realOpen(p, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1"));
  } finally {
    fs.openSync = realOpen;
    syncBuiltinESMExports();
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0].msg.content, /STATUS blocked \(fresh\)/);
  await handlers.session_shutdown();
});

// A publisher that does not take the lock (an older agent-role) puts a reply at the
// path after the watcher has read it and before the rename. The watcher reads the
// file again where it is private, after the rename: it is not for s1, so it goes back.
await test("a reply swapped in right before the claim rename goes back, and its owner gets the wake", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realRename = fs.renameSync;
  let swapped = 0;
  fs.renameSync = (from, to) => {
    // After the lock and after the read under it: another publisher's reply, of s2.
    if (from === file && String(to).includes(`${path.sep}claiming${path.sep}`) && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify({ name: "w4-t1-dev", status: "failed", reason: "theirs", caller_session: "s2" }));
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1"));
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.equal(swapped, 1);
  assert.equal(sent.length, 0, "s1 sends no wake for the reply of s2");
  assert.equal(claims(state).length, 1, "the recovery copy stays until s2 claims the reply");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).caller_session, "s2", "the reply of s2 is back in replies/");
  await handlers.session_shutdown();
  // s2 can claim it, and it gets the wake.
  const two = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  await two.handlers.session_start({}, ctx("s2"));
  assert.equal(two.sent.length, 1);
  assert.match(two.sent[0].msg.content, /STATUS failed \(theirs\)/);
  assert.ok(inHandled(state, "w4-t1-dev.json") && !inReplies(state, "w4-t1-dev.json") && !inClaiming(state));
  await two.handlers.session_shutdown();
});

// The give-back after the post-rename check fails once (EBUSY). The claim has the token
// of s1, so s2 does not touch it: s1 must track it, and give it back at its next poll.
await test("a failed give-back of a rejected claim is retried at the next poll, and the owner gets the wake", async () => {
  const state = fs.mkdtempSync(path.join(tmp, "giveback-"));
  const one = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const two = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realRename = fs.renameSync;
  const realLink = fs.linkSync;
  let swapped = 0;
  let failed = 0;
  fs.renameSync = (from, to) => {
    // The reply is swapped for one of s2 right before s1 claims it ...
    if (from === file && String(to).includes(`${path.sep}claiming${path.sep}`) && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify({ name: "w4-t1-dev", status: "failed", reason: "theirs", caller_session: "s2" }));
    }
    return realRename(from, to);
  };
  // ... and the one move back fails.
  fs.linkSync = (from, to) => {
    if (to === file && String(from).includes(`${path.sep}claiming${path.sep}`) && failed++ === 0) {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realLink(from, to);
  };
  syncBuiltinESMExports();
  try {
    await one.handlers.session_start({}, ctx("s1"));
  } finally {
    fs.renameSync = realRename;
    fs.linkSync = realLink;
    syncBuiltinESMExports();
  }
  assert.equal(failed, 1);
  assert.equal(one.sent.length, 0, "no wake for the reply of s2");
  assert.equal(claims(state).length, 1, "the claim is still in claiming/");
  assert.ok(!inReplies(state, "w4-t1-dev.json"));
  // Both watchers keep running. s2 starts, and sees nothing yet: the reply is claimed.
  await two.handlers.session_start({}, ctx("s2"));
  assert.equal(two.sent.length, 0);
  assert.equal(claims(state).length, 1, "s2 leaves the claim of a live watcher alone");
  // The next poll of s1 gives the claim back; s2 then claims it and sends the wake.
  await until(() => two.sent.length >= 1, 8000);
  assert.equal(two.sent.length, 1, "s2 delivers its reply");
  assert.match(two.sent[0].msg.content, /STATUS failed \(theirs\)/);
  assert.equal(one.sent.length, 0, "s1 never sends a wake for it");
  assert.equal(claims(state).length, 0);
  assert.ok(inHandled(state, "w4-t1-dev.json") && !inReplies(state, "w4-t1-dev.json"));
  await one.handlers.session_shutdown();
  await two.handlers.session_shutdown();
});

await test("a rejected claim whose give-back keeps failing is tried again at shutdown", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realRename = fs.renameSync;
  const realLink = fs.linkSync;
  let swapped = 0;
  fs.renameSync = (from, to) => {
    if (from === file && String(to).includes(`${path.sep}claiming${path.sep}`) && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify({ name: "w4-t1-dev", status: "failed", caller_session: "s2" }));
    }
    return realRename(from, to);
  };
  fs.linkSync = (from, to) => {
    if (to === file && String(from).includes(`${path.sep}claiming${path.sep}`) && swapped > 0 && swapped < 100) {
      swapped += 10; // the give-back fails while the patch is on
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realLink(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1"));
    assert.equal(claims(state).length, 1);
  } finally {
    fs.renameSync = realRename;
    fs.linkSync = realLink;
    syncBuiltinESMExports();
  }
  await handlers.session_shutdown(); // the error is gone: the shutdown gives the claim back
  assert.equal(sent.length, 0);
  assert.equal(claims(state).length, 1, "shutdown leaves the recovery claim after publishing");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).caller_session, "s2");
});

// The give-back finds the place taken: another reply of this name came in. The claim
// stays tracked (it has the token of s1), and goes back as soon as the place is free.
const theirs = { name: "w4-t1-dev", status: "failed", reason: "theirs", caller_session: "s2" };
const occupant = { name: "w4-t1-dev", status: "done", reason: "occupant", caller_session: "s3" };

await test("a rejected claim whose place is taken is tracked, and goes back when the place is free", async () => {
  const state = fs.mkdtempSync(path.join(tmp, "occupied-"));
  const one = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const two = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realRename = fs.renameSync;
  let swapped = 0;
  fs.renameSync = (from, to) => {
    if (from === file && String(to).includes(`${path.sep}claiming${path.sep}`) && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify(theirs)); // the reply of s2 is what s1 claims ...
      realRename(from, to);
      fs.writeFileSync(file, JSON.stringify(occupant)); // ... and another reply takes the place
      return;
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await one.handlers.session_start({}, ctx("s1"));
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.equal(one.sent.length, 0, "no wake for the reply of s2");
  assert.equal(claims(state).length, 1, "the claim is not dropped");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).reason, "occupant", "the occupant is not overwritten");
  await two.handlers.session_start({}, ctx("s2"));
  await sleep(2600); // polls of both watchers: the place is still taken
  assert.equal(two.sent.length, 0);
  assert.equal(claims(state).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).reason, "occupant");
  fs.rmSync(file); // the place is free
  await until(() => two.sent.length >= 1, 8000);
  assert.equal(two.sent.length, 1, "s2 gets its reply");
  assert.match(two.sent[0].msg.content, /STATUS failed \(theirs\)/);
  assert.equal(one.sent.length, 0);
  assert.equal(claims(state).length, 0);
  assert.ok(inHandled(state, "w4-t1-dev.json") && !inReplies(state, "w4-t1-dev.json"));
  await one.handlers.session_shutdown();
  await two.handlers.session_shutdown();
});

await test("a give-back that finds the place taken on its retry is tracked until the place is free", async () => {
  const state = fs.mkdtempSync(path.join(tmp, "occupied-retry-"));
  const one = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const two = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realRename = fs.renameSync;
  const realLink = fs.linkSync;
  let swapped = 0;
  let failed = 0;
  fs.renameSync = (from, to) => {
    if (from === file && String(to).includes(`${path.sep}claiming${path.sep}`) && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify(theirs));
    }
    return realRename(from, to);
  };
  fs.linkSync = (from, to) => {
    if (to === file && String(from).includes(`${path.sep}claiming${path.sep}`) && failed++ === 0) {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); // the first give-back fails
    }
    return realLink(from, to);
  };
  syncBuiltinESMExports();
  try {
    await one.handlers.session_start({}, ctx("s1"));
  } finally {
    fs.renameSync = realRename;
    fs.linkSync = realLink;
    syncBuiltinESMExports();
  }
  assert.equal(failed, 1);
  assert.equal(claims(state).length, 1, "tracked after the failed give-back");
  fs.writeFileSync(file, JSON.stringify(occupant)); // the place is taken before the first retry
  await two.handlers.session_start({}, ctx("s2"));
  await sleep(2800); // the retry of s1 runs and finds the place taken
  assert.equal(claims(state).length, 1, "the claim stays: it is not moved over the occupant");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).reason, "occupant");
  assert.equal(two.sent.length, 0);
  fs.rmSync(file); // free
  await until(() => two.sent.length >= 1, 8000);
  assert.equal(two.sent.length, 1, "s2 gets its reply once the place is free");
  assert.equal(one.sent.length, 0, "s1 sends nothing");
  assert.equal(claims(state).length, 0);
  assert.ok(inHandled(state, "w4-t1-dev.json"));
  await one.handlers.session_shutdown();
  await two.handlers.session_shutdown();
});

// A publisher that does not take the lock writes a new reply at the place between
// any look of the watcher and the move back: the give-back must never replace it. The
// reply (s3) appears inside the link call itself, after any check the watcher made.
await test("a reply written at the place right as the give-back links is never overwritten", async () => {
  const state = fs.mkdtempSync(path.join(tmp, "link-race-"));
  const one = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const two = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realRename = fs.renameSync;
  const realLink = fs.linkSync;
  let swapped = 0;
  let raced = 0;
  fs.renameSync = (from, to) => {
    if (from === file && String(to).includes(`${path.sep}claiming${path.sep}`) && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify(theirs)); // the reply of s2 is what s1 claims
    }
    return realRename(from, to);
  };
  fs.linkSync = (from, to) => {
    if (to === file && String(from).includes(`${path.sep}claiming${path.sep}`) && raced++ === 0) {
      fs.writeFileSync(file, JSON.stringify(occupant)); // the reply of s3 takes the place now
    }
    return realLink(from, to);
  };
  syncBuiltinESMExports();
  try {
    await one.handlers.session_start({}, ctx("s1"));
  } finally {
    fs.renameSync = realRename;
    fs.linkSync = realLink;
    syncBuiltinESMExports();
  }
  assert.equal(raced, 1);
  assert.equal(one.sent.length, 0, "no wake for the reply of s2");
  assert.equal(claims(state).length, 1, "the claim of s2 stays tracked in claiming/");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).reason, "occupant", "the reply of s3 is not overwritten");
  await two.handlers.session_start({}, ctx("s2"));
  await sleep(2600); // retries of s1: the place is still taken
  assert.equal(two.sent.length, 0);
  assert.equal(claims(state).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).reason, "occupant", "still not overwritten");
  fs.rmSync(file); // the reply of s3 is consumed: the place is free
  await until(() => two.sent.length >= 1, 8000);
  assert.equal(two.sent.length, 1, "s2 gets exactly its wake");
  assert.match(two.sent[0].msg.content, /STATUS failed \(theirs\)/);
  assert.equal(one.sent.length, 0, "s1 sends nothing");
  assert.equal(claims(state).length, 0);
  assert.ok(inHandled(state, "w4-t1-dev.json") && !inReplies(state, "w4-t1-dev.json"));
  await one.handlers.session_shutdown(); // both watchers were live all along
  await two.handlers.session_shutdown();
});

await test("a give-back that finds its own hard link leaves both paths for the consumer", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const two = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const name = "w4-t1-dev.json";
  const file = path.join(state, "replies/w4-t1", name);
  const realRename = fs.renameSync;
  const realLink = fs.linkSync;
  const realStat = fs.statSync;
  let swapped = false;
  let links = 0;
  let checks = 0;
  fs.renameSync = (from, to) => {
    if (from === file && !swapped) {
      swapped = true;
      fs.writeFileSync(file, JSON.stringify(theirs));
    }
    return realRename(from, to);
  };
  fs.linkSync = (from, to) => {
    if (to === file && links++ === 0) realLink(from, to); // force same-inode EEXIST
    return realLink(from, to);
  };
  fs.statSync = (p, opts) => {
    if (p === file) checks++;
    return realStat(p, opts);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1"));
    const firstChecks = checks;
    await until(() => checks > firstChecks, 8000);
    assert.equal(sent.length, 0);
    assert.equal(links, 1, "the retry never tries to link again while the inode matches");
    assert.equal(claims(state).length, 1, "the restorer leaves the recovery claim in place");
    assert.equal(realStat(file).nlink, 2);
    await two.handlers.session_start({}, ctx("s2"));
    assert.equal(two.sent.length, 1);
    assert.match(two.sent[0].msg.content, /STATUS failed \(theirs\)/);
    assert.ok(inHandled(state, name) && !inReplies(state, name) && !inClaiming(state));
  } finally {
    fs.renameSync = realRename;
    fs.linkSync = realLink;
    fs.statSync = realStat;
    syncBuiltinESMExports();
    await handlers.session_shutdown();
    await two.handlers.session_shutdown();
  }
});

for (const next of ["retry", "orphan recovery", "busy sibling", "legacy replacement"]) {
  await test(`a reply published with a recovery claim is delivered once (${next})`, async () => {
    const state = fs.mkdtempSync(path.join(tmp, "partial-giveback-"));
    const env = { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state };
    const one = await load("orch-wake.ts", env);
    const two = await load("orch-wake.ts", env);
    const resumed = next === "orphan recovery" ? await load("orch-wake.ts", env) : undefined;
    const three = next === "legacy replacement" ? await load("orch-wake.ts", env) : undefined;
    const name = "w4-t1-dev.json";
    const file = path.join(state, "replies/w4-t1", name);
    reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
    const realRename = fs.renameSync;
    const realUnlink = fs.unlinkSync;
    let rejectedClaim;
    let busy = next === "busy sibling";
    let failed = 0;
    fs.renameSync = (from, to) => {
      if (from === file && !rejectedClaim) {
        rejectedClaim = to;
        fs.writeFileSync(file, JSON.stringify(theirs));
      }
      return realRename(from, to);
    };
    fs.unlinkSync = (p) => {
      if (p === rejectedClaim && busy) {
        failed++;
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return realUnlink(p);
    };
    syncBuiltinESMExports();
    try {
      await one.handlers.session_start({}, ctx("s1"));
      assert.equal(failed, 0, "s1 never tries to unlink the recovery claim");
      assert.equal(one.sent.length, 0);
      const { dev, ino, nlink } = fs.statSync(file);
      const sibling = fs.statSync(rejectedClaim);
      assert.deepEqual([dev, ino, nlink], [sibling.dev, sibling.ino, 2], "rollback linked the reply but kept the claim");

      if (three) {
        const replacement = `${file}.tmp`;
        fs.writeFileSync(replacement, JSON.stringify(occupant));
        realRename(replacement, file); // a legacy publisher replaces s2's inode
      }
      await two.handlers.session_start({}, ctx("s2"));
      if (three) {
        assert.equal(two.sent.length, 0, "s2 cannot claim s3's reply");
        await three.handlers.session_start({}, ctx("s3"));
        assert.equal(three.sent.length, 1, "s3 delivers the replacement");
        assert.match(three.sent[0].msg.content, /STATUS done \(occupant\)/);
        assert.ok(inHandled(state, name) && !inReplies(state, name));
        assert.equal(fs.statSync(rejectedClaim).nlink, 1, "only the recovery copy of s2 is left");
        await until(() => two.sent.length > 0, 8000); // s1 republishes; s2 consumes and removes the sibling
        assert.match(two.sent[0].msg.content, /STATUS failed \(theirs\)/);
      } else if (busy) {
        assert.equal(two.sent.length, 0, "s2 must not consume a reply while its sibling cannot be removed");
        assert.equal(failed, 1, "only s2 tried to unlink the exact sibling");
        assert.ok(inReplies(state, name) && fs.existsSync(rejectedClaim));
        busy = false;
        await until(() => two.sent.length > 0, 8000);
      }
      assert.equal(two.sent.length, 1, "s2 delivers its reply");
      assert.ok(inHandled(state, name) && !inReplies(state, name));

      if (resumed) {
        // Stop s1 without letting shutdown restore anything, as if it had died.
        const hold = nodeHold(state);
        try {
          await one.handlers.session_shutdown();
          await two.handlers.session_shutdown();
        } finally {
          hold.release();
        }
        await resumed.handlers.session_start({}, ctx("s2")); // runs orphan recovery
      } else {
        await sleep(2600); // allow both watchers to poll again
      }
      assert.equal(two.sent.length + (resumed?.sent.length ?? 0), 1, "s2 must not receive a duplicate wake");
      assert.equal(one.sent.length, 0);
      if (three) assert.equal(three.sent.length, 1, "s3 must not receive a duplicate wake");
      assert.ok(!inClaiming(state) && !inReplies(state, name), "no claim or republished reply is left");
    } finally {
      fs.renameSync = realRename;
      fs.unlinkSync = realUnlink;
      syncBuiltinESMExports();
      await one.handlers.session_shutdown();
      await two.handlers.session_shutdown();
      await resumed?.handlers.session_shutdown();
      await three?.handlers.session_shutdown();
    }
  });
}

await test("a legacy publisher replacing the reply during a restore retry cannot lose the recovery copy", async () => {
  const state = fs.mkdtempSync(path.join(tmp, "restore-retry-swap-"));
  const env = { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state };
  const one = await load("orch-wake.ts", env);
  const two = await load("orch-wake.ts", env);
  const three = await load("orch-wake.ts", env);
  const name = "w4-t1-dev.json";
  const file = path.join(state, "replies/w4-t1", name);
  const replacement = `${file}.tmp`;
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  fs.writeFileSync(replacement, JSON.stringify(occupant));

  const realRename = fs.renameSync;
  const realStat = fs.statSync;
  const realUnlink = fs.unlinkSync;
  let rejectedClaim;
  let ready = false;
  let swapped = false;
  let restoreUnlinks = 0;
  fs.renameSync = (from, to) => {
    if (from === file && !rejectedClaim) {
      rejectedClaim = to;
      fs.writeFileSync(from, JSON.stringify(theirs));
    }
    return realRename(from, to);
  };
  fs.unlinkSync = (p) => {
    if (p === rejectedClaim && !ready) {
      restoreUnlinks++;
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realUnlink(p);
  };
  fs.statSync = (p, opts) => {
    const st = realStat(p, opts);
    if (ready && !swapped && p === file && st?.nlink === 2) {
      swapped = true;
      realRename(replacement, file); // return s2's stat, but replies/ now holds s3's inode
    }
    return st;
  };
  syncBuiltinESMExports();
  try {
    await one.handlers.session_start({}, ctx("s1"));
    const original = realStat(file);
    assert.equal(original.nlink, 2);
    assert.equal(realStat(rejectedClaim).ino, original.ino);
    ready = true;
    await until(() => swapped, 8000);
    await three.handlers.session_start({}, ctx("s3"));
    assert.equal(three.sent.length, 1, "s3 delivers the replacement");
    assert.match(three.sent[0].msg.content, /STATUS done \(occupant\)/);
    assert.ok(fs.existsSync(rejectedClaim), "the restorer must not unlink s2's only copy after a stale stat");
    assert.equal(restoreUnlinks, 0, "initial publication also never tries to unlink the claim");

    await two.handlers.session_start({}, ctx("s2"));
    await until(() => two.sent.length > 0, 8000);
    assert.match(two.sent[0].msg.content, /STATUS failed \(theirs\)/);
    assert.deepEqual([one.sent.length, two.sent.length, three.sent.length], [0, 1, 1]);
    assert.ok(inHandled(state, name) && !inClaiming(state) && !inReplies(state, name));
  } finally {
    fs.renameSync = realRename;
    fs.statSync = realStat;
    fs.unlinkSync = realUnlink;
    syncBuiltinESMExports();
    await one.handlers.session_shutdown();
    await two.handlers.session_shutdown();
    await three.handlers.session_shutdown();
  }
});

await test("a reply replaced right before the claim rename keeps its recovery sibling", async () => {
  const state = fs.mkdtempSync(path.join(tmp, "partial-giveback-swap-"));
  const env = { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state };
  const two = await load("orch-wake.ts", env);
  const three = await load("orch-wake.ts", env);
  const name = "w4-t1-dev.json";
  const file = path.join(state, "replies/w4-t1", name);
  const dir = path.join(state, "claiming/w4-t1");
  // An old watcher published the reply with a recovery claim and then died.
  const sibling = path.join(dir, `${name}.${process.pid}.${crypto.randomUUID()}.${crypto.randomUUID()}`);
  reply(state, "w4-t1", "w4-t1-dev", theirs.status, theirs.reason, "x\n", { caller_session: "s2" });
  fs.mkdirSync(dir, { recursive: true });
  fs.linkSync(file, sibling);
  const replacement = `${file}.tmp`;
  fs.writeFileSync(replacement, JSON.stringify(occupant));

  const realRename = fs.renameSync;
  let swapped = false;
  fs.renameSync = (from, to) => {
    if (!swapped && from === file && path.dirname(to) === dir) {
      swapped = true;
      realRename(replacement, file); // a legacy publisher swaps in s3's inode
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await two.handlers.session_start({}, ctx("s2"));
    assert.ok(swapped, "the publisher swapped the reply during the claim");
    assert.equal(two.sent.length, 0, "s2 must not send a wake for s3's reply");
    await three.handlers.session_start({}, ctx("s3"));
    assert.equal(three.sent.length, 1, "s3's replacement is still delivered");
    assert.match(three.sent[0].msg.content, /STATUS done \(occupant\)/);
    assert.ok(inHandled(state, name) && !inReplies(state, name));
    assert.ok(fs.existsSync(sibling), "claiming s3's replacement must not delete s2's recovery sibling");

    // Now that s3 freed the reply path, the next recovery can give s2's reply back.
    await two.handlers.session_start({}, ctx("s2"));
    assert.equal(two.sent.length, 1);
    assert.match(two.sent[0].msg.content, /STATUS failed \(theirs\)/);
    assert.ok(!inClaiming(state) && !inReplies(state, name));
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
    await two.handlers.session_shutdown();
    await three.handlers.session_shutdown();
  }
});

await test("a reply replaced by an invalid one right before the rename goes back and sends no wake", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { caller_session: "s1" });
  const file = path.join(state, "replies/w4-t1/w4-t1-dev.json");
  const realRename = fs.renameSync;
  let swapped = 0;
  fs.renameSync = (from, to) => {
    if (from === file && String(to).includes(`${path.sep}claiming${path.sep}`) && swapped++ === 0) {
      fs.writeFileSync(file, JSON.stringify({ name: { toString: null }, status: ["done"] }));
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, ctx("s1"));
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.equal(sent.length, 0);
  assert.ok(inClaiming(state) && fs.existsSync(file), "the invalid reply is restored with a recovery claim");
  await handlers.session_shutdown();
});

// --- Round 8: the claim of a persisted wake is for its own session -------------
await test("another session does not undo the recovery of a persisted wake; its own session commits it", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const session = entriesOf();
  const file = path.join(tmp, `session-${n++}.jsonl`);
  const sessionCtx = (id, list, f) => ({
    hasUI: true,
    sessionManager: { getSessionId: () => id, getSessionFile: () => f, getEntries: () => list },
  });
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    session.list.push(customEntry(msg));
    fs.appendFileSync(file, JSON.stringify({ type: "custom_message", customType: msg.customType, details: msg.details }) + "\n");
    handlers.message_end({ type: "message_end", message: msg });
  };
  // One reply that s1 owns, one that no session owns: s1 delivers both.
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s1" });
  reply(state, "w4-t1", "w4-t1-qa", "done", "", "y\n", { task_id: "t-2" });
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes(`${path.sep}handled${path.sep}`)) {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, sessionCtx("s1", session.list, file));
    await sleep(50);
    assert.equal(sent.length, 2);
    assert.equal(claims(state).length, 2, "persisted, both moves failed");
    await handlers.session_shutdown();
    assert.equal(claims(state).length, 2, "persisted wakes are not given back");
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  // s2 starts first, with a transcript of its own: it leaves both claims alone, and
  // sends nothing (nothing is in replies/).
  const other = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const otherList = [];
  await other.handlers.session_start({}, sessionCtx("s2", otherList, path.join(tmp, `session-${n++}.jsonl`)));
  await sleep(2300); // polls
  assert.equal(other.sent.length, 0, "s2 sends no wake for the replies of s1");
  assert.equal(claims(state).length, 2, "both claims stay for s1");
  assert.ok(!inReplies(state) && !inReplies(state, "w4-t1-qa.t-2.json"));
  await other.handlers.session_shutdown();
  // s1 is resumed: its transcript has both wakes, so both claims are handled.
  const resumed = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  await resumed.handlers.session_start({}, sessionCtx("s1", session.list, file));
  assert.equal(resumed.sent.length, 0, "no duplicate wake");
  assert.equal(claims(state).length, 0);
  assert.ok(inHandled(state) && inHandled(state, "w4-t1-qa.t-2.json"));
  await resumed.handlers.session_shutdown();
});

// pi --no-session: the session has an id, but no transcript file. Its claims are not
// bound to it (tag none): no other session could ever look in its transcript, and a
// tagged claim would stay in claiming/ for good.
await test("a session without a transcript file tags its claims none, and the next session recovers them", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const noSession = (id, list) => ({
    hasUI: true,
    sessionManager: { getSessionId: () => id, getSessionFile: () => undefined, getEntries: () => list },
  });
  const list = [];
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    list.push(customEntry(msg)); // in memory only
    handlers.message_end({ type: "message_end", message: msg });
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" }); // no owner
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes(`${path.sep}handled${path.sep}`)) {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, noSession("s1", list));
    await sleep(50);
    assert.equal(sent.length, 1);
    assert.equal(claims(state).length, 1);
    assert.match(claims(state)[0], /\.[0-9a-f-]{36}\.none\.[0-9a-f-]{36}$/, "tag none: no transcript to look in");
    await handlers.session_shutdown();
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.equal(claims(state).length, 1, "still claimed after the shutdown");
  // The next session, another one, is not blocked by it: it recovers the claim.
  const next = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const list2 = [];
  next.pi.sendMessage = (msg, opts) => {
    next.sent.push({ msg, opts });
    next.handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    list2.push(customEntry(msg));
    next.handlers.message_end({ type: "message_end", message: msg });
  };
  await next.handlers.session_start({}, noSession("s2", list2));
  assert.equal(next.sent.length, 1, "s2 delivers it: it is not stranded");
  assert.equal(claims(state).length, 0);
  assert.ok(inHandled(state) && !inReplies(state));
  await next.handlers.session_shutdown();
});

await test("a claim with no session tag, or tag none, is reconciled by any session", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const dir = path.join(state, "claiming/w4-t1");
  fs.mkdirSync(dir, { recursive: true });
  const dead = spawnSync("true").pid;
  const mk = (name, id, suffix) => {
    fs.writeFileSync(path.join(dir, `${name}.${id}.json.${dead}.${suffix}`), JSON.stringify({ name, status: "done", task_id: id }));
  };
  mk("w4-t1-dev", "t-1", `${crypto.randomUUID()}.none.${crypto.randomUUID()}`); // tag none
  mk("w4-t1-qa", "t-2", `${crypto.randomUUID()}.${crypto.randomUUID()}`); // no tag (older)
  mk("w4-t1-pm", "t-3", `${crypto.randomUUID()}.${"ab".repeat(6)}.${crypto.randomUUID()}`); // another session
  await handlers.session_start({}, ctx("s1"));
  assert.deepEqual(sent.map((s) => s.msg.content.match(/agent (\S+) finished/)[1]).sort(), ["w4-t1-dev", "w4-t1-qa"]);
  assert.equal(claims(state).length, 1, "the claim of the other session tag stays");
  await handlers.session_shutdown();
});

// --- Round 9: the lock is a kernel lock -----------------------------------------
await test("the watcher takes the lock for its moves, and leaves no lock, no extra file and the file", async () => {
  const { handlers, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const file = lockFile(state);
  const heldDuring = [];
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    // Every move of a reply is made while the lock is held (a probe on another fd).
    if (String(from).includes(`${path.sep}replies${path.sep}`) || String(from).includes(`${path.sep}claiming${path.sep}`)) {
      heldDuring.push(lockBusy(file));
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
    await handlers.session_start({}, ctx("s1"));
    await sleep(50);
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.ok(heldDuring.length >= 2, `moves: ${heldDuring.length}`);
  assert.ok(heldDuring.every(Boolean), "the lock is held for every move");
  assert.ok(!lockBusy(file), "released");
  assert.ok(fs.existsSync(file), "the lock file stays");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["w4-t1-dev.lock"], "nothing else in locks/");
  assert.deepEqual(fs.readdirSync(path.join(state, "pending/w4-t1")), [], "pending/ has only markers");
  await handlers.session_shutdown();
});

await test("a lock held by a live holder is never broken, however long it is held", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1" });
  const hold = await holdLock(state, "w4-t1-dev");
  // The lock file is old, too: its age does not matter.
  fs.utimesSync(hold.file, new Date(Date.now() - 600000), new Date(Date.now() - 600000));
  await handlers.session_start({}, ctx("s1"));
  await sleep(2300);
  assert.equal(sent.length, 0);
  assert.ok(inReplies(state) && lockBusy(hold.file), "the holder keeps the lock, and the reply stays");
  await hold.release();
  await handlers.session_shutdown();
});

await test("a child that the holder started does not keep the lock when the holder is killed", async () => {
  // A holder that starts a child without fd 9 (9>&-) leaves nothing when it dies.
  const state = fs.mkdtempSync(path.join(tmp, "child-"));
  const file = lockFile(state);
  const h = spawn("bash", ["-c", 'exec 9>>"$1"; perl -e \'use Fcntl ":flock"; open(my $fh, ">&=", 9) or die; flock($fh, LOCK_EX | LOCK_NB) or exit 11;\' 9 && { sleep 60 9>&- </dev/null >/dev/null 2>&1 & echo $!; echo held; exec perl -e "sleep 120"; }', "_", file], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  await new Promise((resolve) => h.stdout.on("data", (d) => { out += d; if (out.includes("held")) resolve(); }));
  const child = Number(out.split("\n")[0]);
  assert.ok(lockBusy(file));
  h.kill("SIGKILL");
  await new Promise((r) => h.once("exit", r));
  assert.ok(!lockBusy(file), "the child of the holder has no fd 9: the lock is free");
  process.kill(child, "SIGKILL");
});

await test("a worker name that is not a safe path component is never locked, so never moved", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const dir = path.join(state, "replies/w4-t1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "-bad.t-1.json"), JSON.stringify({ name: "x", status: "done" }));
  fs.writeFileSync(path.join(dir, ".hidden.json"), JSON.stringify({ name: "x", status: "done" }));
  await handlers.session_start({}, ctx("s1"));
  assert.equal(sent.length, 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["-bad.t-1.json", ".hidden.json"]);
  await handlers.session_shutdown();
});

await test("a resumed session moves the claim of a persisted wake to handled/ and sends no second wake", async () => {
  const { handlers, pi, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const session = entriesOf();
  const file = path.join(tmp, `session-${n++}.jsonl`);
  const sessionCtx = () => ({
    hasUI: true,
    sessionManager: { getSessionId: () => "s1", getSessionFile: () => file, getEntries: () => session.list },
  });
  pi.sendMessage = (msg, opts) => {
    sent.push({ msg, opts });
    handlers.custom_message_queued({ type: "custom_message_queued", message: msg });
    session.list.push(customEntry(msg));
    fs.appendFileSync(file, JSON.stringify({ type: "custom_message", customType: msg.customType, details: msg.details }) + "\n");
    handlers.message_end({ type: "message_end", message: msg });
  };
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s1" });
  // The move to handled/ fails (EBUSY) until the shutdown is over.
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes(`${path.sep}handled${path.sep}`)) {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await handlers.session_start({}, sessionCtx());
    await sleep(50);
    assert.equal(sent.length, 1);
    assert.ok(inClaiming(state) && !inHandled(state), "persisted, but the move failed");
    await handlers.session_shutdown();
    assert.ok(inClaiming(state) && !inReplies(state), "a persisted wake is not given back");
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  // The same session is resumed, by a new watcher: the wake is in the session file.
  const again = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  await again.handlers.session_start({}, sessionCtx());
  assert.equal(again.sent.length, 0, "no duplicate wake");
  assert.ok(inHandled(state) && !inClaiming(state) && !inReplies(state), "the claim went to handled/");
  await again.handlers.session_shutdown();
});

await test("the claim of a wake that is not in the resumed session goes back to replies/ and is sent", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  const session = entriesOf(); // no entry for the wake
  const dir = path.join(state, "claiming/w4-t1");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(state, "replies/w4-t1"), { recursive: true });
  const claim = path.join(dir, `w4-t1-dev.t-1.json.${spawnSync("true").pid}.${crypto.randomUUID()}.${crypto.randomUUID()}`);
  fs.writeFileSync(claim, JSON.stringify({ name: "w4-t1-dev", status: "done", task_id: "t-1" }));
  await handlers.session_start({}, session.ctx("s1"));
  assert.equal(sent.length, 1, "sent again");
  assert.ok(!fs.existsSync(claim));
  await handlers.session_shutdown();
});

await test("a reply of another session is never sent, so never in flight", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  reply(state, "w4-t1", "w4-t1-dev", "done", "", "x\n", { task_id: "t-1", caller_session: "s2" });
  await handlers.session_start({}, ctx("s1"));
  await sleep(2300);
  assert.equal(sent.length, 0);
  assert.ok(inReplies(state));
  await handlers.session_shutdown();
});

await test("the watchdog reads <name>.<task id>.json and <name>.json markers", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_WATCHDOG_MS: "4000" });
  const old = new Date(Date.now() - 20000).toISOString();
  pendingFile(state, "w4-t1", "w4-t1-dev", old, { task_id: "t-1" }); // w4-t1-dev.t-1.json
  legacyPendingFile(state, "w4-t1", "w4-t1-qa", old, {}); // w4-t1-qa.json
  // Neither has a name: the name comes from the file name.
  fs.writeFileSync(path.join(state, "pending/w4-t1/w4-t1-pm.t-9.json"), JSON.stringify({ started_at: old, task_id: "t-9" }));
  fs.writeFileSync(path.join(state, "pending/w4-t1/w4-t1-rev.json"), JSON.stringify({ started_at: old }));
  await handlers.session_start({}, ctx("s1"));
  const names = sent.map((s) => s.msg.content.match(/agent (\S+) has had/)[1]).sort();
  assert.deepEqual(names, ["w4-t1-dev", "w4-t1-pm", "w4-t1-qa", "w4-t1-rev"]);
  await handlers.session_shutdown();
});

await test("both extensions resolve <link>/.. by text, as agent-role does", async () => {
  const target = path.join(tmp, "elsewhere", "inner");
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, path.join(tmp, "lnk"));
  const odd = `${tmp}/lnk/../st-lex`; // the parent of the link, not of its target
  assert.equal(path.resolve(odd), path.join(tmp, "st-lex"));
  const ow = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: odd });
  await ow.handlers.session_start({}, ctx("s1"));
  assert.ok(fs.existsSync(path.join(tmp, "st-lex/watchers/w4-t1", `${process.pid}.json`)));
  await ow.handlers.session_shutdown();
  const rr = await load("role-reply.ts", { ...taskEnv, AGENT_ROLES_STATE_DIR: odd });
  await rr.handlers.session_start({}, {});
  assert.ok(fs.existsSync(path.join(tmp, "st-lex/ready/w4-t1/w4-t1-dev.json")));
  assert.ok(!fs.existsSync(path.join(tmp, "elsewhere/st-lex")), "not the parent of the link target");
  // The root stays the root.
  assert.equal(path.resolve("/."), "/");
});

await test("orch-wake and agent-role make the same absolute path", async () => {
  // Not normalized, and relative: the watcher file is where path.resolve says.
  const odd = `${tmp}/a/./b/../state-n//`;
  const { handlers } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: odd });
  await handlers.session_start({}, ctx("s1"));
  assert.ok(fs.existsSync(path.join(path.resolve(odd), "watchers/w4-t1", `${process.pid}.json`)));
  await handlers.session_shutdown();
});

// --- orch-wake: the schedule of a reviewer task -----------------------------
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
// The marker of one reviewer task, started `minutes` ago. A second call for the
// same name writes the same task again, so it moves the task forward in time.
const reviewMarker = (state, name, minutes, extra = {}) =>
  pendingFile(state, "w4-t1", name, ago(minutes), { task_id: "t-1", role: "reviewer", ...extra });
// A watchdog limit of 2 s makes the poll run each 500 ms. It does not move the
// stages of a reviewer.
const reviewEnv = { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_WATCHDOG_MS: "2000" };
// Two polls and a margin.
const polls = () => sleep(1300);
// The marker as agent-role --limit leaves it: the new limit, and the time of the
// change, `changed` minutes after the start.
const limited = (state, minutes, limit, changed) =>
  reviewMarker(state, "w4-t1-reviewer", minutes, { limit_minutes: limit, limit_set_at: ago(minutes - changed) });
const stageOf = ({ msg }) =>
  /Ask the user: continue, or stop\?/.test(msg.content) ? "ask"
    : /send-keys/.test(msg.content) ? "end"
      : /Give the user one status line/.test(msg.content) ? "status" : msg.content;

await test("a reviewer task gets status, question and end once each, and nothing after the limit", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
  const name = "w4-t1-reviewer";
  reviewMarker(state, name, 4);
  await handlers.session_start();
  await polls();
  assert.equal(sent.length, 0, "older than the watchdog limit, but no reviewer stage yet");
  reviewMarker(state, name, 6);
  await until(() => sent.length >= 1);
  await polls();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].msg.customType, "agent-watchdog");
  assert.equal(
    sent[0].msg.content,
    `Reviewer ${name}: 6 minutes elapsed, cost unknown. Look at its pane: ` +
      `herdr agent read ${name} --source recent-unwrapped --lines 60. Give the user one status line. Do not ask a question.`,
  );
  reviewMarker(state, name, 11);
  await until(() => sent.length >= 2);
  await polls();
  assert.equal(sent.length, 2);
  assert.equal(
    sent[1].msg.content,
    `Reviewer ${name}: 11 minutes elapsed, cost unknown. The limit is 15 minutes. ` +
      `Ask the user: continue, or stop? The reviewer continues to work until the user answers.`,
  );
  reviewMarker(state, name, 16);
  await until(() => sent.length >= 3);
  await polls();
  assert.equal(sent.length, 3);
  assert.equal(
    sent[2].msg.content,
    `Reviewer ${name}: 16 minutes elapsed, cost unknown. The limit of 15 minutes is reached. ` +
      `End the run now: herdr agent send-keys ${name} esc. ` +
      `Then wait for it to stop: herdr agent wait ${name} --timeout 30000. ` +
      `If it still works, tell the user and give no follow-up. ` +
      `Else give one follow-up task that asks for the findings so far, with no new checks. ` +
      `If this task is that follow-up, do not give another one: tell the user. This is the last alert for this task.`,
  );
  reviewMarker(state, name, 60);
  await polls();
  assert.equal(sent.length, 3, "nothing after the limit");
  // A new task of the same agent starts the schedule again.
  fs.rmSync(reviewMarker(state, name, 60));
  reviewMarker(state, name, 6, { task_id: "t-2" });
  await until(() => sent.length >= 4);
  assert.equal(stageOf(sent[3]), "status");
  await handlers.session_shutdown();
});

await test("a new session does not send a reviewer stage again, and sends only the latest one that is due", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
  const stages = path.join(state, "stages/w4-t1");
  const marker = reviewMarker(state, "w4-t1-reviewer", 6);
  await handlers.session_start();
  assert.deepEqual(sent.map(stageOf), ["status"]);
  await handlers.session_shutdown();
  await handlers.session_start();
  await handlers.session_shutdown();
  assert.equal(sent.length, 1, "the status is not sent again");
  // The session was closed past the question and the limit: only the end.
  reviewMarker(state, "w4-t1-reviewer", 16);
  await handlers.session_start();
  await polls();
  assert.deepEqual(sent.map(stageOf), ["status", "end"]);
  assert.deepEqual(fs.readdirSync(stages), [path.basename(marker)]);
  // The task is over: its stage is forgotten.
  fs.rmSync(marker);
  await until(() => fs.readdirSync(stages).length === 0);
  assert.deepEqual(fs.readdirSync(stages), []);
  await handlers.session_shutdown();
});

await test("the role decides, not the name: an extra reviewer gets the schedule at the first scan", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
  reviewMarker(state, "rev-correctness", 12);
  reviewMarker(state, "rev-tests", 40);
  await handlers.session_start();
  await polls();
  assert.deepEqual(sent.map((s) => `${s.msg.content.match(/Reviewer (\S+):/)[1]} ${stageOf(s)}`).sort(),
    ["rev-correctness ask", "rev-tests end"]);
  await handlers.session_shutdown();
});

await test("another role, or a marker without a role, keeps the one alert at the watchdog limit", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1" });
  for (const minutes of [6, 11, 14]) {
    pendingFile(state, "w4-t1", `dev-${minutes}`, ago(minutes), { task_id: "t-1", role: "dev" });
    pendingFile(state, "w4-t1", `old-${minutes}`, ago(minutes), { task_id: "t-1" });
  }
  pendingFile(state, "w4-t1", "w4-t1-dev", ago(16), { task_id: "t-1", role: "dev" });
  pendingFile(state, "w4-t1", "w4-t1-reviewer", ago(16), { task_id: "t-1" });
  await handlers.session_start();
  assert.deepEqual(sent.map((s) => s.msg.content).sort(), ["w4-t1-dev", "w4-t1-reviewer"].map((name) =>
    `Role agent ${name} has had no reply for 16 minutes. ` +
      `Check it: herdr agent get ${name}. Then ask the user what to do.`));
  assert.ok(!fs.existsSync(path.join(state, "stages")), "no stage files for other roles");
  await handlers.session_shutdown();
});

await test("a custom limit L moves the question to L - 5 and the end to L", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
  const at = async (minutes) => {
    reviewMarker(state, "w4-t1-reviewer", minutes, { limit_minutes: 30 });
    await polls();
    return sent.map(stageOf);
  };
  await handlers.session_start();
  assert.deepEqual(await at(4), []);
  assert.deepEqual(await at(6), ["status"]);
  assert.deepEqual(await at(24), ["status"]);
  assert.deepEqual(await at(26), ["status", "ask"]);
  assert.match(sent[1].msg.content, /The limit is 30 minutes/);
  assert.deepEqual(await at(29), ["status", "ask"]);
  assert.deepEqual(await at(31), ["status", "ask", "end"]);
  await handlers.session_shutdown();
});

await test("small limits: only the latest due stage goes out, and no stage after a later one", async () => {
  for (const [limit, minutes, want] of [
    [3, 2, []], [3, 4, ["end"]], [5, 4, []], [5, 6, ["end"]], [7, 1, []], [7, 3, ["ask"]], [10, 6, ["ask"]],
  ]) {
    const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
    reviewMarker(state, "w4-t1-reviewer", minutes, { limit_minutes: limit });
    await handlers.session_start();
    assert.deepEqual(sent.map(stageOf), want, `limit ${limit} at ${minutes} minutes`);
    await handlers.session_shutdown();
  }
  // Limit 7: the question went out at 3 minutes. No status after it at 6.
  const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
  reviewMarker(state, "w4-t1-reviewer", 3, { limit_minutes: 7 });
  await handlers.session_start();
  reviewMarker(state, "w4-t1-reviewer", 6, { limit_minutes: 7 });
  await polls();
  assert.deepEqual(sent.map(stageOf), ["ask"]);
  await handlers.session_shutdown();
});

await test("a new limit for a running task: question and end again, no second status", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
  const at = async (minutes, limit, changed) => {
    if (limit) limited(state, minutes, limit, changed);
    else reviewMarker(state, "w4-t1-reviewer", minutes);
    await polls();
    return sent.map(stageOf).join(" ");
  };
  await handlers.session_start();
  assert.equal(await at(6), "status");
  assert.equal(await at(7, 30, 7), "status", "no second status");
  assert.equal(await at(11, 30, 7), "status");
  assert.equal(await at(26, 30, 7), "status ask");
  assert.equal(await at(31, 30, 7), "status ask end");
  // Also after the end.
  assert.equal(await at(34, 40, 34), "status ask end");
  assert.equal(await at(36, 40, 34), "status ask end ask");
  assert.equal(await at(41, 40, 34), "status ask end ask end");
  await handlers.session_shutdown();
});

await test("a new limit whose question time has passed asks no question: only the end", async () => {
  // [new limit, minute of the change, then [minute, stages of the task so far]]
  for (const [limit, changed, steps] of [
    [14, 11, [[11, "ask"], [13, "ask"], [14, "ask end"]]],
    [25, 11, [[11, "ask"], [19, "ask"], [20, "ask ask"], [24, "ask ask"], [25, "ask ask end"]]],
    // The question time is still ahead at the change: the question comes.
    [20, 8, [[14, "status"], [15, "status ask"], [20, "status ask end"]]],
  ]) {
    const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
    reviewMarker(state, "w4-t1-reviewer", changed); // what went out before the change
    await handlers.session_start();
    for (const [minutes, want] of steps) {
      limited(state, minutes, limit, changed);
      await polls();
      assert.equal(sent.map(stageOf).join(" "), want, `limit ${limit} set at ${changed}, at ${minutes} minutes`);
    }
    await handlers.session_shutdown();
  }
});

await test("a skipped question stays skipped after a reload, also for a session that sent nothing", async () => {
  for (const [limit, changed, before] of [[14, 11, 12], [7, 3, 6], [4, 1, 3]]) {
    const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
    limited(state, before, limit, changed);
    await handlers.session_start();
    await handlers.session_shutdown();
    await handlers.session_start();
    assert.deepEqual(sent.map(stageOf), [], `limit ${limit} set at ${changed}: nothing before the end`);
    limited(state, limit, limit, changed);
    await polls();
    assert.deepEqual(sent.map(stageOf), ["end"], `limit ${limit} set at ${changed}`);
    await handlers.session_shutdown();
  }
});

// A session whose pending scan the test runs itself: orch-wake gets no timers.
// The first scan runs at session_start, as always.
async function manualSession(state, sessionId) {
  const session = await load("orch-wake.ts", { AGENT_ROLE_PREFIX: "w4-t1", AGENT_ROLES_STATE_DIR: state });
  const realSetInterval = globalThis.setInterval;
  const scans = [];
  globalThis.setInterval = (fn) => (scans.push(fn), { unref() { return this; } });
  try {
    await session.handlers.session_start({}, ctx(sessionId));
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  return { ...session, poll: scans.find((fn) => fn.name === "scanPending") };
}
const newState = () => fs.mkdtempSync(path.join(tmp, "manual-"));

await test("two sessions in one tab that poll in turn send each reviewer stage once", async () => {
  for (const owner of [{}, { caller_session: "s1" }]) {
    const state = newState();
    const s1 = await manualSession(state, "s1");
    const s2 = await manualSession(state, "s2");
    for (const [minutes, order] of [[6, [s1, s2]], [11, [s2, s1]], [16, [s1, s2]]]) {
      reviewMarker(state, "w4-t1-reviewer", minutes, owner);
      for (const s of order) s.poll();
    }
    assert.deepEqual([...s1.sent, ...s2.sent].map(stageOf).sort(), ["ask", "end", "status"], JSON.stringify(owner));
    if (owner.caller_session) assert.deepEqual(s2.sent, [], "only the owner wakes");
    await s1.handlers.session_shutdown();
    await s2.handlers.session_shutdown();
  }
});

await test("a reviewer stage waits for the lock of the worker and goes out at the next poll", async () => {
  const state = newState();
  const s = await manualSession(state, "s1");
  reviewMarker(state, "w4-t1-reviewer", 6);
  const hold = await holdLock(state, "w4-t1-reviewer");
  try {
    s.poll();
    assert.deepEqual(s.sent, []);
    assert.ok(!fs.existsSync(path.join(state, "stages")), "no stage is recorded");
  } finally {
    await hold.release();
  }
  s.poll();
  assert.deepEqual(s.sent.map(stageOf), ["status"]);
  await s.handlers.session_shutdown();
});

await test("a task that ends while the watcher takes the lock gets no stage", async () => {
  const state = newState();
  const s = await manualSession(state, "s1");
  const marker = reviewMarker(state, "w4-t1-reviewer", 6);
  const real = childProcess.execFileSync;
  // role-reply.ts takes no lock: the marker goes just before the lock is ours.
  childProcess.execFileSync = (cmd, args, opts) => {
    if (args.join(" ").includes("flock")) fs.rmSync(marker, { force: true });
    return real(cmd, args, opts);
  };
  syncBuiltinESMExports();
  try {
    s.poll();
  } finally {
    childProcess.execFileSync = real;
    syncBuiltinESMExports();
  }
  assert.ok(!fs.existsSync(marker), "the scan took the lock");
  assert.deepEqual(s.sent, []);
  await s.handlers.session_shutdown();
});

await test("a stage file that cannot be written does not repeat the stage in the same session", async () => {
  const state = newState();
  fs.mkdirSync(path.join(state, "stages"));
  fs.writeFileSync(path.join(state, "stages/w4-t1"), "a file where the dir should be");
  const s = await manualSession(state, "s1");
  reviewMarker(state, "w4-t1-reviewer", 6);
  s.poll();
  s.poll();
  assert.deepEqual(s.sent.map(stageOf), ["status"]);
  await s.handlers.session_shutdown();
});

await test("the cost is the sum of the assistant messages of this task only", async () => {
  const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
  const dir = fs.mkdtempSync(path.join(tmp, "cost-"));
  const sessions = path.join(dir, "sessions", "--work--");
  fs.mkdirSync(sessions, { recursive: true });
  const entry = (role, minutes, total) =>
    JSON.stringify({ type: "message", timestamp: ago(minutes), message: { role, usage: { cost: { total } } } });
  fs.writeFileSync(path.join(sessions, "2026-01-01T00-00-00-000Z_s-1.jsonl"), [
    entry("assistant", 20, 5), // the task before
    entry("assistant", 5, 0.25),
    entry("assistant", 1, 0.17),
    entry("user", 1, 3),
    '{"type":"model_change"}',
    '{"type":"message","timest', // half-written
  ].join("\n"));
  fs.writeFileSync(path.join(sessions, "2026-01-01T00-00-00-000Z_s-2.jsonl"), entry("assistant", 1, 9) + "\n");
  // Another session whose id ends in _s-1. It sorts before the file of s-1.
  fs.writeFileSync(path.join(sessions, "2026-01-01T00-00-00-000Z_old_s-1.jsonl"), entry("assistant", 1, 7) + "\n");
  reviewMarker(state, "w4-t1-reviewer", 6, { session: "s-1", session_dir: dir });
  await handlers.session_start();
  assert.match(sent[0].msg.content, /6 minutes elapsed, cost so far \$0\.42\./);
  await handlers.session_shutdown();
});

await test("a session file that cannot be found or read gives cost unknown, and the alert still goes out", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "nocost-"));
  // A directory where the file should be: the read fails.
  fs.mkdirSync(path.join(dir, "sessions", "--work--", "x_s-dir.jsonl"), { recursive: true });
  const { handlers, sent, state } = await load("orch-wake.ts", reviewEnv);
  const cases = {
    "rev-nofile": { session: "s-none", session_dir: dir },
    "rev-nodir": { session: "s-1", session_dir: path.join(dir, "missing") },
    "rev-unreadable": { session: "s-dir", session_dir: dir },
    "rev-nosession": {},
    "rev-badtype": { session: { toString: null }, session_dir: 7 },
  };
  for (const [name, extra] of Object.entries(cases)) reviewMarker(state, name, 6, extra);
  await handlers.session_start();
  assert.equal(sent.length, Object.keys(cases).length);
  for (const s of sent) assert.match(s.msg.content, /6 minutes elapsed, cost unknown\./);
  await handlers.session_shutdown();
});

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} extension test(s) failed`);
  process.exit(1);
}
console.log("All async extension tests passed");
