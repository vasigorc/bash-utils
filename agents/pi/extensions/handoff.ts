// Handoff extension for interactive Pi sessions.
//
// Transfers relevant context into a fresh, focused session via `/handoff [goal]`
// instead of relying on repeated lossy compactions. Also shows a lightweight
// footer badge as compactions accumulate and warns on high compaction counts or
// stale cold resumes.
//
// Stays off in role agents (AGENT_ROLE_NAME / AGENT_ROLE_MODE set, or a
// restored worker pane whose session file lives in the role agent dir) and in
// non-TUI modes. Registers zero LLM tools.
//
// Only type imports from Pi at top level: tests load this file with plain node.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

// ------------------------------------------------------------------ constants

export const WARN_COMPACTIONS = 2;
export const NUDGE_COMPACTIONS = 3;
export const STALE_IDLE_MS = 4 * 60 * 60 * 1000;
export const STALE_TOKENS = 100_000;
export const DEFAULT_GOAL = "Continue the current work from where we left off.";

const HERDR_TIMEOUT_MS = 2_000;
const WORKER_DIR_MARKER = ".agent-roles-worker-dir";
const REGISTERED = Symbol.for("agent-roles.handoff.registered");

export const SYSTEM_PROMPT = `You are a context transfer assistant. Given a conversation history and the user's goal for a new session, produce a concise, self-contained prompt so the new session can proceed immediately without the old conversation.

Output ONLY the prompt itself with no preamble (do not write "Here is the prompt" or similar). Use these sections:

## Context
Summarize the current goal, key decisions made, active constraints, and any relevant PR/issue numbers or identifiers.

## Files
List modified or key files discussed (paths only, with a brief note where helpful).

## Active workers
Include this section ONLY when active workers in this tab were provided in the input. Summarize each live worker's name, status, and working directory. For any worker whose status is \`working\` or \`blocked\`, note that its pending async reply is bound to the old session, will not auto-wake the new session, and must be checked manually.

## Task
State the clear next step based on the user's goal.`;

// ---------------------------------------------------------------------- types

export interface ActiveWorker {
  readonly name: string;
  readonly status: string;
  readonly cwd: string;
}

export interface HerdrState {
  readonly workers: ReadonlyArray<ActiveWorker>;
  readonly selfName: string | null;
}

export type HerdrAgentRenameFn = (
  env: Readonly<Record<string, string | undefined>>,
  paneId: string,
  name: string,
) => Promise<boolean>;

export interface PiRuntimeModules {
  readonly BorderedLoader: new (tui: unknown, theme: unknown, message: string) => {
    readonly signal: AbortSignal;
    onAbort?: () => void;
  };
  readonly convertToLlm: (messages: AgentMessage[]) => Message[];
  readonly serializeConversation: (messages: Message[]) => string;
  readonly uuidv7: () => string;
}

export interface HandoffDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly loadPiModules: () => Promise<PiRuntimeModules>;
  readonly runHerdrAgentList: () => Promise<string | null>;
  readonly runHerdrAgentRename: HerdrAgentRenameFn;
}

type JsonParseResult =
  | { readonly kind: "ok"; readonly value: unknown }
  | { readonly kind: "err" };

type HerdrEntriesResult =
  | { readonly kind: "ok"; readonly entries: ReadonlyArray<Record<string, unknown>> }
  | { readonly kind: "err" };

type GenerationOutcome =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "error"; readonly message: string };

export type RenameTarget =
  | { readonly kind: "rename"; readonly paneId: string; readonly name: string }
  | { readonly kind: "skip" };

type ReadyNotice = {
  readonly message: string;
  readonly level: "info" | "warning";
};

// --------------------------------------------------------------- pure helpers

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const nonEmptyString = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

const trimmedNonEmptyString = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const formatError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isBusyWorker = (w: ActiveWorker): boolean => w.status === "working" || w.status === "blocked";

