// Checks agy/install.mjs end to end in a throwaway HOME (install and validate need no agy login).
// Run: node --test agy/   (skipped when the agy binary is not installed)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const hasAgy = spawnSync('agy', ['--version']).status === 0;
const opts = { skip: !hasAgy && 'agy CLI not installed', timeout: 900_000 };

function install(home) {
  return spawnSync(process.execPath, [join(REPO, 'agy', 'install.mjs'), '--home', home, '--state-dir', join(home, 'state')],
    { encoding: 'utf8', env: { ...process.env, HOME: home } });
}

function tree(dir) {
  const h = createHash('sha256');
  for (const f of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const p = join(dir, f);
    try { h.update(f).update(readFileSync(p)); } catch { /* directory */ }
  }
  return h.digest('hex');
}

test('install builds a plugin agy loads without errors, keeping every skill instruction', opts, () => {
  const home = mkdtempSync(join(tmpdir(), 'omc-agy-home-'));
  const r = install(home);
  assert.equal(r.status, 0, r.stderr);
  const P = join(home, '.gemini', 'config', 'plugins', 'oh-my-claudecode');

  const v = spawnSync('agy', ['plugin', 'validate', P, '--json'], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  const report = JSON.parse(v.stdout.slice(0, v.stdout.lastIndexOf('}') + 1));
  const errors = report.findings.filter((f) => f.severity === 'error');
  assert.deepEqual(errors, [], 'agy loader errors');
  assert.equal(report.findings.filter((f) => /only the first/.test(f.message)).length, 0, 'no skill body truncated');
  assert.equal(report.components.agents, readdirSync(join(REPO, 'agents')).filter((f) => f.endsWith('.md')).length, 'every OMC agent loads');

  const hooks = readFileSync(join(P, 'hooks.json'), 'utf8');
  assert.doesNotMatch(hooks, /"command": "node"/, 'no bare node hooks');
  assert.match(hooks, /agy\/shim\.mjs' PreInvocation/);
  assert.ok(existsSync(join(P, 'hooks', 'hooks.json')), "OMC's manifest is kept for the shim");
  const mcp = JSON.parse(readFileSync(join(P, 'mcp_config.json'), 'utf8')).mcpServers.t;
  assert.equal(mcp.env.OMC_STATE_DIR, join(home, 'state'));
  assert.match(mcp.args[0], /agy\/mcp\.mjs$/);

  // Split skills: loaded part + agy-continued.md == original body (with the plugin root filled in).
  for (const d of readdirSync(join(P, 'skills'))) {
    const rest = join(P, 'skills', d, 'agy-continued.md');
    if (!existsSync(rest)) continue;
    const src = readFileSync(join(REPO, 'skills', d, 'SKILL.md'), 'utf8').replaceAll('${CLAUDE_PLUGIN_ROOT}', P);
    const fm = /^---\n[\s\S]*?\n---\n/.exec(src)[0];
    const cur = readFileSync(join(P, 'skills', d, 'SKILL.md'), 'utf8').slice(fm.length);
    assert.equal(`${cur.slice(0, cur.lastIndexOf('\n\n> **This skill continues in'))}\n${readFileSync(rest, 'utf8')}`,
      src.slice(fm.length), `${d}: no text lost in the split`);
  }

  const before = tree(P);
  assert.equal(install(home).status, 0);
  assert.equal(tree(P), before, 're-running install gives identical files');
});

test('install refuses a skill-name clash and leaves nothing installed', opts, () => {
  const home = mkdtempSync(join(tmpdir(), 'omc-agy-home-'));
  mkdirSync(join(home, '.gemini', 'skills', 'ralph'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'skills', 'ralph', 'SKILL.md'), '---\nname: ralph\ndescription: x\n---\nx\n');
  const r = install(home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /skill name clash.*ralph/);
  assert.equal(existsSync(join(home, '.gemini', 'config', 'plugins', 'oh-my-claudecode')), false);
});
