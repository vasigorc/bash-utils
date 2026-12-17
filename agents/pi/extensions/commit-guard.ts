// Commit message guard for Pi agents. Loaded by agent-role (every Pi agent)
// and by the plain hw/ht orchestrator. The same rules are in the prompt
// (agents/shared/COMMITS.md): this extension checks that the agent follows them.
//
// Block (tool_call): a bash command that runs `git commit` is refused when its
// text has a line that starts with Co-authored-by:, Generated with, Generated
// by or Assisted-by:, or when it has an emoji. The text is the raw command, so
// it includes -m strings and heredoc bodies. The rules are exact on purpose:
// a title such as "feat: block Co-authored-by trailers" is not hit.
//
// Warn (tool_result): after a real new commit (HEAD changed), the message of
// that commit is checked with the same rules, and with rules for the title and
// the body. A violation adds one text block to the tool result. The agent then
// fixes the message with `git commit --amend`. The title rules apply only to a
// repo whose history uses the `type(scope): summary` form.
//
// The guard fails open. A tool_call handler that throws blocks the tool in Pi,
// so every handler catches all errors and returns nothing. A missing git, a
// directory that is not a repo, or a timeout never breaks bash.
//
// Only type imports from Pi: the tests load this file with plain node.
import { execFile } from "node:child_process";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ------------------------------------------------------------------ the rules

// Group 1 is the keyword.
const ATTRIBUTION = "(co-authored-by:|assisted-by:|generated (?:with|by)\\b)";
// A line of a commit message that starts with the keyword.
const ATTRIBUTION_LINE = new RegExp(`^[ \\t]*${ATTRIBUTION}`, "im");
// In a command, the keyword also follows the opening quote of a -m or
// --message argument (also $'...'). An unquoted argument after a space cannot
// hold a space, so it holds no trailer line. A literal \n inside $'...' also
// counts. The text of a message that names a flag form, such as
// -m Co-authored-by:, is not hit.
const ATTRIBUTION_IN_COMMAND = new RegExp(
  `(?:^[ \\t]*["'\`]?` +
    `|(?:^|\\s)(?:-[A-Za-z]*m|--message)[ \\t=]*\\$?["']` +
    `|\\$'(?:[^'\\\\]|\\\\.)*?\\\\n)[ \\t]*${ATTRIBUTION}`,
  "im",
);
// An unquoted --message=Co-authored-by:value is one shell word. A space after
// the colon is prose that names the form ("block --message=Co-authored-by: x").
const ATTRIBUTION_UNQUOTED = /(?:^|\s)--message=(co-authored-by:|assisted-by:)(?=\S)/i;
// Not plain \p{Emoji}: it matches digits, # and *. The copyright, registered
// and trade mark signs are text.
const EMOJI = /(?![\u00A9\u00AE\u2122])\p{Extended_Pictographic}|\p{Emoji_Presentation}/u;

