/**
 * 소모 속도와 리셋 시점 예측. 순수 함수라 DB 사본으로 지난 기록을 다시 돌려 기준을 검증할 수 있음.
 *
 * 예전에는 최근 6시간(5h는 30분)의 첫·끝 표본 기울기로 예측했는데, 7d 사용률은 1% 단위로만 오르고
 * 그 속도가 밤에 쉬는 시간 없이 남은 며칠 내내 이어진다고 보아, 평소 작업에도 활동 시간의 30~60%가
 * '리셋 전 소진'으로 빨갛게 표시됐음. 지금은 창 전체의 평균 페이스와 최근 창 길이의 1/7(7d는 24시간,
 * 5h는 약 43분) 속도 가운데 큰 값을 쓰고, 리셋 때 예상 사용률로 단계를 나눔
 */
import type { Sample, WindowKey } from "./db.ts";

export type Level = "ok" | "warn" | "crit";
/** rate는 단위 시간(5h는 1시간, 7d는 1일)당 %p, projected는 리셋 때 예상 사용률, eta는 100%에 닿는 시각 */
export type Trend = { rate: number; unit: "h" | "d"; projected: number; eta?: number; level: Level };

const H = 3600_000;
export const WINDOW_MS: Record<WindowKey, number> = { "5h": 5 * H, "7d": 7 * 24 * H };
const UNIT: Record<WindowKey, { unit: "h" | "d"; ms: number }> = { "5h": { unit: "h", ms: H }, "7d": { unit: "d", ms: 24 * H } };
/** 리셋 때 예상 사용률이 이 이상이면 빨강(리셋 전에 확실히 바닥남), WARN 이상이면 주황(빠듯함) */
export const CRIT = 110;
export const WARN = 95;
/** 창이 이만큼 지나기 전에는 평균이 짧은 작업 구간 하나에 휘둘리므로, 사용률이 EARLY_PCT 이상일 때만 예측함 */
const EARLY_PCT = 30;

/** 최근 속도를 볼 구간(창 길이의 1/7). 표본을 이만큼 읽어 오면 됨 */
export const recentSpan = (key: WindowKey) => WINDOW_MS[key] / 7;

export function trendOf(samples: Sample[], win: { pct: number; resetAt: number }, key: WindowKey, now: number): Trend | undefined {
	const len = WINDOW_MS[key];
	if (!Number.isFinite(win.resetAt) || win.resetAt <= now) return undefined;
	const start = win.resetAt - len;
	const elapsed = now - start;
	const settle = recentSpan(key);
	if (elapsed <= 0 || (elapsed < settle && win.pct < EARLY_PCT)) return undefined;

	// 창 전체의 평균 페이스. 현재 사용률만 있으면 되므로 수집이 멈췄던 기간이 있어도 계산됨
	const average = win.pct / elapsed;
	// 최근 속도: 이 창에 속하고 마지막 리셋(사용률 하락) 뒤의 표본만 씀. 표본이 덮은 시간이 너무 짧으면 버림
	let recent = 0;
	const inWindow = samples.filter((s) => s.at >= Math.max(start, now - settle) && s.at <= now);
	let from = 0;
	for (let i = 1; i < inWindow.length; i++) if (inWindow[i].pct < inWindow[i - 1].pct - 0.5) from = i;
	const s = inWindow.slice(from);
	if (s.length >= 2 && s[s.length - 1].at - s[0].at >= settle / 4)
		recent = Math.max(0, (s[s.length - 1].pct - s[0].pct) / (s[s.length - 1].at - s[0].at));

	const perMs = Math.max(average, recent);
	const projected = win.pct + perMs * (win.resetAt - now);
	return {
		rate: perMs * UNIT[key].ms,
		unit: UNIT[key].unit,
		projected,
		eta: perMs > 0 ? now + Math.max(0, 100 - win.pct) / perMs : undefined,
		level: projected >= CRIT ? "crit" : projected >= WARN ? "warn" : "ok",
	};
}

/** 오늘(로컬 0시부터) 오른 사용률. approx면 0시 무렵 표본이 없어 가장 가까운 표본으로 어림한 값 */
export type Today = { pct: number; approx: boolean };
/** 0시와 기준 표본 사이가 이보다 멀면 어림값으로 표시(조회 주기 3분에 여유를 둠) */
export const TODAY_EXACT_GAP = 15 * 60_000;
/** 0시 이전 표본은 이 범위 안에서만 찾음 */
export const TODAY_LOOKBACK = 24 * H;

/**
 * 7d 창에서 오늘 쓴 양. 기준은 0시에 가장 가까운 표본(0시 직전의 마지막 표본과 0시 이후 첫 표본 가운데)이고,
 * 오늘 창이 리셋됐으면 지금 사용률 전체가 오늘 쓴 양임. 이 창의 표본이 하나도 없거나, 0시에서 먼 기준 표본이
 * 현재 값과 같은 마지막 표본이면(조회가 한 번뿐이라 비교할 구간이 없음) undefined
 */
export function todayOf(samples: Sample[], win: { pct: number; resetAt: number }, dayStart: number, now: number): Today | undefined {
	if (!Number.isFinite(win.resetAt)) return undefined;
	const start = win.resetAt - WINDOW_MS["7d"];
	if (start >= dayStart) return { pct: Math.max(0, win.pct), approx: false };
	// 이 창에 속한 표본만 씀(이전 창의 표본은 리셋 전 값이라 기준이 될 수 없음)
	const inWindow = samples.filter((s) => s.at >= start && s.at >= dayStart - TODAY_LOOKBACK && s.at <= now);
	const before = inWindow.filter((s) => s.at < dayStart).at(-1);
	const after = inWindow.find((s) => s.at >= dayStart);
	const base =
		before && after ? (dayStart - before.at <= after.at - dayStart ? before : after) : (before ?? after);
	if (!base) return undefined;
	const approx = Math.abs(base.at - dayStart) > TODAY_EXACT_GAP;
	// 0시에서 먼 표본이 현재 값과 같은 마지막 표본이면 비교할 구간이 없어 오늘 쓴 양을 알 수 없음("≈+0%p"로 보이지 않게 함)
	if (approx && base === inWindow.at(-1) && base.pct === win.pct) return undefined;
	return { pct: Math.max(0, win.pct - base.pct), approx };
}
