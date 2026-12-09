import assert from "node:assert/strict";
import { test } from "node:test";
import { todayOf, trendOf } from "./trend.ts";

const H = 3600_000;
const D = 24 * H;
const now = 100 * D;
// 7d 창이 now - elapsed에 시작해 now - elapsed + 7d에 리셋됨
const win = (pct: number, elapsed: number) => ({ pct, resetAt: now - elapsed + 7 * D });

test("no outlook in the first day unless the window is already 30% used", () => {
	assert.equal(trendOf([], win(5, 9 * H), "7d", now), undefined);
	assert.equal(trendOf([], win(35, 9 * H), "7d", now)?.level, "crit");
});

test("a busy hour is not stretched over the remaining days", () => {
	// 3일 동안 30%(하루 10%p), 마지막 2시간에 2칸 오름: 예전 6시간 기울기로는 하루 24%p였음
	const samples = [
		{ at: now - 24 * H, pct: 22 },
		{ at: now - 2 * H, pct: 28 },
		{ at: now, pct: 30 },
	];
	const t = trendOf(samples, win(30, 3 * D), "7d", now)!;
	assert.equal(t.level, "ok");
	assert.ok(Math.abs(t.rate - 10) < 0.01);
	assert.ok(Math.abs(t.projected - 70) < 0.5);
});

test("a recent day faster than the average sets the pace", () => {
	const samples = [
		{ at: now - 24 * H, pct: 20 },
		{ at: now, pct: 40 },
	];
	const t = trendOf(samples, win(40, 3 * D), "7d", now)!;
	assert.ok(Math.abs(t.rate - 20) < 0.01);
	assert.equal(t.level, "crit");
	assert.ok(t.eta! < now + 4 * D);
});

test("levels follow the usage expected at the reset", () => {
	// 평균만으로 보면 리셋 때 pct × 7 / 경과일
	assert.equal(trendOf([], win(40, 3 * D), "7d", now)!.level, "ok"); // ≈93
	assert.equal(trendOf([], win(42, 3 * D), "7d", now)!.level, "warn"); // ≈98
	assert.equal(trendOf([], win(48, 3 * D), "7d", now)!.level, "crit"); // ≈112
});

test("samples before a reset are ignored", () => {
	const samples = [
		{ at: now - 20 * H, pct: 90 },
		{ at: now - 12 * H, pct: 1 },
		{ at: now, pct: 6 },
	];
	const t = trendOf(samples, win(6, 1.5 * D), "7d", now)!;
	assert.ok(Math.abs(t.rate - 10) < 0.01);
});

test("today counts from the sample closest to midnight", () => {
	const day = now - 10 * H; // 오늘 0시
	const w = win(40, 3 * D);
	const samples = [
		{ at: day - 2 * H, pct: 25 },
		{ at: day - 3 * 60_000, pct: 28 },
		{ at: day + 4 * H, pct: 31 },
	];
	assert.deepEqual(todayOf(samples, w, day, now), { pct: 12, approx: false });
});

test("today is the whole window when it reset today", () => {
	assert.deepEqual(todayOf([], win(9, 5 * H), now - 10 * H, now), { pct: 9, approx: false });
});

test("today is approximate when no sample is near midnight", () => {
	const day = now - 10 * H;
	// pi가 밤새 꺼져 있다가 아침에 켜짐: 0시 이후 첫 표본이 더 가까움
	const samples = [
		{ at: day - 5 * H, pct: 20 },
		{ at: day + 3 * H, pct: 22 },
	];
	assert.deepEqual(todayOf(samples, win(30, 3 * D), day, now), { pct: 8, approx: true });
	// 이 창의 표본이 없으면 표시하지 않음
	assert.equal(todayOf([{ at: now - 4 * D, pct: 90 }], win(30, 3 * D), day, now), undefined);
});

test("today is unknown when the only sample far from midnight is the latest one", () => {
	const day = now - 10 * H;
	// 브리지가 오늘 아침에 한 번만 조회함: 그 표본이 기준이자 현재 값이라 오늘 쓴 양을 알 수 없음
	assert.equal(todayOf([{ at: day + 5 * H, pct: 33 }], win(33, 3 * D), day, now), undefined);
	// 0시 직후 표본 하나뿐이면 0시 기준으로 믿을 수 있음
	assert.deepEqual(todayOf([{ at: day + 60_000, pct: 33 }], win(33, 3 * D), day, now), { pct: 0, approx: false });
});
