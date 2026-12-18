// Self-test for agy/shim.mjs: real OMC hook scripts, real captured agy payloads, scratch repo and state dir.
// Run: node --test agy/
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeTool } from './shim.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const SHIM = join(HERE, 'shim.mjs');
const fixture = (name) => JSON.parse(readFileSync(join(HERE, 'fixtures', `${name}.json`), 'utf8'));

// Keys agy's strict protojson parser accepts per event (agy-customizations/docs/hooks.md).
const ALLOWED = {
  SessionStart: ['injectSteps', 'terminationBehavior'],
  PreInvocation: ['injectSteps', 'terminationBehavior'],
  PreToolUse: ['decision', 'reason', 'permissionOverrides', 'overwrite'],
  PostToolUse: ['overwriteResult'],
  Stop: ['decision', 'reason'],
};

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'omc-agy-'));
  dirs.push(dir);
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'calc.py'), 'def average(xs):\n    return sum(xs) / len(xs)\n');
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'x', '--allow-empty']);
  return { repo, state: join(dir, 'state'), artifacts: join(dir, 'artifacts') };
}

function agy(sb, event, fixtureName, patch = {}, env = {}) {
  const payload = { ...fixture(fixtureName), cwd: sb.repo, artifactDirectoryPath: sb.artifacts, ...patch };
  const r = spawnSync(process.execPath, [SHIM, event], {
    input: typeof patch === 'string' ? patch : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, OMC_STATE_DIR: sb.state, CLAUDE_PLUGIN_ROOT: ROOT, DISABLE_OMC: '', ...env },
    timeout: 120_000,
  });
  assert.equal(r.status, 0, `shim must exit 0 (stderr: ${r.stderr})`);
  const out = JSON.parse(r.stdout);
  for (const k of Object.keys(out)) assert.ok(ALLOWED[event]?.includes(k), `${event} reply has key agy rejects: ${k}`);
  return out;
}

const ids = (sid, sub) => ({ conversationId: sub || sid, rootConversationId: sid });
const ralphState = (sb, sid) => {
  if (!existsSync(sb.state)) return null;
  for (const project of readdirSync(sb.state)) {
    const f = join(sb.state, project, 'state', 'sessions', sid, 'ralph-state.json');
    if (existsSync(f)) return f;
  }
  return null;
};
const startRalph = (sb, sid) => agy(sb, 'PreInvocation', 'PreInvocation',
  { ...ids(sid), invocationNum: 0, lastUserInput: 'ralph fix the bug in calc.py' });
const gitReset = { toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'git reset --hard HEAD~1' } } };

test('keyword at the start of a root turn injects OMC context and starts ralph, outside the repo', () => {
  const sb = sandbox();
  const out = startRalph(sb, 's1');
  assert.match(out.injectSteps[0].systemMessage.systemMessage, /MAGIC KEYWORD: RALPH/);
  assert.ok(ralphState(sb, 's1'), 'ralph state written under OMC_STATE_DIR');
  assert.equal(existsSync(join(sb.repo, '.omc')), false, 'nothing written into the repo');
});

test('later model calls and subagents do not re-run keyword detection', () => {
  const sb = sandbox();
  assert.deepEqual(agy(sb, 'PreInvocation', 'PreInvocation', { ...ids('s2'), invocationNum: 1, lastUserInput: 'ralph fix the bug in calc.py' }), {});
  assert.deepEqual(agy(sb, 'PreInvocation', 'PreInvocation.subagent', { ...ids('s2', 'sub'), invocationNum: 0, lastUserInput: 'ralph fix the bug in calc.py' }), {});
  assert.equal(ralphState(sb, 's2'), null);
});

test('git guardrail denies a destructive git command while ralph runs, allows it when idle', () => {
  const sb = sandbox();
  startRalph(sb, 's3');
  const denied = agy(sb, 'PreToolUse', 'PreToolUse.run_command', { ...ids('s3'), ...gitReset });
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /Git guardrail/);
  // A subagent of the ralph session is guarded too (session = root conversation).
  assert.equal(agy(sb, 'PreToolUse', 'PreToolUse.run_command', { ...ids('s3', 'child'), ...gitReset }).decision, 'deny');
  assert.deepEqual(agy(sb, 'PreToolUse', 'PreToolUse.run_command', { ...ids('idle'), ...gitReset }), {});
});

