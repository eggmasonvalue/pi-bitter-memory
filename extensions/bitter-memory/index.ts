import * as path from "node:path";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	getAgentDir,
	truncateHead,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { attachArchiveScent, buildRecentSessionsSection } from "./scent.ts";
import { grepSessions, listSessions, readSession } from "./store.ts";

// ── Namespace ────────────────────────────────────────────────────────────────────────────────────

const SESSIONS_NAMESPACE = {
	name: "sessions",
	aliases: ["memory", "transcripts", "bitter_memory"],
	description: "List, search, and read Pi session transcripts (pre-compaction history and past sessions)",
	instructions: [
		"Forage raw Pi session transcripts on demand rather than relying on lossy summaries.",
		"- Scope defaults to the current working directory (excluding subagent/ runs unless includeSubagents:true). Pass path:'current' to target only the active session.",
		"- Tool outputs are excluded from sessions_grep and collapsed in session_read by default for high signal-to-noise; pass includeTools:true (or target one entryId with maxToolChars:0) to inspect full raw tool outputs.",
		"- In codemode, filter/slice results in JS and optionally compose with tools.subagent (e.g. tools:[] over extracted slices) for multi-session semantic synthesis.",
		"- Escape hatch: every returned path is an append-only Pi JSONL tree (id/parentId) and seq is its 1-based line number, so you can also inspect files directly with bash/rg/node or read(offset=seq).",
	].join("\n"),
};

const READ_ONLY_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

// ── Schemas ──────────────────────────────────────────────────────────────────────────────────────

const ListParams = Type.Object({
	cwd: Type.Optional(Type.String({ description: "Project working directory to list sessions for. Defaults to the current cwd." })),
	allProjects: Type.Optional(Type.Boolean({ description: "List sessions across all projects instead of only cwd. Default: false." })),
	includeSubagents: Type.Optional(Type.Boolean({ description: "Include child sessions under sessions/subagent/. Default: false." })),
	limit: Type.Optional(Type.Integer({ minimum: 0, description: "Max sessions to return, newest first (0 = uncapped). Default: 20." })),
});

const ListOutput = Type.Object({
	currentSession: Type.Optional(Type.String()),
	sessionsDir: Type.String(),
	sessions: Type.Array(
		Type.Object({
			path: Type.String(),
			id: Type.String(),
			name: Type.Optional(Type.String()),
			cwd: Type.String(),
			startedAt: Type.String(),
			updatedAt: Type.String(),
			sizeKB: Type.Integer(),
			entries: Type.Integer(),
			userTurns: Type.Integer(),
			assistantTurns: Type.Integer(),
			toolCalls: Type.Integer(),
			compactions: Type.Integer(),
			branchSummaries: Type.Integer(),
			firstPrompt: Type.Optional(Type.String()),
			isSubagent: Type.Optional(Type.Boolean()),
		}),
	),
});

const GrepParams = Type.Object({
	pattern: Type.String({ minLength: 1, description: "Regex pattern (or literal string when fixedStrings:true) to search for." }),
	path: Type.Optional(Type.String({ description: "Exact .jsonl session path, or 'current' for the active session. Omit to search all sessions for cwd (or all projects)." })),
	cwd: Type.Optional(Type.String({ description: "Project cwd to search when path is omitted. Defaults to current cwd." })),
	allProjects: Type.Optional(Type.Boolean({ description: "Search across all projects when path is omitted. Default: false." })),
	includeSubagents: Type.Optional(Type.Boolean({ description: "Include sessions/subagent/ logs. Default: false." })),
	includeTools: Type.Optional(Type.Boolean({ description: "Also search raw toolResult outputs. Default: false (searches dialogue, tool-call summaries, compactions, and labels)." })),
	includeThinking: Type.Optional(Type.Boolean({ description: "Also search assistant thinking blocks. Default: false." })),
	branchOnly: Type.Optional(Type.Boolean({ description: "Restrict matches to each session's active branch. Default: false (includes abandoned /tree branches)." })),
	caseSensitive: Type.Optional(Type.Boolean({ description: "Case-sensitive matching. Default: false." })),
	fixedStrings: Type.Optional(Type.Boolean({ description: "Treat pattern as a literal substring instead of a regex. Default: false." })),
	limit: Type.Optional(Type.Integer({ minimum: 0, description: "Max matches to return (0 = uncapped). Default: 30." })),
	snippetChars: Type.Optional(Type.Integer({ minimum: 0, description: "Snippet length centered on the match (0 = uncapped). Default: 300." })),
});

