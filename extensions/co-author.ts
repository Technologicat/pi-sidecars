/**
 * co-author.ts — stamp the model that wrote the commit into the commit message.
 *
 * WHY
 * The dotclaude side of this fleet enforces a co-authorship trailer with a `commit-msg` hook that
 * fires when `$CLAUDECODE` is set. That trick does not transfer to pi: pi exports `PI_*` into every
 * shell it spawns, *including* the user's `!` commands, so an env-gated git hook would refuse a
 * human commit exactly as readily as an agent's. The hook also cannot know the model name, which is
 * the part worth recording — the harness is a tool, the model is the author.
 *
 * So this is an extension on the `tool_call` event instead, whose `event.input` is mutable and is
 * read before the command runs. Nothing is installed into git, and a human typing `git commit` in
 * their own terminal is never touched, because no pi event is involved.
 *
 * WHAT IT DOES
 * Appends a trailer block to a `git commit` message, when it can find the message:
 *
 *     Co-Authored-By: Qwen 3.8 Flash Next <noreply@localhost>
 *
 * Recognized message sources: a `-m`/`--message` argument (single- or double-quoted, escapes
 * honored, the **last** one — which is where git puts the body), and a heredoc (`<<MSG`, `<<'MSG'`,
 * `<<-MSG`), into which the trailer is inserted before the terminator, after a blank line so the
 * trailer block stays a trailer block. That separation is git's own convention, and `interpret-
 * trailers` and GitHub both require it: a trailer glued to the last body line is just prose.
 *
 * WHAT COUNTS AS "A COMMIT"
 * Only text the shell would execute. The command is masked before the trigger test - quoted string
 * bodies, heredoc bodies and `#` comments replaced with spaces of the same width, so indices stay
 * valid for the patch step - and the test runs on the mask. Without this, *prose about* committing
 * fires it: a `python3 - <<'PY'` payload containing the line "...`.git/info/exclude` - never commit
 * it" matched `\bgit\b...\bcommit\b`, and a trailer was injected into someone's Python script.
 * Selection is positional as well as textual: the message patched belongs to the *last* `git ... commit`
 * in code, so the `-m` or heredoc must follow that token. The first heredoc anywhere in the command
 * is not it - chained commands have several, and picking by order of appearance is picking by
 * accident.
 *
 * Left alone, deliberately: `--amend --no-edit` and `-F <file>` (no message in the command to
 * patch), a message that already carries any `Co-Authored-By:` trailer (idempotence), and
 * everything that is not a commit.
 *
 * KNOWN LIMITS (deliberate, not oversights)
 * - Masking is approximate: an unquoted `#` masks the rest of its line, so a commit token written
 *   after one is missed. The error direction is chosen on purpose - masking can only *lose* a stamp,
 *   never invent one, and a missing trailer is cosmetic while a trailer injected into an unrelated
 *   payload corrupts someone's program text.
 * - Chained commits in one command (`git commit -m a && git commit -m b`): only the last `-m` is
 *   stamped. Patching several would mean tracking which message belongs to which invocation, and
 *   nobody writes commits that way.
 * - No re-validation is performed by pi after a mutation, so the patch logic stays string-local:
 *   it inserts text inside an existing quoted region or before a heredoc terminator, and never
 *   rewrites the command's structure.
 * - Requires a pi restart to load (extensions are read at startup).
 */

import { execFileSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TRAILER_EMAIL = "noreply@localhost";

/** Find the closing quote of a quoted string that starts at `open` (index of the opening quote).
 *  Backslash escapes count only inside double quotes, matching POSIX shell behavior. Returns the
 *  index of the closing quote, or -1 for an unterminated string (which we then leave alone). */
function closingQuote(cmd: string, open: number): number {
  const q = cmd[open];
  for (let i = open + 1; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "\\" && q === '"') { i++; continue; }
    if (c === q) return i;
  }
  return -1;
}

