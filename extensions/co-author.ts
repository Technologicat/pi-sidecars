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
 * WHAT IT DOES  (rewritten 2026-12-04; the rewrite is mostly deletions)
 * It appends
 *
 *     --trailer "Co-Authored-By: Qwen 3.8 Flash Next <noreply@localhost>"
 *
 * to the `git commit` invocation in a bash command, and lets **git** place the trailer.
 *
 * It used to find the message text and insert the trailer block into it — inside the quotes of the
 * last `-m`, or before a heredoc's terminator, after a blank line so the trailer block stayed a
 * trailer block. That worked, and to work it needed a quote scanner, a shell-data mask, a positional
 * rule for which heredoc belonged to which commit, and a corpus proving the patched string still
 * parses. It also left entire message sources unattributed, because there is no message text in the
 * command to edit: `-F FILE`, `--amend --no-edit`, an editor. pi-xray `6525745` is one of those
 * commits, and finding it is what prompted this change.
 *
 * `git commit --trailer` (git ≥ 2.22; the fleet is on 2.34.1) hands the job to `interpret-trailers`,
 * which does the part we hand-rolled — the blank line, the position below the existing trailers — and
 * **does not duplicate** a trailer that is already present. Verified on 2026-12-04 rather than
 * assumed, because a naive dedup check is exactly where a double stamp would hide. So coverage went
 * from "the message shapes we recognized" to "every way git can be told to commit", and the parser
 * went with it. The remaining work here is the part git cannot do for us: knowing which command is a
 * commit, and where its arguments end.
 *
 * WHAT STILL HAS TO BE DONE HERE
 * - **"Is this a commit?" is answered on masked text.** Quoted bodies, heredoc bodies and `#`
 *   comments are blanked first, so prose *about* committing cannot fire it. The mask is not
 *   ornament: before it existed, a `python3 - <<'PY'` payload whose *string* said "never commit it"
 *   got a trailer injected into someone's Python script.
 * - **The subcommand, not the word.** `commit` must be git's first non-option token, so `git merge
 *   --no-commit`, `git commit-tree` and `git log --grep=commit` are left alone. The earlier loose match
 *   injected `--trailer` into a real `git merge --no-commit --no-ff`, which is not a missing stamp but a
 *   command that fails — `merge` has no `--trailer`, on any git version.
 * - **"Which invocation?"** The last `git … commit` in code. The flag goes at the end of *that*
 *   invocation's argument list, not at the end of the shell line: the scan stops at an unquoted `&&`,
 *   `||`, `;`, `|`, `&`, `<<`, or a real newline. `git commit -m x && git push` must not turn into
 *   `git commit -m x && git push --trailer …`.
 * - **Idempotence at the command level.** If that invocation already passes a `--trailer` naming
 *   `Co-Authored-By`, nothing is added. (A trailer in the *message* is git's business — it dedups.)
 *
 * KNOWN LIMITS (deliberate, not oversights)
 * - Masking is approximate: an unquoted `#` masks the rest of its line, so a commit token written
 *   after one is missed. The error direction is chosen on purpose — masking can only *lose* a stamp,
 *   never invent one, and a missing trailer is cosmetic while injected text in someone's unrelated
 *   command is corruption of their program.
 * - `git commit -c` / an interactive editor: `--trailer` applies after the message is edited, so this
 *   should stamp; untested because an interactive editor cannot be driven from here. The failure mode
 *   is a missing trailer, never a broken command.
 * - Chained commits in one command: only the last invocation is stamped, as before.
 * - Requires git ≥ 2.22. On an older git the commit *fails loudly* with an unknown-option error,
 *   which is the acceptable direction: visible, and impossible to mistake for "committed, uncredited".
 * - Requires a pi restart to load (extensions are read at startup).
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** Placeholder written where a newline lives *inside data* (a quoted body, a heredoc body).
 *
 *  Blanking those to spaces would be wrong in the one place where it matters: `git commit -m "subject
 *  <newline>body"` is a two-line message, and if its interior newline survived into the mask, the
 *  "where do this invocation's arguments end" scan would stop at it and try to insert the flag in the
 *  middle of someone's quoted message. A distinct one-character filler keeps the width — so a mask
 *  index is still an index into the command — while leaving only real line breaks in the mask. */
const DATA_NEWLINE = "\u0001";

