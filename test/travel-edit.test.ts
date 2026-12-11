// Travel time around sessions, and issue reporting for hand-edited sessions in the week view.

import { describe, expect, it } from "vitest";
import { planWeek } from "../src/solver/plan.ts";
import { buildWeekView } from "../src/solver/view.ts";
import { isoToLocal } from "../src/time.ts";
import type { Template } from "../src/types.ts";
import { D, TZ, WEEK, basePrefs, busy, weather } from "./fixtures/index.ts";
import { hardViolations } from "./checker.ts";

const swim = (travel?: number): Template => ({
  sessions: [{ id: "swim", sport: "swim", intensity: "moderate", duration_min: 60, per_week: 1, ...(travel ? { travel_min: travel } : {}) }],
});

describe("travel time", () => {
  // Only free gap all week: Monday 07:00–09:30 between two commitments.
  const blocks = [busy(D(0), "06:00", "07:00"), busy(D(0), "09:30", "23:00"), ...[1, 2, 3, 4, 5, 6].map((i) => busy(D(i), "06:00", "23:00"))];
  const prefs = basePrefs({ buffer_min: 15, earliest_start: "06:00", latest_end: "21:00" });

  it("fits a 60 min swim in a 150 min gap without travel", () => {
    const r = planWeek({ week_start: WEEK, template: swim(), prefs, weather_windows: weather(), busy_blocks: blocks });
    expect(r.sessions).toHaveLength(1);
  });
  it("keeps 40 min travel free on both sides, so the swim can't fit", () => {
    const r = planWeek({ week_start: WEEK, template: swim(40), prefs, weather_windows: weather(), busy_blocks: blocks });
    expect(r.sessions).toHaveLength(0);
    expect(r.unplaced[0].id).toContain("swim");
  });
  it("leaves travel time on both sides when it does fit", () => {
    const r = planWeek({ week_start: WEEK, template: swim(30), prefs, weather_windows: weather(), busy_blocks: blocks });
    expect(r.sessions).toHaveLength(1);
    const s = isoToLocal(r.sessions[0].start, TZ).minutes, e = isoToLocal(r.sessions[0].end, TZ).minutes;
    expect(s).toBeGreaterThanOrEqual(7 * 60 + 30);
    expect(e).toBeLessThanOrEqual(9 * 60);
    expect(hardViolations({ sessions: r.sessions, template: swim(30), prefs, busy: blocks, weather: weather(), tz: TZ })).toEqual([]);
  });
});

describe("issues for hand-edited sessions", () => {
  it("flags overlap with a busy time and travel squeeze", () => {
    const tpl = swim(30);
    const blocks = [busy(D(2), "12:00", "13:00")];
    const at = (from: string, to: string) => [{ id: "swim#1", type: "swim", sport: "swim", intensity: "moderate" as const, date: D(2), start: `${D(2)}T${from}`, end: `${D(2)}T${to}`, indoor: true, duration_min: 60, reason: "x" }];
    const prefs = basePrefs({ buffer_min: 15 });
    const v1 = buildWeekView({ sessions: at("12:30", "13:30"), busy_blocks: blocks, weather_windows: weather(), template: tpl, prefs });
    expect(v1.sessions[0].issues).toContain("Overlaps a busy time");
    const v2 = buildWeekView({ sessions: at("13:10", "14:10"), busy_blocks: blocks, weather_windows: weather(), template: tpl, prefs });
    expect(v2.sessions[0].issues.join()).toMatch(/get there and back/);
    const v3 = buildWeekView({ sessions: at("15:00", "16:00"), busy_blocks: blocks, weather_windows: weather(), template: tpl, prefs });
    expect(v3.sessions[0].issues).toEqual([]);
    expect(v3.drag_enabled).toBe(true);
  });
});