/** Index of the last `-m` / `--message` flag whose argument is a quoted string at or after `from`.
 *  `from` is the commit token, so a `-m` belonging to an earlier command in the same shell line
 *  cannot be mistaken for this commit's message. Returns -1 when there is none. */
function lastMessageFlag(cmd: string, from: number): number {
  const re = /(?:^|[\s;&(])(-m|--message)[ \t]+(["'])/g;
  let found = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    const quoteAt = m.index + m[0].length - 1;
    if (quoteAt >= from && closingQuote(cmd, quoteAt) > 0) found = quoteAt;
  }
  return found;
}

/** Copy of `cmd` with everything the shell treats as data rather than code replaced by spaces:
 *  quoted string bodies, heredoc bodies (terminator line included) and `#` comments. Width is
 *  preserved, so an index into the mask is an index into the original - which is the point: the
 *  trigger test must not see prose, but the patch step still needs real offsets.
 *
 *  A scanner, not a parser: `$'...'`, nesting inside `$( )`, and `#` only at a word boundary are
 *  not modelled. Every approximation errs toward masking more, which can only skip a stamp. */
function maskData(cmd: string): string {
  const out = cmd.split("");
  const blank = (from: number, to: number) => {
    for (let i = Math.max(from, 0); i < Math.min(to, out.length); i++) if (out[i] !== "\n") out[i] = " ";
  };
  const HD = /^<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z_0-9]*)\1/;
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'" || c === '"') {
      const end = closingQuote(cmd, i);
      if (end < 0) { blank(i + 1, cmd.length); break; }
      blank(i + 1, end);
      i = end + 1;
      continue;
    }
    if (c === "#") {
      const nl = cmd.indexOf("\n", i);
      blank(i, nl < 0 ? cmd.length : nl);
      i = nl < 0 ? cmd.length : nl;
      continue;
    }
    const hd = HD.exec(cmd.slice(i));
    if (hd) {
      const openEnd = i + hd[0].length;
      const close = new RegExp(`\\n([ \t]*)${hd[2]}[ \t]*(\\n|$)`).exec(cmd.slice(openEnd));
      if (close) {
        const bodyStart = cmd.indexOf("\n", openEnd) + 1; // the redirect's own line stays visible
        blank(bodyStart, openEnd + close.index + close[0].length);
        i = openEnd + close.index + close[0].length;
        continue;
      }
    }
    i++;
  }
  return out.join("");
}

/** Position of the last `git ... commit` in executable code (pass the mask), or -1. */
function commitToken(masked: string): number {
  const re = /\bgit\b[^\n]*\bcommit\b/g;
  let found = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) found = m.index;
  return found;
}

/** Locate a heredoc terminator that sits on its own line after the body, for the first heredoc
 *  opened at or after `from` - the commit's own stdin, not an earlier command's. */
function heredocInsertPoint(cmd: string, from: number): { index: number; eol: string } | null {
  const HD = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z_0-9]*)\1/g;
  HD.lastIndex = from;
  const open = HD.exec(cmd);
  if (!open) return null;
  const term = open[2];
  // Terminator: own line, optional leading tabs (<<- strips tabs), optional trailing space.
  const close = new RegExp(`\\n([ \\t]*)${term}[ \\t]*(\\n|$)`).exec(cmd.slice(open.index + open[0].length));
  if (!close) return null;
  const abs = open.index + open[0].length + close.index + 1; // just after the "\n"
  return { index: abs, eol: "" };
}

/**
 * The whole job, kept pure so it is testable without a running pi.
 * Returns the (possibly patched) command, or null when there is nothing to do.
 */
