// Builds a demo week (synthetic calendar and forecast) for the README screenshot:
//   node --no-warnings scripts/demo-week.ts > /tmp/demo.json && node scripts/build-ui.mjs --preview /tmp/demo.json
import { planWeek } from "../src/solver/plan.ts";
import { buildWeekView } from "../src/solver/view.ts";
import type { Template } from "../src/types.ts";
import { D, WEEK, basePrefs, busy, weather } from "../test/fixtures/index.ts";

const template: Template = {
  sessions: [
    { id: "long_run", sport: "run", intensity: "hard", duration_min: 90, per_week: 1, outdoor: true, distance_km: 16 },
    { id: "intervals", sport: "run", intensity: "hard", duration_min: 60, per_week: 1, outdoor: "prefer", distance_km: 8 },
    { id: "easy_run", sport: "run", intensity: "easy", duration_min: 45, per_week: 1, outdoor: "prefer", distance_km: 7 },
    { id: "swim", sport: "swim", intensity: "moderate", duration_min: 45, per_week: 1, travel_min: 20 },
    { id: "strength", sport: "gym", intensity: "moderate", duration_min: 60, per_week: 2, muscle_groups: ["full_body"], travel_min: 10 },
    { id: "yoga", sport: "yoga", intensity: "easy", duration_min: 60, per_week: 1 },
  ],
  rules: [
    { type: "not_day_before", session: "strength", target: "long_run" },
    { type: "min_gap_hours", muscle_group: "full_body", hours: 48 },
  ],
};
const prefs = basePrefs({
  earliest_start: "06:30", latest_end: "21:00", buffer_min: 15,
  preferred_time: { run: "morning", yoga: "evening", gym: "evening" },
  preferred_days: { long_run: ["Sat", "Sun"] },
});
const meetings: [number, string, string][] = [
  [0, "09:00", "12:00"], [0, "13:00", "17:30"],
  [1, "08:30", "11:30"], [1, "12:30", "18:00"],
  [2, "09:00", "12:30"], [2, "14:00", "17:00"],
  [3, "09:30", "17:30"], [3, "19:00", "21:00"],
  [4, "09:00", "13:00"], [4, "14:00", "16:00"],
  [5, "11:00", "13:30"],
];
const busy_blocks = meetings.map(([d, a, b]) => busy(D(d), a, b));
const weather_windows = weather({
  sunrise: "07:10", sunset: "16:30",
  override: { [D(2)]: (h) => (h >= 6 && h <= 12 ? { rain_pct: 80, precip_mm: 2 } : undefined) },
});
const plan = planWeek({ week_start: WEEK, template, prefs, weather_windows, busy_blocks });
const view = buildWeekView({ sessions: plan.sessions, unplaced: plan.unplaced, busy_blocks, weather_windows, template, prefs });
process.stdout.write(JSON.stringify(view));
