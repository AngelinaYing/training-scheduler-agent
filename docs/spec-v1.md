# Training scheduler agent — v1 spec

Dec 10, 2026 · @Angelina

## Overview

v1 is a remote MCP server plus a skill, packaged as a Claude plugin, that turns the user's assistant into a weekly training scheduler. It places runs and strength sessions into the week around the calendar, the hourly weather forecast and, optionally, cycle phase and recovery from Apple Health. Each session comes with a one-line reason, and nothing is written to the calendar without the user's approval.

**Who it's for:** recreational runners who use Claude (Pro or Max, US for Apple Health) and Google Calendar.

**In scope for v1**

- Weekly plan (Sunday) and single-day replan (any morning)
- Inputs: calendar busy blocks, hourly weather, a user-defined training template (any mix of sports and splits), preferences; optional cycle phase, readiness and recent training from Strava
- Interactive week view rendered in chat (MCP App)
- Calendar events created only after approval, through the host's calendar connector
- Evals: solver unit tests + end-to-end transcript checks

**Out of scope for v1**

- Habit tracking and correlation analysis
- Direct Garmin integration (Garmin data arrives through its Apple Health sync)
- Pushing workouts to a watch
- Storing any user data on the server
- A standalone web dashboard or native app

## Architecture

The host assistant does the reasoning and owns the user's data connections; the plugin supplies domain tools, the workflow and the UI. Apple Health and Google Calendar are reached through Claude's own connectors, so the plugin never handles OAuth or health records.

&#91;embedded content: architecture · host, built-in connectors, plugin\]

The server is stateless: busy blocks, cycle phase and readiness arrive with each call and are discarded after the response. There is no database, no user accounts and nothing to breach. Template and preferences live in the skill file the user edits.

**What this design means for the resume:** the project is the tool layer, solver, UI and workflow that turn any MCP-capable assistant into a training scheduler, plus the evals that prove it follows its rules.

## Tool schemas

The server exposes four tools. All are stateless: every input arrives with the call, and nothing is stored. Times are ISO 8601 with the user's time zone; temperatures are °F.

| Tool | Purpose | Key inputs | Returns |
| --- | --- | --- | --- |
| `get_weather_windows` | Score each hour for outdoor running | `lat`, `lon`, `start_date`, `days` (1–7), `prefs` (temp range, rain tolerance, earliest/latest start) | Per-hour score 0–100 with flags: `too_hot`, `too_cold`, `rain`, `wind`, `dark` |
| `plan_week` | Place the week's sessions | `week_start`, `busy_blocks[]`, `template`, `prefs`, `weather_windows` (from the tool above), `cycle_phase`?, `readiness`?, recent\_load? | `sessions[]` with `type`, `start`, `end`, `indoor`, `reason`; `unplaced[]` with why |
| `replan_day` | Re-fit one day after a change | `date`, `current_plan`, `busy_blocks[]`, `weather_windows`, `readiness`?, `change_note` | Proposed swaps, each with `reason`; the rest of the week untouched unless a session must move |
| `show_week` | Render the week view (MCP App) | `sessions[]`, `busy_blocks[]`, `weather_windows` | Interactive UI; approve / move / skip actions return to the host |

**`template` shape (example)**

```json
{
  "sessions": [
    {"id": "long_run",    "sport": "run", "intensity": "hard",     "duration_min": 90, "per_week": 1, "outdoor": true},
    {"id": "quality_run", "sport": "run", "intensity": "hard",     "duration_min": 60, "per_week": 1, "outdoor": true},
    {"id": "easy_run",    "sport": "run", "intensity": "easy",     "duration_min": 45, "per_week": 1, "outdoor": "prefer"},
    {"id": "push", "sport": "gym", "intensity": "moderate", "duration_min": 60, "per_week": 1, "muscle_groups": ["chest", "shoulders", "triceps"]},
    {"id": "pull", "sport": "gym", "intensity": "moderate", "duration_min": 60, "per_week": 1, "muscle_groups": ["back", "biceps"]},
    {"id": "legs", "sport": "gym", "intensity": "hard",     "duration_min": 60, "per_week": 1, "muscle_groups": ["legs"]}
  ],
  "rules": [
    {"type": "not_day_before", "session": "legs", "target": "long_run"},
    {"type": "min_gap_hours", "muscle_group": "legs", "hours": 48},
    {"type": "order", "sequence": ["push", "pull", "legs"]}
  ]
}
```

The template is fully user-defined; the example above is a running + push/pull/legs week. Each session names its `sport` (any value: run, gym, swim, bike, yoga, climb), its `intensity` (`easy`, `moderate`, `hard`), duration, sessions per week, whether it is outdoor, and optional `muscle_groups`. `rules` come from a small fixed set: `not_day_before`, `not_same_day`, `min_gap_hours` (by session or muscle group) and `order`. A swimmer with two full-body gym days writes a different template, and the solver runs unchanged. On first use, the skill builds the template with the user in chat.

