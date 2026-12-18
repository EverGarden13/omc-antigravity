# oh-my-claudecode under Antigravity CLI

OMC's skills and agents were written for Claude Code. When one names a Claude Code tool, use the Antigravity
equivalent:

| OMC text says | Use in Antigravity |
|---|---|
| `AskUserQuestion` | `ask_question` |
| `Task` / `Agent` with `subagent_type: X` | `invoke_subagent` with `TypeName: X` (OMC agents are installed with the plugin) |
| `TeamCreate`, `/team`, parallel teammates | native `/swarm`, or `run_workflow` for scripted fan-out |
| `TodoWrite` / task list | a task artifact |
| `Skill` tool, `/oh-my-claudecode:<name>` | load the skill `<name>` |
| `Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob` | `run_command`, `read_file`, `write_file`, `edit_file`, `grep_search`, `find_by_name` |
| `mcp__t__<tool>` (OMC state, notepad, wiki, LSP) | the plugin's MCP server `t`, tool `<tool>` |

Hook notes: OMC hooks run through an adapter. Magic keywords are read from your user message at the start of a
turn, git guardrails apply while ralph or autopilot runs, and the ralph Stop loop sends you back to work once per
turn while ralph is active, until `/cancel` (load the `cancel` skill); it never overrides a user cancel. Subagents you start are tracked by OMC; the pre-compaction checkpoint and session-end
hooks do not exist here. Kill switches: `DISABLE_OMC=1`, or `agy plugin disable oh-my-claudecode`.
