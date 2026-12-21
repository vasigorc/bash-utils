// Unit tests for pi/extensions/handoff.ts, with a fake Pi API. No model is
// called. Run: node agents/test/handoff.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../pi/extensions");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-test-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL: ${name}\n${e.stack}`);
  }
}

const GUARD = Symbol.for("agent-roles.handoff.registered");
const mod = await import(`${root}/handoff.ts?case=${n++}`);
const {
  WARN_COMPACTIONS,
  NUDGE_COMPACTIONS,
  STALE_IDLE_MS,
  STALE_TOKENS,
  DEFAULT_GOAL,
  SYSTEM_PROMPT,
  getHandoffMessages,
  countCompactions,
  compactionStatus,
  isStaleColdResume,
  parseActiveWorkers,
  parseHerdrState,
  resolveHerdrRenameTarget,
  formatActiveWorkers,
  defaultRunHerdrAgentRename,
  registerHandoff,
} = mod;

// Run fn with temporary process.env overrides, then restore them.
async function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// Helpers to build session entries matching Pi's SessionEntry shapes.
const msgEntry = (id, role, text, timestampMs, isoOverride) => ({
  type: "message",
  id,
  parentId: null,
  timestamp: isoOverride ?? new Date(timestampMs).toISOString(),
  message: {
    role,
    content: [{ type: "text", text }],
    ...(timestampMs !== undefined ? { timestamp: timestampMs } : {}),
  },
});

const compactionEntry = (id, summary, firstKeptEntryId, timestampMs = 1_700_000_000_000) => ({
  type: "compaction",
  id,
  parentId: null,
  timestamp: new Date(timestampMs).toISOString(),
  summary,
  firstKeptEntryId,
  tokensBefore: 120_000,
});

const metaEntry = (id, type = "model_change") => ({
  type,
  id,
  parentId: null,
  timestamp: new Date(1_700_000_000_000).toISOString(),
});

// Real `herdr agent list` JSON shape.
const herdrListJson = (agents) =>
  JSON.stringify({ id: "cli:agent:list", result: { agents } });

class FakeBorderedLoader {
  constructor(_tui, _theme, label) {
    this.label = label;
    this._ac = new AbortController();
    this.signal = this._ac.signal;
    this.onAbort = undefined;
  }
  abort() {
    this._ac.abort();
    this.onAbort?.();
  }
}

function makeFakePi() {
  const handlers = {};
  const commands = {};
  const tools = [];
  const pi = {
    on: (ev, fn) => {
      handlers[ev] = fn;
      return () => {};
    },
    registerCommand: (name, def) => {
      commands[name] = def;
    },
    registerTool: (tool) => {
      tools.push(tool);
    },
  };
  return { pi, handlers, commands, tools };
}

function loadWithDeps({ fresh = true, deps = {} } = {}) {
  if (fresh) delete globalThis[GUARD];
  const fake = makeFakePi();
  registerHandoff(fake.pi, {
    env: {},
    now: () => 1_700_000_000_000,
    loadPiModules: async () => ({
      BorderedLoader: FakeBorderedLoader,
      convertToLlm: (msgs) => msgs,
      serializeConversation: (msgs) =>
        msgs.map((m) => `${m.role}: ${m.summary ?? m.content?.[0]?.text ?? ""}`).join("\n"),
      uuidv7: () => "01900000-0000-7000-8000-000000000001",
    }),
    runHerdrAgentList: async () => null,
    runHerdrAgentRename: async () => true,
    ...deps,
  });
  return fake;
}

function makeCtx(opts = {}) {
  const {
    mode = "tui",
    branch = [],
    sessionFile = path.join(tmp, "sessions", "current.jsonl"),
    contextUsage = { tokens: 10_000, contextWindow: 250_000, percent: 4 },
    completeImpl,
    editorImpl,
    confirmImpl,
    newSessionImpl,
    customImpl,
  } = opts;
  const model = "model" in opts ? opts.model : { provider: "test-provider", id: "test-model" };

  const statuses = [];
  const notifications = [];
  const completeCalls = [];
  const editorCalls = [];
  const confirmCalls = [];
  const newSessionCalls = [];
  const replacementUi = {
    editorText: undefined,
    notifications: [],
    setEditorText: (t) => {
      replacementUi.editorText = t;
    },
    notify: (msg, level) => {
      replacementUi.notifications.push({ msg, level });
    },
  };

  const ctx = {
    mode,
    hasUI: mode === "tui",
    model,
    sessionManager: {
      getBranch: () => (typeof branch === "function" ? branch() : branch),
      getSessionFile: () => sessionFile,
    },
    getContextUsage: () => (typeof contextUsage === "function" ? contextUsage() : contextUsage),
    modelRegistry: {
      complete: async (m, req, callOpts) => {
        completeCalls.push({ model: m, req, opts: callOpts });
        if (completeImpl) return completeImpl(m, req, callOpts);
        return {
          stopReason: "stop",
          content: [{ type: "text", text: "## Context\nSummary\n\n## Task\nNext step" }],
        };
      },
    },
    ui: {
      setStatus: (key, text) => statuses.push({ key, text }),
      notify: (msg, level) => notifications.push({ msg, level }),
      confirm: async (title, message) => {
        confirmCalls.push({ title, message });
        if (confirmImpl) return confirmImpl(title, message);
        return true;
      },
      custom: async (factory) => {
        if (customImpl) return customImpl(factory);
        return new Promise((resolve) => {
          factory({}, {}, {}, resolve);
        });
      },
      editor: async (title, prefill) => {
        editorCalls.push({ title, prefill });
        if (editorImpl) return editorImpl(title, prefill);
        return prefill;
      },
    },
    newSession: async (sessionOpts) => {
      newSessionCalls.push(sessionOpts);
      if (newSessionImpl) return newSessionImpl(sessionOpts, replacementUi);
      if (sessionOpts?.withSession) {
        await sessionOpts.withSession({ ui: replacementUi });
      }
      return { cancelled: false };
    },
  };

  return {
    ctx,
    statuses,
    notifications,
    completeCalls,
    editorCalls,
    confirmCalls,
    newSessionCalls,
    replacementUi,
  };
}

// --------------------------------------------------------- pure helpers

await test("getHandoffMessages: empty branch returns empty list", () => {
  assert.deepEqual(getHandoffMessages([]), []);
});

await test("getHandoffMessages: uncompacted branch returns only message entries", () => {
  const m1 = msgEntry("e1", "user", "hello", 1000);
  const meta = metaEntry("e2");
  const m2 = msgEntry("e3", "assistant", "hi", 2000);
  const result = getHandoffMessages([m1, meta, m2]);
  assert.equal(result.length, 2);
  assert.equal(result[0].role, "user");
  assert.equal(result[1].role, "assistant");
});

await test("getHandoffMessages: compacted branch starts from latest compaction + firstKeptEntryId onward", () => {
  const m1 = msgEntry("e1", "user", "old", 1000);
  const m2 = msgEntry("e2", "assistant", "kept-1", 2000);
  const m3 = msgEntry("e3", "user", "kept-2", 3000);
  const c1 = compactionEntry("c1", "summary-1", "e2", 4000);
  const m4 = msgEntry("e4", "assistant", "after-c1", 5000);
  const c2 = compactionEntry("c2", "summary-2", "e4", 6000);
  const m5 = msgEntry("e5", "user", "after-c2", 7000);

  const single = getHandoffMessages([m1, m2, m3, c1, m4]);
  assert.equal(single.length, 4);
  assert.equal(single[0].role, "compactionSummary");
  assert.equal(single[0].summary, "summary-1");
  assert.equal(single[1].content[0].text, "kept-1");
  assert.equal(single[2].content[0].text, "kept-2");
  assert.equal(single[3].content[0].text, "after-c1");

  const multi = getHandoffMessages([m1, m2, m3, c1, m4, c2, m5]);
  assert.equal(multi.length, 3);
  assert.equal(multi[0].role, "compactionSummary");
  assert.equal(multi[0].summary, "summary-2");
  assert.equal(multi[1].content[0].text, "after-c1");
  assert.equal(multi[2].content[0].text, "after-c2");
});

