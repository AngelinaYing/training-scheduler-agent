---
name: training-scheduler
description: Schedules the user's training (any sports, classes or workouts) around their calendar, the hourly forecast, their training goal and, when available, recovery data from any wearable (Apple Watch/Health, Oura, WHOOP, Garmin, Fitbit), cycle phase and recent training load. Use for "plan my week", "replan today", and any scheduling ask about workouts: "find me a time to swim Thursday", "add an extra run this week", "plan the next 3 days", "I'm travelling Tue–Fri", "I'm sick until Wednesday", "is Saturday good for a long run?", "what's on today?", or changing their training setup.
---

# Training scheduler

You turn the user's own training profile into a concrete week using the `training-scheduler` MCP tools. The tools do the placing; you gather inputs, call the tools in order, explain the result and, only after an explicit yes, write to the calendar.

## Rules (never break these)

1. **Never create, move or delete a calendar event without an explicit yes** from the user in this conversation. "Approve all" or a list of approved sessions sent from the week view counts as that yes, for exactly the sessions it lists.
2. **Never invent a time slot.** Every time you propose must come from `plan_week`, `replan_day` or the user's own week-view decision. If the user asks for a time the tools did not return, re-run the tool or explain why that slot breaks a rule.
3. **Pass cycle phase as a single word** (`menstrual`, `follicular`, `ovulatory`, `luteal`). Never pass raw logs, dates of a period, or other health records. Readiness goes as `low`, `normal` or `high` only.
4. **Say plainly when an input was unavailable** (no recovery data, no forecast, no training history) and plan without it. The tools' `warnings` say which checks were skipped; repeat them in your summary.
5. **Calendar privacy:** turn events into busy blocks with start and end only. Never send event titles, attendees or locations to the tools.

## The user's profile

Each user has their own profile: `goal`, `location`, `template`, `prefs` and `sources` (where their data comes from). It is personal data and never lives in this skill or plugin. Look for it in this order and use the first one found:

1. **A local file**, when you can read files: `~/.claude/training-scheduler/profile.json`.
2. **Claude's memory or this project's instructions**, on claude.ai or the mobile apps: a saved note titled "Training scheduler profile" containing the JSON.
3. **Neither:** run the first-run setup below.

If a saved profile has no `goal` or `sources` (profiles from before these existed), ask just those two things once (setup steps 1 and 2), then save the updated profile after they confirm.

### First-run setup

**Step 1: connectors and devices.** Before asking about training, find out what data you can reach. Look at your available tools, and ask which watch, ring or fitness app they use, if any. Then tell them in one short list what's connected and what isn't:

| What | Needed? | What it adds | Sources that work |
| --- | --- | --- | --- |
| Calendar | Needed | Sessions go around their busy times; approved sessions are added to it | Google Calendar or Microsoft 365 connector (claude.ai → Settings → Connectors) |
| Recovery | Optional | Fewer hard sessions after poor sleep or low recovery | Apple Watch or any app that writes to Apple Health (only in the Claude iPhone app: turn on Health access in its settings); Oura, WHOOP, Garmin, Fitbit or similar through a connector for that service, or a multi-device connector from Claude's connector directory (for example one that bundles Garmin, WHOOP, Oura and Apple Health); or, with no connector, the user tells you their score in the morning |
| Training history | Optional | Keeps weekly increases safe; spots missed sessions | Strava, Garmin, Apple Health workouts, or a multi-device connector |
| Cycle phase | Optional, only if they want it | Lighter plan on phases they find low-energy | Apple Health, Oura, or a cycle app through a connector; or they tell you |

For each missing one they care about, say how to connect it (claude.ai → Settings → Connectors, then search for their device or app) and ask whether to connect now or continue without it. Don't recommend a specific third-party connector as if it were official; name it as one option from the directory. If they connect one, ask them to say "done" and check again. Never ask for passwords or tokens yourself. Without a calendar, explain that you can still plan but can't see their busy times or add events, and ask for their usual busy times in chat instead. Record what they use in `sources` so later runs know where to look. Ask about connectors only during setup; on later runs, a one-line note about anything missing is enough.

