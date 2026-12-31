import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subcrew-checks-'));
const folder = path.join(tmp, 'project');
fs.mkdirSync(folder);
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
const { runProjectCheck } = await import('../src/projectChecks.js');
const { getSetting, setSetting } = await import('../src/settings.js');
const { standingRules } = await import('../src/prompt.js');
const { db } = await import('../src/db.js');
after(() => {
  db.close();
  removeFolder(tmp);
});

const check = (options = {}) => runProjectCheck({
  folder, command: 'node check.cjs', timeoutMs: 8000, signal: new AbortController().signal, ...options,
});

test('the time limit is configurable and only projects with checks get the standing rule', () => {
  assert.equal(getSetting('check_timeout_minutes'), 30);
  setSetting('check_timeout_minutes', 7);
  assert.equal(getSetting('check_timeout_minutes'), 7);
  for (const chat of [true, false]) {
    assert.doesNotMatch(standingRules({}, chat), /app runs .* itself after you finish/);
    const rules = standingRules({ check_command: 'npm test' }, chat);
    assert.equal(rules.split('\n').filter(l => l.includes('app runs')).length, 1);
    assert.match(rules, /app runs .npm test. itself after you finish\. Run only the affected tests/);
    assert.doesNotMatch(rules, /complete, slow test suite/);
  }
});

test('commands use the project folder and low priority without app keys or control variables', async t => {
  const fixture = 'fixture-value-for-filter';
  setSetting('github_token', fixture);
  process.env.SUBCREW_TEST_ALIAS = 'prefix-' + fixture;
  process.env.SUBCREW_TEST_SECRET = 'fixture';
  t.after(() => {
    delete process.env.SUBCREW_TEST_ALIAS;
    delete process.env.SUBCREW_TEST_SECRET;
    setSetting('github_token', '');
  });
  fs.writeFileSync(path.join(folder, 'check.cjs'), `
    const env = process.env;
    if (env.SUBCREW_TEST_ALIAS || env.SUBCREW_TEST_SECRET || env.RUNNER_DATA_DIR || env.ANTHROPIC_BASE_URL) process.exit(2);
    if (require('node:os').getPriority() <= 0) process.exit(3);
    require('node:fs').writeFileSync('ok', '');
  `);
  assert.equal((await check()).status, 'passed');
  assert.ok(fs.existsSync(path.join(folder, 'ok')));
  const missing = await check({ folder: path.join(tmp, 'missing') });
  assert.equal(missing.status, 'not_run');
  assert.match(missing.detail, /Could not run/);
});

test('two checks run at once, waiting checks can be stopped, and a timeout releases a slot', async () => {
  fs.writeFileSync(path.join(folder, 'check.cjs'), 'setInterval(() => {}, 500)');
  const started = [];
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const jobs = controllers.map((c, i) => check({
    signal: c.signal, onStart: () => started.push(i), timeoutMs: i === 0 ? 300 : 5000,
    command: i === 3 ? 'node --version' : 'node check.cjs',
  }));
  assert.deepEqual(started, [0, 1]);
  controllers[2].abort();
  assert.equal((await jobs[2]).status, 'not_run');
  const timeout = await jobs[0];
  assert.equal(timeout.status, 'not_run');
  assert.match(timeout.detail, /time limit/);
  assert.deepEqual(started, [0, 1, 3]);
  controllers[1].abort();
  assert.equal((await jobs[1]).status, 'not_run');
  assert.equal((await jobs[3]).status, 'passed');
});