await test("getHandoffMessages: compacted branch with missing firstKeptEntryId keeps summary and subsequent entries", () => {
  const m1 = msgEntry("e1", "user", "old", 1000);
  const c1 = compactionEntry("c1", "summary-only", "missing-id", 2000);
  const m2 = msgEntry("e2", "user", "recent", 3000);
  const result = getHandoffMessages([m1, c1, m2]);
  assert.equal(result.length, 2);
  assert.equal(result[0].role, "compactionSummary");
  assert.equal(result[0].summary, "summary-only");
  assert.equal(result[1].content[0].text, "recent");
});

await test("countCompactions and compactionStatus thresholds", () => {
  assert.equal(WARN_COMPACTIONS, 2);
  assert.equal(NUDGE_COMPACTIONS, 3);
  assert.equal(countCompactions([]), 0);
  assert.equal(countCompactions([msgEntry("e1", "user", "a", 1000), compactionEntry("c1", "s", "e1")]), 1);
  assert.equal(compactionStatus(0), undefined);
  assert.equal(compactionStatus(1), undefined);
  assert.equal(compactionStatus(2), "2 comps");
  assert.equal(compactionStatus(3), "3 comps: /handoff");
  assert.equal(compactionStatus(4), "4 comps: /handoff");
});

await test("isStaleColdResume checks both >=4h idle and >=100K tokens", () => {
  const now = 1_700_050_000_000;
  const oldMsg = msgEntry("e1", "assistant", "done", now - STALE_IDLE_MS);
  const veryOldMsg = msgEntry("e2", "assistant", "done", now - STALE_IDLE_MS - 60_000);
  const recentMsg = msgEntry("e3", "assistant", "done", now - STALE_IDLE_MS + 60_000);
  const isoOnlyMsg = msgEntry("e4", "assistant", "done", undefined, new Date(now - STALE_IDLE_MS - 1_000).toISOString());

  assert.equal(isStaleColdResume([oldMsg], STALE_TOKENS, now), true);
  assert.equal(isStaleColdResume([veryOldMsg], STALE_TOKENS + 50_000, now), true);
  assert.equal(isStaleColdResume([isoOnlyMsg], STALE_TOKENS, now), true);
  assert.equal(isStaleColdResume([recentMsg], STALE_TOKENS + 50_000, now), false);
  assert.equal(isStaleColdResume([veryOldMsg], STALE_TOKENS - 1, now), false);
  assert.equal(isStaleColdResume([veryOldMsg], null, now), false);
  assert.equal(isStaleColdResume([veryOldMsg], undefined, now), false);
  assert.equal(isStaleColdResume([], STALE_TOKENS + 50_000, now), false);
  assert.equal(isStaleColdResume([metaEntry("m1")], STALE_TOKENS + 50_000, now), false);
});

await test("parseActiveWorkers reads real herdr schema (result.agents with agent_status) and fails open on bad JSON", () => {
  const raw = herdrListJson([
    { pane_id: "w1:p1", tab_id: "w1:t1", agent: "pi", name: "w1-t1-orch", agent_status: "idle", cwd: "/repo" },
    { pane_id: "w1:p2", tab_id: "w1:t1", agent: "pi", name: "w1-t1-dev", agent_status: "working", cwd: "/repo/wt-dev" },
    { pane_id: "w1:p3", tab_id: "w1:t1", agent: "pi", name: "w1-t1-reviewer", agent_status: "idle", cwd: "/repo" },
    { pane_id: "w1:p4", tab_id: "w1:t2", agent: "pi", name: "w1-t2-dev", agent_status: "working", cwd: "/other" },
  ]);
  const workers = parseActiveWorkers(raw, "w1:t1", "w1:p1");
  assert.deepEqual(workers, [
    { name: "w1-t1-dev", status: "working", cwd: "/repo/wt-dev" },
    { name: "w1-t1-reviewer", status: "idle", cwd: "/repo" },
  ]);

  const formatted = formatActiveWorkers(workers);
  assert.match(formatted, /## Active workers in this tab/);
  assert.match(formatted, /w1-t1-dev \(working\) — \/repo\/wt-dev/);
  assert.match(formatted, /w1-t1-reviewer \(idle\) — \/repo/);
  assert.match(formatted, /will not auto-wake/i);
  assert.equal(formatActiveWorkers([]), "");

  // Rejects non-real top-level `agents` shape and ignores guessed `state`/`status` fields.
  assert.deepEqual(
    parseActiveWorkers(JSON.stringify({ agents: [{ pane_id: "w1:p2", tab_id: "w1:t1", name: "x", agent_status: "idle" }] }), "w1:t1"),
    [],
  );
  const guessedFields = herdrListJson([
    { pane_id: "w1:p2", tab_id: "w1:t1", name: "w1-t1-dev", state: "working", status: "running", cwd: "/repo" },
  ]);
  assert.deepEqual(parseActiveWorkers(guessedFields, "w1:t1"), [
    { name: "w1-t1-dev", status: "unknown", cwd: "/repo" },
  ]);

  assert.deepEqual(parseActiveWorkers("not-json{", "w1:t1", "w1:p1"), []);
  assert.deepEqual(parseActiveWorkers("null", "w1:t1", "w1:p1"), []);
  assert.deepEqual(parseActiveWorkers('{"result":{"agents":null}}', "w1:t1", "w1:p1"), []);
});

await test("parseHerdrState extracts workers and trimmed pane name and fails open on missing/bad input", () => {
  const raw = herdrListJson([
    { pane_id: "w1:p1", tab_id: "w1:t1", agent: "pi", name: "w1-t1-orch", agent_status: "idle", cwd: "/repo" },
    { pane_id: "w1:p2", tab_id: "w1:t1", agent: "pi", name: "  w1-t1-dev \t\n", agent_status: "working", cwd: "/wt" },
    { pane_id: "w1:p3", tab_id: "w1:t1", agent: "pi", agent_status: "idle" },
    { pane_id: "w1:p4", tab_id: "w1:t1", agent: "pi", name: null, agent_status: "idle" },
    { pane_id: "w1:p5", tab_id: "w1:t1", agent: "pi", name: "", agent_status: "idle" },
    { pane_id: "w1:p6", tab_id: "w1:t1", agent: "pi", name: "   \t  ", agent_status: "idle" },
    { pane_id: "w1:p7", tab_id: "w1:t1", agent: "pi", name: 42, agent_status: "idle" },
  ]);

  const s1 = parseHerdrState(raw, "w1:t1", "w1:p1");
  assert.equal(s1.selfName, "w1-t1-orch");
  assert.equal(s1.workers.length, 6);
  assert.equal(s1.workers.some((w) => w.name === "w1-t1-orch"), false);

  assert.equal(parseHerdrState(raw, "w1:t1", "  w1:p1 ").selfName, "w1-t1-orch");
  assert.equal(parseHerdrState(raw, "w1:t1", "w1:p2").selfName, "w1-t1-dev");
  assert.equal(parseHerdrState(raw, "w1:t1", "w1:p3").selfName, null);
  assert.equal(parseHerdrState(raw, "w1:t1", "w1:p4").selfName, null);
  assert.equal(parseHerdrState(raw, "w1:t1", "w1:p5").selfName, null);
  assert.equal(parseHerdrState(raw, "w1:t1", "w1:p6").selfName, null);
  assert.equal(parseHerdrState(raw, "w1:t1", "w1:p7").selfName, null);
  assert.equal(parseHerdrState(raw, "w1:t1", "w1:p999").selfName, null);
  assert.equal(parseHerdrState(raw, "w1:t1", "").selfName, null);
  assert.equal(parseHerdrState(raw, "w1:t1", undefined).selfName, null);

  assert.deepEqual(parseHerdrState("not-json{", "w1:t1", "w1:p1"), { workers: [], selfName: null });
  assert.deepEqual(parseHerdrState("null", "w1:t1", "w1:p1"), { workers: [], selfName: null });
  assert.deepEqual(parseHerdrState('{"result":{"agents":null}}', "w1:t1", "w1:p1"), {
    workers: [],
    selfName: null,
  });
  assert.deepEqual(
    parseHerdrState(JSON.stringify({ agents: [{ pane_id: "w1:p1", name: "x" }] }), "w1:t1", "w1:p1"),
    { workers: [], selfName: null },
  );
});

await test("resolveHerdrRenameTarget enforces HERDR_ENV, paneId, and selfName safety guards", () => {
  assert.deepEqual(resolveHerdrRenameTarget("1", "w1:p1", "w1-t1-orch"), {
    kind: "rename",
    paneId: "w1:p1",
    name: "w1-t1-orch",
  });
  assert.deepEqual(resolveHerdrRenameTarget("1", "  w1:p1 ", "  w1-t1-orch  "), {
    kind: "rename",
    paneId: "w1:p1",
    name: "w1-t1-orch",
  });
  assert.deepEqual(resolveHerdrRenameTarget("0", "w1:p1", "w1-t1-orch"), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget(undefined, "w1:p1", "w1-t1-orch"), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", undefined, "w1-t1-orch"), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", "", "w1-t1-orch"), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", "   ", "w1-t1-orch"), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", "-p1", "w1-t1-orch"), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", " -p1 ", "w1-t1-orch"), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", "w1:p1", null), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", "w1:p1", ""), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", "w1:p1", "   "), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", "w1:p1", "--clear"), { kind: "skip" });
  assert.deepEqual(resolveHerdrRenameTarget("1", "w1:p1", " -flag "), { kind: "skip" });
});