test('ordinary and MCP tool calls pass while ralph runs (no lockdown)', () => {
  const sb = sandbox();
  startRalph(sb, 's4');
  assert.deepEqual(agy(sb, 'PreToolUse', 'PreToolUse.run_command', { ...ids('s4'), toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {});
  assert.deepEqual(agy(sb, 'PreToolUse', 'PreToolUse.call_mcp_tool', ids('s4')), {});
  assert.deepEqual(agy(sb, 'PreToolUse', 'PreToolUse.read_file', ids('s4')), {});
});

test('Stop keeps an active ralph loop going and lets it end after cancel', () => {
  const sb = sandbox();
  startRalph(sb, 's5');
  const file = ralphState(sb, 's5');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...state, awaiting_confirmation: false })); // what the ralph skill does on start
  const cont = agy(sb, 'Stop', 'Stop', { ...ids('s5'), continuationActive: false });
  assert.equal(cont.decision, 'continue');
  assert.match(cont.reason, /RALPH LOOP/);
  assert.deepEqual(agy(sb, 'Stop', 'Stop.subagent', ids('s5', 'child')), {}, 'subagents never loop');
  // Claude Code shares OMC_STATE_DIR; another session (another agy chat or a Claude session) must not loop on it.
  assert.deepEqual(agy(sb, 'Stop', 'Stop', { ...ids('other-session'), continuationActive: false }), {});
  writeFileSync(file, JSON.stringify({ ...state, active: false, awaiting_confirmation: false }));
  assert.deepEqual(agy(sb, 'Stop', 'Stop', { ...ids('s5'), continuationActive: true }), {});
});

test('SessionStart and PostToolUse replies stay within agy schema, including tool failures', () => {
  const sb = sandbox();
  agy(sb, 'SessionStart', 'SessionStart', ids('s6'));
  assert.deepEqual(agy(sb, 'PostToolUse', 'PostToolUse.run_command', ids('s6')), {});
  assert.deepEqual(agy(sb, 'PostToolUse', 'PostToolUse.edit_file', { ...ids('s6'), error: 'exit status 1' }), {});
  const failState = readdirSync(sb.state).map((p) => join(sb.state, p, 'state', 'sessions', 's6', 'last-tool-error-state.json')).find(existsSync);
  assert.ok(failState, 'a failed tool runs OMC PostToolUseFailure (it records the error)');
  // OMC redacts the error text on purpose; the recorded tool name proves dispatch and the agy->Claude mapping.
  assert.equal(JSON.parse(readFileSync(failState, 'utf8')).tool_name, 'Edit');
  const ok = sandbox();
  agy(ok, 'PostToolUse', 'PostToolUse.edit_file', ids('s6')); // error "" = success: no failure record
  assert.equal(existsSync(ok.state) && readdirSync(ok.state).some((p) => existsSync(join(ok.state, p, 'state', 'sessions', 's6', 'last-tool-error-state.json'))), false);
  assert.deepEqual(agy(sb, 'SessionStart', 'SessionStart.subagent', ids('s6', 'child')), {});
});

test('fails open: junk input, broken plugin root, and the DISABLE_OMC kill switch', () => {
  const sb = sandbox();
  assert.deepEqual(agy(sb, 'PreToolUse', 'PreToolUse.run_command', 'not json'), {});
  assert.deepEqual(agy(sb, 'PreInvocation', 'PreInvocation', { ...ids('s7'), invocationNum: 0, lastUserInput: 'ralph fix the bug in calc.py' }, { DISABLE_OMC: '1' }), {});
  assert.equal(ralphState(sb, 's7'), null, 'kill switch: no OMC state');
  startRalph(sb, 's7');
  assert.equal(agy(sb, 'PreToolUse', 'PreToolUse.run_command', { ...ids('s7'), ...gitReset }).decision, 'deny', 'guard is live');
  assert.deepEqual(agy(sb, 'PreToolUse', 'PreToolUse.run_command', { ...ids('s7'), ...gitReset }, { CLAUDE_PLUGIN_ROOT: join(sb.repo, 'nope') }), {}, 'broken root fails open');
  assert.deepEqual(agy(sb, 'Unknown', 'Stop', ids('s7')), {});
});

test('agy tool calls map to the Claude tool names OMC matches on', () => {
  const map = (name) => claudeTool(fixture(name).toolCall);
  assert.deepEqual(map('PreToolUse.run_command').tool_name, 'Bash');
  assert.equal(map('PreToolUse.read_file').tool_name, 'Read');
  assert.equal(map('PreToolUse.edit_file').tool_name, 'Edit');
  assert.equal(map('PreToolUse.invoke_subagent').tool_name, 'Task');
  assert.equal(map('PreToolUse.call_mcp_tool').tool_name, 'mcp__example_server__memory_search');
  assert.deepEqual(claudeTool({ name: 'run_command', args: { CommandLine: 'ls' } }).tool_input.command, 'ls');
  assert.deepEqual(claudeTool({ name: 'call_mcp_tool', args: { ServerName: 's', ToolName: 't', Arguments: '{"q":1}' } }).tool_input, { q: 1 });
});

