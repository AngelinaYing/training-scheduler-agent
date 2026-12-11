// Synthetic inputs only: calendars, forecasts and health signals are made up.

import { buildDay, type RawHour } from "../../src/weather.ts";
import { addDays, localToIso } from "../../src/time.ts";
import type { BusyBlock, Prefs, Template, WeatherWindows } from "../../src/types.ts";

export const TZ = "America/New_York";
/** Monday. */
export const WEEK = "2026-12-14";
export const D = (i: number) => addDays(WEEK, i); // 0 = Mon … 5 = Sat, 6 = Sun

export const runPplTemplate = (): Template => ({
  sessions: [
    { id: "long_run", sport: "run", intensity: "hard", duration_min: 90, per_week: 1, outdoor: true, distance_km: 16 },
    { id: "quality_run", sport: "run", intensity: "hard", duration_min: 60, per_week: 1, outdoor: true, distance_km: 10 },
    { id: "easy_run", sport: "run", intensity: "easy", duration_min: 45, per_week: 1, outdoor: "prefer", distance_km: 7 },
    { id: "push", sport: "gym", intensity: "moderate", duration_min: 60, per_week: 1, muscle_groups: ["chest", "shoulders", "triceps"] },
    { id: "pull", sport: "gym", intensity: "moderate", duration_min: 60, per_week: 1, muscle_groups: ["back", "biceps"] },
    { id: "legs", sport: "gym", intensity: "hard", duration_min: 60, per_week: 1, muscle_groups: ["legs"] },
  ],
  rules: [
    { type: "not_day_before", session: "legs", target: "long_run" },
    { type: "min_gap_hours", muscle_group: "legs", hours: 48 },
    { type: "order", sequence: ["push", "pull", "legs"] },
  ],
});

export const basePrefs = (over: Partial<Prefs> = {}): Prefs => ({
  outdoor_temp_f: [35, 75],
  earliest_start: "06:00",
  latest_end: "21:00",
  preferred_time: { run: "morning", gym: "evening" },
  preferred_days: { long_run: ["Sat", "Sun"] },
  buffer_min: 30,
  max_sessions_per_day: 2,
  max_weekly_increase_pct: 10,
  low_energy_phases: ["luteal"],
  ...over,
});

export interface HourOverride {
  temp_f?: number;
  rain_pct?: number;
  precip_mm?: number;
  wind_mph?: number;
}

export interface WeatherOpts {
  sunrise?: string;
  sunset?: string;
  /** Per date (or "*"), per hour overrides. */
  override?: Record<string, (hour: number) => HourOverride | undefined>;
  prefs?: Prefs;
  days?: number;
  start?: string;
}

/** Mild, dry week: 44°F at dawn rising to 58°F mid-afternoon. */
export function weather(opts: WeatherOpts = {}): WeatherWindows {
  const start = opts.start ?? WEEK;
  const days = [];
  for (let i = 0; i < (opts.days ?? 7); i++) {
    const date = addDays(start, i);
    const hours: RawHour[] = [];
    for (let h = 0; h < 24; h++) {
      const base = 44 + 14 * Math.max(0, Math.sin(((h - 6) / 18) * Math.PI));
      const o = opts.override?.[date]?.(h) ?? opts.override?.["*"]?.(h) ?? {};
      hours.push({
        hour: h,
        temp_f: o.temp_f ?? Math.round(base),
        rain_pct: o.rain_pct ?? 10,
        precip_mm: o.precip_mm ?? 0,
        wind_mph: o.wind_mph ?? 6,
      });
    }
    days.push(buildDay(date, opts.sunrise ?? "06:45", opts.sunset ?? "18:15", hours, opts.prefs ?? basePrefs()));
  }
  return { timezone: TZ, lat: 40.7, lon: -74, temp_range_f: [35, 75], days };
}

export const rainAllDay = () => ({ rain_pct: 90, precip_mm: 3 });

/** A busy block on a day from HH:MM to HH:MM (local). */
export function busy(date: string, from: string, to: string): BusyBlock {
  const m = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  return { start: localToIso(date, m(from), TZ), end: localToIso(date, m(to), TZ) };
}

/** A normal work week: 09:00–17:30 Mon–Fri. */
export function workWeek(): BusyBlock[] {
  return [0, 1, 2, 3, 4].map((i) => busy(D(i), "09:00", "17:30"));
}