const TITLE = /^[a-z]+(?:\([^)]+\))?!?: (\S.*)$/;
const TITLE_SKIP = /^(?:Merge |Revert "|fixup! |squash! |amend! )/;
const NOT_IMPERATIVE = new Set([
  "added", "adds", "fixed", "fixes", "updated", "updates",
  "removed", "removes", "changed", "changes", "moved", "moves",
]);
const BODY_COLUMNS = 72;
const MAX_LONG_LINES = 3;

export interface CheckOptions {
  // True when the title must follow `type(scope): summary`.
  conventional: boolean;
}

// The title rules. The caller has made sure that the title has no skip prefix.
function titleViolations(title: string): string[] {
  const m = TITLE.exec(title);
  if (!m) return ['title must look like "type(scope): summary" (lowercase type, optional scope)'];
  // Sentence punctuation after the word does not hide it ("Add, fix").
  const first = m[1].split(/\s+/)[0].replace(/[.,:;!?]+$/, "");
  return [
    ...(title.endsWith(".") ? ["title ends with a period; remove it"] : []),
    ...(NOT_IMPERATIVE.has(first.toLowerCase())
      ? [`summary starts with "${first}" (past tense or third person); use the imperative`]
      : []),
    ...(/^[A-Z][a-z]+$/.test(first)
      ? [`summary starts with a capital letter ("${first}"); start with a lowercase word`]
      : []),
  ];
}

// The body lines that are exempt from the width rule: fenced code, indented
// lines, trailers, URLs and lines with no spaces.
const isTrailer = (line: string) => /^[A-Za-z][A-Za-z0-9-]*:\s/.test(line);
const hasUrl = (line: string) => /\b[a-z][a-z0-9+.-]*:\/\//i.test(line);
const isIndented = (line: string) => /^(?: {2,}|\t)/.test(line);

function bodyViolations(lines: string[]): string[] {
  const rest = lines.slice(1);
  const blank = rest.length > 0 && rest[0] !== "" ? ["no blank line between the title and the body"] : [];
  let fenced = false;
  const long = rest.flatMap((line, i) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return [];
    }
    const width = [...line].length;
    const exempt =
      fenced || isIndented(line) || isTrailer(line) || hasUrl(line) || !/\s/.test(line.trim());
    return !exempt && width > BODY_COLUMNS
      ? [`body line ${i + 2} is ${width} columns (wrap at ${BODY_COLUMNS})`]
      : [];
  });
  const more = long.length - MAX_LONG_LINES;
  return [...blank, ...long.slice(0, MAX_LONG_LINES), ...(more > 0 ? [`and ${more} more long body line(s)`] : [])];
}

// Check a commit message. Returns the violations, as short texts. Empty: fine.
export function checkCommitMessage(message: string, opts: CheckOptions): string[] {
  const text = message.replace(/\r\n?/g, "\n");
  const lines = text.replace(/\n+$/, "").split("\n");
  const attribution = ATTRIBUTION_LINE.exec(text);
  return [
    ...(attribution ? [`attribution line "${attribution[1]}": remove Co-authored-by and AI attribution lines`] : []),
    ...(EMOJI.test(text) ? ["emoji: remove it"] : []),
    ...(opts.conventional && !TITLE_SKIP.test(lines[0]) ? titleViolations(lines[0]) : []),
    ...bodyViolations(lines),
  ];
}

// True when the history shows the conventional title form: at least 3 subjects
// that are not merges, and at least half of them in that form.
export function isConventionalHistory(subjects: string[]): boolean {
  const real = subjects.filter((s) => !s.startsWith("Merge "));
  return real.length >= 3 && real.filter((s) => TITLE.test(s)).length * 2 >= real.length;
}

// Why a git commit command must not run. Empty: it may run.
export function blockReasons(command: string): string[] {
  const attribution = ATTRIBUTION_IN_COMMAND.exec(command) ?? ATTRIBUTION_UNQUOTED.exec(command);
  return [
    ...(attribution
      ? [`it has a line that starts with "${attribution[1]}". Co-authored-by and AI attribution lines are not allowed. Remove the line.`]
      : []),
    ...(EMOJI.test(command) ? ["it has an emoji. Emoji are not allowed in commit messages. Remove it."] : []),
  ];
}

// ------------------------------------------------------------ finding the repo

// The word git, then the word commit in the same simple command. Not
// commit-tree or commit-graph. A mention in an echo can match: the block rules
// are exact, so that does no harm.
const GIT_COMMIT = /(?<![\w./-])git\s+(?:[^|;&\n]*?\s)?commit(?![\w-])/;
const LEADING_CD = /^\s*cd\s+("[^"]*"|'[^']*'|[^\s&;|]+)\s*(?:&&|;)\s*/;
const GIT_C = /\s-C\s*("[^"]*"|'[^']*'|\S+)/g;

