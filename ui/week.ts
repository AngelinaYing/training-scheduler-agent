// Week-view MCP App. Shows the plan from show_week and lets the user change it
// by hand: drag to move, drag the top or bottom edge to change the times, and
// edit the name, day and times in the panel. After each change it asks the
// server (show_week) to re-check every session, so problems show up straight
// away. Decisions go back to the host as a chat message; the host writes to
// the calendar, and only after this explicit approval.

import { App } from "@modelcontextprotocol/ext-apps";
import type { WeekView } from "../src/solver/view.ts";

type Session = WeekView["sessions"][number];
type Decision = "pending" | "approved" | "skipped";

const PX = 0.75; // px per minute
const SNAP = 15; // minutes
const PALETTE = ["#2563eb", "#16a34a", "#ea580c", "#9333ea", "#0891b2", "#db2777", "#ca8a04", "#4f46e5"];

let view: WeekView | null = null;
let toolArgs: Record<string, unknown> | null = null;
const decisions = new Map<string, Decision>();
const planned = new Map<string, { date: string; start_min: number; end_min: number; indoor: boolean }>();
const colors = new Map<string, string>();
let selected: string | null = null;
let sent = false;
let note = "";
let busyRefresh = false;

const app = new App({ name: "training-week-view", version: "0.2.0" }, {}, { autoResize: true });
const root = document.getElementById("app")!;

