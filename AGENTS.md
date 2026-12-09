# pi-quota-panel maintenance notes

pi extension that draws a non-capturing overlay with Claude / Codex 5h·7d usage in the top-right corner.

## Layout

- `index.ts`: data fetch (`fetchAnthropic`, `fetchCodex`, account hashes), rendering (`QuotaPanel`), overlay + mouse drag, `/quota` command and shortcuts.
- `trend.ts`: pure burn rate and outlook (`trendOf`): max(average since the window started, rate over the last seventh of the window), levels by the usage expected at the reset (`WARN` 95, `CRIT` 110). `todayOf` gives the 7d usage since local midnight from the sample closest to midnight. Tune the outlook by replaying several machines' `quota_samples` against the final usage of finished windows, not by intuition.
- `agy.ts` (+ `agy.test.ts`): pure parsing of the `pi-acp-bridge:hello:v1` reply into the Antigravity (agy) section. The panel only reads the bridge's last value (`quota` on the `agy` entry of `reply.agents`) and asks for a new query with `pi-acp-bridge:quota:refresh:v1` on `/quota refresh`; never run `agy usage` or read the bridge's broker files. `updateAgy` in `index.ts` emits hello from `apply()` (never while extensions load), stores weekly groups as `agy:<group>` 7d samples and reuses `trendOf`/`todayOf`. Shown only once the bridge reports usage groups (hidden while there are none), unless `/quota agy off` stored `agy: false` in `quota-panel.json` (written through `writeSettings`, which keeps the position keys).
- `diagnose.ts`: pure analysis of a time range (`analyze`): cost split, sessions, concurrency and the cause patterns with their actions. Thresholds are constants at the top; tune them against real session data, not intuition (agentic work normally reaches 4–5 turns per minute).
- `effect.ts`: pure before/after comparison for `/quota mark` / `/quota check` / the `quota_effect` tool (`measure`, `judge`) and the spike thresholds (`SURGE`) shared with the panel.
- `updates.ts` (+ `updates.test.ts`): verbatim copy of pi-team's reload notice. Do not edit it here; report problems to pi-team (HAM `local/white-rabbit`), which fixes and redistributes it.
- `bashcap.ts` (+ `bashcap.test.ts`): pure cap of `bash` tool results (`capBashResult`), wired in `index.ts` as a `tool_result` handler that also appends the `bash-cap` `ctx-probe` record. Applies in every mode, children included; `PI_CTX_BASH_CAP=0` is read when the extension loads. The handler must never throw into pi and must leave a result untouched when the full output cannot be kept.
- `scripts/ctx_probe_report.py` (+ `tests/test_ctx_probe_report.py`, fixture in `tests/fixtures/ctx-probe`): stdlib-only Python that prices every item's `ctx-probe` records from the sessions' own usage. Run the tests with `python3 -m unittest discover -s tests`. The formulas live in its docstring and in `README.md`.
- `db.ts`: SQLite store `~/.pi/agent/quota-panel.db` (`quota_samples`, `turns`, `file_offsets`, `lease`, `meta`) and incremental ingest of pi session JSONL.

## Rules

