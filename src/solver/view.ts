// Data for the week view (show_week) and the text-table fallback. The UI
// renders in local minutes, so every time-zone conversion happens here.

import { addDays, dayDiff, hhmm, isoToLocal, parseHHMM, prettyDate } from "../time.ts";
import type { BusyBlock, PlannedSession, Prefs, Template, Unplaced, WeatherWindows } from "../types.ts";
import { buildCtx, candidatesOnDay, conflict, describeConflict, firstViolation, outdoorCheck, toPlacement, type Ctx, type Instance, type Placement } from "./core.ts";

export interface ViewSlot { date: string; start_min: number; indoor: boolean }

export interface WeekView {
  week_start: string;
  timezone: string;
  window: { start_min: number; end_min: number };
  days: {
    date: string;
    label: string;
    sunrise_min?: number;
    sunset_min?: number;
    hours: { hour: number; score: number; flags: string[]; temp_f: number; rain_pct: number }[];
  }[];
  busy: { date: string; start_min: number; end_min: number; label?: string }[];
  sessions: (PlannedSession & { start_min: number; end_min: number; category: string; issues: string[]; valid_slots?: ViewSlot[] })[];
  unplaced: Unplaced[];
  drag_enabled: boolean;
}

export function category(s: { sport: string; intensity: string; duration_min: number; type: string }): string {
  if (s.sport === "run") {
    if (/long/.test(s.type) || (s.intensity === "hard" && s.duration_min >= 75)) return "long";
    if (s.intensity === "easy") return "easy";
    return "quality";
  }
  if (["gym", "strength", "weights", "lift"].includes(s.sport)) return "strength";
  return "other";
}

export interface ShowWeekInput {
  sessions: PlannedSession[];
  busy_blocks?: BusyBlock[];
  weather_windows?: WeatherWindows;
  timezone?: string;
  week_start?: string;
  unplaced?: Unplaced[];
  template?: Template;
  prefs?: Prefs;
  /** Number of day columns (1–14, default 7). */
  days?: number;
  /** Sessions already decided: drawn as labelled blocks and counted by every rule check, but not editable. */
  keep?: PlannedSession[];
}

export function buildWeekView(input: ShowWeekInput): WeekView {
  const tz = input.timezone ?? input.weather_windows?.timezone;
  if (!tz) throw new Error("A time zone is needed: pass weather_windows or timezone.");
  const dates = input.sessions.map((s) => isoToLocal(s.start, tz).date).sort();
  const weekStart = input.week_start ?? dates[0] ?? input.weather_windows?.days[0]?.date;
  if (!weekStart) throw new Error("Pass week_start or at least one session.");
  const prefs = input.prefs ?? {};
  const startMin = parseHHMM(prefs.earliest_start ?? "06:00");
  const endMin = parseHHMM(prefs.latest_end ?? "21:00");

  const days: WeekView["days"] = [];
  const numDays = Math.max(1, Math.min(14, input.days ?? 7));
  for (let i = 0; i < numDays; i++) {
    const date = addDays(weekStart, i);
    const w = input.weather_windows?.days.find((d) => d.date === date);
    days.push({
      date,
      label: prettyDate(date),
      sunrise_min: w ? parseHHMM(w.sunrise) : undefined,
      sunset_min: w ? parseHHMM(w.sunset) : undefined,
      hours: (w?.hours ?? []).map((h) => ({
        hour: Number(h.hour.slice(0, 2)), score: h.score, flags: h.flags, temp_f: h.temp_f, rain_pct: h.rain_pct,
      })),
    });
  }

  const busy: WeekView["busy"] = [];
  for (const b of input.busy_blocks ?? []) {
    const s = isoToLocal(b.start, tz), e = isoToLocal(b.end, tz);
    // Split blocks that cross midnight into one bar per day.
    for (let d = s.date; d <= e.date; d = addDays(d, 1)) {
      if (dayDiff(weekStart, d) < 0 || dayDiff(weekStart, d) >= numDays) continue;
      busy.push({ date: d, start_min: d === s.date ? s.minutes : 0, end_min: d === e.date ? e.minutes : 1440 });
    }
  }

  // Valid drag targets: same per-slot rules as the solver, checked against every other session.
  const tplById = new Map((input.template?.sessions ?? []).map((t) => [t.id, t]));
  const ctx = buildCtx({
    start: weekStart, numDays, busy_blocks: input.busy_blocks, weather_windows: input.weather_windows,
    timezone: tz, prefs, template: input.template ?? { sessions: [] },
  });
  const toP = (s: PlannedSession, key: string): Placement => {
    const a = isoToLocal(s.start, tz), z = isoToLocal(s.end, tz);
    const tpl = tplById.get(s.type);
    return {
      key, tplId: s.type, sport: s.sport, intensity: s.intensity, muscles: tpl?.muscle_groups ?? [], travel: tpl?.travel_min ?? 0,
      day: dayDiff(weekStart, a.date), start: a.minutes, end: z.minutes + dayDiff(a.date, z.date) * 1440,
    };
  };
  const placements = input.sessions.map((s) => toP(s, s.id));
  const keptP = (input.keep ?? []).map((s) => toP(s, `kept:${s.id}`));
  for (const [i, s] of (input.keep ?? []).entries()) {
    const p = keptP[i];
    if (p.day < 0 || p.day >= numDays) continue;
    busy.push({ date: addDays(weekStart, p.day), start_min: p.start, end_min: Math.min(p.end, 1440), label: s.title || s.type.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase()) });
  }

  const sessions = input.sessions.map((s, i) => {
    const p = placements[i];
    let valid_slots: ViewSlot[] | undefined;
    const tpl = tplById.get(s.type);
    const others = [...placements.filter((o) => o.key !== s.id), ...keptP];
    const issues = placementIssues(ctx, s, p, others);
    if (tpl) {
      const inst: Instance = { key: s.id, tpl, duration: s.duration_min, distance: s.distance_km };
      valid_slots = [];
      for (const day of ctx.days) {
        for (const c of candidatesOnDay(ctx, inst, day).cands) {
          if (firstViolation(ctx, toPlacement(inst, c), others) === null) {
            valid_slots.push({ date: day.date, start_min: c.start, indoor: c.indoor });
          }
        }
      }
    }
    return { ...s, start_min: p.start, end_min: p.end, category: category(s), issues, ...(valid_slots ? { valid_slots } : {}) };
  });

  return {
    week_start: weekStart,
    timezone: tz,
    window: { start_min: startMin, end_min: endMin },
    days,
    busy,
    sessions,
    unplaced: input.unplaced ?? [],
    drag_enabled: true,
  };
}

