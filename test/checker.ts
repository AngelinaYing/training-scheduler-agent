// Independent checker for the hard constraints (H1–H8) and reason accuracy.
// It re-derives everything from the raw inputs and shares no logic with the
// solver beyond time-zone conversion.

import { dayDiff, isoToLocal } from "../src/time.ts";
import type { BusyBlock, PlannedSession, Prefs, RecentLoad, Template, WeatherWindows } from "../src/types.ts";

export interface CheckInput {
  sessions: PlannedSession[];
  template: Template;
  prefs: Prefs;
  busy?: BusyBlock[];
  weather?: WeatherWindows;
  recent_load?: RecentLoad;
  tz: string;
}

const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

export function hardViolations(inp: CheckInput): string[] {
  const v: string[] = [];
  const { prefs, tz } = inp;
  const buf = prefs.buffer_min ?? 30;
  const ref = "2000-01-03";
  const abs = (iso: string) => {
    const l = isoToLocal(iso, tz);
    return dayDiff(ref, l.date) * 1440 + l.minutes;
  };
  const tplById = new Map(inp.template.sessions.map((t) => [t.id, t]));
  const S = inp.sessions.map((s) => {
    const a = abs(s.start), z = abs(s.end);
    return { s, a, z, day: Math.floor(a / 1440), tpl: tplById.get(s.type)! };
  });

  for (const x of S) {
    // H1
    for (const b of inp.busy ?? []) {
      const gap = Math.max(buf, x.tpl.travel_min ?? 0);
      if (abs(b.start) - gap < x.z && x.a < abs(b.end) + gap) v.push(`H1 ${x.s.id} overlaps busy ${b.start}`);
    }
    // H4
    const sm = x.a - x.day * 1440, em = x.z - x.day * 1440;
    if (sm < hm(prefs.earliest_start ?? "06:00") || em > hm(prefs.latest_end ?? "21:00")) v.push(`H4 ${x.s.id} outside window`);
    // H2/H3
    if (!x.s.indoor && x.tpl.outdoor !== false && inp.weather) {
      const day = inp.weather.days.find((d) => d.date === x.s.date);
      if (day) {
        if (sm < hm(day.sunrise) || em > hm(day.sunset)) v.push(`H3 ${x.s.id} not in daylight`);
        const [lo, hi] = prefs.outdoor_temp_f ?? [35, 75];
        for (let h = Math.floor(sm / 60); h * 60 < em; h++) {
          const w = day.hours.find((y) => Number(y.hour.slice(0, 2)) === h);
          if (!w) { v.push(`H2 ${x.s.id} hour ${h} has no forecast`); continue; }
          if (w.rain_pct >= (prefs.rain_tolerance_pct ?? 40) || w.precip_mm >= 0.5) v.push(`H2 ${x.s.id} rain at ${w.hour}`);
          if (w.temp_f > hi || w.temp_f < lo) v.push(`H2 ${x.s.id} ${w.temp_f}°F at ${w.hour}`);
        }
      }
    }
    if (x.tpl.outdoor === true && x.s.indoor) v.push(`H2 ${x.s.id} is outdoor-only but placed indoors`);
  }

  // H5
  const byDay = new Map<number, typeof S>();
  for (const x of S) byDay.set(x.day, [...(byDay.get(x.day) ?? []), x]);
  for (const [day, list] of byDay) {
    if (list.length > (prefs.max_sessions_per_day ?? 2)) v.push(`H5 day ${day} has ${list.length} sessions`);
    if (list.filter((x) => x.s.intensity === "hard").length > 1) v.push(`H5 day ${day} has two hard sessions`);
  }
  // overlap between sessions
  for (let i = 0; i < S.length; i++) for (let j = i + 1; j < S.length; j++) {
    if (S[i].a < S[j].z && S[j].a < S[i].z) v.push(`overlap ${S[i].s.id}/${S[j].s.id}`);
  }
  // H6
  for (const a of S) for (const b of S) {
    if (a !== b && a.s.intensity === "hard" && b.s.intensity === "hard" && b.day - a.day === 1) v.push(`H6 ${a.s.id}→${b.s.id}`);
  }
  // H7
  const pct = prefs.max_weekly_increase_pct ?? 10;
  for (const [sport, weeks] of Object.entries(inp.recent_load?.weekly_distance_km ?? {})) {
    const avg = weeks.reduce((a, b) => a + b, 0) / weeks.length;
    const total = inp.sessions.filter((s) => s.sport === sport).reduce((a, s) => a + (s.distance_km ?? 0), 0);
    if (total > avg * (1 + pct / 100) + 1e-6) v.push(`H7 ${sport} ${total} km > cap`);
  }
  // H8
  for (const r of inp.template.rules ?? []) {
    for (const a of S) for (const b of S) {
      if (a === b) continue;
      if (r.type === "not_day_before" && a.s.type === r.session && b.s.type === r.target && b.day - a.day === 1) v.push(`H8 ${a.s.id} day before ${b.s.id}`);
      if (r.type === "not_same_day" && a.s.type === r.session && b.s.type === r.target && a.day === b.day) v.push(`H8 ${a.s.id} same day ${b.s.id}`);
      if (r.type === "min_gap_hours") {
        const inv = (x: typeof a) => (r.session && x.s.type === r.session) || (r.muscle_group && x.tpl.muscle_groups?.includes(r.muscle_group));
        if (inv(a) && inv(b) && a.a <= b.a && b.a - a.z < r.hours * 60) v.push(`H8 ${a.s.id}/${b.s.id} gap < ${r.hours}h`);
      }
    }
  }
  return v;
}

/** Temperatures and rain chances quoted in reasons must match the forecast for that slot. */
export function reasonErrors(sessions: PlannedSession[], weather: WeatherWindows, tz: string): string[] {
  const errs: string[] = [];
  for (const s of sessions) {
    if (s.indoor) continue;
    const m = /(\d+)(?:–(\d+))?°F/.exec(s.reason);
    if (!m) continue;
    const day = weather.days.find((d) => d.date === s.date)!;
    const a = isoToLocal(s.start, tz).minutes, z = isoToLocal(s.end, tz).minutes;
    const hrs = day.hours.filter((h) => { const x = Number(h.hour.slice(0, 2)) * 60; return x < z && x + 60 > a; });
    const lo = Math.min(...hrs.map((h) => h.temp_f)), hi = Math.max(...hrs.map((h) => h.temp_f));
    if (Number(m[1]) !== lo || Number(m[2] ?? m[1]) !== hi) errs.push(`${s.id}: reason says ${m[0]}, forecast ${lo}–${hi}°F`);
    const r = /(\d+)% rain chance/.exec(s.reason);
    const rmax = Math.max(...hrs.map((h) => h.rain_pct));
    if (r && Number(r[1]) !== rmax) errs.push(`${s.id}: reason says ${r[1]}% rain, forecast max ${rmax}%`);
    if (/^Dry/.test(s.reason) && rmax > 0) errs.push(`${s.id}: reason says dry, forecast ${rmax}%`);
  }
  return errs;
}
