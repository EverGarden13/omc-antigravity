#!/usr/bin/env node
// Install this OMC checkout as an Antigravity CLI (agy) plugin. Safe to re-run (it reinstalls).
//
//   node agy/install.mjs [--home DIR] [--state-dir DIR]
//
// --home       HOME for agy (default: $HOME); point it at a scratch folder to try a build without touching yours.
// --state-dir  OMC state root (default: OMC_STATE_DIR from ~/.claude/settings.json, else ~/.omc-state), so OMC
//              never writes .omc/ into the repos agy works in.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'oh-my-claudecode';
const arg = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined; };
const HOME = resolve(arg('--home') || homedir());
const env = { ...process.env, HOME };
const die = (msg) => { console.error(`agy install: ${msg}`); process.exit(1); };

function stateDir() {
  if (arg('--state-dir')) return resolve(arg('--state-dir'));
  try {
    const s = JSON.parse(readFileSync(join(HOME, '.claude', 'settings.json'), 'utf8'));
    if (s.env?.OMC_STATE_DIR) return resolve(HOME, s.env.OMC_STATE_DIR.replace(/^~(?=\/|$)/, HOME));
  } catch { /* no Claude settings: use the default below */ }
  return join(HOME, '.omc-state');
}

const agy = (...a) => spawnSync('agy', a, { env, encoding: 'utf8' });
const frontmatterName = (file) => (existsSync(file) ? /^name:\s*(\S+)/m.exec(readFileSync(file, 'utf8'))?.[1] : undefined);
const skillNames = (dir) => (existsSync(dir)
  ? readdirSync(dir).flatMap((d) => [d, frontmatterName(join(dir, d, 'SKILL.md'))]).filter(Boolean)
  : []);

// 0. Skill-name clashes with the user's own or agy's built-in skills would shadow one of them. Check before touching
//    an existing install, so a refused update leaves the working plugin in place.
const ours = new Set([
  ...skillNames(join(REPO, 'skills')),
  ...readdirSync(join(REPO, 'commands')).filter((f) => f.endsWith('.md')).map((f) => `${NAME}-cmd-${f.slice(0, -3)}`),
]);
const theirs = [...skillNames(join(HOME, '.gemini', 'skills')), ...skillNames(join(HOME, '.gemini', 'antigravity-cli', 'builtin', 'skills'))];
const clashes = [...new Set(theirs.filter((n) => ours.has(n)))];
if (clashes.length) die(`skill name clash, nothing changed: ${clashes.join(', ')}`);

