import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { Value } from "typebox/value";
import { attachArchiveScent, buildRecentSessionsSection } from "../extensions/bitter-memory/scent.ts";
import {
	encodeSessionDir,
	grepSessions,
	listSessions,
	readSession,
	summarizeToolArgs,
} from "../extensions/bitter-memory/store.ts";
import registerBitterMemory from "../extensions/bitter-memory/index.ts";

function makeTempSessions(t: test.TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bitter-memory-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeJsonl(filePath: string, entries: unknown[]): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
}

function buildBranchedSession(cwd: string) {
	return [
		{ type: "session", version: 3, id: "sess-1", timestamp: "2026-11-02T10:00:00.000Z", cwd },
		{ type: "message", id: "sys1", parentId: null, timestamp: "2026-11-02T10:00:01.000Z", message: { role: "system", content: "SECRET_SYSTEM_PROMPT_TOKEN" } },
		{ type: "message", id: "u1", parentId: "sys1", timestamp: "2026-11-02T10:00:02.000Z", message: { role: "user", content: "Analyze Argon gross margin normalization" } },
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-11-02T10:00:05.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Internal reasoning about prc_v2 column" },
					{ type: "text", text: "Checking the 10-K revenue breakdown first." },
					{ type: "toolCall", id: "call_1", name: "bash", arguments: { description: "Extract 10-K segment margins", command: "python -c 'long script...'" } },
				],
			},
		},
		{
			type: "message",
			id: "tr1",
			parentId: "a1",
			timestamp: "2026-11-02T10:00:06.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "bash",
				isError: false,
				details: { outcome: "ok" },
				content: [{ type: "text", text: `RAW_TABLE_MARKER ${"x".repeat(6000)} END_MARKER` }],
			},
		},
		// Abandoned branch from a1
		{ type: "message", id: "u_dead", parentId: "a1", timestamp: "2026-11-02T10:01:00.000Z", message: { role: "user", content: "Try dead-end GAAP adjustment hypothesis" } },
		{ type: "message", id: "a_dead", parentId: "u_dead", timestamp: "2026-11-02T10:01:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "Dead-end approach rejected due to one-time restructuring charge." }] } },
		// Active branch continues from tr1 (includes nested systemMessage like real Pi v3 compactions)
		{ type: "compaction", id: "cmp1", parentId: "tr1", timestamp: "2026-11-05T12:00:00.000Z", firstKeptEntryId: "tr1", tokensBefore: 250000, summary: "Earlier work reviewed Argon margins.", systemMessage: { role: "system", content: "Checkpoint prompt" } },
		{ type: "session_info", id: "info1", parentId: "cmp1", timestamp: "2026-11-05T12:01:00.000Z", name: "Argon 10-K diligence" },
		{ type: "message", id: "u2", parentId: "info1", timestamp: "2026-11-06T09:00:00.000Z", message: { role: "user", content: "What was the final normalized margin?" } },
		{ type: "message", id: "a2", parentId: "u2", timestamp: "2026-11-06T09:00:10.000Z", message: { role: "assistant", content: [{ type: "text", text: "Normalized gross margin is 41.2% excluding inventory step-up." }] } },
	];
}

test("registers three deferred read-only tools in the sessions namespace and a context hook", () => {
	const tools: any[] = [];
	const events: string[] = [];
	registerBitterMemory({
		registerTool: (tool: any) => tools.push(tool),
		on: (event: string) => events.push(event),
	} as any);

	assert.deepEqual(events, ["session_start", "session_shutdown", "before_agent_start", "context"]);
	assert.deepEqual(tools.map((t) => t.name), ["sessions_list", "sessions_grep", "session_read"]);
	for (const tool of tools) {
		assert.equal(tool.exposure, "deferred");
		assert.equal(tool.namespace?.name, "sessions");
		assert.equal(tool.annotations?.readOnlyHint, true);
		assert.ok(tool.outputSchema);
	}
	assert.match(tools[0].namespace.instructions, /JSONL/i);
	// No hidden schema maximums that break codemode scripts
	assert.equal(Value.Check(tools[0].parameters, { limit: 500 }), true);
	assert.equal(Value.Check(tools[1].parameters, { pattern: "foo", limit: 500, snippetChars: 8000 }), true);
	assert.equal(Value.Check(tools[1].parameters, { pattern: "foo", snippetChars: 0 }), true);
	assert.equal(Value.Check(tools[2].parameters, { path: "current", limit: 300, before: 150, after: 150 }), true);
	assert.equal(Value.Check(tools[2].parameters, { path: "current", limit: 0 }), true);
});

