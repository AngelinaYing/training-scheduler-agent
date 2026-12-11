import { describe, expect, it } from "vitest";
import { getWeatherWindows, scoreHour } from "../src/weather.ts";

const day = { sunrise_min: 7 * 60, sunset_min: 17 * 60 };
const prefs = { outdoor_temp_f: [35, 75] as [number, number] };
const h = (over: Partial<Parameters<typeof scoreHour>[0]> = {}) => ({
  hour: 9, temp_f: 52, rain_pct: 0, precip_mm: 0, wind_mph: 4, ...over,
});

describe("scoreHour", () => {
  it("rates a cool, dry, calm daylight hour highly", () => {
    const r = scoreHour(h(), day, prefs);
    expect(r.flags).toEqual([]);
    expect(r.score).toBeGreaterThan(85);
  });
  it("flags heat, cold, rain, wind and dark", () => {
    expect(scoreHour(h({ temp_f: 90 }), day, prefs).flags).toContain("too_hot");
    expect(scoreHour(h({ temp_f: 20 }), day, prefs).flags).toContain("too_cold");
    expect(scoreHour(h({ rain_pct: 70 }), day, prefs).flags).toContain("rain");
    expect(scoreHour(h({ precip_mm: 1.2 }), day, prefs).flags).toContain("rain");
    expect(scoreHour(h({ wind_mph: 28 }), day, prefs).flags).toContain("wind");
    const dark = scoreHour(h({ hour: 18 }), day, prefs);
    expect(dark.flags).toContain("dark");
    expect(dark.score).toBe(0);
  });
  it("respects the user's rain tolerance", () => {
    expect(scoreHour(h({ rain_pct: 30 }), day, { ...prefs, rain_tolerance_pct: 20 }).flags).toContain("rain");
    expect(scoreHour(h({ rain_pct: 30 }), day, { ...prefs, rain_tolerance_pct: 50 }).flags).not.toContain("rain");
  });
});

describe("getWeatherWindows (Open-Meteo, mocked)", () => {
  it("builds per-day windows in the forecast's time zone", async () => {
    const times = Array.from({ length: 48 }, (_, i) => `2026-12-1${4 + Math.floor(i / 24)}T${String(i % 24).padStart(2, "0")}:00`);
    let url = "";
    const fake = async (u: string) => {
      url = u;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          timezone: "America/New_York",
          hourly: {
            time: times,
            temperature_2m: times.map(() => 50),
            apparent_temperature: times.map(() => 47),
            precipitation_probability: times.map((_, i) => (i === 33 ? 80 : 5)),
            precipitation: times.map(() => 0),
            wind_speed_10m: times.map(() => 5),
          },
          daily: { time: ["2026-12-14", "2026-12-15"], sunrise: ["2026-12-14T07:12", "2026-12-15T07:13"], sunset: ["2026-12-14T16:29", "2026-12-15T16:30"] },
        }),
      };
    };
    const w = await getWeatherWindows({ lat: 40.7, lon: -74, start_date: "2026-12-14", days: 2, earliest_start: "06:00", latest_end: "21:00" }, fake);
    expect(url).toContain("start_date=2026-12-14");
    expect(url).toContain("end_date=2026-12-15");
    expect(url).toContain("temperature_unit=fahrenheit");
    expect(w.timezone).toBe("America/New_York");
    expect(w.days).toHaveLength(2);
    expect(w.days[0].hours[0].hour).toBe("06:00");
    expect(w.days[0].hours.at(-1)!.hour).toBe("20:00");
    expect(w.days[0].sunrise).toBe("07:12");
    expect(w.days[1].hours.find((x) => x.hour === "09:00")!.flags).toContain("rain");
  });
});
