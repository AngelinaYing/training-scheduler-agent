// Regression tests: H7 cut-then-drop restore, zero-week exclusion, soft avoid windows.

import { describe, expect, it } from "vitest";
import { applyLoadCap, planWeek } from "../src/solver/plan.ts";
import { expandTemplate } from "../src/solver/core.ts";
import { isoToLocal } from "../src/time.ts";
import type { Template } from "../src/types.ts";

const twoRuns: Template = {
  sessions: [
    { id: "quality_run", sport: "run", intensity: "hard", duration_min: 45, per_week: 1, outdoor: true, distance_km: 5 },
    { id: "easy_run", sport: "run", intensity: "easy", duration_min: 45, per_week: 1, outdoor: "prefer", distance_km: 6 },
  ],
};
const runKm = (kept: { tpl: { sport: string }; distance?: number }[]) =>
  kept.filter((i) => i.tpl.sport === "run").reduce((a, i) => a + (i.distance ?? 0), 0);

describe("H7 weekly load cap", () => {
  it("gives distance back after a drop (cap 5.6 km: one full 5 km run, not 3 km)", () => {
    const w: string[] = [];
    const { kept, dropped } = applyLoadCap(expandTemplate(twoRuns), { weekly_distance_km: { run: [6.5, 4.0, 5.9, 4.0] } }, 10, w);
    expect(dropped.map((d) => d.type)).toEqual(["easy_run"]);
    const q = kept.find((i) => i.tpl.id === "quality_run")!;
    expect(q.distance).toBe(5);
    expect(q.trim).toBeUndefined();
    expect(runKm(kept)).toBeLessThanOrEqual(5.6 + 1e-9);
  });

  it("leaves weeks with no activity out of the average", () => {
    const w: string[] = [];
    const { kept, dropped } = applyLoadCap(expandTemplate(twoRuns), { weekly_distance_km: { run: [6.5, 0, 9.7, 4.2] } }, 10, w);
    expect(dropped).toEqual([]); // cap 7.5 km over a 6.8 km average fits two trimmed runs
    expect(runKm(kept)).toBeLessThanOrEqual(7.5 + 1e-9);
    expect(runKm(kept)).toBeGreaterThan(7.0);
    expect(w.some((x) => x.includes("left out 1 week"))).toBe(true);
  });
});

describe("duration_step_min", () => {
  it("rounds trimmed and template durations up to 15-minute blocks", () => {
    const res = planWeek({
      week_start: "2026-12-14",
      timezone: "America/New_York",
      now: "2026-12-10T12:00:00-05:00",
      template: { sessions: [...twoRuns.sessions, { id: "push", sport: "gym", intensity: "moderate", duration_min: 50, per_week: 1 }] },
      prefs: { duration_step_min: 15, slot_step_min: 15 },
      recent_load: { weekly_distance_km: { run: [6.5, 0, 9.7, 4.2] } },
    });
    expect(res.sessions.length).toBe(3);
    for (const s of res.sessions) {
      expect(s.duration_min % 15).toBe(0);
      expect(isoToLocal(s.start, "America/New_York").minutes % 15).toBe(0);
    }
    expect(res.sessions.find((s) => s.type === "push")!.duration_min).toBe(60);
  });
});

describe("avoid_windows (soft)", () => {
  const gym: Template = { sessions: [{ id: "push", sport: "gym", intensity: "moderate", duration_min: 60, per_week: 1 }] };
  const base = { week_start: "2026-12-14", timezone: "America/New_York", template: gym, now: "2026-12-10T12:00:00-05:00" };

  it("keeps an evening gym session out of weekday peak hours", () => {
    const res = planWeek({
      ...base,
      prefs: {
        latest_end: "22:00",
        preferred_time: { gym: "evening" },
        avoid_windows: [{ days: ["Mon", "Tue", "Wed", "Thu", "Fri"], from: "17:00", to: "20:00", sessions: ["gym"] }],
      },
    });
    const s = res.sessions[0];
    const { date, minutes: min } = isoToLocal(s.start, "America/New_York");
    const dow = new Date(date + "T12:00:00Z").getUTCDay();
    const weekday = dow >= 1 && dow <= 5;
    if (weekday) expect(min >= 20 * 60 || min + 60 <= 17 * 60).toBe(true);
    expect(s.reason).toMatch(/evening as you prefer/i);
  });

  it("still places the session inside an avoid window when nothing else is open", () => {
    const res = planWeek({
      ...base,
      days: 1,
      prefs: { earliest_start: "17:00", latest_end: "19:00", avoid_windows: [{ from: "17:00", to: "20:00" }] },
    });
    expect(res.sessions).toHaveLength(1);
    expect(res.sessions[0].reason).toMatch(/hours you asked to avoid/);
  });
});