test("lists project sessions by cwd, skips subagent/ by default, and opts in cleanly", (t) => {
	const root = makeTempSessions(t);
	const cwdA = path.resolve(root, "proj-a");
	const cwdB = path.resolve(root, "proj-b");
	const fileA = path.join(encodeSessionDir(cwdA, root), "2026-11-02_sess-1.jsonl");
	const fileB = path.join(encodeSessionDir(cwdB, root), "2026-11-03_sess-2.jsonl");
	const fileSub = path.join(root, "subagent", "run-1", "2026-11-04_child.jsonl");

	writeJsonl(fileA, buildBranchedSession(cwdA));
	writeJsonl(fileB, [
		{ type: "session", version: 3, id: "sess-2", timestamp: "2026-11-03T10:00:00.000Z", cwd: cwdB },
		{ type: "message", id: "u1", parentId: null, timestamp: "2026-11-03T10:00:01.000Z", message: { role: "user", content: "Other project prompt" } },
	]);
	writeJsonl(fileSub, [
		{ type: "session", version: 3, id: "child-1", timestamp: "2026-11-04T10:00:00.000Z", cwd: cwdA },
		{ type: "message", id: "u1", parentId: null, timestamp: "2026-11-04T10:00:01.000Z", message: { role: "user", content: "Child task" } },
	]);

	const projectOnly = listSessions({ sessionsRoot: root, cwd: cwdA, currentSessionFile: fileA });
	assert.equal(projectOnly.sessions.length, 1);
	assert.equal(projectOnly.sessions[0].name, "Argon 10-K diligence");
	assert.equal(projectOnly.sessions[0].compactions, 1);
	assert.equal(projectOnly.sessions[0].userTurns, 3);
	assert.equal(projectOnly.sessions[0].assistantTurns, 3);
	assert.equal(projectOnly.sessions[0].toolCalls, 1);
	assert.equal(projectOnly.sessions[0].firstPrompt, "Analyze Argon gross margin normalization");

	const all = listSessions({ sessionsRoot: root, cwd: cwdA, allProjects: true });
	assert.equal(all.sessions.length, 2);

	const withSub = listSessions({ sessionsRoot: root, cwd: cwdA, allProjects: true, includeSubagents: true });
	assert.equal(withSub.sessions.length, 3);
	assert.ok(withSub.sessions.some((s) => s.isSubagent));
});

test("grep skips system prompts and raw toolResults by default, respects branches, and opts into tools/thinking", (t) => {
	const root = makeTempSessions(t);
	const cwd = path.resolve(root, "proj-a");
	const file = path.join(encodeSessionDir(cwd, root), "2026-11-02_sess-1.jsonl");
	writeJsonl(file, buildBranchedSession(cwd));

	// Never leaks system prompt, but still searches compaction summaries that carry a nested systemMessage
	assert.equal(grepSessions({ sessionsRoot: root, path: file, pattern: "SECRET_SYSTEM_PROMPT_TOKEN", includeTools: true }).totalMatches, 0);
	const cmpHit = grepSessions({ sessionsRoot: root, path: file, pattern: "reviewed Argon margins" });
	assert.equal(cmpHit.totalMatches, 1);
	assert.equal(cmpHit.matches[0].role, "compaction");

	// Excludes raw toolResult body by default, includes tool-call description
	assert.equal(grepSessions({ sessionsRoot: root, path: file, pattern: "RAW_TABLE_MARKER" }).totalMatches, 0);
	const descHit = grepSessions({ sessionsRoot: root, path: file, pattern: "Extract 10-K segment margins" });
	assert.equal(descHit.totalMatches, 1);
	assert.equal(descHit.matches[0].entryId, "a1");
	assert.equal(descHit.matches[0].seq, 4);

	// Opting into includeTools finds the raw toolResult
	const toolHit = grepSessions({ sessionsRoot: root, path: file, pattern: "RAW_TABLE_MARKER", includeTools: true });
	assert.equal(toolHit.totalMatches, 1);
	assert.equal(toolHit.matches[0].toolName, "bash");
	assert.equal(toolHit.matches[0].onActiveBranch, true);

	// Thinking is opt-in
	assert.equal(grepSessions({ sessionsRoot: root, path: file, pattern: "prc_v2" }).totalMatches, 0);
	assert.equal(grepSessions({ sessionsRoot: root, path: file, pattern: "prc_v2", includeThinking: true }).totalMatches, 1);

	// Finds abandoned /tree branches by default and flags onActiveBranch:false; branchOnly hides them
	const offBranch = grepSessions({ sessionsRoot: root, path: file, pattern: "restructuring charge" });
	assert.equal(offBranch.totalMatches, 1);
	assert.equal(offBranch.matches[0].onActiveBranch, false);
	assert.equal(grepSessions({ sessionsRoot: root, path: file, pattern: "restructuring charge", branchOnly: true }).totalMatches, 0);
});

