// Time-zone helpers. The solver works in local wall-clock minutes; these
// convert ISO 8601 instants to and from that frame for a given IANA zone.

import type { DayName } from "./types.ts";

export const DAY_NAMES: DayName[] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    fmt(tz);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of an instant in a zone. */
function wallParts(epochMs: number, tz: string) {
  const p: Record<string, number> = {};
  for (const part of fmt(tz).formatToParts(new Date(epochMs))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { y: p.year, m: p.month, d: p.day, h: p.hour % 24, min: p.minute, s: p.second };
}

/** Offset of the zone from UTC at an instant, in minutes. */
export function tzOffsetMin(epochMs: number, tz: string): number {
  const w = wallParts(epochMs, tz);
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s);
  return Math.round((asUtc - Math.floor(epochMs / 1000) * 1000) / 60000);
}

export function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function hhmm(min: number): string {
  const m = ((min % 1440) + 1440) % 1440;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

export function parseHHMM(s: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(s.trim());
  if (!m) throw new Error(`Bad time "${s}", expected HH:MM`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function dayDiff(a: string, b: string): number {
  const [y1, m1, d1] = a.split("-").map(Number);
  const [y2, m2, d2] = b.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

export function dayName(date: string): DayName {
  const [y, m, d] = date.split("-").map(Number);
  return DAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

export function prettyDate(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${dayName(date)} ${months[m - 1]} ${d}`;
}

/** Local wall time → epoch ms, resolving the zone offset (DST-aware). */
export function localToEpoch(date: string, minutes: number, tz: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  let off = tzOffsetMin(guess, tz);
  let utc = guess - off * 60000;
  const off2 = tzOffsetMin(utc, tz);
  if (off2 !== off) {
    off = off2;
    utc = guess - off * 60000;
  }
  return utc;
}

/** Local wall time → ISO 8601 with offset, e.g. 2026-12-13T07:00:00-05:00. */
export function localToIso(date: string, minutes: number, tz: string): string {
  const epoch = localToEpoch(date, minutes, tz);
  const off = tzOffsetMin(epoch, tz);
  const w = wallParts(epoch, tz);
  const sign = off >= 0 ? "+" : "-";
  const a = Math.abs(off);
  return `${w.y}-${pad(w.m)}-${pad(w.d)}T${pad(w.h)}:${pad(w.min)}:00${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

const NAIVE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/;

/**
 * ISO string → local {date, minutes} in the zone. Strings without an offset
 * are taken as local wall time already; bare dates mean midnight.
 */
export function isoToLocal(iso: string, tz: string): { date: string; minutes: number } {
  const naive = NAIVE.exec(iso.trim());
  if (naive) {
    return { date: naive[1], minutes: naive[2] ? Number(naive[2]) * 60 + Number(naive[3]) : 0 };
  }
  const epoch = Date.parse(iso);
  if (Number.isNaN(epoch)) throw new Error(`Bad ISO time "${iso}"`);
  const w = wallParts(epoch, tz);
  return { date: `${w.y}-${pad(w.m)}-${pad(w.d)}`, minutes: w.h * 60 + w.min };
}
