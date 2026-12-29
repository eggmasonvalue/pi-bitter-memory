import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// ── Types ────────────────────────────────────────────────────────────────────────────────────────

export interface SessionSummary {
	path: string;
	id: string;
	name?: string;
	cwd: string;
	startedAt: string;
	updatedAt: string;
	sizeKB: number;
	entries: number;
	userTurns: number;
	assistantTurns: number;
	toolCalls: number;
	compactions: number;
	branchSummaries: number;
	firstPrompt?: string;
	isSubagent?: boolean;
}

export interface ListSessionsOptions {
	sessionsRoot: string;
	cwd?: string;
	customSessionDir?: string;
	currentSessionFile?: string;
	allProjects?: boolean;
	includeSubagents?: boolean;
	limit?: number;
}

export interface ListSessionsResult {
	currentSession?: string;
	sessionsDir: string;
	sessions: SessionSummary[];
}

export interface GrepMatch {
	path: string;
	sessionName?: string;
	entryId?: string;
	seq: number;
	role: string;
	toolName?: string;
	timestamp?: string;
	onActiveBranch: boolean;
	snippet: string;
}

export interface GrepSessionsOptions {
	sessionsRoot: string;
	pattern: string;
	path?: string;
	cwd?: string;
	customSessionDir?: string;
	currentSessionFile?: string;
	allProjects?: boolean;
	includeSubagents?: boolean;
	includeTools?: boolean;
	includeThinking?: boolean;
	branchOnly?: boolean;
	caseSensitive?: boolean;
	fixedStrings?: boolean;
	limit?: number;
	snippetChars?: number;
}

export interface GrepSessionsResult {
	matches: GrepMatch[];
	filesSearched: number;
	totalMatches: number;
	truncated: boolean;
}

export interface CompactionMarker {
	seq: number;
	id: string;
	firstKeptEntryId: string;
	timestamp: string;
	tokensBefore?: number;
}

export interface ReadEntry {
	seq: number;
	id?: string;
	parentId?: string | null;
	type: string;
	role?: string;
	toolName?: string;
	isError?: boolean;
	timestamp?: string;
	onActiveBranch: boolean;
	text: string;
	toolCalls?: string[];
	rawChars?: number;
}

export interface ReadSessionOptions {
	path?: string;
	currentSessionFile?: string;
	entryId?: string;
	before?: number;
	after?: number;
	fromSeq?: number;
	toSeq?: number;
	limit?: number;
	branchOnly?: boolean;
	includeTools?: boolean;
	includeThinking?: boolean;
	maxToolChars?: number;
	maxTextChars?: number;
}

export interface ReadSessionResult {
	path: string;
	id?: string;
	name?: string;
	cwd?: string;
	totalEntries: number;
	compactions: CompactionMarker[];
	entries: ReadEntry[];
}

// ── Path & Discovery Helpers ─────────────────────────────────────────────────────────────────────

const SUMMARY_ARG_MAX_CHARS = 140;