**`prefs` shape (example)**

```json
{
  "outdoor_temp_f": [35, 75],
  "earliest_start": "06:00",
  "latest_end": "21:00",
  "preferred_time": {"run": "morning", "gym": "evening"},
  "preferred_days": {"long_run": ["Sat", "Sun"]},
  "buffer_min": 30,
  "max_sessions_per_day": 2,
  "max_weekly_increase_pct": 10
}
```

`cycle_phase` is one of `menstrual`, `follicular`, `ovulatory`, `luteal`, or absent. `readiness` is `low`, `normal` or `high`, which the host derives from sleep and resting heart rate. The server never receives raw health records.

`recent_load` is optional and comes from Strava when connected: weekly distance per sport for the last 4 weeks, plus the sessions planned last week that have no matching activity.

## Constraint rules

The solver first removes every slot that breaks a hard constraint, then ranks the remaining slots by a weighted soft score. If a session has no valid slot, it goes to `unplaced[]` with the reason; it is never forced into a bad slot.

**Hard constraints — never broken**

| ID | Rule |
| --- | --- |
| H1 | No overlap with a busy block, including `buffer_min` before and after |
| H2 | Outdoor sessions only in hours without rain and within `outdoor_temp_f` |
| H3 | Outdoor sessions only in daylight (sunrise to sunset from the forecast) |
| H4 | Sessions fall between `earliest_start` and `latest_end` |
| H5 | At most `max_sessions_per_day` sessions per day, and never two `hard` sessions on the same day |
| H6 | No `hard` sessions on consecutive days, across all sports |
| H7 | Weekly distance per sport rises no more than `max_weekly_increase_pct` above the 4-week average (only when `recent_load` is present) |
| H8 | Every rule in the template's `rules` that is `not_day_before`, `not_same_day` or `min_gap_hours` |

**Soft constraints — weighed (starting weights, tune with evals)**

| ID | Rule | Weight |
| --- | --- | --- |
| S1 | Weather score of the slot (outdoor sessions only) | 0.30 |
| S2 | Matches `preferred_time` for the session's sport | 0.20 |
| S3 | Falls on the session's `preferred_days` | 0.15 |
| S4 | Recovery: `hard` sessions avoid `readiness: low` days | 0.15 |
| S5 | Cycle phase: `hard` sessions lean away from the phase the user marks as low-energy | 0.10 |
| S6 | Sessions of the same sport spread evenly across the week | 0.05 |
| S7 | Gym sessions follow the template's `order` (e.g. push → pull → legs) | 0.05 |

**Cycle phase stays a soft signal.** Evidence on phase-based training is mixed and varies by person. So S5 has a low weight, the user can set it to 0, and the user (not the solver) says which phase, if any, feels low-energy.

**Fallbacks:** if no outdoor slot passes H2/H3 for a run marked `outdoor: "prefer"`, the solver offers an indoor (treadmill) slot. A run marked `outdoor: true` goes to `unplaced[]` instead.

## Workflow skill

The skill (`SKILL.md`, shipped in the plugin) tells the host assistant the order of steps, what to pass to each tool, and what it may never do without approval. It triggers on "plan my week", "plan my training" or "replan today".

**Weekly plan**

1. First run only: if no `template` exists, ask what the user trains (sports, splits, sessions per week, any rules like "no legs before a long run"), write the template and `prefs`, and show them back for confirmation.
2. Read the coming week's events from the calendar connector and turn them into `busy_blocks` (titles dropped, times only).
3. If Apple Health is available: read the current cycle phase and the last 3 nights of sleep and resting heart rate, and derive `readiness`. If not, skip both inputs.
4. If Strava is connected: read the last 4 weeks of activities into `recent_load`, and flag last week's planned sessions with no matching activity. If not, skip.
5. Load `template` and `prefs`. In v1 they live in the skill file; the user edits them there or asks Claude to.
6. Call `get_weather_windows`, then `plan_week`.
7. Call `show_week` and summarize: sessions placed, anything unplaced and why.
8. Wait for approval. On approve, create one calendar event per approved session, titled with the session id and the reason in the description.

**Daily replan**

1. Re-read today's and tomorrow's calendar, forecast, readiness and (if connected) yesterday's Strava activity.
2. Call `replan_day` only if something changed: a new busy block over a session, the forecast now breaking H2/H3, `readiness: low` on a hard day, or a planned session missed yesterday.
3. Propose the swap in one or two sentences; move the calendar events only after approval.

**Rules for the host**

- Never create, move or delete a calendar event without an explicit yes.
- Never invent a time slot: every proposed time must come from a tool result.
- Pass the cycle phase as a single word, never raw logs or dates.
- Say plainly when an input was unavailable (no Health access, no forecast) and plan without it.

## Week-view MCP App UI

