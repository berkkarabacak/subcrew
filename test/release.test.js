import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// deploy/release.sh with stand-ins for Docker and agent-runner-deploy: what it releases, and what it does not.
test('a server releases what passed its tests, once, and keeps its own agent updates', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...names) => path.join(dir, ...names);
  const git = (folder, ...args) => execFileSync('git', ['-C', at(folder), '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  function commit(file, text) {
    fs.mkdirSync(path.dirname(at('github', file)), { recursive: true });
    fs.writeFileSync(at('github', file), text);
    git('github', 'add', '-A');
    git('github', 'commit', '-qm', `Change ${file}`);
    return git('github', 'rev-parse', 'HEAD');
  }
  const dockerfile = (kimi, rest = '') => `FROM node:24\n${rest}\n\n\nARG KIMI_VERSION=${kimi}\n`;
  fs.mkdirSync(at('github'));
  git('github', 'init', '-qb', 'main');
  commit('package.json', '{}');
  commit('package-lock.json', '{}');
  commit('scripts/agent-updates.mjs', '');
  const first = commit('Dockerfile', dockerfile('1.0.0'));
  git('.', 'clone', '-q', 'github', 'app');

  fs.mkdirSync(at('bin'));
  const program = (name, text) => fs.writeFileSync(at('bin', name), `#!/bin/bash\n${text}`, { mode: 0o755 });
  program('id', 'echo 0\n');
  // Reporting must not run while holding the release lock, even if a
  // reporting command gets stuck. Make the sender wait for the lock to open.
  program('sha256sum', `
if { true >&8; } 2>/dev/null; then echo inherited >>"$DIR/blocked"; fi
exec /usr/bin/sha256sum
`);
  program('docker', `
echo "$1" >>"$DIR/docker-calls"
case "$*" in
  info*) echo / ;;
  'exec agent-runner node src/cli.js alert-failure '*)
    if { true >&8; } 2>/dev/null; then echo inherited >>"$DIR/blocked"; fi
    flock -w 5 "$STATE/lock" true || echo stalled >>"$DIR/blocked"
    echo "$6" >>"$DIR/reports"
    [ ! -e "$DIR/offline" ] || exit 1 ;;
  *'npm test'*) tar t >"$DIR/files" && grep -qx Dockerfile "$DIR/files" && exit "$TESTS" ;;
  *agent-updates.mjs*) [ -z "$KIMI" ] || {
    printf 'kimi-%s\\nAgent programs: Kimi → %s\\n' "$KIMI" "$KIMI" >"$STATE/updates/update"
    sed -i "s/^ARG KIMI_VERSION=.*/ARG KIMI_VERSION=$KIMI/" "$STATE/updates/Dockerfile"
  } ;;
esac
`);
  program('agent-runner-deploy', `
echo "$*" >>"$DIR/deploys"
git -C "$APP_DIR" fetch -q origin main
echo "\${!#}" >"$DEPLOYED_FILE"
git -C "$APP_DIR" checkout -q -B main "\${!#}"
`);
  const run = (what, { tests = 0, kimi = '' } = {}) => {
    fs.rmSync(at('docker-calls'), { force: true });
    const result = spawnSync('bash', ['deploy/release.sh', ...what ? [what] : []], { encoding: 'utf8', env: {
      PATH: `${at('bin')}:${process.env.PATH}`, HOME: dir, DIR: dir, TESTS: String(tests), KIMI: kimi, MIN_FREE_GB: '0',
      APP_DIR: at('app'), STATE: at('state'), DEPLOYED_FILE: at('deployed'),
    } });
    const calls = fs.existsSync(at('docker-calls')) ? fs.readFileSync(at('docker-calls'), 'utf8') : '';
    return { ...result, tested: calls.includes('build') };
  };
  const deploys = () => (fs.existsSync(at('deploys')) ? fs.readFileSync(at('deploys'), 'utf8').trim().split('\n') : []);
  const live = () => fs.readFileSync(at('deployed'), 'utf8').trim();
  fs.writeFileSync(at('deployed'), first + '\n');

  let r = run('timer');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /No newer agent programs/);
  assert.match(run('timer').stdout, /Nothing new/);
  assert.ok(!r.tested);

  const good = commit('a.txt', 'good');
  r = run('timer');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout.trim().split('\n').at(-1), /^OK: .* is live\.$/);
  assert.deepEqual(deploys(), [good]);
  assert.ok(!fs.existsSync(at('state', 'work')));

  const pending = () => fs.readdirSync(at('state')).filter(name => name.startsWith('alert-'));
  const reported = kind => fs.existsSync(at('reports')) && fs.readFileSync(at('reports'), 'utf8').split('\n').includes(kind);
  const waitFor = condition => {
    const until = Date.now() + 5000;
    while (!condition() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    assert.ok(condition());
  };
  fs.writeFileSync(at('offline'), '');
  const bad = commit('a.txt', 'bad');
  r = run('timer', { tests: 1 });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout.trim().split('\n').at(-1), /^FAILED: .* not all tests passed/);
  assert.deepEqual(deploys(), [good]);
  waitFor(() => reported('release'));
  assert.ok(!fs.existsSync(at('blocked')), 'reporting inherited the release lock');
  assert.equal(pending().length, 1, 'app down: keep the report');
  fs.unlinkSync(at('offline'));
  assert.match(run('status').stdout, new RegExp(`${bad.slice(0, 7)} FAILED and is not released`));
  assert.ok(!run('timer').tested, 'a failed commit is not tried again by itself');
  waitFor(() => pending().length === 0);
  assert.equal(run(bad).status, 0, 'but it is by hand');
  assert.equal(live(), bad);
  assert.doesNotMatch(run('status').stdout, /FAILED and/);
  assert.ok(!run().tested);
  assert.equal(run('0'.repeat(40)).status, 1);

  assert.equal(run('timer', { kimi: '1.0.0-test', tests: 1 }).status, 1);
  waitFor(() => reported('update') && !pending().length);
  fs.rmSync(at('state', 'failed', 'kimi-1.0.0-test.log'));
  const versionAt = commit => git('app', 'show', `${commit}:Dockerfile`).match(/KIMI_VERSION=(.*)/)[1];
  assert.equal(run('timer', { kimi: '1.0.1' }).status, 0);
  assert.equal(deploys().at(-1), `local ${live()}`);
  assert.equal(git('app', 'rev-parse', `${live()}^`), bad);
  assert.equal(versionAt(live()), '1.0.1');
  assert.match(run('status').stdout, /Agent programs: Kimi → 1\.0\.1/);

  // A new commit of main keeps the server's update; once main has a version of its own, main's counts.
  const next = commit('a.txt', 'next');
  assert.equal(run('timer').status, 0);
  assert.equal(git('app', 'rev-parse', `${live()}^`), next);
  assert.match(run('status').stdout, new RegExp(`OK: ${next.slice(0, 7)} .* with this server's agent updates passed`));
  assert.equal(versionAt(live()), '1.0.1');
  git('github', 'fetch', '-q', at('app'), 'main');
  git('github', 'reset', '-q', '--hard', 'FETCH_HEAD');
  assert.match(run('status').stdout, /only this server has, not GitHub:\n  none\n/);
  assert.ok(!run('timer').tested);
  const broken = commit('a.txt', 'broken');
  assert.equal(run('timer', { tests: 1 }).status, 1);
  assert.ok(fs.existsSync(at('state', 'failed', `${broken}.log`)));
  const own = commit('Dockerfile', dockerfile('1.0.2'));
  assert.equal(run('timer').status, 0);
  assert.deepEqual(fs.readdirSync(at('state', 'failed')), [], 'a later commit that passed settles the failure');
  assert.equal(live(), own);
});