test("readSession slices active branches, walks abandoned branches by entryId, and collapses toolResults by default", (t) => {
	const root = makeTempSessions(t);
	const cwd = path.resolve(root, "proj-a");
	const file = path.join(encodeSessionDir(cwd, root), "2026-11-02_sess-1.jsonl");
	writeJsonl(file, buildBranchedSession(cwd));

	// Active branch read omits dead-end branch AND omits duplicate toolResult stubs when includeTools:false,
	// while preserving exact result seq/id pointers on the assistant turn's toolCalls
	const active = readSession({ path: "current", currentSessionFile: file, fromSeq: 1, toSeq: 20 });
	assert.equal(active.name, "Argon 10-K diligence");
	assert.equal(active.compactions.length, 1);
	assert.equal(active.entries.some((e) => e.id === "u_dead"), false);
	assert.equal(active.entries.some((e) => e.id === "tr1"), false);
	const a1 = active.entries.find((e) => e.id === "a1")!;
	assert.ok(a1.toolCalls?.some((c) => c.includes("Extract 10-K segment margins") && c.includes("[result seq=5 id=tr1]")));

	// Explicitly targeting a toolResult by entryId still resolves even with includeTools:false
	const trTargeted = readSession({ path: file, entryId: "tr1", before: 0, after: 0 });
	assert.equal(trTargeted.entries.length, 1);
	assert.match(trTargeted.entries[0].text, /includeTools:true/);
	assert.ok((trTargeted.entries[0].rawChars ?? 0) > 6000);

	// Drilling into one toolResult with includeTools + maxToolChars:0 retrieves the full output
	const trFull = readSession({ path: file, entryId: "tr1", before: 0, after: 0, includeTools: true, maxToolChars: 0 });
	assert.equal(trFull.entries.length, 1);
	assert.match(trFull.entries[0].text, /^RAW_TABLE_MARKER .* END_MARKER$/);

	// Reading centered on an abandoned branch entry walks its ancestor + descendant chain
	const deadSlice = readSession({ path: file, entryId: "u_dead", before: 2, after: 2 });
	assert.deepEqual(deadSlice.entries.map((e) => e.id), ["u1", "a1", "u_dead", "a_dead"]);
	assert.equal(deadSlice.entries.find((e) => e.id === "u_dead")?.onActiveBranch, false);

	// High limits (> 200) and limit: 0 (uncapped) work cleanly without arbitrary rejection or clamping
	const highLimit = readSession({ path: file, limit: 300 });
	const uncapped = readSession({ path: file, limit: 0 });
	assert.equal(highLimit.entries.length, active.entries.length);
	assert.equal(uncapped.entries.length, active.entries.length);

	// Explicit closed ranges (fromSeq..toSeq without limit) are not silently truncated at default limit:30
	const manyFile = path.join(encodeSessionDir(cwd, root), "2026-11-10_many.jsonl");
	const manyEntries: unknown[] = [{ type: "session", version: 3, id: "many", timestamp: "2026-11-10T00:00:00.000Z", cwd }];
	for (let i = 1; i <= 45; i++) {
		manyEntries.push({
			type: "message",
			id: `m${i}`,
			parentId: i === 1 ? null : `m${i - 1}`,
			timestamp: "2026-11-10T00:00:01.000Z",
			message: { role: "user", content: `Turn ${i}` },
		});
	}
	writeJsonl(manyFile, manyEntries);
	assert.equal(readSession({ path: manyFile, fromSeq: 1, toSeq: 50 }).entries.length, 45);
	assert.equal(readSession({ path: manyFile }).entries.length, 30);
});

