---
name: cli-subagents
description: >-
  Use this skill when delegating coding, code review, second-opinion analysis,
  or parallel tasks in dsh-qqbot-buddy-v2 to the local OpenAI Codex CLI or
  DeepSeek Harness (dsh) subagents via the `delegate_codex` and `delegate_dsh`
  MCP tools.
---

# CLI Subagents (Codex & DSH) Runbook

The global `cli-subagents` plugin (`~/.gemini/config/plugins/cli-subagents/`)
exposes local `codex` and `dsh` CLIs through the MCP server
`cli-subagents_bridge`.

## Available MCP Tools

- **Eager mode (default)**: call directly as
  `mcp_cli-subagents_bridge_delegate_codex` and
  `mcp_cli-subagents_bridge_delegate_dsh`.
- **Lazy mode fallback**: invoke via `call_mcp_tool` with
  `ServerName: "cli-subagents_bridge"` and `ToolName: "delegate_codex"` or
  `"delegate_dsh"`.

1. **`delegate_codex`** (`codex exec` / `codex exec resume`)
   - Best for: focused code implementation, refactoring, targeted bug fixes,
     test authoring, and independent code reviews.
   - Defaults: `sandbox: "read-only"`, `cwd: "/home/qiqi/project/dsh-qqbot-buddy-v2"`.
   - Multi-turn: pass returned `session_id` back on follow-up calls.
   - Parallel writes: set `worktree: true` to isolate changes in a Git worktree.

2. **`delegate_dsh`** (`dsh headless`)
   - Best for: second-opinion architecture/design review, checking DSH plugin /
     Cordis conventions, parallel codebase exploration, and DeepSeek-powered
     implementation tasks.
   - Defaults: `permission_mode: "read-only"`, `--approval-policy never`,
     `cwd: "/home/qiqi/project/dsh-qqbot-buddy-v2"`.
   - Multi-turn: pass returned `session_id` back to continue the same session.

## Recommended Patterns

1. **Parallel Read-Only Review**: call `delegate_codex` and `delegate_dsh` in
   parallel (`read-only`) on the same diff or design question, then synthesize.
2. **Delegated Edit + Verification**: grant `workspace-write` to one subagent
   (use `worktree: true` on Codex if parallel edits occur), inspect `git diff`,
   and run `npm test` (plus `npm run console:build` if `web/` changed).
