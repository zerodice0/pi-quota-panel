import assert from "node:assert/strict";
import { test } from "node:test";
import { isWeekly, parseHello } from "./agy.ts";

const base = { version: 1, bridgeVersion: "0.1.0", agents: [{ id: "agy", available: true }], hostCommand: [] };

test("no bridge, a version error or no agy agent means not detected", () => {
	assert.equal(parseHello(undefined).detected, false);
	assert.equal(parseHello({ error: "version", supported: [2] }).detected, false);
	assert.equal(parseHello({ ...base, agents: [{ id: "other" }] }).detected, false);
});

test("a bridge without quota is detected with no groups", () => {
	const s = parseHello(base);
	assert.equal(s.detected, true);
	assert.deepEqual(s.groups, []);
	assert.equal(s.fetchedAt, undefined);
});

test("quota groups become used percentages and bad entries are dropped", () => {
	const s = parseHello({
		...base,
		agents: [{ id: "agy", available: true, quota: {
			fetchedAt: 1000,
			account: "abc",
			groups: [
				{ id: "gemini", label: "Gemini 3 Pro", remainingFraction: 0.75, resetAt: 5000 },
				{ id: "claude", remainingFraction: 0.1, resetAt: 6000, windowMs: 5 * 3600_000 },
				{ id: "broken", remainingFraction: "x" },
				{ label: "no id", remainingFraction: 0.5 },
			],
		} }],
	});
	assert.equal(s.fetchedAt, 1000);
	assert.equal(s.account, "abc");
	assert.deepEqual(
		s.groups.map((g) => [g.id, g.label, Math.round(g.pct), g.resetAt, isWeekly(g)]),
		[
			["gemini", "Gemini 3 Pro", 25, 5000, true],
			["claude", "claude", 90, 6000, false],
		],
	);
});

test("quota at the top level of the reply is ignored", () => {
	const s = parseHello({ ...base, quota: { fetchedAt: 1, groups: [{ id: "g", remainingFraction: 0.5 }] } });
	assert.equal(s.detected, true);
	assert.deepEqual(s.groups, []);
});

test("an error comes with the last successful groups", () => {
	const s = parseHello({
		...base,
		agents: [{ id: "agy", available: true, quota: { fetchedAt: 9, error: "timeout", groups: [{ id: "gemini-weekly", label: "Gemini Models", remainingFraction: 0.4 }] } }],
	});
	assert.equal(s.error, "timeout");
	assert.deepEqual(s.groups.map((g) => [g.label, Math.round(g.pct)]), [["Gemini Models", 60]]);
});
