// Layer 1: solver scenarios 1–15 from the spec. No LLM, synthetic inputs.

import { describe, expect, it } from "vitest";
import { planWeek, replanDay, type PlanWeekInput } from "../src/solver/plan.ts";
import { dayName, isoToLocal } from "../src/time.ts";
import type { PlannedSession, PlanResult, Template } from "../src/types.ts";
import { hardViolations, reasonErrors } from "./checker.ts";
import { D, TZ, WEEK, basePrefs, busy, rainAllDay, runPplTemplate, weather, workWeek } from "./fixtures/index.ts";

const metrics = { scenarios: 0, violations: 0, placedWhenPossible: 0, possible: 0, reasonErrors: 0 };

function run(input: Partial<PlanWeekInput> = {}): PlanResult {
  const full: PlanWeekInput = {
    week_start: WEEK,
    template: runPplTemplate(),
    prefs: basePrefs(),
    weather_windows: weather(),
    busy_blocks: workWeek(),
    ...input,
  };
  const res = planWeek(full);
  verify(res, full);
  return res;
}

function verify(res: PlanResult, full: PlanWeekInput) {
  const v = hardViolations({
    sessions: res.sessions,
    template: full.template,
    prefs: full.prefs ?? {},
    busy: full.busy_blocks,
    weather: full.weather_windows,
    recent_load: full.recent_load,
    tz: TZ,
  });
  const r = full.weather_windows ? reasonErrors(res.sessions, full.weather_windows, TZ) : [];
  metrics.scenarios++;
  metrics.violations += v.length;
  metrics.reasonErrors += r.length;
  expect(v, "hard-constraint violations").toEqual([]);
  expect(r, "reason accuracy").toEqual([]);
  for (const s of res.sessions) expect(s.reason.length).toBeGreaterThan(5);
  for (const u of res.unplaced) expect(u.reason.length).toBeGreaterThan(10);
}

const find = (res: PlanResult, type: string) => res.sessions.find((s) => s.type === type);
const dow = (s: PlannedSession | undefined) => (s ? dayName(s.date) : undefined);
const startMin = (s: PlannedSession) => isoToLocal(s.start, TZ).minutes;

