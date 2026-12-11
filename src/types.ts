// Shared types for the training scheduler. Everything here arrives with a call
// and is discarded after the response: the server keeps no state.

export type Intensity = "easy" | "moderate" | "hard";
export type DayName = "Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" | "Sun";
export type TimeOfDay = "morning" | "afternoon" | "evening" | "any";
export type CyclePhase = "menstrual" | "follicular" | "ovulatory" | "luteal";
export type Readiness = "low" | "normal" | "high";

export interface TemplateSession {
  id: string;
  sport: string;
  intensity: Intensity;
  duration_min: number;
  per_week: number;
  /** true = outdoor only, false = indoor, "prefer" = outdoor with indoor fallback */
  outdoor?: boolean | "prefer";
  muscle_groups?: string[];
  /** Planned distance; needed for the weekly increase cap (H7). */
  distance_km?: number;
  /** One-way travel time to where it happens (gym, pool, trailhead). Kept free before and after the session. */
  travel_min?: number;
}

export type TemplateRule =
  | { type: "not_day_before"; session: string; target: string }
  | { type: "not_same_day"; session: string; target: string }
  | { type: "min_gap_hours"; session?: string; muscle_group?: string; hours: number }
  | { type: "order"; sequence: string[] };

export interface Template {
  sessions: TemplateSession[];
  rules?: TemplateRule[];
}

export interface Weights {
  weather: number; // S1
  preferred_time: number; // S2
  preferred_days: number; // S3
  recovery: number; // S4
  cycle: number; // S5
  spread: number; // S6
  order: number; // S7
}

export const DEFAULT_WEIGHTS: Weights = {
  weather: 0.3,
  preferred_time: 0.2,
  preferred_days: 0.15,
  recovery: 0.15,
  cycle: 0.1,
  spread: 0.05,
  order: 0.05,
};

export interface Prefs {
  outdoor_temp_f?: [number, number];
  rain_tolerance_pct?: number;
  wind_max_mph?: number;
  earliest_start?: string;
  latest_end?: string;
  /** Keyed by sport or by session id (id wins). */
  preferred_time?: Record<string, TimeOfDay>;
  /** Keyed by session id or sport (id wins). */
  preferred_days?: Record<string, DayName[]>;
  buffer_min?: number;
  max_sessions_per_day?: number;
  max_weekly_increase_pct?: number;
  /** Phases the user marks as low-energy (S5). Empty = S5 off. */
  low_energy_phases?: CyclePhase[];
  weights?: Partial<Weights>;
  slot_step_min?: number;
  /** Soft: hours to avoid (e.g. gym peak hours). A slot overlapping one loses its preferred-time score (S2). */
  avoid_windows?: AvoidWindow[];
  /** Round every session's duration up to a multiple of this (e.g. 15 to match calendar blocks). Omit for no rounding. */
  duration_step_min?: number;
}

export interface AvoidWindow {
  /** Days it applies to; omit for every day. */
  days?: DayName[];
  from: string; // "HH:MM"
  to: string; // "HH:MM"
  /** Session ids or sports it applies to; omit for all sessions. */
  sessions?: string[];
}

export interface ResolvedPrefs {
  outdoor_temp_f: [number, number];
  rain_tolerance_pct: number;
  wind_max_mph: number;
  earliest_min: number;
  latest_min: number;
  preferred_time: Record<string, TimeOfDay>;
  preferred_days: Record<string, DayName[]>;
  buffer_min: number;
  max_sessions_per_day: number;
  max_weekly_increase_pct: number;
  low_energy_phases: CyclePhase[];
  weights: Weights;
  slot_step_min: number;
  avoid_windows: { days?: DayName[]; from: number; to: number; sessions?: string[] }[];
  duration_step_min?: number;
}

export type WeatherFlag = "too_hot" | "too_cold" | "rain" | "wind" | "dark";

export interface WeatherHour {
  /** Local wall-clock hour start, "HH:00". */
  hour: string;
  temp_f: number;
  feels_like_f?: number;
  rain_pct: number;
  precip_mm: number;
  wind_mph: number;
  score: number;
  /** WeatherFlag values. */
  flags: string[];
}

export interface WeatherDay {
  date: string; // YYYY-MM-DD
  sunrise: string; // HH:MM local
  sunset: string; // HH:MM local
  hours: WeatherHour[];
}

export interface WeatherWindows {
  timezone: string;
  lat?: number;
  lon?: number;
  temp_range_f?: [number, number];
  days: WeatherDay[];
}

export interface BusyBlock {
  start: string; // ISO 8601
  end: string;
}

export interface RecentLoad {
  /** Last 4 weeks of distance per sport, oldest first. */
  weekly_distance_km?: Record<string, number[]>;
  /** Session ids planned last week with no matching activity. */
  missed_last_week?: string[];
}

export interface PlannedSession {
  id: string; // instance id, e.g. easy_run#2
  type: string; // template session id
  sport: string;
  intensity: Intensity;
  date: string;
  start: string; // ISO with offset
  end: string;
  indoor: boolean;
  duration_min: number;
  distance_km?: number;
  reason: string;
  /** Name the user gave it in the week view; becomes the calendar event title. */
  title?: string;
}

export interface Unplaced {
  id: string;
  type: string;
  reason: string;
}

export interface PlanResult {
  week_start: string;
  timezone: string;
  sessions: PlannedSession[];
  unplaced: Unplaced[];
  warnings: string[];
  inputs_used: { weather: boolean; readiness: boolean; cycle_phase: boolean; recent_load: boolean };
}

export type PerDay<T> = T | Record<string, T>;
