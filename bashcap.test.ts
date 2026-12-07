import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { test } from "node:test";
import { capBashResult, type CapConfig, type CapDeps, defaultDeps, readCapConfig, tailWithin } from "./bashcap.ts";

const cfg: CapConfig = { enabled: true, maxBytes: 16384, maxLines: 400 };
const saved: string[] = [];
const deps: CapDeps = {
	saveFull(text) {
		saved.push(text);
		return `/tmp/fake-full-${saved.length}.log`;
	},
};
const bash = (text: string, details?: unknown) => ({ toolName: "bash", toolCallId: "c1", content: [{ type: "text", text }], details });
const lines = (n: number, width = 10) => Array.from({ length: n }, (_, i) => `L${String(i).padStart(width - 1, "0")}`).join("\n");
const textOf = (o: ReturnType<typeof capBashResult>) => o!.patch.content[0].text;

test("output within both limits is left alone", () => {
	assert.equal(capBashResult(bash(lines(400)), cfg, deps), undefined);
	assert.equal(capBashResult(bash("x".repeat(16384)), cfg, deps), undefined);
});

test("only the bash tool is touched, and only text content", () => {
	assert.equal(capBashResult({ ...bash(lines(2000)), toolName: "read" }, cfg, deps), undefined);
	const withImage = { ...bash(lines(2000)), content: [{ type: "text", text: lines(2000) }, { type: "image" }] };
	assert.equal(capBashResult(withImage, cfg, deps), undefined);
});

test("over the line limit keeps the last 400 lines and states the omitted size and path", () => {
	const text = lines(1000);
	const out = capBashResult(bash(text), cfg, deps)!;
	const shown = textOf(out);
	assert.match(shown, /^\[bash output capped: omitted .* \(600 lines\) of .*showing the last 400 lines.*Full output: \/tmp\/fake-full-\d+\.log\]\n\n/);
	const body = shown.slice(shown.indexOf("\n\n") + 2);
	assert.equal(body.split("\n").length, 400);
	assert.ok(body.endsWith("L000000999") || body.endsWith(text.split("\n").at(-1)!));
	assert.equal(out.probe.originalLines, 1000);
	assert.equal(out.probe.item, "bash-cap");
	assert.equal(out.probe.v, 1);
	assert.equal(out.probe.toolCallId, "c1");
	assert.equal(out.probe.originalBytes, Buffer.byteLength(text));
	assert.equal(out.probe.keptBytes, Buffer.byteLength(shown));
	assert.ok(out.probe.keptBytes < out.probe.originalBytes);
});

test("over the byte limit keeps the end within 16 KB on a line boundary", () => {
	const text = Array.from({ length: 200 }, (_, i) => `${i}:${"y".repeat(198)}`).join("\n"); // 200 lines, ~40 KB
	const out = capBashResult(bash(text), cfg, deps)!;
	const shown = textOf(out);
	const body = shown.slice(shown.indexOf("\n\n") + 2);
	assert.ok(Buffer.byteLength(body) <= 16384);
	assert.ok(body.startsWith("1") && /^\d+:y+/.test(body), "starts at a whole line");
	assert.ok(body.endsWith(`199:${"y".repeat(198)}`));
});

test("a single huge line keeps its end, cut on a character boundary", () => {
	const text = `${"가".repeat(20000)}END`;
	const out = capBashResult(bash(text), cfg, deps)!;
	const body = textOf(out).split("\n\n").slice(1).join("\n\n");
	assert.ok(Buffer.byteLength(body) <= 16384);
	assert.ok(body.endsWith("가END"));
	assert.ok(!body.includes("\ufffd"));
});

test("an error result keeps its tail, including the exit status line", () => {
	const text = `${lines(3000)}\nAssertionError: expected 1 to equal 2\n\nCommand exited with code 1`;
	const out = capBashResult({ ...bash(text) }, cfg, deps)!;
	const shown = textOf(out);
	assert.ok(shown.endsWith("AssertionError: expected 1 to equal 2\n\nCommand exited with code 1"));
	assert.equal("isError" in out.patch, false, "isError is not touched");
});