function parseJson(raw: string): JsonParseResult {
  try {
    return { kind: "ok", value: JSON.parse(raw) };
  } catch {
    return { kind: "err" };
  }
}

function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
  if (entry.type === "message") {
    return entry.message;
  }
  if (entry.type === "compaction") {
    return {
      role: "compactionSummary",
      summary: entry.summary,
      tokensBefore: entry.tokensBefore,
      timestamp: new Date(entry.timestamp).getTime(),
    };
  }
  return undefined;
}

export function getHandoffMessages(branch: ReadonlyArray<SessionEntry>): AgentMessage[] {
  const compactionIndex = branch.findLastIndex((entry) => entry?.type === "compaction");
  if (compactionIndex < 0) {
    return branch.map(entryToMessage).filter((m): m is AgentMessage => m !== undefined);
  }

  const compaction = branch[compactionIndex];
  const firstKeptIndex =
    compaction.type === "compaction"
      ? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId)
      : -1;
  const compactedBranch: ReadonlyArray<SessionEntry> = [
    compaction,
    ...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, compactionIndex) : []),
    ...branch.slice(compactionIndex + 1),
  ];
  return compactedBranch.map(entryToMessage).filter((m): m is AgentMessage => m !== undefined);
}

export function countCompactions(branch: ReadonlyArray<SessionEntry>): number {
  return branch.filter((entry) => entry?.type === "compaction").length;
}

export function compactionStatus(count: number): string | undefined {
  if (count < WARN_COMPACTIONS) return undefined;
  if (count < NUDGE_COMPACTIONS) return `${count} comps`;
  return `${count} comps: /handoff`;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function latestMessageTimestamp(branch: ReadonlyArray<SessionEntry>): number | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== "message") continue;
    const msgTs = isPlainObject(entry.message) ? parseTimestampMs(entry.message.timestamp) : null;
    if (msgTs !== null) return msgTs;
    const entryTs = parseTimestampMs(entry.timestamp);
    if (entryTs !== null) return entryTs;
  }
  return null;
}

export function isStaleColdResume(
  branch: ReadonlyArray<SessionEntry>,
  tokens: number | null | undefined,
  nowMs: number,
  opts?: { readonly idleMs?: number; readonly minTokens?: number },
): boolean {
  const idleMs = opts?.idleMs ?? STALE_IDLE_MS;
  const minTokens = opts?.minTokens ?? STALE_TOKENS;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < minTokens) {
    return false;
  }
  const lastTs = latestMessageTimestamp(branch);
  if (lastTs === null) return false;
  return nowMs - lastTs >= idleMs;
}

function parseHerdrAgentEntries(rawJson: string): HerdrEntriesResult {
  const parsed = parseJson(rawJson);
  if (parsed.kind === "err" || !isPlainObject(parsed.value)) return { kind: "err" };
  if (!isPlainObject(parsed.value.result) || !Array.isArray(parsed.value.result.agents)) {
    return { kind: "err" };
  }
  return { kind: "ok", entries: parsed.value.result.agents.filter(isPlainObject) };
}

function activeWorkersFromEntries(
  entries: ReadonlyArray<Record<string, unknown>>,
  tabId: string | undefined,
  selfPaneId?: string,
): ActiveWorker[] {
  if (!tabId) return [];
  const trimmedPaneId = trimmedNonEmptyString(selfPaneId);
  return entries
    .filter(
      (entry) => entry.tab_id === tabId && !(trimmedPaneId && entry.pane_id === trimmedPaneId),
    )
    .map((entry) => ({
      name:
        nonEmptyString(entry.name) ??
        nonEmptyString(entry.agent) ??
        nonEmptyString(entry.pane_id) ??
        "unknown",
      status: nonEmptyString(entry.agent_status) ?? "unknown",
      cwd: nonEmptyString(entry.cwd) ?? "",
    }));
}

