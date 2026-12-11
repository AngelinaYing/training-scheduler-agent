// plan_week and replan_day, plus the one-line reasons. Every fact a reason
// states (temperature, rain, busy calendar, rule) is read from the inputs.

import { dayDiff, hhmm, isoToLocal, localToIso, prettyDate } from "../time.ts";
import type {
  BusyBlock,
  CyclePhase,
  PerDay,
  PlannedSession,
  PlanResult,
  Prefs,
  Readiness,
  RecentLoad,
  Template,
  Unplaced,
  WeatherWindows,
} from "../types.ts";
import { inAvoidWindow,
  buildCtx,
  candidatesOnDay,
  describeConflict,
  expandTemplate,
  firstViolation,
  lookupPref,
  orderScore,
  outdoorMode,
  pruneCands,
  search,
  toPlacement,
  templatePriority,
  type Cand,
  type Ctx,
  type DayFailures,
  type Instance,
  type Placement,
  type SearchItem,
} from "./core.ts";

// ---------------------------------------------------------------- H7

const INTENSITY_RANK = { easy: 0, moderate: 1, hard: 2 } as const;
const MIN_TRIM_FRACTION = 0.6;

/** Trim or drop sessions so weekly distance per sport stays within the cap. */
export function applyLoadCap(
  instances: Instance[],
  recent: RecentLoad | undefined,
  pct: number,
  warnings: string[],
): { kept: Instance[]; dropped: Unplaced[] } {
  const dropped: Unplaced[] = [];
  if (!recent?.weekly_distance_km) {
    warnings.push("No recent training load (Strava not connected): the weekly increase cap (H7) was not checked.");
    return { kept: instances, dropped };
  }
  let kept = [...instances];
  for (const [sport, weeks] of Object.entries(recent.weekly_distance_km)) {
    const numeric = weeks.filter((x) => typeof x === "number" && Number.isFinite(x));
    // Weeks with no activity at all (holiday, illness) would drag the base down; leave them out.
    const valid = numeric.filter((x) => x > 0);
    const skipped = numeric.length - valid.length;
    if (!valid.length) continue;
    if (skipped) warnings.push(`Weekly increase cap (H7) for ${sport}: left out ${skipped} week${skipped > 1 ? "s" : ""} with no ${sport} activity from the 4-week average.`);
    const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
    const cap = avg * (1 + pct / 100);
    const ofSport = kept.filter((i) => i.tpl.sport === sport);
    if (!ofSport.length) continue;
    if (ofSport.some((i) => i.distance === undefined)) {
      warnings.push(`Weekly increase cap (H7) not checked for ${sport}: the template has no distance_km for every ${sport} session.`);
      continue;
    }
    const total = () => kept.filter((i) => i.tpl.sport === sport).reduce((a, i) => a + (i.distance ?? 0), 0);
    let excess = total() - cap;
    if (excess <= 1e-9) continue;
    const planned = total();
    // Shorten easiest sessions first, keeping pace (duration scales with distance).
    const byEase = ofSport.sort(
      (a, b) => INTENSITY_RANK[a.tpl.intensity] - INTENSITY_RANK[b.tpl.intensity] || (a.distance ?? 0) - (b.distance ?? 0),
    );
    for (const inst of byEase) {
      if (excess <= 1e-9) break;
      const d = inst.distance ?? 0;
      const cut = Math.min(excess, d * (1 - MIN_TRIM_FRACTION));
      if (cut <= 0) continue;
      const to = Math.floor((d - cut) * 10) / 10;
      inst.trim = { from_km: d, to_km: to, cap_km: round1(cap), avg_km: round1(avg) };
      inst.distance = to;
      inst.duration = Math.max(15, Math.round((inst.tpl.duration_min * to) / d / 5) * 5);
      excess = total() - cap;
    }
    // Still over: drop easy sessions first.
    for (const inst of byEase) {
      if (excess <= 1e-9) break;
      kept = kept.filter((k) => k !== inst);
      dropped.push({
        id: inst.key,
        type: inst.tpl.id,
        reason: `Dropped to keep ${sport} within the ${pct}% weekly increase cap (${round1(cap)} km over a 4-week average of ${round1(avg)} km).`,
      });
      excess = total() - cap;
    }
    // Dropping may have freed room: give the remaining trimmed sessions their distance back, up to the cap
    // (hardest first, so the key session is restored before the easy ones).
    if (dropped.length) {
      const remaining = kept
        .filter((i) => i.tpl.sport === sport && i.trim)
        .sort((a, b) => INTENSITY_RANK[b.tpl.intensity] - INTENSITY_RANK[a.tpl.intensity]);
      for (const inst of remaining) {
        const room = cap - total();
        if (room <= 1e-9) break;
        const t = inst.trim!;
        const to = Math.min(t.from_km, Math.floor(((inst.distance ?? 0) + room) * 10) / 10);
        if (to <= (inst.distance ?? 0)) continue;
        inst.distance = to;
        inst.duration = Math.max(15, Math.round((inst.tpl.duration_min * to) / t.from_km / 5) * 5);
        if (to >= t.from_km) inst.trim = undefined;
        else inst.trim = { ...t, to_km: to };
      }
    }
    warnings.push(
      `${cap1(sport)} distance trimmed from ${round1(planned)} km to ${round1(total())} km: cap is ${round1(cap)} km (${pct}% over the 4-week average of ${round1(avg)} km).`,
    );
  }
  return { kept, dropped };
}

