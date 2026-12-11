# Training Scheduler for Claude

A Claude plugin that schedules your workouts around your real life. Ask *"plan my week"* and Claude reads your calendar, checks the hourly forecast, considers how recovered you are (Apple Watch, Oura, WHOOP, Garmin…), and places each session where it fits. Every session comes with a one-line reason. You then adjust the week by hand in an interactive calendar, and nothing goes on your calendar until you approve it.

![The week view: sessions placed around busy times, rain and darkness, with an edit panel for the selected session](docs/images/week-view.png)

*Sample week with made-up data: colour-coded sessions placed around meetings, a rainy Wednesday morning and early December darkness. Click a session to rename it or change its day and times, drag it to move it, or drag its edges to resize it. Then approve.*

## What it does

- **Plans around your calendar.** It reads every calendar you own, keeps a buffer around meetings, and leaves room for travel to the gym or pool.
- **Reads the weather.** Outdoor sessions go into dry daylight hours inside your temperature range; indoor sessions ignore the weather. Each reason quotes the forecast ("10% rain chance, 51–53°F").
- **Respects your rules.** For example: "no legs the day before a long run", "48 hours between leg days", "at most 2 sessions a day", "push → pull → legs". Hard rules are never broken. A session that can't fit is listed with the rule that blocked it.
- **Follows your goal.** It asks what you're training for, puts the sessions that matter most for that goal first, and ramps up gently when you're coming back from an injury or a break.
- **Adjusts to recovery.** On a low-readiness day it moves hard sessions and lets easy ones take their place. It can read Apple Health, Oura, WHOOP, Garmin or Fitbit through a connector, or you can tell it your score.
- **Handles everyday requests:** "find me a time to swim Thursday", "I'm in Boston Tue–Fri", "I'm sick until Wednesday", "is Saturday good for a long run?", "replan today".
- **Any sport.** Running, gym, swimming, cycling, climbing, yoga, classes. It assumes nothing and asks during setup.

## Set it up (about 5 minutes)

You need a paid Claude plan (Pro, Max, Team or Enterprise) and a Google Calendar or Microsoft 365 connector in Claude.