export function patchCommitCommand(cmd: string, modelName: string): string | null {
  // Trigger on code only: a heredoc body that happens to discuss git commit is data, and so is any
  // quoted message. Masking is what keeps this out of programs it was never aimed at.
  const at = commitToken(maskData(cmd));
  if (at < 0) return null;
  if (/Co-Authored-By:/i.test(cmd)) return null;

  const trailer = `Co-Authored-By: ${modelName} <${TRAILER_EMAIL}>`;

  // 1. A -m argument of *this* commit. Append inside its quotes, after a blank line so the trailer
  //    block is separated from the body.
  const msg = lastMessageFlag(cmd, at);
  if (msg >= 0) {
    const end = closingQuote(cmd, msg);
    const body = cmd.slice(msg + 1, end);
    const sep = body.length === 0 || body.endsWith("\n") ? "" : "\n\n";
    return cmd.slice(0, end) + sep + trailer + cmd.slice(end);
  }

  // 2. The commit's heredoc: insert before its terminator with exactly one blank line between the
  //    body and the trailer. Without that blank line git reads the trailer as the tail of the last
  //    paragraph and GitHub renders nothing - which is how six commits shipped this session.
  const hd = heredocInsertPoint(cmd, at);
  if (hd) {
    const before = cmd.slice(0, hd.index);
    const after = cmd.slice(hd.index);
    const sep = /\n[ \t]*\n$/.test(before) ? "" : /\n$/.test(before) ? "\n" : "\n\n";
    return before + sep + trailer + "\n" + after;
  }

  // 3. -F <file>, --amend --no-edit, an editor session: no message to patch. Leave it.
  return null;
}

/** Human-readable names for the models this fleet runs.
 *
 *  pi carries no display name for a model declared in `models.json` — the record has `id`, and for
 *  a custom provider the id is the *alias* the endpoint is served under (`flash-next`), which names
 *  the slot rather than the thing in it. The commit trailer wants the thing: the author is the
 *  model, not the label on the LAN port. So the alias gets translated here, one line per model, and
 *  anything unknown falls through to whatever pi reports. */
const MODEL_NAMES: Record<string, string> = {
  "gufo/flash-next": "Qwen 3.8 Flash Next",
  "strata/qwen3.8-flash-next-iq3_s": "Qwen 3.8 Flash Next (IQ3_S)",
  "lmstudio/qwen3.8-27b@q4_k_xl": "Qwen 3.8 27B (Q4_K_XL)",
};

/** Best display name for the model that is writing right now. */
function modelNameFor(ctx: any): string {
  const m = ctx?.model;
  const key = m?.provider && m?.id ? `${m.provider}/${m.id}` : "";
  if (MODEL_NAMES[key]) return MODEL_NAMES[key];
  const named = MODEL_NAMES[m?.id];
  if (named) return named;
  const name = m?.name || m?.id;
  if (typeof name === "string" && name.trim()) return name.trim();
  const fromEnv = process.env.PI_MODEL;
  return fromEnv && fromEnv.trim() ? fromEnv.trim() : "AI assistant";
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event: any, ctx: any) => {
    if (event.toolName !== "bash") return;
    const input = event.input as { command?: string };
    if (typeof input?.command !== "string") return;

    const patched = patchCommitCommand(input.command, modelNameFor(ctx));
    if (patched !== null) input.command = patched;
  });
}

/* ---------- self-test -----------------------------------------------------------

   Run with `node ~/.pi/agent/extensions/co-author.ts`. Extensions cannot be exercised inside the
   session that is writing them (pi loads them at startup), so the logic is tested here instead of
   live — and each patched command is handed to `bash -n` afterwards, because the real failure mode
   of a string patch is producing something that no longer parses. Keep the file type-only-imported
   so this stays runnable without resolving pi's package.
   -------------------------------------------------------------------------------- */

