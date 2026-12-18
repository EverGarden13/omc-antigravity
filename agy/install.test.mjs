// Checks agy/install.mjs end to end in a throwaway HOME (install and validate need no agy login).
// Run: node --test agy/   (skipped when the agy binary is not installed)
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const hasAgy = spawnSync('agy', ['--version']).status === 0;
const homes = [];
after(() => { for (const d of homes) rmSync(d, { recursive: true, force: true }); });
const newHome = () => { const d = mkdtempSync(join(tmpdir(), 'omc-agy-home-')); homes.push(d); return d; };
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
  const home = newHome();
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
  const home = newHome();
  mkdirSync(join(home, '.gemini', 'skills', 'ralph'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'skills', 'ralph', 'SKILL.md'), '---\nname: ralph\ndescription: x\n---\nx\n');
  const r = install(home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /skill name clash.*ralph/);
  assert.equal(existsSync(join(home, '.gemini', 'config', 'plugins', 'oh-my-claudecode')), false);
});

test('a refused update (skill clash) leaves the working plugin untouched', opts, () => {
  const home = newHome();
  assert.equal(install(home).status, 0);
  const P = join(home, '.gemini', 'config', 'plugins', 'oh-my-claudecode');
  const before = tree(P);
  mkdirSync(join(home, '.gemini', 'skills', 'review'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: x\n---\nx\n');
  const r = install(home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /clash.*review/);
  assert.equal(tree(P), before);
});

test('the generated hook command runs under sh -c from the plugin folder, as agy runs it', opts, () => {
  const home = newHome();
  assert.equal(install(home).status, 0);
  const P = join(home, '.gemini', 'config', 'plugins', 'oh-my-claudecode');
  const command = JSON.parse(readFileSync(join(P, 'hooks.json'), 'utf8'))['oh-my-claudecode'].PreToolUse[0].hooks[0].command;
  const payload = JSON.parse(readFileSync(join(REPO, 'agy', 'fixtures', 'PreToolUse.run_command.json'), 'utf8'));
  const r = spawnSync('sh', ['-c', command], { cwd: P, input: JSON.stringify({ ...payload, cwd: home }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {});
});

test('omc is linked onto PATH when missing, and a stale link of ours is replaced', opts, () => {
  const home = newHome();
  // A PATH without any omc, but with agy (which may share a folder with an omc link).
  const bin = join(home, 'test-bin');
  mkdirSync(bin);
  symlinkSync(spawnSync('sh', ['-c', 'command -v agy'], { encoding: 'utf8' }).stdout.trim(), join(bin, 'agy'));
  const PATH = [bin, ...process.env.PATH.split(':').filter((d) => !existsSync(join(d, 'omc')))].join(':');
  const run = () => spawnSync(process.execPath, [join(REPO, 'agy', 'install.mjs'), '--home', home, '--state-dir', join(home, 'state')],
    { encoding: 'utf8', env: { ...process.env, HOME: home, PATH } });
  const link = join(home, '.local', 'bin', 'omc');
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(join(home, '.gemini', 'config', 'plugins', 'gone', 'bin', 'omc'), link); // dangling, made by an old install
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readlinkSync(link), join(home, '.gemini', 'config', 'plugins', 'oh-my-claudecode', 'bin', 'omc'));
  assert.equal(spawnSync(link, ['--version'], { encoding: 'utf8' }).status, 0);
});