/** Plain-text plan for clients without MCP Apps. */
export function planTable(sessions: PlannedSession[], unplaced: Unplaced[], warnings: string[], tz: string): string {
  const lines = ["| Day | Time | Session | Where | Why |", "| --- | --- | --- | --- | --- |"];
  for (const s of [...sessions].sort((a, b) => a.start.localeCompare(b.start))) {
    const a = isoToLocal(s.start, tz), z = isoToLocal(s.end, tz);
    const dist = s.distance_km !== undefined ? ` (${s.distance_km} km)` : "";
    lines.push(`| ${prettyDate(a.date)} | ${hhmm(a.minutes)}–${hhmm(z.minutes)} | ${s.type}${dist} | ${s.indoor ? "indoor" : "outdoor"} | ${s.reason.replace(/\|/g, "/")} |`);
  }
  if (unplaced.length) {
    lines.push("", "**Unplaced**");
    for (const u of unplaced) lines.push(`- ${u.id}: ${u.reason}`);
  }
  if (warnings.length) {
    lines.push("", "**Notes**");
    for (const w of warnings) lines.push(`- ${w}`);
  }
  return lines.join("\n");
}

/**
 * Plain-words problems with a session where it sits now, for times the user
 * set by hand: busy overlap, outside their hours, weather or daylight for an
 * outdoor session, and clashes with other sessions or template rules.
 */
export function placementIssues(ctx: Ctx, s: PlannedSession, p: Placement, others: Placement[]): string[] {
  const issues: string[] = [];
  const day = ctx.days[p.day];
  if (!day) return ["Outside this week"];
  const abs = p.day * 1440;
  const buf = Math.max(ctx.prefs.buffer_min, p.travel ?? 0);
  let hard = false, near = false;
  for (const [a, z] of ctx.busy) {
    if (a < abs + p.end && abs + p.start < z) hard = true;
    else if (a - buf < abs + p.end && abs + p.start < z + buf) near = true;
  }
  if (hard) issues.push("Overlaps a busy time");
  else if (near) issues.push(p.travel && p.travel >= ctx.prefs.buffer_min ? `No time to get there and back (${p.travel} min each way)` : `Less than ${buf} min from a busy time`);
  if (p.start < ctx.prefs.earliest_min || p.end > ctx.prefs.latest_min) {
    issues.push(`Outside your training hours (${hhmm(ctx.prefs.earliest_min)}–${hhmm(ctx.prefs.latest_min)})`);
  }
  if (!s.indoor) {
    const chk = outdoorCheck(ctx, day, p.start, p.end);
    if ("fail" in chk) {
      const [lo, hi] = ctx.prefs.outdoor_temp_f;
      const words = { rain: "Rain forecast", too_hot: `Hotter than ${hi}°F`, too_cold: `Colder than ${lo}°F`, dark: "After dark or before sunrise", busy: "", past: "", readiness: "" } as const;
      issues.push(words[chk.fail] || chk.fail);
    }
  }
  const seen = new Set<string>();
  let sameDay = 0;
  for (const o of others) {
    if (o.day === p.day) sameDay++;
    const c = conflict(ctx, p, o);
    if (c && !seen.has(c)) {
      seen.add(c);
      const d = describeConflict(c, ctx).replace(/^it would /, "would ");
      issues.push(`${d.charAt(0).toUpperCase()}${d.slice(1)} (with ${o.key})`);
    }
  }
  if (sameDay + 1 > ctx.prefs.max_sessions_per_day) issues.push(`More than ${ctx.prefs.max_sessions_per_day} sessions that day`);
  return issues;
}
