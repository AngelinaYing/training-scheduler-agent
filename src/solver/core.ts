// Solver core: builds the planning context, generates candidate slots that
// pass the per-slot hard constraints (H1–H4), and searches for the assignment
// that places the most sessions and then maximizes the soft score, while
// keeping the cross-session hard constraints (H5, H6, H8).

import {
  addDays,
  dayDiff,
  dayName,
  isoToLocal,
  isValidTimeZone,
  parseHHMM,
} from "../time.ts";
import {
  DEFAULT_WEIGHTS,
  type BusyBlock,
  type CyclePhase,
  type DayName,
  type Intensity,
  type PerDay,
  type Prefs,
  type Readiness,
  type ResolvedPrefs,
  type Template,
  type TemplateRule,
  type TemplateSession,
  type TimeOfDay,
  type WeatherHour,
  type WeatherWindows,
} from "../types.ts";

// ---------------------------------------------------------------- context

export interface DayWeather {
  sunrise: number;
  sunset: number;
  hours: Map<number, WeatherHour>;
}

export interface DayCtx {
  idx: number;
  date: string;
  dow: DayName;
  weather?: DayWeather;
  readiness?: Readiness;
  phase?: CyclePhase;
}

export interface Ctx {
  tz: string;
  start: string; // first date
  days: DayCtx[];
  /** Busy intervals on the absolute timeline (day idx * 1440 + minutes). */
  busy: [number, number][];
  prefs: ResolvedPrefs;
  rules: TemplateRule[];
  hasWeather: boolean;
  /** Absolute timeline minute before which no slot may start. */
  notBefore: number;
  warnings: string[];
}

export function resolvePrefs(p: Prefs | undefined): ResolvedPrefs {
  const prefs = p ?? {};
  const weights = { ...DEFAULT_WEIGHTS, ...(prefs.weights ?? {}) };
  return {
    outdoor_temp_f: prefs.outdoor_temp_f ?? [35, 75],
    rain_tolerance_pct: prefs.rain_tolerance_pct ?? 40,
    wind_max_mph: prefs.wind_max_mph ?? 20,
    earliest_min: parseHHMM(prefs.earliest_start ?? "06:00"),
    latest_min: parseHHMM(prefs.latest_end ?? "21:00"),
    preferred_time: prefs.preferred_time ?? {},
    preferred_days: prefs.preferred_days ?? {},
    buffer_min: prefs.buffer_min ?? 30,
    max_sessions_per_day: prefs.max_sessions_per_day ?? 2,
    max_weekly_increase_pct: prefs.max_weekly_increase_pct ?? 10,
    low_energy_phases: prefs.low_energy_phases ?? [],
    weights,
    slot_step_min: prefs.slot_step_min ?? 30,
    avoid_windows: (prefs.avoid_windows ?? []).map((w) => ({
      days: w.days,
      from: parseHHMM(w.from),
      to: parseHHMM(w.to),
      sessions: w.sessions,
    })),
    duration_step_min: prefs.duration_step_min,
  };
}

function perDay<T>(value: PerDay<T> | undefined, date: string, firstDate: string, scalarAppliesTo: "first" | "all"): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "object") return (value as Record<string, T>)[date];
  if (scalarAppliesTo === "all" || date === firstDate) return value as T;
  return undefined;
}

export interface CtxInput {
  start: string;
  numDays: number;
  busy_blocks?: BusyBlock[];
  weather_windows?: WeatherWindows;
  timezone?: string;
  prefs?: Prefs;
  template: Template;
  readiness?: PerDay<Readiness>;
  /** Day a scalar readiness applies to (defaults to the first day). */
  readinessDate?: string;
  cycle_phase?: PerDay<CyclePhase>;
  now?: string;
}

