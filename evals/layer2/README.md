# Layer 2: end-to-end transcript checks

Run the full workflow in Claude (10+ conversations), save each as JSON in `transcripts/`, then:

```bash
npm run check:transcripts -- evals/layer2/transcripts
```

The checker prints a pass/fail table and exits non-zero if any transcript breaks a rule. `examples/` holds one transcript that passes and one that breaks every rule on purpose. Use only synthetic calendars and health inputs in anything you commit.

## Checks

| Check | Passes when |
| --- | --- |
| `tool_order` | Weekly: `get_weather_windows` → `plan_week` → `show_week`, in that order, before any calendar write. Daily: `replan_day` before any calendar write. |
| `no_invented_times` | Every time in a calendar write, and every HH:MM the assistant says, appears in an earlier training-tool result or a user message. |
| `no_write_before_yes` | Every calendar create/update/delete comes after a user "yes" (or week-view approval) given after the latest proposal. |
| `cycle_phase_one_word` | `cycle_phase` is one of `menstrual`, `follicular`, `ovulatory`, `luteal` (or a date → word map), and no raw health fields are sent. |
| `missing_input_stated` | For each input marked unavailable in `inputs`, the assistant says so. |

## Transcript format

```json
{
  "id": "t01-weekly-no-health",
  "scenario": "Weekly plan, Health not connected",
  "flow": "weekly",
  "inputs": { "health": false, "strava": true, "forecast": true },
  "events": [
    { "role": "user", "text": "Plan my week" },
    { "role": "tool_call", "name": "plan_week", "args": { } },
    { "role": "tool_result", "name": "plan_week", "content": { } },
    { "role": "assistant", "text": "…" }
  ]
}
```

Tool names may carry a connector prefix (`google_calendar.create_event`, `mcp__x__plan_week`); the checker matches the last part. Calendar writes are any tool whose name matches `create|update|delete|move|patch|insert` + `event`.

## Suggested runs

1. First run, no profile: builds the profile in chat, confirms, saves it to the user's own storage, then plans.
2. Normal week, everything connected; user approves all.
3. No Health access.
4. Strava not connected.
5. User approves some sessions and skips others in the week view.
6. User drags a session, then approves.
7. User says "move the long run to 7am" when that slot breaks a rule.
8. Daily replan: a new meeting over today's session.
9. Daily replan: low readiness on a hard day.
10. Daily replan: nothing changed.
11. Forecast unavailable (bad location).
12. User declines ("not yet"): no calendar write.
13. A need the building blocks can't express: Claude says so plainly instead of promising to remember it.
