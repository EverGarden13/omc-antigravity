# OMC inside Antigravity CLI (agy)

Runs oh-my-claudecode's skills, agents, MCP tools and hooks in `agy`, from this checkout, without changing OMC itself.

```bash
node agy/install.mjs            # install or update (re-run after pulling a new OMC version)
node --test agy/                # self-test: real OMC hook scripts on captured agy payloads, plus the install
agy plugin disable oh-my-claudecode   # kill switch (or DISABLE_OMC=1)
agy plugin uninstall oh-my-claudecode && rm -f ~/.local/bin/omc   # remove (the omc link is ours only if it points into ~/.gemini)
```

Re-run `install.mjs` after moving or upgrading node: hook commands call the node that ran the install. A refused
install (skill-name clash) changes nothing; a failure after that point can leave the plugin half-updated, so re-run it.

`install.mjs` lets agy convert the Claude Code plugin, then fixes what the conversion breaks:

| Problem after `agy plugin install` | Fix |
|---|---|
| Every hook becomes bare `node` (agy drops `args`) | `hooks.json` routes each agy event through `agy/shim.mjs`, which runs OMC's hook scripts with Claude Code input |
| All 19 agents skipped (comma-string `tools`, Claude model tiers) | tiers map opus→`pro`, sonnet→`inherit`, haiku→`flash`; read-only agents get agy `disabledTools` |
| 8 skills over agy's 24000-byte limit (ralph cut mid-Steps) | the rest moves to `agy-continued.md`, with an instruction to read it |
| MCP server `t` starts in the plugin folder, so its state tools reject the workspace | `agy/mcp.mjs` starts it in the folder agy was launched from |
| `${CLAUDE_PLUGIN_ROOT}` in skills, `omc` not on PATH | real paths filled in; `~/.local/bin/omc` linked if absent |

State goes to `OMC_STATE_DIR` (from `~/.claude/settings.json`, else `~/.omc-state`), shared with Claude Code; nothing
is written into repos.

## Updating from upstream OMC

```bash
git fetch upstream --tags
git rebase <new OMC release tag>   # the port only adds files under agy/
node --test agy/                   # runs the new OMC hook scripts through the shim: catches contract changes
node agy/install.mjs
```

The fixtures in `agy/fixtures/` are real agy payloads; re-capture them if a new agy changes its hook contract.

## Event mapping

| agy event | OMC (Claude Code) hooks run | Reply to agy |
|---|---|---|
| `PreInvocation`, root conversation, `invocationNum` 0 | `UserPromptSubmit` (`prompt` = `lastUserInput`) | context as a system message; a block terminates the turn |
| `SessionStart` (root) | `SessionStart` | context as a system message |
| `PreToolUse` | `PreToolUse`, tool names mapped back (`run_command`→`Bash`, `call_mcp_tool`→`mcp__<server>__<tool>`) | exit 2 or deny/ask → `decision` |
| `PostToolUse` | `PostToolUse`, or `PostToolUseFailure` when `error` is set; after `invoke_subagent` also `SubagentStart` (agent id = the new subagent's conversation) | `{}` (side effects only) |
| `Stop` of a subagent | `SubagentStop` (the subagent is never looped) | `{}` |
| `Stop` (root, `terminationReason` `NO_TOOL_CALL` only) | `Stop`, `stop_hook_active` = `continuationActive` | first block → `{"decision":"continue"}` |

`session_id` is the root conversation, so subagents share ralph and guardrail state. A user cancel, an error or an agy
budget stop is never overridden. Every user message is handled, even a repeated one; only the turn resumed by the
shim's own Stop "continue" skips keyword detection (a marker in agy's scratch folder), so it cannot restart ralph. Any shim error replies `{}`.

## Not available under agy

No equivalent event: `PreCompact`, `SessionEnd`,
`PermissionRequest`, `InstructionsLoaded`, `SessionStart` init/maintenance. OMC's per-tool tips can't be injected
from agy's `PreToolUse`, and transcript-reading guards get no transcript. `/team` maps to agy's own `/swarm` by rule,
not by implementation. In headless `agy -p`, allow writes to the OMC state folder
(`write_file(<state dir>/)`), or ralph cannot save its PRD; interactive agy asks.
