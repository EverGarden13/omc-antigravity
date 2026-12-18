#!/usr/bin/env node
// Antigravity CLI (agy) hook adapter for OMC.
//
// agy runs `node ./agy/shim.mjs <AgyEvent>` with its camelCase payload on stdin. This translates the payload to the
// Claude Code hook input that OMC's scripts expect, runs the same scripts Claude Code would (from hooks/hooks.json,
// through scripts/run.cjs), and translates their replies back into agy's strict reply schema.
// Every failure path prints `{}` (agy: allow / no-op), so a broken hook never blocks the agent.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.CLAUDE_PLUGIN_ROOT || process.env.PLUGIN_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '..');

// agy tool name -> Claude Code tool name, so OMC's matchers and per-tool logic apply.
const TOOLS = {
  run_command: 'Bash', read_file: 'Read', view_file: 'Read', write_file: 'Write', write_to_file: 'Write',
  edit_file: 'Edit', replace_file_content: 'Edit', multi_replace_file_content: 'MultiEdit', grep_search: 'Grep',
  find_by_name: 'Glob', list_dir: 'LS', invoke_subagent: 'Task', ask_question: 'AskUserQuestion',
  search_web: 'WebSearch', read_url_content: 'WebFetch',
};

export function claudeTool(toolCall = {}) {
  const a = toolCall.args || {};
  if (toolCall.name === 'call_mcp_tool') {
    let input = a.Arguments ?? {};
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { raw: input }; } }
    return { tool_name: `mcp__${a.ServerName}__${a.ToolName}`, tool_input: input };
  }
  const name = TOOLS[toolCall.name] || toolCall.name || 'unknown';
  const file = a.Path ?? a.AbsolutePath ?? a.TargetFile;
  // ponytail: arg names beyond the captured fixtures are best guesses; unknown fields pass through untouched.
  const input = {
    Bash: { command: a.CommandLine, description: a.toolSummary },
    Read: { file_path: file },
    Write: { file_path: file, content: a.Content ?? a.CodeContent },
    Edit: { file_path: file, old_string: a.Target ?? a.TargetContent, new_string: a.Replacement ?? a.ReplacementContent },
    MultiEdit: { file_path: file },
    Grep: { pattern: a.Query ?? a.Pattern, path: a.SearchPath ?? a.SearchDirectory },
    Glob: { pattern: a.Pattern, path: a.SearchDirectory ?? a.DirectoryPath },
    LS: { path: a.DirectoryPath ?? a.Path },
    Task: { subagent_type: a.TypeName, prompt: a.Prompt, description: a.Role ?? a.TypeName },
  }[name] ?? { ...a };
  return { tool_name: name, tool_input: input };
}

function handlers(event, toolName) {
  const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks[event] || [];
  return hooks
    .filter((g) => {
      const m = g.matcher ?? '*';
      if (event === 'SessionStart') return m === '*' || m === '' || /\bstartup\b/.test(m);
      return m === '*' || m === '' || !toolName || new RegExp(`^(?:${m})$`).test(toolName);
    })
    .flatMap((g) => g.hooks);
}

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// Runs every OMC handler for `event` in order; `stop(result)` ends the run early.
function run(event, input, stop = () => false) {
  const out = [];
  for (const h of handlers(event, input.tool_name)) {
    const args = (h.args || []).map((x) => x.replaceAll('${CLAUDE_PLUGIN_ROOT}', ROOT));
    const r = spawnSync(h.command === 'node' ? process.execPath : h.command, args, {
      input: JSON.stringify({ ...input, hook_event_name: event }),
      cwd: input.cwd && existsSync(input.cwd) ? input.cwd : ROOT,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT },
      timeout: (h.timeout || 30) * 1000,
      encoding: 'utf8',
    });
    // Like Claude Code: a reply counts only on exit 0; exit 2 means "block" with the reason on stderr.
    const res = { status: r.status, json: r.status === 0 ? parse(r.stdout) : null, stderr: (r.stderr || '').trim() };
    out.push(res);
    if (stop(res)) break;
  }
  return out;
}

const context = (results) => results
  .map((r) => r.json?.hookSpecificOutput?.additionalContext)
  .filter((x) => typeof x === 'string' && x.trim());

const inject = (texts) => (texts.length
  ? { injectSteps: [{ systemMessage: { systemMessage: texts.join('\n\n') } }] }
  : {});

function deny(r) {
  if (r.status === 2) return { decision: 'deny', reason: r.stderr || 'Blocked by OMC.' };
  const hso = r.json?.hookSpecificOutput;
  if (hso?.permissionDecision === 'deny' || hso?.permissionDecision === 'ask') {
    return { decision: hso.permissionDecision, reason: hso.permissionDecisionReason || 'OMC policy.' };
  }
  if (r.json?.decision === 'block') return { decision: 'deny', reason: r.json.reason || 'Blocked by OMC.' };
  return null;
}

