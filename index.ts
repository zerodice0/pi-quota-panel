/**
 * 우측 상단 사용 한도(quota) 패널: Anthropic / OpenAI Codex의 5h·7d 사용률과 리셋까지 남은 시간.
 * 토글: ctrl+shift+r, alt+u 또는 /quota (on|off|refresh|reset|move|login)
 * 위치는 /quota move(키보드)나 fullscreen 모드의 마우스 드래그로 옮기고, ~/.pi/agent/quota-panel.json에 저장됨
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId, OverlayHandle, OverlayOptions, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgyStatus, HELLO_EVENT, isWeekly, parseHello, REFRESH_EVENT, sampleProvider } from "./agy.ts";
import { capBashResult, readCapConfig } from "./bashcap.ts";
import { openStore, sessionsDir, type Store, type WindowKey } from "./db.ts";
import { analyze, isPriced, kTokens, percent, type Report, riseOf } from "./diagnose.ts";
import { type Level, recentSpan, TODAY_LOOKBACK, type Today, todayOf, type Trend, trendOf, WINDOW_MS } from "./trend.ts";
import { watchUpdates } from "./updates.ts";
import {
	judge,
	type Mark,
	type Metrics,
	measure,
	signedPct,
	SURGE,
	type Verdict,
	VERDICT_LABEL,
	type VerdictKind,
} from "./effect.ts";

// ── titanium 팔레트 ──────────────────────────────────────────
const rgb = (hex: string) => {
	const n = Number.parseInt(hex.slice(1), 16);
	return `${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}`;
};
const fg = (hex: string, s: string) => `\x1b[38;2;${rgb(hex)}m${s}\x1b[39m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[22m`;
const C = {
	panel: "#151820",
	border: "#2a3038",
	trackBlock: "#3b424d",
	title: "#d4c090",
	name: "#e8ecf4",
	label: "#9ca3b0",
	dim: "#6b7280",
	ok: "#00b4ff",
	warn: "#ffb347",
	crit: "#ff4757",
};
const BG = `\x1b[48;2;${rgb(C.panel)}m`;
const BG_OFF = "\x1b[49m";

const WIDTH = 42;
/** 테두리 안쪽 좌우 여백 */
const PAD = 2;
const BAR = 16;
const REFRESH_MS = 3 * 60_000;
// pi-tui는 offset을 더한 뒤 margin 안으로 위치를 제한하므로 margin은 최소로 두고 위치는 offset으로 표현
const MARGIN_TOP = 1;
const MARGIN_RIGHT = 1;
const positionFile = join(homedir(), ".pi/agent/quota-panel.json");
const authFile = join(homedir(), ".pi/agent/auth.json");
// 키보드 이동 한 번의 칸 수(방향키 / shift+방향키)
const STEP = { x: 2, y: 1 };
const BIG_STEP = { x: 10, y: 3 };

type ProviderId = "anthropic" | "openai-codex";
const PROVIDERS: { id: ProviderId; name: string; aliases: string[] }[] = [
	{ id: "anthropic", name: "Claude", aliases: ["claude", "anthropic"] },
	{ id: "openai-codex", name: "Codex", aliases: ["codex", "openai-codex", "openai"] },
];

/** today는 7d 구간에서만 채움(5h 구간은 하루에도 여러 번 리셋되어 '오늘'을 나누는 의미가 없음) */
type Win = { pct: number; resetAt: number; trend?: Trend; today?: Today } | null;
type Status = { fetchedAt: number; rows: Row[] };
/**
 * cause는 지금 급증이 이어지는 동안만 채움(패널의 '원인:' 줄). 급증이 멈추면 resolved로 내려가 흐린 색으로 표시됨.
 * effect는 /quota mark로 시작한 조치 효과 측정의 진행 상황이나 결과
 */
type Row = {
	id: ProviderId;
	name: string;
	/** 로그인한 계정 식별값의 해시. 표본·급증·조치 효과를 계정마다 따로 다루는 데 씀(모르면 undefined) */
	account?: string;
	h5: Win;
	d7: Win;
	error?: string;
	needsLogin?: boolean;
	cause?: string;
	resolved?: { at: number; label: string };
	effect?: { text: string; short: string; color: string };
};

/** 다시 로그인해야 풀리는 오류(토큰 없음·만료, HTTP 401/403) */
class LoginError extends Error {}
class HttpError extends Error {}

const describeError = (e: unknown) =>
	e instanceof LoginError
		? "로그인 필요 · /quota login"
		: e instanceof HttpError
			? e.message
			: (e as Error)?.name === "TimeoutError"
				? "응답 시간 초과"
				: "연결 실패";

// ── 데이터 조회 ──────────────────────────────────────────────
function readAuthFile(): Record<string, any> {
	try {
		return JSON.parse(readFileSync(authFile, "utf8"));
	} catch {
		return {};
	}
}

async function tokenFor(ctx: ExtensionContext, id: string): Promise<string | undefined> {
	try {
		const r = await ctx.modelRegistry.getProviderAuth(id);
		if (r?.auth.apiKey) return r.auth.apiKey;
	} catch {}
	const c = readAuthFile()[id];
	return c?.type === "oauth" && c.expires > Date.now() ? c.access : undefined;
}

async function getJson(url: string, headers: Record<string, string>) {
	const res = await fetch(url, { headers: { "User-Agent": "pi-quota-panel", ...headers }, signal: AbortSignal.timeout(10_000) });
	if (res.status === 401 || res.status === 403) throw new LoginError();
	if (!res.ok) throw new HttpError(`조회 실패 (HTTP ${res.status})`);
	return res.json() as Promise<any>;
}

const accountKey = (raw: string) => createHash("sha256").update(raw).digest("hex").slice(0, 12);

/**
 * Claude 계정 식별값. 사용량 응답에는 계정이 없어 프로필을 한 번 조회하고 토큰별로 기억함(토큰이 바뀔 때만 다시 부름).
 * 실패하면 undefined라 그 표본은 '계정을 모르는 표본'으로 남음
 */
const anthropicAccounts = new Map<string, string>();
async function anthropicAccount(token: string, headers: Record<string, string>): Promise<string | undefined> {
	const cached = anthropicAccounts.get(token);
	if (cached) return cached;
	try {
		const p = await getJson("https://api.anthropic.com/api/oauth/profile", headers);
		const id = p?.account?.uuid;
		if (typeof id !== "string") return undefined;
		const key = accountKey(`anthropic:${id}`);
		anthropicAccounts.set(token, key);
		return key;
	} catch {
		return undefined;
	}
}

