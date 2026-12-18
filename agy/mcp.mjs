#!/usr/bin/env node
// Start OMC's MCP server (`t`) for Antigravity CLI.
// agy launches plugin MCP servers in the plugin's own folder, but OMC's state tools only trust the repository of the
// server's working directory (Claude Code starts it in the project). agy's environment still carries PWD, the
// folder agy was started in, so start there.
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';

const pwd = process.env.PWD;
if (pwd && existsSync(pwd) && statSync(pwd).isDirectory()) process.chdir(pwd);
createRequire(import.meta.url)('../bridge/mcp-server.cjs');