const GrepOutput = Type.Object({
	matches: Type.Array(
		Type.Object({
			path: Type.String(),
			sessionName: Type.Optional(Type.String()),
			entryId: Type.Optional(Type.String()),
			seq: Type.Integer({ description: "1-based line number in the JSONL file." }),
			role: Type.String(),
			toolName: Type.Optional(Type.String()),
			timestamp: Type.Optional(Type.String()),
			onActiveBranch: Type.Boolean(),
			snippet: Type.String(),
		}),
	),
	filesSearched: Type.Integer(),
	totalMatches: Type.Integer(),
	truncated: Type.Boolean(),
});

const ReadParams = Type.Object({
	path: Type.Optional(Type.String({ description: "Exact .jsonl session path, or 'current' for the active session. Default: 'current'." })),
	entryId: Type.Optional(Type.String({ description: "Center the slice around this entry ID (walks the branch containing it, including abandoned /tree branches)." })),
	before: Type.Optional(Type.Integer({ minimum: 0, description: "Readable entries before entryId. Default: 3." })),
	after: Type.Optional(Type.Integer({ minimum: 0, description: "Readable entries after entryId. Default: 5." })),
	fromSeq: Type.Optional(Type.Integer({ minimum: 1, description: "Start 1-based JSONL line number when slicing by range." })),
	toSeq: Type.Optional(Type.Integer({ minimum: 1, description: "End 1-based JSONL line number (inclusive) when slicing by range." })),
	limit: Type.Optional(Type.Integer({ minimum: 0, description: "Max readable entries to return for open-ended or tail reads (0 = uncapped; omitted with toSeq returns the full range). Default: 30." })),
	branchOnly: Type.Optional(Type.Boolean({ description: "Follow tree ancestry (active branch, or entryId's branch) instead of raw file order. Default: true." })),
	includeTools: Type.Optional(Type.Boolean({ description: "Include raw toolResult text instead of one-line summaries. Default: false." })),
	includeThinking: Type.Optional(Type.Boolean({ description: "Include assistant thinking blocks. Default: false." })),
	maxToolChars: Type.Optional(Type.Integer({ minimum: 0, description: "Max chars per toolResult when includeTools:true (0 = uncapped). Default: 4000." })),
	maxTextChars: Type.Optional(Type.Integer({ minimum: 0, description: "Max chars per text entry (0 = uncapped). Default: 8000." })),
});

const ReadOutput = Type.Object({
	path: Type.String(),
	id: Type.Optional(Type.String()),
	name: Type.Optional(Type.String()),
	cwd: Type.Optional(Type.String()),
	totalEntries: Type.Integer(),
	compactions: Type.Array(
		Type.Object({
			seq: Type.Integer(),
			id: Type.String(),
			firstKeptEntryId: Type.String(),
			timestamp: Type.String(),
			tokensBefore: Type.Optional(Type.Integer()),
		}),
	),
	entries: Type.Array(
		Type.Object({
			seq: Type.Integer({ description: "1-based line number in the JSONL file." }),
			id: Type.Optional(Type.String()),
			parentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
			type: Type.String(),
			role: Type.Optional(Type.String()),
			toolName: Type.Optional(Type.String()),
			isError: Type.Optional(Type.Boolean()),
			timestamp: Type.Optional(Type.String()),
			onActiveBranch: Type.Boolean(),
			text: Type.String(),
			toolCalls: Type.Optional(Type.Array(Type.String())),
			rawChars: Type.Optional(Type.Integer()),
		}),
	),
});

// ── Text Formatters (fallback when called directly via tool_search) ──────────────────────────────

