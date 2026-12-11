// The MCP server: four stateless tools and the week-view UI resource.
// Nothing a call carries is stored; every input is discarded after the response.

import { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import WEEK_HTML from "./generated/week-html.ts";
import { planWeek, replanDay } from "./solver/plan.ts";
import { buildWeekView, planTable } from "./solver/view.ts";
import type { PlannedSession, Prefs, Template, WeatherWindows } from "./types.ts";
import { getWeatherWindows } from "./weather.ts";

export const UI_URI = "ui://training-scheduler/week-view.html";

// ---------------------------------------------------------------- schemas

const hhmm = z.string().regex(/^\d{1,2}:\d{2}$/, "HH:MM");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const dayName = z.enum(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
const phase = z.enum(["menstrual", "follicular", "ovulatory", "luteal"]);
const readiness = z.enum(["low", "normal", "high"]);

const templateSchema = z.object({
  sessions: z.array(
    z.object({
      id: z.string().describe("Unique id, e.g. long_run, push"),
      sport: z.string().describe("Any sport: run, gym, swim, bike, yoga, climb …"),
      intensity: z.enum(["easy", "moderate", "hard"]),
      duration_min: z.number().positive(),
      per_week: z.number().int().min(0).default(1),
      outdoor: z.union([z.boolean(), z.literal("prefer")]).optional().describe('true = outdoor only, "prefer" = outdoor with treadmill fallback, false/absent = indoor'),
      muscle_groups: z.array(z.string()).optional(),
      distance_km: z.number().positive().optional().describe("Needed for the weekly increase cap"),
      travel_min: z.number().int().min(0).max(180).optional().describe("One-way travel time to where this happens; kept free before and after"),
    }),
  ).min(1).describe("Listed in priority order: earlier sessions win when not everything fits."),
  rules: z.array(
    z.union([
      z.object({ type: z.literal("not_day_before"), session: z.string(), target: z.string() }),
      z.object({ type: z.literal("not_same_day"), session: z.string(), target: z.string() }),
      z.object({ type: z.literal("min_gap_hours"), session: z.string().optional(), muscle_group: z.string().optional(), hours: z.number().positive() }),
      z.object({ type: z.literal("order"), sequence: z.array(z.string()).min(2) }),
    ]),
  ).optional(),
});

const prefsSchema = z.object({
  outdoor_temp_f: z.tuple([z.number(), z.number()]).optional(),
  rain_tolerance_pct: z.number().min(0).max(100).optional(),
  wind_max_mph: z.number().positive().optional(),
  earliest_start: hhmm.optional(),
  latest_end: hhmm.optional(),
  preferred_time: z.record(z.string(), z.enum(["morning", "afternoon", "evening", "any"])).optional(),
  preferred_days: z.record(z.string(), z.array(dayName)).optional(),
  buffer_min: z.number().min(0).optional(),
  max_sessions_per_day: z.number().int().min(1).optional(),
  max_weekly_increase_pct: z.number().min(0).optional(),
  low_energy_phases: z.array(phase).optional().describe("Phases the user says feel low-energy; empty turns S5 off"),
  weights: z.object({
    weather: z.number(), preferred_time: z.number(), preferred_days: z.number(), recovery: z.number(),
    cycle: z.number(), spread: z.number(), order: z.number(),
  }).partial().optional(),
  slot_step_min: z.number().int().min(5).max(60).optional(),
  avoid_windows: z
    .array(z.object({ days: z.array(dayName).optional(), from: hhmm, to: hhmm, sessions: z.array(z.string()).optional() }))
    .optional()
    .describe("Soft: hours to avoid, e.g. gym peak hours; a slot overlapping one loses its preferred-time score"),
  duration_step_min: z.number().int().min(5).max(60).optional().describe("Round session durations up to this many minutes, e.g. 15 to match calendar blocks"),
});

const weatherSchema = z.object({
  timezone: z.string(),
  lat: z.number().optional(),
  lon: z.number().optional(),
  temp_range_f: z.tuple([z.number(), z.number()]).optional(),
  days: z.array(z.object({
    date,
    sunrise: hhmm,
    sunset: hhmm,
    hours: z.array(z.object({
      hour: hhmm, temp_f: z.number(), feels_like_f: z.number().optional(), rain_pct: z.number(),
      precip_mm: z.number(), wind_mph: z.number(), score: z.number(), flags: z.array(z.string()),
    })),
  })),
}).describe("The structuredContent returned by get_weather_windows, passed through unchanged.");

const locationSchema = z.object({ lat: z.number(), lon: z.number() })
  .describe("Instead of weather_windows: the server fetches the same Open-Meteo forecast itself (saves tokens).");

const busySchema = z.array(z.object({ start: z.string(), end: z.string() }))
  .describe("Busy times only, ISO 8601 with offset. Never include event titles.");

const sessionSchema = z.object({
  id: z.string(), type: z.string(), sport: z.string(), intensity: z.enum(["easy", "moderate", "hard"]),
  date, start: z.string(), end: z.string(), indoor: z.boolean(), duration_min: z.number(),
  distance_km: z.number().optional(), reason: z.string(),
  title: z.string().max(80).optional().describe("Name the user gave the session in the week view"),
});

const unplacedSchema = z.object({ id: z.string(), type: z.string(), reason: z.string() });

const perDay = <T extends z.ZodType>(t: T) => z.union([t, z.record(date, t)]);

// ---------------------------------------------------------------- helpers

type Fetcher = typeof fetch;

async function resolveWeather(
  args: { weather_windows?: WeatherWindows; location?: { lat: number; lon: number } },
  start: string,
  days: number,
  prefs: Prefs | undefined,
  fetcher: Fetcher,
  warnings: string[],
): Promise<WeatherWindows | undefined> {
  if (args.weather_windows) return args.weather_windows;
  if (!args.location) return undefined;
  try {
    return await getWeatherWindows({ ...args.location, start_date: start, days, ...(prefs ?? {}) }, fetcher);
  } catch (e) {
    warnings.push(`Forecast unavailable (${(e as Error).message}).`);
    return undefined;
  }
}

function ok(text: string, structured: Record<string, unknown>, meta?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: structured,
    ...(meta ? { _meta: meta } : {}),
  };
}

function fail(e: unknown) {
  return { content: [{ type: "text" as const, text: `Error: ${(e as Error).message}` }], isError: true };
}

function weatherSummary(w: WeatherWindows): string {
  return w.days.map((d) => {
    const good = d.hours.filter((h) => h.flags.length === 0);
    const best = [...good].sort((a, b) => b.score - a.score)[0];
    const rain = d.hours.filter((h) => h.flags.includes("rain")).map((h) => h.hour);
    const hot = d.hours.filter((h) => h.flags.includes("too_hot")).map((h) => h.hour);
    const parts = [`${d.date}: daylight ${d.sunrise}–${d.sunset}`];
    parts.push(best ? `best ${best.hour} (${best.score}, ${best.temp_f}°F)` : "no good outdoor hour");
    if (rain.length) parts.push(`rain ${rain[0]}–${rain[rain.length - 1]}`);
    if (hot.length) parts.push(`too hot ${hot[0]}–${hot[hot.length - 1]}`);
    return parts.join(", ");
  }).join("\n");
}

// ---------------------------------------------------------------- server

export function createServer(fetcher: Fetcher = (u) => fetch(u)): McpServer {
  const server = new McpServer({ name: "training-scheduler", version: "0.1.0" });

  server.registerTool(
    "get_weather_windows",
    {
      title: "Score hours for outdoor running",
      description:
        "Hourly outdoor-running score (0–100) from the Open-Meteo forecast, with flags too_hot, too_cold, rain, wind, dark, plus sunrise/sunset per day. Pass the result unchanged to plan_week / replan_day / show_week as weather_windows, or pass location there instead.",
      inputSchema: z.object({
        lat: z.number().min(-90).max(90),
        lon: z.number().min(-180).max(180),
        start_date: date,
        days: z.number().int().min(1).max(14),
        prefs: prefsSchema.pick({ outdoor_temp_f: true, rain_tolerance_pct: true, wind_max_mph: true, earliest_start: true, latest_end: true }).optional(),
        timezone: z.string().optional().describe("IANA zone; defaults to the location's zone"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const w = await getWeatherWindows({ lat: args.lat, lon: args.lon, start_date: args.start_date, days: args.days, timezone: args.timezone, ...(args.prefs ?? {}) }, fetcher);
        return ok(`${weatherSummary(w)}\n\n${JSON.stringify(w)}`, w as unknown as Record<string, unknown>);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "plan_week",
    {
      title: "Plan the training week",
      description:
        "Places the template's sessions into a date range (a week by default, or 1–14 days) around busy blocks, weather, daylight and recovery. Hard rules are never broken; sessions that do not fit go to unplaced[] with the reason. Every session has a one-line reason. For one-off requests pass a smaller template (e.g. just one swim, per_week = how many in this range) and the sessions already decided in keep[], so rules count them and they stay put. Use only the times this returns; never invent a slot. Writes nothing anywhere.",
      inputSchema: z.object({
        week_start: date.describe("First day to plan"),
        days: z.number().int().min(1).max(14).default(7).describe("How many days to plan from week_start; per_week counts are per this range"),
        keep: z.array(sessionSchema).optional().describe("Sessions already decided (on the calendar or approved). Never moved and not returned; every rule counts them, including days just before or after the range."),
        busy_blocks: busySchema.default([]),
        template: templateSchema,
        prefs: prefsSchema.default({}),
        weather_windows: weatherSchema.optional(),
        location: locationSchema.optional(),
        timezone: z.string().optional().describe("IANA zone; required only when no weather is passed"),
        cycle_phase: perDay(phase).optional().describe("One word, e.g. luteal (applies to the whole week), or a map date → phase. Omit if unknown."),
        readiness: perDay(readiness).optional().describe("low/normal/high for today (the first day), or a map date → value. Omit if unknown."),
        recent_load: z.object({
          weekly_distance_km: z.record(z.string(), z.array(z.number())).optional().describe("Per sport, last 4 weeks, oldest first"),
          missed_last_week: z.array(z.string()).optional(),
        }).optional(),
        now: z.string().optional().describe("ISO time; no slot is proposed before it"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const warnings: string[] = [];
        const ww = await resolveWeather(args, args.week_start, args.days, args.prefs, fetcher, warnings);
        const res = planWeek({ ...args, template: args.template as Template, weather_windows: ww });
        res.warnings.unshift(...warnings);
        const text = `${planTable(res.sessions, res.unplaced, res.warnings, res.timezone)}\n\n${JSON.stringify(res)}`;
        return ok(text, res as unknown as Record<string, unknown>);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "replan_day",
    {
      title: "Re-fit one day",
      description:
        "Re-fits the plan after a change on one day (new busy block, forecast now breaking the rain/temperature/daylight rules, low readiness on a hard day, or a session missed yesterday). Returns proposed changes, each with a reason; sessions that need not move stay where they are. Propose these to the user and move calendar events only after an explicit yes.",
      inputSchema: z.object({
        date: date.describe("The day being replanned (usually today)"),
        current_plan: z.union([z.object({ sessions: z.array(sessionSchema), week_start: date.optional() }).passthrough(), z.array(sessionSchema)]),
        template: templateSchema,
        prefs: prefsSchema.default({}),
        busy_blocks: busySchema.default([]),
        weather_windows: weatherSchema.optional(),
        location: locationSchema.optional(),
        timezone: z.string().optional(),
        readiness: perDay(readiness).optional().describe("Today's readiness (applies to date), or a map"),
        cycle_phase: perDay(phase).optional(),
        missed_session_ids: z.array(z.string()).optional().describe("Planned sessions with no matching activity (e.g. from Strava)"),
        change_note: z.string().max(300).default("").describe("Short note on what changed; no health data"),
        now: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const warnings: string[] = [];
        const ww = await resolveWeather(args, args.date, 7, args.prefs, fetcher, warnings);
        const res = replanDay({ ...args, template: args.template as Template, weather_windows: ww, current_plan: args.current_plan as { sessions: PlannedSession[] } });
        res.plan.warnings.unshift(...warnings);
        const lines = res.changes.length
          ? res.changes.map((c) => `- **${c.action}** ${c.session_id}${c.from ? ` from ${c.from.start}` : ""}${c.to ? ` to ${c.to.start}${c.to.indoor ? " (indoor)" : ""}` : ""}: ${c.reason}`)
          : [`- ${res.summary}`];
        const text = `Proposed changes for ${res.date}:\n${lines.join("\n")}\n\n${JSON.stringify(res)}`;
        return ok(text, res as unknown as Record<string, unknown>);
      } catch (e) {
        return fail(e);
      }
    },
  );

  registerAppTool(
    server,
    "show_week",
    {
      title: "Show the week",
      description:
        "Renders the editable week view: day columns, busy blocks (no titles), weather shading, session cards with reasons, and a tray for sessions that did not fit. The user can move sessions, change their start and end times, rename them, and approve or skip each one; every session carries issues[] (plain-words problems with where it now sits). Their decisions come back as a chat message with the final names and times. Pass template and prefs so suggested slots and rule checks are available. Clients without MCP Apps get the plan as a text table.",
      inputSchema: z.object({
        sessions: z.array(sessionSchema),
        unplaced: z.array(unplacedSchema).default([]),
        busy_blocks: busySchema.default([]),
        weather_windows: weatherSchema.optional(),
        location: locationSchema.optional(),
        timezone: z.string().optional(),
        week_start: date.optional(),
        days: z.number().int().min(1).max(14).default(7).describe("Number of day columns"),
        keep: z.array(sessionSchema).optional().describe("Sessions already decided; shown as fixed blocks and counted by the rule checks"),
        template: templateSchema.optional(),
        prefs: prefsSchema.optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: UI_URI } },
    },
    async (args) => {
      try {
        const warnings: string[] = [];
        const start = args.week_start ?? [...args.sessions].map((s) => s.date).sort()[0];
        const ww = start ? await resolveWeather(args, start, args.days, args.prefs, fetcher, warnings) : args.weather_windows;
        const view = buildWeekView({ ...args, template: args.template as Template | undefined, weather_windows: ww });
        const text = `${planTable(args.sessions, args.unplaced, warnings, view.timezone)}\n\n(The week view is shown to the user; wait for their approval before writing to the calendar.)`;
        return ok(text, { week_start: view.week_start, sessions: args.sessions.length, unplaced: args.unplaced.length }, { view });
      } catch (e) {
        return fail(e);
      }
    },
  );

  registerAppResource(
    server,
    "Training week view",
    UI_URI,
    { description: "Interactive week plan with approve / skip / drag actions", mimeType: RESOURCE_MIME_TYPE },
    async () => ({ contents: [{ uri: UI_URI, mimeType: RESOURCE_MIME_TYPE, text: WEEK_HTML }] }),
  );

  return server;
}
