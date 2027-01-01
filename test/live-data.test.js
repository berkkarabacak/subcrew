// 1 January 2027: an agent ran one test file inside the live app, and the test wrote into the live database, because the
// file loaded src/paths.js before it chose its own folder.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const run = (args, env) => execFileSync(process.execPath, args, { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, ...env }, encoding: 'utf8' });

test('a test file never uses the data folder of the app it runs in', () => {
  const live = path.join(os.tmpdir(), 'subcrew-live-data');
  const env = { RUNNER_DATA_DIR: live, RUNNER_PROJECTS_DIR: path.join(live, 'projects'), KIMI_CODE_HOME: live, CODEX_HOME: live };
  const used = JSON.parse(run(['--import', './test/fixtures/test-env.mjs', '--input-type=module', '-e',
    "const p = await import('./src/paths.js'); console.log(JSON.stringify([p.DATA_DIR, p.PROJECTS_DIR, process.env.KIMI_CODE_HOME, process.env.CODEX_HOME]))"], env));
  for (const folder of used) assert.ok(folder.includes('subcrew-test-') && !folder.startsWith(live), folder);
  assert.equal(fs.existsSync(live), false);
});

test('agent programs do not get the settings of the app', () => {
  const env = JSON.parse(run(['--input-type=module', '-e', `
    const { kimiEnv } = await import('./src/agents/kimiInfo.js');
    const { codexEnv } = await import('./src/agents/codexInfo.js');
    const { antigravityEnv } = await import('./src/agents/antigravityInfo.js');
    console.log(JSON.stringify([kimiEnv(), codexEnv(process.env.CODEX_HOME), antigravityEnv()].map(env => Object.keys(env))));`], {}));
  for (const names of env) {
    assert.deepEqual(names.filter((name) => /^RUNNER_/i.test(name)), []);
    assert.ok(names.some((name) => /^path$/i.test(name)));
  }
});
