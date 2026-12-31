import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeFolder } from './fixtures/remove-folder.mjs';
import {
  DEFAULT_REVIEW_PATHS, reviewPaths, matchingReviewPaths, reviewEligibility, chooseReviewAgent,
  validateReviewAnswer, isSecretPath, REVIEW_PATH_COUNT_LIMIT,
} from '../src/reviewPolicy.js';
// reviewInput is loaded after the test data folder is set below.

const testData = fs.mkdtempSync(path.join(os.tmpdir(), 'review-policy-data-'));
const previousData = process.env.RUNNER_DATA_DIR;
process.env.RUNNER_DATA_DIR = testData;
after(() => {
  if (previousData == null) delete process.env.RUNNER_DATA_DIR;
  else process.env.RUNNER_DATA_DIR = previousData;
  removeFolder(testData);
});

const sample = { added: ['src/auth.js'], changed: ['src/payments.js'], removed: [] };

test('risky path patterns match whole path parts and words, not lookalikes', () => {
  const yes = ['src/auth.js', 'src/sign-in/session.js', 'src/oauth.ts', 'src/permissions.js', 'src/payments/refund.js', 'src/database/db.js', 'src/migrations/001.sql'];
  for (const file of yes) assert.ok(matchingReviewPaths(DEFAULT_REVIEW_PATHS, [file]).includes(file), file);
  for (const file of ['src/author.js', 'public/tokens.css', 'src/oauthish.js', 'src/paymentProcessor.js']) {
    assert.equal(matchingReviewPaths('auth\ntoken\npayment', [file]).length, 0, file);
  }
  assert.deepEqual(matchingReviewPaths('src/*/auth?.js\n**/migrations/**', ['src/main/auth1.js', 'db/migrations/001.sql']), ['db/migrations/001.sql', 'src/main/auth1.js']);
  assert.deepEqual(matchingReviewPaths('**/*.sql', ['src/schema.SQL', 'root.sql']), ['root.sql', 'src/schema.SQL']);
});

test('review path settings allow empty and enforce size and count', () => {
  assert.equal(reviewPaths(''), '');
  assert.equal(reviewPaths(' auth \n\n db '), 'auth\ndb');
  assert.equal(reviewPaths(undefined), DEFAULT_REVIEW_PATHS);
  assert.throws(() => reviewPaths('x'.repeat(4001)), /at most/);
  assert.throws(() => reviewPaths('x'.repeat(121)), /at most/);
  assert.throws(() => reviewPaths(Array.from({ length: REVIEW_PATH_COUNT_LIMIT + 1 }, () => 'x').join('\n')), /at most/);
  assert.throws(() => reviewPaths('a\rb'), /at most/);
});

test('every excluded case stays out of review', () => {
  const base = { trigger: 'chat', status: 'success', changedCount: 1, reviewPaths: 'auth', matches: ['auth.js'] };
  assert.equal(reviewEligibility(base).planned, true);
  for (const [name, change] of [
    ['scheduled', { trigger: 'schedule' }], ['keep going', { trigger: 'continue' }], ['stopped', { stopped: true }],
    ['failed', { status: 'failed' }], ['no changes', { changedCount: 0 }], ['review', { reviewOf: 2 }],
    ['repair', { reviewRepairOf: 2 }], ['off', { reviewPaths: '' }], ['no match', { matches: [] }],
  ]) {
    const result = reviewEligibility({ ...base, ...change });
    assert.equal(result.planned, false, name);
    assert.ok(result.reason, name);
  }
});

test('only another ready subscription agent, else the same one, can review', () => {
  const ready = agent => agent === 'kimi';
  assert.equal(chooseReviewAgent('codex', ready), 'kimi');
  assert.equal(chooseReviewAgent('kimi', ready), 'kimi');
  assert.equal(chooseReviewAgent('openai', ready), 'kimi');
  assert.equal(chooseReviewAgent('claude', () => true, ['claude', 'openai']), null);
  assert.equal(chooseReviewAgent('openrouter', () => false), null);
});