function formatListText(result: ReturnType<typeof listSessions>): string {
	if (result.sessions.length === 0) return `No sessions found in ${result.sessionsDir}.`;
	const header = result.currentSession ? `Current: ${result.currentSession}\n` : "";
	const rows = result.sessions.map((s) => {
		const start = s.startedAt.slice(0, 10);
		const end = s.updatedAt.slice(0, 10);
		const dates = start !== end ? `${start}..${end}` : end;
		const title = s.name ?? s.firstPrompt ?? "(untitled)";
		const stats = [
			`${s.userTurns} turns`,
			s.toolCalls ? `${s.toolCalls} tools` : undefined,
			s.compactions ? `${s.compactions} compactions` : undefined,
			`${s.sizeKB}KB`,
		].filter(Boolean).join(", ");
		return `- ${dates} [${stats}] ${title}\n  ${s.path}`;
	});
	return `${header}${rows.join("\n")}`;
}

function formatGrepText(result: ReturnType<typeof grepSessions>): string {
	if (result.matches.length === 0) return `No matches across ${result.filesSearched} session(s).`;
	const rows = result.matches.map((m) => {
		const tag = m.toolName ? `${m.role}:${m.toolName}` : m.role;
		const loc = `${path.basename(m.path)}:${m.seq}${m.entryId ? ` (${m.entryId})` : ""}`;
		const branch = m.onActiveBranch ? "" : " [off-branch]";
		return `[${loc} ${tag}${branch}] ${m.snippet}`;
	});
	const tail = result.truncated ? `\n…showing ${result.matches.length} of ${result.totalMatches} matches` : "";
	return `${rows.join("\n")}${tail}`;
}

function formatReadText(result: ReturnType<typeof readSession>): string {
	const head = `${result.path} (${result.totalEntries} lines, ${result.compactions.length} compaction(s))`;
	const rows = result.entries.map((e) => {
		const tag = e.toolName ? `${e.role}:${e.toolName}` : (e.role ?? e.type);
		const id = e.id ? ` ${e.id}` : "";
		const calls = e.toolCalls?.length ? `\n  calls: ${e.toolCalls.join("; ")}` : "";
		return `[seq=${e.seq}${id} ${tag}] ${e.text}${calls}`;
	});
	return `${head}\n\n${rows.join("\n\n")}`;
}

/** Cap direct-call text fallback at Pi's standard limits while keeping structuredContent uncapped for codemode. */
function capDirectText(text: string): string {
	const capped = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	if (!capped.truncated) return text;
	return `${capped.content}\n\n[Output truncated: ${capped.outputLines} of ${capped.totalLines} lines, ${capped.outputBytes} of ${capped.totalBytes} bytes.]`;
}

// ── Extension Entry ──────────────────────────────────────────────────────────────────────────────

const DEFAULT_RECENT_SESSIONS = 5;

function readRecentSessionsCap(pi: ExtensionAPI): number {
	const raw = (pi.getSettings?.() as { bitterMemory?: { recentSessions?: unknown } } | undefined)?.bitterMemory?.recentSessions;
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
	return DEFAULT_RECENT_SESSIONS;
}