// 1. Stage the checkout's own files (tracked + untracked, not ignored): no .git, no build caches.
const stage = mkdtempSync(join(tmpdir(), 'omc-agy-stage-'));
const files = execFileSync('git', ['-C', REPO, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8' })
  .split('\0').filter((f) => f && existsSync(join(REPO, f)));
for (const f of files) cpSync(join(REPO, f), join(stage, f), { recursive: true });

// 2. Let agy convert the Claude Code plugin (skills, agents, commands, MCP server).
agy('plugin', 'uninstall', NAME);
const inst = agy('plugin', 'install', stage);
rmSync(stage, { recursive: true, force: true });
if (inst.status !== 0) die(`agy plugin install failed:\n${inst.stdout}${inst.stderr}`);
const P = join(HOME, '.gemini', 'config', 'plugins', NAME);
if (!existsSync(join(P, 'plugin.json'))) die(`no plugin at ${P}`);

// 4. Hooks: agy's converter drops OMC's `args` (every hook becomes bare `node`) and moves hooks/hooks.json away.
//    Restore OMC's manifest for the shim and route each agy event through it.
mkdirSync(join(P, 'hooks'), { recursive: true });
cpSync(join(REPO, 'hooks', 'hooks.json'), join(P, 'hooks', 'hooks.json'));
const STATE = stateDir();
const sq = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const cmd = (event, timeout) => ({
  type: 'command',
  timeout,
  command: `OMC_STATE_DIR=${sq(STATE)} CLAUDE_PLUGIN_ROOT=${sq(P)} ${sq(process.execPath)} ${sq(join(P, 'agy', 'shim.mjs'))} ${event}`,
});
writeFileSync(join(P, 'hooks.json'), `${JSON.stringify({
  [NAME]: {
    SessionStart: [cmd('SessionStart', 15)],
    PreInvocation: [cmd('PreInvocation', 70)],
    PreToolUse: [{ matcher: '*', hooks: [cmd('PreToolUse', 75)] }],
    PostToolUse: [{ matcher: '*', hooks: [cmd('PostToolUse', 25)] }],
    Stop: [cmd('Stop', 50)],
  },
}, null, 2)}\n`);

// 5. MCP server `t` must use the same state root.
const mcpFile = join(P, 'mcp_config.json');
const mcp = JSON.parse(readFileSync(mcpFile, 'utf8'));
if (mcp.mcpServers?.t) {
  mcp.mcpServers.t.args = [join(P, 'agy', 'mcp.mjs')]; // starts it in the workspace, see agy/mcp.mjs
  mcp.mcpServers.t.env = { ...mcp.mcpServers.t.env, OMC_STATE_DIR: STATE, CLAUDE_PLUGIN_ROOT: P };
}
writeFileSync(mcpFile, `${JSON.stringify(mcp, null, 2)}\n`);

// 6. Skills: real paths for ${CLAUDE_PLUGIN_ROOT}; drop command-skills that duplicate a skill, and Claude-only `compact`.
for (const d of readdirSync(join(P, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
  const short = d.replace(`${NAME}-cmd-`, '');
  if (short !== d && (existsSync(join(P, 'skills', short)) || short === 'compact')) {
    rmSync(join(P, 'skills', d), { recursive: true, force: true });
    continue;
  }
  for (const f of readdirSync(join(P, 'skills', d), { recursive: true })) {
    const file = join(P, 'skills', d, f);
    if (!String(f).endsWith('.md')) continue;
    const text = readFileSync(file, 'utf8');
    if (text.includes('${CLAUDE_PLUGIN_ROOT}')) writeFileSync(file, text.replaceAll('${CLAUDE_PLUGIN_ROOT}', P));
  }
  splitLongSkill(join(P, 'skills', d));
}

// agy loads only the first 24000 bytes of a skill body (ralph's runs past 33000). Keep the start, move the rest to
// agy-continued.md, and tell the model to read it, so no instruction is silently lost.
function splitLongSkill(dir) {
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  const fm = /^---\n[\s\S]*?\n---\n/.exec(text)?.[0] ?? '';
  const body = text.slice(fm.length);
  const LIMIT = 23000; // bytes, leaving room for the pointer line
  if (Buffer.byteLength(body) <= 24000) return;
  let cut = body.lastIndexOf('\n', LIMIT);
  while (cut > 0 && Buffer.byteLength(body.slice(0, cut)) > LIMIT) cut = body.lastIndexOf('\n', cut - 1);
  if (cut <= 0) return; // no line break to split at: leave it for agy to truncate rather than mangle it
  const rest = join(dir, 'agy-continued.md');
  writeFileSync(rest, body.slice(cut + 1));
  writeFileSync(file, `${fm}${body.slice(0, cut)}\n\n> **This skill continues in \`${rest}\`. Read that file now, before acting on this skill.**\n`);
}
const manifest = JSON.parse(readFileSync(join(P, 'plugin.json'), 'utf8'));
if (Array.isArray(manifest.skills)) {
  manifest.skills = manifest.skills.filter((s) => existsSync(join(P, s)));
  writeFileSync(join(P, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

// 7. Agents: agy's loader skips an agent whose `tools` is a comma string or whose model isn't an agy tier, which is
//    every OMC agent. Map the tiers, drop the Claude tool allow-lists, keep read-only agents read-only.
const TIER = { opus: 'pro', sonnet: 'inherit', haiku: 'flash' };
const WRITE_TOOLS = '[write_file, write_to_file, edit_file, replace_file_content, multi_replace_file_content]';
for (const f of readdirSync(join(P, 'agents')).filter((x) => x.endsWith('.md'))) {
  const file = join(P, 'agents', f);
  const text = readFileSync(file, 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) continue;
  const head = m[1].split('\n').flatMap((line) => {
    const [, key, value = ''] = /^(\w+):\s*(.*)$/.exec(line) || [];
    if (key === 'model') return TIER[value.trim()] ? [`model: ${TIER[value.trim()]}`] : [];
    if (key === 'tools') return [];
    if (key === 'disallowedTools') return /\b(Write|Edit)\b/.test(value) ? [`disabledTools: ${WRITE_TOOLS}`] : [];
    return [line];
  });
  writeFileSync(file, `---\n${head.join('\n')}\n---\n${text.slice(m[0].length)}`);
}

// 8. Rule that maps the Claude Code tool names in OMC's text to agy's tools.
mkdirSync(join(P, 'rules'), { recursive: true });
cpSync(join(REPO, 'agy', 'rules.md'), join(P, 'rules', 'AGENTS.md'));

// 9. 28 OMC skills run the `omc` CLI. Link ~/.local/bin/omc unless an `omc` is already on PATH; replace only a link
//    this script made (it points into the agy plugins folder), so a stale one never blocks an install.
const omcLink = join(HOME, '.local', 'bin', 'omc');
let link = null;
try { link = lstatSync(omcLink).isSymbolicLink() ? readlinkSync(omcLink) : 'not-a-link'; } catch { /* absent */ }
const ourLink = link && link.startsWith(join(HOME, '.gemini', 'config', 'plugins'));
const onPath = spawnSync('sh', ['-c', 'command -v omc'], { env, encoding: 'utf8' }).stdout.trim();
if (ourLink || (!link && !onPath)) {
  if (ourLink) rmSync(omcLink);
  mkdirSync(dirname(omcLink), { recursive: true });
  symlinkSync(join(P, 'bin', 'omc'), omcLink);
}

// 10. Check the result the way agy's loader reads it.
const v = agy('plugin', 'validate', P, '--json');
const report = JSON.parse((v.stdout.match(/^\{[\s\S]*?^\}/m) || ['{}'])[0]);
const errors = (report.findings || []).filter((f) => f.severity === 'error');
if (errors.length) die(`validate errors:\n${errors.map((e) => `  ${e.file}: ${e.message}`).join('\n')}`);
console.log(`installed ${NAME} for agy at ${P}`);
console.log(`  components: ${JSON.stringify(report.components)}; OMC state: ${STATE}`);
console.log('  kill switch: agy plugin disable oh-my-claudecode (or DISABLE_OMC=1)');