// --------------------------------------------------- guards & registration

await test("registers /handoff and lifecycle handlers, and zero LLM tools", () => {
  const { handlers, commands, tools } = loadWithDeps();
  assert.equal(typeof commands.handoff?.handler, "function");
  assert.equal(typeof handlers.session_start, "function");
  assert.equal(typeof handlers.session_compact, "function");
  assert.equal(typeof handlers.session_tree, "function");
  assert.equal(typeof handlers.input, "function");
  assert.equal(typeof handlers.agent_end, "function");
  assert.equal(typeof handlers.session_shutdown, "function");
  assert.deepEqual(tools, []);
});

await test("default export honors AGENT_ROLE_NAME set vs unset", async () => {
  await withEnv({ AGENT_ROLE_NAME: "w1-t1-dev", AGENT_ROLE_MODE: undefined }, async () => {
    delete globalThis[GUARD];
    const fake = makeFakePi();
    mod.default(fake.pi);
    assert.deepEqual(Object.keys(fake.commands), []);
    assert.deepEqual(Object.keys(fake.handlers), []);
  });

  await withEnv({ AGENT_ROLE_NAME: undefined, AGENT_ROLE_MODE: undefined }, async () => {
    delete globalThis[GUARD];
    const fake = makeFakePi();
    mod.default(fake.pi);
    assert.equal(typeof fake.commands.handoff?.handler, "function");
    assert.equal(typeof fake.handlers.session_start, "function");
    await fake.handlers.session_shutdown({}, {});
  });
});

await test("AGENT_ROLE_NAME and AGENT_ROLE_MODE guards stay off in role agents", () => {
  for (const env of [{ AGENT_ROLE_NAME: "w1-t1-dev" }, { AGENT_ROLE_MODE: "task" }]) {
    const { handlers, commands, tools } = loadWithDeps({ deps: { env } });
    assert.deepEqual(Object.keys(commands), []);
    assert.deepEqual(Object.keys(handlers), []);
    assert.deepEqual(tools, []);
  }
});

await test("restored worker pane guard: stays off when session file is inside worker pi-agent dir or marked dir", async () => {
  const stateDir = fs.mkdtempSync(path.join(tmp, "state-"));
  const workerSession = path.join(stateDir, "pi-agent", "sessions", "proj", "s1.jsonl");
  fs.mkdirSync(path.dirname(workerSession), { recursive: true });
  fs.writeFileSync(workerSession, "");

  const markedDir = fs.mkdtempSync(path.join(tmp, "marked-"));
  fs.writeFileSync(path.join(markedDir, ".agent-roles-worker-dir"), "");
  const markedSession = path.join(markedDir, "sessions", "proj", "s2.jsonl");
  fs.mkdirSync(path.dirname(markedSession), { recursive: true });
  fs.writeFileSync(markedSession, "");

  const branch = [
    compactionEntry("c1", "s1", "e1"),
    compactionEntry("c2", "s2", "e1"),
    compactionEntry("c3", "s3", "e1"),
    msgEntry("e1", "user", "hi", 1000),
  ];

  for (const sessionFile of [workerSession, markedSession]) {
    const { handlers, commands } = loadWithDeps({
      deps: { env: { AGENT_ROLES_STATE_DIR: stateDir } },
    });
    const { ctx, statuses, notifications, completeCalls } = makeCtx({
      branch,
      sessionFile,
      contextUsage: { tokens: 200_000, contextWindow: 250_000, percent: 80 },
    });
    await handlers.session_start({ reason: "startup" }, ctx);
    await handlers.session_compact({}, ctx);
    await handlers.session_tree({}, ctx);
    await handlers.input({ text: "hi" }, ctx);
    await commands.handoff.handler("next", ctx);
    assert.deepEqual(statuses, [], sessionFile);
    assert.deepEqual(notifications, [], sessionFile);
    assert.equal(completeCalls.length, 0, sessionFile);
  }
});

await test("double-load guard: second registration is a no-op until session_shutdown", async () => {
  const first = loadWithDeps({ fresh: true });
  const second = loadWithDeps({ fresh: false });
  assert.ok(first.commands.handoff);
  assert.deepEqual(Object.keys(second.commands), []);
  assert.deepEqual(Object.keys(second.handlers), []);
  await first.handlers.session_shutdown({}, {});
  const third = loadWithDeps({ fresh: false });
  assert.ok(third.commands.handoff);
});

await test("non-TUI guard: event handlers do nothing and /handoff refuses non-tui", async () => {
  const { handlers, commands } = loadWithDeps();
  const branch = [
    compactionEntry("c1", "s1", "e1"),
    compactionEntry("c2", "s2", "e1"),
    compactionEntry("c3", "s3", "e1"),
    msgEntry("e1", "user", "hi", 1000),
  ];
  const { ctx, statuses, notifications } = makeCtx({
    mode: "print",
    branch,
    contextUsage: { tokens: 200_000, contextWindow: 250_000, percent: 80 },
  });
  await handlers.session_start({ reason: "startup" }, ctx);
  await handlers.session_compact({}, ctx);
  await handlers.session_tree({}, ctx);
  await handlers.input({ text: "hello" }, ctx);
  assert.deepEqual(statuses, []);
  assert.deepEqual(notifications, []);

  await commands.handoff.handler("next task", ctx);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "error");
});

// -------------------------------------------- compaction & stale nudges

await test("compaction status and notifications across 0, 1, 2, 3, 4 and fresh session reset", async () => {
  const { handlers } = loadWithDeps();
  let currentBranch = [];
  const { ctx, statuses, notifications } = makeCtx({ branch: () => currentBranch });

  await handlers.session_compact({}, ctx);
  assert.equal(statuses.at(-1).text, undefined);
  assert.equal(notifications.length, 0);

  currentBranch = [compactionEntry("c1", "s1", "e1")];
  await handlers.session_compact({}, ctx);
  assert.equal(statuses.at(-1).text, undefined);
  assert.equal(notifications.length, 0);

  currentBranch = [compactionEntry("c1", "s1", "e1"), compactionEntry("c2", "s2", "e1")];
  await handlers.session_compact({}, ctx);
  assert.equal(statuses.at(-1).text, "2 comps");
  assert.equal(notifications.length, 0);

  currentBranch = [
    compactionEntry("c1", "s1", "e1"),
    compactionEntry("c2", "s2", "e1"),
    compactionEntry("c3", "s3", "e1"),
  ];
  await handlers.session_compact({}, ctx);
  assert.equal(statuses.at(-1).text, "3 comps: /handoff");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].msg, /3 compactions/);
  assert.match(notifications[0].msg, /\/handoff/);

  // Same count again -> no duplicate warning
  await handlers.session_compact({}, ctx);
  assert.equal(notifications.length, 1);

  currentBranch = [...currentBranch, compactionEntry("c4", "s4", "e1")];
  await handlers.session_compact({}, ctx);
  assert.equal(statuses.at(-1).text, "4 comps: /handoff");
  assert.equal(notifications.length, 2);
  assert.match(notifications[1].msg, /4 compactions/);

  // Fresh session clears badge and resets nudge memory
  currentBranch = [];
  await handlers.session_start({ reason: "new" }, ctx);
  assert.equal(statuses.at(-1).text, undefined);
  assert.equal(notifications.length, 2);

  currentBranch = [
    compactionEntry("n1", "s1", "e1"),
    compactionEntry("n2", "s2", "e1"),
    compactionEntry("n3", "s3", "e1"),
  ];
  await handlers.session_compact({}, ctx);
  assert.equal(notifications.length, 3);
});