/** Matches Pi's `getDefaultSessionDirPath` encoding under `<agentDir>/sessions/`. */
export function encodeSessionDir(cwd: string, sessionsRoot: string): string {
	const resolved = path.resolve(cwd);
	const safePath = `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return path.join(sessionsRoot, safePath);
}

export function resolveSessionPath(input: string | undefined, currentSessionFile?: string): string {
	const raw = input?.trim();
	if (!raw || raw === "current") {
		if (!currentSessionFile) {
			throw new Error("No active persistent session file (ephemeral session). Pass an explicit session path.");
		}
		return path.resolve(currentSessionFile);
	}
	const expanded =
		raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")
			? path.join(os.homedir(), raw.slice(2))
			: raw;
	return path.resolve(expanded);
}

interface CandidateFile {
	path: string;
	mtimeMs: number;
	size: number;
	isSubagent: boolean;
}

function collectJsonlFiles(dir: string, isSubagent: boolean, out: CandidateFile[]): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
		const fullPath = path.join(dir, entry.name);
		try {
			const stat = fs.statSync(fullPath);
			out.push({ path: fullPath, mtimeMs: stat.mtimeMs, size: stat.size, isSubagent });
		} catch {
			// Skip vanished or unreadable files.
		}
	}
}

export function discoverSessionFiles(options: {
	sessionsRoot: string;
	cwd?: string;
	customSessionDir?: string;
	allProjects?: boolean;
	includeSubagents?: boolean;
}): { sessionsDir: string; files: CandidateFile[] } {
	const { sessionsRoot, cwd, customSessionDir, allProjects = false, includeSubagents = false } = options;
	const seen = new Set<string>();
	const files: CandidateFile[] = [];
	const pushUnique = (list: CandidateFile[]) => {
		for (const item of list) {
			const key = process.platform === "win32" ? item.path.toLowerCase() : item.path;
			if (seen.has(key)) continue;
			seen.add(key);
			files.push(item);
		}
	};

	const targetDir = allProjects
		? sessionsRoot
		: customSessionDir
			? path.resolve(customSessionDir)
			: cwd
				? encodeSessionDir(cwd, sessionsRoot)
				: sessionsRoot;

	if (allProjects) {
		let dirs: fs.Dirent[] = [];
		try {
			dirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
		} catch {
			dirs = [];
		}
		const batch: CandidateFile[] = [];
		// Also pick up any flat .jsonl files directly under sessionsRoot.
		collectJsonlFiles(sessionsRoot, false, batch);
		for (const entry of dirs) {
			if (!entry.isDirectory()) continue;
			if (entry.name === "subagent") continue;
			collectJsonlFiles(path.join(sessionsRoot, entry.name), false, batch);
		}
		pushUnique(batch);
	} else {
		const batch: CandidateFile[] = [];
		collectJsonlFiles(targetDir, false, batch);
		// If a customSessionDir was supplied, also check the standard cwd dir when it differs.
		if (customSessionDir && cwd) {
			const defaultDir = encodeSessionDir(cwd, sessionsRoot);
			if (defaultDir !== targetDir) collectJsonlFiles(defaultDir, false, batch);
		}
		pushUnique(batch);
	}

	if (includeSubagents) {
		const subRoot = path.join(sessionsRoot, "subagent");
		const batch: CandidateFile[] = [];
		let runs: fs.Dirent[] = [];
		try {
			runs = fs.readdirSync(subRoot, { withFileTypes: true });
		} catch {
			runs = [];
		}
		for (const run of runs) {
			if (run.isDirectory()) collectJsonlFiles(path.join(subRoot, run.name), true, batch);
		}
		pushUnique(batch);
	}

	files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return { sessionsDir: targetDir, files };
}

// ── Text & Tool Formatting ───────────────────────────────────────────────────────────────────────

type ContentBlock = {
	type: string;
	text?: string;
	thinking?: string;
	redacted?: boolean;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
};

function singleLine(text: string, maxChars: number): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (maxChars <= 0 || compact.length <= maxChars) return compact;
	return `${compact.slice(0, Math.max(1, maxChars - 1))}…`;
}

function truncateText(text: string, maxChars: number): string {
	if (maxChars <= 0 || text.length <= maxChars) return text;
	const omitted = text.length - maxChars;
	return `${text.slice(0, maxChars)}\n…[${omitted} chars omitted]`;
}

function extractBlocksText(content: unknown, includeThinking = false): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as ContentBlock[]) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
			parts.push(block.text.trim());
		} else if (includeThinking && block.type === "thinking" && !block.redacted && typeof block.thinking === "string" && block.thinking.trim()) {
			parts.push(`[Thinking]: ${block.thinking.trim()}`);
		}
	}
	return parts.join("\n").trim();
}

/** First-class support for `tool-descriptions` (`args.description`) with clean single-line fallbacks. */
export function summarizeToolArgs(args: Record<string, unknown> | undefined): string {
	if (!args || typeof args !== "object") return "";
	if (typeof args.description === "string" && args.description.trim()) {
		return singleLine(args.description, SUMMARY_ARG_MAX_CHARS);
	}
	for (const key of ["path", "file", "filePath", "command", "query", "pattern", "action", "task", "url"]) {
		if (typeof args[key] === "string" && (args[key] as string).trim()) {
			return singleLine(args[key] as string, SUMMARY_ARG_MAX_CHARS);
		}
	}
	if (Array.isArray(args.paths) && args.paths.length > 0) {
		return singleLine(args.paths.join(", "), SUMMARY_ARG_MAX_CHARS);
	}
	if (Array.isArray(args.urls) && args.urls.length > 0) {
		return singleLine(args.urls.join(", "), SUMMARY_ARG_MAX_CHARS);
	}
	try {
		const raw = JSON.stringify(args);
		return raw && raw !== "{}" ? singleLine(raw, SUMMARY_ARG_MAX_CHARS) : "";
	} catch {
		return "";
	}
}

interface ToolOutcomeInfo {
	outcome?: string;
	rawChars: number;
	isError: boolean;
	seq: number;
	entryId?: string;
}

function formatToolCallRecord(name: string, args: Record<string, unknown> | undefined, info?: ToolOutcomeInfo): string {
	const summary = summarizeToolArgs(args);
	const status = info
		? [info.outcome, info.rawChars > 0 ? `${info.rawChars} chars` : undefined].filter(Boolean).join(", ")
		: undefined;
	const ref = info
		? ` [result seq=${info.seq}${info.entryId ? ` id=${info.entryId}` : ""}]`
		: "";
	return `[${name}]${summary ? ` ${summary}` : ""}${status ? ` → ${status}` : ""}${ref}`;
}

// ── JSONL Parsing & Tree Resolution ──────────────────────────────────────────────────────────────

interface RawEntry {
	type: string;
	id?: string;
	parentId?: string | null;
	timestamp?: string;
	cwd?: string;
	name?: string;
	summary?: string;
	firstKeptEntryId?: string;
	tokensBefore?: number;
	fromId?: string;
	targetId?: string;
	label?: string;
	content?: unknown;
	customType?: string;
	message?: {
		role?: string;
		content?: unknown;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
		command?: string;
		output?: string;
		exitCode?: number;
		cancelled?: boolean;
		details?: { outcome?: unknown };
	};
}

interface ParsedLine {
	seq: number;
	entry: RawEntry;
}

interface ParsedSession {
	path: string;
	id?: string;
	cwd?: string;
	startedAt?: string;
	updatedAt?: string;
	name?: string;
	totalLines: number;
	lines: ParsedLine[];
	byId: Map<string, ParsedLine>;
	children: Map<string, ParsedLine[]>;
	activeBranchIds: Set<string>;
	activeBranch: ParsedLine[];
	compactions: CompactionMarker[];
	toolOutcomes: Map<string, ToolOutcomeInfo>;
	toolCallSummaries: Map<string, string>;
}

/** Lightweight header/id extractor for skipped toolResult lines so active-branch tracking stays exact. */
function parseStubMeta(line: string): { id?: string; parentId?: string | null } {
	const head = line.slice(0, 240);
	const idMatch = /"id"\s*:\s*"([^"]+)"/.exec(head);
	const parentNull = /"parentId"\s*:\s*null/.test(head);
	const parentMatch = parentNull ? null : /"parentId"\s*:\s*"([^"]+)"/.exec(head);
	return {
		id: idMatch?.[1],
		parentId: parentNull ? null : parentMatch?.[1],
	};
}

function topLevelMessageRole(line: string): string | undefined {
	const head = line.slice(0, 320);
	if (!/^\{\s*"type"\s*:\s*"message"/.test(head)) return undefined;
	return /"message"\s*:\s*\{\s*"role"\s*:\s*"([^"]+)"/.exec(head)?.[1];
}

function isToolResultLine(line: string): boolean {
	return topLevelMessageRole(line) === "toolResult";
}

function isSystemMessageLine(line: string): boolean {
	return topLevelMessageRole(line) === "system";
}

function buildActiveBranch(
	nodes: { seq: number; id?: string; parentId?: string | null }[],
): Set<string> {
	const byId = new Map<string, { id: string; parentId?: string | null }>();
	let lastId: string | undefined;
	for (const node of nodes) {
		if (!node.id) continue;
		byId.set(node.id, { id: node.id, parentId: node.parentId });
		lastId = node.id;
	}
	const active = new Set<string>();
	let cur = lastId;
	const guard = byId.size + 1;
	let steps = 0;
	while (cur && steps++ < guard) {
		if (active.has(cur)) break;
		active.add(cur);
		cur = byId.get(cur)?.parentId ?? undefined;
	}
	return active;
}

export function parseSessionFile(filePath: string): ParsedSession {
	const raw = fs.readFileSync(filePath, "utf8");
	const rawLines = raw.split(/\r?\n/);
	// Ignore trailing empty line after final newline.
	const totalLines = rawLines.length > 0 && rawLines[rawLines.length - 1] === "" ? rawLines.length - 1 : rawLines.length;

	const lines: ParsedLine[] = [];
	const byId = new Map<string, ParsedLine>();
	const children = new Map<string, ParsedLine[]>();
	const compactions: CompactionMarker[] = [];
	const toolOutcomes = new Map<string, ToolOutcomeInfo>();
	const toolCallSummaries = new Map<string, string>();

	let id: string | undefined;
	let cwd: string | undefined;
	let startedAt: string | undefined;
	let updatedAt: string | undefined;
	let name: string | undefined;

	for (let i = 0; i < totalLines; i++) {
		const text = rawLines[i];
		if (!text || !text.trim()) continue;
		let entry: RawEntry;
		try {
			entry = JSON.parse(text) as RawEntry;
		} catch {
			continue;
		}
		const seq = i + 1;
		if (entry.type === "session") {
			id = entry.id ?? id;
			cwd = entry.cwd ?? cwd;
			startedAt = entry.timestamp ?? startedAt;
			updatedAt = entry.timestamp ?? updatedAt;
			continue;
		}
		if (entry.timestamp) updatedAt = entry.timestamp;
		if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
			name = entry.name.trim();
		}
		if (entry.type === "compaction" && entry.id) {
			compactions.push({
				seq,
				id: entry.id,
				firstKeptEntryId: entry.firstKeptEntryId ?? entry.id,
				timestamp: entry.timestamp ?? "",
				...(typeof entry.tokensBefore === "number" ? { tokensBefore: entry.tokensBefore } : {}),
			});
		}

		const parsed: ParsedLine = { seq, entry };
		lines.push(parsed);
		if (entry.id) {
			byId.set(entry.id, parsed);
			if (entry.parentId) {
				const list = children.get(entry.parentId) ?? [];
				list.push(parsed);
				children.set(entry.parentId, list);
			}
		}

		if (entry.type === "message" && entry.message) {
			if (entry.message.role === "assistant" && Array.isArray(entry.message.content)) {
				for (const block of entry.message.content as ContentBlock[]) {
					if (block?.type === "toolCall" && block.id && block.name) {
						const summary = summarizeToolArgs(block.arguments);
						if (summary) toolCallSummaries.set(block.id, summary);
					}
				}
			} else if (entry.message.role === "toolResult" && entry.message.toolCallId) {
				const resultText = extractBlocksText(entry.message.content, false);
				const detailsOutcome = entry.message.details?.outcome;
				const outcome =
					typeof detailsOutcome === "string" && detailsOutcome
						? detailsOutcome
						: entry.message.isError
							? "error"
							: undefined;
				toolOutcomes.set(entry.message.toolCallId, {
					outcome,
					rawChars: resultText.length,
					isError: Boolean(entry.message.isError),
					seq,
					...(entry.id ? { entryId: entry.id } : {}),
				});
			}
		}
	}

	const activeBranchIds = buildActiveBranch(
		lines.map((l) => ({ seq: l.seq, id: l.entry.id, parentId: l.entry.parentId })),
	);
	// Version 1 legacy sessions have no ids; treat all entries as active.
	const hasTreeIds = activeBranchIds.size > 0;
	const activeBranch = hasTreeIds
		? lines.filter((l) => !l.entry.id || activeBranchIds.has(l.entry.id))
		: lines;

	return {
		path: filePath,
		id,
		cwd,
		startedAt,
		updatedAt,
		name,
		totalLines,
		lines,
		byId,
		children,
		activeBranchIds,
		activeBranch,
		compactions,
		toolOutcomes,
		toolCallSummaries,
	};
}

/** Reconstruct the branch passing through `targetId`: ancestors back to root + latest descendant tail. */
function branchThroughEntry(session: ParsedSession, targetId: string): ParsedLine[] | undefined {
	const target = session.byId.get(targetId);
	if (!target) return undefined;

	const ancestors: ParsedLine[] = [];
	const seen = new Set<string>();
	let cur: ParsedLine | undefined = target;
	while (cur) {
		if (cur.entry.id && seen.has(cur.entry.id)) break;
		if (cur.entry.id) seen.add(cur.entry.id);
		ancestors.push(cur);
		cur = cur.entry.parentId ? session.byId.get(cur.entry.parentId) : undefined;
	}
	ancestors.reverse();

	const descendants: ParsedLine[] = [];
	let tailId = target.entry.id;
	while (tailId) {
		const kids = session.children.get(tailId);
		if (!kids || kids.length === 0) break;
		// Prefer a child on the active branch when available, otherwise take the latest child.
		const next = kids.find((k) => k.entry.id && session.activeBranchIds.has(k.entry.id)) ?? kids[kids.length - 1];
		if (next.entry.id && seen.has(next.entry.id)) break;
		if (next.entry.id) seen.add(next.entry.id);
		descendants.push(next);
		tailId = next.entry.id;
	}

	return [...ancestors, ...descendants];
}

// ── Format One Entry ─────────────────────────────────────────────────────────────────────────────

function formatEntryForRead(
	parsed: ParsedLine,
	session: ParsedSession,
	options: {
		includeTools: boolean;
		includeThinking: boolean;
		maxToolChars: number;
		maxTextChars: number;
		targetEntryId?: string;
	},
): ReadEntry | undefined {
	const { seq, entry } = parsed;
	const onActiveBranch = session.activeBranchIds.size === 0 || !entry.id || session.activeBranchIds.has(entry.id);
	const base = {
		seq,
		...(entry.id ? { id: entry.id } : {}),
		...(entry.parentId !== undefined ? { parentId: entry.parentId } : {}),
		type: entry.type,
		...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
		onActiveBranch,
	};

	if (entry.type === "message" && entry.message) {
		const msg = entry.message;
		const role = msg.role ?? "unknown";
		if (role === "system") return undefined;

		if (role === "user") {
			const text = extractBlocksText(msg.content, false);
			if (!text) return undefined;
			return { ...base, role, text: truncateText(text, options.maxTextChars) };
		}

		if (role === "assistant") {
			const text = extractBlocksText(msg.content, options.includeThinking);
			const toolCalls: string[] = [];
			if (Array.isArray(msg.content)) {
				for (const block of msg.content as ContentBlock[]) {
					if (block?.type === "toolCall" && block.name) {
						const outcome = block.id ? session.toolOutcomes.get(block.id) : undefined;
						toolCalls.push(formatToolCallRecord(block.name, block.arguments, outcome));
					}
				}
			}
			if (!text && toolCalls.length === 0) return undefined;
			return {
				...base,
				role,
				text: truncateText(text, options.maxTextChars),
				...(toolCalls.length > 0 ? { toolCalls } : {}),
			};
		}

		if (role === "toolResult") {
			// When includeTools is false, tool call outcomes & result seq/id pointers already live on the
			// assistant turn's toolCalls array; omit duplicate stubs unless entryId explicitly targets it.
			if (!options.includeTools && (!options.targetEntryId || entry.id !== options.targetEntryId)) {
				return undefined;
			}
			const toolName = msg.toolName ?? "tool";
			const rawText = extractBlocksText(msg.content, false);
			const rawChars = rawText.length;
			const callSummary = msg.toolCallId ? session.toolCallSummaries.get(msg.toolCallId) : undefined;
			const outcome = msg.toolCallId ? session.toolOutcomes.get(msg.toolCallId)?.outcome : msg.isError ? "error" : undefined;

			if (!options.includeTools) {
				const header = `[${toolName}]${callSummary ? ` ${callSummary}` : ""}${outcome ? ` → ${outcome}` : ""} (${rawChars} chars; pass includeTools:true to inspect)`;
				return {
					...base,
					role,
					toolName,
					...(msg.isError ? { isError: true } : {}),
					text: header,
					rawChars,
				};
			}

			return {
				...base,
				role,
				toolName,
				...(msg.isError ? { isError: true } : {}),
				text: truncateText(rawText, options.maxToolChars),
				rawChars,
			};
		}

		if (role === "bashExecution") {
			const cmd = singleLine(msg.command ?? "", SUMMARY_ARG_MAX_CHARS);
			const out = msg.output ?? "";
			const status = msg.cancelled ? "aborted" : msg.exitCode ? `exit ${msg.exitCode}` : undefined;
			const head = `$ ${cmd}${status ? ` → ${status}` : ""}`;
			const body = options.includeTools && out ? `${head}\n${truncateText(out, options.maxToolChars)}` : `${head} (${out.length} chars)`;
			return { ...base, role, text: body, rawChars: out.length };
		}

		const fallback = extractBlocksText(msg.content, false);
		if (!fallback) return undefined;
		return { ...base, role, text: truncateText(fallback, options.maxTextChars) };
	}

	if (entry.type === "compaction") {
		const meta = `[Compaction tokensBefore=${entry.tokensBefore ?? "?"} firstKeptEntryId=${entry.firstKeptEntryId ?? "?"}]`;
		const body = `${meta}\n${entry.summary ?? ""}`.trim();
		return { ...base, role: "compaction", text: truncateText(body, options.maxTextChars) };
	}

	if (entry.type === "branch_summary") {
		const meta = `[Branch summary from=${entry.fromId ?? "?"}]`;
		const body = `${meta}\n${entry.summary ?? ""}`.trim();
		return { ...base, role: "branch_summary", text: truncateText(body, options.maxTextChars) };
	}

	if (entry.type === "custom_message") {
		const text = extractBlocksText(entry.content, false);
		if (!text) return undefined;
		return { ...base, role: "custom_message", text: truncateText(text, options.maxTextChars) };
	}

	if (entry.type === "label" && entry.label) {
		return { ...base, role: "label", text: `[Label on ${entry.targetId ?? "?"}]: ${entry.label}` };
	}

	if (entry.type === "session_info" && entry.name) {
		return { ...base, role: "session_info", text: `[Session named]: ${entry.name}` };
	}

	return undefined;
}

// ── Public Operations ────────────────────────────────────────────────────────────────────────────

export function inspectSessionMetadata(file: CandidateFile): SessionSummary | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(file.path, "utf8");
	} catch {
		return undefined;
	}
	const rawLines = raw.split(/\r?\n/);
	const entries = rawLines.length > 0 && rawLines[rawLines.length - 1] === "" ? rawLines.length - 1 : rawLines.length;

	let id = path.basename(file.path, ".jsonl");
	let cwd = "";
	let startedAt = new Date(file.mtimeMs).toISOString();
	let updatedAt = new Date(file.mtimeMs).toISOString();
	let name: string | undefined;
	let firstPrompt: string | undefined;
	let userTurns = 0;
	let assistantTurns = 0;
	let toolCalls = 0;
	let compactions = 0;
	let branchSummaries = 0;

	for (let i = 0; i < entries; i++) {
		const line = rawLines[i];
		if (!line) continue;
		// Count toolResult lines without JSON.parsing multi-megabyte payloads.
		if (i > 0 && isToolResultLine(line)) {
			toolCalls++;
			continue;
		}
		if (i > 0 && isSystemMessageLine(line)) continue;
		let entry: RawEntry;
		try {
			entry = JSON.parse(line) as RawEntry;
		} catch {
			continue;
		}
		if (entry.type === "session") {
			if (entry.id) id = entry.id;
			if (entry.cwd) cwd = entry.cwd;
			if (entry.timestamp) startedAt = entry.timestamp;
		} else {
			if (entry.timestamp) updatedAt = entry.timestamp;
			if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
				name = entry.name.trim();
			} else if (entry.type === "compaction") {
				compactions++;
			} else if (entry.type === "branch_summary") {
				branchSummaries++;
			} else if (entry.type === "message") {
				if (entry.message?.role === "user") {
					userTurns++;
					if (!firstPrompt) {
						const text = extractBlocksText(entry.message.content, false);
						if (text) firstPrompt = singleLine(text, 160);
					}
				} else if (entry.message?.role === "assistant") {
					assistantTurns++;
				}
			}
		}
	}

	return {
		path: file.path,
		id,
		...(name ? { name } : {}),
		cwd,
		startedAt,
		updatedAt,
		sizeKB: Math.round(file.size / 1024),
		entries,
		userTurns,
		assistantTurns,
		toolCalls,
		compactions,
		branchSummaries,
		...(firstPrompt ? { firstPrompt } : {}),
		...(file.isSubagent ? { isSubagent: true } : {}),
	};
}

export function listSessions(options: ListSessionsOptions): ListSessionsResult {
	const rawLimit = options.limit ?? 20;
	const limit = rawLimit <= 0 ? Number.POSITIVE_INFINITY : rawLimit;
	const { sessionsDir, files } = discoverSessionFiles({
		sessionsRoot: options.sessionsRoot,
		cwd: options.cwd,
		customSessionDir: options.customSessionDir,
		allProjects: options.allProjects,
		includeSubagents: options.includeSubagents,
	});

	const sessions: SessionSummary[] = [];
	for (const file of files.slice(0, limit)) {
		const meta = inspectSessionMetadata(file);
		if (meta) sessions.push(meta);
	}

	return {
		...(options.currentSessionFile ? { currentSession: path.resolve(options.currentSessionFile) } : {}),
		sessionsDir,
		sessions,
	};
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSnippet(text: string, matchIndex: number, matchLength: number, maxChars: number): string {
	if (maxChars <= 0 || text.length <= maxChars) return text.replace(/\s+/g, " ").trim();
	const budget = maxChars;
	const half = Math.floor(Math.max(0, budget - matchLength) / 2);
	const start = Math.max(0, matchIndex - half);
	const end = Math.min(text.length, start + budget);
	const adjustedStart = Math.max(0, end - budget);
	const slice = text.slice(adjustedStart, end).replace(/\s+/g, " ").trim();
	return `${adjustedStart > 0 ? "…" : ""}${slice}${end < text.length ? "…" : ""}`;
}

export function grepSessions(options: GrepSessionsOptions): GrepSessionsResult {
	if (!options.pattern) throw new Error("`pattern` must not be empty.");
	const source = options.fixedStrings ? escapeRegExp(options.pattern) : options.pattern;
	let regex: RegExp;
	try {
		regex = new RegExp(source, options.caseSensitive ? "" : "i");
	} catch (error) {
		throw new Error(`Invalid regex pattern: ${(error as Error).message}`);
	}

	const includeTools = options.includeTools ?? false;
	const includeThinking = options.includeThinking ?? false;
	const branchOnly = options.branchOnly ?? false;
	const rawLimit = options.limit ?? 30;
	const limit = rawLimit <= 0 ? Number.POSITIVE_INFINITY : rawLimit;
	const snippetChars = options.snippetChars ?? 300;

	let candidatePaths: string[];
	if (options.path) {
		const resolved = resolveSessionPath(options.path, options.currentSessionFile);
		if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
			throw new Error(`Session file not found: ${resolved}`);
		}
		candidatePaths = [resolved];
	} else {
		const { files } = discoverSessionFiles({
			sessionsRoot: options.sessionsRoot,
			cwd: options.cwd,
			customSessionDir: options.customSessionDir,
			allProjects: options.allProjects,
			includeSubagents: options.includeSubagents,
		});
		candidatePaths = files.map((f) => f.path);
	}

	const matches: GrepMatch[] = [];
	let totalMatches = 0;
	let filesSearched = 0;

	for (const filePath of candidatePaths) {
		let raw: string;
		try {
			raw = fs.readFileSync(filePath, "utf8");
		} catch {
			continue;
		}
		filesSearched++;
		const rawLines = raw.split(/\r?\n/);
		const totalLines = rawLines.length > 0 && rawLines[rawLines.length - 1] === "" ? rawLines.length - 1 : rawLines.length;

		// Pass 1: track tree topology (lightweight) + session name without JSON.parsing huge skipped toolResult blobs.
		const stubNodes: { seq: number; id?: string; parentId?: string | null }[] = [];
		const parsedCandidates: { seq: number; entry: RawEntry }[] = [];
		let sessionName: string | undefined;

		for (let i = 0; i < totalLines; i++) {
			const line = rawLines[i];
			if (!line) continue;
			const seq = i + 1;
			if (isSystemMessageLine(line)) {
				stubNodes.push({ seq, ...parseStubMeta(line) });
				continue;
			}
			if (!includeTools && isToolResultLine(line)) {
				stubNodes.push({ seq, ...parseStubMeta(line) });
				continue;
			}
			let entry: RawEntry;
			try {
				entry = JSON.parse(line) as RawEntry;
			} catch {
				continue;
			}
			if (entry.type === "session") continue;
			stubNodes.push({ seq, id: entry.id, parentId: entry.parentId });
			if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
				sessionName = entry.name.trim();
			}
			parsedCandidates.push({ seq, entry });
		}

		const activeBranchIds = buildActiveBranch(stubNodes);
		const hasTreeIds = activeBranchIds.size > 0;

		// Pass 2: match against clean extracted text.
		for (const { seq, entry } of parsedCandidates) {
			const onActiveBranch = !hasTreeIds || !entry.id || activeBranchIds.has(entry.id);
			if (branchOnly && !onActiveBranch) continue;

			let role: string | undefined;
			let toolName: string | undefined;
			let searchable = "";

			if (entry.type === "message" && entry.message) {
				const msg = entry.message;
				role = msg.role ?? "unknown";
				if (role === "system") continue;
				if (role === "toolResult") {
					if (!includeTools) continue;
					toolName = msg.toolName ?? "tool";
					searchable = extractBlocksText(msg.content, false);
				} else if (role === "assistant") {
					const text = extractBlocksText(msg.content, includeThinking);
					const calls = Array.isArray(msg.content)
						? (msg.content as ContentBlock[])
								.filter((b) => b?.type === "toolCall" && b.name)
								.map((b) => formatToolCallRecord(b.name!, b.arguments))
						: [];
					searchable = [text, ...calls].filter(Boolean).join("\n");
				} else if (role === "bashExecution") {
					searchable = [msg.command, includeTools ? msg.output : undefined].filter(Boolean).join("\n");
				} else {
					searchable = extractBlocksText(msg.content, false);
				}
			} else if (entry.type === "compaction") {
				role = "compaction";
				searchable = entry.summary ?? "";
			} else if (entry.type === "branch_summary") {
				role = "branch_summary";
				searchable = entry.summary ?? "";
			} else if (entry.type === "custom_message") {
				role = "custom_message";
				searchable = extractBlocksText(entry.content, false);
			} else if (entry.type === "label" && entry.label) {
				role = "label";
				searchable = entry.label;
			} else if (entry.type === "session_info" && entry.name) {
				role = "session_info";
				searchable = entry.name;
			} else {
				continue;
			}

			if (!searchable) continue;
			const found = regex.exec(searchable);
			if (!found) continue;

			totalMatches++;
			if (matches.length < limit) {
				matches.push({
					path: filePath,
					...(sessionName ? { sessionName } : {}),
					...(entry.id ? { entryId: entry.id } : {}),
					seq,
					role,
					...(toolName ? { toolName } : {}),
					...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
					onActiveBranch,
					snippet: buildSnippet(searchable, found.index, found[0].length, snippetChars),
				});
			}
		}
	}

	return {
		matches,
		filesSearched,
		totalMatches,
		truncated: totalMatches > matches.length,
	};
}

export function readSession(options: ReadSessionOptions): ReadSessionResult {
	const filePath = resolveSessionPath(options.path, options.currentSessionFile);
	if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
		throw new Error(`Session file not found: ${filePath}`);
	}

	const session = parseSessionFile(filePath);
	const includeTools = options.includeTools ?? false;
	const includeThinking = options.includeThinking ?? false;
	const maxToolChars = options.maxToolChars ?? 4000;
	const maxTextChars = options.maxTextChars ?? 8000;
	// Explicit closed ranges (toSeq provided without limit) return the full requested range.
	const rawLimit = options.limit === undefined && options.toSeq !== undefined ? 0 : (options.limit ?? 30);
	const limit = rawLimit <= 0 ? Number.POSITIVE_INFINITY : rawLimit;
	const branchOnly = options.branchOnly ?? true;

	const format = (line: ParsedLine) =>
		formatEntryForRead(line, session, {
			includeTools,
			includeThinking,
			maxToolChars,
			maxTextChars,
			targetEntryId: options.entryId,
		});

	let entries: ReadEntry[];

	if (options.entryId) {
		const before = Math.max(0, options.before ?? 3);
		const after = Math.max(0, options.after ?? 5);
		const sourceLines = branchOnly ? (branchThroughEntry(session, options.entryId) ?? session.lines) : session.lines;
		const formatted = sourceLines.map(format).filter((e): e is ReadEntry => e !== undefined);
		const center = formatted.findIndex((e) => e.id === options.entryId);
		if (center === -1) {
			throw new Error(`Entry "${options.entryId}" not found (or not a readable entry) in ${filePath}`);
		}
		const start = Math.max(0, center - before);
		const end = Math.min(formatted.length, center + after + 1);
		entries = formatted.slice(start, end);
	} else {
		const sourceLines = branchOnly ? session.activeBranch : session.lines;
		const formatted = sourceLines.map(format).filter((e): e is ReadEntry => e !== undefined);

		if (options.fromSeq !== undefined || options.toSeq !== undefined) {
			const from = options.fromSeq ?? 1;
			const to = options.toSeq ?? Number.POSITIVE_INFINITY;
			const sliced = formatted.filter((e) => e.seq >= from && e.seq <= to);
			entries = Number.isFinite(limit) ? sliced.slice(0, limit) : sliced;
		} else {
			entries = Number.isFinite(limit) ? formatted.slice(-limit) : formatted;
		}
	}

	return {
		path: session.path,
		...(session.id ? { id: session.id } : {}),
		...(session.name ? { name: session.name } : {}),
		...(session.cwd ? { cwd: session.cwd } : {}),
		totalEntries: session.totalLines,
		compactions: session.compactions,
		entries,
	};
}