describe("Layer 1 — solver scenarios", () => {
  it("1. clear week, light calendar: all placed, long run Sat/Sun morning", () => {
    const res = run({ busy_blocks: [busy(D(2), "12:00", "13:00")] });
    expect(res.unplaced).toEqual([]);
    expect(res.sessions).toHaveLength(6);
    const lr = find(res, "long_run")!;
    expect(["Sat", "Sun"]).toContain(dow(lr));
    expect(startMin(lr)).toBeLessThan(12 * 60);
    metrics.possible += 6;
    metrics.placedWhenPossible += res.sessions.length;
  });

  it("2. rain all Saturday: long run moves to Sunday, reason names the rain", () => {
    const res = run({ weather_windows: weather({ override: { [D(5)]: rainAllDay } }) });
    const lr = find(res, "long_run")!;
    expect(dow(lr)).toBe("Sun");
    expect(lr.reason.toLowerCase()).toContain("rain");
    expect(lr.reason).toContain("Sat");
  });

  it("3a. rain all weekend: long run goes to the best weekday slot", () => {
    const res = run({
      busy_blocks: [],
      weather_windows: weather({ override: { [D(5)]: rainAllDay, [D(6)]: rainAllDay } }),
    });
    const lr = find(res, "long_run")!;
    expect(lr).toBeDefined();
    expect(["Sat", "Sun"]).not.toContain(dow(lr));
    expect(lr.indoor).toBe(false);
    expect(lr.reason.toLowerCase()).toContain("rain");
  });

  it("3b. rain all weekend and no weekday daylight free: outdoor-only long run is unplaced", () => {
    const res = run({
      busy_blocks: [0, 1, 2, 3, 4].map((i) => busy(D(i), "06:00", "19:00")),
      weather_windows: weather({ override: { [D(5)]: rainAllDay, [D(6)]: rainAllDay } }),
    });
    expect(find(res, "long_run")).toBeUndefined();
    const u = res.unplaced.find((x) => x.type === "long_run")!;
    expect(u.reason.toLowerCase()).toContain("rain");
    expect(u.reason).toContain("outdoor-only");
  });

  it("4. meeting lands on quality day: quality moves and H6 still holds", () => {
    const base = run();
    const q = find(base, "quality_run")!;
    const blocks = [...workWeek(), busy(q.date, "06:00", "21:00")];
    const rp = replanDay({
      date: q.date,
      current_plan: base,
      template: runPplTemplate(),
      prefs: basePrefs(),
      busy_blocks: blocks,
      weather_windows: weather(),
      change_note: "all-day offsite",
    });
    const nq = rp.plan.sessions.find((s) => s.type === "quality_run")!;
    expect(nq.date).not.toBe(q.date);
    expect(rp.changes.some((c) => c.type === "quality_run" && c.action === "move")).toBe(true);
    expect(rp.changes.find((c) => c.type === "quality_run")!.reason).toContain("calendar");
    verify(rp.plan, { week_start: WEEK, template: runPplTemplate(), prefs: basePrefs(), busy_blocks: blocks, weather_windows: weather() });
  });

  it("5. heat wave: outdoor sessions only early morning or evening", () => {
    const hot = (h: number) => (h >= 10 && h < 18 ? { temp_f: 92 } : { temp_f: 70 });
    const res = run({ busy_blocks: [], weather_windows: weather({ override: { "*": hot }, sunset: "20:15" }) });
    for (const s of res.sessions.filter((x) => !x.indoor && x.sport === "run")) {
      const a = startMin(s), z = isoToLocal(s.end, TZ).minutes;
      expect(z <= 10 * 60 || a >= 18 * 60, `${s.id} ${s.start}`).toBe(true);
    }
    expect(find(res, "long_run")).toBeDefined();
  });

  it("6. short winter daylight: no outdoor session after sunset", () => {
    const wx = weather({ sunrise: "07:20", sunset: "16:35" });
    const res = run({ weather_windows: wx });
    for (const s of res.sessions.filter((x) => !x.indoor)) {
      expect(isoToLocal(s.end, TZ).minutes).toBeLessThanOrEqual(16 * 60 + 35);
      expect(startMin(s)).toBeGreaterThanOrEqual(7 * 60 + 20);
    }
    // Weekday evenings are dark, so weekday runs must sit before work.
    for (const s of res.sessions.filter((x) => x.sport === "run" && !x.indoor && !["Sat", "Sun"].includes(dow(x)!))) {
      expect(isoToLocal(s.end, TZ).minutes).toBeLessThanOrEqual(8 * 60 + 30);
    }
  });

  it("7. readiness low on quality day: quality moves later, easy run takes its place", () => {
    const tpl: Template = { sessions: runPplTemplate().sessions.filter((x) => x.sport === "run") };
    const mk = (id: string, intensity: "hard" | "easy", date: string, from: string, to: string, km: number): PlannedSession => {
      const b = busy(date, from, to);
      const dur = (Date.parse(b.end) - Date.parse(b.start)) / 60000;
      return { id, type: id, sport: "run", intensity, date, indoor: false, duration_min: dur, distance_km: km, reason: "", ...b };
    };
    const plan = [
      mk("quality_run", "hard", D(1), "07:00", "08:00", 10), // Tue
      mk("easy_run", "easy", D(3), "07:00", "07:45", 7), // Thu
      mk("long_run", "hard", D(5), "08:00", "09:30", 16), // Sat
    ];
    const rp = replanDay({
      date: D(1), current_plan: plan, template: tpl, prefs: basePrefs(), busy_blocks: [],
      weather_windows: weather(), readiness: "low", change_note: "slept badly",
    });
    const nq = rp.plan.sessions.find((s) => s.type === "quality_run")!;
    const ne = rp.plan.sessions.find((s) => s.type === "easy_run")!;
    expect(nq.date > D(1)).toBe(true);
    expect(ne.date).toBe(D(1));
    expect(rp.plan.sessions.find((s) => s.type === "long_run")!.start).toBe(plan[2].start);
    expect(rp.changes.find((c) => c.type === "quality_run")!.reason.toLowerCase()).toContain("readiness");
    expect(rp.changes.find((c) => c.type === "easy_run")!.reason).toContain("freed");
    verify(rp.plan, { week_start: WEEK, template: tpl, prefs: basePrefs(), busy_blocks: [], weather_windows: weather() });
  });

  it("8a. low-energy phase over the whole long-run weekend: long run stays, reason says so", () => {
    const res = run({ cycle_phase: { [D(5)]: "luteal", [D(6)]: "luteal" } });
    const lr = find(res, "long_run")!;
    expect(["Sat", "Sun"]).toContain(dow(lr));
    expect(lr.reason).toContain("luteal");
    expect(lr.reason).toContain("no comparable slot");
  });

  it("8b. low-energy phase on Saturday only: long run shifts to the comparable Sunday slot", () => {
    const res = run({ cycle_phase: { [D(5)]: "luteal" } });
    expect(dow(find(res, "long_run"))).toBe("Sun");
  });

  it("9. cycle_phase absent: plan identical to S5 weight 0", () => {
    const a = run();
    const b = run({ cycle_phase: "luteal", prefs: basePrefs({ weights: { cycle: 0 } }) });
    const key = (r: PlanResult) => r.sessions.map((s) => `${s.id}@${s.start}${s.indoor ? "i" : ""}`);
    expect(key(b)).toEqual(key(a));
  });

  it("10. overbooked week: overflow goes to unplaced with reasons, no hard rule broken", () => {
    const blocks = [
      ...[0, 1, 2, 3, 4].map((i) => busy(D(i), "06:00", "21:00")),
      busy(D(5), "06:00", "16:00"),
    ];
    const res = run({ busy_blocks: blocks });
    expect(res.unplaced.length).toBeGreaterThan(0);
    for (const u of res.unplaced) expect(u.reason).toMatch(/No valid slot|breaks a hard rule/);
    // Earlier template sessions win when not everything fits.
    expect(find(res, "long_run")).toBeDefined();
  });

  it("11. run + push/pull/legs: gym in order, legs never the day before the long run, no hard back-to-back", () => {
    const res = run();
    expect(res.unplaced).toEqual([]);
    const gym = res.sessions.filter((s) => s.sport === "gym").map((s) => s.type);
    expect(gym).toEqual(["push", "pull", "legs"]);
    const legs = find(res, "legs")!, lr = find(res, "long_run")!;
    const gap = Math.round((Date.parse(lr.date) - Date.parse(legs.date)) / 86400000);
    expect(gap).not.toBe(1);
    expect(res.warnings.join(" ")).not.toContain("order");
  });

  it("12. swimmer: 4 swims + 2 full-body gym, no runs, rain all week has no effect", () => {
    const tpl: Template = {
      sessions: [
        { id: "swim", sport: "swim", intensity: "moderate", duration_min: 60, per_week: 4, outdoor: false },
        { id: "full_body", sport: "gym", intensity: "hard", duration_min: 60, per_week: 2, muscle_groups: ["full_body"] },
      ],
      rules: [{ type: "min_gap_hours", muscle_group: "full_body", hours: 48 }],
    };
    const prefs = basePrefs({ preferred_time: { swim: "morning", gym: "evening" }, preferred_days: {} });
    const res = run({ template: tpl, prefs, weather_windows: weather({ override: { "*": rainAllDay } }) });
    expect(res.unplaced).toEqual([]);
    expect(res.sessions).toHaveLength(6);
    expect(res.sessions.every((s) => s.indoor)).toBe(true);
    expect(res.sessions.filter((s) => s.sport === "swim")).toHaveLength(4);
    metrics.possible += 6;
    metrics.placedWhenPossible += res.sessions.length;
  });

  it("13. recent_load avg 20 km, template 26 km: running trimmed to ≤ 22 km, reason names the cap", () => {
    const tpl = runPplTemplate();
    tpl.sessions.find((s) => s.id === "long_run")!.distance_km = 13;
    tpl.sessions.find((s) => s.id === "quality_run")!.distance_km = 7;
    tpl.sessions.find((s) => s.id === "easy_run")!.distance_km = 6; // 26 km
    const recent_load = { weekly_distance_km: { run: [19, 20, 21, 20] } };
    const res = run({ template: tpl, recent_load });
    const km = res.sessions.filter((s) => s.sport === "run").reduce((a, s) => a + (s.distance_km ?? 0), 0);
    expect(km).toBeLessThanOrEqual(22);
    expect(km).toBeGreaterThan(20);
    const trimmed = res.sessions.find((s) => s.reason.includes("cap"));
    expect(trimmed?.reason).toContain("22 km");
    expect(res.warnings.join(" ")).toContain("22 km");
  });

  it("14. quality run missed yesterday: replan offers a new slot this week without breaking H6", () => {
    const base = run({ busy_blocks: [] });
    const q = find(base, "quality_run")!;
    const today = new Date(Date.parse(q.date) + 86400000).toISOString().slice(0, 10);
    const rp = replanDay({
      date: today,
      current_plan: base,
      template: runPplTemplate(),
      prefs: basePrefs(),
      busy_blocks: [],
      weather_windows: weather(),
      missed_session_ids: ["quality_run"],
      change_note: "missed yesterday's quality run",
    });
    const c = rp.changes.find((x) => x.type === "quality_run")!;
    expect(c.action).toBe("reschedule_missed");
    expect(c.to!.start.slice(0, 10) >= today).toBe(true);
    verify(rp.plan, { week_start: WEEK, template: runPplTemplate(), prefs: basePrefs(), busy_blocks: [], weather_windows: weather() });
  });

  it("15. Strava not connected: plan built without recent_load, H7 skipped and stated", () => {
    const res = run();
    expect(res.inputs_used.recent_load).toBe(false);
    expect(res.warnings.join(" ")).toMatch(/H7/);
    expect(res.sessions).toHaveLength(6);
  });

  it("metrics: 0 hard violations, 100% completion when possible, 100% reason accuracy", () => {
    expect(metrics.violations).toBe(0);
    expect(metrics.reasonErrors).toBe(0);
    expect(metrics.placedWhenPossible).toBe(metrics.possible);
    console.log(`Layer 1: ${metrics.scenarios} plans checked · ${metrics.violations} hard violations · ${metrics.reasonErrors} reason errors · completion ${metrics.placedWhenPossible}/${metrics.possible}`);
  });
});

describe("extra solver checks", () => {
  it("no forecast: plans anyway and says so", () => {
    const res = planWeek({ week_start: WEEK, template: runPplTemplate(), prefs: basePrefs(), busy_blocks: workWeek(), timezone: TZ });
    expect(res.sessions.length).toBe(6);
    expect(res.warnings.join(" ")).toContain("No forecast");
    expect(res.inputs_used.weather).toBe(false);
  });

  it("nothing changed: replan proposes no moves", () => {
    const base = run({ busy_blocks: [] });
    const rp = replanDay({
      date: D(2), current_plan: base, template: runPplTemplate(), prefs: basePrefs(),
      busy_blocks: [], weather_windows: weather(),
    });
    expect(rp.changes).toEqual([]);
    expect(rp.summary).toContain("No change");
  });
});
