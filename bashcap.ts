// bash 결과가 컨텍스트에 오래 남는 비용을 줄이는 상한: 끝부분만 남기고 전체는 임시 파일에 둔다.
// 순수 함수만 두고, 파일 쓰기는 deps로 주입해 테스트에서 바꿀 수 있게 한다.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CAP_BYTES = 16384;
export const DEFAULT_CAP_LINES = 400;

export interface CapConfig {
	enabled: boolean;
	maxBytes: number;
	maxLines: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
	const n = Number(raw);
	return raw !== undefined && Number.isInteger(n) && n > 0 ? n : fallback;
}

/** PI_CTX_BASH_CAP=0 (또는 false/off)이면 끈다. 확장을 읽을 때 한 번 읽는다. */
export function readCapConfig(env: Record<string, string | undefined> = process.env): CapConfig {
	const off = ["0", "false", "off"].includes((env.PI_CTX_BASH_CAP ?? "").trim().toLowerCase());
	return {
		enabled: !off,
		maxBytes: positiveInt(env.PI_CTX_BASH_CAP_BYTES, DEFAULT_CAP_BYTES),
		maxLines: positiveInt(env.PI_CTX_BASH_CAP_LINES, DEFAULT_CAP_LINES),
	};
}

const bytesOf = (s: string) => Buffer.byteLength(s, "utf8");
const linesOf = (s: string) => (s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));

/** 끝에서부터 maxLines줄, maxBytes 바이트 안에 드는 부분. 줄 경계를 우선하되 한 줄이 한도보다 길면 그 줄의 끝을 자른다. */
export function tailWithin(text: string, maxBytes: number, maxLines: number): string {
	const trailing = text.endsWith("\n");
	let lines = text.split("\n");
	if (trailing) lines.pop();
	if (lines.length > maxLines) lines = lines.slice(lines.length - maxLines);
	let out = lines.join("\n") + (trailing ? "\n" : "");
	if (bytesOf(out) <= maxBytes) return out;
	const buf = Buffer.from(out, "utf8");
	let start = buf.length - maxBytes;
	// UTF-8 연속 바이트(10xxxxxx)에서 시작하지 않도록 문자 경계까지 앞으로 민다
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
	const midLine = start > 0 && buf[start - 1] !== 0x0a;
	out = buf.subarray(start).toString("utf8");
	if (midLine) {
		// 잘린 첫 줄은 버리되, 그러면 남는 게 없을 정도로 긴 한 줄이면 그대로 둔다
		const nl = out.indexOf("\n");
		if (nl >= 0 && nl < out.length - 1) out = out.slice(nl + 1);
	}
	return out;
}

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { [key: string]: JsonValue };

export interface BashResultLike {
	toolName: string;
	toolCallId: string;
	content: { type: string; text?: string }[];
	details?: unknown;
	/** 다른 도구(codemode, ctx.executeTool 등)가 부른 호출이면 채워진다. 이런 결과는 모델 컨텍스트에 들어가지 않는다. */
	parentToolCallId?: string;
	structuredContent?: JsonValue;
}

export interface CapProbe {
	v: 1;
	item: "bash-cap";
	toolCallId: string;
	originalBytes: number;
	originalLines: number;
	keptBytes: number;
	keptLines: number;
	fullOutputPath: string;
}

export interface CapOutcome {
	patch: { content: { type: "text"; text: string }[]; details: Record<string, unknown>; structuredContent?: JsonValue };
	probe: CapProbe;
}

export interface CapDeps {
	/** 전체 출력을 임시 파일에 쓰고 경로를 돌려준다. 실패하면 던진다. */
	saveFull(text: string): string;
}

export const defaultDeps: CapDeps = {
	saveFull(text) {
		const path = join(tmpdir(), `pi-bash-cap-${randomBytes(6).toString("hex")}.log`);
		writeFileSync(path, text, { mode: 0o600 });
		return path;
	},
};

/**
 * pi가 직접 줄였을 때 본문 끝에 붙이는 "[Showing ... Full output: PATH]" 꼬리표를 뗀다. pi가 쓰는 꼬리표 모양
 * (줄 범위 또는 한 줄 잘림, 저장 경로 또는 저장 실패)과 그 뒤에 붙는 상태 줄("Command exited with code N" 등)만 받아서,
 * 출력 안에 우연히 같은 모양의 줄이 있어도 꼬리표로 오인하지 않는다. 상태 줄은 본문 쪽에 남긴다.
 * `thrown`은 abort/timeout/종료 코드 없음으로 끝나 pi가 details를 비운 경우다. 그때는 꼬리표가 경로의 유일한 출처다.
 */
const FOOTER_RE =
	/^\n\n\[Showing (?:lines \d+-\d+ of \d+(?: \([^)\n]*limit\))?|last [^\n]*? of line \d+ \(line is [^)\n]*\))\. (?:Full output: ([^\n]+?)|Could not save the full output: [^\n]*)\](\n\nCommand (exited with code|aborted|timed out after|terminated without an exit code)[^\n]*)?$/;

