// End-to-end over HTTP: a real MCP client talks to the Worker's fetch handler.
// Open-Meteo is mocked; everything else is the deployed code path.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/index.ts";
import { UI_URI } from "../src/server.ts";
import { WEEK, basePrefs, runPplTemplate, workWeek } from "./fixtures/index.ts";

function openMeteo(start: string, days: number) {
  const time: string[] = [];
  for (let d = 0; d < days; d++) {
    const date = new Date(Date.parse(start) + d * 86400000).toISOString().slice(0, 10);
    for (let h = 0; h < 24; h++) time.push(`${date}T${String(h).padStart(2, "0")}:00`);
  }
  const dates = [...new Set(time.map((t) => t.slice(0, 10)))];
  return {
    timezone: "America/New_York",
    hourly: {
      time,
      temperature_2m: time.map((t) => 44 + Number(t.slice(11, 13)) / 2),
      apparent_temperature: time.map(() => 42),
      precipitation_probability: time.map(() => 5),
      precipitation: time.map(() => 0),
      wind_speed_10m: time.map(() => 5),
    },
    daily: { time: dates, sunrise: dates.map((d) => `${d}T06:50`), sunset: dates.map((d) => `${d}T18:10`) },
  };
}

const realFetch = globalThis.fetch;
let client: Client;

beforeAll(async () => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.open-meteo.com/")) {
      const q = new URL(url).searchParams;
      const days = Math.round((Date.parse(q.get("end_date")!) - Date.parse(q.get("start_date")!)) / 86400000) + 1;
      return new Response(JSON.stringify(openMeteo(q.get("start_date")!, days)), { headers: { "content-type": "application/json" } });
    }
    return realFetch(input as RequestInfo, init);
  });
  const toWorker = (input: RequestInfo | URL, init?: RequestInit) =>
    worker.fetch(input instanceof Request ? input : new Request(String(input), init));
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://worker.test/mcp"), { fetch: toWorker }));
});

afterAll(async () => {
  await client.close();
  vi.unstubAllGlobals();
});

describe("remote MCP server", () => {
  it("lists the four tools and the week-view resource", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_weather_windows", "plan_week", "replan_day", "show_week"]);
    const show = tools.find((t) => t.name === "show_week")!;
    expect((show._meta as { ui?: { resourceUri?: string } }).ui?.resourceUri).toBe(UI_URI);
    const res = await client.readResource({ uri: UI_URI });
    const c = res.contents[0] as { mimeType?: string; text?: string };
    expect(c.mimeType).toBe("text/html;profile=mcp-app");
    expect(c.text).toContain("<!doctype html>");
  });

  it("runs the weekly flow: weather → plan → show", async () => {
    const wx = await client.callTool({ name: "get_weather_windows", arguments: { lat: 40.7, lon: -74, start_date: WEEK, days: 7, prefs: { earliest_start: "06:00", latest_end: "21:00" } } });
    expect(wx.isError).toBeFalsy();
    const windows = wx.structuredContent as { timezone: string; days: unknown[] };
    expect(windows.days).toHaveLength(7);

    const plan = await client.callTool({
      name: "plan_week",
      arguments: { week_start: WEEK, busy_blocks: workWeek(), template: runPplTemplate(), prefs: basePrefs(), weather_windows: windows, cycle_phase: "follicular" },
    });
    expect(plan.isError).toBeFalsy();
    const res = plan.structuredContent as { sessions: { start: string; reason: string }[]; unplaced: unknown[] };
    expect(res.sessions).toHaveLength(6);
    const text = (plan.content as { text: string }[])[0].text;
    expect(text).toContain("| Day | Time | Session | Where | Why |");

    const show = await client.callTool({
      name: "show_week",
      arguments: { sessions: res.sessions, unplaced: res.unplaced, busy_blocks: workWeek(), weather_windows: windows, template: runPplTemplate(), prefs: basePrefs() },
    });
    expect(show.isError).toBeFalsy();
    const view = (show._meta as { view: { sessions: { valid_slots?: unknown[] }[]; drag_enabled: boolean } }).view;
    expect(view.drag_enabled).toBe(true);
    expect(view.sessions.every((s) => (s.valid_slots?.length ?? 0) > 0)).toBe(true);
    expect((show.content as { text: string }[])[0].text).toContain("| Day |");
  });

  it("plan_week can fetch the forecast itself from a location", async () => {
    const plan = await client.callTool({
      name: "plan_week",
      arguments: { week_start: WEEK, busy_blocks: [], template: runPplTemplate(), prefs: basePrefs(), location: { lat: 40.7, lon: -74 } },
    });
    const res = plan.structuredContent as { inputs_used: { weather: boolean }; sessions: unknown[] };
    expect(res.inputs_used.weather).toBe(true);
    expect(res.sessions).toHaveLength(6);
  });

  it("rejects bad input with a tool error, not a crash", async () => {
    const r = await client.callTool({ name: "plan_week", arguments: { week_start: WEEK, template: runPplTemplate(), prefs: basePrefs() } });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0].text).toMatch(/time zone/);
  });
});

describe("lenient HTTP handling (no sign-in prompts)", () => {
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } });
  const call = (method: string, headers: Record<string, string> = {}, body?: string, path = "/mcp") =>
    worker.fetch(new Request(`http://worker.test${path}`, { method, headers, body }));

  it("accepts a POST whatever its Accept header", async () => {
    for (const accept of [undefined, "application/json", "*/*"]) {
      const h: Record<string, string> = { "content-type": "application/json" };
      if (accept) h.accept = accept;
      const r = await call("POST", h, init);
      expect(r.status, `accept=${accept}`).toBe(200);
    }
  });
  it("answers GET, DELETE and HEAD with 405, never 401 or 404", async () => {
    for (const m of ["GET", "DELETE", "HEAD"]) {
      const r = await call(m, { accept: "application/json, text/event-stream" });
      expect(r.status, m).toBe(405);
    }
  });
  it("serves /mcp/ with a trailing slash too", async () => {
    const r = await call("POST", { "content-type": "application/json" }, init, "/mcp/");
    expect(r.status).toBe(200);
  });
  it("has no OAuth metadata", async () => {
    const r = await call("GET", {}, undefined, "/.well-known/oauth-protected-resource");
    expect(r.status).toBe(404);
  });
});