// The text of a directory argument when it is a literal, else null.
function literalDir(arg: string): string | null {
  const text = /^(["'])(.*)\1$/s.exec(arg)?.[2] ?? arg;
  return /[$`\\*?~]/.test(text) ? null : text;
}

// The directory where the commit command runs: the cwd, moved by simple
// leading `cd <dir> &&` words and by `git -C <dir>`. null when a directory is
// not a literal.
export function repoDirOf(command: string, cwd: string): string | null {
  let dir = cwd;
  let rest = command;
  for (let m = LEADING_CD.exec(rest); m; m = LEADING_CD.exec(rest)) {
    const arg = literalDir(m[1]);
    if (arg === null) return null;
    dir = path.resolve(dir, arg);
    rest = rest.slice(m[0].length);
  }
  const segment = GIT_COMMIT.exec(rest)?.[0];
  if (segment === undefined) return null;
  for (const m of segment.matchAll(GIT_C)) {
    const arg = literalDir(m[1]);
    if (arg === null) return null;
    dir = path.resolve(dir, arg);
  }
  return dir;
}

// ------------------------------------------------------------------------ git

const GIT_TIMEOUT_MS = 5000;

// The output of a git command, or null when it fails for any reason (no git,
// a bad dir, not a repo, a timeout, an unborn HEAD). The guard fails open, so
// the callers treat null as "no check".
function git(args: string[], cwd: string, signal?: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        "git",
        args,
        { cwd, timeout: GIT_TIMEOUT_MS, signal, encoding: "utf8", maxBuffer: 1 << 20 },
        (err, stdout) => resolve(err ? null : stdout),
      );
    } catch {
      resolve(null);
    }
  });
}

const headOf = async (cwd: string, signal?: AbortSignal) =>
  (await git(["rev-parse", "--verify", "-q", "HEAD"], cwd, signal))?.trim() || null;

// ------------------------------------------------------------------ extension

interface Pending {
  repoDir: string;
  preHead: string | null;
}

export const MAX_PENDING = 64;
const REGISTERED = Symbol.for("agent-roles.commit-guard.registered");

export default function (pi: ExtensionAPI) {
  // The loader can find this file twice (-e and a global link): one copy only.
  if ((globalThis as any)[REGISTERED]) return;
  (globalThis as any)[REGISTERED] = true;

  // Commits that run now, by tool call id. A blocked call never gets a
  // tool_result, so agent_end and session_shutdown clear what is left.
  const pending = new Map<string, Pending>();
  const remember = (id: string, p: Pending) => {
    if (pending.size >= MAX_PENDING) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
    pending.set(id, p);
  };

  pi.on("tool_call", async (event: any, ctx: any) => {
    try {
      if (event?.toolName !== "bash") return undefined;
      const command = event.input?.command;
      if (typeof command !== "string" || !GIT_COMMIT.test(command)) return undefined;
      const reasons = blockReasons(command);
      if (reasons.length > 0) {
        return {
          block: true,
          reason: `commit-guard blocked this commit command:\n${reasons.map((r) => `- ${r}`).join("\n")}\nChange the message and run the commit again.`,
        };
      }
      const repoDir = repoDirOf(command, ctx?.cwd || process.cwd());
      if (repoDir === null || typeof event.toolCallId !== "string") return undefined;
      remember(event.toolCallId, { repoDir, preHead: await headOf(repoDir, ctx?.signal) });
      return undefined;
    } catch {
      return undefined;
    }
  });

  pi.on("tool_result", async (event: any, ctx: any) => {
    try {
      const entry = pending.get(event?.toolCallId);
      if (!entry) return undefined;
      pending.delete(event.toolCallId);
      if (event.isError) return undefined;
      const head = await headOf(entry.repoDir, ctx?.signal);
      if (head === null || head === entry.preHead) return undefined;
      const message = await git(["log", "-1", "--format=%B", head], entry.repoDir, ctx?.signal);
      if (message === null) return undefined;
      const history = await git(["log", "--no-merges", "-n", "20", "--format=%s", `${head}^1`], entry.repoDir, ctx?.signal);
      const conventional = isConventionalHistory((history ?? "").split("\n").filter(Boolean));
      const violations = checkCommitMessage(message, { conventional });
      if (violations.length === 0) return undefined;
      const note = [
        "commit-guard: the commit that was just made has message problems:",
        ...violations.map((v) => `- ${v}`),
        "Fix the message with `git commit --amend` before any push.",
      ].join("\n");
      return { content: [...(event.content ?? []), { type: "text", text: note }] };
    } catch {
      return undefined;
    }
  });

  pi.on("agent_end", async () => {
    pending.clear();
  });

  pi.on("session_shutdown", async () => {
    pending.clear();
    // A reload loads this file again in the same process: let it register.
    (globalThis as any)[REGISTERED] = false;
  });
}