async function fetchAnthropic(ctx: ExtensionContext): Promise<Row | null> {
	if (!readAuthFile().anthropic) return null;
	const row: Row = { id: "anthropic", name: "Claude", h5: null, d7: null };
	try {
		const token = await tokenFor(ctx, "anthropic");
		if (!token) throw new LoginError();
		const headers = { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" };
		const j = await getJson("https://api.anthropic.com/api/oauth/usage", headers);
		row.account = await anthropicAccount(token, headers);
		// utilization은 정수로 반올림된 값이라 utilization_precise(소수 첫째 자리)가 있으면 그것을 씀
		const win = (w: any): Win =>
			w && typeof w.utilization === "number"
				? { pct: typeof w.utilization_precise === "number" ? w.utilization_precise : w.utilization, resetAt: Date.parse(w.resets_at) }
				: null;
		row.h5 = win(j.five_hour);
		row.d7 = win(j.seven_day);
	} catch (e) {
		row.error = describeError(e);
		row.needsLogin = e instanceof LoginError;
	}
	return row;
}

async function fetchCodex(ctx: ExtensionContext): Promise<Row | null> {
	const cred = readAuthFile()["openai-codex"];
	if (!cred) return null;
	const row: Row = { id: "openai-codex", name: "Codex", h5: null, d7: null };
	try {
		const token = await tokenFor(ctx, "openai-codex");
		if (!token) throw new LoginError();
		const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
		if (cred.accountId) headers["ChatGPT-Account-Id"] = cred.accountId;
		const j = await getJson("https://chatgpt.com/backend-api/wham/usage", headers);
		const who = [j.account_id ?? cred.accountId, j.user_id].filter((x) => typeof x === "string" && x);
		if (who.length) row.account = accountKey(`openai-codex:${who.join(":")}`);
		// primary/secondary 중 어느 쪽이 5h인지 고정돼 있지 않으므로 구간 길이로 판별
		for (const w of [j.rate_limit?.primary_window, j.rate_limit?.secondary_window]) {
			if (!w || typeof w.used_percent !== "number") continue;
			// reset_at(절대 시각)이 있으면 그것을 씀. 조회 시각 + reset_after_seconds는 조회마다 몇 초씩 흔들림
			const resetAt = typeof w.reset_at === "number" ? w.reset_at * 1000 : Date.now() + (w.reset_after_seconds ?? 0) * 1000;
			const v = { pct: w.used_percent, resetAt };
			if ((w.limit_window_seconds ?? 0) <= 6 * 3600) row.h5 = v;
			else row.d7 = v;
		}
	} catch (e) {
		row.error = describeError(e);
		row.needsLogin = e instanceof LoginError;
	}
	return row;
}

// ── 렌더링 ──────────────────────────────────────────────────
const levelColor = (pct: number) => (pct >= 90 ? C.crit : pct >= 70 ? C.warn : C.ok);

/** 두 색을 섞음. t가 1이면 a, 0이면 b */
const mix = (a: string, b: string, t: number) => {
	const [x, y] = [a, b].map((h) => Number.parseInt(h.slice(1), 16));
	const ch = (shift: number) => Math.round(((x >> shift) & 255) * t + ((y >> shift) & 255) * (1 - t));
	return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, "0")}`;
};
/** 오늘 이전에 쓴 부분의 색: 같은 단계 색을 패널 배경 쪽으로 흐리게 */
const pastColor = (pct: number) => mix(levelColor(pct), C.panel, 0.45);

/** today를 주면 그 몫은 밝게, 앞쪽(오늘 이전)은 흐리게 칠함 */
function bar(pct: number, today?: number): string {
	const cells = (Math.max(0, Math.min(100, pct)) / 100) * BAR;
	// 0%가 아니면 최소 1칸은 채워서 '사용 중'임을 알 수 있게 함
	const full = pct > 0 ? Math.max(1, Math.round(cells)) : 0;
	// 오늘 쓴 양이 있으면 최소 1칸은 밝게
	const fresh = today === undefined ? full : today > 0 ? Math.min(full, Math.max(1, Math.round((today / 100) * BAR))) : 0;
	return (
		fg(pastColor(pct), "━".repeat(full - fresh)) + fg(levelColor(pct), "━".repeat(fresh)) + fg(C.trackBlock, "─".repeat(BAR - full))
	);
}

/** 예: "오늘 +12%p", 0시 무렵 표본이 없으면 "오늘 ≈+12%p" */
function todayText(t: Today): string {
	const v = t.pct >= 10 ? Math.round(t.pct) : Math.round(t.pct * 10) / 10;
	return `오늘 ${t.approx ? "≈" : ""}+${v}%p`;
}

function left(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "곧 리셋";
	const m = Math.floor(ms / 60_000);
	const d = Math.floor(m / 1440);
	const h = Math.floor((m % 1440) / 60);
	if (d > 0) return `${d}d${String(h).padStart(2, " ")}h`;
	if (h > 0) return `${h}h${String(m % 60).padStart(2, "0")}m`;
	return `${m}m`;
}

function ago(ts: number): string {
	const s = Math.floor((Date.now() - ts) / 1000);
	if (s < 60) return "방금";
	return `${Math.floor(s / 60)}분 전`;
}

// ── 소모 속도 ──────────────────────────────────────────────
// 계산은 trend.ts(창 평균 페이스와 최근 1/7 구간 속도 중 큰 값, 리셋 때 예상 사용률로 단계 구분)

/** 단계별 글자색. 빨강은 리셋 전에 확실히 바닥날 때, 주황은 빠듯할 때 */
const levelTint = (l: Level | undefined) => (l === "crit" ? C.crit : l === "warn" ? C.warn : C.dim);
const worstLevel = (r: Row): Level | undefined => {
	const ls = [r.h5?.trend?.level, r.d7?.trend?.level];
	return ls.includes("crit") ? "crit" : ls.includes("warn") ? "warn" : undefined;
};

/**
 * 소진 예상 시각을 짧게. 오늘 안이면 "19:01", 24시간 안이면 "9시간 뒤", 그 뒤는 "4일 3시간 뒤".
 * 예전의 "1일 8시"(날짜·시)는 길어서 좁은 화면에서 잘리고, 며칠 뒤인지 바로 알기 어려웠음.
 * 올림하면 안 됨: 4.1일을 "5일 내"로 쓰면 리셋(4d14h)보다 늦어 보여, 빨간색 경고와 어긋남. 리셋 표시와 비교할 수 있게 내림해 시간까지 적음
 */
function etaText(ts: number): string {
	const d = new Date(ts);
	const now = Date.now();
	if (d.toDateString() === new Date(now).toDateString())
		return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	const ms = Math.max(0, ts - now);
	const hours = Math.floor(ms / 3600_000);
	if (hours < 1) return `${Math.floor(ms / 60_000)}분 뒤`;
	if (hours < 24) return `${hours}시간 뒤`;
	return hours % 24 ? `${Math.floor(hours / 24)}일 ${hours % 24}시간 뒤` : `${hours / 24}일 뒤`;
}

/**
 * 예: "+16%/일 · 4일 3시간 뒤 소진"(빨강: 리셋 전에 바닥남), "+14%/일 · 리셋 때 ≈98%"(주황: 빠듯함),
 * "+9%/일 · 리셋 때 ≈70%"(여유). 리셋 때 예상 사용률은 리셋 시간과 따로 비교할 필요가 없어 더 읽기 쉬움
 */
function trendText(w: NonNullable<Win>): { text: string; short: string; level: Level } | undefined {
	const t = w.trend;
	if (!t || t.rate <= 0) return undefined;
	const value = t.rate >= 10 ? Math.round(t.rate) : Math.round(t.rate * 10) / 10;
	const rate = `+${value}%/${t.unit === "h" ? "h" : "일"}`;
	const outlook = t.level === "crit" && t.eta ? `${etaText(t.eta)} 소진` : `리셋 때 ≈${Math.round(Math.min(t.projected, 999))}%`;
	return { text: `${rate} · ${outlook}`, short: t.level === "ok" ? rate : `${rate} ${outlook}`, level: t.level };
}

// ── 원인 분석 화면 ──────────────────────────────────────────
const WHY_RANGES = [
	{ ms: 30 * 60_000, label: "최근 30분", arg: "30m" },
	{ ms: 3600_000, label: "최근 1시간", arg: "1h" },
	{ ms: 3 * 3600_000, label: "최근 3시간", arg: "3h" },
	{ ms: 5 * 3600_000, label: "최근 5시간", arg: "5h" },
	{ ms: 24 * 3600_000, label: "최근 24시간", arg: "24h" },
];

const hm = (ts: number, ref = ts) => {
	const d = new Date(ts);
	const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	// 기준 시각과 날짜가 다르면 날짜를 붙임(예: 24일 16:22)
	return d.toDateString() === new Date(ref).toDateString() ? time : `${d.getDate()}일 ${time}`;
};

/** 원인 분석·조치 효과 화면의 왼쪽 여백 */
const INDENT = "  ";
/** 왼쪽 제목 열(한글 폭을 고려해 너비 12칸에 맞춤). 여백까지 포함 */
const col = (label: string) => INDENT + fg(C.label, label + " ".repeat(Math.max(1, 12 - visibleWidth(label))));
/** 제목 열 아래로 이어지는 줄 */
const cont = () => col("");
/** 폭 기준 오른쪽·왼쪽 맞춤(한글이 섞여도 칸이 맞게) */
const padEnd = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));
const padStart = (s: string, n: number) => " ".repeat(Math.max(0, n - visibleWidth(s))) + s;
/** 화면 제목: 굵은 제목 뒤에 흐린 부제 */
const heading = (title: string, sub: string) => `${INDENT}${bold(fg(C.title, title))}   ${fg(C.label, sub)}`;
const dot = fg(C.dim, " · ");

/** 원인 분석 화면의 오늘 줄: 7d 창에서 오늘 오른 사용률과 로컬 0시부터 지금까지의 보고서 */
type WhyToday = { pct?: Today; report?: Report };

function whyLines(r: Report | undefined, rangeLabel: string, today?: WhyToday): string[] {
	if (!r) return ["", `${INDENT}${fg(C.crit, "이력 DB를 읽을 수 없습니다")}`];
	const out = ["", heading("사용량 원인 분석", `${r.name} · ${rangeLabel} · ${hm(r.from, r.to)}–${hm(r.to)}`), ""];
	const delta = r.delta === undefined ? fg(C.dim, `${r.window} 표본 없음`) : bold(`${r.window} +${Math.round(r.delta)}%p`);
	// 가격 정보가 없는 모델은 달러 대신 가중 토큰으로 표시
	const amount = (v: number) => (r.priced ? `$${v.toFixed(2)}` : `${kTokens(v)} 가중 토큰`);
	out.push(
		`${col("사용량")}${[delta, `${r.priced ? "비용 환산 " : ""}${amount(r.cost)}`, `${r.turns}턴`, `세션 ${r.activeSessions}개(최대 동시 ${r.peakConcurrency}개)`].join(dot)}`,
	);
	// 고른 기간과 상관없이 로컬 0시부터 지금까지의 수치를 함께 보여 줌
	if (today?.report || today?.pct) {
		const t = today.report;
		const pct = today.pct ? bold(`7d ${today.pct.approx ? "≈" : ""}+${Math.round(today.pct.pct)}%p`) : fg(C.dim, "7d 표본 없음");
		const parts = [pct];
		if (t) {
			const cost = t.priced ? `비용 환산 $${t.cost.toFixed(2)}` : `${kTokens(t.cost)} 가중 토큰`;
			parts.push(cost, `${t.turns}턴`, `세션 ${t.activeSessions}개`);
		}
		out.push(`${col("오늘")}${parts.join(dot)}`);
	}
	if (!r.turns && !r.causes.length) {
		out.push(`${cont()}${fg(C.dim, "이 기간에는 이 기기의 pi 기록이 없습니다")}`);
		return out;
	}
	// 원인은 이름·근거·조치를 줄마다 나눠, 한 줄에 몰려 잘리지 않게 함
	out.push("");
	const [main, ...others] = r.causes;
	if (main) {
		out.push(`${col("주원인")}${bold(fg(C.warn, main.label))}`);
		out.push(`${cont()}${main.evidence}`);
		out.push(`${col("조치")}${fg(C.ok, main.action)}`);
	} else out.push(`${col("주원인")}${fg(C.dim, "뚜렷한 원인 없음")}`);
	const rest = others.slice(0, 3);
	if (rest.length) out.push("");
	rest.forEach((c, i) => {
		out.push(`${i === 0 ? col("다른 요인") : cont()}${fg(C.warn, c.label)}${dot}${c.evidence}`);
		out.push(`${cont()}${fg(C.dim, "→ ")}${fg(C.ok, c.action)}`);
	});
	// 상위 세션은 열을 맞춘 표로
	const top = r.sessions.slice(0, 3);
	if (top.length) {
		out.push("");
		const nameW = Math.min(36, Math.max(...top.map((s) => visibleWidth(s.label))));
		const costW = Math.max(...top.map((s) => visibleWidth(amount(s.cost))));
		const turnW = Math.max(...top.map((s) => visibleWidth(`${s.turns}턴`)));
		top.forEach((s, i) => {
			const name = padEnd(truncateToWidth(s.label, nameW), nameW);
			const stats = fg(C.label, `${padStart(amount(s.cost), costW)}   ${padStart(`${s.turns}턴`, turnW)}   평균 ${kTokens(s.avgCtx)}`);
			const mine = s.current ? fg(C.ok, "   ← 이 세션") : "";
			out.push(`${i === 0 ? col("상위 세션") : cont()}${name}   ${stats}${mine}`);
		});
	}
	out.push("");
	const sp = r.split;
	out.push(
		`${col("비용 구성")}${[`캐시 읽기 ${percent(sp.cacheRead)}`, `캐시 쓰기 ${percent(sp.cacheWrite)}`, `출력 ${percent(sp.output)}`, `입력 ${percent(sp.input)}`].join(dot)}`,
	);
	out.push(
		`${col("컨텍스트")}${[`평균 ${kTokens(r.avgCtx)}`, `최대 ${kTokens(r.maxCtx)}`, `분당 ${r.turnsPerMin.toFixed(1)}턴`, `턴당 출력 ${r.medianOutput}토큰(중앙값)`].join(dot)}`,
	);
	if (r.models.length) out.push(`${col("모델")}${r.models.slice(0, 3).map(([m, s]) => `${m} ${percent(s)}`).join(dot)}`);
	if (r.tools.length) out.push(`${col("도구")}${r.tools.slice(0, 5).map(([t, n]) => `${t} ${n}`).join(dot)}`);
	return out;
}

/** 화면 맨 아래 단축키 안내(본문과 한 줄 띄움) */
const keyHint = (text: string) => ["", `${INDENT}${fg(C.dim, text)}`];

// ── 조치 효과 화면 ──────────────────────────────────────────
const MARK_RANGES = [
	{ ms: 30 * 60_000, arg: "30m" },
	{ ms: 3600_000, arg: "1h" },
	{ ms: 2 * 3600_000, arg: "2h" },
	{ ms: 3 * 3600_000, arg: "3h" },
];

const verdictColor = (k: VerdictKind) =>
	k === "improved" ? C.ok : k === "worse" || k === "recurred" ? C.crit : k === "same" ? C.warn : C.dim;

type Evaluation = { before: Metrics; after: Metrics; verdict: Verdict };

function effectViewLines(m: Mark, ev: Evaluation | undefined, now: number): string[] {
	const out = ["", heading("조치 효과", `${m.name}${m.memo ? ` · ${m.memo}` : ""}`), ""];
	if (!ev) {
		out.push(`${INDENT}${fg(C.crit, "이력 DB를 읽을 수 없습니다")}`);
		return out;
	}
	const { before: b, after: a, verdict: v } = ev;
	const total = Math.round((m.until - m.at) / 60_000);
	const done = Math.round((Math.min(now, m.until) - m.at) / 60_000);
	out.push(`${col("판정")}${bold(fg(verdictColor(v.kind), VERDICT_LABEL[v.kind]))}   ${v.summary}`);
	out.push("");
	out.push(
		`${col("조치 후")}${hm(m.at, now)}–${hm(m.until, now)}${dot}관찰 ${done}/${total}분${now < m.until ? fg(C.dim, ` (${left(m.until - now)} 남음)`) : ""}`,
	);
	out.push(`${col("조치 전")}${hm(b.from, now)}–${hm(b.to, now)}${dot}${fg(C.label, m.fromIncident ? "최근 급증 구간" : "조치 직전 1시간")}`);
	if (m.focus) out.push(`${col("문제 세션")}${m.focus.label}${fg(C.dim, "  (조치 전 비용이 가장 큰 세션)")}`);
	const amount = (x: number) => (a.priced ? `$${x.toFixed(2)}` : kTokens(x));
	const rate = (x?: number) => (x === undefined ? "–" : `+${x >= 10 ? Math.round(x) : x.toFixed(1)}%p/h`);
	const unit = a.priced ? "/h" : " 가중/h";
	const causes = (x: Metrics) => x.causes.map((c) => c.label).join(", ") || "없음";
	const rows: [string, string, string][] = [
		[`${m.window} 사용률`, rate(b.risePerH), rate(a.risePerH)],
		["비용", `${amount(b.costPerH)}${unit}`, `${amount(a.costPerH)}${unit}`],
	];
	if (m.focus) rows.push(["문제 세션", `${amount(b.focusCostPerH)}${unit}`, `${amount(a.focusCostPerH)}${unit} · ${a.focusTurns}턴`]);
	rows.push(
		["분당 턴", b.turnsPerMin.toFixed(1), a.turnsPerMin.toFixed(1)],
		["컨텍스트", `평균 ${kTokens(b.avgCtx)}`, `평균 ${kTokens(a.avgCtx)}`],
		["최대 동시", `${b.peakConcurrency}개`, `${a.peakConcurrency}개`],
	);
	// 조치 전 열의 폭을 값에 맞춰, 머리글과 화살표가 같은 칸에 오게 함
	const beforeW = Math.min(28, Math.max(visibleWidth("조치 전"), ...rows.map(([, x]) => visibleWidth(x))));
	out.push("");
	out.push(`${cont()}${fg(C.dim, `${padEnd("조치 전", beforeW)}    조치 후`)}`);
	for (const [label, x, y] of rows) out.push(`${col(label)}${fg(C.label, padEnd(x, beforeW))}${fg(C.dim, "  → ")}${y}`);
	// 원인 목록은 길어서 표에 넣으면 열이 벌어지므로 전후를 두 줄로 나눔
	out.push("");
	out.push(`${col("원인")}${fg(C.dim, "조치 전  ")}${fg(C.label, causes(b))}`);
	out.push(`${cont()}${fg(C.dim, "조치 후  ")}${causes(a)}`);
	if (v.notes.length) out.push("");
	v.notes.forEach((n, i) => out.push(`${i === 0 ? col("참고") : cont()}${fg(C.label, n)}`));
	return out;
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");


/**
 * 편집창 아래 사용량 줄의 내용. detail에 따라 길이를 줄임
 * - full: 사용률에 속도, 전망(빨강·주황일 때), 급증 원인까지. 예: "Claude 5h 42% · +22%/h 19:01 소진 · 큰 컨텍스트 반복  │  Codex 7d 77%"
 * - compact: 사용률만. 리셋 전에 바닥날 속도이거나 급증 중이면 빨강, 빠듯하면 주황으로 사용률을 칠함
 * - tiny: compact에서 구간 표시(5h/7d)까지 뺌
 */
type Detail = "full" | "compact" | "tiny";
function statusText(rows: Row[], detail: Detail): string {
	const parts = rows.map((r) => {
		const name = bold(fg(C.name, r.name));
		if (r.error) return `${name} ${fg(r.needsLogin ? C.warn : C.crit, r.needsLogin ? "로그인 필요" : "조회 실패")}`;
		const [label, w] = r.h5 ? (["5h", r.h5] as const) : (["7d", r.d7] as const);
		if (!w) return `${name} ${fg(C.dim, "기록 없음")}`;
		// 짧은 표시에서는 사용률 색으로만 알림: 급증 중이거나 리셋 전에 바닥날 속도면 빨강, 빠듯하면 주황
		const level = r.cause ? "crit" : worstLevel(r);
		const pct = `${Math.round(w.pct)}%`;
		const head = detail === "tiny" ? name : `${name} ${fg(C.label, label)}`;
		if (detail !== "full") return `${head} ${bold(fg(level ? levelTint(level) : levelColor(w.pct), pct))}`;
		// 사용률 뒤의 속도·원인·효과는 흐린 가운뎃점으로 나눠, 한 덩어리로 붙어 읽히지 않게 함
		const bits = [`${head} ${bold(fg(levelColor(w.pct), pct))}`];
		const t = trendText(w);
		if (t) bits.push(fg(levelTint(t.level), t.short));
		if (r.cause) bits.push(fg(C.warn, r.cause));
		else if (r.resolved) bits.push(fg(C.dim, `급증 멈춤 ${hm(r.resolved.at)}`));
		if (r.effect) bits.push(fg(r.effect.color, r.effect.short));
		return bits.join(fg(C.dim, " · "));
	});
	// 계정 사이는 세로선과 넓은 간격으로 나눔. 가장 좁은 tiny에서만 간격을 줄임
	return parts.join(fg(C.dim, detail === "tiny" ? " │ " : "  │  "));
}

/**
 * 너비에 맞는 가장 자세한 표시를 고름. 좁은 화면(100칸 미만)에서는 긴 경고 대신 색으로만 알림.
 * screen은 화면 전체 폭. 오른쪽 여백을 뺀 width로 판단하면 정확히 100칸에서 짧은 표시가 됨
 */
function statusLine(rows: Row[], width: number, screen = width): string | undefined {
	if (!rows.length || width <= 0) return undefined;
	const details: Detail[] = screen >= 100 ? ["full", "compact", "tiny"] : ["compact", "tiny"];
	for (const d of details) {
		const text = statusText(rows, d);
		if (visibleWidth(text) <= width) return text;
	}
	return truncateToWidth(statusText(rows, "tiny"), width);
}

type Position = { offsetX: number; offsetY: number };
type AgyView = { fetchedAt?: number; error?: string; groups: { label: string; window: string; w: NonNullable<Win> }[] };

/** 조회 시각을 "방금", "12분 전", "3시간 전", "2일 전"으로 */
function agoLong(ts: number): string {
	const m = Math.floor((Date.now() - ts) / 60_000);
	if (m < 1) return "방금";
	if (m < 60) return `${m}분 전`;
	if (m < 1440) return `${Math.floor(m / 60)}시간 전`;
	return `${Math.floor(m / 1440)}일 전`;
}

/** 창 길이를 막대 앞 표시로(예: 7d, 5h) */
const windowLabel = (ms: number) => (ms >= 86_400_000 ? `${Math.round(ms / 86_400_000)}d` : `${Math.round(ms / 3600_000)}h`);

/** quota-panel.json의 다른 설정을 지우지 않고 일부만 바꿈(위치와 agy 표시 여부가 같은 파일에 있음) */
function writeSettings(patch: Record<string, unknown>) {
	let cur: Record<string, unknown> = {};
	try {
		cur = JSON.parse(readFileSync(positionFile, "utf8")) ?? {};
	} catch {}
	try {
		writeFileSync(positionFile, `${JSON.stringify({ ...cur, ...patch })}\n`);
	} catch {}
}

/** agy 사용량 표시. 브리지가 감지되면 기본으로 표시하고, /quota agy off로 끈 경우에만 false */
function readAgyEnabled(): boolean {
	try {
		return JSON.parse(readFileSync(positionFile, "utf8"))?.agy !== false;
	} catch {
		return true;
	}
}

function readPosition(): Position {
	try {
		const p = JSON.parse(readFileSync(positionFile, "utf8"));
		const x = Number(p.offsetX);
		const y = Number(p.offsetY);
		return { offsetX: Number.isFinite(x) ? Math.min(0, x) : 0, offsetY: Number.isFinite(y) ? Math.max(0, y) : 0 };
	} catch {
		return { offsetX: 0, offsetY: 0 };
	}
}

class QuotaPanel {
	rows: Row[] = [];
	loading = true;
	updatedAt = 0;
	/** 마우스로 끄는 중이거나 키보드 이동 모드 */
	moving = false;
	/** 클릭하면 로그인을 시작하는 줄 → 대상 계정(null이면 계정 선택) */
	loginLines = new Map<number, Row | null>();
	/** 클릭하면 원인 분석을 여는 줄 → 대상 계정 */
	whyLines = new Map<number, Row>();
	/** 클릭하면 조치 효과 화면을 여는 줄 → 대상 계정 */
	effectLines = new Map<number, Row>();
	/** pi-acp-bridge가 사용량을 알려 주었고 agy 표시를 끄지 않았을 때만 채움 */
	agy: AgyView | undefined;

	invalidate() {}

	render(_width: number): string[] {
		const inner = WIDTH - 2 - PAD * 2;
		const pad = " ".repeat(PAD);
		const line = (content: string) => {
			const t = truncateToWidth(content, inner);
			return `${BG}${fg(C.border, "│")}${pad}${t}${" ".repeat(Math.max(0, inner - visibleWidth(t)))}${pad}${fg(C.border, "│")}${BG_OFF}`;
		};
		// 소모 속도 줄은 막대 시작 위치에 맞춤(구간 표시 2칸 + 간격 2칸)
		const sub = " ".repeat(4);

		const status = this.loading ? fg(C.dim, " 갱신 중… ") : this.updatedAt ? fg(C.dim, ` ${ago(this.updatedAt)} 갱신 `) : "";
		const title = ` ${bold(fg(this.moving ? C.ok : C.title, "사용 한도"))} `;
		const topFill = WIDTH - 2 - visibleWidth(title) - visibleWidth(status) - 2;
		const out = [
			`${BG}${fg(C.border, "╭─")}${title}${fg(C.border, "─".repeat(Math.max(1, topFill)))}${status}${fg(C.border, "─╮")}${BG_OFF}`,
		];

		this.loginLines.clear();
		this.whyLines.clear();
		this.effectLines.clear();
		out.push(line("")); // 위쪽 여백
		if (!this.rows.length) {
			out.push(line(fg(C.dim, this.loading ? "불러오는 중…" : "로그인된 계정이 없습니다")));
			if (!this.loading) {
				this.loginLines.set(out.length, null);
				out.push(line(fg(C.dim, "/quota login 으로 로그인")));
			}
		}

		const win = (label: string, w: NonNullable<Win>) => {
				const head = `${fg(C.label, label)}  ${bar(w.pct, w.today?.pct)}  ${bold(fg(levelColor(w.pct), `${Math.round(w.pct)}%`.padStart(4)))}`;
				// 리셋까지 남은 시간은 오른쪽 끝에 맞춤("곧 리셋"처럼 한글이 섞여도 폭으로 계산)
				const until = left(w.resetAt - Date.now());
				const reset = fg(C.dim, `↻ ${" ".repeat(Math.max(0, 5 - visibleWidth(until)))}${until}`);
				// 보통은 2칸 이상 띄워지고, "곧 리셋"처럼 긴 값일 때만 1칸으로 줄어 테두리 안에 들어감
				return line(`${head}${" ".repeat(Math.max(1, inner - visibleWidth(head) - visibleWidth(reset)))}${reset}`);
		};
		/** 구간마다 막대와 그 아래 오늘 사용량·소모 속도 줄. title을 주면 막대 위에 그 이름을 한 줄로 적음 */
		const windows = (wins: { label: string; w: NonNullable<Win>; title?: string }[]) => {
			let spaced = false;
			for (const { label, w, title } of wins) {
				// 오늘 사용량·소모 속도 줄이 붙은 구간 뒤에는 한 줄 띄워, 그 줄이 다음 구간에 딸린 것처럼 보이지 않게 함
				if (spaced) out.push(line(""));
				if (title) out.push(line(fg(C.label, title)));
				out.push(win(label, w));
				// 오늘 쓴 양은 막대의 밝은 부분과 같은 색으로 적어, 막대에서 어느 몫인지 알 수 있게 함
				if (w.today) out.push(line(`${sub}${fg(levelColor(w.pct), todayText(w.today))}`));
				// 소모 속도가 있을 때만 한 줄 더 표시. 리셋 전에 다 쓸 속도면 빨간색
				const t = trendText(w);
				if (t) out.push(line(`${sub}${fg(levelTint(t.level), t.text)}`));
				spaced = !!t || !!w.today || !!title;
			}
		};

		this.rows.forEach((r, i) => {
			if (i > 0) out.push(line(""));
			// 계정 이름은 따로 한 줄에 두고, 그 아래에 구간별 막대를 둠
			out.push(line(bold(fg(C.name, r.name))));
			if (r.error) {
				if (r.needsLogin) this.loginLines.set(out.length, r);
				out.push(line(fg(r.needsLogin ? C.warn : C.crit, r.error)));
				return;
			}
			// 값이 없는 구간(예: 5h 구간이 아직 시작되지 않음)은 숨김
			const wins: { label: string; w: NonNullable<Win> }[] = [];
			if (r.h5) wins.push({ label: "5h", w: r.h5 });
			if (r.d7) wins.push({ label: "7d", w: r.d7 });
			if (!wins.length) out.push(line(fg(C.dim, "사용 기록 없음")));
			windows(wins);
			// 급증 원인과 조치 효과는 막대와 한 줄 띄워 따로 묶음
			const notes: [string, Map<number, Row>][] = [];
			if (r.cause) notes.push([fg(C.warn, `원인 · ${r.cause}`), this.whyLines]);
			// 급증이 멈춘 뒤에도 무엇이 있었는지는 남기되, 지금 상태와 헷갈리지 않게 흐린 색으로
			else if (r.resolved) notes.push([fg(C.dim, `급증 멈춤 ${hm(r.resolved.at)} · ${r.resolved.label}`), this.whyLines]);
			if (r.effect) notes.push([fg(r.effect.color, r.effect.text), this.effectLines]);
			if (notes.length) out.push(line(""));
			for (const [text, map] of notes) {
				map.set(out.length, r);
				out.push(line(text));
			}
		});

		// agy(Antigravity CLI): pi-acp-bridge가 알려 준 마지막 조회 값. 모델 그룹마다 이름 줄과 막대를 둠
		const agy = this.agy;
		if (agy) {
			if (this.rows.length || !this.loading) out.push(line(""));
			const age = agy.fetchedAt ? fg(C.dim, agoLong(agy.fetchedAt)) : "";
			const name = bold(fg(C.name, "Antigravity"));
			out.push(line(`${name}${" ".repeat(Math.max(1, inner - visibleWidth(name) - visibleWidth(age)))}${age}`));
			windows(agy.groups.map((g) => ({ label: g.window, w: g.w, title: g.label })));
			if (agy.error) out.push(line(fg(C.dim, `마지막 조회 실패 · ${agy.error}`)));
		}

		out.push(line("")); // 아래쪽 여백
		out.push(`${BG}${fg(C.border, `╰${"─".repeat(WIDTH - 2)}╯`)}${BG_OFF}`);
		return out;
	}
}

// ── 확장 ────────────────────────────────────────────────────
const VERBS = [
	{ value: "on", description: "패널 표시" },
	{ value: "off", description: "패널 숨김" },
	{ value: "refresh", description: "지금 갱신" },
	{ value: "move", description: "키보드로 위치 이동 (방향키, enter 저장)" },
	{ value: "reset", description: "기본 위치(오른쪽 위)로 되돌림" },
	{ value: "login", description: "계정 로그인 (/login 명령을 입력창에 채움)" },
	{ value: "agy", description: "Antigravity(agy) 사용량 표시 켜기·끄기 (on|off, pi-acp-bridge 필요)" },
	{ value: "why", description: "사용량 급증 원인 분석 (계정, 기간: 30m|1h|3h|5h|24h)" },
	{ value: "mark", description: "조치한 시각을 기록하고 효과 측정 시작 (계정, 기간: 30m|1h|2h|3h, 메모)" },
	{ value: "check", description: "조치 전후 비교와 판정 (계정)" },
];
const STATUS_KEY = "quota-panel";
const MOVE_ARGS = ["left", "right", "up", "down", "top-left", "top-right", "bottom-left", "bottom-right"];

export default function (pi: ExtensionAPI) {
	// 세션이 읽어 둔 코드가 체크아웃보다 오래되면 /reload가 필요하다고 입력창 위에 알림(pi-team의 updates.ts 사본)
	watchUpdates(pi, "pi-quota-panel");
	const panel = new QuotaPanel();
	// showOverlay는 이 객체를 참조로 보관하고 매 프레임 다시 읽으므로, offset을 바꾸면 바로 위치가 바뀜
	const options: OverlayOptions = {
		anchor: "top-right",
		width: WIDTH,
		margin: { top: MARGIN_TOP, right: MARGIN_RIGHT },
		nonCapturing: true,
		// 사용량 줄을 눌러 여는 경우가 있으므로 좁은 화면(휴대폰 등)에서도 패널이 들어가기만 하면 띄움
		visible: (w) => w >= WIDTH + MARGIN_RIGHT + 1,
		...readPosition(),
	};
	const savePosition = () => {
		writeSettings({ offsetX: options.offsetX ?? 0, offsetY: options.offsetY ?? 0 });
	};
	let drag: { x: number; y: number; ox: number; oy: number } | undefined;
	let tui: TUI | undefined;
	let lastCtx: ExtensionContext | undefined;
	let handle: OverlayHandle | undefined;
	let close: (() => void) | undefined;
	let rerender: (() => void) | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let tick: ReturnType<typeof setInterval> | undefined;
	let authWatch: ReturnType<typeof setInterval> | undefined;
	let authStamp = "";
	let refreshing: Promise<void> | undefined;
	let ingestTimer: ReturnType<typeof setInterval> | undefined;
	let ingestKick: ReturnType<typeof setTimeout> | undefined;
	let visible = false;
	/** 수집 타이머가 돌고 있는지. 패널 표시와는 별개로 TUI 세션이 시작되면 켜짐 */
	let collecting = false;
	/** 세션 전환(/new, /resume 등) 뒤에도 패널을 다시 띄우기 위해 직전 표시 상태를 기억 */
	let wasVisible = false;
	// undefined: 아직 열지 않음, null: node:sqlite를 쓸 수 없어 이력 없이 동작
	let store: Store | null | undefined;
	const getStore = () => {
		if (store === undefined) store = openStore() ?? null;
		return store ?? undefined;
	};
	// DB 오류(잠금 대기 초과 등)로 pi가 멈추거나 죽지 않도록 모든 저장소 호출을 감쌈
	const withStore = <T>(fn: (s: Store) => T): T | undefined => {
		const s = getStore();
		if (!s) return undefined;
		try {
			return fn(s);
		} catch {
			return undefined;
		}
	};

	// ── 위치 ──
	// 화면 밖으로 쌓인 offset이 없도록 직접 범위를 제한(되돌아올 때 헛도는 구간 방지)
	const placeAt = (x: number, y: number) => {
		const cols = tui?.terminal.columns ?? process.stdout.columns ?? 120;
		const rows = tui?.terminal.rows ?? process.stdout.rows ?? 40;
		const maxLeft = Math.max(0, cols - MARGIN_RIGHT - WIDTH);
		// 높이는 내용(계정 수·오류)에 따라 달라지므로 지금 내용으로 다시 셈
		const maxDown = Math.max(0, rows - MARGIN_TOP - panel.render(WIDTH).length);
		options.offsetX = Math.min(0, Math.max(-maxLeft, Math.round(x)));
		options.offsetY = Math.min(maxDown, Math.max(0, Math.round(y)));
		rerender?.();
	};
	const moveBy = (dx: number, dy: number) => placeAt((options.offsetX ?? 0) + dx, (options.offsetY ?? 0) + dy);

	// ── 원인 진단 ──
	/** 이 pi 세션의 기록 파일(turns.session_file과 같은 형식). 상위 세션에서 '이 세션'을 표시하고 알림 대상을 고를 때 씀 */
	const currentSession = (ctx = lastCtx) => {
		try {
			const file = ctx?.sessionManager.getSessionFile();
			return file ? relative(sessionsDir, file) : undefined;
		} catch {
			return undefined;
		}
	};

	/**
	 * 지금 로그인한 계정(해시). 표본·턴·급증·조치 효과는 계정마다 따로 다룸. 같은 기기에서 다른 계정으로
	 * 로그인하면 사용률이 이어지지 않아, 섞이면 속도와 급증이 엉뚱하게 계산됨. 모르면 null(계정을 모르는 표본만 씀)
	 */
	const acctOf = (id: ProviderId): string | null =>
		(lastStatus ?? withStore((s) => s.getMeta<Status>("status")))?.rows.find((r) => r.id === id)?.account ?? null;
	/** meta 키에 붙일 계정 꼬리표 */
	const keyOf = (id: ProviderId) => `${id}:${acctOf(id) ?? "-"}`;

	/**
	 * 사용률을 볼 구간. 최근 5시간에 5h 표본이 있으면 5h, 없으면(7d만 있는 요금제이거나 5h 구간이 시작되지 않음) 7d.
	 * 5h만 보던 때는 7d만 있는 계정에서 급증을 잡지 못하고, 24시간 속도로 정한 '소진 예상'만 원인 표시를 띄웠음
	 */
	const windowOf = (id: ProviderId, at = Date.now()): WindowKey =>
		withStore((s) => (s.samples(id, "5h", at - 5 * 3600_000, acctOf(id)).length ? "5h" : "7d")) ?? "5h";

	const buildReport = (id: ProviderId, from: number, to: number): Report | undefined =>
		withStore((s) => {
			const window = windowOf(id, to);
			return analyze({
				provider: id,
				name: PROVIDERS.find((p) => p.id === id)?.name ?? id,
				from,
				to,
				turns: s.turnsBetween(from, to, id, acctOf(id) ?? undefined),
				samples: s.samples(id, window, from, acctOf(id)).filter((x) => x.at <= to),
				window,
				currentSession: currentSession(),
			});
		});

	// ── 급증 구간과 조치 효과 ──
	/** 마지막으로 급증이 보인 구간. 여러 pi 프로세스가 같이 쓰도록 meta에 둠 */
	type Incident = { start: number; lastSeen: number; label: string };
	/** 이만큼 쉬었다 다시 급증하면 새 급증으로 봄 */
	const INCIDENT_GAP = 30 * 60_000;
	/** 멈춘 급증과 끝난 측정 결과를 패널에 남겨 두는 시간 */
	const RECENT = 3 * 3600_000;
	const incidentOf = (id: ProviderId) => withStore((s) => s.getMeta<Incident>(`incident:${keyOf(id)}`) ?? undefined);
	const markOf = (id: ProviderId) => withStore((s) => s.getMeta<Mark | null>(`mark:${keyOf(id)}`) ?? undefined);

	/**
	 * 조치 전후를 다시 계산함. 두 구간을 같은 단위(달러 또는 가중 토큰)로 맞추려고
	 * 가격 정보 여부는 두 구간을 합친 턴으로 정함
	 */
	const evaluate = (m: Mark, now: number): Evaluation | undefined =>
		withStore((s) => {
			const id = m.provider;
			const to = Math.max(m.at, Math.min(now, m.until));
			const account = m.account ?? undefined;
			const priced = isPriced(s.turnsBetween(m.baseline.from, to, id, account));
			const metrics = (from: number, upto: number) =>
				measure({
					provider: id,
					name: m.name,
					from,
					to: upto,
					turns: s.turnsBetween(from, upto, id, account),
					samples: s.samples(id, m.window, from, m.account ?? null),
					priced,
					focusKey: m.focus?.key,
					window: m.window,
				});
			const before = metrics(m.baseline.from, m.baseline.to);
			const after = metrics(m.at, to);
			return { before, after, verdict: judge({ at: m.at, focus: m.focus, baseline: before, window: m.window }, after, now) };
		});

	/**
	 * 조치한 시각을 기록하고 측정을 시작함. 조치 전 구간은 3시간 안에 급증이 있었으면 그 급증 구간(앞 15분 포함, 최소 30분),
	 * 없으면 조치 직전 1시간. 문제 세션은 조치 전 구간에서 비용이 가장 큰 세션
	 */
	const startMark = (ctx: ExtensionContext, id: ProviderId, ms: number, memo?: string): Mark | undefined => {
		ingest(true);
		const now = Date.now();
		const inc = incidentOf(id);
		const window = windowOf(id, now);
		let from = now - 3600_000;
		let to = now;
		const fromIncident = !!inc && now - inc.lastSeen < RECENT;
		if (fromIncident) {
			to = Math.min(now, inc.lastSeen);
			from = Math.max(to - RECENT, Math.min(inc.start - SURGE[window].span, to - 30 * 60_000));
		}
		const name = PROVIDERS.find((p) => p.id === id)?.name ?? id;
		const top = buildReport(id, from, to)?.sessions[0];
		const draft: Mark = {
			provider: id,
			name,
			at: now,
			until: now + ms,
			memo: memo || undefined,
			createdIn: currentSession(ctx),
			account: acctOf(id),
			window,
			fromIncident,
			focus: top && top.cost > 0 ? { key: top.key, label: top.label } : undefined,
			// 조치 전 값은 판정할 때 다시 계산하므로 여기서는 구간이 중요함
			baseline: { from, to } as Metrics,
		};
		const ev = evaluate(draft, now);
		if (!ev) return undefined;
		const mark: Mark = { ...draft, baseline: ev.before };
		const ok = withStore((s) => {
			s.setMeta(`mark:${keyOf(id)}`, mark);
			return true;
		});
		if (!ok) return undefined;
		if (lastStatus) apply(lastStatus);
		return mark;
	};

	/**
	 * 측정이 끝난 표시를 한 번만 판정하고 알림. 표시를 만든 세션이 먼저 맡고, 그 세션이 3분 안에 처리하지 않으면(종료됨 등)
	 * 다른 TUI 세션이 맡음. 수집이 끝 시각까지 따라오지 않았으면 기다림
	 */
	const settleMarks = (now: number) => {
		const ingestedAt = withStore((s) => s.getMeta<number>("ingested_at")) ?? 0;
		for (const p of PROVIDERS) {
			const m = markOf(p.id);
			if (!m || m.result || now < m.until || ingestedAt < m.until) continue;
			if (m.createdIn !== currentSession() && now < m.until + 3 * 60_000) continue;
			const settled = withStore((s) => {
				if (!s.tryLease(`mark:${keyOf(p.id)}`, 60_000)) return undefined;
				try {
					const fresh = s.getMeta<Mark | null>(`mark:${keyOf(p.id)}`);
					if (!fresh || fresh.result || fresh.at !== m.at) return undefined;
					const ev = evaluate(fresh, now);
					if (!ev) return undefined;
					const done: Mark = { ...fresh, baseline: ev.before, result: { after: ev.after, verdict: ev.verdict, at: now } };
					s.setMeta(`mark:${keyOf(p.id)}`, done);
					return done;
				} finally {
					s.release(`mark:${keyOf(p.id)}`);
				}
			});
			if (!settled?.result) continue;
			if (lastStatus) apply(lastStatus);
			if (!lastCtx?.hasUI) continue;
			const v = settled.result.verdict;
			lastCtx.ui.notify(
				`${settled.name} 조치 효과${settled.memo ? `(${settled.memo})` : ""}: ${VERDICT_LABEL[v.kind]} — ${v.summary}. 자세한 내용은 /quota check`,
				v.kind === "improved" ? "info" : "warning",
			);
		}
	};

	/** 패널과 사용량 줄에 보일 측정 상태. 끝난 결과는 RECENT 동안 남김 */
	const effectOf = (id: ProviderId, now: number): Row["effect"] => {
		const m = markOf(id);
		if (!m) return undefined;
		if (!m.result) {
			if (now < m.until) return { text: `조치 효과 측정 중 · ${left(m.until - now)} 남음`, short: "측정 중", color: C.dim };
			return now - m.until < RECENT ? { text: "조치 효과 계산 중", short: "측정 끝", color: C.dim } : undefined;
		}
		if (now - m.until >= RECENT) return undefined;
		const v = m.result.verdict;
		const pct = v.ratio !== undefined && v.kind !== "unknown" ? ` ${signedPct(v.ratio)}` : "";
		const label = `${VERDICT_LABEL[v.kind]}${pct}`;
		return { text: `조치 효과: ${label}`, short: `조치 ${label}`, color: verdictColor(v.kind) };
	};

	/** 계정을 고르지 않았을 때: 지금 급증 중인 계정, 최근 급증이 있었던 계정, 최근 1시간 비용이 가장 큰 계정 순 */
	const likelyProvider = (): ProviderId => {
		const now = Date.now();
		const busy = panel.rows.find((r) => r.cause);
		if (busy) return busy.id;
		const recent = PROVIDERS.map((p) => ({ p: p.id, at: incidentOf(p.id)?.lastSeen ?? 0 }))
			.filter((x) => now - x.at < RECENT)
			.sort((a, b) => b.at - a.at)[0];
		if (recent) return recent.p;
		return PROVIDERS.map((p) => ({ p: p.id, cost: buildReport(p.id, now - 3600_000, now)?.cost ?? 0 })).sort(
			(a, b) => b.cost - a.cost,
		)[0].p;
	};

	// 같은 계정의 알림은 프로세스마다 30분에 한 번만
	const alertedAt = new Map<ProviderId, number>();

	/**
	 * 급증(최근 15분에 5h 사용률 +5%p 이상, 5h가 없으면 최근 1시간에 7d 사용률 +3%p 이상)이 이어지는 동안만 최근 1시간을 진단해 패널에 원인을 표시하고,
	 * 급증 구간(시작·마지막 시각과 원인)을 meta에 남김. 급증이 멈추면 원인 대신 '급증 멈춤'을 흐린 색으로 보여 줌.
	 * 리셋 전에 소진될 속도는 사용률을 빨간색으로 칠하기만 하고 원인을 붙이지 않음(조치 뒤에도 지난 패턴이 계속 남아 보이던 문제).
	 * 알림은 이 세션이 그 구간 비용의 20% 이상을 차지할 때만 띄움. 모든 pi가 동시에 알리지 않고, 원인을 만든 세션에서만 알림
	 */
	const diagnose = (row: Row, now: number) => {
		if (row.error) return;
		const window: WindowKey = row.h5 ? "5h" : "7d";
		const { rise, span } = SURGE[window];
		const recent = withStore((s) => s.samples(row.id, window, now - span, row.account ?? null)) ?? [];
		const surge = (riseOf(recent) ?? 0) >= rise;
		if (!surge) {
			const inc = incidentOf(row.id);
			if (inc && now - inc.lastSeen < RECENT) row.resolved = { at: inc.lastSeen, label: inc.label };
			return;
		}
		// 처음 수집 중이거나 수집이 멈춘 상태에서 진단하면 일부 기록만 보고 원인을 잘못 짚으므로 건너뜀
		const ingestedAt = withStore((s) => s.getMeta<number>("ingested_at")) ?? 0;
		if (now - ingestedAt > 3 * 60_000) return;
		const report = buildReport(row.id, now - 3600_000, now);
		if (!report) return;
		const cause = report.causes[0];
		const label = cause?.label ?? "뚜렷한 원인 없음";
		row.cause = label;
		// 잠깐 멈춘 뒤 다시 오르면 같은 급증으로 보고 시작 시각을 유지함
		withStore((s) => {
			const key = `incident:${row.id}:${row.account ?? "-"}`;
			const prev = s.getMeta<Incident>(key);
			const start = prev && now - prev.lastSeen < INCIDENT_GAP ? prev.start : now;
			s.setMeta(key, { start, lastSeen: now, label } satisfies Incident);
		});

		const mine = report.sessions.find((s) => s.current);
		if (!cause || !mine || !lastCtx?.hasUI || report.cost <= 0 || mine.cost / report.cost < 0.2) return;
		if (now - (alertedAt.get(row.id) ?? 0) < 30 * 60_000) return;
		alertedAt.set(row.id, now);
		lastCtx.ui.notify(
			`${row.name} 사용량 급증: ${cause.label}. 이 세션이 최근 1시간 비용의 ${percent(mine.cost / report.cost)}를 차지합니다. ${cause.action}. 자세한 내용은 /quota why`,
			"warning",
		);
	};

	// ── 조회 ──
	// 조회 결과를 패널에 반영하고, 저장된 표본으로 소모 속도와 원인을 붙임
	let lastStatus: Status | undefined;

	// ── agy(Antigravity CLI) ──
	let agyEnabled = readAgyEnabled();
	/** 마지막으로 읽은 브리지 상태. /quota agy 명령이 감지 여부를 알리는 데 씀 */
	let agyStatus: AgyStatus | undefined;
	/**
	 * pi-acp-bridge에 hello를 보내 마지막 조회 값을 읽고 패널에 붙임. 브리지는 첫 await 전에 reply를 채우므로
	 * 동기로 읽힘. 확장을 불러오는 중에는 보내지 않음(apply는 session_start 뒤에만 불림).
	 * 표본은 조회 시각을 키로 넣으므로 여러 프로세스가 같은 값을 읽어도 한 번만 저장됨
	 */
	const updateAgy = (now: number) => {
		let status: AgyStatus;
		try {
			const msg: { version: 1; reply?: unknown } = { version: 1 };
			pi.events.emit(HELLO_EVENT, msg);
			status = parseHello(msg.reply);
		} catch {
			status = parseHello(undefined);
		}
		agyStatus = status;
		// 브리지가 아직 사용량을 알려 주지 않았으면 구역을 통째로 숨김(빈 구역에 "기록 없음"만 띄우지 않음)
		if (!status.detected || !agyEnabled || !status.groups.length) {
			panel.agy = undefined;
			return;
		}
		const account = status.account ?? null;
		panel.agy = {
			fetchedAt: status.fetchedAt,
			error: status.error,
			groups: status.groups.map((g) => {
				const w: NonNullable<Win> = { pct: g.pct, resetAt: g.resetAt };
				// 소모 속도와 오늘 사용량은 Claude·Codex의 7d와 같은 계산을 씀. 주간 창이 아니면 막대만 표시
				if (isWeekly(g) && status.fetchedAt !== undefined) {
					const provider = sampleProvider(g);
					const fetchedAt = status.fetchedAt;
					withStore((s) => s.addSample(provider, "7d", fetchedAt, g.pct, g.resetAt, account));
					const samples = withStore((s) => s.samples(provider, "7d", now - recentSpan("7d"), account)) ?? [];
					w.trend = trendOf(samples, w, "7d", now);
					const dayStart = new Date(now).setHours(0, 0, 0, 0);
					const since = Math.max(g.resetAt - WINDOW_MS["7d"], dayStart - TODAY_LOOKBACK);
					const day = withStore((s) => s.samples(provider, "7d", since, account)) ?? [];
					w.today = todayOf(day, w, dayStart, now);
				}
				return { label: g.label, window: windowLabel(g.windowMs), w };
			}),
		};
	};

	const apply = (status: Status) => {
		lastStatus = status;
		const now = Date.now();
		panel.rows = status.rows.map((r) => {
			const row: Row = { ...r, cause: undefined, resolved: undefined, effect: undefined };
			for (const key of ["5h", "7d"] as const) {
				const prop = key === "5h" ? "h5" : "d7";
				const w = row[prop];
				if (!w) continue;
				const samples = withStore((s) => s.samples(r.id, key, now - recentSpan(key), r.account ?? null)) ?? [];
				row[prop] = { pct: w.pct, resetAt: w.resetAt, trend: trendOf(samples, w, key, now) };
				if (key === "7d") {
					// 0시 직전 표본까지 읽어 오늘 쓴 양을 구함. 이 창이 시작되기 전 표본은 읽지 않음
					const dayStart = new Date(now).setHours(0, 0, 0, 0);
					const since = Math.max(w.resetAt - WINDOW_MS["7d"], dayStart - TODAY_LOOKBACK);
					const day = withStore((s) => s.samples(r.id, key, since, r.account ?? null)) ?? [];
					row[prop].today = todayOf(day, w, dayStart, now);
				}
			}
			diagnose(row, now);
			if (!row.error) row.effect = effectOf(row.id, now);
			return row;
		});
		updateAgy(now);
		panel.updatedAt = status.fetchedAt;
		panel.loading = false;
		rerender?.();
		// 패널을 숨겨도 편집창 아래 사용량 줄에서 사용률과 급증 여부를 볼 수 있게 함
		renderUsageLine?.();
	};

	const record = (status: Status) =>
		withStore((s) =>
			s.transaction(() => {
				for (const r of status.rows) {
					if (r.error) continue;
					for (const [key, w] of [["5h", r.h5], ["7d", r.d7]] as const) {
						if (!w) continue;
						s.addSample(r.id, key, status.fetchedAt, w.pct, w.resetAt, r.account ?? null);
						if (r.account) s.adoptSamples(r.id, key, w.resetAt, r.account);
					}
				}
				s.setMeta("status", status);
			}),
		);

	/**
	 * 여러 pi 프로세스가 같은 DB를 공유하므로, 최근 조회 결과가 있으면 API를 부르지 않고 그 결과를 씁.
	 * API는 'fetch' 임대를 잡은 한 프로세스만 부름. force면 최근 결과가 있어도 다시 조회
	 */
	const refresh = (ctx: ExtensionContext, force = false) => {
		if (refreshing) return refreshing;
		refreshing = (async () => {
			const shared = withStore((s) => s.getMeta<Status>("status"));
			if (!force && shared && Date.now() - shared.fetchedAt < REFRESH_MS - 15_000) {
				apply(shared);
				return;
			}
			const leased = withStore((s) => s.tryLease("fetch", 30_000));
			if (leased === false) {
				// 다른 프로세스가 조회 중이면 그 결과는 다음 동기화(30초)에서 받음
				if (shared) apply(shared);
				return;
			}
			try {
				panel.loading = true;
				rerender?.();
				const rows = await Promise.all([fetchAnthropic(ctx), fetchCodex(ctx)]);
				const status: Status = { fetchedAt: Date.now(), rows: rows.filter((r): r is Row => r !== null) };
				record(status);
				apply(status);
			} finally {
				if (leased) withStore((s) => s.release("fetch"));
			}
		})().finally(() => {
			refreshing = undefined;
		});
		return refreshing;
	};

	/**
	 * 다른 프로세스가 더 새 결과를 저장했으면 가져옴. 새 결과가 없어도 다시 적용해서,
	 * 다른 프로세스가 수집한 턴으로 원인 진단을 갱신함
	 */
	const syncFromStore = () => {
		if (refreshing) return;
		const shared = withStore((s) => s.getMeta<Status>("status"));
		if (shared && shared.fetchedAt > panel.updatedAt) apply(shared);
		else if (lastStatus) apply(lastStatus);
	};

	/**
	 * 세션 기록 증분 수집. 한 프로세스만 수집하도록 'ingest' 임대를 잡고, 다른 프로세스가 50초 안에
	 * 수집을 끝냈으면 건너뜀(기기 전체에서 1분에 한 번만 세션 파일을 훑음). force는 /quota why처럼 지금 바로 최신이어야 할 때.
	 * 처음 쌓인 기록이 많으면 한 번에 다 읽지 않고 1초 간격으로 나눠 읽어 pi가 멈추지 않게 함
	 */
	const ingest = (force = false): void => {
		const r = withStore((s) => {
			if (!force && Date.now() - (s.getMeta<number>("ingested_at") ?? 0) < 50_000) return undefined;
			if (!s.tryLease("ingest", 120_000)) return undefined;
			try {
				// 최근 턴에 지금 로그인한 계정을 붙여, 계정을 바꾼 뒤 진단에 이전 계정의 턴이 섞이지 않게 함
				const accounts = Object.fromEntries(PROVIDERS.map((p) => [p.id, acctOf(p.id) ?? undefined]));
				const r = s.ingest(undefined, accounts);
				if (!r.more) {
					s.prune();
					// 세션 기록을 끝까지 수집한 시각. 원인 진단은 이 값이 최근일 때만 함
					s.setMeta("ingested_at", Date.now());
				}
				return r;
			} finally {
				s.release("ingest");
			}
		});
		// 새 턴이 들어왔으면 원인 진단을 다시 함(시작 직후 수집 전에 진단해 '외부 사용'으로 잘못 보이는 것 방지)
		if (r?.added && lastStatus) apply(lastStatus);
		if (r?.more && collecting) setTimeout(() => ingest(), 1_000).unref?.();
	};

	// /login이 끝나면 auth.json이 바뀌므로, 로그인이 필요한 계정이 있거나 계정 목록이 달라졌을 때만 다시 조회
	const authFingerprint = () => {
		try {
			return String(statSync(authFile).mtimeMs);
		} catch {
			return "";
		}
	};
	const watchAuth = (ctx: ExtensionContext) => {
		const stamp = authFingerprint();
		if (stamp === authStamp) return;
		authStamp = stamp;
		const auth = readAuthFile();
		const configured = PROVIDERS.filter((p) => auth[p.id]).map((p) => p.id).join(",");
		const shown = panel.rows.map((r) => r.id).join(",");
		if (configured !== shown || panel.rows.some((r) => r.needsLogin)) void refresh(ctx, true);
	};

	const stopTimers = () => {
		if (timer) clearInterval(timer);
		if (tick) clearInterval(tick);
		if (authWatch) clearInterval(authWatch);
		if (ingestTimer) clearInterval(ingestTimer);
		if (ingestKick) clearTimeout(ingestKick);
		timer = tick = authWatch = ingestTimer = ingestKick = undefined;
	};

	// ── 사용량 줄 ──
	/**
	 * 편집창 바로 아래에 붙는 한 줄. 하단 상태줄(setStatus) 대신 위젯을 쓰는 이유:
	 * 그려질 너비를 알아야 좁은 화면에서 줄일 수 있고, 클릭(fullscreen)을 받으려면 이 확장의 컴포넌트여야 함.
	 * 클릭하면 패널을 열고 닫음. 키보드로는 ctrl+shift+r / alt+u / /quota
	 */
	let renderUsageLine: (() => void) | undefined;
	const mountUsageLine = (ctx: ExtensionContext) => {
		try {
			ctx.ui.setWidget(
				STATUS_KEY,
				(t) => {
					renderUsageLine = () => t.requestRender();
					return {
						render(width: number) {
							const text = statusLine(panel.rows, width - 1, width);
							if (!text) return [];
							// 오른쪽 정렬(하단 상태줄과 같은 자리)
							return [" ".repeat(Math.max(0, width - visibleWidth(text) - 1)) + text];
						},
						invalidate() {},
						handleMouse(event: TuiMouseEvent) {
							if (event.type !== "press" || event.button !== "left") return undefined;
							if (lastCtx) toggle(lastCtx);
							return { handled: true, render: true };
						},
					};
				},
				{ placement: "belowEditor" },
			);
		} catch {}
	};

	// ── 수집 ──
	/**
	 * 패널을 숨겨도 이력 수집과 급증 경고가 이어지도록, TUI 세션이 시작되면 수집 타이머를 켬.
	 * 같은 기기의 pi 프로세스마다 타이머가 돌지만 'fetch'·'ingest' 임대와 최신 여부 검사 때문에
	 * 실제 API 조회(3분)와 세션 기록 수집(1분)은 기기 전체에서 한 번씩만 일어남.
	 * RPC·print 모드(pi-subagents 자식 등)에서는 켜지 않음
	 */
	const startCollector = (ctx: ExtensionContext) => {
		lastCtx = ctx;
		if (collecting) return;
		collecting = true;
		mountUsageLine(ctx);
		authStamp = authFingerprint();
		// 공유 결과가 최신이면 API를 부르지 않고 그 결과를 씀
		void refresh(ctx);
		timer = setInterval(() => void refresh(ctx), REFRESH_MS);
		// 남은 시간 표시를 갱신하고, 다른 프로세스가 저장한 더 새 결과와 수집한 턴으로 다시 진단함
		tick = setInterval(() => {
			syncFromStore();
			settleMarks(Date.now());
			rerender?.();
		}, 30_000);
		authWatch = setInterval(() => watchAuth(ctx), 3_000);
		// 세션 기록 수집은 시작 직후를 피해 조금 뒤에 처음 실행하고, 이후 1분마다 실행
		ingestKick = setTimeout(() => ingest(), 5_000);
		ingestTimer = setInterval(() => ingest(), 60_000);
		for (const t of [timer, tick, authWatch, ingestKick, ingestTimer]) t.unref?.();
	};

	const stopCollector = () => {
		stopTimers();
		collecting = false;
	};

	// ── 로그인 ──
	// 확장은 /login 같은 내장 명령을 직접 실행할 수 없으므로 입력창에 명령을 채워 두고 Enter를 안내함
	const startLogin = async (ctx: ExtensionContext, id?: ProviderId) => {
		if (!id) {
			const failing = panel.rows.filter((r) => r.needsLogin);
			if (failing.length === 1) id = failing[0].id;
			else {
				const choices = PROVIDERS.map((p) => {
					const r = panel.rows.find((x) => x.id === p.id);
					const state = !r ? "로그인 안 됨" : r.needsLogin ? "로그인 필요" : r.error ? "조회 오류" : "로그인됨";
					return `${p.name} (${state})`;
				});
				const picked = await ctx.ui.select("어느 계정에 로그인할까요?", choices);
				if (!picked) return;
				id = PROVIDERS[choices.indexOf(picked)].id;
			}
		}
		const name = PROVIDERS.find((p) => p.id === id)?.name ?? id;
		if (ctx.ui.getEditorText().trim()) {
			const ok = await ctx.ui.confirm("입력창 바꾸기", "입력 중인 내용을 지우고 /login 명령을 넣을까요?");
			if (!ok) return;
		}
		ctx.ui.setEditorText(`/login ${id}`);
		ctx.ui.notify(`Enter를 누르면 ${name} 로그인을 시작합니다. 로그인이 끝나면 패널이 자동으로 갱신됩니다.`, "info");
	};

	// ── 표시 ──
	const show = (ctx: ExtensionContext) => {
		visible = true;
		lastCtx = ctx;
		if (handle) {
			handle.setHidden(false);
		} else {
			void ctx.ui.custom<void>(
				(t, _theme, _kb, done) => {
					tui = t;
					rerender = () => t.requestRender();
					close = () => done();
					return {
						render: (width: number) => panel.render(width),
						invalidate: () => panel.invalidate(),
						// fullscreen 모드에서만 마우스 이벤트가 overlay로 전달됨. 패널 어디를 잡아도 끌어 옮길 수 있음
						handleMouse(event: TuiMouseEvent) {
							// 움직이지 않고 놓으면 click이 옴. '로그인 필요' 줄을 누르면 로그인 시작
							if (event.type === "click") {
								const target = panel.loginLines.get(event.y);
								if (target !== undefined && lastCtx) void startLogin(lastCtx, target?.id);
								// '원인:' 줄을 누르면 그 계정의 원인 분석을 엶
								const why = panel.whyLines.get(event.y);
								if (why && lastCtx) void showWhy(lastCtx, why.id);
								// '조치 효과' 줄을 누르면 조치 전후 비교를 염
								const effect = panel.effectLines.get(event.y);
								if (effect && lastCtx) void showEffect(lastCtx, effect.id);
								return { handled: true };
							}
							if (event.type === "press" && event.button === "left") {
								drag = { x: event.screenX, y: event.screenY, ox: options.offsetX ?? 0, oy: options.offsetY ?? 0 };
								panel.moving = true;
								return { capture: true, render: true };
							}
							if (!drag) return undefined;
							if (event.type === "drag" || event.type === "move") {
								placeAt(drag.ox + event.screenX - drag.x, drag.oy + event.screenY - drag.y);
								return { handled: true, capture: true, render: true };
							}
							if (event.type === "release") {
								savePosition();
								drag = undefined;
								panel.moving = false;
								return { handled: true, render: true };
							}
							return { handled: true, capture: true };
						},
					};
				},
				{
					overlay: true,
					overlayOptions: options,
					onHandle: (h) => {
						handle = h;
					},
				},
			).finally(() => {
				handle = undefined;
				close = undefined;
				rerender = undefined;
				tui = undefined;
				drag = undefined;
				panel.moving = false;
			});
		}
		// 패널을 켤 때는 수집 상태와 상관없이 바로 최신 결과를 보여 줌(공유 결과가 최신이면 API는 부르지 않음)
		if (ctx.mode === "tui") startCollector(ctx);
		if (lastStatus) apply(lastStatus);
		void refresh(ctx);
	};

	// 패널만 숨기고 수집과 경고는 계속함
	const hide = () => {
		visible = false;
		handle?.setHidden(true);
	};

	const toggle = (ctx: ExtensionContext) => (visible ? hide() : show(ctx));

	// ── 원인 분석 화면(/quota why) ──
	let whyOpen = false;
	const showWhy = async (ctx: ExtensionContext, id?: ProviderId, rangeMs?: number) => {
		if (whyOpen) return;
		if (!getStore()) {
			ctx.ui.notify("이력 DB를 열 수 없어 원인을 분석할 수 없습니다 (node:sqlite 필요)", "error");
			return;
		}
		// 방금 쓴 턴까지 반영되도록 먼저 수집
		ingest(true);
		const ids = PROVIDERS.map((p) => p.id);
		// 계정을 고르지 않았으면 원인이 표시된 계정, 없으면 최근 1시간에 비용이 가장 큰 계정
		let index = ids.indexOf(
			id ??
				panel.rows.find((r) => r.cause)?.id ??
				ids
					.map((p) => ({ p, cost: buildReport(p, Date.now() - 3600_000, Date.now())?.cost ?? 0 }))
					.sort((a, b) => b.cost - a.cost)[0].p,
		);
		let range = Math.max(0, WHY_RANGES.findIndex((r) => r.ms === (rangeMs ?? 3600_000)));
		const todayOfId = (pid: ProviderId): WhyToday => {
			const now = Date.now();
			return {
				pct: panel.rows.find((r) => r.id === pid)?.d7?.today,
				report: buildReport(pid, new Date(now).setHours(0, 0, 0, 0), now),
			};
		};
		let report = buildReport(ids[index], Date.now() - WHY_RANGES[range].ms, Date.now());
		let today = todayOfId(ids[index]);
		const rebuild = () => {
			report = buildReport(ids[index], Date.now() - WHY_RANGES[range].ms, Date.now());
			today = todayOfId(ids[index]);
		};
		whyOpen = true;
		try {
			await ctx.ui.custom<void>((t, _theme, _kb, done) => ({
				render: (width: number) =>
					[...whyLines(report, WHY_RANGES[range].label, today), ...keyHint("tab 계정 전환 · ←→ 기간 변경 · esc 닫기")].map((l) =>
						truncateToWidth(l, width),
					),
				invalidate() {},
				handleInput(data: string) {
					if (matchesKey(data, Key.tab)) index = (index + 1) % ids.length;
					else if (matchesKey(data, Key.left)) range = Math.max(0, range - 1);
					else if (matchesKey(data, Key.right)) range = Math.min(WHY_RANGES.length - 1, range + 1);
					else if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter) || data === "q") {
						done();
						return;
					} else return;
					rebuild();
					t.requestRender();
				},
			}));
		} finally {
			whyOpen = false;
		}
	};

	// ── 조치 효과(/quota mark, /quota check) ──
	/** 측정 중이거나 끝난 표시 가운데 가장 최근 것 */
	const latestMark = (id?: ProviderId) =>
		(id ? [markOf(id)] : PROVIDERS.map((p) => markOf(p.id)))
			.filter((m): m is Mark => !!m)
			.sort((a, b) => b.at - a.at)[0];

	/** 끝난 측정은 저장한 결과를, 측정 중이면 지금까지의 중간 결과를 계산함 */
	const evaluationOf = (m: Mark, now: number): Evaluation | undefined =>
		m.result ? { before: m.baseline, after: m.result.after, verdict: m.result.verdict } : evaluate(m, now);

	const effectReport = (id?: ProviderId): { mark?: Mark; lines: string[] } => {
		ingest(true);
		const mark = latestMark(id);
		if (!mark) return { lines: ["측정한 조치가 없습니다. 조치한 직후 /quota mark 로 측정을 시작하세요"] };
		const now = Date.now();
		return { mark, lines: effectViewLines(mark, evaluationOf(mark, now), now) };
	};

	const markUsage = `/quota mark [claude|codex] [${MARK_RANGES.map((r) => r.arg).join("|")}] [메모]`;
	/** 인자 순서는 상관없음. 계정·기간이 아닌 나머지는 메모 */
	const parseMarkArgs = (words: string[]) => {
		let provider: ProviderId | undefined;
		let ms: number | undefined;
		const memo: string[] = [];
		for (const w of words) {
			const lower = w.toLowerCase();
			const p = PROVIDERS.find((x) => x.aliases.includes(lower));
			const r = MARK_RANGES.find((x) => x.arg === lower);
			if (p && !provider) provider = p.id;
			else if (r && ms === undefined) ms = r.ms;
			else memo.push(w);
		}
		return { provider, ms: ms ?? 3600_000, memo: memo.join(" ").slice(0, 80) };
	};

	const markMessage = (m: Mark) =>
		`${m.name} 조치 효과 측정을 시작했습니다: ${hm(m.at)}–${hm(m.until)}. ` +
		`조치 전 구간 ${hm(m.baseline.from)}–${hm(m.baseline.to)}(${m.fromIncident ? "최근 급증 구간" : "조치 직전 1시간"})` +
		`${m.focus ? `, 문제 세션 ${m.focus.label}` : ""}. 끝나면 알리고, 중간 결과는 /quota check 로 봅니다`;

	let effectOpen = false;
	const showEffect = async (ctx: ExtensionContext, id?: ProviderId) => {
		if (effectOpen) return;
		if (!getStore()) {
			ctx.ui.notify("이력 DB를 열 수 없어 조치 효과를 측정할 수 없습니다 (node:sqlite 필요)", "error");
			return;
		}
		let report = effectReport(id);
		if (!report.mark) {
			ctx.ui.notify(report.lines[0], "info");
			return;
		}
		const ids = PROVIDERS.map((p) => p.id).filter((p) => markOf(p));
		let index = Math.max(0, ids.indexOf(report.mark.provider as ProviderId));
		effectOpen = true;
		try {
			await ctx.ui.custom<void>((t, _theme, _kb, done) => ({
				render: (width: number) =>
					[...report.lines, ...keyHint(`${ids.length > 1 ? "tab 계정 전환 · " : ""}r 다시 계산 · esc 닫기`)].map((l) =>
						truncateToWidth(l, width),
					),
				invalidate() {},
				handleInput(data: string) {
					if (matchesKey(data, Key.tab) && ids.length > 1) index = (index + 1) % ids.length;
					else if (data === "r") {
						// 그대로 다시 계산
					} else if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter) || data === "q") {
						done();
						return;
					} else return;
					report = effectReport(ids[index]);
					t.requestRender();
				},
			}));
		} finally {
			effectOpen = false;
		}
	};

	// 에이전트가 "패치 뒤 1시간 측정해서 확인해줘" 같은 요청을 직접 처리하되, 기다리며 폴링하지 않게
	// 측정은 확장이 맡고 에이전트는 시작과 결과 조회만 함
	pi.registerTool({
		name: "quota_effect",
		label: "Quota effect",
		description:
			"Measure whether a fix for a Claude/Codex usage spike worked. action=mark records now as the moment of the fix and starts a measurement window " +
			"(the extension compares the window with the spike or the hour before and notifies the user when it ends). action=check returns the " +
			"verdict so far: before/after usage rate, cost per hour of the session that caused the spike, concurrency, context size and remaining causes.",
		promptSnippet: "Start (mark) or read (check) a before/after measurement of Claude/Codex quota usage after a fix",
		promptGuidelines: [
			"Use quota_effect with action=mark right after applying a fix for a usage spike, then end your turn; do not wait, sleep or poll for the result, because the extension notifies the user when the window ends.",
			"Use quota_effect with action=check when the user asks whether a quota or usage fix worked.",
		],
		parameters: Type.Object({
			action: Type.Union([Type.Literal("mark"), Type.Literal("check")]),
			provider: Type.Optional(
				Type.Union([Type.Literal("claude"), Type.Literal("codex")], { description: "account; default: the one that spiked" }),
			),
			duration: Type.Optional(
				Type.Union(
					MARK_RANGES.map((r) => Type.Literal(r.arg)),
					{ description: "measurement window for mark (default 1h)" },
				),
			),
			memo: Type.Optional(Type.String({ description: "what was changed, shown with the result (mark only)" })),
		}),
		async execute(_id, p, _signal, _onUpdate, ctx) {
			const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });
			if (!getStore()) return text("Usage history database is unavailable (node:sqlite required).");
			const provider = p.provider ? PROVIDERS.find((x) => x.aliases.includes(p.provider!))?.id : undefined;
			if (p.action === "mark") {
				const ms = MARK_RANGES.find((r) => r.arg === p.duration)?.ms ?? 3600_000;
				const m = startMark(ctx, provider ?? likelyProvider(), ms, p.memo?.slice(0, 80));
				return text(m ? markMessage(m) : "Could not write the usage history database.");
			}
			// 화면용 맨 앞 빈 줄만 지움(제목 줄의 들여쓰기는 남겨 다른 줄과 맞춤)
			return text(effectReport(provider).lines.map(stripAnsi).join("\n").replace(/^\n+/, "").trimEnd());
		},
	});

	// ── 키보드 이동 모드 ──
	// 일반 모드에서는 마우스가 터미널 몫이라 드래그가 안 되므로, 방향키로 옮기는 길을 따로 둠
	const startMove = async (ctx: ExtensionContext) => {
		if (!visible) show(ctx);
		const origin = { x: options.offsetX ?? 0, y: options.offsetY ?? 0 };
		panel.moving = true;
		rerender?.();
		const keys: [KeyId, string | undefined, number, number][] = [
			["left", "h", -STEP.x, 0],
			["right", "l", STEP.x, 0],
			["up", "k", 0, -STEP.y],
			["down", "j", 0, STEP.y],
			["shift+left", "H", -BIG_STEP.x, 0],
			["shift+right", "L", BIG_STEP.x, 0],
			["shift+up", "K", 0, -BIG_STEP.y],
			["shift+down", "J", 0, BIG_STEP.y],
		];
		const saved = await ctx.ui.custom<boolean>((t, _theme, _kb, done) => ({
			render: (width: number) => [
				truncateToWidth(
					`${bold(fg(C.title, "사용 한도 패널 이동"))}  ${fg(C.label, "←↑↓→/hjkl 이동 · shift 크게 · r 기본 위치 · enter 저장 · esc 취소")}`,
					width,
				),
			],
			invalidate() {},
			handleInput(data: string) {
				tui ??= t;
				for (const [key, vim, dx, dy] of keys) {
					if (matchesKey(data, key) || data === vim) {
						moveBy(dx, dy);
						return;
					}
				}
				if (data === "r") placeAt(0, 0);
				else if (matchesKey(data, Key.enter)) done(true);
				else if (matchesKey(data, Key.escape)) done(false);
			},
		}));
		panel.moving = false;
		if (saved) {
			savePosition();
			ctx.ui.notify("패널 위치를 저장했습니다", "info");
		} else placeAt(origin.x, origin.y);
		rerender?.();
	};

	const moveByArgs = async (ctx: ExtensionContext, dir: string, count?: string) => {
		const corners: Record<string, [number, number]> = {
			"top-right": [0, 0],
			"top-left": [-Infinity, 0],
			"bottom-right": [0, Infinity],
			"bottom-left": [-Infinity, Infinity],
		};
		const n = count === undefined ? undefined : Number(count);
		if (n !== undefined && !(Number.isInteger(n) && n > 0)) {
			ctx.ui.notify(`칸 수는 양의 정수여야 합니다: ${count}`, "error");
			return;
		}
		// 조회가 끝나야 패널 높이가 정해지므로 처음 띄울 때는 기다렸다가 옮김
		if (!visible) {
			show(ctx);
			await refreshing;
		}
		if (corners[dir]) placeAt(...corners[dir]);
		else if (dir === "left") moveBy(-(n ?? BIG_STEP.x), 0);
		else if (dir === "right") moveBy(n ?? BIG_STEP.x, 0);
		else if (dir === "up") moveBy(0, -(n ?? BIG_STEP.y));
		else if (dir === "down") moveBy(0, n ?? BIG_STEP.y);
		else {
			ctx.ui.notify(`알 수 없는 방향: ${dir} (${MOVE_ARGS.join(", ")})`, "error");
			return;
		}
		savePosition();
	};

	// ctrl+shift+u는 Linux 입력기(fcitx5/IBus)와 GTK 기본 입력기가 유니코드 16진 입력으로 가져가므로 쓰지 않음.
	// ctrl+shift+r은 Ghostty·Herdr·pi 기본 키와 겹치지 않고, kitty 키보드 프로토콜이 없는 터미널에서
	// ctrl+r로 들어와도 입력창에서는 아무 동작이 없음. alt+u는 어느 터미널에서나 동작함
	for (const key of ["ctrl+shift+r", "alt+u"] as const) {
		pi.registerShortcut(key, {
			description: "사용 한도 패널 토글",
			handler: async (ctx) => {
				if (ctx.hasUI) toggle(ctx);
			},
		});
	}

	pi.registerCommand("quota", {
		description: "사용 한도 패널 (on|off|refresh|move|reset|login|agy|why|mark|check, 단축키 ctrl+shift+r / alt+u)",
		// 입력이 이미 완성된 값이면 목록을 닫아 둠. 목록이 열려 있으면 Enter가 제출 대신 완성에 쓰임
		getArgumentCompletions: (prefix) => {
			const [verb, ...rest] = prefix.trimStart().split(/\s+/);
			if (rest.length === 1 && (verb === "move" || verb === "login" || verb === "agy")) {
				const values = verb === "move" ? MOVE_ARGS : verb === "agy" ? ["on", "off"] : PROVIDERS.map((p) => p.aliases[0]);
				if (values.includes(rest[0])) return null;
				return values.filter((v) => v.startsWith(rest[0])).map((v) => ({ value: `${verb} ${v}`, label: v }));
			}
			if (verb === "why" && rest.length >= 1 && rest.length <= 2) {
				const last = rest[rest.length - 1];
				const values = [...PROVIDERS.map((p) => p.aliases[0]), ...WHY_RANGES.map((r) => r.arg)];
				if (values.includes(last)) return null;
				const before = [verb, ...rest.slice(0, -1)].join(" ");
				return values.filter((v) => v.startsWith(last)).map((v) => ({ value: `${before} ${v}`, label: v }));
			}
			if ((verb === "mark" && rest.length <= 2) || (verb === "check" && rest.length === 1)) {
				const last = rest[rest.length - 1];
				const values = [...PROVIDERS.map((p) => p.aliases[0]), ...(verb === "mark" ? MARK_RANGES.map((r) => r.arg) : [])];
				if (!rest.length || values.includes(last) || !last) return null;
				const before = [verb, ...rest.slice(0, -1)].join(" ");
				const hits = values.filter((v) => v.startsWith(last));
				return hits.length ? hits.map((v) => ({ value: `${before} ${v}`, label: v })) : null;
			}
			if (rest.length || VERBS.some((v) => v.value === verb)) return null;
			return VERBS.filter((v) => v.value.startsWith(verb)).map((v) => ({ ...v, label: v.value }));
		},
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const [verb = "", ...rest] = String(args ?? "").trim().split(/\s+/);
			if (verb === "on") show(ctx);
			else if (verb === "off") hide();
			else if (verb === "reset") {
				// 기본 위치(오른쪽 위)로 되돌림
				if (!visible) show(ctx);
				placeAt(0, 0);
				savePosition();
			} else if (verb === "move") {
				if (rest.length) await moveByArgs(ctx, rest[0], rest[1]);
				else await startMove(ctx);
			} else if (verb === "login") {
				// 어느 계정이 로그인을 요구하는지 알아야 하므로 처음 띄울 때는 조회를 기다림
				if (!visible) {
					show(ctx);
					await refreshing;
				}
				const ref = rest[0]?.toLowerCase();
				const provider = ref ? PROVIDERS.find((p) => p.aliases.includes(ref)) : undefined;
				if (ref && !provider) {
					ctx.ui.notify(`알 수 없는 계정: ${rest[0]} (claude, codex)`, "error");
					return;
				}
				await startLogin(ctx, provider?.id);
			} else if (verb === "why") {
				// 인자 순서는 상관없음: /quota why codex 3h, /quota why 30m
				let provider: ProviderId | undefined;
				let rangeMs: number | undefined;
				for (const arg of rest.map((a) => a.toLowerCase())) {
					const p = PROVIDERS.find((x) => x.aliases.includes(arg));
					const r = WHY_RANGES.find((x) => x.arg === arg);
					if (p) provider = p.id;
					else if (r) rangeMs = r.ms;
					else {
						ctx.ui.notify(`알 수 없는 인자: ${arg} (claude, codex, ${WHY_RANGES.map((x) => x.arg).join(", ")})`, "error");
						return;
					}
				}
				lastCtx ??= ctx;
				await showWhy(ctx, provider, rangeMs);
			} else if (verb === "mark") {
				if (!getStore()) {
					ctx.ui.notify("이력 DB를 열 수 없어 조치 효과를 측정할 수 없습니다 (node:sqlite 필요)", "error");
					return;
				}
				lastCtx ??= ctx;
				const { provider, ms, memo } = parseMarkArgs(rest.filter(Boolean));
				const m = startMark(ctx, provider ?? likelyProvider(), ms, memo);
				ctx.ui.notify(m ? markMessage(m) : `측정을 시작하지 못했습니다. 사용법: ${markUsage}`, m ? "info" : "error");
			} else if (verb === "check") {
				const ref = rest[0]?.toLowerCase();
				const provider = ref ? PROVIDERS.find((p) => p.aliases.includes(ref)) : undefined;
				if (ref && !provider) {
					ctx.ui.notify(`알 수 없는 계정: ${rest[0]} (claude, codex)`, "error");
					return;
				}
				lastCtx ??= ctx;
				await showEffect(ctx, provider?.id);
			} else if (verb === "agy") {
				const arg = rest[0]?.toLowerCase();
				if (arg !== "on" && arg !== "off") {
					ctx.ui.notify(`사용법: /quota agy on|off (지금 ${agyEnabled ? "켜짐" : "꺼짐"})`, "info");
					return;
				}
				agyEnabled = arg === "on";
				writeSettings({ agy: agyEnabled });
				updateAgy(Date.now());
				rerender?.();
				const note = agyEnabled && !agyStatus?.groups.length ? ". pi-acp-bridge가 사용량을 알려 주면 표시합니다" : "";
				ctx.ui.notify(`Antigravity 사용량 표시를 ${agyEnabled ? "켰습니다" : "껐습니다"}${note}`, "info");
			} else if (verb === "refresh") {
				// agy는 브리지 브로커에 조회만 요청함(브로커가 없으면 무시됨). 결과는 30초마다 읽는 hello에 반영됨
				if (agyEnabled && agyStatus?.detected) {
					try {
						pi.events.emit(REFRESH_EVENT, { version: 1 });
					} catch {}
				}
				if (!visible) show(ctx);
				else await refresh(ctx, true);
			} else toggle(ctx);
		},
	});

	// bash 결과 상한: 끝부분만 남기고 전체는 임시 파일에 둔다. 컬렉터와 달리 프로세스마다 자기 컨텍스트를
	// 줄이는 일이라 서브에이전트 자식(RPC/print)에서도 켠다. PI_CTX_BASH_CAP=0이면 끈다(확장을 읽을 때 한 번 읽음).
	const capConfig = readCapConfig();
	if (capConfig.enabled) {
		pi.on("tool_result", (event) => {
			if (event.toolName !== "bash") return;
			try {
				const out = capBashResult(event, capConfig);
				if (!out) return;
				pi.appendEntry("ctx-probe", out.probe);
				return out.patch;
			} catch {
				return;
			}
		});
	}

	pi.on("session_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		startCollector(ctx);
		// 같은 확장 인스턴스에서 세션만 바뀐 경우(/new, /resume, /fork) 패널을 켜 두었으면 다시 띄움
		if (wasVisible && event.reason !== "startup") show(ctx);
		wasVisible = false;
	});

	pi.on("session_shutdown", () => {
		wasVisible = visible;
		visible = false;
		stopCollector();
		close?.();
		try {
			lastCtx?.ui.setWidget(STATUS_KEY, undefined);
		} catch {}
		renderUsageLine = undefined;
		store?.close();
		store = undefined;
	});
}