test("the file pi already wrote is reused and pi's own footer is dropped", () => {
	const before = saved.length;
	const piPath = "/tmp/pi-bash-abc.log";
	const kept = lines(2000);
	const text = `${kept}\n\n[Showing lines 1-2000 of 5000 (50.0KB limit). Full output: ${piPath}]`;
	const details = { truncation: { truncated: true, totalBytes: 200000, totalLines: 5000 }, fullOutputPath: piPath };
	const out = capBashResult(bash(text, details), cfg, deps)!;
	assert.equal(saved.length, before, "nothing new is written");
	assert.equal(out.probe.fullOutputPath, piPath);
	assert.equal((out.patch.details as { fullOutputPath: string }).fullOutputPath, piPath);
	assert.ok((out.patch.details as { truncation?: unknown }).truncation, "pi's details are kept");
	const shown = textOf(out);
	assert.ok(!shown.includes("[Showing lines"));
	assert.match(shown, new RegExp(`of 195\\.3 KB.*Full output: ${piPath}`));
	assert.equal(out.probe.originalBytes, Buffer.byteLength(text), "original is what would have entered the context");
});

test("when pi could not save the full output nothing is cut", () => {
	assert.equal(capBashResult(bash(lines(2000), { fullOutputError: "disk full" }), cfg, deps), undefined);
});

test("the default saver writes the full text to a private temp file", () => {
	const text = lines(1000);
	const out = capBashResult(bash(text), cfg, defaultDeps)!;
	const path = out.probe.fullOutputPath;
	assert.ok(path.includes("pi-bash-cap-") && existsSync(path));
	assert.equal(readFileSync(path, "utf8"), text);
	assert.ok(textOf(out).includes(path));
	rmSync(path, { force: true });
});

test("a failing saver leaves the result as it was", () => {
	const broken: CapDeps = {
		saveFull() {
			throw new Error("no space");
		},
	};
	assert.equal(capBashResult(bash(lines(2000)), cfg, broken), undefined);
});

test("the switch and the limits come from the environment", () => {
	assert.equal(capBashResult(bash(lines(2000)), readCapConfig({ PI_CTX_BASH_CAP: "0" }), deps), undefined);
	assert.equal(readCapConfig({}).enabled, true);
	assert.deepEqual(readCapConfig({ PI_CTX_BASH_CAP_BYTES: "100", PI_CTX_BASH_CAP_LINES: "5" }), { enabled: true, maxBytes: 100, maxLines: 5 });
	assert.deepEqual(readCapConfig({ PI_CTX_BASH_CAP_BYTES: "abc", PI_CTX_BASH_CAP_LINES: "-1" }), { enabled: true, maxBytes: 16384, maxLines: 400 });
	const small = readCapConfig({ PI_CTX_BASH_CAP_LINES: "5" });
	assert.equal(textOf(capBashResult(bash(lines(20)), small, deps)).split("\n\n")[1].split("\n").length, 5);
});

test("tailWithin keeps the trailing newline and never exceeds the limits", () => {
	assert.equal(tailWithin("a\nb\nc\n", 100, 2), "b\nc\n");
	assert.ok(Buffer.byteLength(tailWithin("한글".repeat(100), 50, 10)) <= 50);
});

test("a call another tool made is never capped", () => {
	const nested = { ...bash(lines(2000)), toolCallId: "c1/1", parentToolCallId: "c1" };
	assert.equal(capBashResult(nested, cfg, deps), undefined);
	assert.ok(capBashResult({ ...nested, parentToolCallId: undefined }, cfg, deps), "the same result from the model is capped");
});

test("structuredContent of a capped call is handed back so pi does not drop it", () => {
	const structured = { output: lines(2000), truncated: false, exit_code: 0 };
	const out = capBashResult({ ...bash(lines(2000)), structuredContent: structured }, cfg, deps)!;
	assert.deepEqual(out.patch.structuredContent, structured);
	assert.equal("structuredContent" in capBashResult(bash(lines(2000)), cfg, deps)!.patch, false, "nothing is invented");
});