/** Copy of `cmd` with everything the shell treats as data rather than code replaced: quoted string
 *  bodies and heredoc bodies (terminator line included) blanked, `#` comments blanked, and newlines
 *  inside data turned into `DATA_NEWLINE`. Width is preserved, so an index into the mask is an index
 *  into the original — which is the point: the trigger test and the argument-scan must not see prose,
 *  but both need real offsets.
 *
 *  A scanner, not a parser: `$'...'`, nesting inside `$( )`, and `#` only at a word boundary are not
 *  modelled. Every approximation errs toward masking more, which can only skip a stamp. */
export function maskData(cmd: string): string {
  const out = cmd.split("");
  const blank = (from: number, to: number) => {
    for (let i = Math.max(from, 0); i < Math.min(to, out.length); i++) {
      out[i] = out[i] === "\n" ? DATA_NEWLINE : " ";
    }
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
/** git options that may sit *before* the subcommand and consume a separate value token. Anything else
 *  beginning with `-` is assumed valueless. A wrong guess in this direction costs a missing stamp; the
 *  opposite guess would consume the subcommand and cost a missing stamp too — which is the only failure
 *  mode this file permits, as opposed to the one `commitTokens` used to have. */
const GIT_OPT_WITH_VALUE = new Set([
  "-C", "-c", "--exec-path", "--git-dir", "--html-dir", "--work-tree", "--namespace", "--config-env",
]);

/**
 * Is the `git` starting at `gitIdx` invoked as `git commit`?
 *
 * The subcommand is git's first non-option token, so that is what this decides on — scanning past global
 * options (with their arity) up to it. It is deliberately not a search for the word `commit`.
 *
 * The looser form this replaces, /\bgit\b[^\n;|&]*\bcommit\b/, treated "this command mentions commit" as
 * "this command is a commit". It is not the same predicate, and `-` is a non-word character, so
 * `\bcommit\b` fits inside `--no-commit`: `git merge --no-commit --no-ff other` matched, and the flag
 * landed on a `git merge` that has no `--trailer` at all. `git commit-tree` and `git log --grep=commit`
 * matched for the same reason. The merge case is the one that bites: not a missing stamp but
 * `error: unknown option 'trailer'`, and a merge that does not happen. Hit live on 2026-12-04.
 */
function isCommitInvocation(masked: string, gitIdx: number): boolean {
  const re = /\s+([^\s]+)/g;
  re.lastIndex = gitIdx + 3;                       // just past the word `git`
  let prevEnd = re.lastIndex;
  let skipValue = false;
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    // A real newline means this invocation ended; the next token belongs to another command. Quoted
    // newlines are DATA_NEWLINE by now, so they cannot cut here.
    if (masked.slice(prevEnd, m.index).includes("\n")) return false;
    prevEnd = m.index + m[0].length;
    const tok = m[1];
    if (/^[;|&()]/.test(tok)) return false;        // boundary before any subcommand: nothing to stamp
    if (skipValue) { skipValue = false; continue; }
    if (tok === "--help" || tok === "-h") return false;   // `git --help commit` documents, does not commit
    if (GIT_OPT_WITH_VALUE.has(tok)) { skipValue = true; continue; }
    if (tok.startsWith("-")) continue;             // includes the attached-value forms (--git-dir=…)
    return tok === "commit";
  }
  return false;
}

/**
 * Every `git` that is an invocation — a whole token, optionally a path — followed by `commit`.
 *
 * Note what `\bgit\b` would have matched and this does not: the `git` inside `--git-dir=` and inside
 * `.git`. With a permissive subcommand test those became insertion points too, and one
 * `git --git-dir=/r/.git commit -m x` collected three `--trailer` flags — the same class of error one
 * level deeper, which is the lesson worth keeping: a boundary defined by punctuation is a boundary only
 * where the punctuation is not part of the syntax. Hence a token rule: start of line or a command
 * separator, an optional path prefix ending in `/`, then `git`, then whitespace or a separator.
 * `gitk` and `legit` are excluded; `/usr/bin/git commit` still counts, because declining to stamp an
 * absolute path would be a silent coverage loss rather than a safety gain.
 */
export function commitTokens(masked: string): number[] {
  const out: number[] = [];
  const re = /(^|[\s;|&(])(?:[^\s]*\/)?git(?=[\s;|&)]|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    const gitIdx = m.index + m[1].length;
    if (isCommitInvocation(masked, gitIdx)) out.push(gitIdx);
  }
  return out;
}

/** The last one — kept as its own name because the trigger question ("is this a commit at all?")
 *  and the patching question ("which commits need a stamp?") are different, and collapsing them is
 *  exactly the defect described in `patchCommitCommand`. */
export function commitToken(masked: string): number {
  // The character class is the whole trick: `git` and `commit` must be in the SAME command, with no
  // separator between them. `git add -A && git commit -m x` otherwise matches from the first `git`,
  // and the returned index then belongs to `git add` — so the flag lands there, and `git add` has no
  // --trailer. Excluding ; | & (and newlines) makes the match start at the git that owns the commit.
  return commitTokens(masked).at(-1) ?? -1;
}

/**
 * Where this commit invocation's arguments end — the index to insert at, on masked text.
 *
 * Scanning forward from the `git` token, the invocation stops at the first command separator
 * (`&&`, `||`, `;`, `|`, `&`), at a heredoc redirect (`<<`: its body is data, and an option after it
 * would read as body text to a human even where git accepts it), or at a real newline. Newlines that
 * came from inside quoted data are `DATA_NEWLINE` by now and therefore cannot cut the scan — which is
 * the whole reason that placeholder exists.
 */
export function argEnd(masked: string, from: number): number {
  const lineEnd = (() => {
    const nl = masked.indexOf("\n", from);
    return nl < 0 ? masked.length : nl;
  })();
  // `)` and `>` are boundaries too, and the subshell one is not academic: `(git commit -m x)` would
  // otherwise get the flag appended *after* the closing paren, where it belongs to no git at all.
  const re = /&&|\|\||[;|&)>]|<</g;
  // Search the slice, do NOT also set lastIndex: the slice already starts at `from`, so setting
  // lastIndex=from on top of it skips `from` characters *into the slice* — which for any command
  // where the commit sits far from the start means "no separator found", and the flag lands at the
  // end of the line. That is the bug this comment marks: it shipped, and it stamped nothing, because
  // every test up to then wrote `git commit …` at index 0, where the two offsets coincide.
  const m = re.exec(masked.slice(from, lineEnd));
  return m ? redirectStart(masked, from + m.index) : lineEnd;
}