// ---------------------------------------------------------------- helpers

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const parseTime = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const y = (min: number) => (min - view!.window.start_min) * PX;
const dayLabel = (date: string) => view!.days.find((d) => d.date === date)?.label ?? date;
const shortDay = (date: string) => dayLabel(date).split(" ")[0];
const pretty = (id: string) => { const t = id.replace(/[_-]+/g, " ").trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
const nameOf = (s: Session) => s.title || pretty(s.type);
const colorOf = (s: Session) => colors.get(s.type) ?? PALETTE[0];
const snap = (m: number) => Math.round(m / SNAP) * SNAP;
const intensityWord = { easy: "Easy", moderate: "Moderate", hard: "Hard" } as const;

function assignColors() {
  for (const s of view!.sessions) if (!colors.has(s.type)) colors.set(s.type, PALETTE[colors.size % PALETTE.length]);
}

/** Runs of consecutive hours sharing a weather problem, for shading and labels. */
function weatherRuns(d: WeekView["days"][number]) {
  const v = view!;
  const runs: { kind: "rain" | "heat" | "cold"; from: number; to: number; label: string }[] = [];
  const kindOf = (f: string[]) => (f.includes("rain") ? "rain" : f.includes("too_hot") ? "heat" : f.includes("too_cold") ? "cold" : null);
  for (const h of d.hours) {
    const k = kindOf(h.flags);
    if (!k || h.flags.includes("dark")) continue;
    const from = Math.max(h.hour * 60, v.window.start_min), to = Math.min(h.hour * 60 + 60, v.window.end_min);
    if (to <= from) continue;
    const last = runs[runs.length - 1];
    if (last && last.kind === k && last.to === from) { last.to = to; continue; }
    runs.push({ kind: k, from, to, label: k === "rain" ? `Rain ${h.rain_pct}%` : `${h.temp_f}°F` });
  }
  return runs;
}

function dayNote(d: WeekView["days"][number]): string {
  if (!d.hours.length) return "No forecast";
  const lit = d.hours.filter((h) => !h.flags.includes("dark"));
  const pool = lit.length ? lit : d.hours;
  const lo = Math.min(...pool.map((h) => h.temp_f)), hi = Math.max(...pool.map((h) => h.temp_f));
  const rain = lit.filter((h) => h.flags.includes("rain"));
  return `${lo}–${hi}°F${rain.length ? ` · rain ${hhmm(rain[0].hour * 60)}–${hhmm(rain[rain.length - 1].hour * 60 + 60)}` : ""}`;
}

/** Merge a session's valid start times into green regions, per day. */
function validRegions(s: Session) {
  const dur = s.end_min - s.start_min;
  const byDay = new Map<string, number[]>();
  for (const v of s.valid_slots ?? []) byDay.set(v.date, [...(byDay.get(v.date) ?? []), v.start_min]);
  const out: { date: string; from: number; to: number }[] = [];
  for (const [date, starts] of byDay) {
    starts.sort((a, b) => a - b);
    let a = starts[0], b = starts[0];
    for (const st of starts.slice(1)) {
      if (st - b <= 30) { b = st; continue; }
      out.push({ date, from: a, to: b + dur }); a = b = st;
    }
    out.push({ date, from: a, to: b + dur });
  }
  return out;
}

function fits(s: Session, date: string, start: number, end: number): string | null {
  if (end - start === s.end_min - s.start_min && s.valid_slots?.some((v) => v.date === date && v.start_min === start)) return null;
  if (view!.busy.some((b) => b.date === date && b.start_min < end && start < b.end_min)) return "Overlaps a busy time";
  return "Not a suggested time: checked when you let go";
}

// ---------------------------------------------------------------- render

function render() {
  if (!view) return;
  const v = view;
  const sc0 = document.querySelector(".scroller");
  const keep = sc0 ? [sc0.scrollTop, sc0.scrollLeft] : null;
  const height = (v.window.end_min - v.window.start_min) * PX;
  const count = (d: Decision) => v.sessions.filter((s) => (decisions.get(s.id) ?? "pending") === d).length;
  const flagged = v.sessions.filter((s) => s.issues.length && decisions.get(s.id) !== "skipped").length;

  const gutter: string[] = [];
  for (let m = Math.ceil(v.window.start_min / 60) * 60; m <= v.window.end_min; m += 60) gutter.push(`<div style="top:${y(m)}px">${hhmm(m)}</div>`);

  const cols = v.days.map((d) => {
    const p: string[] = [];
    for (let m = Math.ceil(v.window.start_min / 60) * 60; m < v.window.end_min; m += 60) p.push(`<div class="hourline" style="top:${y(m)}px"></div>`);
    if (d.sunrise_min !== undefined && d.sunrise_min > v.window.start_min) p.push(`<div class="shade night" style="top:0;height:${y(d.sunrise_min)}px"><em>Dark</em></div>`);
    if (d.sunset_min !== undefined && d.sunset_min < v.window.end_min) p.push(`<div class="shade night" style="top:${y(d.sunset_min)}px;bottom:0"><em>Dark</em></div>`);
    for (const r of weatherRuns(d)) p.push(`<div class="shade ${r.kind}" style="top:${y(r.from)}px;height:${(r.to - r.from) * PX}px"><em>${esc(r.label)}</em></div>`);
    for (const b of v.busy.filter((b) => b.date === d.date)) {
      const a = Math.max(b.start_min, v.window.start_min), z = Math.min(b.end_min, v.window.end_min);
      if (z > a) p.push(`<div class="busy" style="top:${y(a)}px;height:${(z - a) * PX}px">${z - a >= 30 ? esc(b.label ?? "Busy") : ""}</div>`);
    }
    for (const s of v.sessions.filter((s) => s.date === d.date)) p.push(cardHtml(s));
    return `<div class="col" data-date="${d.date}" style="height:${height}px">${p.join("")}</div>`;
  });

  const kinds = [...new Map(v.sessions.map((s) => [s.type, s])).values()];
  const legend = [
    ...kinds.map((s) => `<span><i class="sw" style="background:${colorOf(s)}"></i>${esc(pretty(s.type))}</span>`),
    `<span class="sep"></span>`,
    `<span><i class="sw" style="background:var(--busy-bg)"></i>Busy</span>`,
    `<span><i class="sw" style="background:rgba(59,130,246,.35)"></i>Rain likely</span>`,
    `<span><i class="sw" style="background:rgba(239,68,68,.3)"></i>Too hot or cold</span>`,
    `<span><i class="sw" style="background:rgba(90,100,130,.25)"></i>Dark</span>`,
  ].join("");

  root.innerHTML = `
    <header>
      <h1>${v.days.length === 7 ? `Week of ${esc(dayLabel(v.week_start))}` : `${esc(dayLabel(v.days[0].date))} – ${esc(dayLabel(v.days[v.days.length - 1].date))}`}</h1>
      <span class="sub">${v.sessions.length} sessions${flagged ? ` · <b>${flagged} need a look</b>` : ""}</span>
    </header>
    <div class="legend">${legend}</div>
    <div class="scroller"><div class="grid" id="grid" style="grid-template-columns:46px repeat(${v.days.length}, minmax(112px, 1fr));min-width:${46 + 112 * v.days.length}px">
      <div class="corner"></div>
      ${v.days.map((d) => `<div class="dayhead"><b>${esc(d.label)}</b><small>${esc(dayNote(d))}</small></div>`).join("")}
      <div class="gutter" style="height:${height}px">${gutter.join("")}</div>
      ${cols.join("")}
    </div></div>
    <div class="panel">${panelHtml()}</div>
    ${v.unplaced.length ? `<div class="tray"><h2>Didn't fit</h2><ul>${v.unplaced.map((u) => `<li><b>${esc(pretty(u.id.split("#")[0]))}</b>: ${esc(u.reason)}</li>`).join("")}</ul></div>` : ""}
    <footer>
      <span class="status">${sent ? "Sent. Claude will confirm before adding anything to your calendar." : `${count("approved")} approved · ${count("skipped")} skipped · ${count("pending")} not decided`}${busyRefresh ? " · checking…" : ""}${note ? ` · ${esc(note)}` : ""}</span>
      <span class="btns">
        <button class="btn" id="send" ${sent || count("pending") === v.sessions.length ? "disabled" : ""}>Send decisions</button>
        <button class="btn primary" id="all" ${sent ? "disabled" : ""}>Approve all</button>
      </span>
    </footer>`;
  if (keep) { const sc = document.querySelector(".scroller")!; sc.scrollTop = keep[0]; sc.scrollLeft = keep[1]; }
  wire();
}

function cardHtml(s: Session): string {
  const d = decisions.get(s.id) ?? "pending";
  const h = Math.max(26, (s.end_min - s.start_min) * PX - 2);
  const where = s.indoor ? "Indoor" : "Outdoor";
  return `<div class="card ${d} ${selected === s.id ? "selected" : ""} ${s.issues.length ? "issue" : ""} ${h < 44 ? "short" : ""}" data-id="${esc(s.id)}" style="--c:${colorOf(s)};top:${y(s.start_min)}px;height:${h}px" title="${esc(s.issues.join("\n") || s.reason)}">
    <div class="h top" data-edge="top"></div>
    ${s.issues.length ? `<span class="flag">!</span>` : ""}
    <div class="t">${esc(nameOf(s))}</div>
    <div class="m">${hhmm(s.start_min)}–${hhmm(s.end_min)}${h > 44 ? `<br>${intensityWord[s.intensity]} · ${where}${s.distance_km ? ` · ${s.distance_km} km` : ""}` : ""}</div>
    <div class="h bot" data-edge="bot"></div>
  </div>`;
}

function panelHtml(): string {
  const v = view!;
  const s = v.sessions.find((x) => x.id === selected);
  if (!s) {
    return `<span class="note">Click a session to rename it, change its day or times, or approve it. Drag it to move it; drag its top or bottom edge to change when it starts or ends. While you drag, green areas show where it fits all your rules.</span>`;
  }
  const dec = decisions.get(s.id) ?? "pending";
  const orig = planned.get(s.id);
  const changed = orig && (orig.date !== s.date || orig.start_min !== s.start_min || orig.end_min !== s.end_min || orig.indoor !== s.indoor);
  const opts = v.days.map((d) => `<option value="${d.date}" ${d.date === s.date ? "selected" : ""}>${esc(d.label)}</option>`).join("");
  return `
    <div class="ed">
      <label class="name">Name<input id="f-name" maxlength="80" value="${esc(nameOf(s))}" ${sent ? "disabled" : ""}></label>
      <label>Day<select id="f-day" ${sent ? "disabled" : ""}>${opts}</select></label>
      <label>Starts<input id="f-start" type="time" step="900" value="${hhmm(s.start_min)}" ${sent ? "disabled" : ""}></label>
      <label>Ends<input id="f-end" type="time" step="900" value="${hhmm(s.end_min)}" ${sent ? "disabled" : ""}></label>
    </div>
    <div class="why">${intensityWord[s.intensity]} · ${s.indoor ? "Indoor" : "Outdoor"}${s.distance_km ? ` · ${s.distance_km} km` : ""} · ${s.end_min - s.start_min} min<br>${changed ? `You changed this (planned: ${esc(shortDay(orig!.date))} ${hhmm(orig!.start_min)}–${hhmm(orig!.end_min)}).` : `Why here: ${esc(s.reason)}`}</div>
    ${s.issues.length ? `<div class="issues"><b>Needs a look</b><ul>${s.issues.map((i) => `<li>${esc(i)}</li>`).join("")}</ul></div>` : ""}
    <div class="row">
      <span class="btns">
        <button class="btn ${dec === "approved" ? "on" : ""}" data-act="approved" ${sent ? "disabled" : ""}>✓ Approve</button>
        <button class="btn ${dec === "skipped" ? "on" : ""}" data-act="skipped" ${sent ? "disabled" : ""}>Skip</button>
      </span>
      ${changed && !sent ? `<button class="btn link" id="reset">Back to the planned time</button>` : ""}
    </div>`;
}

// ---------------------------------------------------------------- interactions

function wire() {
  document.getElementById("all")?.addEventListener("click", () => {
    for (const s of view!.sessions) if (decisions.get(s.id) !== "skipped") decisions.set(s.id, "approved");
    void send();
  });
  document.getElementById("send")?.addEventListener("click", () => void send());
  for (const el of document.querySelectorAll<HTMLElement>(".card")) {
    el.addEventListener("pointerdown", (e) => startPointer(e, el));
    el.addEventListener("dblclick", () => { selected = el.dataset.id!; render(); (document.getElementById("f-name") as HTMLInputElement | null)?.select(); });
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>(".panel button[data-act]")) {
    b.addEventListener("click", () => {
      if (!selected) return;
      const act = b.dataset.act as Decision;
      decisions.set(selected, decisions.get(selected) === act ? "pending" : act);
      render();
    });
  }
  const s = view!.sessions.find((x) => x.id === selected);
  if (!s) return;
  document.getElementById("f-name")?.addEventListener("change", (e) => {
    const t = (e.target as HTMLInputElement).value.trim();
    void commit(s, { title: t && t !== pretty(s.type) ? t : undefined }, false);
  });
  document.getElementById("f-day")?.addEventListener("change", (e) => void commit(s, { date: (e.target as HTMLSelectElement).value }));
  document.getElementById("f-start")?.addEventListener("change", (e) => {
    const v = (e.target as HTMLInputElement).value;
    if (!v) return;
    const st = clampStart(parseTime(v), s.end_min - s.start_min);
    void commit(s, { start_min: st, end_min: st + (s.end_min - s.start_min) });
  });
  document.getElementById("f-end")?.addEventListener("change", (e) => {
    const v = (e.target as HTMLInputElement).value;
    if (!v) return;
    const en = Math.min(view!.window.end_min, Math.max(s.start_min + SNAP, parseTime(v)));
    void commit(s, { end_min: en });
  });
  document.getElementById("reset")?.addEventListener("click", () => {
    const o = planned.get(s.id)!;
    void commit(s, { ...o });
  });
}

function clampStart(start: number, dur: number) {
  return Math.max(view!.window.start_min, Math.min(view!.window.end_min - dur, start));
}

function showTip(x: number, yy: number, text: string, bad: boolean) {
  let t = document.querySelector<HTMLElement>(".tip");
  if (!t) { t = document.createElement("div"); t.className = "tip"; document.body.appendChild(t); }
  t.textContent = text;
  t.classList.toggle("bad", bad);
  t.style.left = `${Math.min(x + 14, window.innerWidth - t.offsetWidth - 6)}px`;
  t.style.top = `${yy + 16}px`;
}
const hideTip = () => document.querySelector(".tip")?.remove();

function startPointer(e: PointerEvent, el: HTMLElement) {
  if (sent || e.button > 0) return;
  const s = view!.sessions.find((x) => x.id === el.dataset.id)!;
  const edge = (e.target as HTMLElement).dataset.edge as "top" | "bot" | undefined;
  const grid = document.getElementById("grid")!;
  const x0 = e.clientX, y0 = e.clientY;
  const dur = s.end_min - s.start_min;
  let active = false;
  let next = { date: s.date, start_min: s.start_min, end_min: s.end_min };
  e.preventDefault();

  const begin = () => {
    active = true;
    el.classList.add("live");
    if (edge) return;
    for (const r of validRegions(s)) {
      const col = grid.querySelector<HTMLElement>(`.col[data-date="${r.date}"]`);
      if (!col) continue;
      const hint = document.createElement("div");
      hint.className = "hint";
      hint.style.top = `${y(r.from)}px`;
      hint.style.height = `${(r.to - r.from) * PX}px`;
      col.appendChild(hint);
    }
  };
  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - x0, dy = ev.clientY - y0;
    if (!active) { if (Math.hypot(dx, dy) < 5) return; begin(); }
    const dmin = snap(dy / PX);
    if (edge === "top") {
      next.start_min = Math.max(view!.window.start_min, Math.min(s.end_min - SNAP, s.start_min + dmin));
    } else if (edge === "bot") {
      next.end_min = Math.min(view!.window.end_min, Math.max(s.start_min + SNAP, s.end_min + dmin));
    } else {
      const col = document.elementsFromPoint(ev.clientX, ev.clientY).find((n) => (n as HTMLElement).classList?.contains("col")) as HTMLElement | undefined;
      if (col && col !== el.parentElement) col.appendChild(el);
      next.date = (el.parentElement as HTMLElement).dataset.date!;
      next.start_min = clampStart(s.start_min + dmin, dur);
      next.end_min = next.start_min + dur;
    }
    el.style.top = `${y(next.start_min)}px`;
    el.style.height = `${Math.max(26, (next.end_min - next.start_min) * PX - 2)}px`;
    const m = el.querySelector(".m");
    if (m) m.textContent = `${hhmm(next.start_min)}–${hhmm(next.end_min)}`;
    const problem = fits(s, next.date, next.start_min, next.end_min);
    showTip(ev.clientX, ev.clientY, `${shortDay(next.date)} ${hhmm(next.start_min)}–${hhmm(next.end_min)} · ${problem ?? "fits all your rules"}`, !!problem && problem.startsWith("Overlaps"));
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    hideTip();
    if (!active) { selected = selected === s.id ? null : s.id; render(); return; }
    selected = s.id;
    if (next.date === s.date && next.start_min === s.start_min && next.end_min === s.end_min) { render(); return; }
    // Dropping on a suggested slot takes its indoor/outdoor choice.
    const slot = s.valid_slots?.find((v) => v.date === next.date && v.start_min === next.start_min);
    void commit(s, { ...next, ...(slot && next.end_min - next.start_min === dur ? { indoor: slot.indoor } : {}) });
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

// ---------------------------------------------------------------- changes → server re-check

type Patch = Partial<Pick<Session, "date" | "start_min" | "end_min" | "indoor" | "title">>;

const toPlain = (s: Session) => {
  const { start_min, end_min, category, issues, valid_slots, ...rest } = s;
  void category; void issues; void valid_slots;
  return { ...rest, start: `${rest.date}T${hhmm(start_min)}`, end: `${rest.date}T${hhmm(end_min)}`, duration_min: end_min - start_min };
};

async function commit(s: Session, patch: Patch, recheck = true) {
  const updated: Session = { ...s, ...patch };
  if ("title" in patch && !patch.title) delete updated.title;
  updated.duration_min = updated.end_min - updated.start_min;
  view = { ...view!, sessions: view!.sessions.map((x) => (x.id === s.id ? updated : x)) };
  selected = s.id;
  if (!recheck) { render(); return; }
  // Local first, so the card lands at once; then the server re-checks everything.
  busyRefresh = true;
  render();
  const sessions = view.sessions.map(toPlain);
  try {
    if (!toolArgs) throw new Error("no tool input");
    const res = await app.callServerTool({ name: "show_week", arguments: { ...toolArgs, sessions } });
    const next = (res._meta as { view?: WeekView } | undefined)?.view;
    if (res.isError || !next) throw new Error("show_week failed");
    toolArgs = { ...toolArgs, sessions };
    const titles = new Map(view.sessions.map((x) => [x.id, x.title]));
    view = { ...next, sessions: next.sessions.map((x) => ({ ...x, title: titles.get(x.id) ?? x.title })) };
    note = "";
  } catch {
    view = {
      ...view,
      sessions: view.sessions.map((x) => ({
        ...x,
        issues: view!.busy.some((b) => b.date === x.date && b.start_min < x.end_min && x.start_min < b.end_min) ? ["Overlaps a busy time"] : x.id === s.id ? [] : x.issues,
      })),
    };
    note = "couldn't re-check with the server, so only busy times were checked";
  }
  busyRefresh = false;
  render();
}

// ---------------------------------------------------------------- decisions → host

function describe(s: Session): string {
  const o = planned.get(s.id);
  const changed = o && (o.date !== s.date || o.start_min !== s.start_min || o.end_min !== s.end_min);
  const bits = [
    `- "${nameOf(s)}" (${s.id}): ${dayLabel(s.date)} ${hhmm(s.start_min)}–${hhmm(s.end_min)} ${view!.timezone}, ${s.indoor ? "indoor" : "outdoor"}${s.distance_km ? `, ${s.distance_km} km` : ""}.`,
    changed ? ` [I changed the time; planned was ${dayLabel(o!.date)} ${hhmm(o!.start_min)}–${hhmm(o!.end_min)}]` : ` Reason: ${s.reason}`,
    s.issues.length ? ` Issues I've seen: ${s.issues.join("; ")}.` : "",
  ];
  return bits.join("");
}