function selfTest(): number {
  const M = "Test Model 1.0";
  const T = `Co-Authored-By: ${M} <${TRAILER_EMAIL}>`;
  const cases: [string, string, string | null][] = [
    ["plain -m", `git commit -m "Fix the thing"`, `git commit -m "Fix the thing\n\n${T}"`],
    ["single-quoted -m", `git commit -m 'Fix it'`, `git commit -m 'Fix it\n\n${T}'`],
    ["escaped quotes inside", `git commit -m "say \\"hi\\""`, `git commit -m "say \\"hi\\"\n\n${T}"`],
    ["two -m: stamp the last", `git commit -m "Title" -m "Body"`,
      `git commit -m "Title" -m "Body\n\n${T}"`],
    ["heredoc -F -", `git commit -q -F - <<'MSG'\nsubject line\nbody\nMSG\n`,
      `git commit -q -F - <<'MSG'\nsubject line\nbody\n\n${T}\nMSG\n`],
    ["heredoc already ends blank", `git commit -q -F - <<'MSG'\nbody\n\nMSG\n`,
      `git commit -q -F - <<'MSG'\nbody\n\n${T}\nMSG\n`],
    // The regression that started this: prose about committing, inside a heredoc, in a command that
    // never commits anything. Data must not trigger the patcher.
    ["heredoc prose about git commit", `python3 - <<'PY'\ns = "excluded via .git/info/exclude - never commit it"\nprint(s)\nPY\n`, null],
    ["quoted prose about git commit", `grep -n "do not commit" README.md`, null],
    ["comment mentioning git commit", `ls # before you git commit something\n`, null],
    // Positional selection: two heredocs in one command, and only the commit's own gets stamped.
    ["payload heredoc, then commit", `python3 - <<'PY'\nprint(1)\nPY\ngit commit -q -F - <<'MSG'\nsubj\nMSG\n`,
      `python3 - <<'PY'\nprint(1)\nPY\ngit commit -q -F - <<'MSG'\nsubj\n\n${T}\nMSG\n`],
    ["empty -m gets no blank line", `git commit -m ""`, `git commit -m "${T}"`],
    ["already stamped", `git commit -m "x\n\nCo-Authored-By: Someone <a@b>"`, null],
    ["not a commit", `git push origin main`, null],
    ["amend --no-edit", `git commit --amend --no-edit`, null],
    ["-F file", `git commit -F msg.txt`, null],
    ["git -C path commit", `git -C /tmp/repo commit -m "x"`, `git -C /tmp/repo commit -m "x\n\n${T}"`],
    ["chained after a check", `npm test && git commit -m "x"`, `npm test && git commit -m "x\n\n${T}"`],
    ["earlier -m is not this commit's", `grep -m 1 "git commit" f && git commit -m "real"`,
      `grep -m 1 "git commit" f && git commit -m "real\n\n${T}"`],
  ];

  let failed = 0;
  for (const [name, input, want] of cases) {
    const got = patchCommitCommand(input, M);
    if (got !== want) {
      failed++;
      console.log(`FAIL  ${name}\n  want: ${JSON.stringify(want)}\n  got:  ${JSON.stringify(got)}`);
      continue;
    }
    // A patch that breaks the shell parse is worse than no patch. Only check what we changed.
    if (got !== null) {
      try {
        execFileSync("bash", ["-n", "-c", got], { stdio: "pipe" });
      } catch {
        failed++;
        console.log(`FAIL  ${name}: patched command does not parse\n  ${JSON.stringify(got)}`);
        continue;
      }
      // And confirm git would actually see the trailer on the last -m / heredoc body.
      if (!got.includes(T)) { failed++; console.log(`FAIL  ${name}: trailer missing`); continue; }
    }
    console.log(`ok    ${name}`);
  }
  console.log(failed === 0 ? `\nall ${cases.length} cases pass` : `\n${failed}/${cases.length} FAILED`);
  return failed === 0 ? 0 : 1;
}

const invokedDirectly =
  typeof process !== "undefined" && process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].split("/").pop() || "") &&
  process.argv[1].endsWith("co-author.ts");

if (invokedDirectly) process.exit(selfTest());