/** Back up over the file-descriptor digits that belong to a redirection operator at `at`.
 *
 *  `>` is a boundary (an argument list ends where its redirect begins) but the *digits in front of it*
 *  belong to the redirect, not to the arguments: bash attaches a digits-only word to a following
 *  redirection operator as its fd. Returning the operator's own index therefore inserts between them,
 *  and `git commit -m x 2>&1` becomes
 *
 *      git commit -m x 2 --trailer "Co-Authored-By: ..." >&1
 *
 *  which is not a missing stamp but a broken command: git receives a positional argument `2` and dies
 *  with "pathspec '2' did not match". Found live, exactly that way, on a `… 2>&1 | tail -1` — the most
 *  ordinary redirect there is, and the reason this file's corpus now contains one of every shape.
 *
 *  The `prev` test is bash's rule rather than a guess: the digits count as an fd only as their own word,
 *  so `commit -m x2>f` keeps `x2` with the argument and the insert stays where it was.
 */
export function redirectStart(masked: string, at: number): number {
  const c = masked[at];
  // The operators that can carry an fd: >, >>, <, <<, <>, >|, &>, and their >& / <& forms.
  if (!((c === ">" || c === "<") || (c === "&" && masked[at + 1] === ">"))) return at;
  let i = at;
  while (i > 0 && /[0-9]/.test(masked[i - 1])) i--;
  const prev = i > 0 ? masked[i - 1] : " ";
  return /[\s;|&()<>]/.test(prev) ? i : at;
}

/** Does this invocation already carry a `--trailer` naming Co-Authored-By? Approximate by design: the
 *  span is one command's arguments, and the only consequence of a false positive is that we add
 *  nothing while git's own dedup handles the message. */
function hasCoAuthorTrailer(cmd: string, from: number, to: number): boolean {
  return /--trailer[^\n]*Co-Authored-By/i.test(cmd.slice(from, to));
}

/**
 * The whole job, kept pure so it is testable without a running pi.
 * Returns the patched command, or null when there is nothing to do.
 */
