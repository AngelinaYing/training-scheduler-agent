// Flexible requests: a single session, a short range, and planning around sessions already decided.

import { describe, expect, it } from "vitest";
import { planWeek } from "../src/solver/plan.ts";
import { buildWeekView } from "../src/solver/view.ts";
import type { PlannedSession, Template } from "../src/types.ts";
import { D, TZ, basePrefs, weather, workWeek } from "./fixtures/index.ts";

const one = (id: string, sport: string, intensity: "easy" | "moderate" | "hard", extra = {}): Template => ({
  sessions: [{ id, sport, intensity, duration_min: 60, per_week: 1, ...extra }],
});
const sess = (id: string, type: string, date: string, from: string, to: string, intensity: "easy" | "moderate" | "hard" = "hard"): PlannedSession => ({
  id, type, sport: "run", intensity, date, start: `${date}T${from}`, end: `${date}T${to}`, indoor: false, duration_min: 60, reason: "already planned",
});

describe("one-off and short-range requests", () => {
  it("finds a time for one swim on a given day (days: 1)", () => {
    const r = planWeek({ week_start: D(3), days: 1, template: one("swim", "swim", "moderate"), prefs: basePrefs(), weather_windows: weather(), busy_blocks: workWeek() });
    expect(r.sessions).toHaveLength(1);
    expect(r.sessions[0].date).toBe(D(3));
  });
  it("spreads per_week over a 3-day range only", () => {
    const tpl: Template = { sessions: [{ id: "easy_run", sport: "run", intensity: "easy", duration_min: 45, per_week: 2, outdoor: "prefer" }] };
    const r = planWeek({ week_start: D(1), days: 3, template: tpl, prefs: basePrefs(), weather_windows: weather(), busy_blocks: workWeek() });
    expect(r.sessions).toHaveLength(2);
    for (const s of r.sessions) expect([D(1), D(2), D(3)]).toContain(s.date);
  });
});

describe("planning around sessions already decided (keep)", () => {
  it("doesn't return kept sessions and respects two-hard-per-day", () => {
    const keep = [sess("long_run#1", "long_run", D(5), "07:00", "08:00")];
    const r = planWeek({ week_start: D(5), days: 1, template: one("intervals", "run", "hard", { outdoor: "prefer" }), prefs: basePrefs(), weather_windows: weather(), keep, timezone: TZ });
    expect(r.sessions).toHaveLength(0);
    expect(r.unplaced).toHaveLength(1);
    expect(r.warnings.join()).toMatch(/already have/);
  });
  it("applies rules across the range boundary", () => {
    const tpl: Template = {
      sessions: [{ id: "legs", sport: "gym", intensity: "hard", duration_min: 60, per_week: 1 }, { id: "quality_run", sport: "run", intensity: "hard", duration_min: 60, per_week: 0 }],
      rules: [{ type: "not_day_before", session: "legs", target: "quality_run" }],
    };
    const keep = [sess("quality_run#1", "quality_run", D(4), "07:00", "08:00")];
    const r = planWeek({ week_start: D(3), days: 1, template: tpl, prefs: basePrefs(), weather_windows: weather(), keep, timezone: TZ });
    expect(r.sessions.filter((s) => s.type === "legs")).toHaveLength(0);
    const free = planWeek({ week_start: D(3), days: 1, template: tpl, prefs: basePrefs(), weather_windows: weather(), timezone: TZ });
    expect(free.sessions.filter((s) => s.type === "legs")).toHaveLength(1);
  });
  it("shows kept sessions as labelled blocks and flags clashes in the view", () => {
    const keep = [sess("long_run#1", "long_run", D(1), "07:00", "08:30")];
    const mine = [sess("tempo#1", "tempo", D(1), "08:00", "09:00")];
    const v = buildWeekView({ sessions: mine, keep, days: 3, week_start: D(0), weather_windows: weather(), template: one("tempo", "run", "hard"), prefs: basePrefs() });
    expect(v.days).toHaveLength(3);
    expect(v.busy.find((b) => b.label === "Long run")).toBeTruthy();
    expect(v.sessions[0].issues.length).toBeGreaterThan(0);
  });
});