test("summarizeToolArgs prefers tool-descriptions and truncates long raw commands cleanly", () => {
	assert.equal(summarizeToolArgs({ description: "Check margins", command: "very long bash" }), "Check margins");
	const longCmd = "node -e '" + "a".repeat(300) + "'";
	const fallback = summarizeToolArgs({ command: longCmd });
	assert.ok(fallback.length <= 140);
	assert.ok(fallback.endsWith("…"));
});

test("attachArchiveScent appends idempotent, non-mutating archive pointers to compaction and branch summaries", () => {
	const entries = buildBranchedSession("/repo").slice(1) as any[];
	const original = [
		{ role: "compactionSummary", summary: "Compacted summary.", tokensBefore: 250000, timestamp: 1 },
		{ role: "branchSummary", summary: "Left dead branch.", fromId: "a_dead", timestamp: 2 },
		{ role: "user", content: "hi", timestamp: 3 },
	];

	const first = attachArchiveScent(original, { sessionFile: "/tmp/s.jsonl", branchEntries: entries })!;
	assert.ok(first);
	// Original objects are never mutated
	assert.equal(original[0].summary, "Compacted summary.");
	assert.match(first[0].summary!, /\[Transcript archive: \/tmp\/s\.jsonl/);
	assert.match(first[0].summary!, /1 compaction/);
	assert.match(first[1].summary!, /abandoned branch ending at entry a_dead/);

	// Idempotent on re-run
	assert.equal(attachArchiveScent(first, { sessionFile: "/tmp/s.jsonl", branchEntries: entries }), undefined);

	// No-op for ephemeral sessions
	assert.equal(attachArchiveScent(original, { sessionFile: undefined, branchEntries: entries }), undefined);
});

test("buildRecentSessionsSection formats rich metadata, excludes current/empty sessions, and omits when empty", (t) => {
	const root = makeTempSessions(t);
	const cwd = path.resolve(root, "proj-a");
	const priorFile = path.join(encodeSessionDir(cwd, root), "2026-11-02_sess-1.jsonl");
	const unnamedFile = path.join(encodeSessionDir(cwd, root), "2026-11-01_unnamed.jsonl");
	const currentFile = path.join(encodeSessionDir(cwd, root), "2026-12-01_current.jsonl");
	const emptyFile = path.join(encodeSessionDir(cwd, root), "2026-11-20_empty.jsonl");

	writeJsonl(priorFile, buildBranchedSession(cwd));
	writeJsonl(unnamedFile, [
		{ type: "session", version: 3, id: "unnamed", timestamp: "2026-11-01T10:00:00.000Z", cwd },
		{ type: "message", id: "u1", parentId: null, timestamp: "2026-11-01T10:00:01.000Z", message: { role: "user", content: "Fallback first prompt title" } },
	]);
	writeJsonl(currentFile, [
		{ type: "session", version: 3, id: "cur", timestamp: "2026-12-01T10:00:00.000Z", cwd },
		{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: "Current session" } },
	]);
	writeJsonl(emptyFile, [
		{ type: "session", version: 3, id: "empty", timestamp: "2026-11-20T10:00:00.000Z", cwd },
	]);

	const listed = listSessions({ sessionsRoot: root, cwd, currentSessionFile: currentFile });
	const section = buildRecentSessionsSection({
		sessionsDir: listed.sessionsDir,
		sessions: listed.sessions,
		currentSessionFile: currentFile,
	})!;

	assert.ok(section);
	assert.match(section, /2026-11-02\.\.2026-11-06/);
	assert.match(section, /3 turns, 1 tool, 1 compaction/);
	assert.match(section, /Argon 10-K diligence/);
	assert.doesNotMatch(section, /Analyze Argon gross margin normalization/);
	assert.match(section, /Fallback first prompt title/);
	assert.doesNotMatch(section, /Current session/);
	assert.equal(
		buildRecentSessionsSection({ sessionsDir: listed.sessionsDir, sessions: listed.sessions, currentSessionFile: currentFile, maxSessions: 0 }),
		undefined,
	);
});