export function buildCtx(input: CtxInput): Ctx {
  const warnings: string[] = [];
  const tz = input.timezone ?? input.weather_windows?.timezone;
  if (!tz) throw new Error("A time zone is needed: pass weather_windows (it carries one) or timezone.");
  if (!isValidTimeZone(tz)) throw new Error(`Unknown time zone "${tz}"`);
  const prefs = resolvePrefs(input.prefs);

  const wByDate = new Map<string, DayWeather>();
  for (const d of input.weather_windows?.days ?? []) {
    const hours = new Map<number, WeatherHour>();
    for (const h of d.hours) hours.set(Number(h.hour.slice(0, 2)), h);
    wByDate.set(d.date, { sunrise: parseHHMM(d.sunrise), sunset: parseHHMM(d.sunset), hours });
  }
  const hasWeather = wByDate.size > 0;
  if (!hasWeather) warnings.push("No forecast available: outdoor sessions were placed without weather or daylight checks (H2/H3 skipped).");

  const readinessFirst = input.readinessDate ?? input.start;
  const days: DayCtx[] = [];
  const missingWeather: string[] = [];
  for (let i = 0; i < input.numDays; i++) {
    const date = addDays(input.start, i);
    const weather = wByDate.get(date);
    if (hasWeather && !weather) missingWeather.push(date);
    days.push({
      idx: i,
      date,
      dow: dayName(date),
      weather,
      readiness: perDay(input.readiness, date, readinessFirst, "first"),
      phase: perDay(input.cycle_phase, date, input.start, "all"),
    });
  }
  if (missingWeather.length) {
    warnings.push(`No forecast for ${missingWeather.join(", ")}: outdoor sessions there were not weather-checked.`);
  }

  const busy: [number, number][] = [];
  for (const b of input.busy_blocks ?? []) {
    const s = isoToLocal(b.start, tz);
    const e = isoToLocal(b.end, tz);
    const a = dayDiff(input.start, s.date) * 1440 + s.minutes;
    let z = dayDiff(input.start, e.date) * 1440 + e.minutes;
    if (z <= a) z = a + 1;
    if (z < -1440 || a > input.numDays * 1440 + 1440) continue;
    busy.push([a, z]);
  }
  busy.sort((x, y) => x[0] - y[0]);

  let notBefore = -Infinity;
  if (input.now) {
    const n = isoToLocal(input.now, tz);
    notBefore = dayDiff(input.start, n.date) * 1440 + n.minutes;
  }

  return {
    tz,
    start: input.start,
    days,
    busy,
    prefs,
    rules: input.template.rules ?? [],
    hasWeather,
    notBefore,
    warnings,
  };
}

// ---------------------------------------------------------------- instances

export interface Instance {
  key: string;
  tpl: TemplateSession;
  duration: number;
  distance?: number;
  /** Set when H7 trimmed this session. */
  trim?: { from_km: number; to_km: number; cap_km: number; avg_km: number };
  /** Replan: where the session sat before, if it may stay there. */
  origin?: { day: number; start: number; indoor: boolean };
  /** 0–2: earlier template sessions win when not everything fits. */
  priority?: number;
  /** Replan: days this session may not use. */
  forbidDays?: Set<number>;
  /** Replan: placing it on these days costs no move penalty. */
  freeMoveDays?: Set<number>;
}

export function expandTemplate(template: Template): Instance[] {
  const out: Instance[] = [];
  const count = template.sessions.length;
  for (const [idx, tpl] of template.sessions.entries()) {
    const priority = templatePriority(idx, count);
    const n = Math.max(0, Math.round(tpl.per_week ?? 1));
    for (let i = 1; i <= n; i++) {
      out.push({
        key: n > 1 ? `${tpl.id}#${i}` : tpl.id,
        tpl,
        duration: tpl.duration_min,
        distance: tpl.distance_km,
        priority,
      });
    }
  }
  return out;
}

export function templatePriority(idx: number, n: number): number {
  return n > 1 ? 2 * (1 - idx / (n - 1)) : 0;
}

export function outdoorMode(tpl: TemplateSession): true | false | "prefer" {
  if (tpl.outdoor === "prefer") return "prefer";
  return tpl.outdoor === true;
}

// ---------------------------------------------------------------- candidates

export type FailCode = "busy" | "past" | "rain" | "too_hot" | "too_cold" | "dark" | "readiness";

export interface Cand {
  day: number;
  start: number; // minutes in day
  end: number;
  indoor: boolean;
  base: number; // separable soft score (S1–S5) minus penalties
  parts: { s1: number; s2: number; s3: number; s4: number; s5: number };
  weather?: { tmin: number; tmax: number; rainMax: number; windMax: number; score: number };
}

export interface DayFailures {
  /** Count of start times rejected, by the first reason found. */
  counts: Partial<Record<FailCode, number>>;
  total: number;
  valid: number;
}