1. **Download the plugin file.** [**Download training-scheduler-plugin.zip**](https://github.com/AngelinaYing/training-scheduler-agent/raw/main/training-scheduler-plugin.zip). It contains only the instructions for Claude and the server's address: no code and no personal data.
2. **Upload it to Claude.** On [claude.ai](https://claude.ai) in a browser, go to **Customize → Plugins → Add → Upload plugin** and choose the zip.
3. **Connect the training-scheduler connector.** On the plugin's page, if `training-scheduler` shows **Not connected**, click **Connect**.

   > ⚠️ **Don't sign in.** This connector has no account and no password. If Claude shows a sign-in page or asks for an OAuth Client ID or Secret, leave those fields **blank** and continue. If it says it couldn't register with a sign-in service, remove the plugin and upload it again. Never enter your Google, Apple or any other password for this connector.

4. **Check your calendar connector.** Under **Settings → Connectors**, make sure Google Calendar or Microsoft 365 is connected (this one *does* use your normal Google or Microsoft sign-in, through Claude).
5. **Optional extras.** Connect what you use; Claude asks about these during setup too.
   - **Apple Watch / Apple Health:** in the Claude **iPhone app**, allow Health access in its settings. Apple Health isn't available on the web or Mac.
   - **Oura, WHOOP, Garmin, Fitbit, Strava:** add their connector from Claude's connector directory if there is one. Otherwise just tell Claude your recovery score in the morning.
6. **Start.** In a new chat, on the web or in the iPhone app, say **"plan my week"**.

The first time, Claude sets you up in a short conversation: which connectors you have, your training goal, the activities you do, and your preferences. It shows your profile back in plain words and saves it to your Claude memory only after you confirm. After that, "plan my week" goes straight to the plan.

The plugin is saved to your Claude account, so it also works in the desktop and iPhone apps.

### In Claude Code

```text
/plugin marketplace add AngelinaYing/training-scheduler-agent
/plugin install training-scheduler@training-scheduler
```

Claude Code shows the plan as a text table instead of the interactive week view, and keeps your profile in `~/.claude/training-scheduler/profile.json`.

## How it works

```
 You ──chat──▶ Claude ──skill: the workflow + rules──┐
                 │                                   │
                 ├─ your connectors: calendar, Health/Oura/WHOOP, Strava (read by Claude)
                 │
                 └─ MCP tools ──▶ training-scheduler server (Cloudflare Worker, stateless)
                                   ├─ get_weather_windows  hourly forecast → per-hour scores (Open-Meteo)
                                   ├─ plan_week            constraint solver → placed sessions + reasons
                                   ├─ replan_day           minimal changes when the day goes wrong
                                   └─ show_week            interactive week view (MCP App)
```

- **The skill** ([`skills/training-scheduler/SKILL.md`](skills/training-scheduler/SKILL.md)) is the workflow: first-run setup, which data to gather, how to turn any wearable's score into `low`/`normal`/`high` readiness, and the rules Claude must follow (never invent a time, never write to the calendar without a yes).
- **The server** does the scheduling, so plans are consistent and checkable instead of guessed by a language model. A branch-and-bound search places the sessions under hard rules (busy times, weather, daylight, intensity spacing, your own rules, a weekly load cap) and scores the candidates on weather, preferred times and days, readiness, cycle phase, spread and order. A local-search polish follows.
- **The week view** is an [MCP App](https://github.com/modelcontextprotocol/ext-apps): a small web UI rendered inside the chat. Each edit calls the server again, which re-checks every rule and returns plain-words issues ("Overlaps a busy time", "Rain forecast").

### Privacy

- **The server stores nothing.** No database, no accounts and no sign-in; each request carries what it needs and is forgotten.
- **Calendar events reach it as start and end times only**: no titles, attendees or locations.
- **Health data is reduced to one word** before it leaves Claude: readiness `low`/`normal`/`high`, and cycle phase only if you opt in.
- **Calendar writes are done by Claude's own calendar connector**, and only after you approve.
- **Your profile stays in your own Claude account**, or in a local file for Claude Code. The plugin ships with no one's data.
- **Open-Meteo** receives only a latitude, longitude and date range.

## Testing and evals

```bash
npm install
npm test           # builds the UI, then runs all tests
npm run typecheck
```

**48 tests pass** across solver scenarios, weather scoring, the MCP server over HTTP, flexible requests, travel time, and the transcript checker.

**Layer 1, solver.** 15 scenarios plus regression cases, each verified by an independent constraint checker ([`test/checker.ts`](test/checker.ts)) that shares no logic with the solver.

| Metric | Target | Result |
| --- | --- | --- |
| Hard-rule violations | 0 | **0** across 20 plans |
| Sessions placed when a valid slot exists | 100% | **100%** (12/12) |
| Reasons that quote the forecast correctly | 100% | **100%** |
| `plan_week` time | | 2–65 ms |

The scenarios cover: rain on the long-run day, a rainy weekend, a heat wave, short winter daylight, low readiness, a low-energy cycle phase, an overbooked week, push/pull/legs ordering, a swimmer's week, the weekly load cap, a missed session, and Strava not connected.

**Layer 2, end to end in Claude.** [`evals/layer2/`](evals/layer2/) checks real chat transcripts for tool order, no invented times, no calendar writes before a yes, and missing inputs being stated.

## Develop and self-host

| Path | What it is |
| --- | --- |
| `src/server.ts` | MCP server: 4 tools + the week-view resource |
| `src/solver/` | Constraint solver (`core.ts`), planning and replanning (`plan.ts`), week-view data and issue checks (`view.ts`) |
| `src/weather.ts` | Open-Meteo forecast → per-hour score with `rain`, `too_hot`, `too_cold`, `wind`, `dark` flags |
| `src/index.ts` / `src/stdio.ts` | Cloudflare Worker entry (`/mcp`) / local stdio entry |
| `ui/` | The week view (TypeScript, bundled into one HTML file by `scripts/build-ui.mjs`) |
| `skills/training-scheduler/` | The skill |
| `.claude-plugin/` | Plugin manifest (points at the hosted server) and marketplace file |
| `test/`, `evals/` | Tests and the Layer 2 transcript checker |
| `docs/spec-v1.md` | The original product spec |

```bash
npm run dev               # local server at http://localhost:8787/mcp
npm run deploy            # deploy your own copy to Cloudflare Workers (after `npx wrangler login`)
npm run package:plugin    # rebuild training-scheduler-plugin.zip after editing the skill or manifest
node --no-warnings scripts/demo-week.ts > /tmp/demo.json && node scripts/build-ui.mjs --preview /tmp/demo.json
                          # preview the week view in a browser with sample data
```

To run your own copy, deploy it, put your Worker's URL in `.claude-plugin/plugin.json`, and rebuild the zip. For Claude Code with no hosting at all: `claude mcp add -s local training-scheduler -- node --no-warnings "$PWD/src/stdio.ts"`.

## Known limits

- The hosted server runs on Cloudflare's free plan, which caps CPU per request. Busy weeks have planned fine in tests, but heavy use may need the $5/month plan.
- Apple Health is only available in the Claude iPhone app. Oura and WHOOP need a connector from Claude's directory; there are no official ones yet.
- The thresholds that turn wearable scores into readiness follow each vendor's own bands where they exist (WHOOP, Oura, Fitbit) and are judgement calls otherwise (Apple Health, Garmin).
- On a phone, start a sideways swipe on empty space; a swipe that starts on a session card moves the card.
- Layer 2 needs real transcripts, which aren't collected yet.

## License

MIT. See [LICENSE](LICENSE).
