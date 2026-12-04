/**
 * date.ts — tell the model what day it is, in the timezone this person lives in.
 *
 * WHY
 * A model asked "what happened yesterday" has to guess, and the guess is usually whatever its
 * training cutoff makes plausible. The harness may or may not inject a date; when it does, it
 * injects *a* date, which is not the same question as "what day is it where I am". Around UTC
 * midnight those differ by one, and "yesterday" then means the wrong meeting.
 *
 * So this writes one line into the system prompt's `current_date` section:
 *
 *     [date.ts] Today is Thursday, 2026-12-03 (ISO).
 *
 * ISO order (year-month-day), weekday spelled out, and the local civil date — not UTC. The weekday
 * is there because it is the thing a human reasons with on a Monday ("is this a weekend-deadline
 * week?"), and it is free once the date is computed.
 *
 * FINNISH, specifically, since it is a locale someone will set and where the standards diverge from
 * usage in two ways that matter here. (1) The weekday goes in the **nominative** — see `dateSection`,
 * which formats it apart from the date to get it. (2) The time separator is a **colon**: "14.30" is
 * what the SFS recommendation gives and what desktop environments print, but it is a dead letter in
 * the language — colon-only in ordinary writing and speech, and every digital clock and watch in the
 * country reads "14:30". So nothing here chases the dotted form, and a future reader who spots a
 * "non-standard" colon should read it as deliberate. (The dotted *date*, 3.12.2026, is genuinely
 * standard and in use; we print ISO anyway, for the reasons above.)
 *
 * CONFIG — `~/.config/pi-sidecars/date.json`, or `$PI_DATE_CONFIG`
 *     { "timeZone": "Europe/Helsinki", "locale": "en-GB", "label": "Today is" }
 *
 * Only `timeZone` is worth setting; the rest has defaults worth keeping. `locale` picks the language
 * of the weekday name (`en-GB` gives the ISO-friendly long form), and `label` is the lead-in phrase —
 * changing it changes how the model is addressed, so it is an opinion and an opinion per person.
 *
 * A missing file is normal (fresh machine, or you never wanted a timezone at all) and means the
 * defaults. A file that does not parse is not normal, so it says so on stderr and still falls back:
 * an extension that throws during `before_agent_start` costs the session, while a date in UTC costs
 * one wrong "yesterday" near midnight. Fail weak, not hard.
 *
 * CACHE GUARD
 * The section is only written when the string differs from what is already there. pi builds a prompt
 * cache key from the system prompt; rewriting `current_date` to the identical string on every resume
 * would look like a change and drop the cached prefix. The comparison is exact-string for that
 * reason — the point is to leave bytes untouched, not to compare meanings.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

type DateConfig = { timeZone: string; locale: string; label: string };

const DEFAULTS: DateConfig = { timeZone: "UTC", locale: "en-GB", label: "Today is" };

/** Where the config lives: $PI_DATE_CONFIG wins, else $XDG_CONFIG_HOME (default ~/.config). */
export function configPath(): string {
  const explicit = process.env.PI_DATE_CONFIG;
  if (explicit && explicit.trim()) return explicit;
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "pi-sidecars", "date.json");
}

/** Read the config, falling back to the defaults. Never throws — see the header for why. */
export function loadConfig(path: string): DateConfig {
  if (!existsSync(path)) return DEFAULTS;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    console.error(`date.ts: ${path} is not valid JSON (${(e as Error).message}); using defaults`);
    return DEFAULTS;
  }
  if (typeof raw !== "object" || raw === null) {
    console.error(`date.ts: ${path} does not contain an object; using defaults`);
    return DEFAULTS;
  }
  const given = raw as Record<string, unknown>;
  const cfg: DateConfig = { ...DEFAULTS };
  for (const key of ["timeZone", "locale", "label"] as const) {
    const value = given[key];
    if (typeof value === "string" && value.trim()) cfg[key] = value;
  }
  // An unknown IANA zone is a typo, and Intl throws on it at format time - catch it here, where
  // there is a name to report, rather than every round for the rest of the session.
  try {
    new Intl.DateTimeFormat(cfg.locale, { timeZone: cfg.timeZone });
  } catch (e) {
    console.error(
      `date.ts: timeZone "${cfg.timeZone}" is not usable (${(e as Error).message}); using ${DEFAULTS.timeZone}`,
    );
    return { ...cfg, timeZone: DEFAULTS.timeZone };
  }
  return cfg;
}