function timeOfDay(min: number): TimeOfDay {
  if (min < 12 * 60) return "morning";
  if (min < 17 * 60) return "afternoon";
  return "evening";
}

export function lookupPref<T>(map: Record<string, T>, tpl: TemplateSession): T | undefined {
  return map[tpl.id] ?? map[tpl.sport];
}

/** Check H2/H3 for an outdoor slot; returns the failing code or the weather summary. */
export function outdoorCheck(
  ctx: Ctx,
  day: DayCtx,
  start: number,
  end: number,
): { fail: FailCode } | { ok: true; weather?: Cand["weather"] } {
  if (!ctx.hasWeather || !day.weather) return { ok: true };
  const w = day.weather;
  if (start < w.sunrise || end > w.sunset) return { fail: "dark" };
  const [lo, hi] = ctx.prefs.outdoor_temp_f;
  let tmin = Infinity, tmax = -Infinity, rainMax = 0, windMax = 0, scoreSum = 0, n = 0;
  for (let h = Math.floor(start / 60); h * 60 < end; h++) {
    const hour = w.hours.get(h);
    if (!hour) return { fail: "dark" }; // outside the forecast window
    if (hour.rain_pct >= ctx.prefs.rain_tolerance_pct || hour.precip_mm >= 0.5 || hour.flags.includes("rain")) {
      return { fail: "rain" };
    }
    if (hour.temp_f > hi) return { fail: "too_hot" };
    if (hour.temp_f < lo) return { fail: "too_cold" };
    tmin = Math.min(tmin, hour.temp_f);
    tmax = Math.max(tmax, hour.temp_f);
    rainMax = Math.max(rainMax, hour.rain_pct);
    windMax = Math.max(windMax, hour.wind_mph);
    scoreSum += hour.score;
    n++;
  }
  return { ok: true, weather: { tmin, tmax, rainMax, windMax, score: n ? scoreSum / n : 0 } };
}

/** Busy times need max(buffer, travel) of free time on either side of a session. */
export function busyOverlap(ctx: Ctx, a: number, z: number, travel = 0): boolean {
  const buf = Math.max(ctx.prefs.buffer_min, travel);
  for (const [s, e] of ctx.busy) {
    if (s - buf < z && a < e + buf) return true;
    if (s > z + buf) break;
  }
  return false;
}

export const INDOOR_FALLBACK_PENALTY = 1;

/** True if [start, start+duration) overlaps one of the user's avoid windows for this session. */
export function inAvoidWindow(ctx: Ctx, tpl: TemplateSession, day: DayCtx, start: number, duration: number): boolean {
  const end = start + duration;
  return ctx.prefs.avoid_windows.some(
    (w) =>
      (!w.days || w.days.includes(day.dow)) &&
      (!w.sessions || w.sessions.includes(tpl.id) || w.sessions.includes(tpl.sport)) &&
      start < w.to &&
      w.from < end,
  );
}

export function scoreParts(ctx: Ctx, inst: Instance, day: DayCtx, start: number, indoor: boolean, weatherScore?: number) {
  const tpl = inst.tpl;
  const mode = outdoorMode(tpl);
  let s1 = 1;
  if (mode !== false) {
    if (indoor) s1 = 0;
    else s1 = weatherScore !== undefined ? weatherScore / 100 : 0.5;
  }
  const tod = lookupPref(ctx.prefs.preferred_time, tpl);
  const s2 = inAvoidWindow(ctx, tpl, day, start, inst.duration)
    ? 0
    : !tod || tod === "any" || tod === timeOfDay(start) ? 1 : 0;
  const pd = lookupPref(ctx.prefs.preferred_days, tpl);
  const s3 = !pd || pd.length === 0 || pd.includes(day.dow) ? 1 : 0;
  const hard = tpl.intensity === "hard";
  const s4 = hard && day.readiness === "low" ? 0 : 1;
  const s5 = hard && day.phase && ctx.prefs.low_energy_phases.includes(day.phase) ? 0 : 1;
  return { s1, s2, s3, s4, s5 };
}

export function weigh(ctx: Ctx, p: { s1: number; s2: number; s3: number; s4: number; s5: number }): number {
  const w = ctx.prefs.weights;
  return w.weather * p.s1 + w.preferred_time * p.s2 + w.preferred_days * p.s3 + w.recovery * p.s4 + w.cycle * p.s5;
}

