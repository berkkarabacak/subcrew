// Checks inside the app's image, without credentials or network, that the real agent programs work with the app
// (.github/container-checks.sh and deploy/release.sh run it in /app).
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { codexExecArgs } from '../src/agents/codex.js';
import { codexBaseArgs } from '../src/agents/codexInfo.js';
import { assertSafetyFeatures } from './codex-features.mjs';
import { killTree } from '../src/agents/processes.js';
import { JsonRpcConnection } from '../src/agents/jsonrpc.js';
import { ACP_CLIENT_CAPABILITIES } from '../src/agents/kimiInfo.js';
import { openAntigravity, initializeAntigravity, closeAntigravity } from '../src/agents/antigravityInfo.js';

const folder = process.env.RUNNER_PROJECTS_DIR;
for (const dir of [process.env.HOME, process.env.CODEX_HOME, process.env.RUNNER_ANTIGRAVITY_HOME]) {
  fs.mkdirSync(dir, { recursive: true });
}
assert.deepEqual(fs.readdirSync(process.env.CODEX_HOME), []);

const pins = Object.fromEntries([...fs.readFileSync('Dockerfile', 'utf8').matchAll(/^ARG (\w+)=(\S+)/gm)].map(m => [m[1], m[2]]));
for (const [program, pin] of [['kimi', pins.KIMI_VERSION], ['codex', pins.CODEX_VERSION], ['agy', pins.AGY_VERSION]]) {
  const run = spawnSync(program, ['--version'], { encoding: 'utf8', timeout: 60_000 });
  assert.ok(pin && run.stdout?.includes(pin), `${program} is not the pinned version ${pin}: ${run.stdout} ${run.stderr}`);
}
import.meta.resolve(`@anthropic-ai/claude-agent-sdk-linux-${process.arch}/package.json`);
console.log('OK    the pinned agent programs are installed');

// Includes codexBaseArgs, the memory server settings and the optional reasoning setting.
// A continued thread too: Codex refuses some options there that a new one accepts.
for (const resumeId of [null, '0f0f0f0f-1111-4222-8333-444444444444']) {
  const args = codexExecArgs({ folder, effort: 'high', instructions: 'Reply directly.', memoryUrl: 'http://127.0.0.1:1/mcp/check', resumeId });
  const run = spawnSync('codex', args, { cwd: folder, input: 'Reply with exactly: OK', encoding: 'utf8', timeout: 60_000 });
  const output = run.stdout + run.stderr;
  assert.ok(!run.error && run.status > 0, 'Expected exec to exit with an error');
  assert.doesNotMatch(output, /unknown|--config|legacy|unrecognized|unexpected argument|invalid (?:value|config)|config(?:uration)? error|failed to (?:load|parse).*config/i);
  assert.match(output, /not logged in|codex login|missing (?:bearer|authentication|api key)|401 Unauthorized|network is unreachable|error sending request|connection (?:refused|failed)|dns error/i);
}
console.log('OK    codex exec accepted the application settings');

const features = spawnSync('codex', [...codexBaseArgs(), 'features', 'list'], { cwd: folder, encoding: 'utf8', timeout: 20_000 });
assert.equal(features.status, 0, 'Could not list Codex features');
const stage = assertSafetyFeatures(features.stdout);
console.log('Codex tool_search_always_defer_mcp_tools stage:', stage);
console.log('OK    Codex safety switches are present and off');

const kimi = spawn('kimi', ['acp'], { cwd: folder, detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
try {
  const rpc = new JsonRpcConnection(kimi);
  const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: ACP_CLIENT_CAPABILITIES }, 30_000);
  assert.equal(init.protocolVersion, 1);
  console.log('OK    kimi acp initialized');
} finally {
  kimi.stdin.end();
  killTree(kimi, { group: true });
}
const agy = openAntigravity({ command: 'agy', args: [] }, process.env.RUNNER_ANTIGRAVITY_HOME, folder);
try {
  await initializeAntigravity(agy.rpc, 30_000);
  console.log('OK    agy acp initialized');
} finally {
  await closeAntigravity(agy, null, null, { quick: true });
}