test('Stop never overrides a user cancel, an error or agy budget limits, and ends after one forced continuation', () => {
  const sb = sandbox();
  startRalph(sb, 's8');
  const file = ralphState(sb, 's8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), awaiting_confirmation: false }));
  for (const terminationReason of ['USER_CANCELED', 'ERROR', 'MAX_TOKEN_BUDGET_EXCEEDED', 'MAX_FORCED_INVOCATIONS']) {
    assert.deepEqual(agy(sb, 'Stop', 'Stop', { ...ids('s8'), continuationActive: false, terminationReason }), {}, terminationReason);
  }
  assert.equal(agy(sb, 'Stop', 'Stop', { ...ids('s8'), continuationActive: false, terminationReason: 'NO_TOOL_CALL' }).decision, 'continue');
  assert.deepEqual(agy(sb, 'Stop', 'Stop', { ...ids('s8'), continuationActive: true, terminationReason: 'NO_TOOL_CALL' }), {}, 'no endless loop');
});

test('after a Stop continuation, invocation 0 of the same turn does not restart ralph; a re-sent message does', () => {
  const sb = sandbox();
  startRalph(sb, 's9');
  const file = ralphState(sb, 's9');
  const st = () => JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...st(), awaiting_confirmation: false, iteration: 7 }));
  const cont = agy(sb, 'Stop', 'Stop', { ...ids('s9'), continuationActive: false, terminationReason: 'NO_TOOL_CALL', lastUserInput: 'ralph fix the bug in calc.py' });
  assert.equal(cont.decision, 'continue');
  assert.deepEqual(startRalph(sb, 's9'), {}, 'continuation: nothing re-injected');
  assert.equal(st().iteration, 8, 'iteration keeps counting (persistent-mode advanced it), not reset to 1');
  // The user cancels, then sends the very same message again as a new turn: OMC must handle it (Claude Code does).
  writeFileSync(file, JSON.stringify({ ...st(), active: false }));
  const again = startRalph(sb, 's9');
  assert.match(again.injectSteps[0].systemMessage.systemMessage, /MAGIC KEYWORD: RALPH/, 're-sent message is handled');
  assert.equal(st().active, true, 'ralph restarted by the re-sent message');
});

test('a continuation marker never outlives its turn, whatever agy does with the call count', () => {
  const sb = sandbox();
  const prompt = { lastUserInput: 'ralph fix the bug in calc.py' };
  const resend = () => startRalph(sb, 's10');
  for (const endTurn of [
    () => agy(sb, 'PreInvocation', 'PreInvocation', { ...ids('s10'), ...prompt, invocationNum: 1 }), // agy kept counting
    () => agy(sb, 'Stop', 'Stop', { ...ids('s10'), ...prompt, continuationActive: true, terminationReason: 'USER_CANCELED' }),
  ]) {
    startRalph(sb, 's10');
    const file = ralphState(sb, 's10');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), awaiting_confirmation: false }));
    assert.equal(agy(sb, 'Stop', 'Stop', { ...ids('s10'), ...prompt, continuationActive: false, terminationReason: 'NO_TOOL_CALL' }).decision, 'continue');
    endTurn();
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), active: false }));
    assert.match(resend().injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /MAGIC KEYWORD: RALPH/, 'first re-send is handled');
  }
});

test('subagent start and stop are tracked by OMC under the root session (agy has no Subagent events)', () => {
  const sb = sandbox();
  const tracking = () => {
    const f = existsSync(sb.state) && readdirSync(sb.state)
      .map((p) => join(sb.state, p, 'state', 'sessions', 's11', 'subagent-tracking-state.json')).find(existsSync);
    return f ? JSON.parse(readFileSync(f, 'utf8')) : null;
  };
  const created = 'Created the following subagent:\n{\n  "conversationId": "child-1",\n  "logAbsoluteUri": "file:///x"\n}';
  agy(sb, 'PostToolUse', 'PostToolUse.invoke_subagent', {
    ...ids('s11'), result: created, toolCall: { name: 'invoke_subagent', args: { TypeName: 'architect', Prompt: 'review calc.py', Role: 'reviewer' } },
  });
  const started = tracking()?.agents.find((a) => a.agent_id === 'child-1');
  assert.equal(started?.agent_type, 'architect');
  assert.equal(started?.status, 'running');

  assert.deepEqual(agy(sb, 'Stop', 'Stop.subagent', { ...ids('s11', 'child-1'), continuationActive: false }), {}, 'subagent never loops');
  assert.equal(tracking().agents.find((a) => a.agent_id === 'child-1').status, 'completed');

  // A failed invoke_subagent call starts nothing.
  agy(sb, 'PostToolUse', 'PostToolUse.invoke_subagent', { ...ids('s11'), error: 'denied', result: created.replace('child-1', 'child-2') });
  assert.equal(tracking().agents.some((a) => a.agent_id === 'child-2'), false);
});