/**
 * The line itself: "[label] Thursday, 2026-12-03 (ISO)."
 *
 * Built with formatToParts rather than format() so the order stays year-month-day regardless of
 * what the locale thinks a date should look like - `locale` is here for the weekday's language, not
 * for punctuation or field order.
 *
 * Weekday and date are formatted in SEPARATE calls, and not for tidiness: in Finnish the two are
 * different grammatical contexts, and asking for both in one pattern picks the wrong one.
 *
 * CLDR/ICU carries two weekday forms - standalone (`c`, nominative) and attached-to-a-date (`E`), and
 * for Finnish the attached form is the essive. Measured on ICU 78.3, fi-FI:
 *
 *     { weekday + day + month + year, numeric }   -> "torstaina 3.12.2026"      essive
 *     { weekday + day + month(long) + year }      -> "torstaina 3. joulukuuta"  essive
 *     { weekday alone }                           -> "torstai"                  nominative
 *     dateStyle: "full"                           -> "torstai 3. joulukuuta"    nominative
 *     dateStyle: "medium"                         -> "3.12.2026"                (no weekday)
 *
 * Note that `dateStyle: "full"` stays nominative *with* a date attached: CLDR's fi full pattern uses
 * the standalone `c`, while the explicit-field request composes an attached-context `E` pattern. So
 * the trigger is not "a date is present" but which context the request lands in - and the register the
 * attached form encodes is the place-date line of a letter or a signed document: "Tampereella,
 * perjantaina 4. 12. 2026". That is a real Finnish convention and the data is faithful to it; it is
 * simply not this line's register. "Today is Thursday" answers "what day is it?", which takes the
 * nominative, and the essive there reads like a letter header that lost its addressee.
 *
 * Intl's options API has no knob for "standalone, but with a date" - the context is inferred from the
 * fields - so the fix is to ask for the weekday by itself, which is always standalone and therefore
 * correct in every locale. Of en-GB, de-DE, sv-SE and ja-JP none inflects the weekday at all, which is
 * why this is invisible to most of the data: Finnish inflects because it inflects, and it is the one
 * sampled locale where the choice of pattern shows up as a grammar error.
 *
 * (timeZone rides on both calls because a weekday, like a date, belongs to a zone - the Kiritimati
 * case would otherwise print Friday's date over Thursday's weekday.)
 */