export function patchCommitCommand(cmd: string, modelName: string): string | null {
  const mask = maskData(cmd);
  const spots = commitTokens(mask);
  if (spots.length === 0) return null;     // not a commit — or prose about one, which is the same thing
  const flag = `--trailer "Co-Authored-By: ${modelName} <${TRAILER_EMAIL}>"`;
  let out = cmd;

  // Right-to-left, so every still-unpatched offset refers to text that has not moved. Spans are
  // disjoint by construction: two `git … commit` matches in one command are separated by a `&&`, `;`
  // or newline (the class in commitTokens excludes them), and prose mentions are masked away.
  for (const at of spots.slice().reverse()) {
    const end = argEnd(mask, at);
    if (hasCoAuthorTrailer(cmd, at, end)) continue;
    const before = out.slice(0, end);
    const after = out.slice(end);          // starts at the same original byte: inserts so far are all later
    const lead = /[\s(]$/.test(before) || before.length === 0 ? "" : " ";
    const tail = after.length === 0 || /^[\s)]/.test(after) ? "" : " ";
    out = before + lead + flag + tail + after;
  }
  return out === cmd ? null : out;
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

   Run with `node ~/.pi/agent/extensions/co-author.ts`.

   Two layers, because the two failure modes are different:

   1. **Placement.** The flag must land inside the commit invocation and nowhere else. Checked against
      expected strings, and every patched command is handed to `bash -n` — the real hazard of a string
      edit is producing something that no longer parses.
   2. **Outcome.** The trailer must actually reach the commit, in exactly one copy. Checked by running
      the patched command with bash in a scratch repo and reading `git log`. This is the layer that the
      old design could not have: it asserted what the *text* looked like, and a message shape it did
      not recognize simply went unattributed, quietly, until someone looked at a commit (`-F`, pi-xray
      6525745) and found no author in it. Text-level tests cannot see a missing stamp.

   Keep the pi import type-only so this file stays runnable without resolving pi's package.

   `bash` and `git` are probed, not assumed. On a Windows box without Git Bash the placement cases
   still run — they are the ones that matter to the patcher — and the two layers that shell out report
   a skip rather than crashing the run, because a test suite that dies on a missing binary gets
   deleted rather than fixed.
   -------------------------------------------------------------------------------- */

function have(cmd: string): boolean {
  try { execFileSync(cmd, ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}
const HAVE_BASH = have("bash");
const HAVE_GIT = have("git");

/** A scratch repo with one commit staged for action; caller runs commands with cwd = repo. */
function scratchRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "co-author-test-"));
  const g = (args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  g(["init", "-q", "."]);
  g(["config", "user.email", "tester@example.invalid"]);
  g(["config", "user.name", "Tester"]);
  writeFileSync(join(repo, "f.txt"), "content\n");
  g(["add", "f.txt"]);
  return repo;
}

/** Run a command in the scratch repo and report how many Co-Authored-By trailers the new HEAD has. */
function trailersAfter(repo: string, command: string): { count: number; err: string } {
  try {
    execFileSync("bash", ["-c", command], { cwd: repo, stdio: "pipe", env: process.env });
  } catch (e: any) {
    return { count: -1, err: String(e?.stderr ?? e?.message ?? e).slice(0, 200) };
  }
  const body = execFileSync("git", ["-C", repo, "log", "-1", "--format=%B"], { encoding: "utf8" });
  return { count: (body.match(/Co-Authored-By:/g) ?? []).length, err: "" };
}

/** Trailers across EVERY commit in the repo — the multi-commit case needs more than a HEAD check. */
function trailersInRepo(repo: string): number {
  const body = execFileSync("git", ["-C", repo, "log", "--format=%B"], { encoding: "utf8" });
  return (body.match(/Co-Authored-By:/g) ?? []).length;
}

function selfTest(): number {
  const M = "Test Model 1.0";
  const T = `--trailer "Co-Authored-By: ${M} <${TRAILER_EMAIL}>"`;
  const cases: [string, string, string | null][] = [
    // --- placement: the flag joins the commit's own argument list ---
    ["-m", `git commit -m "Fix the thing"`, `git commit -m "Fix the thing" ${T}`],
    ["single-quoted -m", `git commit -m 'Fix it'`, `git commit -m 'Fix it' ${T}`],
    ["message spanning lines", `git commit -m "subject\n\nbody"`, `git commit -m "subject\n\nbody" ${T}`],
    ["-q before -m", `git commit -q -m "x"`, `git commit -q -m "x" ${T}`],
    ["git -C path commit", `git -C /tmp/repo commit -m "x"`, `git -C /tmp/repo commit -m "x" ${T}`],
    ["-F file: the shape that used to be missed", `git commit -F msg.txt`, `git commit -F msg.txt ${T}`],
    ["--amend --no-edit: also new", `git commit --amend --no-edit`, `git commit --amend --no-edit ${T}`],
    ["editor commit, no message at all", `git commit`, `git commit ${T}`],
    ["heredoc: flag goes BEFORE the redirect", `git commit -q -F - <<'MSG'\nsubj\nMSG\n`,
      `git commit -q -F - ${T} <<'MSG'\nsubj\nMSG\n`],
    ["chained: stop before &&", `git commit -m "x" && git push`, `git commit -m "x" ${T} && git push`],
    ["chained: only the last commit", `npm test && git commit -m "x"`, `npm test && git commit -m "x" ${T}`],
    ["pipeline after commit", `git commit -m x | cat`, `git commit -m x ${T} | cat`],
    ["subshell: flag stays inside", `(git commit -m x)`, `(git commit -m x ${T})`],
    ["redirect after commit", `git commit -m x > /dev/null`, `git commit -m x ${T} > /dev/null`],
    // --- non-triggers: prose about committing is data, not code ---
    ["heredoc prose about git commit", `python3 - <<'PY'\ns = "never commit it"\nprint(s)\nPY\n`, null],
    ["quoted prose", `grep -n "do not commit" README.md`, null],
    ["comment mentioning it", `ls # before you git commit something\n`, null],
    // The false positives of the old "mentions commit" match. Each is a command that must be handed to
    // git exactly as typed, because a `--trailer` on any of them is an error exit rather than a no-op.
    ["merge --no-commit is not a commit", `git merge --no-commit --no-ff other`, null],
    ["commit-tree is not `commit`", `git commit-tree HEAD^{tree} -m x`, null],
    ["--grep=commit is a search, not a commit", `git log --grep=commit --oneline`, null],
    ["--help commit documents, does not commit", `git --help commit`, null],
    ["rebase is not a commit", `git rebase -i HEAD~2`, null],
    // Global options before the subcommand still count as commits — the arity table exists so these do
    // not regress into "no stamp" while the false positives above are being closed.
    ["global -c before commit", `git -c user.name=x commit -m "x"`, `git -c user.name=x commit -m "x" ${T}`],
    ["--git-dir= attached-value form", `git --git-dir=/r/.git commit -m "x"`, `git --git-dir=/r/.git commit -m "x" ${T}`],
    ["-C and -c together", `git -C /r -c user.email=a@b commit -q -m "x"`, `git -C /r -c user.email=a@b commit -q -m "x" ${T}`],
    ["chained: the merge is skipped, the commit is stamped", `git merge --no-commit other && git commit -m "x"`,
      `git merge --no-commit other && git commit -m "x" ${T}`],
    ["absolute git path still counts", `/usr/bin/git commit -m "x"`, `/usr/bin/git commit -m "x" ${T}`],
    ["gitk and legit are not git", `gitk --repo . && legit commit -m x`, null],
    ["not a commit", `git push origin main`, null],
    ["earlier -m is not this commit's", `grep -m 1 "git commit" f && git commit -m "real"`,
      `grep -m 1 "git commit" f && git commit -m "real" ${T}`],
    // --- idempotence at the command level ---
    ["already passes --trailer", `git commit -m x --trailer "Co-Authored-By: Someone <a@b>"`, null],
    ["a different --trailer is not ours", `git commit -m x --trailer "Task: 42"`,
      `git commit -m x --trailer "Task: 42" ${T}`],

    // The regression, and the class of shape real agent commands have: the commit is nowhere near
    // index 0 — it follows a `cd`, a heredoc payload, and a quoted message with newlines in it. The
    // argEnd offset bug survived 26 cases precisely because none of them looked like this.
    ["commit after a long payload", `cd /tmp/very/long/path/to/a/repository && python3 - <<'PY'
print("a line")
print("another line")
PY
git add -A && git commit -q -m "subject

body text spanning lines" && timeout 60 git push -q origin main && echo "PUSHED"
`,
      `cd /tmp/very/long/path/to/a/repository && python3 - <<'PY'
print("a line")
print("another line")
PY
git add -A && git commit -q -m "subject

body text spanning lines" ${T} && timeout 60 git push -q origin main && echo "PUSHED"
`],
    ["commit after a long single-quoted payload", `echo "${'x'.repeat(400)}" && git commit -m y`,
      `echo "${"x".repeat(400)}" && git commit -m y ${T}`],
    // Redirects, and specifically the fd digit in front of the operator. `>` ends an argument list, so
    // it is a boundary — but `2` belongs to `>&1`, and inserting between them hands git a positional
    // argument: "pathspec '2' did not match". The live failure verbatim, kept because this redirect is
    // the most ordinary one there is and not one earlier case had any.
    ["2>&1 keeps its fd", `git commit -m x 2>&1`, `git commit -m x ${T} 2>&1`],
    ["2>&1 into a pipe", `git commit -m x 2>&1 | tail -1`, `git commit -m x ${T} 2>&1 | tail -1`],
    ["1>&2 keeps its fd", `git commit -m x 1>&2`, `git commit -m x ${T} 1>&2`],
    ["bash &> form", `git commit -m x &>/dev/null`, `git commit -m x ${T} &>/dev/null`],
    ["stdout and stderr, fd on the second", `git commit -m x > /tmp/o 2>&1`, `git commit -m x ${T} > /tmp/o 2>&1`],
    ["append, both streams, then another command", `git commit -m x >> log 2>&1 && git tag v1`, `git commit -m x ${T} >> log 2>&1 && git tag v1`],
    // Digits that are NOT an fd stay with their word — bash's rule is that an fd is a digits-only word.
    ["digits inside an argument are not an fd", `git commit -m x2>f`, `git commit -m x2 ${T} >f`],
    // Several commits in one bash call. Found by accident, while testing something else: a script
    // that seeds a repo, commits, and commits again stamped only the LAST one — the trigger scanned
    // every match and then kept only the last. A silently unstamped commit is the exact failure this
    // whole extension exists to prevent.
    ["two commits, && chained", `git commit -m a && git commit -m b`,
      `git commit -m a ${T} && git commit -m b ${T}`],
    ["two commits, newline separated", `git commit -m a\ngit commit -F m.txt`,
      `git commit -m a ${T}\ngit commit -F m.txt ${T}`],
    ["three, one already stamped", `git commit -m a && git commit -m b --trailer "Co-Authored-By: Other <x@y>" && git commit -m c`,
      `git commit -m a ${T} && git commit -m b --trailer "Co-Authored-By: Other <x@y>" && git commit -m c ${T}`],
    ["heredoc message, then a redirect", `git commit -q -m "$(cat <<'MSG'\nsubject\n\nbody\nMSG\n)" 2>&1 | tail -1`,
      `git commit -q -m "$(cat <<'MSG'\nsubject\n\nbody\nMSG\n)" ${T} 2>&1 | tail -1`],
  ];

  let failed = 0;
  for (const [name, input, wantOut] of cases) {   // `wantOut`, not `want`: the git-level helper below is `want`
    const got = patchCommitCommand(input, M);
    if (got !== wantOut) {
      failed++;
      console.log(`FAIL  ${name}\n  want: ${JSON.stringify(wantOut)}\n  got:  ${JSON.stringify(got)}`);
      continue;
    }
    if (got !== null && HAVE_BASH) {
      try { execFileSync("bash", ["-n", "-c", got], { stdio: "pipe" }); }
      catch { failed++; console.log(`FAIL  ${name}: patched command does not parse\n  ${JSON.stringify(got)}`); continue; }
    }
    console.log(`ok    ${name}`);
  }

  // --- outcome layer: does the trailer actually reach git? ---
  const TAIL = `Co-Authored-By: ${M} <${TRAILER_EMAIL}>`;
  const patch = (c: string) => patchCommitCommand(c, M) ?? c;
  if (!HAVE_BASH || !HAVE_GIT) {
    console.log(`\nSKIP  git outcome layer (${HAVE_BASH ? "" : "bash "}${HAVE_GIT ? "" : "git "}not found) — `
      + "placement cases ran; whether the trailer reaches git is unverified on this machine.");
    console.log(failed === 0 ? `all ${cases.length} placement cases pass` : `${failed} FAILED`);
    return failed === 0 ? 0 : 1;
  }

  // `prepare` writes into the SAME repo the command will run in — a helper that staged a message in a
  // second repository would test nothing and look like it did.
  // `command` may be a function of the repo, for cases whose command has to name the repository it
  // runs in — which is exactly the shape that broke: a `cd`, then staging, then the commit, then more.
  let gitChecks = 0;   // want() counts itself, so the printed total cannot drift from the corpus
  const want = (name: string, command: string | ((repo: string) => string), prepare?: (repo: string) => void, expect = 1) => {
    gitChecks++;
    const repo = scratchRepo();
    prepare?.(repo);
    const r = trailersAfter(repo, patch(typeof command === "function" ? command(repo) : command));
    if (r.count !== expect) {
      failed++;
      console.log(`FAIL  git: ${name}\n  expected ${expect} trailer(s), got ${r.count}  ${r.err}`);
    } else console.log(`ok    git: ${name} (${r.count} trailer)`);
  };

  want("-m reaches git", `git commit -m "subject"`);
  want("-F file reaches git", `git commit -F msg.txt`,
    (repo) => writeFileSync(join(repo, "msg.txt"), "subject\n\nbody\n"));
  want("heredoc reaches git", `git commit -q -F - <<'MSG'\nsubject\nbody\nMSG`);
  want("amend keeps one trailer", `git commit -m "first" && git commit --amend --no-edit`);
  // The check the whole rewrite rests on, run rather than asserted: a message that ALREADY carries
  // the identical trailer must come out with one copy, not two.
  want("no duplicate on a stamped message", `git commit -F m2.txt`,
    (repo) => writeFileSync(join(repo, "m2.txt"), `subject\n\nbody\n\n${TAIL}\n`));
  // The shape that shipped broken: staging, committing and a follow-on command, so the commit is
  // neither the first thing on the line nor the last. Asserted at git level, because that is the
  // only level where "the flag drifted to the end of the line" shows up as a missing author.
  want("cd + add + commit + push + echo", (repo) => `cd ${repo} && git add -A && git commit -q -m "subject" && git status --short && echo DONE`);
  // The command that actually broke a live commit. At this level it is not a subtle placement problem:
  // git exits with "pathspec '2' did not match", makes no commit, and the count comes back 0. The
  // placement corpus could not see that, which is the whole argument for running both layers.
  want("2>&1 does not break the commit", `git commit -m "subject" 2>&1 | tail -1`);
  want("cd + commit, both streams to /dev/null", (repo) =>
    `cd ${repo} && git add -A && git commit -q -m "subject" > /dev/null 2>&1`);
  want("stderr into stdout, message from a file", (repo) => `git commit -F msg.txt 2>&1 | cat`,
    (repo) => writeFileSync(join(repo, "msg.txt"), "subject\n\nbody\n"));
  // Every commit in a multi-commit script must be stamped, not just the one the scanner happened to
  // return. Checked across the log because HEAD alone would pass on the broken behaviour.
  {
    const repo = scratchRepo();
    const cmd = patch(`git commit -q -m "one" && printf 'two\n' > f && git add -A && git commit -q -m "two"`);
    let err = "";
    try { execFileSync("bash", ["-c", cmd], { cwd: repo, stdio: "pipe", env: process.env }); }
    catch (e: any) { err = String(e?.stderr ?? e).slice(0, 160); }
    const n = trailersInRepo(repo);   // scratchRepo's seed commit carries none
    gitChecks++;
    if (n === 2) console.log(`ok    git: both commits stamped (2 trailers)`);
    else { failed++; console.log(`FAIL  git: both commits stamped — expected 2 trailers, got ${n}  ${err}`); }
  }

  console.log(failed === 0 ? `\nall ${cases.length + gitChecks} cases pass (${cases.length} placement, ${gitChecks} git)`:
    `\n${failed} of ${cases.length + gitChecks} FAILED`);
  return failed === 0 ? 0 : 1;
}

const invokedDirectly =
  typeof process !== "undefined" && process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].split("/").pop() || "") &&
  process.argv[1].endsWith("co-author.ts");

if (invokedDirectly) process.exit(selfTest());
