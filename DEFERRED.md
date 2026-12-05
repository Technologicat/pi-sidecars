# DEFERRED — pi-sidecars

No open items.

The one entry this file ever held — replace `co-author`'s message rewriting with
`git commit --trailer` — was filed and implemented the same day (2026-12-04), with the duplicate-trailer
safety check and a git-level outcome test. Its history is in the commit that landed it and in the
extension's header, not here.

### Seed the co-author corpus from real commit invocations (filed 2026-12-04)

Both silent defects in `co-author.ts` — the double-offset that stamped nothing, and the fd/redirect
split that broke commands — were shapes no hand-written test contained, and both were invented by
reading the code rather than by looking at what actually gets typed. Cheap fix: extract the `git commit`
bash commands from session files with `pi-xray`'s `pi-transcript` (it already walks tool calls) and
assert every extracted command parses after patching, without asserting stamps for them. Priced at a
small script plus a fixture file; unverified whether the corpus is big enough to be worth pinning.

**Constraint (owner, 2026-12-04): `poseman` sessions are not a source.** Mine `pi-tps`, `pi-xray`,
`raven` and artifact-work sessions — safe topics, and the command shapes are just as gnarly there.
Filter by which session a line came from, not by how clean the extracted line looks: an extracted
`git commit -m` line reads innocuously while the message body beside it does not. Keep the corpus to
command strings rather than message bodies, which is also the smaller and more useful fixture.