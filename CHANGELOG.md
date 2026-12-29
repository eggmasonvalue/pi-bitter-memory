# Changelog

## [0.1.0] - 2026-12-29

### Added

- **Rung 0 — L1 workspace scent & compaction pointers:**
  - `before_agent_start` populates a per-session frozen `sections.recent_sessions` prompt section listing recent prior sessions for the current `cwd` with date span, turn count, tool-call count, compaction/branch counts, size, and title/first prompt (configurable via `bitterMemory.recentSessions`).
  - `context` hook appends non-mutating, cache-stable `[Transcript archive: ...]` pointers onto projected `compactionSummary` and `branchSummary` messages (works retroactively on `/resume` and after `/shake`).
- **Rung 1 — Three `deferred` read-only codemode tools (`sessions` namespace):**
  - `sessions_list`, `sessions_grep`, and `session_read` with typed `outputSchema`, Pi tree/branch reconstruction (`id`/`parentId`), 1-based JSONL line numbers (`seq`), first-class `tool-descriptions` support, and raw JSONL escape-hatch guidance.