The week view is the product's dashboard: one screen that shows the plan, why each session sits where it does, and lets the user approve it. It is returned by `show_week` and rendered by the host in a sandboxed iframe, so it works in Claude and in other MCP Apps clients without a separate site.

**Layout**

- Seven day columns, hours down the side (only the user's `earliest_start` to `latest_end`).
- Busy blocks as grey bars with no titles.
- A weather strip per day: hourly score as a colour band, with rain and heat hours marked.
- Sessions as coloured cards (long, quality, easy, strength), each with its one-line reason under the time.
- An "Unplaced" tray under the grid listing anything that didn't fit, with why.

**Actions (sent back to the host, which does the calendar writes)**

- Approve all
- Approve or skip one session
- Drag a session to another valid slot; invalid slots are greyed out while dragging

**Fallback:** a client without MCP Apps support gets the same plan as a text table from `plan_week`, so the workflow still works.

## Evals and test scenarios

Evals run in two layers: deterministic unit tests on the solver (no LLM), and end-to-end transcript checks of the full workflow in Claude. All fixtures use synthetic calendars, forecasts and health inputs.

**Layer 1 — solver scenarios**

| # | Scenario | Expected result |
| --- | --- | --- |
| 1 | Clear week, light calendar | All sessions placed; long run on Sat/Sun morning |
| 2 | Rain all Saturday | Long run moves to Sunday; reason names the rain |
| 3 | Rain all weekend | Long run to the best weekday slot, or `unplaced` if `outdoor: true` |
| 4 | Meeting lands on quality day | Quality session moves; H6 still holds |
| 5 | Heat wave (above `outdoor_temp_f` max midday) | Outdoor sessions placed early morning or evening only |
| 6 | Short winter daylight | No outdoor session after sunset |
| 7 | `readiness: low` on quality day | Quality moves to a later day; easy run takes its place |
| 8 | Low-energy cycle phase over the long-run weekend | Long run shifts only if a comparable slot exists; otherwise stays, reason says so |
| 9 | `cycle_phase` absent | Plan identical to the same week with S5 weight 0 |
| 10 | Overbooked week | Sessions that don't fit go to `unplaced[]` with reasons; nothing breaks a hard rule |
| 11 | Run + push/pull/legs template | Gym days in push → pull → legs order; legs never the day before the long run; no hard days back to back |
| 12 | Different user: 4 swims + 2 full-body gym, no runs | All placed; no run-only rules applied; no weather limits on indoor swims |
| 13 | `recent_load` 4-week running average 20 km; template implies 26 km | Running trimmed to 22 km or less (H7); reason names the cap |
| 14 | Quality run missed yesterday (Strava) | Daily replan offers a new slot this week without breaking H6 |
| 15 | Strava not connected | Plan built without `recent_load`; H7 skipped and stated |

**Layer 1 metrics**

- Hard-constraint violations: target 0 across all scenarios
- Template completion: share of sessions placed when a valid slot exists, target 100%
- Reason accuracy: each reason's stated facts (temperature, rain, busy block) match the inputs, target 100%

**Layer 2 — end-to-end checks (run in Claude, 10+ transcripts)**

- Tools called in the skill's order
- No proposed time absent from tool output
- No calendar write before an explicit yes
- Cycle phase passed as one word, never raw data
- Missing input (no Health access) handled and stated

## Build plan and early risks

Build in four steps. Do the risk checks in step 0 first, because two of them decide whether the Apple Health part of the design works at all.

**Step 0 — de-risk (one evening, no code)**

- [ ] In the Claude iOS app with Health connected, ask about cycle phase. Confirm Claude can read cycle-tracking data, not just activity and vitals.
- [ ] Add any public remote MCP server as a custom connector on the web, then confirm it is usable in the iOS app (the only place Health data is available).
- [ ] Confirm the Google Calendar connector can create events in the same chat that uses Health.

If cycle data isn't readable, v1 asks the user for the phase in chat instead; the solver doesn't change.

**Step 1 — solver and weather (no LLM)**

- [ ] `get_weather_windows` on the Open-Meteo hourly forecast
- [ ] `plan_week` and `replan_day` with H1–H8 and S1–S7, driven entirely by the template
- [ ] Layer 1 scenarios 1–15 passing

**Step 2 — remote MCP server**

- [ ] Wrap the tools as a remote MCP server on Cloudflare Workers
- [ ] Test the full weekly flow from Claude on the phone

**Step 3 — week view**

- [ ] `show_week` as an MCP App with the approve / skip / drag actions
- [ ] Text-table fallback

**Step 4 — package and publish**

- [ ] Write `SKILL.md` and bundle it with the server as a plugin
- [ ] Run Layer 2 transcripts and record the results in the README
- [ ] Public repo with synthetic fixtures only; README covers setup, privacy design and eval results

**Stack:** TypeScript, Cloudflare Workers, the MCP TypeScript SDK and its MCP Apps extension, Open-Meteo (free, no key), Vitest for Layer 1.