export default function bitterMemoryExtension(pi: ExtensionAPI) {
	const getSessionsRoot = () => path.join(getAgentDir(), "sessions");
	// Frozen once per session so the prompt section never drifts mid-session and invalidates cache.
	let cachedRecentSection: string | null | undefined;

	pi.on("session_start", () => {
		cachedRecentSection = undefined;
	});

	pi.on("session_shutdown", () => {
		cachedRecentSection = undefined;
	});

	// Rung 0a: frozen L1 scent header of prior workspace sessions via diffed system prompt section.
	pi.on("before_agent_start", (event, ctx) => {
		const cap = readRecentSessionsCap(pi);
		if (cap <= 0) {
			delete event.systemPromptOptions.sections["recent_sessions"];
			return;
		}
		if (cachedRecentSection === undefined) {
			const currentSessionFile = ctx.sessionManager.getSessionFile();
			const listed = listSessions({
				sessionsRoot: getSessionsRoot(),
				cwd: ctx.cwd,
				customSessionDir: ctx.sessionManager.getCustomSessionDir(),
				currentSessionFile,
				limit: cap + 4,
			});
			cachedRecentSection =
				buildRecentSessionsSection({
					sessionsDir: listed.sessionsDir,
					sessions: listed.sessions,
					currentSessionFile,
					maxSessions: cap,
				}) ?? null;
		}
		if (cachedRecentSection) {
			event.systemPromptOptions.sections["recent_sessions"] = cachedRecentSection;
		} else {
			delete event.systemPromptOptions.sections["recent_sessions"];
		}
	});

	// Rung 0b: attach lossless archive pointers onto projected compaction & branch summaries.
	pi.on("context", (event, ctx) => {
		const updated = attachArchiveScent(event.messages as any[], {
			sessionFile: ctx.sessionManager.getSessionFile(),
			branchEntries: ctx.sessionManager.getBranch(),
		});
		return updated ? { messages: updated as typeof event.messages } : undefined;
	});

	// Rung 1: thin, deferred codemode-friendly JSONL foraging tools.
	pi.registerTool({
		name: "sessions_list",
		label: "Sessions List",
		description: "List Pi session JSONL files with dates, names, compaction counts, and first prompts.",
		exposure: "deferred",
		namespace: SESSIONS_NAMESPACE,
		annotations: READ_ONLY_ANNOTATIONS,
		parameters: ListParams,
		outputSchema: ListOutput,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = listSessions({
				sessionsRoot: getSessionsRoot(),
				cwd: params.cwd ?? ctx.cwd,
				customSessionDir: params.cwd ? undefined : ctx.sessionManager.getCustomSessionDir(),
				currentSessionFile: ctx.sessionManager.getSessionFile(),
				allProjects: params.allProjects,
				includeSubagents: params.includeSubagents,
				limit: params.limit,
			});
			return {
				content: [{ type: "text", text: capDirectText(formatListText(result)) }],
				structuredContent: result,
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "sessions_grep",
		label: "Sessions Grep",
		description: "Search Pi session transcripts cleanly (excludes giant toolResult/system blobs by default) and return matching snippets (newest sessions first) with entryId and 1-based JSONL line numbers (seq).",
		exposure: "deferred",
		namespace: SESSIONS_NAMESPACE,
		annotations: READ_ONLY_ANNOTATIONS,
		parameters: GrepParams,
		outputSchema: GrepOutput,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = grepSessions({
				sessionsRoot: getSessionsRoot(),
				pattern: params.pattern,
				path: params.path,
				cwd: params.cwd ?? ctx.cwd,
				customSessionDir: params.cwd ? undefined : ctx.sessionManager.getCustomSessionDir(),
				currentSessionFile: ctx.sessionManager.getSessionFile(),
				allProjects: params.allProjects,
				includeSubagents: params.includeSubagents,
				includeTools: params.includeTools,
				includeThinking: params.includeThinking,
				branchOnly: params.branchOnly,
				caseSensitive: params.caseSensitive,
				fixedStrings: params.fixedStrings,
				limit: params.limit,
				snippetChars: params.snippetChars,
			});
			return {
				content: [{ type: "text", text: capDirectText(formatGrepText(result)) }],
				structuredContent: result,
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "session_read",
		label: "Session Read",
		description: "Read a clean slice of a Pi session JSONL by entryId or 1-based line range (seq), preserving tree ancestry and collapsing giant tool outputs unless opted in.",
		exposure: "deferred",
		namespace: SESSIONS_NAMESPACE,
		annotations: READ_ONLY_ANNOTATIONS,
		parameters: ReadParams,
		outputSchema: ReadOutput,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = readSession({
				path: params.path,
				currentSessionFile: ctx.sessionManager.getSessionFile(),
				entryId: params.entryId,
				before: params.before,
				after: params.after,
				fromSeq: params.fromSeq,
				toSeq: params.toSeq,
				limit: params.limit,
				branchOnly: params.branchOnly,
				includeTools: params.includeTools,
				includeThinking: params.includeThinking,
				maxToolChars: params.maxToolChars,
				maxTextChars: params.maxTextChars,
			});
			return {
				content: [{ type: "text", text: capDirectText(formatReadText(result)) }],
				structuredContent: result,
				details: result,
			};
		},
	});
}