const block = (r) => r.status === 2 || r.json?.decision === 'block';

// agy's payload does not say whether invocation 0 starts a new user message or resumes after a Stop "continue". When
// this shim answers "continue", it leaves a marker (in agy's own scratch folder, as its hook docs advise) holding that
// turn's prompt; the next invocation 0 with the same prompt is that continuation and must not restart ralph. Any other
// invocation 0, including the user sending the same text again later, is a new message, as in Claude Code.
const marker = (p) => p.artifactDirectoryPath && join(p.artifactDirectoryPath, 'scratch', '.omc-agy-continuation');
const promptKey = (p) => createHash('sha256').update(p.lastUserInput || '').digest('hex');

function markContinuation(p) {
  const file = marker(p);
  if (!file) return;
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, promptKey(p)); } catch { /* best effort */ }
}

const clearContinuation = (p) => { const f = marker(p); if (f) try { rmSync(f, { force: true }); } catch { /* ignore */ } };

function isContinuation(p) {
  const file = marker(p);
  if (!file || !existsSync(file)) return false;
  let same = false;
  try { same = readFileSync(file, 'utf8') === promptKey(p); rmSync(file, { force: true }); } catch { /* treat as new */ }
  return same;
}

export function handle(agyEvent, p) {
  const isRoot = !p.rootConversationId || p.rootConversationId === p.conversationId;
  const base = { session_id: p.rootConversationId || p.conversationId, cwd: p.cwd, permission_mode: 'default' };

  switch (agyEvent) {
    case 'SessionStart':
      return isRoot ? inject(context(run('SessionStart', { ...base, source: 'startup' }))) : {};

    case 'PreInvocation': {
      // Claude's UserPromptSubmit: once per user turn, in the root conversation only.
      if (!isRoot) return {};
      // A marker still present at a later model call means agy did not restart the count for the continuation:
      // drop it so it can never swallow the user's next message.
      if (p.invocationNum !== 0) { clearContinuation(p); return {}; }
      if (!p.lastUserInput || isContinuation(p)) return {};
      const results = run('UserPromptSubmit', { ...base, prompt: p.lastUserInput }, block);
      const blocked = results.find(block);
      if (blocked) {
        return {
          injectSteps: [{ errorMessage: { userMessage: blocked.json?.reason || blocked.stderr || 'Blocked by OMC.' } }],
          terminationBehavior: 'terminate',
        };
      }
      return inject(context(results));
    }

    case 'PreToolUse': {
      const results = run('PreToolUse', { ...base, ...claudeTool(p.toolCall) }, (r) => !!deny(r));
      for (const r of results) { const d = deny(r); if (d) return d; }
      return {};
    }

    case 'PostToolUse': {
      // OMC's post-tool scripts run for their side effects; agy cannot take their extra context here.
      const failed = typeof p.error === 'string' && p.error !== '';
      const tool = claudeTool(p.toolCall);
      // agy has no SubagentStart: a finished invoke_subagent call names the new subagent's conversation.
      const child = !failed && p.toolCall?.name === 'invoke_subagent' && /"conversationId":\s*"([^"]+)"/.exec(p.result || '')?.[1];
      if (child) {
        const a = p.toolCall.args || {};
        run('SubagentStart', {
          ...base, agent_id: child, agent_type: a.TypeName || 'subagent', prompt: a.Prompt, description: a.Role, model: a.Model,
        });
      }
      run(failed ? 'PostToolUseFailure' : 'PostToolUse',
        failed ? { ...base, ...tool, error: p.error } : { ...base, ...tool, tool_response: p.result ?? '' });
      return {};
    }

    case 'Stop': {
      // agy has no SubagentStop: a subagent's own Stop is it. Subagents are never looped.
      if (!isRoot) {
        run('SubagentStop', { ...base, agent_id: p.conversationId, stop_hook_active: p.continuationActive === true });
        return {};
      }
      // Only a normal end of turn may be extended: never override a user cancel, an error or agy's budget limits.
      if (p.terminationReason && p.terminationReason !== 'NO_TOOL_CALL') { clearContinuation(p); return {}; }
      // All Stop scripts run (as in Claude Code) so each keeps its bookkeeping; every block reason is passed on.
      const results = run('Stop', { ...base, stop_hook_active: p.continuationActive === true });
      const reasons = results.filter(block).map((r) => r.json?.reason || r.stderr).filter(Boolean);
      if (!results.some(block)) { clearContinuation(p); return {}; }
      markContinuation(p);
      return { decision: 'continue', reason: reasons.join('\n\n') || 'Continue working.' };
    }

    default:
      return {};
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let out = {};
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    if (!/^(1|true)$/i.test(process.env.DISABLE_OMC || '')) out = handle(process.argv[2], JSON.parse(raw)) || {};
  } catch (err) {
    process.stderr.write(`omc agy shim: ${err?.message || err}\n`);
    out = {};
  }
  process.stdout.write(JSON.stringify(out));
}