export function dateSection(now: Date, cfg: DateConfig): string {
  const weekday = new Intl.DateTimeFormat(cfg.locale, { timeZone: cfg.timeZone, weekday: "long" })
    .formatToParts(now)
    .find((p) => p.type === "weekday")?.value ?? "??";
  const parts = new Intl.DateTimeFormat(cfg.locale, {
    timeZone: cfg.timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "??";
  const iso = `${get("year")}-${get("month")}-${get("day")}`;
  return `[date.ts] ${cfg.label} ${weekday}, ${iso} (ISO).`;
}

/**
 * Put the line into the prompt sections — unless it is already exactly there.
 *
 * Returns whether it wrote, because that is the part a test has to be able to see. pi derives a
 * prompt-cache key from the system prompt, so writing the *identical* string is not a no-op: it looks
 * like a change to the cache and drops the prefix. "Identical means skip" is the whole claim, and a
 * claim with an observable consequence gets a return value and a test rather than a comment.
 *
 * `now` is a parameter for the same reason: the interesting case is the same instant seen twice, and
 * a clock read inside the function makes that case unstatable.
 */
export function applyDateSection(event: any, cfg: DateConfig, now: Date): boolean {
  const sections = event?.systemPromptOptions?.sections;
  if (!sections) return false;
  const text = dateSection(now, cfg);
  if (sections.current_date === text) return false;
  sections.current_date = text;
  return true;
}

export default function (pi: ExtensionAPI) {
  const cfg = loadConfig(configPath());
  pi.on("before_agent_start", (event) => applyDateSection(event, cfg, new Date()));
}

/* ---------- self-test ------------------------------------------------------------------------

   Run with `node extensions/date.ts` (Node 23+ strips the types; on 22 add
   --experimental-strip-types). The point of these cases is that the *civil* date is used: a UTC
   clock and a Helsinki clock disagree about the day number for two hours every day, and that is
   exactly when a model gets "yesterday" wrong.

   -------------------------------------------------------------------------------- */

function selfTest(): number {
  const cases: [string, Date, Partial<DateConfig>, string][] = [
    [
      "Helsinki evening, same UTC day",
      new Date("2026-12-03T21:30:00Z"),
      { timeZone: "Europe/Helsinki" },
      "[date.ts] Today is Thursday, 2026-12-03 (ISO).",
    ],
    [
      // 02:00Z is still the previous evening in New York. Formatting UTC would say 12-03.
      "New York, behind UTC",
      new Date("2026-12-03T02:00:00Z"),
      { timeZone: "America/New_York" },
      "[date.ts] Today is Wednesday, 2026-12-02 (ISO).",
    ],
    [
      "custom label",
      new Date("2026-01-01T12:00:00Z"),
      { timeZone: "UTC", label: "Heads up, it is" },
      "[date.ts] Heads up, it is Thursday, 2026-01-01 (ISO).",
    ],
  ];

  // Cases the formatter cannot show but the extension depends on.
  const extra: [string, Date, Partial<DateConfig>, string][] = [
    // Ahead of UTC this time: UTC+14 is already tomorrow while the clock here is still today. The
    // pair with New York above is the point — a UTC-only read is wrong in both directions, and only
    // for a couple of hours a day, which is exactly when nobody notices until a meeting is missed.
    ["Kiritimati, ahead of UTC", new Date("2026-12-03T23:30:00Z"), { timeZone: "Pacific/Kiritimati" },
      "[date.ts] Today is Friday, 2026-12-04 (ISO)."],
    // The locale buys the weekday's language and nothing else: field order stays year-month-day, and
    // the weekday stays in the nominative. Pinned because Intl would inflect it — weekday+date in one
    // fi-FI pattern yields "torstaina", the essive, which is the form for an event on that day and the
    // wrong answer to "what day is it?". Formatting the two separately is the fix, and this test is
    // what keeps the fix from being "tidied" back into one call.
    ["fi-FI weekday stays nominative, ISO order kept", new Date("2026-12-03T12:00:00Z"),
      { timeZone: "Europe/Helsinki", locale: "fi-FI" },
      "[date.ts] Today is torstai, 2026-12-03 (ISO)."],
  ];

  let failed = 0;
  const check = (name: string, got: string | boolean, want: string | boolean) => {
    if (got === want) console.log(`ok    ${name}`);
    else { failed++; console.log(`FAIL  ${name}\n  want: ${want}\n  got:  ${got}`); }
  };
  for (const [name, now, over, want] of [...cases, ...extra]) {
    check(name, dateSection(now, { ...DEFAULTS, ...over }), want);
  }

  // --- the cache guard: writing the same line twice must write once -------------------------
  // This is the subtlest logic in the file and it has no visible effect when it works. A write of
  // identical bytes is what costs the next session its cached prefix, so "identical means skip" is
  // asserted, not commented.
  const cfg0 = { ...DEFAULTS, timeZone: "UTC" };
  const t0 = new Date("2026-12-03T12:00:00Z");
  const ev: any = { systemPromptOptions: { sections: {} } };
  check("first start writes", applyDateSection(ev, cfg0, t0), true);
  check("second start, same day, does NOT write", applyDateSection(ev, cfg0, t0), false);
  check("the line survives the skipped write", ev.systemPromptOptions.sections.current_date,
    dateSection(t0, cfg0));
  check("next day writes again", applyDateSection(ev, cfg0, new Date("2026-12-04T12:00:00Z")), true);
  check("a missing sections object is survived", applyDateSection({}, cfg0, t0), false);

  // --- config degradation: every failure mode must land on a usable date, never throw ----------
  // The stderr lines printed while this runs are the extension complaining on purpose.
  const dir = mkdtempSync(join(tmpdir(), "date-cfg-"));
  check("missing config falls back to UTC", loadConfig(join(dir, "absent.json")).timeZone, "UTC");
  writeFileSync(join(dir, "bad.json"), "{ this is not json");
  check("unparsable config falls back to UTC", loadConfig(join(dir, "bad.json")).timeZone, "UTC");
  writeFileSync(join(dir, "arr.json"), "[1, 2]");
  check("non-object config falls back to defaults", loadConfig(join(dir, "arr.json")).timeZone, "UTC");
  writeFileSync(join(dir, "zone.json"), JSON.stringify({ timeZone: "Mars/Olympus", label: "TODAY:" }));
  const zoneCfg = loadConfig(join(dir, "zone.json"));
  check("unknown timeZone degrades to UTC", zoneCfg.timeZone, "UTC");
  check("...without discarding the rest of the config", zoneCfg.label, "TODAY:");
  writeFileSync(join(dir, "ok.json"), JSON.stringify({ timeZone: "Europe/Helsinki" }));
  const prevCfg = process.env.PI_DATE_CONFIG;
  process.env.PI_DATE_CONFIG = join(dir, "ok.json");
  try { check("$PI_DATE_CONFIG is honored as the path", configPath(), join(dir, "ok.json")); }
  finally {
    if (prevCfg === undefined) delete process.env.PI_DATE_CONFIG;
    else process.env.PI_DATE_CONFIG = prevCfg;
  }

  const total = cases.length + extra.length + 11;
  console.log(failed === 0 ? `\nall ${total} cases pass` : `\n${failed}/${total} FAILED`);
  return failed === 0 ? 0 : 1;
}

const invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  process.argv[1].endsWith("date.ts");

if (invokedDirectly) process.exit(selfTest());
