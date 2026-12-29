# Changelog

## [0.1.1] - 2026-12-29

### Fixed

- Removed hidden TypeBox `maximum` caps (`limit <= 200`, `before/after <= 100`, `snippetChars <= 4000`) that caused `codemode` scripts to fail schema validation because `api("sessions")` does not display JSON Schema `maximum` bounds.
- Removed the internal `200` hard clamp in `listSessions`, `grepSessions`, and `readSession`; made `0 = uncapped` consistent across `limit`, `snippetChars`, `maxTextChars`, and `maxToolChars` (while keeping sensible defaults when omitted).
- Explicit closed ranges (`fromSeq`..`toSeq` with `limit` omitted) in `session_read` now return the full requested range instead of silently truncating at default `limit: 30`.
- `session_read` with `includeTools: false` now omits duplicate collapsed `toolResult` rows (so `limit` / `before` / `after` count real dialogue turns) and embeds `[result seq=N id=XXXX]` pointers on the assistant turn’s `toolCalls` instead; targeting a `toolResult` directly by `entryId` still resolves.
- Capped direct-call fallback `content` text with Pi’s `truncateHead` while keeping `structuredContent` uncapped for `codemode`.

## [0.1.0] - 2026-12-29

### Added

- **Rung 0 — L1 workspace scent & compaction pointers:**
  - `before_agent_start` populates a per-session frozen `sections.recent_sessions` prompt section listing recent prior sessions for the current `cwd` with date span, turn count, tool-call count, compaction/branch counts, size, and title/first prompt (configurable via `bitterMemory.recentSessions`).
  - `context` hook appends non-mutating, cache-stable `[Transcript archive: ...]` pointers onto projected `compactionSummary` and `branchSummary` messages (works retroactively on `/resume` and after `/shake`).
- **Rung 1 — Three `deferred` read-only codemode tools (`sessions` namespace):**
  - `sessions_list`, `sessions_grep`, and `session_read` with typed `outputSchema`, Pi tree/branch reconstruction (`id`/`parentId`), 1-based JSONL line numbers (`seq`), first-class `tool-descriptions` support, and raw JSONL escape-hatch guidance.
