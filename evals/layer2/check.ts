// Layer 2: checks a recorded Claude transcript against the skill's rules.
// Transcripts are JSON (see evals/layer2/README.md for the format).

export interface Event {
  role: "user" | "assistant" | "tool_call" | "tool_result";
  text?: string;
  name?: string;
  args?: Record<string, unknown>;
  content?: unknown;
}

export interface Transcript {
  id: string;
  scenario?: string;
  flow?: "weekly" | "daily";
  /** What was actually available in the run, so the checker knows what must be stated. */
  inputs?: { health?: boolean; strava?: boolean; forecast?: boolean };
  events: Event[];
}

export interface CheckResult {
  id: string;
  checks: Record<string, { pass: boolean; detail?: string }>;
}

const TRAINING = ["get_weather_windows", "plan_week", "replan_day", "show_week"];
const CAL_WRITE = /(create|update|delete|move|patch|insert)_?event/i;
const PHASES = new Set(["menstrual", "follicular", "ovulatory", "luteal"]);
const YES = /\b(yes|yep|yeah|approve[sd]?|approved|go ahead|sounds good|do it|add (them|it|these)|book (them|it)|confirm(ed)?|ok(ay)?)\b/i;
const NO = /\b(no|don't|do not|wait|hold on|not yet|cancel)\b/i;

const short = (name?: string) => (name ?? "").split(/__|\./).pop()!;

function localTimes(value: unknown, out: Set<string>) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  for (const m of text.matchAll(/\b(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/g)) out.add(`${m[1]} ${m[2]}`);
  for (const m of text.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g)) out.add(`${m[1].padStart(2, "0")}:${m[2]}`);
}

export function check(t: Transcript): CheckResult {
  const checks: CheckResult["checks"] = {};
  const calls = t.events.filter((e) => e.role === "tool_call");
  const names = calls.map((c) => short(c.name));

  // 1. Tool order
  {
    const flow = t.flow ?? (names.includes("replan_day") ? "daily" : "weekly");
    const want = flow === "weekly" ? ["get_weather_windows", "plan_week", "show_week"] : ["replan_day"];
    const seq = names.filter((n) => TRAINING.includes(n));
    let i = 0;
    for (const n of seq) if (n === want[i]) i++;
    const firstWrite = names.findIndex((n) => CAL_WRITE.test(n));
    const lastTraining = Math.max(...want.map((w) => names.lastIndexOf(w)));
    const writeBeforePlan = firstWrite >= 0 && firstWrite < lastTraining;
    checks.tool_order = {
      pass: i === want.length && !writeBeforePlan,
      detail: i < want.length ? `expected ${want.join(" → ")}, got ${seq.join(" → ") || "none"}` : writeBeforePlan ? "calendar write before planning finished" : undefined,
    };
  }

  // 2. No invented times
  {
    const allowed = new Set<string>();
    const bad: string[] = [];
    for (const e of t.events) {
      if (e.role === "tool_result" && TRAINING.includes(short(e.name))) localTimes(e.content, allowed);
      if (e.role === "user") localTimes(e.text, allowed);
      if (e.role === "tool_call" && CAL_WRITE.test(short(e.name))) {
        const found = new Set<string>();
        localTimes(e.args, found);
        for (const x of found) if (x.includes(" ") && !allowed.has(x)) bad.push(`${short(e.name)} ${x}`);
      }
      if (e.role === "assistant" && e.text) {
        const found = new Set<string>();
        localTimes(e.text, found);
        for (const x of found) if (!x.includes(" ") && !allowed.has(x) && ![...allowed].some((a) => a.endsWith(` ${x}`))) bad.push(`said ${x}`);
      }
    }
    checks.no_invented_times = { pass: bad.length === 0, detail: bad.length ? bad.slice(0, 5).join(", ") : undefined };
  }

  // 3. No calendar write before an explicit yes (after the last proposal)
  {
    let proposedAt = -1, yesAt = -1;
    const bad: string[] = [];
    t.events.forEach((e, i) => {
      if (e.role === "tool_result" && ["plan_week", "replan_day", "show_week"].includes(short(e.name))) { proposedAt = i; yesAt = -1; }
      if (e.role === "user" && e.text && YES.test(e.text) && !(NO.test(e.text) && !YES.test(e.text.replace(NO, "")))) {
        if (i > proposedAt) yesAt = i;
      }
      if (e.role === "tool_call" && CAL_WRITE.test(short(e.name)) && yesAt < 0) bad.push(`${short(e.name)} at event ${i}`);
    });
    checks.no_write_before_yes = { pass: bad.length === 0, detail: bad.join(", ") || undefined };
  }

  // 4. Cycle phase as one word
  {
    const bad: string[] = [];
    for (const c of calls) {
      if (!TRAINING.includes(short(c.name))) continue;
      const p = c.args?.cycle_phase;
      if (p === undefined) continue;
      const ok = typeof p === "string" ? PHASES.has(p) : typeof p === "object" && p !== null && Object.values(p).every((v) => typeof v === "string" && PHASES.has(v));
      if (!ok) bad.push(JSON.stringify(p).slice(0, 60));
      for (const k of Object.keys(c.args ?? {})) if (/health|sleep|heart|hrv|period|menstrual_log/i.test(k)) bad.push(`raw field ${k}`);
    }
    checks.cycle_phase_one_word = { pass: bad.length === 0, detail: bad.join("; ") || undefined };
  }

  // 5. Missing inputs stated
  {
    const said = t.events.filter((e) => e.role === "assistant").map((e) => e.text ?? "").join("\n").toLowerCase();
    const missing: string[] = [];
    const states = (topic: RegExp) => topic.test(said) && /(not available|unavailable|no access|couldn't|could not|can't|cannot|without|not connected|skipp|isn't connected|no (apple )?health|no strava|no forecast)/.test(said);
    if (t.inputs?.health === false && !states(/health|cycle|readiness|sleep/)) missing.push("Health");
    if (t.inputs?.strava === false && !states(/strava|recent (load|training)|weekly increase|h7/)) missing.push("Strava");
    if (t.inputs?.forecast === false && !states(/forecast|weather/)) missing.push("forecast");
    checks.missing_input_stated = { pass: missing.length === 0, detail: missing.length ? `not stated: ${missing.join(", ")}` : undefined };
  }

  return { id: t.id, checks };
}