function selfNameFromEntries(
  entries: ReadonlyArray<Record<string, unknown>>,
  selfPaneId?: string,
): string | null {
  const trimmedPaneId = trimmedNonEmptyString(selfPaneId);
  if (!trimmedPaneId) return null;
  const selfEntry = entries.find((entry) => entry.pane_id === trimmedPaneId);
  return selfEntry ? (trimmedNonEmptyString(selfEntry.name) ?? null) : null;
}

export function parseActiveWorkers(
  rawJson: string,
  tabId: string,
  selfPaneId?: string,
): ActiveWorker[] {
  if (!tabId) return [];
  const parsed = parseHerdrAgentEntries(rawJson);
  return parsed.kind === "ok"
    ? activeWorkersFromEntries(parsed.entries, tabId, selfPaneId)
    : [];
}

export function parseHerdrState(
  rawJson: string,
  tabId?: string,
  selfPaneId?: string,
): HerdrState {
  const parsed = parseHerdrAgentEntries(rawJson);
  if (parsed.kind === "err") return { workers: [], selfName: null };
  return {
    workers: activeWorkersFromEntries(parsed.entries, tabId, selfPaneId),
    selfName: selfNameFromEntries(parsed.entries, selfPaneId),
  };
}

export function resolveHerdrRenameTarget(
  herdrEnv: string | undefined,
  paneId: string | undefined,
  selfName: string | null,
): RenameTarget {
  if (herdrEnv !== "1") return { kind: "skip" };
  const safePaneId = trimmedNonEmptyString(paneId);
  const safeName = selfName !== null ? trimmedNonEmptyString(selfName) : undefined;
  if (!safePaneId || safePaneId.startsWith("-")) return { kind: "skip" };
  if (!safeName || safeName.startsWith("-")) return { kind: "skip" };
  return { kind: "rename", paneId: safePaneId, name: safeName };
}

export function formatActiveWorkers(workers: ReadonlyArray<ActiveWorker>): string {
  if (workers.length === 0) return "";
  const lines = workers.map((w) => `- ${w.name} (${w.status})${w.cwd ? ` — ${w.cwd}` : ""}`);
  const hasBusy = workers.some(isBusyWorker);
  const note = hasBusy
    ? "\n\nNote: Pending async replies from busy (working/blocked) agents are bound to the previous session and will not auto-wake the new session; check them manually."
    : "";
  return `## Active workers in this tab\n\n${lines.join("\n")}${note}`;
}

function buildHandoffUserPrompt(
  conversationText: string,
  goal: string,
  workers: ReadonlyArray<ActiveWorker>,
): string {
  const sections = [
    `## Conversation History\n\n${conversationText}`,
    ...(workers.length > 0 ? [formatActiveWorkers(workers)] : []),
    `## User's Goal for New Thread\n\n${goal}`,
  ];
  return sections.join("\n\n");
}

// -------------------------------------------------- worker-dir pane detection

// Matches orch-wake.ts: detect a restored role-agent pane whose shell no longer
// has AGENT_ROLE_NAME / AGENT_ROLE_MODE, using its session file location.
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

function pathForms(p: string): string[] {
  const plain = path.resolve(p);
  return [...new Set([plain, realPath(plain)])];
}

const inside = (file: string, dir: string): boolean =>
  `${file}${path.sep}`.startsWith(`${dir}${path.sep}`);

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

function workerDirsOf(env: Readonly<Record<string, string | undefined>>): ReadonlyArray<string> {
  const xdgState = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const stateRoot = path.resolve(env.AGENT_ROLES_STATE_DIR || path.join(xdgState, "agent-roles"));
  return [
    ...(env.AGENT_ROLES_PI_DIR ? [env.AGENT_ROLES_PI_DIR] : []),
    path.join(stateRoot, "pi-agent"),
    path.join(xdgState, "agent-roles", "pi-agent"),
  ].flatMap(pathForms);
}

