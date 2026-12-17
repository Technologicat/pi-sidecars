# pi-sidecars — small pi extensions, in version control

Personal [pi](https://pi.dev) extensions: the ones that change how pi behaves for *me*, and are too
small and too opinionated to be a project of their own. Not a fork of anything, not a package — pi
loads extension files straight from `~/.pi/agent/extensions/`, so installing one is a symlink.

For my stance on AI contributions, see the [collaboration guidelines](https://github.com/Technologicat/substrate-independent/blob/main/collaboration.md).

## Runtime

These extensions load inside pi, so pi's floor is theirs: **Node ≥ 22.19** (`engines.node` in pi 1.8.0). The self-tests also need Node's unflagged TypeScript type stripping to run a `.ts` file directly, which every CI leg exercises — the floor is demonstrated on Linux, macOS and Windows rather than asserted from a changelog.

## Why this repo exists

`~/.pi/agent/` is hand-synced between machines for `{AGENTS.md, mcp.json, models.json}`, and
[pi-xray](https://github.com/Technologicat/pi-xray) covers the session-forensics tools (`pi-ctx`,
`pi-salvage`, `pi-transcript`, plus its own `ext/ctx.ts`). Extensions were the gap: real code that
changes over time, living on exactly one machine with no history. Which is how a bug fixed here on
2026-12-03 would have stayed fixed here, and nowhere else.

Split from pi-xray rather than added to it because pi-xray is a toolkit with a shared reading core —
CLIs that parse session files — while these are harness behavior with no shared code and no CLI. One
repo per reason to change.

## Install

```sh
git clone git@github.com:Technologicat/pi-sidecars.git ~/Documents/koodit/pi-sidecars
~/Documents/koodit/pi-sidecars/install.sh
```

Or let `fleet-pull` fetch it (it is in that table), then run `install.sh`.

`install.sh` links every `extensions/*.ts` into `~/.pi/agent/extensions/` and seeds
`config/*.example` into `$XDG_CONFIG_HOME/pi-sidecars/`. It **never overwrites**: a regular file
already at a link target is either the same thing installed a different way or a local edit made in
a hurry, so it reports and exits 1 and lets a human decide. Configs are per-machine and personal for
the same reason — an existing file may hold someone's timezone.

**Extensions load at process startup.** A running pi will not see a new or updated one until you
restart it; `/reload` is not enough (pi's `docs/extensions.md`).

## Check

Each extension carries a self-test that runs without pi — Node 23+ strips the types, on 22 add
`--experimental-strip-types`:

```sh
node extensions/co-author.ts   # 18 cases
node extensions/date.ts        #  4 cases
```

`co-author.ts` mutates the arguments of tool calls, which is the one thing here that can corrupt
something, so its tests double as a guard: every command it rewrites is handed to `bash -n`
afterwards, because the real failure mode of a string patch is producing text that no longer parses.
Its self-test gate matches on the filename, so keep the name.

Typecheck, if you want one:

```sh
npm install @earendil-works/pi-coding-agent   # for the ExtensionAPI types
npx tsc --noEmit --strict --target es2022 --module nodenext --moduleResolution nodenext extensions/*.ts
```

## The extensions

### `co-author.ts` — stamp the model that wrote the commit

Appends `--trailer "Co-Authored-By: <model> <noreply@localhost>"` to the `git commit` invocation in a
`bash` tool call before it runs, and lets **git** place the trailer.

It matches the **subcommand**, not the word: `commit` has to be git's first non-option token, and `git` has
to be a whole token (a path like `/usr/bin/git` counts). So `git merge --no-commit`, `git commit-tree`,
`git log --grep=commit` and `git --help commit` are handed to git untouched — a `--trailer` on any of those
is an error exit, not a no-op, and `merge` has no such option on any git version. The earlier match tested
"this command mentions commit", which is a different predicate: `-` is a non-word character, so `commit` fit
inside `--no-commit`, and a real `git merge --no-commit --no-ff` died on `unknown option 'trailer'`.

The full why is in the file's header; in short, a git hook cannot do this job. pi exports `PI_*` into
every shell it spawns, *including* the user's `!` commands, so an env-gated hook would refuse a human
commit exactly as readily as an agent's — and a hook could not name the model anyway, which is the
part worth recording. The harness is a tool; the model is the author.

Why a flag instead of editing the message: the first version found the message text and inserted the
trailer block itself. That needed a quote scanner, a shell-data mask, a rule for which heredoc belonged
to which commit — and it still left message sources unattributed, because there was no message text in
the command to edit (`-F FILE`, `--amend --no-edit`, an editor). `git commit --trailer` (git ≥ 2.22)
hands placement to `interpret-trailers`, which knows the blank line, the ordering below existing
trailers, and dedup against a trailer already present. Coverage became "every way git can be told to
commit", the parser was deleted, and what remains is only what git cannot know from a string: which
command is a commit, and where its argument list ends.

Two properties worth preserving if you edit it. It decides what counts as a commit by looking only at
executable text — quoted bodies, heredoc bodies and `#` comments are masked out first, so a script that
merely *mentions* committing is left alone (not theoretical: an early version injected a trailer into
someone's Python payload). And it fails closed: when in doubt it stamps nothing, because a missing
trailer is cosmetic while injected text in someone's unrelated command corrupts their program.

The self-test runs two layers. Placement is checked against expected strings and `bash -n`; then five
cases run the patched command in a scratch repo and read `git log`, so a stamp that never arrives is a
*failure* rather than a clean run. Text-level assertions cannot see a missing stamp — pi-xray `6525745`
is the commit that proved it — and the outcome layer caught a bug in its own harness within a minute of
existing.

One field bug, recorded because of what it taught about test corpora. The first version of the
flag-inserting code computed the argument boundary with both a `lastIndex` *and* a pre-sliced string,
so the two offsets stacked and the separator scan ran off the end — the flag landed at the end of the
shell line, after whatever command came last, and no commit got a trailer. Every test passed, because
every test wrote `git commit …` near index 0, where the offsets coincide. The corpus now keeps a case
whose commit follows a `cd`, a heredoc payload and a multi-line quoted message, plus a git-level run of
that same shape: **tests have to resemble the real invocation, not the minimal one.** A companion bug
sat behind it — matching `git … commit` across a `&&` made the matcher return the `git` of `git add`,
which would have put the option into `git add` once the first bug was fixed.

Requires git ≥ 2.22. On an older git the commit fails with an unknown-option error, which is the
acceptable direction: visible, rather than quietly uncredited.

**Windows.** The parser matches bash syntax, and that is the right target rather than an oversight: pi
runs shell commands through `bash.exe` on Windows, so a commit *inside pi* is a bash command there too.
The 1.8.0 `commandTransport: "env"` change moves *how* the command reaches bash (an environment
variable instead of an argument) without changing its syntax, and the extension patches the tool call's
argument before that — so it is unaffected. The self-test probes for `bash` and `git`: without them the
placement cases still run and the git outcome layer prints a skip naming what went unverified, instead
of crashing on a missing binary. `install.sh` is bash; a Windows installer would be a `.ps1` written
without a machine to test it on.

The display names of models live in a small table in that file, because pi reports only the alias an
endpoint is served under (`flash-next`) — a label on a LAN port, not the model in it — and the author
of a commit is the model.

### `date.ts` — the local civil date, in the system prompt

Writes one line into the prompt's `current_date` section:

```
[date.ts] Today is Thursday, 2026-12-03 (ISO).
```

ISO field order whatever the locale, weekday spelled out because that is the unit a human reasons in
("is this a weekend-deadline week?"), and the *local* date rather than UTC — around UTC midnight the
two differ, and that is exactly when a model gets "yesterday" wrong.

Config at `~/.config/pi-sidecars/date.json` (or `$PI_DATE_CONFIG`):

| key        | default       | meaning                                        |
| ---------- | ------------- | ---------------------------------------------- |
| `timeZone` | `UTC`         | IANA zone, e.g. `Europe/Helsinki`              |
| `locale`   | `en-GB`       | language of the weekday name only              |
| `label`    | `Today is`    | lead-in phrase; changes how the model is told  |

A missing file is normal on a fresh machine and means the defaults. A file that does not parse, or a
`timeZone` that does not exist, prints to stderr and falls back to UTC rather than throwing — an
extension that dies during `before_agent_start` costs the session, and a date in UTC costs one wrong
answer near midnight. Fail weak, not hard.

The section is rewritten only when the string actually differs, because pi derives a prompt cache key
from the system prompt; rewriting `current_date` to the identical text on every resume looks like a
change and drops the cached prefix.

If your harness already reports the date correctly, you don't need this file.