/** All candidate slots for an instance on one day, plus why the others failed. */
export function candidatesOnDay(ctx: Ctx, inst: Instance, day: DayCtx): { cands: Cand[]; fail: DayFailures } {
  const { earliest_min, latest_min, slot_step_min } = ctx.prefs;
  const mode = outdoorMode(inst.tpl);
  const cands: Cand[] = [];
  const fail: DayFailures = { counts: {}, total: 0, valid: 0 };
  const bump = (c: FailCode) => (fail.counts[c] = (fail.counts[c] ?? 0) + 1);

  for (let start = earliest_min; start + inst.duration <= latest_min; start += slot_step_min) {
    const end = start + inst.duration;
    fail.total++;
    const abs = day.idx * 1440 + start;
    if (abs < ctx.notBefore) { bump("past"); continue; }
    if (inst.forbidDays?.has(day.idx)) { bump("readiness"); continue; }
    if (busyOverlap(ctx, abs, day.idx * 1440 + end, inst.tpl.travel_min ?? 0)) { bump("busy"); continue; }

    let placed = false;
    if (mode !== false) {
      const chk = outdoorCheck(ctx, day, start, end);
      if ("ok" in chk) {
        const parts = scoreParts(ctx, inst, day, start, false, chk.weather?.score);
        cands.push({ day: day.idx, start, end, indoor: false, base: weigh(ctx, parts), parts, weather: chk.weather });
        placed = true;
      } else {
        bump(chk.fail);
      }
    }
    if (mode === false || (mode === "prefer" && !placed)) {
      const parts = scoreParts(ctx, inst, day, start, true);
      const penalty = mode === "prefer" ? INDOOR_FALLBACK_PENALTY : 0;
      cands.push({ day: day.idx, start, end, indoor: true, base: weigh(ctx, parts) - penalty, parts });
      placed = true;
    }
    if (placed) fail.valid++;
  }
  return { cands, fail };
}

// ---------------------------------------------------------------- placements & pairwise rules

export interface Placement {
  key: string;
  tplId: string;
  sport: string;
  intensity: Intensity;
  muscles: string[];
  /** One-way travel minutes (0 = starts from where you are). */
  travel?: number;
  day: number;
  start: number;
  end: number;
}

export function toPlacement(inst: Instance, c: { day: number; start: number; end: number }): Placement {
  return {
    key: inst.key,
    tplId: inst.tpl.id,
    sport: inst.tpl.sport,
    intensity: inst.tpl.intensity,
    muscles: inst.tpl.muscle_groups ?? [],
    travel: inst.tpl.travel_min ?? 0,
    day: c.day,
    start: c.start,
    end: c.end,
  };
}

/** Pairwise hard constraints (H5 hard-per-day, H6, H8, no overlap). Returns a violation code or null. */
export function conflict(ctx: Ctx, a: Placement, b: Placement): string | null {
  const sameDay = a.day === b.day;
  if (sameDay) {
    const buf = Math.max(ctx.prefs.buffer_min, a.travel ?? 0, b.travel ?? 0);
    if (a.start < b.end + buf && b.start < a.end + buf) return "overlap";
    if (a.intensity === "hard" && b.intensity === "hard") return "two_hard_same_day";
  }
  if (Math.abs(a.day - b.day) === 1 && a.intensity === "hard" && b.intensity === "hard") return "hard_consecutive";
  for (const r of ctx.rules) {
    switch (r.type) {
      case "not_day_before":
        if ((a.tplId === r.session && b.tplId === r.target && b.day - a.day === 1) ||
            (b.tplId === r.session && a.tplId === r.target && a.day - b.day === 1)) {
          return `not_day_before:${r.session}:${r.target}`;
        }
        break;
      case "not_same_day":
        if (sameDay && ((a.tplId === r.session && b.tplId === r.target) || (a.tplId === r.target && b.tplId === r.session))) {
          return `not_same_day:${r.session}:${r.target}`;
        }
        break;
      case "min_gap_hours": {
        const involves = (p: Placement) =>
          (r.session !== undefined && p.tplId === r.session) ||
          (r.muscle_group !== undefined && p.muscles.includes(r.muscle_group));
        if (involves(a) && involves(b)) {
          const aS = a.day * 1440 + a.start, aE = a.day * 1440 + a.end;
          const bS = b.day * 1440 + b.start, bE = b.day * 1440 + b.end;
          const gap = aS >= bE ? aS - bE : bS >= aE ? bS - aE : -1;
          if (gap < r.hours * 60) return `min_gap:${r.session ?? r.muscle_group}:${r.hours}`;
        }
        break;
      }
      case "order":
        break; // soft (S7)
    }
  }
  return null;
}