const WEEK_ORDER = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
/** ["Mon","Tue","Wed","Fri"] → "Mon–Wed, Fri" */
export function dayRanges(days: string[]): string {
  const idx = days.map((d) => WEEK_ORDER.indexOf(d));
  const out: string[] = [];
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1] === idx[j] + 1) j++;
    out.push(j - i >= 2 ? `${days[i]}–${days[j]}` : days.slice(i, j + 1).join(", "));
    i = j + 1;
  }
  return out.join(", ");
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const cap1 = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------------------------------------------------------------- reasons

function dayFailurePhrase(ctx: Ctx, f: DayFailures): string {
  if (f.total === 0) return "no time between your earliest start and latest end";
  const counts = { ...f.counts };
  if ((counts.past ?? 0) === f.total) return "already past";
  if ((counts.busy ?? 0) + (counts.past ?? 0) === f.total) return "calendar full";
  if ((counts.readiness ?? 0) > 0 && (counts.readiness ?? 0) + (counts.busy ?? 0) + (counts.past ?? 0) === f.total) {
    return "readiness is low";
  }
  delete counts.busy;
  delete counts.past;
  delete counts.readiness;
  const [lo, hi] = ctx.prefs.outdoor_temp_f;
  const phrase: Record<string, string> = {
    rain: "rain forecast",
    too_hot: `above ${hi}°F`,
    too_cold: `below ${lo}°F`,
    dark: "dark",
  };
  // Dark edges are only worth naming when nothing else ruled the day out.
  const weatherOnly = Object.keys(counts).some((k) => k !== "dark" && (counts[k as keyof typeof counts] ?? 0) > 0);
  if (weatherOnly) delete counts.dark;
  const top = Object.entries(counts)
    .filter(([, n]) => (n ?? 0) > 0)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .slice(0, 2)
    .map(([k]) => phrase[k] ?? k);
  return top.length ? `${top.join(" or ")} in your free ${weatherOnly && f.counts.dark ? "daylight " : ""}hours` : "no valid slot";
}

function weatherPhrase(c: Cand): string {
  const w = c.weather;
  if (!w) return "";
  const temp = Math.round(w.tmin) === Math.round(w.tmax) ? `${Math.round(w.tmin)}°F` : `${Math.round(w.tmin)}–${Math.round(w.tmax)}°F`;
  const rain = w.rainMax > 0 ? `${Math.round(w.rainMax)}% rain chance` : "dry";
  return `${cap1(rain)}, ${temp}`;
}

interface ExplainInfo {
  ctx: Ctx;
  inst: Instance;
  cand: Cand;
  perDay: Map<number, { cands: Cand[]; fail: DayFailures }>;
  others: Placement[];
  hadOutdoor: boolean;
}