function isWorkerSession(ctx: any, workerDirs: ReadonlyArray<string>): boolean {
  const sessionFile = ctx?.sessionManager?.getSessionFile?.();
  if (typeof sessionFile !== "string" || sessionFile.length === 0) return false;
  if (pathForms(sessionFile).some((file) => workerDirs.some((dir) => inside(file, dir)))) {
    return true;
  }
  return underMarkedDir(sessionFile);
}

// --------------------------------------------------------------- I/O helpers

function defaultRunHerdrAgentList(
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const bin = nonEmptyString(env.HERDR_BIN_PATH) ?? "herdr";
  return new Promise((resolve) => {
    try {
      execFile(
        bin,
        ["agent", "list"],
        { timeout: HERDR_TIMEOUT_MS, encoding: "utf8", maxBuffer: 1 << 20 },
        (err, stdout) => resolve(err ? null : stdout),
      );
    } catch {
      resolve(null);
    }
  });
}

// Do NOT pass `--`: `herdr agent rename` rejects `--` with exit code 2.
export function defaultRunHerdrAgentRename(
  env: Readonly<Record<string, string | undefined>>,
  paneId: string,
  name: string,
): Promise<boolean> {
  const safePaneId = trimmedNonEmptyString(paneId);
  const safeName = trimmedNonEmptyString(name);
  if (!safePaneId || safePaneId.startsWith("-") || !safeName || safeName.startsWith("-")) {
    return Promise.resolve(false);
  }
  const bin = nonEmptyString(env.HERDR_BIN_PATH) ?? "herdr";
  return new Promise((resolve) => {
    try {
      execFile(
        bin,
        ["agent", "rename", safePaneId, safeName],
        { timeout: HERDR_TIMEOUT_MS, encoding: "utf8", maxBuffer: 1 << 20 },
        (err) => resolve(!err),
      );
    } catch {
      resolve(false);
    }
  });
}

async function defaultLoadPiModules(): Promise<PiRuntimeModules> {
  const [codingAgent, piAi] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import("@earendil-works/pi-ai"),
  ]);
  return {
    BorderedLoader: codingAgent.BorderedLoader as PiRuntimeModules["BorderedLoader"],
    convertToLlm: codingAgent.convertToLlm,
    serializeConversation: codingAgent.serializeConversation,
    uuidv7: piAi.uuidv7,
  };
}

const EMPTY_HERDR_STATE: HerdrState = { workers: [], selfName: null };

async function collectHerdrState(
  env: Readonly<Record<string, string | undefined>>,
  selfPaneId: string | undefined,
  runHerdrAgentList: () => Promise<string | null>,
): Promise<HerdrState> {
  if (env.HERDR_ENV !== "1" || (!nonEmptyString(env.HERDR_TAB_ID) && !selfPaneId)) {
    return EMPTY_HERDR_STATE;
  }
  try {
    const raw = await runHerdrAgentList();
    return raw === null
      ? EMPTY_HERDR_STATE
      : parseHerdrState(raw, env.HERDR_TAB_ID, selfPaneId);
  } catch {
    return EMPTY_HERDR_STATE;
  }
}

async function refreshHerdrSelfName(
  env: Readonly<Record<string, string | undefined>>,
  selfPaneId: string | undefined,
  fallbackSelfName: string | null,
  runHerdrAgentList: () => Promise<string | null>,
): Promise<string | null> {
  if (env.HERDR_ENV !== "1" || !selfPaneId) return fallbackSelfName;
  try {
    const raw = await runHerdrAgentList();
    if (raw === null) return fallbackSelfName;
    const parsed = parseHerdrAgentEntries(raw);
    return parsed.kind === "ok"
      ? selfNameFromEntries(parsed.entries, selfPaneId)
      : fallbackSelfName;
  } catch {
    return fallbackSelfName;
  }
}