async function send() {
  const v = view!;
  const by = (d: Decision) => v.sessions.filter((s) => (decisions.get(s.id) ?? "pending") === d);
  const lines = ["Training week decisions from the week view."];
  if (by("approved").length) lines.push("Approved: yes, add these to my calendar with these names and times (reason in the description):", ...by("approved").map(describe));
  if (by("skipped").length) lines.push("Skipped: do not add:", ...by("skipped").map((s) => `- "${nameOf(s)}" (${s.id})`));
  if (by("pending").length) lines.push("Not decided yet: leave off the calendar for now:", ...by("pending").map((s) => `- "${nameOf(s)}" (${s.id})`));
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: lines.join("\n") }] });
    sent = true;
    note = "";
  } catch (e) {
    note = `couldn't send: ${(e as Error).message}`;
  }
  render();
}

// ---------------------------------------------------------------- boot

function load(next: WeekView | undefined) {
  if (!next) return;
  view = next;
  decisions.clear();
  planned.clear();
  for (const s of next.sessions) planned.set(s.id, { date: s.date, start_min: s.start_min, end_min: s.end_min, indoor: s.indoor });
  assignColors();
  sent = false;
  render();
  const first = Math.min(...next.sessions.map((s) => s.start_min), next.window.end_min);
  const sc = document.querySelector(".scroller");
  if (sc) sc.scrollTop = Math.max(0, y(first) - 40);
}

function applyTheme() {
  const theme = app.getHostContext()?.theme;
  if (theme) document.documentElement.dataset.theme = theme;
}

const preview = (window as unknown as { __WEEK_VIEW__?: WeekView }).__WEEK_VIEW__;
if (preview) {
  load(preview);
} else {
  app.ontoolinput = (p) => { toolArgs = (p.arguments ?? null) as Record<string, unknown> | null; };
  app.ontoolresult = (r) => load((r._meta as { view?: WeekView } | undefined)?.view);
  app.onhostcontextchanged = () => applyTheme();
  app.connect().then(applyTheme).catch((e) => {
    root.innerHTML = `<div class="empty">Couldn't connect to Claude: ${esc(String(e))}</div>`;
  });
}
