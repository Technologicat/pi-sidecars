# DEFERRED — pi-sidecars

### `co-author` should inject `git commit --trailer`, not rewrite the message — filed 2026-12-04

**Found.** A commit made with `-F /tmp/msg.txt` went in **unattributed** (`6525745` in `pi-xray`):
the extension recognizes `-m`/`--message` and heredocs, and `-F` is neither. The gap is not about
`-F` — any message source the parser does not recognize is silently unattributed, and silence is the
worst direction of failure for an audit feature.

**Investigated, and the primitive already exists.** `git commit --trailer "Co-Authored-By: X <y>"`
(git ≥ 2.22; the fleet is on 2.34.1) routes through `interpret-trailers` and **does not duplicate**
an existing trailer — verified 2026-12-04 in a scratch repo: a message that already carried the
identical trailer came back with one copy, not two.

So the apparatus in the extension — masking non-code text, locating the *last* `git … commit` token,
unwinding single/double quotes and their escapes — exists to put text somewhere git will put correctly
by itself. Its own header records the failure class that machinery was built to dodge: a
`python3 - <<'PY'` payload containing the prose "never commit it" once got a trailer injected **into
someone's Python script**, because `\bgit\b…\bcommit\b` matched in a comment.

**The change.** Keep the detection ("does this command run `git commit`"), then append
`--trailer "<the line>"` to the arguments instead of editing the message. Deletes the parser and most
of its test corpus; replaces them with a few argument-shape cases. Smaller, and strictly wider in
coverage — heredoc, `-F`, `-m`, and message sources nobody thought of.

**To check when doing it:** `git commit --amend --no-edit` (does the trailer land on the amended
message), `git commit -c`/editor-driven commits (nothing to patch — is that acceptable?), and whether
a `--no-verify` or `--allow-empty-message` path changes placement.

**Why deferred, not done:** it decides what lands in every future commit on three machines, so it
wants a deliberate restart and a look at the result — not an end-of-round sweep behind the actual task.
