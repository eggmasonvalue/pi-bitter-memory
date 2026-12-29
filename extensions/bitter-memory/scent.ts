import * as path from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionSummary } from "./store.ts";

const ARCHIVE_MARKER = "[Transcript archive:";

export interface ArchiveContext {
	sessionFile?: string;
	branchEntries: readonly SessionEntry[];
}

interface SummaryMessage {
	role: string;
	summary?: string;
	fromId?: string;
	[key: string]: unknown;
}

function isoDate(timestamp: string | undefined): string | undefined {
	if (!timestamp || timestamp.length < 10) return undefined;
	return timestamp.slice(0, 10);
}

function formatDateSpan(entries: readonly SessionEntry[]): string | undefined {
	let first: string | undefined;
	let last: string | undefined;
	for (const entry of entries) {
		const d = isoDate(entry.timestamp);
		if (!d) continue;
		if (!first) first = d;
		last = d;
	}
	if (!first) return undefined;
	return first === last ? first : `${first}..${last}`;
}

export function buildCompactionFooter(sessionFile: string, branchEntries: readonly SessionEntry[]): string {
	const compactions = branchEntries.filter((e) => e.type === "compaction");
	const latest = compactions[compactions.length - 1];
	const cutId = latest && "firstKeptEntryId" in latest ? (latest.firstKeptEntryId as string) : undefined;
	const cutIdx = cutId ? branchEntries.findIndex((e) => e.id === cutId) : -1;
	const earlier = cutIdx > 0 ? branchEntries.slice(0, cutIdx) : [];

	const details: string[] = [];
	if (earlier.length > 0) {
		const span = formatDateSpan(earlier);
		details.push(`${earlier.length} earlier entries${span ? ` (${span})` : ""}`);
	}
	if (compactions.length > 0) {
		details.push(`${compactions.length} compaction${compactions.length === 1 ? "" : "s"}`);
	}
	if (cutId && latest && cutId !== latest.id) {
		details.push(`kept from ${cutId}`);
	}

	const stats = details.length > 0 ? ` — ${details.join(", ")}` : "";
	return `${ARCHIVE_MARKER} ${sessionFile}${stats}. Lossless pre-compaction history and full tool outputs remain intact on disk; use codemode \`sessions\` tools (api("sessions")) or inspect the JSONL directly if exact earlier details are needed.]`;
}

export function buildBranchFooter(sessionFile: string, fromId: string | undefined): string {
	const origin = fromId ? ` — abandoned branch ending at entry ${fromId}` : "";
	return `${ARCHIVE_MARKER} ${sessionFile}${origin}. Full abandoned branch remains intact on disk; use codemode \`sessions\` tools (api("sessions")) or inspect the JSONL directly if exact details are needed.]`;
}

/**
 * Non-destructively appends lossless archive pointers onto projected compaction and branch summary
 * messages. Returns undefined when no message changes so Pi keeps the original array untouched.
 */
export function attachArchiveScent<T extends SummaryMessage>(
	messages: readonly T[],
	context: ArchiveContext,
): T[] | undefined {
	const { sessionFile, branchEntries } = context;
	if (!sessionFile) return undefined;

	let changed = false;
	let compactionFooter: string | undefined;

	const next = messages.map((message) => {
		if (typeof message.summary !== "string" || message.summary.includes(ARCHIVE_MARKER)) {
			return message;
		}
		if (message.role === "compactionSummary") {
			compactionFooter ??= buildCompactionFooter(sessionFile, branchEntries);
			changed = true;
			return { ...message, summary: `${message.summary.trimEnd()}\n\n${compactionFooter}` };
		}
		if (message.role === "branchSummary") {
			changed = true;
			const footer = buildBranchFooter(sessionFile, message.fromId);
			return { ...message, summary: `${message.summary.trimEnd()}\n\n${footer}` };
		}
		return message;
	});

	return changed ? next : undefined;
}

function formatSize(sizeKB: number): string {
	if (sizeKB >= 1024) return `${(sizeKB / 1024).toFixed(1)}MB`;
	return `${sizeKB}KB`;
}

function formatSessionDates(startedAt: string, updatedAt: string): string {
	const start = isoDate(startedAt);
	const end = isoDate(updatedAt);
	if (start && end && start !== end) return `${start}..${end}`;
	return end ?? start ?? "unknown-date";
}

function truncateTitle(text: string, maxChars = 90): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= maxChars) return compact;
	return `${compact.slice(0, maxChars - 1)}…`;
}

function pathsEqual(a: string, b: string): boolean {
	const ra = path.resolve(a);
	const rb = path.resolve(b);
	return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Builds a compact L1 scent section listing prior sessions in the current workspace.
 * Excludes the active session and empty sessions; returns undefined when none remain.
 */
export function buildRecentSessionsSection(options: {
	sessionsDir: string;
	sessions: readonly SessionSummary[];
	currentSessionFile?: string;
	maxSessions?: number;
}): string | undefined {
	const cap = options.maxSessions ?? 5;
	if (cap <= 0) return undefined;

	const prior = options.sessions
		.filter((s) => {
			if (options.currentSessionFile && pathsEqual(s.path, options.currentSessionFile)) return false;
			return Boolean(s.name || s.firstPrompt || s.userTurns > 0);
		})
		.slice(0, cap);

	if (prior.length === 0) return undefined;

	const rows = prior.map((s) => {
		const dates = formatSessionDates(s.startedAt, s.updatedAt);
		const stats = [
			`${s.userTurns} turn${s.userTurns === 1 ? "" : "s"}`,
			s.toolCalls > 0 ? `${s.toolCalls} tool${s.toolCalls === 1 ? "" : "s"}` : undefined,
			s.compactions > 0 ? `${s.compactions} compaction${s.compactions === 1 ? "" : "s"}` : undefined,
			s.branchSummaries > 0 ? `${s.branchSummaries} branch${s.branchSummaries === 1 ? "" : "es"}` : undefined,
			formatSize(s.sizeKB),
		]
			.filter(Boolean)
			.join(", ");
		const title = s.name
			? s.firstPrompt
				? `${s.name} — ${truncateTitle(s.firstPrompt, 60)}`
				: s.name
			: truncateTitle(s.firstPrompt ?? "(untitled)");
		return `- ${dates} [${stats}] ${title}`;
	});

	return [
		`Prior sessions in this workspace (dir: ${options.sessionsDir}; search via codemode \`sessions\` tools / api("sessions")):`,
		...rows,
	].join("\n");
}