await test("session_start notifies on startup/resume at >= 3 compactions, but NOT on reload/fork", async () => {
  const branch = [
    compactionEntry("c1", "s1", "e1"),
    compactionEntry("c2", "s2", "e1"),
    compactionEntry("c3", "s3", "e1"),
  ];

  for (const reason of ["startup", "resume"]) {
    const { handlers } = loadWithDeps();
    const { ctx, statuses, notifications } = makeCtx({ branch });
    await handlers.session_start({ reason }, ctx);
    assert.equal(statuses.at(-1).text, "3 comps: /handoff", reason);
    assert.equal(notifications.length, 1, reason);
    assert.equal(notifications[0].level, "warning", reason);
    assert.match(notifications[0].msg, /3 compactions/, reason);
  }

  for (const reason of ["reload", "fork"]) {
    const { handlers } = loadWithDeps();
    let currentBranch = [...branch];
    const { ctx, statuses, notifications } = makeCtx({ branch: () => currentBranch });
    await handlers.session_start({ reason }, ctx);
    assert.equal(statuses.at(-1).text, "3 comps: /handoff", reason);
    assert.equal(notifications.length, 0, `${reason} must not fire compaction warning`);

    // A later new compaction (4) still notifies
    currentBranch = [...currentBranch, compactionEntry("c4", "s4", "e1")];
    await handlers.session_compact({}, ctx);
    assert.equal(notifications.length, 1, `${reason} -> later 4th compaction notifies`);
    assert.match(notifications[0].msg, /4 compactions/);
  }
});

await test("session_tree updates status badge without nudging and lowers nudge memory on shallower branch", async () => {
  const { handlers } = loadWithDeps();
  let currentBranch = [
    compactionEntry("c1", "s1", "e1"),
    compactionEntry("c2", "s2", "e1"),
    compactionEntry("c3", "s3", "e1"),
  ];
  const { ctx, statuses, notifications } = makeCtx({ branch: () => currentBranch });

  // Tree navigation to 3 compactions sets badge without firing a warning
  await handlers.session_tree({}, ctx);
  assert.equal(statuses.at(-1).text, "3 comps: /handoff");
  assert.equal(notifications.length, 0);

  // Trigger nudge at 3 via session_compact
  await handlers.session_compact({}, ctx);
  assert.equal(notifications.length, 1);

  // Switch to branch with 1 compaction -> clears badge and lowers lastNudgedCompactionCount
  currentBranch = [compactionEntry("c1", "s1", "e1")];
  await handlers.session_tree({}, ctx);
  assert.equal(statuses.at(-1).text, undefined);
  assert.equal(notifications.length, 1);

  // Switch to branch with 2 compactions -> sets "2 comps" without nudging
  currentBranch = [compactionEntry("c1", "s1", "e1"), compactionEntry("c2", "s2", "e1")];
  await handlers.session_tree({}, ctx);
  assert.equal(statuses.at(-1).text, "2 comps");
  assert.equal(notifications.length, 1);

  // Reaching 3 compactions on this branch notifies again because count was lowered
  currentBranch = [...currentBranch, compactionEntry("c3b", "s3b", "e1")];
  await handlers.session_compact({}, ctx);
  assert.equal(notifications.length, 2);
});

await test("stale cold-resume triggers once on session_start and does not repeat on input", async () => {
  const now = 1_700_050_000_000;
  const { handlers } = loadWithDeps({ deps: { now: () => now } });
  const branch = [msgEntry("e1", "assistant", "done", now - STALE_IDLE_MS - 1_000)];
  const { ctx, notifications } = makeCtx({
    branch,
    contextUsage: { tokens: STALE_TOKENS, contextWindow: 250_000, percent: 40 },
  });

  await handlers.session_start({ reason: "resume" }, ctx);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].msg, /Session idle >4h with >100K context/);

  const res = await handlers.input({ text: "continue" }, ctx);
  assert.equal(res, undefined);
  assert.equal(notifications.length, 1);
});

await test("stale cold-resume on input uses accurate wording and resets on agent_end for a second idle gap", async () => {
  let now = 1_700_050_000_000;
  const { handlers } = loadWithDeps({ deps: { now: () => now } });
  let currentBranch = [msgEntry("e1", "assistant", "done", now - STALE_IDLE_MS - 5_000)];
  let usage = undefined;
  const { ctx, notifications } = makeCtx({ branch: () => currentBranch, contextUsage: () => usage });

  await handlers.session_start({ reason: "resume" }, ctx);
  assert.equal(notifications.length, 0);

  usage = { tokens: 120_000, contextWindow: 250_000, percent: 48 };
  assert.equal(await handlers.input({ text: "hello" }, ctx), undefined);
  assert.equal(notifications.length, 1);
  assert.equal(
    notifications[0].msg,
    "Session was idle >4h with >100K context. Run /handoff <next goal> next to avoid another cold cache rewrite.",
  );

  // Second input before agent_end does not re-notify
  assert.equal(await handlers.input({ text: "again" }, ctx), undefined);
  assert.equal(notifications.length, 1);

  // Turn completes -> agent_end resets staleNudged
  await handlers.agent_end({}, ctx);
  currentBranch = [...currentBranch, msgEntry("e2", "assistant", "replied", now)];

  // Not yet idle 4h -> no warning
  now += 60_000;
  assert.equal(await handlers.input({ text: "soon" }, ctx), undefined);
  assert.equal(notifications.length, 1);

  // Second >=4h idle gap later in the same session -> warns again
  now += STALE_IDLE_MS;
  assert.equal(await handlers.input({ text: "next morning" }, ctx), undefined);
  assert.equal(notifications.length, 2);
  assert.match(notifications[1].msg, /Session was idle >4h/);
});

await test("stale cold-resume does not trigger when <4h, <100K, or missing usage", async () => {
  const now = 1_700_050_000_000;
  const { handlers } = loadWithDeps({ deps: { now: () => now } });
  const recent = [msgEntry("e1", "assistant", "done", now - 60_000)];
  const old = [msgEntry("e2", "assistant", "done", now - STALE_IDLE_MS - 60_000)];

  for (const [branch, usage] of [
    [recent, { tokens: 150_000, contextWindow: 250_000, percent: 60 }],
    [old, { tokens: 99_999, contextWindow: 250_000, percent: 40 }],
    [old, { tokens: null, contextWindow: 250_000, percent: null }],
    [old, undefined],
  ]) {
    const { ctx, notifications } = makeCtx({ branch, contextUsage: usage });
    await handlers.session_start({ reason: "resume" }, ctx);
    await handlers.input({ text: "go" }, ctx);
    assert.equal(notifications.length, 0);
  }
});

// --------------------------------------------------- /handoff command flow

