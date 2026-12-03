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
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type DateConfig = { timeZone: string; locale: string; label: string };

const DEFAULTS: DateConfig = { timeZone: "UTC", locale: "en-GB", label: "Today is" };

/** Where the config lives: $PI_DATE_CONFIG wins, else $XDG_CONFIG_HOME (default ~/.config). */
function configPath(): string {
  const explicit = process.env.PI_DATE_CONFIG;
  if (explicit && explicit.trim()) return explicit;
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "pi-sidecars", "date.json");
}

/** Read the config, falling back to the defaults. Never throws — see the header for why. */
function loadConfig(path: string): DateConfig {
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
 */
export function dateSection(now: Date, cfg: DateConfig): string {
  const parts = new Intl.DateTimeFormat(cfg.locale, {
    timeZone: cfg.timeZone,
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "??";
  const iso = `${get("year")}-${get("month")}-${get("day")}`;
  return `[date.ts] ${cfg.label} ${get("weekday")}, ${iso} (ISO).`;
}

export default function (pi: ExtensionAPI) {
  const cfg = loadConfig(configPath());
  pi.on("before_agent_start", (event) => {
    const text = dateSection(new Date(), cfg);
    if (event.systemPromptOptions.sections.current_date === text) return; // keep the cache key
    event.systemPromptOptions.sections.current_date = text;
  });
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

  let failed = 0;
  for (const [name, now, over, want] of cases) {
    const got = dateSection(now, { ...DEFAULTS, ...over });
    if (got === want) console.log(`ok    ${name}`);
    else {
      failed++;
      console.log(`FAIL  ${name}\n  want: ${want}\n  got:  ${got}`);
    }
  }

  // A zone that does not exist must degrade to UTC with a complaint, not throw at format time.
  const cfg = loadConfig("/nonexistent/path/date.json");
  if (cfg.timeZone === "UTC") console.log("ok    missing config falls back to UTC");
  else { failed++; console.log(`FAIL  missing config gave ${cfg.timeZone}`); }

  console.log(failed === 0 ? `\nall ${cases.length + 1} cases pass` : `\n${failed} FAILED`);
  return failed === 0 ? 0 : 1;
}

const invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  process.argv[1].endsWith("date.ts");

if (invokedDirectly) process.exit(selfTest());
