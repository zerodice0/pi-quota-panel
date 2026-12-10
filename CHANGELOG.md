# Changelog

## 0.12.0

- `/quota why` shows a `오늘` row below the usage row with today's numbers since local midnight, whatever range is selected: the 7-day usage rise (the same value as `오늘 +N%p` in the panel, `≈` when estimated), the cost (or weighted tokens), turns and sessions.

## 0.11.0

- Antigravity (agy) usage from pi-acp-bridge: when the bridge answers `pi-acp-bridge:hello:v1` with the agy agent, the panel shows an `Antigravity` section with the age of the bridge's last usage query and, for each model group, a bar with the reset time, today's usage and the burn rate (weekly groups). The section stays hidden until the bridge reports usage (`quota` on the `agy` entry of the hello reply), and `/quota refresh` also asks the bridge's running broker for a new query (`pi-acp-bridge:quota:refresh:v1`). `/quota agy off` hides it and `/quota agy on` shows it again; the choice is kept in `~/.pi/agent/quota-panel.json`. The panel never runs `agy usage` itself.
- Today's usage is left out when the only sample far from midnight is the current value, instead of showing `오늘 ≈+0%p` without anything to compare.

## 0.10.1

- A reset time of `곧 리셋` (shown for up to three minutes after a window resets) is no longer cut off at the panel border.
- At exactly 100 columns the usage line shows the full form; the width check used the line width without the right margin and switched only from 101 columns.
- The `quota_effect` tool keeps the indentation of the title line.
- README describes today's share of the 7-day bar.

## 0.10.0

- Today's usage in the 7-day window: the part of the bar used before today is drawn in a dimmed shade of the same color and today's part in the full color, with `오늘 +12%p` below the bar in that color. Today starts at local midnight; the baseline is the sample closest to midnight in the same window (the whole usage when the window reset today), and the value is marked `≈` when that sample is more than 15 minutes from midnight. The 5-hour window and the usage line below the editor are unchanged.
- Roomier panel layout: each account's name sits on its own line above its windows, the content has two columns of padding inside the border, the bars are thin lines (`━` over a `─` track, 16 cells), the percentage is bold and the reset time is right-aligned. A window whose burn-rate line is shown is followed by a blank line, and the spike cause, `급증 멈춤` and effect lines are set apart from the bars by a blank line.
- The usage line below the editor separates accounts with a dim `│` and wider spacing (` │ ` in the narrowest form), separates the burn rate, cause and effect after the usage with a dim `·`, and shows the account names and percentages in bold.
- `/quota why` and `/quota check` get a two-column left margin, a 12-column label column and blank lines between groups. In `/quota why` each cause's label, evidence and action sit on separate lines and the top sessions are a table with aligned columns. In `/quota check` the before column is as wide as its values, so the header and the arrows line up, and the causes before and after are on two lines below the table. The `quota_effect` tool returns the same text without the leading blank line.

## 0.9.0