await test("/handoff: empty args uses default goal, confirms -> newSession + setEditorText + notify", async () => {
  let herdrCalled = false;
  const { commands } = loadWithDeps({
    deps: {
      env: {},
      runHerdrAgentList: async () => {
        herdrCalled = true;
        return null;
      },
    },
  });
  const branch = [msgEntry("e1", "user", "build feature X", 1000), msgEntry("e2", "assistant", "done step 1", 2000)];
  const origSessionFile = path.join(tmp, "sessions", "orig.jsonl");
  const { ctx, completeCalls, editorCalls, confirmCalls, newSessionCalls, replacementUi } = makeCtx({
    branch,
    sessionFile: origSessionFile,
    editorImpl: async (_title, prefill) => `${prefill}\n\nEdited note.`,
  });

  await commands.handoff.handler("   ", ctx);

  assert.equal(herdrCalled, false);
  assert.equal(confirmCalls.length, 0);
  assert.equal(completeCalls.length, 1);
  assert.equal(completeCalls[0].req.systemPrompt, SYSTEM_PROMPT);
  const promptText = completeCalls[0].req.messages[0].content[0].text;
  assert.match(promptText, new RegExp(DEFAULT_GOAL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(promptText, /## Active workers in this tab/);
  assert.equal(completeCalls[0].opts.cacheRetention, "none");
  assert.equal(completeCalls[0].opts.sessionId, "01900000-0000-7000-8000-000000000001");
  assert.ok(completeCalls[0].opts.signal instanceof AbortSignal);

  assert.equal(editorCalls.length, 1);
  assert.equal(editorCalls[0].title, "Edit handoff prompt");

  assert.equal(newSessionCalls.length, 1);
  assert.equal(newSessionCalls[0].parentSession, origSessionFile);
  assert.match(replacementUi.editorText, /Edited note\.$/);
  assert.deepEqual(replacementUi.notifications, [
    { msg: "Handoff ready. Press Enter to start.", level: "info" },
  ]);
});

await test("/handoff: explicit goal and idle herdr workers are passed to summarizer without confirm prompt", async () => {
  const herdrJson = herdrListJson([
    { pane_id: "w2:p1", tab_id: "w2:t1", agent: "pi", name: "w2-t1-orch", agent_status: "working", cwd: "/repo" },
    { pane_id: "w2:p2", tab_id: "w2:t1", agent: "pi", name: "w2-t1-dev", agent_status: "idle", cwd: "/repo/worktree-a" },
    { pane_id: "w2:p3", tab_id: "w2:t2", agent: "pi", name: "w2-t2-dev", agent_status: "working", cwd: "/repo/other" },
  ]);
  const { commands } = loadWithDeps({
    deps: {
      env: { HERDR_ENV: "1", HERDR_TAB_ID: "w2:t1", HERDR_PANE_ID: "w2:p1" },
      runHerdrAgentList: async () => herdrJson,
    },
  });
  const branch = [msgEntry("e1", "user", "fix bug", 1000)];
  const { ctx, completeCalls, confirmCalls, newSessionCalls } = makeCtx({ branch });

  await commands.handoff.handler("implement phase two", ctx);

  const promptText = completeCalls[0].req.messages[0].content[0].text;
  assert.match(promptText, /implement phase two/);
  assert.match(promptText, /## Active workers in this tab/);
  assert.match(promptText, /w2-t1-dev \(idle\) — \/repo\/worktree-a/);
  assert.doesNotMatch(promptText, /w2-t1-orch/);
  assert.doesNotMatch(promptText, /w2-t2-dev/);
  assert.equal(confirmCalls.length, 0);
  assert.equal(newSessionCalls.length, 1);
});

await test("/handoff: working tab worker asks confirmation — cancel aborts, confirm proceeds", async () => {
  const herdrJson = herdrListJson([
    { pane_id: "w2:p1", tab_id: "w2:t1", agent: "pi", name: "w2-t1-orch", agent_status: "idle", cwd: "/repo" },
    { pane_id: "w2:p2", tab_id: "w2:t1", agent: "pi", name: "w2-t1-dev", agent_status: "working", cwd: "/repo" },
    { pane_id: "w2:p3", tab_id: "w2:t1", agent: "pi", name: "w2-t1-qa", agent_status: "working", cwd: "/repo" },
  ]);
  const env = { HERDR_ENV: "1", HERDR_TAB_ID: "w2:t1", HERDR_PANE_ID: "w2:p1" };
  const branch = [msgEntry("e1", "user", "fix bug", 1000)];

  // Confirm = false -> aborts cleanly, no newSession
  const { commands: cmd1 } = loadWithDeps({
    deps: { env, runHerdrAgentList: async () => herdrJson },
  });
  const r1 = makeCtx({ branch, confirmImpl: async () => false });
  await cmd1.handoff.handler("next", r1.ctx);
  assert.equal(r1.confirmCalls.length, 1);
  assert.equal(r1.confirmCalls[0].title, "Active workers running");
  assert.match(r1.confirmCalls[0].message, /w2-t1-dev, w2-t1-qa/);
  assert.match(r1.confirmCalls[0].message, /will not auto-wake/i);
  assert.equal(r1.newSessionCalls.length, 0);
  assert.deepEqual(r1.notifications, [{ msg: "Cancelled", level: "info" }]);

  // Confirm = true -> proceeds to newSession
  const { commands: cmd2 } = loadWithDeps({
    deps: { env, runHerdrAgentList: async () => herdrJson },
  });
  const r2 = makeCtx({ branch, confirmImpl: async () => true });
  await cmd2.handoff.handler("next", r2.ctx);
  assert.equal(r2.confirmCalls.length, 1);
  assert.equal(r2.newSessionCalls.length, 1);
  assert.deepEqual(r2.replacementUi.notifications, [
    { msg: "Handoff ready. Press Enter to start.", level: "info" },
  ]);

  // Blocked worker also triggers confirmation and includes non-auto-wake note
  const blockedJson = herdrListJson([
    { pane_id: "w2:p1", tab_id: "w2:t1", agent: "pi", name: "w2-t1-orch", agent_status: "idle", cwd: "/repo" },
    { pane_id: "w2:p2", tab_id: "w2:t1", agent: "pi", name: "w2-t1-dev", agent_status: "blocked", cwd: "/repo" },
  ]);
  const { commands: cmd3 } = loadWithDeps({
    deps: { env, runHerdrAgentList: async () => blockedJson },
  });
  const r3 = makeCtx({ branch, confirmImpl: async () => false });
  await cmd3.handoff.handler("next", r3.ctx);
  assert.equal(r3.confirmCalls.length, 1);
  assert.match(r3.confirmCalls[0].message, /w2-t1-dev/);
  assert.match(r3.completeCalls[0].req.messages[0].content[0].text, /will not auto-wake/i);
  assert.equal(r3.newSessionCalls.length, 0);
  assert.deepEqual(r3.notifications, [{ msg: "Cancelled", level: "info" }]);
});

await test("/handoff: default herdr runner uses HERDR_BIN_PATH", async () => {
  const stubHerdr = path.join(tmp, "custom-herdr");
  fs.writeFileSync(
    stubHerdr,
    `#!/bin/sh\nprintf '%s\\n' '${herdrListJson([
      { pane_id: "w9:p2", tab_id: "w9:t1", agent: "pi", name: "w9-t1-dev", agent_status: "idle", cwd: "/wt" },
    ])}'\n`,
    { mode: 0o755 },
  );
  delete globalThis[GUARD];
  const fake = makeFakePi();
  registerHandoff(fake.pi, {
    env: { HERDR_ENV: "1", HERDR_TAB_ID: "w9:t1", HERDR_PANE_ID: "w9:p1", HERDR_BIN_PATH: stubHerdr },
    now: () => 1_700_000_000_000,
    loadPiModules: async () => ({
      BorderedLoader: FakeBorderedLoader,
      convertToLlm: (msgs) => msgs,
      serializeConversation: () => "user: hi",
      uuidv7: () => "01900000-0000-7000-8000-000000000001",
    }),
  });
  const { ctx, completeCalls } = makeCtx({ branch: [msgEntry("e1", "user", "hi", 1000)] });
  await fake.commands.handoff.handler("go", ctx);
  assert.match(completeCalls[0].req.messages[0].content[0].text, /w9-t1-dev \(idle\) — \/wt/);
});

await test("/handoff: restores herdr agent name inside withSession after switch and emits info notice", async () => {
  const events = [];
  const renameCalls = [];
  const env = { HERDR_ENV: "1", HERDR_TAB_ID: "w12:t1", HERDR_PANE_ID: "w12:p1" };
  const herdrJson = herdrListJson([
    { pane_id: "w12:p1", tab_id: "w12:t1", agent: "pi", name: "  w12-t1-orch  ", agent_status: "idle", cwd: "/repo" },
  ]);

  const { commands } = loadWithDeps({
    deps: {
      env,
      runHerdrAgentList: async () => herdrJson,
      runHerdrAgentRename: async (passedEnv, paneId, name) => {
        events.push("rename");
        renameCalls.push({ env: passedEnv, paneId, name });
        return true;
      },
    },
  });

  const { ctx, replacementUi } = makeCtx({
    branch: [msgEntry("e1", "user", "work", 1000)],
    newSessionImpl: async (sessionOpts, repUi) => {
      events.push("switch");
      const trackedUi = {
        setEditorText: (t) => {
          events.push("setEditorText");
          repUi.setEditorText(t);
        },
        notify: (msg, level) => {
          events.push("notify");
          repUi.notify(msg, level);
        },
      };
      await sessionOpts.withSession({ ui: trackedUi });
      return { cancelled: false };
    },
  });

  await commands.handoff.handler("continue", ctx);

  assert.deepEqual(events, ["switch", "setEditorText", "rename", "notify"]);
  assert.equal(renameCalls.length, 1);
  assert.equal(renameCalls[0].env, env);
  assert.equal(renameCalls[0].paneId, "w12:p1");
  assert.equal(renameCalls[0].name, "w12-t1-orch");
  assert.match(replacementUi.editorText, /## Context/);
  assert.deepEqual(replacementUi.notifications, [
    { msg: "Handoff ready. Press Enter to start.", level: "info" },
  ]);
});

await test("/handoff: stale replacementCtx.ui.notify throw inside withSession does not reject", async () => {
  const env = { HERDR_ENV: "1", HERDR_TAB_ID: "w12:t1", HERDR_PANE_ID: "w12:p1" };
  const herdrJson = herdrListJson([
    { pane_id: "w12:p1", tab_id: "w12:t1", agent: "pi", name: "w12-t1-orch", agent_status: "idle" },
  ]);
  let renameCalled = false;
  let editorSet = undefined;
  const { commands } = loadWithDeps({
    deps: {
      env,
      runHerdrAgentList: async () => herdrJson,
      runHerdrAgentRename: async () => {
        renameCalled = true;
        return true;
      },
    },
  });
  const { ctx, notifications } = makeCtx({
    branch: [msgEntry("e1", "user", "work", 1000)],
    newSessionImpl: async (sessionOpts) => {
      // Simulate real Pi: old ctx is stale during/after withSession, and any
      // throw out of withSession propagates as a fatal error.
      Object.defineProperty(ctx, "ui", {
        get() {
          throw new Error("stale old context");
        },
        configurable: true,
      });
      await sessionOpts.withSession({
        ui: {
          setEditorText: (t) => {
            editorSet = t;
          },
          notify: () => {
            throw new Error("stale replacement context");
          },
        },
      });
      return { cancelled: false };
    },
  });

  await commands.handoff.handler("continue", ctx);
  assert.equal(renameCalled, true);
  assert.match(editorSet, /## Context/);
  assert.deepEqual(notifications, []);
});

await test("/handoff: refreshes selfName right before newSession (renamed, cleared, or list failure fallback)", async () => {
  const env = { HERDR_ENV: "1", HERDR_TAB_ID: "w12:t1", HERDR_PANE_ID: "  w12:p1  " };
  const branch = [msgEntry("e1", "user", "work", 1000)];
  const initialJson = herdrListJson([
    { pane_id: "w12:p1", tab_id: "w12:t1", agent: "pi", name: "old-name", agent_status: "idle" },
  ]);

  // 1. Renamed while editing prompt -> restores the new name using trimmed paneId
  {
    const responses = [
      initialJson,
      herdrListJson([
        { pane_id: "w12:p1", tab_id: "w12:t1", agent: "pi", name: "new-name", agent_status: "idle" },
      ]),
    ];
    let idx = 0;
    const renameCalls = [];
    const { commands } = loadWithDeps({
      deps: {
        env,
        runHerdrAgentList: async () => responses[idx++] ?? null,
        runHerdrAgentRename: async (_env, paneId, name) => {
          renameCalls.push({ paneId, name });
          return true;
        },
      },
    });
    const { ctx } = makeCtx({ branch });
    await commands.handoff.handler("continue", ctx);
    assert.deepEqual(renameCalls, [{ paneId: "w12:p1", name: "new-name" }]);
  }

  // 2. Cleared while editing prompt -> respects cleared name and skips rename
  {
    const responses = [
      initialJson,
      herdrListJson([
        { pane_id: "w12:p1", tab_id: "w12:t1", agent: "pi", name: null, agent_status: "idle" },
      ]),
    ];
    let idx = 0;
    let renameCalled = false;
    const { commands } = loadWithDeps({
      deps: {
        env,
        runHerdrAgentList: async () => responses[idx++] ?? null,
        runHerdrAgentRename: async () => {
          renameCalled = true;
          return true;
        },
      },
    });
    const { ctx, replacementUi } = makeCtx({ branch });
    await commands.handoff.handler("continue", ctx);
    assert.equal(renameCalled, false);
    assert.deepEqual(replacementUi.notifications, [
      { msg: "Handoff ready. Press Enter to start.", level: "info" },
    ]);
  }

  // 3. Refresh call returns null -> falls back to initial selfName
  {
    const responses = [initialJson, null];
    let idx = 0;
    const renameCalls = [];
    const { commands } = loadWithDeps({
      deps: {
        env,
        runHerdrAgentList: async () => responses[idx++] ?? null,
        runHerdrAgentRename: async (_env, paneId, name) => {
          renameCalls.push({ paneId, name });
          return true;
        },
      },
    });
    const { ctx } = makeCtx({ branch });
    await commands.handoff.handler("continue", ctx);
    assert.deepEqual(renameCalls, [{ paneId: "w12:p1", name: "old-name" }]);
  }

  // 4. Refresh call throws -> falls back to initial selfName
  {
    let calls = 0;
    const renameCalls = [];
    const { commands } = loadWithDeps({
      deps: {
        env,
        runHerdrAgentList: async () => {
          calls++;
          if (calls === 1) return initialJson;
          throw new Error("transient timeout");
        },
        runHerdrAgentRename: async (_env, paneId, name) => {
          renameCalls.push({ paneId, name });
          return true;
        },
      },
    });
    const { ctx } = makeCtx({ branch });
    await commands.handoff.handler("continue", ctx);
    assert.deepEqual(renameCalls, [{ paneId: "w12:p1", name: "old-name" }]);
  }
});

await test("/handoff: sets editor text and warns without throwing when runHerdrAgentRename returns false or throws", async () => {
  const env = { HERDR_ENV: "1", HERDR_TAB_ID: "w12:t1", HERDR_PANE_ID: "w12:p1" };
  const herdrJson = herdrListJson([
    { pane_id: "w12:p1", tab_id: "w12:t1", agent: "pi", name: "w12-t1-orch", agent_status: "idle" },
  ]);
  const branch = [msgEntry("e1", "user", "work", 1000)];

  for (const runHerdrAgentRename of [
    async () => false,
    async () => {
      throw new Error("unexpected rename boom");
    },
  ]) {
    const { commands } = loadWithDeps({
      deps: {
        env,
        runHerdrAgentList: async () => herdrJson,
        runHerdrAgentRename,
      },
    });
    const { ctx, replacementUi } = makeCtx({ branch });

    await commands.handoff.handler("continue", ctx);

    assert.match(replacementUi.editorText, /## Context/);
    assert.equal(replacementUi.notifications.length, 1);
    assert.equal(replacementUi.notifications[0].level, "warning");
    assert.match(replacementUi.notifications[0].msg, /w12-t1-orch/);
    assert.match(replacementUi.notifications[0].msg, /Press Enter to start\./);
  }
});

await test("/handoff: skips runHerdrAgentRename when selfName/paneId/HERDR_ENV fail safety guards", async () => {
  const branch = [msgEntry("e1", "user", "work", 1000)];
  const cases = [
    {
      label: "absent selfName",
      env: { HERDR_ENV: "1", HERDR_TAB_ID: "w1:t1", HERDR_PANE_ID: "w1:p1" },
      herdrJson: herdrListJson([{ pane_id: "w1:p1", tab_id: "w1:t1", agent: "pi", agent_status: "idle" }]),
    },
    {
      label: "whitespace selfName",
      env: { HERDR_ENV: "1", HERDR_TAB_ID: "w1:t1", HERDR_PANE_ID: "w1:p1" },
      herdrJson: herdrListJson([{ pane_id: "w1:p1", tab_id: "w1:t1", name: "   ", agent_status: "idle" }]),
    },
    {
      label: "selfName starts with dash (--clear)",
      env: { HERDR_ENV: "1", HERDR_TAB_ID: "w1:t1", HERDR_PANE_ID: "w1:p1" },
      herdrJson: herdrListJson([{ pane_id: "w1:p1", tab_id: "w1:t1", name: "--clear", agent_status: "idle" }]),
    },
    {
      label: "trimmed selfName starts with dash",
      env: { HERDR_ENV: "1", HERDR_TAB_ID: "w1:t1", HERDR_PANE_ID: "w1:p1" },
      herdrJson: herdrListJson([{ pane_id: "w1:p1", tab_id: "w1:t1", name: "  -flag ", agent_status: "idle" }]),
    },
    {
      label: "missing selfPaneId",
      env: { HERDR_ENV: "1", HERDR_TAB_ID: "w1:t1" },
      herdrJson: herdrListJson([{ pane_id: "w1:p1", tab_id: "w1:t1", name: "w1-t1-orch", agent_status: "idle" }]),
    },
    {
      label: "selfPaneId starts with dash",
      env: { HERDR_ENV: "1", HERDR_TAB_ID: "w1:t1", HERDR_PANE_ID: "-p1" },
      herdrJson: herdrListJson([{ pane_id: "-p1", tab_id: "w1:t1", name: "w1-t1-orch", agent_status: "idle" }]),
    },
    {
      label: "HERDR_ENV not 1",
      env: { HERDR_ENV: "0", HERDR_TAB_ID: "w1:t1", HERDR_PANE_ID: "w1:p1" },
      herdrJson: herdrListJson([{ pane_id: "w1:p1", tab_id: "w1:t1", name: "w1-t1-orch", agent_status: "idle" }]),
    },
  ];

  for (const { label, env, herdrJson } of cases) {
    let renameCalled = false;
    const { commands } = loadWithDeps({
      deps: {
        env,
        runHerdrAgentList: async () => herdrJson,
        runHerdrAgentRename: async () => {
          renameCalled = true;
          return true;
        },
      },
    });
    const { ctx, replacementUi } = makeCtx({ branch });

    await commands.handoff.handler("continue", ctx);

    assert.equal(renameCalled, false, label);
    assert.deepEqual(
      replacementUi.notifications,
      [{ msg: "Handoff ready. Press Enter to start.", level: "info" }],
      label,
    );
  }
});

await test("defaultRunHerdrAgentRename invokes HERDR_BIN_PATH with exact args (no --) and fails open", async () => {
  const argsFile = path.join(tmp, "rename-args.txt");
  const stubOk = path.join(tmp, "herdr-rename-ok");
  fs.writeFileSync(
    stubOk,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nexit 0\n`,
    { mode: 0o755 },
  );

  const ok = await defaultRunHerdrAgentRename({ HERDR_BIN_PATH: stubOk }, "w12:p1", "w12-t1-orch");
  assert.equal(ok, true);
  assert.deepEqual(
    fs.readFileSync(argsFile, "utf8").trim().split("\n"),
    ["agent", "rename", "w12:p1", "w12-t1-orch"],
  );

  const stubFail = path.join(tmp, "herdr-rename-fail");
  fs.writeFileSync(stubFail, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  assert.equal(
    await defaultRunHerdrAgentRename({ HERDR_BIN_PATH: stubFail }, "w12:p1", "w12-t1-orch"),
    false,
  );

  assert.equal(
    await defaultRunHerdrAgentRename(
      { HERDR_BIN_PATH: path.join(tmp, "does-not-exist-herdr") },
      "w12:p1",
      "w12-t1-orch",
    ),
    false,
  );

  // Refuses flag-like or empty arguments without invoking the binary.
  const sentinelFile = path.join(tmp, "should-not-run.txt");
  const stubSentinel = path.join(tmp, "herdr-sentinel");
  fs.writeFileSync(stubSentinel, `#!/bin/sh\ntouch "${sentinelFile}"\nexit 0\n`, { mode: 0o755 });
  assert.equal(
    await defaultRunHerdrAgentRename({ HERDR_BIN_PATH: stubSentinel }, "w12:p1", "--clear"),
    false,
  );
  assert.equal(
    await defaultRunHerdrAgentRename({ HERDR_BIN_PATH: stubSentinel }, "-p1", "w12-t1-orch"),
    false,
  );
  assert.equal(fs.existsSync(sentinelFile), false);
});

await test("/handoff: default rename runner restores name via HERDR_BIN_PATH end-to-end", async () => {
  const argsFile = path.join(tmp, "e2e-rename-args.txt");
  const stubHerdr = path.join(tmp, "herdr-e2e");
  const listOutput = herdrListJson([
    { pane_id: "w8:p1", tab_id: "w8:t1", agent: "pi", name: "w8-t1-orch", agent_status: "idle", cwd: "/repo" },
  ]);
  fs.writeFileSync(
    stubHerdr,
    `#!/bin/sh
if [ "$1" = "agent" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '${listOutput}'
  exit 0
fi
if [ "$1" = "agent" ] && [ "$2" = "rename" ]; then
  printf '%s\\n' "$@" > "${argsFile}"
  exit 0
fi
exit 2
`,
    { mode: 0o755 },
  );

  delete globalThis[GUARD];
  const fake = makeFakePi();
  registerHandoff(fake.pi, {
    env: { HERDR_ENV: "1", HERDR_TAB_ID: "w8:t1", HERDR_PANE_ID: "w8:p1", HERDR_BIN_PATH: stubHerdr },
    now: () => 1_700_000_000_000,
    loadPiModules: async () => ({
      BorderedLoader: FakeBorderedLoader,
      convertToLlm: (msgs) => msgs,
      serializeConversation: () => "user: hi",
      uuidv7: () => "01900000-0000-7000-8000-000000000001",
    }),
  });
  const { ctx, replacementUi } = makeCtx({ branch: [msgEntry("e1", "user", "hi", 1000)] });
  await fake.commands.handoff.handler("go", ctx);

  assert.deepEqual(
    fs.readFileSync(argsFile, "utf8").trim().split("\n"),
    ["agent", "rename", "w8:p1", "w8-t1-orch"],
  );
  assert.deepEqual(replacementUi.notifications, [
    { msg: "Handoff ready. Press Enter to start.", level: "info" },
  ]);
});

await test("/handoff: missing, throwing, or malformed herdr fails open", async () => {
  for (const runHerdrAgentList of [
    async () => null,
    async () => {
      throw new Error("spawn ENOENT");
    },
    async () => "{bad json",
  ]) {
    const { commands } = loadWithDeps({
      deps: {
        env: { HERDR_ENV: "1", HERDR_TAB_ID: "w2:t1", HERDR_PANE_ID: "w2:p1" },
        runHerdrAgentList,
      },
    });
    const { ctx, completeCalls, newSessionCalls } = makeCtx({
      branch: [msgEntry("e1", "user", "hi", 1000)],
    });
    await commands.handoff.handler("keep going", ctx);
    assert.equal(completeCalls.length, 1);
    assert.doesNotMatch(completeCalls[0].req.messages[0].content[0].text, /## Active workers in this tab/);
    assert.equal(newSessionCalls.length, 1);
  }
});

await test("/handoff: in-band complete() failures (error, length, empty/thinking-only) notify error and abort", async () => {
  const branch = [msgEntry("e1", "user", "hi", 1000)];

  // stopReason: "error" with errorMessage -> prefixed consistently
  const { commands: c1 } = loadWithDeps();
  const r1 = makeCtx({
    branch,
    completeImpl: async () => ({ stopReason: "error", errorMessage: "rate limit exceeded", content: [] }),
  });
  await c1.handoff.handler("next", r1.ctx);
  assert.equal(r1.editorCalls.length, 0);
  assert.equal(r1.newSessionCalls.length, 0);
  assert.deepEqual(r1.notifications, [{ msg: "Handoff generation failed: rate limit exceeded", level: "error" }]);

  // stopReason: "error" without errorMessage -> fallback message
  const { commands: c1b } = loadWithDeps();
  const r1b = makeCtx({
    branch,
    completeImpl: async () => ({ stopReason: "error", content: [] }),
  });
  await c1b.handoff.handler("next", r1b.ctx);
  assert.equal(r1b.editorCalls.length, 0);
  assert.equal(r1b.newSessionCalls.length, 0);
  assert.deepEqual(r1b.notifications, [{ msg: "Handoff generation failed", level: "error" }]);

  // stopReason: "length" -> truncated error
  const { commands: c2 } = loadWithDeps();
  const r2 = makeCtx({
    branch,
    completeImpl: async () => ({
      stopReason: "length",
      content: [{ type: "text", text: "partial prompt..." }],
    }),
  });
  await c2.handoff.handler("next", r2.ctx);
  assert.equal(r2.editorCalls.length, 0);
  assert.equal(r2.newSessionCalls.length, 0);
  assert.deepEqual(r2.notifications, [
    { msg: "Handoff prompt was truncated (max output length reached)", level: "error" },
  ]);

  // Empty / thinking-only / whitespace-only text
  for (const content of [
    [],
    [{ type: "thinking", thinking: "pondering..." }],
    [{ type: "text", text: "   \n\t  " }],
  ]) {
    const { commands: c3 } = loadWithDeps();
    const r3 = makeCtx({
      branch,
      completeImpl: async () => ({ stopReason: "stop", content }),
    });
    await c3.handoff.handler("next", r3.ctx);
    assert.equal(r3.editorCalls.length, 0);
    assert.equal(r3.newSessionCalls.length, 0);
    assert.deepEqual(r3.notifications, [{ msg: "Handoff generation returned empty text", level: "error" }]);
  }
});

await test("/handoff: cancel at loader (onAbort or aborted stopReason) aborts cleanly", async () => {
  const { commands } = loadWithDeps();
  const branch = [msgEntry("e1", "user", "hi", 1000)];
  const r1 = makeCtx({
    branch,
    completeImpl: () => new Promise(() => {}),
    customImpl: (factory) =>
      new Promise((resolve) => {
        const loader = factory({}, {}, {}, resolve);
        queueMicrotask(() => loader.abort());
      }),
  });
  await commands.handoff.handler("next", r1.ctx);
  assert.equal(r1.editorCalls.length, 0);
  assert.equal(r1.newSessionCalls.length, 0);
  assert.deepEqual(r1.notifications, [{ msg: "Cancelled", level: "info" }]);

  const r2 = makeCtx({
    branch,
    completeImpl: async () => ({ stopReason: "aborted", content: [] }),
  });
  await commands.handoff.handler("next", r2.ctx);
  assert.equal(r2.editorCalls.length, 0);
  assert.equal(r2.newSessionCalls.length, 0);
  assert.deepEqual(r2.notifications, [{ msg: "Cancelled", level: "info" }]);
});

await test("/handoff: cancel at editor aborts cleanly", async () => {
  const { commands } = loadWithDeps();
  const { ctx, editorCalls, newSessionCalls, notifications } = makeCtx({
    branch: [msgEntry("e1", "user", "hi", 1000)],
    editorImpl: async () => undefined,
  });
  await commands.handoff.handler("next", ctx);
  assert.equal(editorCalls.length, 1);
  assert.equal(newSessionCalls.length, 0);
  assert.deepEqual(notifications, [{ msg: "Cancelled", level: "info" }]);
});

await test("/handoff: missing model or empty branch notifies error and aborts", async () => {
  const { commands } = loadWithDeps();
  const noModel = makeCtx({ model: undefined, branch: [msgEntry("e1", "user", "hi", 1000)] });
  await commands.handoff.handler("next", noModel.ctx);
  assert.equal(noModel.notifications[0].level, "error");
  assert.equal(noModel.completeCalls.length, 0);

  const empty = makeCtx({ branch: [] });
  await commands.handoff.handler("next", empty.ctx);
  assert.equal(empty.notifications[0].level, "error");
  assert.equal(empty.completeCalls.length, 0);
});

await test("/handoff: generation error notifies error and aborts cleanly", async () => {
  const { commands } = loadWithDeps();
  const { ctx, editorCalls, newSessionCalls, notifications } = makeCtx({
    branch: [msgEntry("e1", "user", "hi", 1000)],
    completeImpl: async () => {
      throw new Error("network down");
    },
  });
  await commands.handoff.handler("next", ctx);
  assert.equal(editorCalls.length, 0);
  assert.equal(newSessionCalls.length, 0);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "error");
  assert.match(notifications[0].msg, /network down/);
});

await test("/handoff: newSession error notifies when ctx is live and rethrows original error when ctx is stale", async () => {
  const branch = [msgEntry("e1", "user", "hi", 1000)];

  // Live ctx -> notifies error (not swallowed)
  const { commands: c1 } = loadWithDeps();
  const live = makeCtx({
    branch,
    newSessionImpl: async () => {
      throw new Error("disk full");
    },
  });
  await c1.handoff.handler("next", live.ctx);
  assert.deepEqual(live.notifications, [{ msg: "Handoff failed: disk full", level: "error" }]);

  // Stale ctx -> rethrows original newSession error (not the stale-ctx error)
  const { commands: c2 } = loadWithDeps();
  const originalErr = new Error("replacement failed");
  const stale = makeCtx({
    branch,
    newSessionImpl: async () => {
      Object.defineProperty(stale.ctx, "ui", {
        get() {
          throw new Error("stale context accessed after session replacement");
        },
        configurable: true,
      });
      throw originalErr;
    },
  });
  await assert.rejects(
    () => c2.handoff.handler("next", stale.ctx),
    (err) => err === originalErr,
  );
});

await test("/handoff: newSession cancelled notifies info and does not call runHerdrAgentRename", async () => {
  let renameCalled = false;
  const herdrJson = herdrListJson([
    { pane_id: "w1:p1", tab_id: "w1:t1", agent: "pi", name: "w1-t1-orch", agent_status: "idle" },
  ]);
  const { commands } = loadWithDeps({
    deps: {
      env: { HERDR_ENV: "1", HERDR_TAB_ID: "w1:t1", HERDR_PANE_ID: "w1:p1" },
      runHerdrAgentList: async () => herdrJson,
      runHerdrAgentRename: async () => {
        renameCalled = true;
        return true;
      },
    },
  });
  const { ctx, notifications } = makeCtx({
    branch: [msgEntry("e1", "user", "hi", 1000)],
    newSessionImpl: async () => ({ cancelled: true }),
  });
  await commands.handoff.handler("next", ctx);
  assert.equal(renameCalled, false);
  assert.deepEqual(notifications, [{ msg: "New session cancelled", level: "info" }]);
});

await test("SYSTEM_PROMPT covers required sections, working/blocked-agent note, and has no preamble", () => {
  assert.match(SYSTEM_PROMPT, /## Context/);
  assert.match(SYSTEM_PROMPT, /## Files/);
  assert.match(SYSTEM_PROMPT, /## Active workers/);
  assert.match(SYSTEM_PROMPT, /blocked/i);
  assert.match(SYSTEM_PROMPT, /auto-wake/i);
  assert.match(SYSTEM_PROMPT, /## Task/);
  assert.match(SYSTEM_PROMPT, /no preamble|without.*preamble|do not include.*preamble/i);
});

await test("event handlers fail open when ctx methods throw", async () => {
  const { handlers } = loadWithDeps();
  const badCtx = {
    mode: "tui",
    sessionManager: {
      getBranch: () => {
        throw new Error("boom");
      },
      getSessionFile: () => {
        throw new Error("boom");
      },
    },
    getContextUsage: () => {
      throw new Error("boom");
    },
    ui: {
      setStatus: () => {
        throw new Error("boom");
      },
      notify: () => {
        throw new Error("boom");
      },
    },
  };
  await handlers.session_start({ reason: "startup" }, badCtx);
  await handlers.session_compact({}, badCtx);
  await handlers.session_tree({}, badCtx);
  assert.equal(await handlers.input({ text: "x" }, badCtx), undefined);
  await handlers.agent_end({}, badCtx);
  await handlers.session_shutdown({}, badCtx);
});

if (failed) {
  console.log(`${failed} handoff test(s) failed`);
  process.exit(1);
}
console.log("All handoff tests passed");