function splitPiFooter(text: string): { body: string; path?: string; thrown: boolean } | undefined {
	// 뒤에서부터 "\n\n[Showing " 후보를 차례로 보며 끝까지 꼬리표 모양에 맞는 것만 고른다
	let at = text.lastIndexOf("\n\n[Showing ");
	while (at >= 0) {
		const m = FOOTER_RE.exec(text.slice(at));
		if (m) {
			const status = m[2] ?? "";
			return { body: text.slice(0, at) + status, path: m[1], thrown: m[3] !== undefined && m[3] !== "exited with code" };
		}
		at = at > 0 ? text.lastIndexOf("\n\n[Showing ", at - 1) : -1;
	}
	return undefined;
}

function detailsOf(details: unknown): { path?: string; error?: string; totalBytes?: number; totalLines?: number } {
	if (!details || typeof details !== "object") return {};
	const d = details as { fullOutputPath?: unknown; fullOutputError?: unknown; truncation?: { totalBytes?: unknown; totalLines?: unknown } };
	return {
		path: typeof d.fullOutputPath === "string" ? d.fullOutputPath : undefined,
		error: typeof d.fullOutputError === "string" ? d.fullOutputError : undefined,
		totalBytes: typeof d.truncation?.totalBytes === "number" ? d.truncation.totalBytes : undefined,
		totalLines: typeof d.truncation?.totalLines === "number" ? d.truncation.totalLines : undefined,
	};
}

const sizeText = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} bytes`);

/**
 * 한도를 넘는 bash 결과를 끝부분만 남긴 결과로 바꾼다. 줄일 필요가 없거나 줄여도 이득이 없거나 전체를 보존할 수 없으면 undefined.
 * 오류 결과도 같은 한도로 줄이되, 끝(종료 코드 줄, 마지막 오류)은 그대로 남는다.
 */
export function capBashResult(event: BashResultLike, cfg: CapConfig, deps: CapDeps = defaultDeps): CapOutcome | undefined {
	if (!cfg.enabled || event.toolName !== "bash") return undefined;
	// 다른 도구가 부른 호출의 결과는 스크립트가 받으며 모델 컨텍스트에 들어가지 않으므로 줄여도 이득이 없고, 스크립트가 쓰는 값만 깨진다
	if (event.parentToolCallId !== undefined) return undefined;
	if (event.content.length === 0 || event.content.some((c) => c.type !== "text" || typeof c.text !== "string")) return undefined;
	const received = event.content.map((c) => c.text as string).join("\n");
	const info = detailsOf(event.details);
	// pi가 전체를 저장하지 못했으면 받은 글이 이미 일부뿐이라 원본을 보존할 수 없다
	if (info.error) return undefined;
	// 꼬리표는 pi가 실제로 줄였다는 증거(details의 truncation·경로)가 있거나, 예외로 끝나 details가 빈 결과에서만 믿는다.
	// 그 밖의 같은 모양 줄은 출력 내용이다
	const found = splitPiFooter(received);
	const piTruncated = info.totalBytes !== undefined || info.totalLines !== undefined || info.path !== undefined;
	const footer = found && (piTruncated || found.thrown) ? found : undefined;
	// 꼬리표는 있는데 경로가 없으면 pi가 전체를 저장하지 못한 것이라 원본을 보존할 수 없다
	if (footer && !info.path && !footer.path) return undefined;
	const body = footer ? footer.body : received;
	if (bytesOf(body) <= cfg.maxBytes && linesOf(body) <= cfg.maxLines) return undefined;

	const kept = tailWithin(body, cfg.maxBytes, cfg.maxLines);
	const keptBodyBytes = bytesOf(kept);
	const keptBodyLines = linesOf(kept);
	const fullBytes = info.totalBytes ?? bytesOf(body);
	const fullLines = info.totalLines ?? linesOf(body);
	let path = info.path ?? footer?.path;
	if (!path) {
		try {
			path = deps.saveFull(received);
		} catch {
			return undefined;
		}
	}
	const header =
		`[bash output capped: omitted ${sizeText(fullBytes - keptBodyBytes)} (${Math.max(0, fullLines - keptBodyLines)} lines) of ${sizeText(fullBytes)}; ` +
		`showing the last ${keptBodyLines} lines / ${sizeText(keptBodyBytes)}. Full output: ${path}]`;
	const text = `${header}\n\n${kept}`;
	const originalBytes = bytesOf(received);
	const keptBytes = bytesOf(text);
	if (keptBytes >= originalBytes) return undefined;
	const base = event.details && typeof event.details === "object" ? (event.details as Record<string, unknown>) : {};
	return {
		patch: {
			content: [{ type: "text", text }],
			details: { ...base, fullOutputPath: path, ctxBashCap: true },
			// 내용만 바꾸면 pi가 structuredContent를 지운다. 스크립트가 쓰는 {output, exit_code} 값은 그대로 넘긴다
			...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
		},
		probe: {
			v: 1,
			item: "bash-cap",
			toolCallId: event.toolCallId,
			originalBytes,
			originalLines: linesOf(received),
			keptBytes,
			keptLines: linesOf(text),
			fullOutputPath: path,
		},
	};
}
