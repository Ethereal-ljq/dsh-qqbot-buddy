# CLI Subagent Collaboration Rules (`dsh-qqbot-buddy-v2`)

When delegating tasks to local Codex or DSH subagents in this repository:

- Prefer the MCP tools from server `cli-subagents_bridge` (`mcp_cli-subagents_bridge_delegate_codex` / `mcp_cli-subagents_bridge_delegate_dsh`, or via `call_mcp_tool` with `ServerName: "cli-subagents_bridge"`) over invoking `codex` or `dsh` via shell commands.
- Always pass `cwd: "/home/qiqi/project/dsh-qqbot-buddy-v2"` when calling from another workspace.
- Default to `read-only` mode for exploration, design review, and code review; only pass `workspace-write` when file edits are explicitly required.
- Never allow two subagents to write to the same working directory concurrently. If running parallel edits, set `worktree: true` on `delegate_codex` or keep the other subagent in `read-only` mode.
- Reuse the returned `session_id` when continuing a multi-turn task with the same subagent.
- After any subagent modifies repository files, inspect `git diff` and run `npm test` (plus `npm run console:build` if `web/` was touched) before reporting completion.