test('review answers are bounded, machine-readable and tied to changed files', () => {
  assert.deepEqual(validateReviewAnswer('{"findings":[{"file":"src/auth.js","line":4,"problem":"Passwords are logged."}]}', sample),
    [{ file: 'src/auth.js', line: 4, problem: 'Passwords are logged.' }]);
  assert.deepEqual(validateReviewAnswer('```json\n{"findings":[]}\n```', sample), []);
  for (const wrong of [
    '', 'not json', '{}', '{"findings":null}',
    JSON.stringify({ findings: Array(11).fill({ file: 'src/auth.js', line: 1, problem: 'x' }) }),
    '{"findings":[{"file":"src/other.js","line":1,"problem":"x"}]}',
    '{"findings":[{"file":"src/auth.js","line":0,"problem":"x"}]}',
    '{"findings":[{"file":"src/auth.js","line":1,"problem":""}]}',
  ]) assert.equal(validateReviewAnswer(wrong, sample), null, wrong.slice(0, 80));
});

test('a finding cannot name a file when nothing changed', () => {
  const answer = '{"findings":[{"file":"any.js","line":1,"problem":"x"}]}';
  assert.equal(validateReviewAnswer(answer, { added: [], changed: [], removed: [] }), null);
});

test('secret files never enter a review diff', () => {
  for (const file of ['.env', '.env.local', 'config/credentials.json', 'config/auth.json', 'config/service-account.json', 'keys/private.key', 'id_ed25519']) assert.equal(isSecretPath(file), true, file);
  assert.equal(isSecretPath('src/environment.js'), false);
});

test('unified diffs show changed lines and stay bounded', async () => {
  const { unifiedDiff } = await import('../src/reviewInput.js');
  const diff = unifiedDiff('a.js', Buffer.from('one\ntwo\nthree\n'), Buffer.from('one\nchanged\nthree\n'));
  assert.match(diff, /-two/);
  assert.match(diff, /\+changed/);
  assert.ok(unifiedDiff('a.js', Buffer.from('x'.repeat(100)), Buffer.from('y'.repeat(100)), 100).includes('cut here'));
});

test('review prompts use the original restore point and omit secret file contents', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'review-prompt-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'review-prompt-data-'));
  t.after(() => { removeFolder(folder); removeFolder(data); });
  const oldData = process.env.RUNNER_DATA_DIR;
  process.env.RUNNER_DATA_DIR = data;
  try {
    const { createReviewPrompt } = await import('../src/reviewInput.js');
    const { createRestorePoint } = await import('../src/restorePoints.js');
    fs.writeFileSync(path.join(folder, 'auth.js'), 'const safe = true;\n');
    fs.writeFileSync(path.join(folder, '.env'), 'do-not-send');
    const ref = await createRestorePoint({ id: 1, folder, github_repo: null, restore_mode: 'zip' }, 1, 10);
    fs.writeFileSync(path.join(folder, 'auth.js'), 'const safe = false;\n');
    const prompt = await createReviewPrompt({ folder, restoreRef: ref, request: 'Review this', changed: { added: [], changed: ['auth.js', '.env'], removed: [] } });
    assert.match(prompt, /-const safe = true;/);
    assert.match(prompt, /\+const safe = false;/);
    assert.match(prompt, /secret file omitted/);
    assert.doesNotMatch(prompt, /do-not-send/);
    assert.ok(prompt.startsWith('SUBCREW RISK REVIEW'));
  } finally {
    if (oldData == null) delete process.env.RUNNER_DATA_DIR;
    else process.env.RUNNER_DATA_DIR = oldData;
  }
});


test('git restore diffs include newly created untracked files', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'review-git-restore-'));
  t.after(() => removeFolder(folder));
  execFileSync('git', ['init', '--quiet', folder]);
  const { createRestorePoint, diffRestorePoint } = await import('../src/restorePoints.js');
  fs.writeFileSync(path.join(folder, 'tracked.txt'), 'before\n');
  const ref = await createRestorePoint({ id: 1, folder, github_repo: null, restore_mode: 'git' }, 1, 10);
  fs.writeFileSync(path.join(folder, 'auth.js'), 'new risky file\n');
  fs.writeFileSync(path.join(folder, 'tracked.txt'), 'after\n');
  const changed = await diffRestorePoint(folder, ref);
  assert.deepEqual(changed.added, ['auth.js']);
  assert.deepEqual(changed.changed, ['tracked.txt']);
});