export function describeConflict(code: string, ctx: Ctx): string {
  const [kind, x, y] = code.split(":");
  switch (kind) {
    case "overlap": return "it would overlap another session";
    case "two_hard_same_day": return "it would put two hard sessions on one day";
    case "hard_consecutive": return "it would put hard sessions on back-to-back days";
    case "max_per_day": return `it would exceed ${ctx.prefs.max_sessions_per_day} sessions a day`;
    case "not_day_before": return `${x} can't be the day before ${y}`;
    case "not_same_day": return `${x} and ${y} can't share a day`;
    case "min_gap": return `${x} needs ${y}h between sessions`;
    default: return code;
  }
}

/** First violation of placing p next to the others, counting per-day limits. */
export function firstViolation(ctx: Ctx, p: Placement, others: Placement[]): string | null {
  let sameDay = 0;
  for (const o of others) {
    if (o.key === p.key) continue;
    const c = conflict(ctx, p, o);
    if (c) return c;
    if (o.day === p.day) sameDay++;
  }
  if (sameDay + 1 > ctx.prefs.max_sessions_per_day) return "max_per_day";
  return null;
}

// ---------------------------------------------------------------- non-separable soft terms

/** S6 (spread) + S7 (order) for a full assignment, already weighted. */
export function globalScore(ctx: Ctx, placed: Placement[]): number {
  const w = ctx.prefs.weights;
  let total = 0;
  if (w.spread > 0) {
    const bySport = new Map<string, number[]>();
    for (const p of placed) {
      const l = bySport.get(p.sport) ?? [];
      l.push(p.day);
      bySport.set(p.sport, l);
    }
    for (const days of bySport.values()) {
      const n = days.length;
      if (n < 2) { total += w.spread * n; continue; }
      days.sort((a, b) => a - b);
      let minGap = Infinity;
      for (let i = 1; i < n; i++) minGap = Math.min(minGap, days[i] - days[i - 1]);
      const ideal = ctx.days.length / n;
      total += w.spread * n * Math.min(1, minGap / Math.max(1, Math.floor(ideal)));
    }
  }
  if (w.order > 0) total += w.order * orderScore(ctx, placed).weightedCount;
  return total;
}

export function orderScore(ctx: Ctx, placed: Placement[]): { weightedCount: number; inOrder: boolean } {
  let weightedCount = 0;
  let inOrder = true;
  for (const r of ctx.rules) {
    if (r.type !== "order" || r.sequence.length < 2) continue;
    const seq = r.sequence;
    const list = placed
      .filter((p) => seq.includes(p.tplId))
      .sort((a, b) => a.day * 1440 + a.start - (b.day * 1440 + b.start));
    if (!list.length) continue;
    // The week starts at the head of the sequence, then cycles (push → pull → legs → push …).
    let good = seq.indexOf(list[0].tplId) === 0 ? 1 : 0;
    for (let i = 1; i < list.length; i++) {
      const prev = seq.indexOf(list[i - 1].tplId);
      const next = seq.indexOf(list[i].tplId);
      if (next === (prev + 1) % seq.length) good++;
    }
    if (good < list.length) inOrder = false;
    weightedCount += good;
  }
  return { weightedCount, inOrder };
}

// ---------------------------------------------------------------- search

export interface SearchItem {
  inst: Instance;
  cands: Cand[];
}

export interface SearchResult {
  chosen: Map<string, Cand | null>;
  nodes: number;
  exhausted: boolean;
}

const PLACE_VALUE = 100;