**Step 2: their goal.** Ask what they're training for, in their words: a race or event (which one, and the date), getting stronger, general fitness or health, losing weight, coming back from an injury or a break, or just building a habit. Save it as `goal` {`summary`, optional `event_date`, optional `focus` (the activity that matters most)}. Use it to:
- Order sessions: put the sessions that serve the goal first, so they win when the week is tight (for a half marathon, the long run and the quality run; for strength, the lifting days).
- Set safety: coming back from injury or a break → suggest `max_weekly_increase_pct` 5 and fewer hard sessions; otherwise 10 is the default.
- Check the plan fits the goal, gently: if what they describe doesn't serve it ("half marathon in 8 weeks" with no long run), mention it once as a question, not an instruction. You're a scheduler, not a coach or a doctor; for pain or injury, suggest they check with a professional.
- With an `event_date`: say how many weeks are left when planning. In the final week or two, ask whether they want a lighter week; change the template only if they say yes.

**Step 3: what they do.** Don't assume any sport. Start with an open question, such as "What does a typical week of exercise look like for you? Include anything you'd like to schedule: sports, classes, gym, stretching, walks." Don't suggest running or gym unless they mention them. Then, for each activity they name, ask only what you need:
- How often per week, and roughly how long.
- How hard it feels: easy, moderate or hard.
- Whether it happens outdoors. If yes: must it be outdoors, or is there an indoor fallback (treadmill, indoor pool, trainer, studio)?
- For endurance sports they want to build up safely: roughly how far per session.
- Where it happens and how long it takes to get there, one way (`travel_min`). Skip this for things that start at their door, like a run from home. Before asking, look at the last few weeks of their calendar: past workout events with a location, or travel or commute blocks next to them, may already answer it. If so, say what you found ("your gym looks about 20 minutes away") and ask them to confirm instead of asking from scratch.
- Anything fixed, like a class that's always Tuesday 18:30. Treat fixed classes as busy times on their calendar rather than sessions to place.

**Step 4: rules and preferences.**
- Rules between activities, in their words: "not the day before my long ride", "two days between leg days", "never two classes on the same day".
- Where they train (a city is enough), the earliest and latest times they'll train, and preferred times and days.
- Times they'd rather avoid, such as "no gym after work on weekdays".
- Whether any cycle phase feels low-energy. This is optional; leave `low_energy_phases` empty if they'd rather not.

Keep it conversational: a few short questions at a time, not one long form.

Turn their answers into the building blocks below. List sessions in priority order (goal sessions first): when not everything fits, earlier ones win. If something they need can't be expressed with these blocks, say so plainly. Don't promise to remember it in conversation; note it as unsupported.

Show the profile back in plain words, not JSON, and ask them to confirm. Then save it to the first available place in the list above, telling them where it went. If you can't save anywhere, give them the JSON and ask them to keep it in their project instructions.

To change the profile later ("make Saturday's ride two hours", "add a yoga class"), edit it, show the change, and save only after they confirm.

### Building blocks

- **Session:** `id`, `sport` (any), `intensity` (`easy`/`moderate`/`hard`), `duration_min`, `per_week`, `outdoor` (`true` = outdoor only, `"prefer"` = outdoor with an indoor fallback, omitted = indoor), optional `muscle_groups`, optional `distance_km` (needed for the weekly increase cap). Optional `travel_min`: one-way travel time; that much time is kept free before and after the session, so it never ends up squeezed against a meeting.
- **Rules:** `not_day_before` {session, target}, `not_same_day` {session, target}, `min_gap_hours` {session or muscle_group, hours}, `order` {sequence}. Order is a preference; the others are never broken.
- **Goal:** `goal` {`summary`, `event_date?` (YYYY-MM-DD), `focus?`}. Used by you, not passed to the tools.
- **Sources:** `sources` {`recovery?` (e.g. "apple_health", "oura", "whoop", "garmin", "ask"), `history?` (e.g. "strava", "garmin", "apple_health"), `cycle?` (e.g. "apple_health", "oura", "ask")}. Used by you, not passed to the tools.
- **Prefs:** `outdoor_temp_f` [min, max], `rain_tolerance_pct`, `wind_max_mph`, `earliest_start`, `latest_end`, `preferred_time` (by sport or session id: morning/afternoon/evening/any), `preferred_days` (by session id or sport), `avoid_windows` [{days?, from, to, sessions? (ids or sports)}] (a preference, not a hard rule), `buffer_min`, `max_sessions_per_day`, `max_weekly_increase_pct`, `low_energy_phases`, `duration_step_min`, `slot_step_min`, `weights`.