- bash output cap (`bashcap.ts`): a `bash` tool result over 16 KB or 400 lines keeps only its end. The omitted size and the path of the full output are stated at the top of the kept text; pi's own temp file is reused when pi already truncated, otherwise the full text goes to `pi-bash-cap-*.log` in the temp directory. Error results are capped the same way, so the exit status line and the last error stay. Each cap appends a `ctx-probe` record (`item: "bash-cap"`) to the session. `PI_CTX_BASH_CAP=0` turns it off; `PI_CTX_BASH_CAP_BYTES` and `PI_CTX_BASH_CAP_LINES` change the limits. Calls made by another tool (`parentToolCallId`, e.g. codemode) are not capped, and `structuredContent` of a capped call is passed back so pi does not drop it. It runs in subagent children too, because it only shrinks the context of the process it runs in.
- `scripts/ctx_probe_report.py` (Python 3, stdlib only; runs as `ssh HOST 'python3 -' < scripts/ctx_probe_report.py`) turns the `ctx-probe` records of the other context-cost items (idle compaction, team goal, lesson search, handoff summary) and the session usage into per-item counts, estimated saved tokens and dollars, plus the cost per 1,000 turns by category. `--since`, `--project-marker` with `--project-cutover` (compares the system prompt's `project_context` length before and after a change), `--table`. An idle compaction counts the avoided rewrite only when the next request came more than an hour after the last activity; a return within the cache lifetime is a loss. The resend is priced as cacheWrite + input of the next request, so models that record cacheWrite as 0 get the right sign, and the gap ends when that request was sent.
- The bash cap only treats pi's own footer shape (and its status line) as a footer, and trusts it only when pi truncated or the call ended by an exception.

## 0.8.0

- The burn rate is the larger of the average since the window started and the rate over the last seventh of the window (24 hours for 7d), instead of the first-to-last slope over the last 6 hours (30 minutes for 5h). Integer steps over a busy hour or two no longer project as running out days early: replaying a week of four machines' history, the share of time shown red fell from 25% to 0–13%, and the error of the usage expected at the reset in finished windows from 12–35 points to about 4.
- Three levels by the usage expected at the reset: dim below 95% (`리셋 때 ≈83%`), orange from 95% (`리셋 때 ≈100%`), red from 110% (`4일 3시간 뒤 소진`). The short usage line colors the percentage the same way.
- Spikes on accounts without a 5-hour window need +3 points within an hour (was +2, which an ordinary working hour of 0.7–1.4 points often reached).
- Samples, turns, spike records and effect measurements are kept per account (a hash of the Claude profile id or the Codex account and user id), so another login on the same machine never feeds the rate or the diagnosis. Older samples join the account whose window has the same reset time.
- Claude usage uses `utilization_precise` (one decimal) and Codex the absolute `reset_at`.
- The new `account` columns are added without bumping the schema version, so pi sessions that have not been reloaded yet keep sharing the database.

## 0.7.3

- When the running session holds older pi-quota-panel code than the checkout (after a `git pull`), a line above the editor says so: `updated on disk, /reload to use: pi-quota-panel <old>→<new>`. pi reads extensions only at start and on `/reload`, not on `/new` or `/resume`. `updates.ts` is shared unchanged with the other pi-* extensions, which draw the same single line.

## 0.7.2

- The exhaustion time after today is shown in days and hours, rounded down (`4일 3시간 뒤 소진`). 0.7.1 rounded up to whole days, so a window running out in 4.1 days read `5일 내` next to a reset in 4d14h and the red warning looked wrong.

## 0.7.1

- The projected exhaustion time is shorter and relative after today: `5일 내 소진` or `9시간 내 소진` instead of the day of the month and hour (`1일 8시 소진`), which was cut off on narrow screens and easy to misread.

## 0.7.0

- `/quota mark [claude|codex] [30m|1h|2h|3h] [memo]` records the moment of a fix and measures its effect: the period after it is compared with the latest spike (or the hour before), led by the cost per hour of the session that caused it. The verdict (개선, 변화 작음, 악화, 급증 재발, 판단 불가) is notified once when the window ends and stays in the panel and the usage line for three hours.
- `/quota check [claude|codex]` shows the before/after comparison at any time; in fullscreen mode, clicking the `조치 효과` row opens it.
- `quota_effect` tool (`mark` / `check`) so agents can start a measurement and read the result without waiting or polling.
- The cause line only shows while usage is actually spiking. Afterwards it becomes a dim `급증 멈춤 HH:MM · <cause>` for three hours, and a window that would run out before reset only colors the usage red instead of attaching a cause.
- Accounts without a 5-hour window are checked for spikes on the 7-day window (2+ points within an hour).
- Burn rates react faster: the last 30 minutes for 5h (was 1 hour) and the last 6 hours for 7d (was 24 hours).

## 0.6.0

- The usage summary moved from the footer status to a line right under the editor. Below 100 columns it shows only the usage per account, colored red when a window would run out before it resets or usage is spiking, instead of the long warning (which also squeezed the footer on phones).
- Clicking the usage line opens or closes the panel (fullscreen mode).
- The panel now shows on narrow terminals as long as it fits (44 columns), so it can be opened from a phone.

## 0.5.1

- The panel shortcut is now `ctrl+shift+r` (`alt+u` still works). On Linux, `ctrl+shift+u` is taken by fcitx5/IBus and, when the input method passes it on, by GTK's built-in hex Unicode entry, which hides its input so the terminal looks frozen until Space or Enter commits a stray character.

## 0.5.0

- Collection no longer depends on the panel: every interactive (TUI) pi session starts the collector at session start, so history, diagnosis and spike warnings keep working while the panel is hidden. The panel still starts hidden, and `/quota off` only hides it.
- Status line summary (`Claude 5h 42% +22%/h 19:01 소진 큰 컨텍스트 반복 · Codex 7d 77%`) in every TUI session, including custom footers that show extension statuses.
- Session-log ingest is skipped when another pi process finished one less than 50 seconds ago, so the logs are scanned once a minute per machine. The usage fetch stays at one call every 3 minutes per machine.
- RPC, JSON and print runs (such as subagent children) never start the collector.
- After `/new`, `/resume` or `/fork` the panel comes back if it was shown.

## 0.4.0

- Cause of usage spikes: when the 5-hour usage rises 5+ points in 15 minutes or a window would run out before reset, the panel shows the main pattern of the last hour (`원인: …`), and the session responsible for 20%+ of the cost gets a warning with the action to take.
- `/quota why [claude|codex] [30m|1h|3h|5h|24h]` shows the analysis: usage rise, main and other causes with actions, top sessions, cost split, context size, models and tools. In fullscreen mode, clicking the `원인:` row opens it.
- Patterns: large repeated context, short-turn loops, parallel sessions, cache misses, heavy output, usage from elsewhere and premium models.
- The `turns` table now keeps cost per input, output, cache read and cache write.

## 0.3.0

- Burn rate under each window (`%/h` for 5h, `%/일` for 7d) with the projected exhaustion time when the window would run out before it resets.
- Usage history in `~/.pi/agent/quota-panel.db` (built-in `node:sqlite`): utilization samples and per-turn token counts collected incrementally from pi's session logs, kept for 60 days.
- pi sessions on the same machine share one usage fetch through a database lease instead of each calling the usage API every 3 minutes.

## 0.2.0

- Move the panel with the keyboard: `/quota move` starts a move mode (arrow keys or `hjkl`, `shift` for bigger steps, `enter` saves, `esc` cancels), and `/quota move <direction> [cells]` or `/quota move <corner>` moves it in one step. This works in regular TUI mode, where the mouse belongs to the terminal.
- `/quota login [claude|codex]` fills the editor with `/login <provider>` for an account whose token is missing or rejected; in fullscreen mode, clicking the `로그인 필요` row does the same. The panel refreshes as soon as `~/.pi/agent/auth.json` changes after the login.
- Error rows now separate login problems from rate limits, timeouts and network failures.
- Argument completion for `/quota`.

## 0.1.0

- Claude and OpenAI Codex 5h/7d usage overlay in the top-right corner, toggled with `ctrl+shift+u`, `alt+u` or `/quota`.
- Drag the panel with the mouse in fullscreen mode; the position is saved in `~/.pi/agent/quota-panel.json`. `/quota reset` restores the default position.