/** Keep the strongest few, time-diverse candidates per day to bound branching. */
export function pruneCands(cands: Cand[], perDay = 5, keep?: (c: Cand) => boolean): Cand[] {
  const byDay = new Map<number, Cand[]>();
  for (const c of cands) {
    const l = byDay.get(c.day) ?? [];
    l.push(c);
    byDay.set(c.day, l);
  }
  const out: Cand[] = [];
  for (const list of byDay.values()) {
    list.sort((a, b) => b.base - a.base || a.start - b.start);
    const picked: Cand[] = [];
    for (const c of list) {
      if (picked.length >= perDay) break;
      if (picked.every((p) => Math.abs(p.start - c.start) >= 90 || p.indoor !== c.indoor)) picked.push(c);
    }
    for (const c of list) if (keep?.(c) && !picked.includes(c)) picked.push(c);
    out.push(...picked);
  }
  return out.sort((a, b) => b.base - a.base || a.day - b.day || a.start - b.start);
}

export function search(ctx: Ctx, items: SearchItem[], fixed: Placement[], nodeLimit = 200_000): SearchResult {
  const free = searchOnce(ctx, items, fixed, nodeLimit, null);
  // S7 is weighed only at the leaves, so also search with the template's order
  // as a filter and keep whichever full assignment scores higher.
  const seqs = ctx.rules.filter((r): r is Extract<TemplateRule, { type: "order" }> => r.type === "order");
  const singles = seqs.filter((r) => r.sequence.every((id) => items.filter((it) => it.inst.tpl.id === id).length <= 1));
  if (!singles.length) return free;
  // Only an ordered plan that can beat the free one matters: prune below that.
  const floor = fullScore(ctx, items, fixed, free);
  const ordered = searchOnce(ctx, items, fixed, Math.min(nodeLimit, 50_000), singles.map((r) => r.sequence), floor);
  if (fullScore(ctx, items, fixed, ordered) > fullScore(ctx, items, fixed, free) + 1e-9) return { ...ordered, exhausted: free.exhausted };
  return free;
}

function fullScore(ctx: Ctx, items: SearchItem[], fixed: Placement[], r: SearchResult): number {
  let t = 0;
  const placed = [...fixed];
  for (const it of items) {
    const c = r.chosen.get(it.inst.key);
    if (!c) continue;
    t += PLACE_VALUE + (it.inst.priority ?? 0) + c.base;
    placed.push(toPlacement(it.inst, c));
  }
  return t + globalScore(ctx, placed);
}

function breaksOrder(p: Placement, placed: Placement[], seqs: string[][]): boolean {
  for (const seq of seqs) {
    const ip = seq.indexOf(p.tplId);
    if (ip < 0) continue;
    const tp = p.day * 1440 + p.start;
    for (const o of placed) {
      const io = seq.indexOf(o.tplId);
      if (io < 0 || io === ip) continue;
      const to = o.day * 1440 + o.start;
      if ((io < ip && to > tp) || (io > ip && to < tp)) return true;
    }
  }
  return false;
}

