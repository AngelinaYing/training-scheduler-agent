// get_weather_windows: score each hour for outdoor running from the
// Open-Meteo hourly forecast (free, no key). Scoring is pure and tested
// separately from the fetch.

import { addDays, parseHHMM } from "./time.ts";
import type { WeatherDay, WeatherFlag, WeatherHour, WeatherWindows } from "./types.ts";

export interface WeatherPrefs {
  outdoor_temp_f?: [number, number];
  rain_tolerance_pct?: number;
  wind_max_mph?: number;
  earliest_start?: string;
  latest_end?: string;
}

export interface RawHour {
  hour: number; // 0–23 local
  temp_f: number;
  feels_like_f?: number;
  rain_pct: number;
  precip_mm: number;
  wind_mph: number;
}

/** Score one hour 0–100 and flag what makes it bad for an outdoor run. */
export function scoreHour(
  h: RawHour,
  daylight: { sunrise_min: number; sunset_min: number },
  prefs: WeatherPrefs,
): { score: number; flags: WeatherFlag[] } {
  const [lo, hi] = prefs.outdoor_temp_f ?? [35, 75];
  const rainTol = prefs.rain_tolerance_pct ?? 40;
  const windMax = prefs.wind_max_mph ?? 20;
  const flags: WeatherFlag[] = [];

  let score: number;
  if (h.temp_f > hi) {
    flags.push("too_hot");
    score = Math.max(0, 30 - 3 * (h.temp_f - hi));
  } else if (h.temp_f < lo) {
    flags.push("too_cold");
    score = Math.max(0, 30 - 3 * (lo - h.temp_f));
  } else {
    const ideal = lo + (hi - lo) * 0.45;
    const half = Math.max(1, (hi - lo) / 2);
    score = 100 - 40 * Math.min(1, Math.abs(h.temp_f - ideal) / half);
  }

  if (h.rain_pct >= rainTol || h.precip_mm >= 0.5) {
    flags.push("rain");
    score = Math.min(score, 15);
  } else {
    score -= h.rain_pct * 0.3;
  }

  if (h.wind_mph >= windMax) {
    flags.push("wind");
    score -= 25;
  } else {
    score -= (h.wind_mph / windMax) * 10;
  }

  // Dark if most of the hour falls outside sunrise–sunset.
  const start = h.hour * 60;
  const lit = Math.max(0, Math.min(start + 60, daylight.sunset_min) - Math.max(start, daylight.sunrise_min));
  if (lit < 30) {
    flags.push("dark");
    score = 0;
  }

  return { score: Math.round(Math.max(0, Math.min(100, score))), flags };
}

export function buildDay(
  date: string,
  sunrise: string,
  sunset: string,
  hours: RawHour[],
  prefs: WeatherPrefs,
): WeatherDay {
  const daylight = { sunrise_min: parseHHMM(sunrise), sunset_min: parseHHMM(sunset) };
  const from = prefs.earliest_start ? Math.floor(parseHHMM(prefs.earliest_start) / 60) : 0;
  const to = prefs.latest_end ? Math.ceil(parseHHMM(prefs.latest_end) / 60) : 24;
  const out: WeatherHour[] = hours
    .filter((h) => h.hour >= from && h.hour < to)
    .map((h) => {
      const { score, flags } = scoreHour(h, daylight, prefs);
      return {
        hour: `${String(h.hour).padStart(2, "0")}:00`,
        temp_f: Math.round(h.temp_f),
        ...(h.feels_like_f !== undefined ? { feels_like_f: Math.round(h.feels_like_f) } : {}),
        rain_pct: Math.round(h.rain_pct),
        precip_mm: Math.round(h.precip_mm * 10) / 10,
        wind_mph: Math.round(h.wind_mph),
        score,
        flags,
      };
    });
  return { date, sunrise, sunset, hours: out };
}

export interface WeatherRequest extends WeatherPrefs {
  lat: number;
  lon: number;
  start_date: string;
  days: number;
  timezone?: string;
}

type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface OpenMeteoResponse {
  timezone: string;
  hourly: {
    time: string[];
    temperature_2m: number[];
    apparent_temperature?: number[];
    precipitation_probability?: (number | null)[];
    precipitation?: (number | null)[];
    wind_speed_10m?: (number | null)[];
  };
  daily: { time: string[]; sunrise: string[]; sunset: string[] };
}

export async function getWeatherWindows(req: WeatherRequest, fetcher: FetchLike = fetch): Promise<WeatherWindows> {
  const days = Math.max(1, Math.min(7, Math.round(req.days)));
  const end = addDays(req.start_date, days - 1);
  const params = new URLSearchParams({
    latitude: String(req.lat),
    longitude: String(req.lon),
    hourly: "temperature_2m,apparent_temperature,precipitation_probability,precipitation,wind_speed_10m",
    daily: "sunrise,sunset",
    temperature_unit: "fahrenheit",
    wind_speed_unit: "mph",
    precipitation_unit: "mm",
    timezone: req.timezone ?? "auto",
    start_date: req.start_date,
    end_date: end,
  });
  const res = await fetcher(`https://api.open-meteo.com/v1/forecast?${params}`);
  if (!res.ok) throw new Error(`Open-Meteo returned HTTP ${res.status}`);
  const data = (await res.json()) as OpenMeteoResponse;
  return fromOpenMeteo(data, req);
}

/** Convert an Open-Meteo response (local times, timezone set) into weather windows. */
export function fromOpenMeteo(data: OpenMeteoResponse, req: WeatherRequest): WeatherWindows {
  const byDate = new Map<string, RawHour[]>();
  data.hourly.time.forEach((t, i) => {
    const date = t.slice(0, 10);
    const hour = Number(t.slice(11, 13));
    const list = byDate.get(date) ?? [];
    list.push({
      hour,
      temp_f: data.hourly.temperature_2m[i],
      feels_like_f: data.hourly.apparent_temperature?.[i] ?? undefined,
      rain_pct: data.hourly.precipitation_probability?.[i] ?? 0,
      precip_mm: data.hourly.precipitation?.[i] ?? 0,
      wind_mph: data.hourly.wind_speed_10m?.[i] ?? 0,
    });
    byDate.set(date, list);
  });
  const days = data.daily.time.map((date, i) =>
    buildDay(date, data.daily.sunrise[i].slice(11, 16), data.daily.sunset[i].slice(11, 16), byDate.get(date) ?? [], req),
  );
  return {
    timezone: data.timezone,
    lat: req.lat,
    lon: req.lon,
    temp_range_f: req.outdoor_temp_f ?? [35, 75],
    days,
  };
}