- Never add `@earendil-works/*` to `dependencies` or let them be installed into `node_modules`; pi supplies them. They are optional peers.
- Validate with `npm run check` (temporarily links pi's packages for `tsc`) and `node --test *.test.ts`.
- UI strings are Korean; keep the titanium palette shared with pi-team's panel (`panel #151820`, `border #2a3038`, gold title).
- The overlay options object is passed to `showOverlay` by reference and re-read every frame; dragging mutates `offsetX`/`offsetY` on it. Keep `offsetX <= 0`, `offsetY >= 0` (relative to the top-right anchor with margin top 1 / right 1) and clamp to the screen yourself so offsets never pile up off-screen.
- Use only the built-in `node:sqlite` through `process.getBuiltinModule`; keep the `emitWarning` filter in `loadSqlite`, because Node 22 prints an ExperimentalWarning to stderr that corrupts the TUI. Every store call goes through `withStore` so a locked or broken database never throws into pi. Bump `SCHEMA_VERSION` with a migration for incompatible schema changes; add nullable columns through `EXTRA_COLUMNS` instead, because a higher version makes not-yet-reloaded pi processes drop the store and each call the usage API.
- Collection is separate from the overlay: `startCollector` runs on `session_start` only when `ctx.mode === "tui"` (RPC/print runs such as subagent children must not collect), and `hide()` only hides the overlay. Every process runs the timers, so any periodic work needs both a lease and a freshness check in `meta` (`status.fetchedAt`, `ingested_at`) to happen once per machine.
- The usage line is a `belowEditor` widget (`mountUsageLine`), not `ctx.ui.setStatus`: footer statuses get no width and no mouse events, while a widget's `render(width)` lets `statusLine` pick full / compact / tiny text (compact below 100 columns, red instead of the long warning) and its `handleMouse` toggles the panel. It is re-rendered from `apply()` and removed on `session_shutdown`.
- Never mix accounts: samples, turns, `meta.incident:<provider>:<account>` and `meta.mark:<provider>:<account>` are per account hash (`Row.account`). Machines on another account keep their own database; do not merge their statistics.
- Keep "now" and "what happened" apart: `row.cause` is set only while the spike condition (`SURGE`) holds; afterwards `meta.incident:<provider>` drives the dim `급증 멈춤` line. Never attach a cause from the burn-rate forecast (`isDanger`) alone, or the last pattern sticks for the whole trend span after a fix.
- Effect measurements live in `meta.mark:<provider>`. Recompute both periods at check time with one `priced` decision (`isPriced` over both), and settle a finished mark once per machine (lease + `result` written back), notifying from the session that created it first.
- Agent-facing tools must never make the agent wait or poll for quota results; the extension does the waiting and notifies.
- Diagnose only when `meta.ingested_at` is recent; during the first backfill the turns table is partial and the shares (and warnings) come out wrong.
- The store API is synchronous and runs on pi's main thread: keep ingest bounded (`INGEST_BUDGET`) and never store message content.
- Do not use TypeScript parameter properties or enums; Node's type stripping (used to run `db.ts` in quick tests) rejects them.
- Every mouse interaction needs a keyboard path, because regular TUI mode leaves the mouse to the terminal (`/quota move` for dragging, `/quota login` for clicking an error row).
- Extensions cannot run built-in commands such as `/login`; `/quota login` only fills the editor with `/login <provider>` via `ctx.ui.setEditorText`. Argument completions should return `null` once the argument is complete, otherwise Enter applies the completion instead of submitting.
- Mouse events reach overlays only in fullscreen TUI mode. For end-to-end checks, run `pi --tui-mode fullscreen` in tmux and send SGR mouse sequences with `tmux send-keys -l $'\e[<0;X;YM'` (press), `$'\e[<32;X;YM'` (drag), `$'\e[<0;X;Ym'` (release).
- Without tmux, drive pi through a Python PTY plus `pyte` (`pip install pyte` in a venv) with `HOME` pointing at a scratch dir holding a fake `~/.pi/agent/auth.json`, and load the checkout with `pi --no-session -ne -e ./index.ts`.
- Bump `version` in `package.json` and add a `CHANGELOG.md` entry for each release, then tag `vX.Y.Z`.

## Deployment

- rogallyx is the development machine and loads the local checkout `~/workspace/development/pi-quota-panel` from `~/.pi/agent/settings.json` `packages`.
- Every other machine (macbook-pro, winmini, s-mac-studio, winmax2, …) lists `git:github.com/zerodice0/pi-quota-panel` in `packages`; pi keeps that checkout under `~/.pi/agent/git/github.com/zerodice0/pi-quota-panel`. Old clones in `~/workspace/development/pi-quota-panel` on those machines are no longer loaded; do not pull them as a deployment step.
- To release: commit, push `main` (and the `vX.Y.Z` tag), then run `pi update --extensions` (all pi-* extensions) or `pi update git:github.com/zerodice0/pi-quota-panel` on each machine. pi installs dependencies itself.
- Remote runs go through `ssh <host> 'bash -s' <<'EOF'`, because macOS login shells are fish; put node (fnm) and `/opt/homebrew/bin` on `PATH` there.
- Verify with `(echo '{"id":"1","type":"get_commands"}'; sleep 10) | pi --mode rpc --no-session`: the `quota` command's `sourceInfo.path` must be under `~/.pi/agent/git/`. Running sessions pick up the new code only after `/reload`; the `updates.ts` line says when.
