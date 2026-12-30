# pi-bitter-memory

Bitter-lesson-pilled agent memory for [Pi](https://pi.dev): **defer compression until query time.**

Instead of extracting facts into a lossy database or running speculative background "dreaming" passes, `pi-bitter-memory` treats Pi’s append-only session JSONL files as the lossless source of truth (L2) and gives the agent minimal scent + clean codemode-deferred foraging primitives over them.

Inspired by Rich Sutton’s [*The Bitter Lesson*](http://www.incompleteideas.net/IncIdeas/BitterLesson.html) and Arjun Kumar’s [*The bitter lesson for agent memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory).

## What it does

### 1. Workspace L1 scent header & compaction pointers (Rung 0)
- **Prior workspace sessions (`sections.recent_sessions`):** On session start, snapshots the last 5 non-empty prior sessions for the current `cwd` (excluding the active session) with date span, turn count, tool-call count, compaction/branch counts, size, and title/first prompt. Frozen per session so prompt caching stays hot, omitted when no prior sessions exist, and automatically preserved across compactions. Configure via `"bitterMemory": { "recentSessions": 5 }` in `settings.json` (`0` to disable).
- **Compaction & branch-summary archive pointers (`context`):**
Pi’s compaction (and `/shake`) leaves the full pre-compaction transcript intact in the session JSONL, but doesn’t tell the model where it lives. `pi-bitter-memory` hooks `context` to append a compact, cache-stable archive footer onto projected `compactionSummary` and `branchSummary` messages:

```text
[Transcript archive: /path/to/session.jsonl — 351 earlier entries (2026-11-02..2026-11-30), 4 compactions, kept from a0d8a7ff. Lossless pre-compaction history and full tool outputs remain intact on disk; use codemode `sessions` tools (api("sessions")) or inspect the JSONL directly if exact earlier details are needed.]
```

- Does not intercept or alter Pi’s compaction, `/shake`, overflow recovery, or cumulative file tracking.
- Works retroactively on existing already-compacted sessions as soon as you `/resume` them.
- Zero-op for ephemeral (`--no-session`) runs.

### 2. Three `deferred` codemode-only foraging tools (Rung 1)
Registered under the `sessions` namespace (aliases: `memory`, `transcripts`, `bitter_memory`) with `exposure: "deferred"` and `readOnlyHint: true`—zero direct tool-schema bloat on turns where memory isn’t needed:

| Tool | Purpose | Key defaults |
|---|---|---|
| `sessions_list` | Discover sessions with dates, names, compaction counts, and first prompts | Scoped to `ctx.cwd`, excludes `sessions/subagent/`, newest 20 |
| `sessions_grep` | Search transcripts with centered snippets, `entryId`, and 1-based JSONL line numbers (`seq`) | Skips `system` prompts and raw `toolResult` bodies (`includeTools: false`), searches abandoned `/tree` branches |
| `session_read` | Read clean slices by `entryId` or `seq` range, following Pi’s `id`/`parentId` tree | Defaults to `path: "current"`, active/target branch, collapses `toolResult`s to one-line summaries |

Because `seq` is the 1-based JSONL line number and every tool returns the real `.jsonl` `path`, the model always has a lossless escape hatch to `bash`/`rg`/`node` or `read(offset=seq)`.

### Composing with `codemode` + `pi-subagent`
Because the tools return structured JSON inside `codemode`, the parent model can narrow/slice raw logs in JS and fan out parallel `tools.subagent` calls (e.g. `tools: []` pure-text readers over extracted slices) so multi-session foraging never pollutes the main context window.

## Install

Enable Pi’s built-in `codemode` tool (e.g. `"defaultTools": ["+codemode"]` in `~/.pi/agent/settings.json`), then install the package:

```bash
# Git
pi install git:github.com/eggmasonvalue/pi-bitter-memory

# npm
pi install npm:@eggmasonvalue/pi-bitter-memory

# Try for one run
pi -e git:github.com/eggmasonvalue/pi-bitter-memory
```

### Recommended companions for higher scent
`pi-bitter-memory` stays purely read-only (zero LLM calls, zero tool overrides), and gets even sharper when paired with two optional companions:

1. **Session naming (cross-session L1 scent):** `<recent_sessions>` and `sessions_list` prioritize `session_info.name` (latest name wins) and only fall back to `firstPrompt` when a session is unnamed. Sessions that start with `"hi"` or pivot topics mid-way have weak `firstPrompt` scent—using `/name` or an auto-naming extension backed by a cheap/local LLM via `pi.setSessionName()` makes L1 session discovery dramatically better.
2. **`tool-descriptions` (intra-session tool scent):** Agents often write long `bash` commands and `codemode` scripts. `pi-bitter-memory` gives **first-class priority** to `args.description` and `details.outcome` when summarizing tool calls in `sessions_grep` and `session_read`.

Both [`tool-descriptions.ts`](https://github.com/eggmasonvalue/pi-setup/blob/main/extensions/tool-descriptions.ts) and [`session-namer.ts`](https://github.com/eggmasonvalue/pi-setup/blob/main/extensions/session-namer.ts) can be installed selectively from [`pi-setup`](https://github.com/eggmasonvalue/pi-setup) in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/eggmasonvalue/pi-setup",
      "extensions": ["+extensions/tool-descriptions.ts", "+extensions/session-namer.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ],
  "sessionNamer": {
    "model": "github-copilot/gpt-6-luna",
    "thinking": "low"
  }
}
```

## Deliberate non-goals (for now)
- No background indexing daemon or persistent SQLite DB until on-the-fly scanning actually hits a wall.
- No eager write-time fact extraction or sleep-time "dreaming" wikis.
- No tool overrides or hidden context mutations.