test("pi's footer is dropped even when an exit status line follows it", () => {
	const piPath = "/tmp/pi-bash-def.log";
	const text = `${lines(2000)}\n\n[Showing lines 1-2000 of 5000 (50.0KB limit). Full output: ${piPath}]\n\nCommand exited with code 2`;
	const details = { truncation: { truncated: true, totalBytes: 200000, totalLines: 5000 }, fullOutputPath: piPath };
	const shown = textOf(capBashResult(bash(text, details), cfg, deps)!);
	assert.ok(!shown.includes("[Showing lines"));
	assert.ok(shown.endsWith("\n\nCommand exited with code 2"));
	assert.match(shown, /of 195\.3 KB/);
});

test("a result that ended by throwing (empty details) reuses the path from pi's footer", () => {
	const before = saved.length;
	const piPath = "/tmp/pi-bash-ghi.log";
	const text = `${lines(2000)}\n\n[Showing lines 1-2000 of 5000 (50.0KB limit). Full output: ${piPath}]\n\nCommand timed out after 30 seconds`;
	const out = capBashResult(bash(text, {}), cfg, deps)!;
	assert.equal(saved.length, before, "the already truncated text is not saved as the full output");
	assert.equal(out.probe.fullOutputPath, piPath);
	assert.ok(textOf(out).endsWith("Command timed out after 30 seconds"));
	assert.ok(!textOf(out).includes("[Showing lines"));
});

test("a footer without a path means pi lost the full output, so nothing is cut", () => {
	const text = `${lines(2000)}\n\n[Showing lines 1-2000 of 5000 (50.0KB limit). Could not save the full output: disk full]`;
	const lost = { truncation: { truncated: true, totalBytes: 200000, totalLines: 5000 }, fullOutputError: "disk full" };
	assert.equal(capBashResult(bash(text, lost), cfg, deps), undefined);
	// an exception ended the call, so details is empty and only the footer says the full output was lost
	assert.equal(capBashResult(bash(`${text}\n\nCommand aborted`, {}), cfg, deps), undefined);
});

test("a footer-shaped line inside the output is content, not pi's footer", () => {
	const fake = "[Showing lines 1-2000 of 5000 (50.0KB limit). Full output: /tmp/not-ours.log]";
	const text = `${lines(1000)}\n\n${fake}\n\n${lines(1000)}`;
	const before = saved.length;
	const out = capBashResult(bash(text, undefined), cfg, deps)!;
	assert.equal(saved.length, before + 1, "pi did not truncate, so the whole text is saved");
	assert.notEqual(out.probe.fullOutputPath, "/tmp/not-ours.log");
	// a footer-shaped last line with no pi truncation behind it is content as well
	const tail = capBashResult(bash(`${lines(2000)}\n\n${fake}`, undefined), cfg, deps)!;
	assert.notEqual(tail.probe.fullOutputPath, "/tmp/not-ours.log");
	// text after a footer-shaped line that is not a pi status line keeps it from being read as the footer
	const odd = capBashResult(bash(`${lines(2000)}\n\n${fake}\n\nsomething else`, {}), cfg, deps)!;
	assert.notEqual(odd.probe.fullOutputPath, "/tmp/not-ours.log");
});

test("the footer for a single over-long line is recognised too", () => {
	const piPath = "/tmp/pi-bash-line.log";
	const text = `${lines(2000)}\n\n[Showing last 50.0KB of line 7 (line is 3.2MB). Full output: ${piPath}]`;
	const details = { truncation: { truncated: true, totalBytes: 3300000, totalLines: 7 }, fullOutputPath: piPath };
	const out = capBashResult(bash(text, details), cfg, deps)!;
	assert.equal(out.probe.fullOutputPath, piPath);
	assert.ok(!textOf(out).includes("[Showing last"));
});