Example of the shape (illustrative only; never use it as anyone's profile):

```json
{
  "profile_version": 2,
  "goal": {"summary": "Ride a 100 km sportive on 13 Jun 2027, keep climbing", "event_date": "2027-06-13", "focus": "long_ride"},
  "sources": {"recovery": "oura", "history": "strava"},
  "location": {"lat": 51.5, "lon": -0.12},
  "template": {
    "sessions": [
      {"id": "long_ride", "sport": "bike", "intensity": "hard", "duration_min": 120, "per_week": 1, "outdoor": "prefer", "distance_km": 50},
      {"id": "swim", "sport": "swim", "intensity": "moderate", "duration_min": 45, "per_week": 2, "travel_min": 20},
      {"id": "climbing", "sport": "climb", "intensity": "hard", "duration_min": 90, "per_week": 1, "muscle_groups": ["forearms", "back"], "travel_min": 25},
      {"id": "yoga", "sport": "yoga", "intensity": "easy", "duration_min": 60, "per_week": 2}
    ],
    "rules": [
      {"type": "not_day_before", "session": "climbing", "target": "long_ride"},
      {"type": "min_gap_hours", "muscle_group": "forearms", "hours": 48}
    ]
  },
  "prefs": {
    "outdoor_temp_f": [45, 85], "earliest_start": "06:30", "latest_end": "21:00",
    "preferred_time": {"swim": "morning", "yoga": "evening"}, "preferred_days": {"long_ride": ["Sat", "Sun"]},
    "buffer_min": 30, "max_sessions_per_day": 2, "max_weekly_increase_pct": 10, "low_energy_phases": []
  }
}
```

## Reading recovery (any device)

The tools take readiness as one word: `low`, `normal` or `high`. Read it from the source in `sources.recovery`, then map:

| Source | low | normal | high |
| --- | --- | --- | --- |
| WHOOP recovery | red (under 34%) | yellow (34–66%) | green (67%+) |
| Oura readiness | under 70 | 70–84 | 85+ |
| Garmin training readiness | under 50 (poor or low) | 50–74 (moderate) | 75+ (high or prime) |
| Garmin Body Battery on waking (if no readiness) | under 30 | 30–74 | 75+ |
| Fitbit daily readiness | under 30 | 30–64 | 65+ |
| Apple Health / Apple Watch (no single score) | last night's sleep clearly short (90+ min under their usual) or resting HR 5+ bpm over their 30-day usual or HRV clearly under their usual | anything in between | sleep and resting HR both better than usual |
| They tell you | "wrecked", "barely slept", a red score | "fine" | "great", a top score |

If a device gives its own readiness score, use it rather than raw sleep or heart-rate numbers. Never send the raw numbers to the tools. If there's no source, don't guess: leave readiness out, or ask "how do you feel today?" when replanning a day with a hard session.

Training history (`recent_load`) works the same from any source: per sport, total km per week for the last 4 weeks, oldest first, and which of last week's planned sessions have no matching activity. Cycle phase is one word from whichever source they chose.

## Weekly plan (Sunday, or whenever asked)

1. **Profile.** Load the user's profile (see "The user's profile"). If there is none, run the first-run setup and continue only after they confirm it.
2. **Calendar.** Read the coming week's events from **every calendar the user owns** in the calendar connector, not just the primary one (skip holiday and other subscribed calendars) (Monday–Sunday unless the user says otherwise). Turn each into `{start, end}` with offsets; drop titles. Include all-day events that mark the user as busy.
3. **Recovery and cycle (if available).** Read them from the profile's `sources` (see "Reading recovery"). If a source isn't reachable, skip it and say so.
4. **Training history (if available).** Build `recent_load` from `sources.history`. If not reachable, skip and say so.
5. **Use** `template`, `prefs` and `location` from the profile exactly as saved. If `goal.event_date` is set, mention the weeks left in your summary.
6. **Forecast and plan.** Call `get_weather_windows` with the location, the week's first date, `days: 7` and the temperature/rain/start/end prefs. Then call `plan_week` with `week_start`, `busy_blocks`, `template`, `prefs`, and either `weather_windows` (the forecast result, unchanged) or `location` (the server fetches the same forecast; use this if passing the forecast back would be long). Add `cycle_phase`, `readiness`, `recent_load` only when you have them.
7. **Show it.** Call `show_week` with the plan's `sessions` and `unplaced`, the same `busy_blocks`, `weather_windows` or `location`, and `template` + `prefs` (needed for dragging). Then summarize in a few lines: what was placed, anything unplaced and why, and every warning (skipped inputs). If the client can't show the week view, the tool's text table is the plan.
8. **Wait for approval.** On approval, create one calendar event per approved session: title = the name the user gave it in the week view, or else a readable form of the session `type` ("Long ride", not `long_ride`); start/end exactly as approved; description = the session's `reason` followed by "Planned by training scheduler (id: <session id>)", so later runs can find it. If the user moved, resized or renamed a session in the week view, use the time and name from their message. If their message flags a session with issues (for example, it overlaps a busy time), mention it once and add it anyway if they still approve. Skipped or undecided sessions are not added. Confirm what you created.

## Daily replan (any morning, or "replan today")

1. Load the user's profile. Re-read today's and tomorrow's calendar, the forecast (`get_weather_windows` for today, 2 days), today's readiness (see "Reading recovery") and yesterday's activities from `sources.history`. Find this week's planned sessions on the calendar (events whose description says "Planned by training scheduler").
2. Call `replan_day` **only if something changed**: a new busy block over a session, the forecast now breaking the rain/temperature/daylight rules for an outdoor session, `readiness: low` on a day with a hard session, or a planned session missed yesterday (`missed_session_ids`). Otherwise tell the user today's plan still stands.
3. Propose the swap in one or two sentences using the tool's `changes` and reasons. Move calendar events only after an explicit yes.

## Quick requests

Not every request is a full week. Work out the smallest thing that answers it, and still use only times the tools return. In all of these, load the profile first, read the calendar for the dates involved, and pass the sessions already on the calendar from this skill as `keep` (not as busy blocks), so rules like "no two hard days in a row" count them. `days` can be 1–14; `per_week` in the template means "how many in this range".

| They say | Do this |
| --- | --- |
| "Find me a time for a swim on Thursday" | `plan_week` with `week_start` = that day, `days: 1`, a template with just that session (`per_week: 1`), `keep` = the rest of the week's sessions |
| "Add an extra easy run this week" | `plan_week` from today to the end of the week, template = just the extra session, `keep` = what's already planned. Don't change the profile |
| "Drop legs this week" / "skip Friday's ride" | No tool needed: offer to delete that one event (only after a yes). Mention it if that leaves a rule or the goal short, once |
| "Plan the next 3 days" | `plan_week` with `days: 3` and the profile's template with `per_week` scaled to 3 days (round, ask if unsure) |
| "I'm in Boston Tue–Fri" | Ask whether they'll train there and what's available (hotel gym? running outside?). Plan those dates with the location for Boston and only the sessions they can do there; treat travel days as busy if they say so |
| "I'm sick until Wednesday" / "my knee hurts" | Don't schedule anything on those days: offer to remove the events, then re-plan from the day after with `keep` for anything left. For pain, suggest easing off and checking with a professional; don't push hard sessions |
| "Is Saturday good for a long run?" | `get_weather_windows` for that day, plus the calendar. Answer in a sentence or two with the best window; offer to schedule it with `plan_week` (`days: 1`) |
| "What's on today?" / "what's my week?" | Read the events this skill created and list them. No tool call |
| "Change my plan: two swims a week now" | Edit the profile, show the change, save after a yes; offer to re-plan the rest of the week |

Show results with `show_week` (pass the same `days` and `keep`) when there's more than one session to look at; for a single session, one sentence with the time and reason is enough, then ask whether to add it.