function explainSkippedDay(info: ExplainInfo, dayIdx: number): string {
  const { ctx, inst, perDay, others } = info;
  const d = perDay.get(dayIdx);
  if (!d) return "outside the planning window";
  const outdoorOnly = d.cands.filter((c) => !c.indoor);
  if (!d.cands.length || (outdoorMode(inst.tpl) !== false && !outdoorOnly.length && !info.cand.indoor)) {
    return dayFailurePhrase(ctx, d.fail);
  }
  const pool = outdoorOnly.length ? outdoorOnly : d.cands;
  const codes = new Map<string, number>();
  for (const c of pool) {
    const v = firstViolation(ctx, toPlacement(inst, c), others);
    if (v) codes.set(v, (codes.get(v) ?? 0) + 1);
  }
  if (codes.size && [...codes.values()].reduce((a, b) => a + b, 0) === pool.length) {
    const top = [...codes.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return describeConflict(top, ctx);
  }
  return "a better-scoring slot was available";
}

function reasonFor(info: ExplainInfo): string {
  const { ctx, inst, cand } = info;
  const tpl = inst.tpl;
  const day = ctx.days[cand.day];
  const parts: string[] = [];
  const mode = outdoorMode(tpl);

  if (!cand.indoor && mode !== false) {
    const wp = weatherPhrase(cand);
    if (wp) parts.push(wp);
    else if (!ctx.hasWeather) parts.push("Forecast unavailable, weather not checked");
  } else if (cand.indoor && mode === "prefer") {
    parts.push(
      info.hadOutdoor
        ? "Indoors (treadmill): the outdoor slots clashed with other sessions or rules"
        : `Indoors (treadmill): no dry daylight hour within ${ctx.prefs.outdoor_temp_f[0]}–${ctx.prefs.outdoor_temp_f[1]}°F fits your free time`,
    );
  }

  const pd = lookupPref(ctx.prefs.preferred_days, tpl);
  if (pd?.length) {
    const prefIdx = ctx.days.filter((d) => pd.includes(d.dow)).map((d) => d.idx);
    const firstChoice = pd.map((n) => ctx.days.find((d) => d.dow === n)).find((d) => d !== undefined);
    if (pd.includes(day.dow)) {
      if (firstChoice && firstChoice.idx !== cand.day) {
        parts.push(`${firstChoice.dow} ruled out (${explainSkippedDay(info, firstChoice.idx)})`);
      } else {
        parts.push(`your preferred day`);
      }
    } else {
      const why = prefIdx.map((i) => `${ctx.days[i].dow}: ${explainSkippedDay(info, i)}`);
      parts.push(why.length ? `off your preferred days (${why.join("; ")})` : "no preferred day in this window");
    }
  }

  const tod = lookupPref(ctx.prefs.preferred_time, tpl);
  const inAvoid = inAvoidWindow(ctx, tpl, day, cand.start, cand.end - cand.start);
  const avoidApplies = ctx.prefs.avoid_windows.some(
    (w) => (!w.days || w.days.includes(day.dow)) && (!w.sessions || w.sessions.includes(tpl.id) || w.sessions.includes(tpl.sport)),
  );
  if (tod && tod !== "any" && cand.parts.s2 === 1) parts.push(`${tod} as you prefer`);
  else if (inAvoid) parts.push("inside hours you asked to avoid: no better slot was open");
  else if (tod && tod !== "any") parts.push(`not ${tod}: no ${tod} slot worked`);
  if (avoidApplies && !inAvoid) parts.push("outside the hours you avoid");

  if (tpl.intensity === "hard") {
    if (day.readiness === "low") parts.push("readiness is low but no better day was open");
    if (day.phase && ctx.prefs.low_energy_phases.includes(day.phase)) {
      parts.push(`${day.phase} phase noted as low-energy; no comparable slot outside it`);
    } else if (ctx.prefs.weights.cycle > 0 && ctx.prefs.low_energy_phases.length) {
      const pdDays = pd?.length ? ctx.days.filter((d) => pd.includes(d.dow)) : [];
      const lowPref = pdDays.filter((d) => d.phase && ctx.prefs.low_energy_phases.includes(d.phase));
      if (lowPref.length) parts.push(`kept off low-energy phase days (${lowPref.map((d) => d.dow).join(", ")})`);
    }
  }

  if (inst.trim) {
    parts.push(`trimmed ${inst.trim.from_km}→${inst.trim.to_km} km for the weekly cap (${inst.trim.cap_km} km)`);
  }

  return parts.length ? cap1(parts.join("; ")) + "." : "Best open slot.";
}

function explainUnplaced(ctx: Ctx, inst: Instance, perDay: Map<number, { cands: Cand[]; fail: DayFailures }>, others: Placement[]): string {
  const anyValid = [...perDay.values()].some((d) => d.cands.length);
  if (!anyValid) {
    const groups = new Map<string, string[]>();
    for (const day of ctx.days) {
      const d = perDay.get(day.idx);
      if (!d) continue;
      const p = dayFailurePhrase(ctx, d.fail);
      const l = groups.get(p) ?? [];
      l.push(day.dow);
      groups.set(p, l);
    }
    const desc = [...groups.entries()].map(([p, days]) => `${p} (${dayRanges(days)})`).join("; ");
    const outdoorNote = outdoorMode(inst.tpl) === true ? " It is marked outdoor-only, so no treadmill fallback." : "";
    return `No valid slot: ${desc}.${outdoorNote}`;
  }
  const codes = new Map<string, number>();
  for (const d of perDay.values()) {
    for (const c of d.cands) {
      const v = firstViolation(ctx, toPlacement(inst, c), others);
      if (v) codes.set(v, (codes.get(v) ?? 0) + 1);
    }
  }
  const top = [...codes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([c]) => describeConflict(c, ctx));
  return `Every open slot breaks a hard rule: ${top.join("; ") || "conflicts with other sessions"}.`;
}

// ---------------------------------------------------------------- shared

function genCandidates(ctx: Ctx, inst: Instance, minDay = 0) {
  const perDay = new Map<number, { cands: Cand[]; fail: DayFailures }>();
  const all: Cand[] = [];
  for (const day of ctx.days) {
    if (day.idx < minDay) continue;
    const r = candidatesOnDay(ctx, inst, day);
    perDay.set(day.idx, r);
    all.push(...r.cands);
  }
  return { perDay, all };
}

function toSession(ctx: Ctx, inst: Instance, c: Cand, reason: string): PlannedSession {
  const date = ctx.days[c.day].date;
  return {
    id: inst.key,
    type: inst.tpl.id,
    sport: inst.tpl.sport,
    intensity: inst.tpl.intensity,
    date,
    start: localToIso(date, c.start, ctx.tz),
    end: localToIso(date, c.end, ctx.tz),
    indoor: c.indoor,
    duration_min: c.end - c.start,
    ...(inst.distance !== undefined ? { distance_km: inst.distance } : {}),
    reason,
  };
}

function sortSessions(list: PlannedSession[]) {
  return list.sort((a, b) => a.start.localeCompare(b.start));
}

// ---------------------------------------------------------------- plan_week

export interface PlanWeekInput {
  week_start: string;
  busy_blocks?: BusyBlock[];
  template: Template;
  prefs?: Prefs;
  weather_windows?: WeatherWindows;
  timezone?: string;
  cycle_phase?: PerDay<CyclePhase>;
  readiness?: PerDay<Readiness>;
  recent_load?: RecentLoad;
  now?: string;
  /** Number of days to plan from week_start (1–14). */
  days?: number;
  /** Sessions already decided (on the calendar or approved): never moved, but every rule counts them. */
  keep?: PlannedSession[];
}

export function planWeek(input: PlanWeekInput): PlanResult {
  const ctx = buildCtx({
    start: input.week_start,
    numDays: input.days ?? 7,
    busy_blocks: input.busy_blocks,
    weather_windows: input.weather_windows,
    timezone: input.timezone,
    prefs: input.prefs,
    template: input.template,
    readiness: input.readiness,
    cycle_phase: input.cycle_phase,
    now: input.now,
  });
  const { kept, dropped } = applyLoadCap(expandTemplate(input.template), input.recent_load, ctx.prefs.max_weekly_increase_pct, ctx.warnings);
  const step = ctx.prefs.duration_step_min;
  if (step && step > 0) for (const inst of kept) inst.duration = Math.ceil(inst.duration / step) * step;
  if (input.recent_load?.missed_last_week?.length) {
    ctx.warnings.push(`Missed last week (no matching Strava activity): ${input.recent_load.missed_last_week.join(", ")}.`);
  }

  const gen = new Map<string, ReturnType<typeof genCandidates>>();
  const items: SearchItem[] = kept.map((inst) => {
    const g = genCandidates(ctx, inst);
    gen.set(inst.key, g);
    return { inst, cands: pruneCands(g.all) };
  });
  const fixed = keptSessions(ctx, input);
  const res = search(ctx, items, fixed.map((f) => f.placement));
  if (!res.exhausted) ctx.warnings.push("Search hit its time budget; the plan is valid but may not be the best possible.");

  const out = finish(ctx, input.week_start, kept, gen, res.chosen, fixed, dropped, input);
  // Kept sessions shaped the plan but are already decided, so they are not returned as new.
  const keptSet = new Set(fixed.map((f) => f.session));
  out.sessions = out.sessions.filter((s) => !keptSet.has(s));
  if (fixed.length) out.warnings.push(`Planned around ${fixed.length} session${fixed.length === 1 ? "" : "s"} you already have; those were left where they are.`);
  return out;
}

/** Turn already-decided sessions into fixed placements (days may fall outside the range). */
function keptSessions(ctx: Ctx, input: PlanWeekInput): { session: PlannedSession; placement: Placement }[] {
  const tz = ctx.tz;
  const tplById = new Map(input.template.sessions.map((t) => [t.id, t]));
  return (input.keep ?? []).map((s) => {
    const a = isoToLocal(s.start, tz), z = isoToLocal(s.end, tz);
    const tpl = tplById.get(s.type);
    return {
      session: s,
      placement: {
        key: `kept:${s.id}`, tplId: s.type, sport: s.sport, intensity: s.intensity,
        muscles: tpl?.muscle_groups ?? [], travel: tpl?.travel_min ?? 0,
        day: dayDiff(input.week_start, a.date), start: a.minutes,
        end: a.minutes + (dayDiff(a.date, z.date) * 1440 + z.minutes - a.minutes),
      },
    };
  });
}

function finish(
  ctx: Ctx,
  weekStart: string,
  instances: Instance[],
  gen: Map<string, ReturnType<typeof genCandidates>>,
  chosen: Map<string, Cand | null>,
  fixed: { session: PlannedSession; placement: Placement }[],
  dropped: Unplaced[],
  input: { weather_windows?: WeatherWindows; readiness?: unknown; cycle_phase?: unknown; recent_load?: unknown },
): PlanResult {
  const placements: Placement[] = fixed.map((f) => f.placement);
  for (const inst of instances) {
    const c = chosen.get(inst.key);
    if (c) placements.push(toPlacement(inst, c));
  }
  const sessions: PlannedSession[] = fixed.map((f) => f.session);
  const unplaced: Unplaced[] = [...dropped];
  for (const inst of instances) {
    const c = chosen.get(inst.key);
    const g = gen.get(inst.key)!;
    const others = placements.filter((p) => p.key !== inst.key);
    if (c) {
      const hadOutdoor = g.all.some((x) => !x.indoor);
      sessions.push(toSession(ctx, inst, c, reasonFor({ ctx, inst, cand: c, perDay: g.perDay, others, hadOutdoor })));
    } else {
      unplaced.push({ id: inst.key, type: inst.tpl.id, reason: explainUnplaced(ctx, inst, g.perDay, others) });
    }
  }
  if (ctx.rules.some((r) => r.type === "order") && !orderScore(ctx, placements).inOrder) {
    ctx.warnings.push("Gym sessions could not all follow the template's order this week.");
  }
  return {
    week_start: weekStart,
    timezone: ctx.tz,
    sessions: sortSessions(sessions),
    unplaced,
    warnings: ctx.warnings,
    inputs_used: {
      weather: ctx.hasWeather,
      readiness: input.readiness !== undefined,
      cycle_phase: input.cycle_phase !== undefined,
      recent_load: input.recent_load !== undefined,
    },
  };
}

// ---------------------------------------------------------------- replan_day

export interface ReplanDayInput {
  date: string;
  current_plan: { sessions: PlannedSession[]; week_start?: string } | PlannedSession[];
  template: Template;
  prefs?: Prefs;
  busy_blocks?: BusyBlock[];
  weather_windows?: WeatherWindows;
  timezone?: string;
  readiness?: PerDay<Readiness>;
  cycle_phase?: PerDay<CyclePhase>;
  missed_session_ids?: string[];
  change_note?: string;
  now?: string;
}

export interface Change {
  action: "move" | "reschedule_missed" | "drop";
  session_id: string;
  type: string;
  from?: { start: string; end: string; indoor: boolean };
  to?: { start: string; end: string; indoor: boolean };
  reason: string;
}

export interface ReplanResult {
  date: string;
  changes: Change[];
  plan: PlanResult;
  summary: string;
}

const MOVE_PENALTY = 5;
const FILL_BONUS = 0.2;

export function replanDay(input: ReplanDayInput): ReplanResult {
  const current = Array.isArray(input.current_plan) ? input.current_plan : input.current_plan.sessions;
  if (!current.length) throw new Error("current_plan has no sessions.");
  const tz = input.timezone ?? input.weather_windows?.timezone;
  if (!tz) throw new Error("A time zone is needed: pass weather_windows or timezone.");
  const dates = current.map((s) => isoToLocal(s.start, tz).date).sort();
  const weekStart =
    (!Array.isArray(input.current_plan) && input.current_plan.week_start) || (dates[0] < input.date ? dates[0] : input.date);
  const numDays = Math.max(7, dayDiff(weekStart, dates[dates.length - 1]) + 1, dayDiff(weekStart, input.date) + 1);

  const ctx = buildCtx({
    start: weekStart,
    numDays,
    busy_blocks: input.busy_blocks,
    weather_windows: input.weather_windows,
    timezone: tz,
    prefs: input.prefs,
    template: input.template,
    readiness: input.readiness,
    readinessDate: input.date,
    cycle_phase: input.cycle_phase,
    now: input.now,
  });
  const today = dayDiff(weekStart, input.date);
  const tplById = new Map(input.template.sessions.map((t) => [t.id, t]));
  const prio = new Map(input.template.sessions.map((t, i) => [t.id, templatePriority(i, input.template.sessions.length)]));
  const missed = new Set(input.missed_session_ids ?? []);
  const lowToday = ctx.days[today]?.readiness === "low";

  const fixed: { session: PlannedSession; placement: Placement }[] = [];
  const free: Instance[] = [];
  const mustMove = new Map<string, string>(); // key → why
  const originals = new Map<string, PlannedSession>();

  for (const s of current) {
    const loc = isoToLocal(s.start, tz);
    const locEnd = isoToLocal(s.end, tz);
    const day = dayDiff(weekStart, loc.date);
    const tpl = tplById.get(s.type);
    const isMissed = missed.has(s.id) || missed.has(s.type);
    if (isMissed && day < today) {
      if (!tpl) continue;
      free.push({ key: s.id, tpl, duration: s.duration_min, distance: s.distance_km, priority: prio.get(tpl.id) });
      originals.set(s.id, s);
      mustMove.set(s.id, "missed");
      continue;
    }
    if (day < today || !tpl) {
      fixed.push({
        session: s,
        placement: {
          key: s.id, tplId: s.type, sport: s.sport, intensity: s.intensity,
          muscles: tpl?.muscle_groups ?? [], travel: tpl?.travel_min ?? 0, day, start: loc.minutes,
          end: loc.minutes + (dayDiff(loc.date, locEnd.date) * 1440 + locEnd.minutes - loc.minutes),
        },
      });
      continue;
    }
    const inst: Instance = {
      key: s.id, tpl, duration: s.duration_min, distance: s.distance_km, priority: prio.get(tpl.id),
      origin: { day, start: loc.minutes, indoor: s.indoor },
    };
    if (lowToday && tpl.intensity === "hard") {
      inst.forbidDays = new Set([today]);
      if (day === today) mustMove.set(s.id, "readiness");
    }
    free.push(inst);
    originals.set(s.id, s);
  }

  // Easy sessions may slide into a day vacated by a hard session at no cost.
  if (lowToday && [...mustMove.values()].includes("readiness")) {
    for (const inst of free) if (inst.tpl.intensity === "easy") inst.freeMoveDays = new Set([today]);
  }

  const fixedPlacements = fixed.map((f) => f.placement);
  const gen = new Map<string, ReturnType<typeof genCandidates>>();
  const items: SearchItem[] = free.map((inst) => {
    const g = genCandidates(ctx, inst, today);
    gen.set(inst.key, g);
    const atOrigin = (c: Cand) =>
      !!inst.origin && c.day === inst.origin.day && c.start === inst.origin.start && c.indoor === inst.origin.indoor;
    if (inst.origin && !g.all.some(atOrigin) && !mustMove.has(inst.key)) {
      mustMove.set(inst.key, "invalid");
    }
    const cands = g.all.map((c) => {
      let base = c.base;
      if (inst.origin && !atOrigin(c)) {
        base += inst.freeMoveDays?.has(c.day) ? FILL_BONUS : -MOVE_PENALTY;
      }
      return { ...c, base };
    });
    return { inst, cands: pruneCands(cands, 5, atOrigin) };
  });

  const res = search(ctx, items, fixedPlacements);
  const plan = finish(ctx, weekStart, free, gen, res.chosen, fixed, [], input);

  // Describe what changed.
  const changes: Change[] = [];
  const byId = new Map(plan.sessions.map((s) => [s.id, s]));
  for (const inst of free) {
    const before = originals.get(inst.key)!;
    const after = byId.get(inst.key);
    const from = { start: before.start, end: before.end, indoor: before.indoor };
    const why = mustMove.get(inst.key);
    if (!after) {
      const u = plan.unplaced.find((x) => x.id === inst.key);
      changes.push({ action: "drop", session_id: inst.key, type: inst.tpl.id, from, reason: u?.reason ?? "No valid slot left this week." });
      continue;
    }
    const moved = after.start !== before.start || after.indoor !== before.indoor;
    if (!moved && why !== "missed") continue;
    const to = { start: after.start, end: after.end, indoor: after.indoor };
    let lead: string;
    if (why === "missed") lead = `Missed on ${prettyDate(before.date)}; rescheduled to ${prettyDate(after.date)} ${hhmm(isoToLocal(after.start, tz).minutes)}`;
    else if (why === "readiness") lead = `Readiness is low today, so this hard session moves to ${prettyDate(after.date)}`;
    else if (why === "invalid") lead = invalidLead(ctx, inst, before, tz);
    else if (inst.freeMoveDays?.has(dayDiff(weekStart, after.date))) lead = "Takes the slot freed by the moved hard session (easy effort suits low readiness)";
    else lead = "Moved to make room for the sessions above";
    changes.push({ action: why === "missed" ? "reschedule_missed" : "move", session_id: inst.key, type: inst.tpl.id, from, to, reason: `${lead}. ${after.reason}` });
  }

  const summary = changes.length
    ? changes.map((c) => `${c.session_id}: ${c.action === "drop" ? "dropped" : `${c.action === "move" ? "move" : "reschedule"} → ${c.to?.start}`}`).join("; ")
    : `No change needed${input.change_note ? ` for "${input.change_note}"` : ""}: today's sessions still pass every hard rule.`;
  return { date: input.date, changes, plan, summary };
}

function invalidLead(ctx: Ctx, inst: Instance, before: PlannedSession, tz: string): string {
  const loc = isoToLocal(before.start, tz);
  const day = ctx.days[dayDiff(ctx.start, loc.date)];
  const end = loc.minutes + inst.duration;
  const abs = day.idx * 1440;
  const buf = Math.max(ctx.prefs.buffer_min, inst.tpl.travel_min ?? 0);
  if (ctx.busy.some(([s, e]) => s - buf < abs + end && abs + loc.minutes < e + buf)) {
    return "A new calendar commitment now overlaps the old slot";
  }
  if (!before.indoor && day.weather) {
    const [lo, hi] = ctx.prefs.outdoor_temp_f;
    for (let h = Math.floor(loc.minutes / 60); h * 60 < end; h++) {
      const w = day.weather.hours.get(h);
      if (!w) continue;
      if (w.rain_pct >= ctx.prefs.rain_tolerance_pct || w.precip_mm >= 0.5) return `The forecast now shows rain (${w.rain_pct}%) at ${w.hour}`;
      if (w.temp_f > hi) return `The forecast is now ${w.temp_f}°F at ${w.hour}, above your ${hi}°F max`;
      if (w.temp_f < lo) return `The forecast is now ${w.temp_f}°F at ${w.hour}, below your ${lo}°F min`;
    }
    if (loc.minutes < day.weather.sunrise || end > day.weather.sunset) return "The old slot is now outside daylight";
  }
  return "The old slot no longer passes the hard rules";
}