const READY_INFO_NOTICE: ReadyNotice = {
  message: "Handoff ready. Press Enter to start.",
  level: "info",
};

async function tryRename(
  runRename: HerdrAgentRenameFn,
  env: Readonly<Record<string, string | undefined>>,
  paneId: string,
  name: string,
): Promise<boolean> {
  try {
    return (await runRename(env, paneId, name)) === true;
  } catch {
    return false;
  }
}

async function restoreHerdrNameAndNotice(
  target: RenameTarget,
  env: Readonly<Record<string, string | undefined>>,
  runRename: HerdrAgentRenameFn,
): Promise<ReadyNotice> {
  switch (target.kind) {
    case "skip":
      return READY_INFO_NOTICE;
    case "rename": {
      const ok = await tryRename(runRename, env, target.paneId, target.name);
      return ok
        ? READY_INFO_NOTICE
        : {
            message: `Handoff ready (could not restore herdr name "${target.name}"). Press Enter to start.`,
            level: "warning",
          };
    }
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

function safeNotify(
  ui: { notify: (message: string, level: "info" | "warning") => void },
  notice: ReadyNotice,
): void {
  try {
    ui.notify(notice.message, notice.level);
  } catch {
    // Ignore if replacementCtx became stale while awaiting rename; throwing
    // out of withSession is treated as fatal by Pi.
  }
}

function safeGetBranch(ctx: any): ReadonlyArray<SessionEntry> {
  const branch = ctx?.sessionManager?.getBranch?.();
  return Array.isArray(branch) ? branch : [];
}

function extractResponseText(content: ReadonlyArray<unknown>): string {
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        isPlainObject(block) && block.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function classifyCompletionResponse(response: any): GenerationOutcome {
  if (response?.stopReason === "aborted") {
    return { kind: "cancelled" };
  }
  if (response?.stopReason === "error") {
    const detail = nonEmptyString(response.errorMessage);
    return {
      kind: "error",
      message: detail ? `Handoff generation failed: ${detail}` : "Handoff generation failed",
    };
  }
  if (response?.stopReason === "length") {
    return {
      kind: "error",
      message: "Handoff prompt was truncated (max output length reached)",
    };
  }
  const text = Array.isArray(response?.content) ? extractResponseText(response.content) : "";
  if (text.trim().length === 0) {
    return { kind: "error", message: "Handoff generation returned empty text" };
  }
  return { kind: "ok", text };
}

// ----------------------------------------------------------------- extension

const COMPACTION_WARNING = (n: number) =>
  `Session reached ${n} compactions. Run /handoff <next goal> for a fresh session.`;
const STALE_START_WARNING =
  "Session idle >4h with >100K context. Run /handoff <next goal> to avoid a cold cache rewrite.";
const STALE_INPUT_WARNING =
  "Session was idle >4h with >100K context. Run /handoff <next goal> next to avoid another cold cache rewrite.";

export function registerHandoff(pi: ExtensionAPI, overrides?: Partial<HandoffDeps>): void {
  const env = overrides?.env ?? process.env;
  const deps: HandoffDeps = {
    env,
    now: overrides?.now ?? (() => Date.now()),
    loadPiModules: overrides?.loadPiModules ?? defaultLoadPiModules,
    runHerdrAgentList: overrides?.runHerdrAgentList ?? (() => defaultRunHerdrAgentList(env)),
    runHerdrAgentRename: overrides?.runHerdrAgentRename ?? defaultRunHerdrAgentRename,
  };

  // Stay off inside role agents.
  if (deps.env.AGENT_ROLE_NAME || deps.env.AGENT_ROLE_MODE) return;

  // Guard against double-loading (-e and a global link in ~/.pi/agent/extensions).
  const g = globalThis as Record<symbol, unknown>;
  if (g[REGISTERED]) return;
  g[REGISTERED] = true;

  const workerDirs = workerDirsOf(deps.env);
  let lastNudgedCompactionCount = 0;
  let staleNudged = false;

  const isEligibleTui = (ctx: any): boolean =>
    ctx?.mode === "tui" && !isWorkerSession(ctx, workerDirs);

  const updateCompactionUi = (
    ctx: any,
    branch: ReadonlyArray<SessionEntry>,
    allowNudge: boolean,
    rememberCountWithoutNudge = false,
  ) => {
    const count = countCompactions(branch);
    ctx.ui.setStatus("handoff", compactionStatus(count));
    if (allowNudge && count >= NUDGE_COMPACTIONS && count !== lastNudgedCompactionCount) {
      ctx.ui.notify(COMPACTION_WARNING(count), "warning");
      lastNudgedCompactionCount = count;
    } else if (rememberCountWithoutNudge && count >= NUDGE_COMPACTIONS) {
      lastNudgedCompactionCount = count;
    } else if (count < lastNudgedCompactionCount) {
      lastNudgedCompactionCount = count;
    }
  };

  const maybeNudgeStale = (
    ctx: any,
    branch: ReadonlyArray<SessionEntry>,
    warningMessage: string,
  ) => {
    if (staleNudged) return;
    const tokens = ctx?.getContextUsage?.()?.tokens;
    if (isStaleColdResume(branch, tokens, deps.now())) {
      staleNudged = true;
      ctx.ui.notify(warningMessage, "warning");
    }
  };

  // Every event handler fails open so an unexpected error never breaks Pi.
  pi.on("session_start", async (event: any, ctx: any) => {
    try {
      lastNudgedCompactionCount = 0;
      staleNudged = false;
      if (!isEligibleTui(ctx)) return;
      const branch = safeGetBranch(ctx);
      const shouldNudge = event?.reason === "startup" || event?.reason === "resume";
      updateCompactionUi(ctx, branch, shouldNudge, !shouldNudge);
      maybeNudgeStale(ctx, branch, STALE_START_WARNING);
    } catch {
      // Fail open in Pi lifecycle handlers.
    }
  });

  pi.on("session_compact", async (_event: any, ctx: any) => {
    try {
      if (!isEligibleTui(ctx)) return;
      const branch = safeGetBranch(ctx);
      updateCompactionUi(ctx, branch, true);
    } catch {
      // Fail open in Pi lifecycle handlers.
    }
  });

  pi.on("session_tree", async (_event: any, ctx: any) => {
    try {
      if (!isEligibleTui(ctx)) return;
      const branch = safeGetBranch(ctx);
      updateCompactionUi(ctx, branch, false);
    } catch {
      // Fail open in Pi lifecycle handlers.
    }
  });

  pi.on("input", async (_event: any, ctx: any) => {
    try {
      if (!isEligibleTui(ctx) || staleNudged) return undefined;
      const branch = safeGetBranch(ctx);
      maybeNudgeStale(ctx, branch, STALE_INPUT_WARNING);
      return undefined;
    } catch {
      return undefined;
    }
  });

  pi.on("agent_end", async () => {
    try {
      staleNudged = false;
    } catch {
      // Fail open in Pi lifecycle handlers.
    }
  });

  pi.on("session_shutdown", async () => {
    try {
      lastNudgedCompactionCount = 0;
      staleNudged = false;
      // Allow a reload in the same process to re-register cleanly.
      g[REGISTERED] = false;
    } catch {
      // Fail open in Pi lifecycle handlers.
    }
  });

  pi.registerCommand("handoff", {
    description: "Transfer context to a new focused session",
    handler: async (args, ctx) => {
      try {
        if (isWorkerSession(ctx, workerDirs)) return;
        if (ctx.mode !== "tui") {
          ctx.ui?.notify?.("handoff requires interactive mode", "error");
          return;
        }
        if (!ctx.model) {
          ctx.ui.notify("No model selected", "error");
          return;
        }

        const goal = (args ?? "").trim() || DEFAULT_GOAL;
        const messages = getHandoffMessages(safeGetBranch(ctx));
        if (messages.length === 0) {
          ctx.ui.notify("No conversation to hand off", "error");
          return;
        }

        const { BorderedLoader, convertToLlm, serializeConversation, uuidv7 } =
          await deps.loadPiModules();

        const llmMessages = convertToLlm(messages);
        const conversationText = serializeConversation(llmMessages);
        const currentSessionFile = ctx.sessionManager.getSessionFile();
        const selfPaneId = trimmedNonEmptyString(deps.env.HERDR_PANE_ID);
        const { workers: activeWorkers, selfName: initialSelfName } = await collectHerdrState(
          deps.env,
          selfPaneId,
          deps.runHerdrAgentList,
        );
        const userPromptText = buildHandoffUserPrompt(conversationText, goal, activeWorkers);

        const model = ctx.model;
        const outcome = await ctx.ui.custom<GenerationOutcome>((tui, theme, _kb, done) => {
          const loader = new BorderedLoader(tui, theme, "Generating handoff prompt...");
          loader.onAbort = () => done({ kind: "cancelled" });

          const doGenerate = async (): Promise<GenerationOutcome> => {
            const userMessage: Message = {
              role: "user",
              content: [{ type: "text", text: userPromptText }],
              timestamp: deps.now(),
            };
            const response = await ctx.modelRegistry.complete(
              model,
              { systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
              {
                signal: loader.signal,
                cacheRetention: "none",
                sessionId: uuidv7(),
              },
            );
            return classifyCompletionResponse(response);
          };

          doGenerate()
            .then(done)
            .catch((err: unknown) => {
              done({ kind: "error", message: `Handoff generation failed: ${formatError(err)}` });
            });

          return loader as any;
        });

        switch (outcome.kind) {
          case "cancelled":
            ctx.ui.notify("Cancelled", "info");
            return;
          case "error":
            ctx.ui.notify(outcome.message, "error");
            return;
          case "ok":
            break;
          default: {
            const _exhaustive: never = outcome;
            return _exhaustive;
          }
        }

        const editedPrompt = await ctx.ui.editor("Edit handoff prompt", outcome.text);
        if (editedPrompt === undefined) {
          ctx.ui.notify("Cancelled", "info");
          return;
        }

        const busyWorkers = activeWorkers.filter(isBusyWorker);
        if (busyWorkers.length > 0) {
          const names = busyWorkers.map((w) => w.name).join(", ");
          const confirmed = await ctx.ui.confirm(
            "Active workers running",
            `Running workers: ${names}. Their async replies are bound to the current session and will not auto-wake the new session. Continue handoff?`,
          );
          if (!confirmed) {
            ctx.ui.notify("Cancelled", "info");
            return;
          }
        }

        const latestSelfName = await refreshHerdrSelfName(
          deps.env,
          selfPaneId,
          initialSelfName,
          deps.runHerdrAgentList,
        );
        const renameTarget = resolveHerdrRenameTarget(
          deps.env.HERDR_ENV,
          selfPaneId,
          latestSelfName,
        );
        const newSessionResult = await ctx.newSession({
          parentSession: currentSessionFile,
          withSession: async (replacementCtx) => {
            replacementCtx.ui.setEditorText(editedPrompt);
            const notice = await restoreHerdrNameAndNotice(
              renameTarget,
              deps.env,
              deps.runHerdrAgentRename,
            );
            safeNotify(replacementCtx.ui, notice);
          },
        });

        if (newSessionResult.cancelled) {
          ctx.ui.notify("New session cancelled", "info");
        }
      } catch (err: unknown) {
        try {
          ctx.ui.notify(`Handoff failed: ${formatError(err)}`, "error");
        } catch {
          throw err;
        }
      }
    },
  });
}

export default function (pi: ExtensionAPI) {
  registerHandoff(pi);
}