function searchOnce(ctx: Ctx, items: SearchItem[], fixed: Placement[], nodeLimit: number, seqs: string[][] | null, floor = -Infinity): SearchResult {
  // Most constrained first: hard sessions, then fewest candidates; siblings
  // (instances of the same template session) stay adjacent.
  const order = [...items].sort((a, b) => {
    const ha = a.inst.tpl.intensity === "hard" ? 0 : 1;
    const hb = b.inst.tpl.intensity === "hard" ? 0 : 1;
    return ha - hb || a.cands.length - b.cands.length || a.inst.key.localeCompare(b.inst.key, "en", { numeric: true });
  });
  // Symmetry breaking: identical siblings are placed in chronological order.
  const prevSibling = order.map((it, i) => {
    if (it.inst.origin) return -1;
    for (let j = i - 1; j >= 0; j--) {
      const o = order[j].inst;
      if (o.tpl.id === it.inst.tpl.id && !o.origin && o.duration === it.inst.duration) return j;
    }
    return -1;
  });
  const ub = order.map((it) => (it.cands.length ? PLACE_VALUE + (it.inst.priority ?? 0) + Math.max(...it.cands.map((c) => c.base)) : 0));
  const suffix = new Array(order.length + 1).fill(0);
  for (let i = order.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + ub[i];

  const placed: Placement[] = [...fixed];
  const chosen: (Cand | null)[] = new Array(order.length).fill(null);
  const dayCount = new Array(ctx.days.length).fill(0);
  for (const f of fixed) if (f.day >= 0 && f.day < dayCount.length) dayCount[f.day]++;

  // Exact branch-and-bound on placement count + separable score (S1–S5).
  // S6/S7 are added at the leaves and improved afterwards by local search.
  // The ordered pass scores whole plans (incl. S6/S7) at the leaves; the free
  // pass scores S1–S5 only and leaves S6/S7 to the polish step.
  const slack = seqs ? (ctx.prefs.weights.spread + ctx.prefs.weights.order) * (items.length + fixed.length) : 0;
  let best = floor;
  let bestChosen: (Cand | null)[] = [...chosen];
  let nodes = 0;
  let exhausted = true;

  const rec = (i: number, acc: number) => {
    if (nodes++ > nodeLimit) { exhausted = false; return; }
    if (acc + suffix[i] + slack <= best + 1e-9) return;
    if (i === order.length) {
      const total = seqs ? acc + globalScore(ctx, placed) : acc;
      if (total > best + 1e-9) { best = total; bestChosen = [...chosen]; }
      return;
    }
    const { inst, cands } = order[i];
    const sib = prevSibling[i];
    const sibCand = sib >= 0 ? chosen[sib] : undefined;
    if (sib < 0 || sibCand) {
      for (const c of cands) {
        if (sibCand && c.day * 1440 + c.start <= sibCand.day * 1440 + sibCand.start) continue;
        if (dayCount[c.day] + 1 > ctx.prefs.max_sessions_per_day) continue;
        const p = toPlacement(inst, c);
        let ok = true;
        for (const o of placed) if (conflict(ctx, p, o)) { ok = false; break; }
        if (!ok || (seqs && breaksOrder(p, placed, seqs))) continue;
        placed.push(p);
        dayCount[c.day]++;
        chosen[i] = c;
        rec(i + 1, acc + PLACE_VALUE + (inst.priority ?? 0) + c.base);
        chosen[i] = null;
        dayCount[c.day]--;
        placed.pop();
        if (nodes > nodeLimit) { exhausted = false; return; }
      }
    }
    rec(i + 1, acc); // leave unplaced
  };
  rec(0, 0);

  polish(ctx, order, bestChosen, fixed, seqs);

  const map = new Map<string, Cand | null>();
  order.forEach((it, i) => map.set(it.inst.key, bestChosen[i]));
  return { chosen: map, nodes, exhausted };
}

/** Hill-climb on the full score (incl. S6/S7) with single moves and pairwise day swaps. */
function polish(ctx: Ctx, order: SearchItem[], chosen: (Cand | null)[], fixed: Placement[], seqs: string[][] | null) {
  const placements = () => {
    const out = [...fixed];
    order.forEach((it, i) => { const c = chosen[i]; if (c) out.push(toPlacement(it.inst, c)); });
    return out;
  };
  const total = () => {
    let t = 0;
    chosen.forEach((c) => { if (c) t += c.base; });
    return t + globalScore(ctx, placements());
  };
  const valid = (idx: number[]) => {
    const all = placements();
    return idx.every((i) => {
      const p = toPlacement(order[i].inst, chosen[i]!);
      return firstViolation(ctx, p, all) === null && !(seqs && breaksOrder(p, all, seqs));
    });
  };
  let current = total();
  for (let round = 0; round < 25; round++) {
    let improved = false;
    for (let i = 0; i < order.length; i++) {
      const keep = chosen[i];
      if (!keep) continue;
      for (const c of order[i].cands) {
        if (c === keep) continue;
        chosen[i] = c;
        if (valid([i])) {
          const t = total();
          if (t > current + 1e-9) { current = t; improved = true; break; }
        }
        chosen[i] = keep;
      }
    }
    for (let i = 0; i < order.length; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const ci = chosen[i], cj = chosen[j];
        if (!ci || !cj || ci.day === cj.day) continue;
        let done = false;
        for (const a of order[i].cands.filter((c) => c.day === cj.day)) {
          for (const b of order[j].cands.filter((c) => c.day === ci.day)) {
            chosen[i] = a; chosen[j] = b;
            if (valid([i, j])) {
              const t = total();
              if (t > current + 1e-9) { current = t; improved = true; done = true; break; }
            }
            chosen[i] = ci; chosen[j] = cj;
          }
          if (done) break;
        }
      }
    }
    if (!improved) break;
  }
}
