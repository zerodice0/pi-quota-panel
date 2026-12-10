# pi-quota-panel

A [pi](https://github.com/earendil-works/pi) extension that shows a small overlay in the top-right corner with your Claude (Anthropic) and OpenAI Codex usage limits: the 5-hour and 7-day utilization and the time until each window resets.

```
╭─ 사용 한도 ──────────────── 방금 갱신 ─╮
│                                        │
│  Claude                                │
│  5h  ━━━━━━──────────   38%   ↻ 3h59m  │
│      +18%/h · 19:34 소진               │
│                                        │
│  7d  ━━━━━━━─────────   45%   ↻ 1d23h  │
│      오늘 +6%p                         │
│      +15%/일 · 리셋 때 ≈74%            │
│                                        │
│  원인 · 큰 컨텍스트 반복               │
│                                        │
│  Codex                                 │
│  5h  ━━──────────────   12%   ↻ 2h29m  │
│  7d  ━━━━━───────────   31%   ↻ 5d23h  │
│                                        │
╰────────────────────────────────────────╯
```

## Install

```bash
pi install git:github.com/zerodice0/pi-quota-panel
```

Update it with `pi update --extensions` (every installed extension) or `pi update git:github.com/zerodice0/pi-quota-panel`, then `/reload` running sessions; a line above the editor says when one is due.

For development, clone it and add the local path to `packages` in `~/.pi/agent/settings.json` instead:

```json
{ "packages": ["../../workspace/development/pi-quota-panel"] }
```

Accounts are read from pi's own login (`/login`). Providers you are not logged in to are not shown.

## Usage

The panel starts hidden. Collection, the usage line under the editor and spike warnings run in every interactive (TUI) pi session whether or not the panel is shown:

```
Claude 5h 42% · +22%/h 19:01 소진 · 큰 컨텍스트 반복  │  Codex 7d 77%
```

The usage line shows each account's 5-hour usage (7-day when there is no 5-hour window), the burn rate while it is rising, the outlook when it is tight (`리셋 때 ≈98%` in orange) or would run out before the reset (`4일 3시간 뒤 소진` in red), and the cause of a spike. Below 100 columns (phones, split panes) it only shows the usage, colored red when a window would run out before it resets or usage is spiking and orange when it is tight (`Claude 7d 19%  │  Codex 7d 78%`). The panel's 7-day bar draws the part used before today in a dimmed shade and today's part in the full color, with `오늘 +N%p` below it; today starts at local midnight, and `≈` marks an estimate when no sample was taken within 15 minutes of midnight. When pi-acp-bridge is loaded, the panel also shows Antigravity (agy) usage per model group from the bridge's last query; `/quota agy off` hides it and `/quota agy on` shows it again. Click the usage line to open or close the panel (fullscreen mode; otherwise use the shortcut).

| Action | How |
|---|---|
| Toggle the panel | `ctrl+shift+r`, `alt+u` or `/quota` |
| Show / hide | `/quota on`, `/quota off` |
| Refresh now | `/quota refresh` (refreshes every 3 minutes otherwise, also while hidden) |
| Move with the keyboard | `/quota move`, then arrow keys or `hjkl` (`shift` for bigger steps), `r` for the default position, `enter` to save, `esc` to cancel |
| Move in one step | `/quota move left\|right\|up\|down [cells]`, `/quota move top-left\|top-right\|bottom-left\|bottom-right` |
| Move with the mouse | Drag the panel (fullscreen mode only) |
| Back to the default position | `/quota reset` |
| Log in again | `/quota login [claude\|codex]`, or click a `로그인 필요` row (fullscreen mode) |
| Why usage jumped | `/quota why [claude\|codex] [30m\|1h\|3h\|5h\|24h]`, or click a `원인:` row (fullscreen mode) |
| Measure a fix | `/quota mark [claude\|codex] [30m\|1h\|2h\|3h] [memo]` right after the fix |
| Did the fix work | `/quota check [claude\|codex]`, or click a `조치 효과` row (fullscreen mode) |

The position is saved in `~/.pi/agent/quota-panel.json` and kept as an offset from the top-right corner, so the panel stays right-aligned when the terminal is resized. Mouse input reaches overlays only in pi's fullscreen TUI mode (the default); in regular mode the terminal owns the mouse, so use `/quota move` there.

When a token is missing or rejected (HTTP 401/403), the row shows `로그인 필요 · /quota login`. Extensions cannot run pi's built-in `/login` themselves, so `/quota login` fills the editor with `/login <provider>`; press Enter to start the login. The panel watches `~/.pi/agent/auth.json` and refreshes as soon as the login finishes. Other failures (rate limits, network errors) show the reason and are retried on the next refresh.

The panel is hidden when the terminal is too narrow to fit it (44 columns).

## Burn rate and history

Under each window the panel shows the pace (`%/h` for 5h, `%/일` for 7d) and the usage expected at the reset. The pace is the larger of the average since the window started and the rate over the last seventh of the window (24 hours for 7d, about 43 minutes for 5h), so one busy hour is not stretched over the remaining days and the nights in between are counted:

| Expected at reset | Shown as |
|---|---|
| under 95% | dim `+12%/일 · 리셋 때 ≈83%` |
| 95–110% | orange `+14%/일 · 리셋 때 ≈100%` (tight) |
| 110% or more | red `+18%/일 · 4일 3시간 뒤 소진`: the time if it is today, otherwise hours or days from now, rounded down |

The line appears once a seventh of the window has passed (24 hours for 7d), or earlier when the window is already 30% used. Replaying a week of four machines' history, the old rule (first-to-last slope over 6 hours) turned the usage red for 25% of the week; this one for 0–13%, and orange mostly in the windows that really ended at 89–95%.

Claude's usage is read with one decimal (`utilization_precise`) and Codex's reset time from `reset_at`, so the pace does not jump with integer steps or drift by a few seconds per fetch.

History lives in a small SQLite database, `~/.pi/agent/quota-panel.db`, through Node's built-in `node:sqlite` (no extra dependency):

- `quota_samples`: every 5h/7d utilization the panel fetched, tagged with a hash of the logged-in account (Claude profile id, Codex account and user id). Rates, spikes and effect measurements only use the current account's samples, so logging in to another account on the same machine does not mix the two. Samples written before the tag existed are adopted by the account whose window has the same reset time.
- `turns`: per-turn token counts and cost collected incrementally from pi's session logs (`~/.pi/agent/sessions`, subagent runs included). Message content is never stored. Session logs do not name the account, so turns collected within 15 minutes of happening get the account logged in at that time; older ones stay untagged and count for whichever account is current.
- `lease`: several pi sessions on one machine share the database. Every TUI session runs the timers, but a lease plus a freshness check (`meta.status` for the usage fetch, `meta.ingested_at` for the session logs) means the usage API is called once every 3 minutes and the session logs are scanned once a minute per machine, however many panes are open. RPC, JSON and print runs (for example subagent children) never start the collector.

Records older than 60 days are removed. If `node:sqlite` is unavailable the panel still works, without the burn rate. The database only covers this machine; usage from other machines or from Claude Code / Codex CLI counts against the same limits but is not in the logs.

## Finding the cause of a spike

While usage is spiking (the 5-hour usage rose 5 points or more within 15 minutes; for accounts without a 5-hour window, the 7-day usage rose 3 points or more within an hour), the panel analyzes the last hour of this machine's pi sessions and adds a `원인:` line with the main pattern (also shown in the usage line while the panel is hidden). If the current session accounts for at least 20% of that hour's cost, it also shows a warning with the action to take (at most once every 30 minutes per account).

Once the spike stops, the cause line turns into a dim `급증 멈춤 14:32 · 동시 실행` for three hours, so the panel no longer looks like the problem is still going on. A window that would run out before it resets only colors the usage; it does not add a cause.

`/quota why` opens the full analysis: the usage rise, today's numbers since local midnight (7-day usage rise, cost, turns and sessions, whatever range is selected), the main cause and the action, other causes, the top sessions (the current one is marked), the cost split, context size, models and tools. `tab` switches accounts, `←`/`→` change the range, `esc` closes it.

| Pattern | Signal | Action |
|---|---|---|
| 큰 컨텍스트 반복 | Average context of 120k tokens or more | `/compact`, or write a handoff and start a new session |
| 짧은 턴 폭주 | One session with 30+ turns in 10 minutes, median output of 250 tokens or less, one tool for 85%+ of calls | Stop the polling or retry loop; wait in one script instead |
| 동시 실행 | Three or more sessions active in the same 10 minutes | Run fewer sessions and subagents at once |
| 캐시 미스 | Cache writes are 25%+ of the cost | Batch model and setting changes; compact long-idle sessions before resuming |
| 출력 과다 | Output is 40%+ of the cost | Lower the thinking level and shorten outputs |
| 외부 사용 | Usage rose 3+ points but this machine logged fewer than 3 turns | Check other machines and Claude Code / Codex CLI |
| 비싼 모델 | An Opus model is 80%+ of the cost (shown with another cause) | Use Sonnet or Haiku for routine work |

## Checking whether a fix worked

Run `/quota mark` right after you change something (fewer parallel sessions, `/compact`, a patch to a polling loop):

```
/quota mark claude 1h 서브에이전트 동시 실행 줄임
```

The extension records the moment, picks the period before it (the latest spike when there was one in the last three hours, otherwise the hour before the mark) and the session that cost the most in that period. While it measures, the panel shows `조치 효과 측정 중 · 42m 남음`. When the window ends, the session that started it (or any other TUI session after three more minutes) compares both periods once and notifies the result, which stays in the panel and the usage line for three hours:

| Verdict | Meaning |
|---|---|
| 개선 | Cost per hour of the problem session (or of this machine, if that session was not used afterwards) fell by 40% or more |
| 변화 작음 | Between −40% and +10% |
| 악화 | Rose by 10% or more |
| 급증 재발 | The usage spiked again during the window |
| 판단 불가 | Too little work after the fix to compare |
| 측정 중 | Less than 20 minutes have passed |

`/quota check` shows the comparison at any time, including halfway: usage rate, cost per hour, the problem session, turns per minute, context size, concurrency and the causes that went away or remain. `r` recomputes, `tab` switches accounts.

Agents can do the same through the `quota_effect` tool (`action: "mark" | "check"`), so "measure the session for an hour after this patch and tell me if it was fine" works without the agent waiting or polling: it marks, ends its turn, and the extension notifies when the hour is over.

Cost comes from pi's session logs and only approximates how providers count usage against the limits. For models without prices, tokens weighted by relative price (output ×5, cache read ×0.1, cache write ×1.25) are used instead.

## Data sources

- Claude: `GET https://api.anthropic.com/api/oauth/usage` with the OAuth token.
- Codex: `GET https://chatgpt.com/backend-api/wham/usage` with the ChatGPT token.

Both are undocumented endpoints and may change.

## Development

```bash
npm run check   # type-check against the installed pi's packages
```

## License

MIT

## Context cost: bash output cap and probe report

pi bills a token written to the prompt cache about 40 times a cacheRead token, and a `bash` result stays in the context
until the next compaction. A `bash` result over 16 KB or 400 lines is therefore cut to its end (like pi's own bash
truncation); the top of the kept text says how much was omitted and where the full output is.

| Variable | Default | Meaning |
|---|---|---|
| `PI_CTX_BASH_CAP` | on | `0` turns the cap off (read when the extension loads) |
| `PI_CTX_BASH_CAP_BYTES` | `16384` | bytes kept at most |
| `PI_CTX_BASH_CAP_LINES` | `400` | lines kept at most |

Calls another tool made (`parentToolCallId` set, e.g. from a codemode script) are left alone: their results never enter the
model context and scripts read their `structuredContent`. For the calls that are capped, the original `structuredContent`
is passed back, because pi drops it when only `content` is replaced. Error results are capped too; the end, with the exit status line, is what stays. Each cap appends a session entry
`ctx-probe` `{v:1, item:"bash-cap", toolCallId, originalBytes, originalLines, keptBytes, keptLines, fullOutputPath}`
(`keptBytes` counts the header; it never enters model context).

`scripts/ctx_probe_report.py` prices all `ctx-probe` records (this item and the idle-compaction, team-goal,
lesson-search and handoff-summary items of other extensions) from the sessions' own `usage`:

```sh
python3 scripts/ctx_probe_report.py --since 2026-12-08 --table
ssh HOST 'python3 - --since 2026-12-08' < scripts/ctx_probe_report.py
```

Prices are per session and model (`cost.X / usage.X`). The removed content is assumed to stay in the context until the
next compaction, so its cost is `tokens x (cacheWrite + cacheRead x requests left)`:

- `idle-compact`: compares the next request's resend cost (cacheWrite + input, because models such as OpenAI/Codex record
  cacheWrite as 0 and bill the resent prompt as input) with what it would have cost without the compaction, minus the
  summary cost. The prompt cache lives one hour after its last use, so the gap from the last activity before the compaction
  to the moment that request was sent (the user message or tool result before it, not the stored response) decides: over one hour the baseline is a full rewrite (`tokensBefore x cacheWrite`, or the input price for a model
  with no cacheWrite price); within it the baseline is a cache read (`tokensBefore x cacheRead`), which usually makes the compaction a loss (`withinCacheLifetime`
  counts those; an unknown gap is counted as within, and in `gapUnknown`). Without a later request only the summary cost
  counts. The one-hour cache lifetime is assumed for every model (stated in the output's `assumptions`); a `cache_warm`
  usage entry counts as a use. Idle gaps over one hour that still rewrote the cache are listed as misses.
- `bash-cap`: `(originalBytes - keptBytes) / bytesPerToken` resident as above, minus later `read`/`bash` calls on `fullOutputPath`
  (result sizes are bytes, so they use `bytesPerToken` too, as do the goal-file reads and the lesson follow-ups below).
  `--bytes-per-token auto` (default) uses the median over the sessions' turns that added one large bash result.
- `team-goal`: `(fullChars - injectedChars) / charsPerToken x requests until the goal changes x cacheRead`, minus reads of `goalFile`.
- `lesson-search`: `(oldDefaultChars - returnedChars) / charsPerToken` resident as above; larger-limit follow-ups in the same turn are counted and priced.
- `handoff-summary`: `summaryChars` distribution and the cost of carrying it (cost side only).
- `project-context`: with `--project-marker <substring of the working directory>` and `--project-cutover <ISO>`, the drop in the
  system prompt's `sections.project_context` length between sessions started before and after the cutover, times requests, times cacheRead.
- A model with no cacheWrite price (it bills the first send as plain input) is priced at its input price for the write side.
- `totals`: cost per 1,000 turns by category, to compare with a baseline period.

Tests: `node --test *.test.ts` and `python3 -m unittest discover -s tests`.
