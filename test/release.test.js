import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function releaseFixture(t) {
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
  return { dir, at, git, commit, dockerfile, first, program };
}

// deploy/release.sh with stand-ins for Docker and agent-runner-deploy: what it releases, and what it does not.
test('a server releases what passed its tests, once, and keeps its own agent updates', { skip: process.platform === 'win32' }, t => {
  const { dir, at, git, commit, dockerfile, first, program } = releaseFixture(t);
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

// Keep the real run, update and release scripts together. Redirect their system paths
// to this fixture, and let the image's actual Node command run with a fake HTTPS reply.
function deployFixture(t) {
  const { dir, at, git, commit, program } = releaseFixture(t);
  const script = name => fs.readFileSync(`deploy/${name}.sh`, 'utf8')
    .replaceAll('/var/lib/agent-runner-deploy', '$DIR/live')
    .replaceAll('/var/log/agent-runner-deploy.log', '$DIR/deploy.log')
    .replaceAll('/run/agent-runner-deploy.lock', '$DIR/deploy.lock')
    .replaceAll('/usr/local/sbin/agent-runner-deploy', '$DIR/helper');
  fs.mkdirSync(at('github', 'deploy'));
  fs.mkdirSync(at('live'));
  const deployed = at('live', 'deployed');
  const run = at('github', 'deploy', 'run.sh');
  fs.writeFileSync(run, '#!/bin/bash\necho old-restarted >>"$DIR/calls"\n', { mode: 0o755 });
  const old = commit('version', 'old');
  fs.writeFileSync(deployed, old + '\n');
  fs.writeFileSync(run, script('run'));
  fs.copyFileSync('deploy/config.sh', at('github', 'deploy', 'config.sh'));
  fs.writeFileSync(at('github', 'deploy', 'smoke-test.sh'), '#!/bin/bash\necho smoke >>"$DIR/calls"\nexit "$SMOKE"\n', { mode: 0o755 });
  const next = commit('version', 'next');
  program('agent-runner-deploy', script('auto-deploy'));
  program('install', 'mkdir -p "${!#}"');
  program('curl', 'echo ready');
  program('sleep', 'exit 0');
  program('docker', `
if [[ "$*" == *"npm test"* ]]; then cat >/dev/null; exit 0; fi
echo "$*" | tr '\\n' ' ' >>"$DIR/calls"
echo >>"$DIR/calls"
case "$*" in
  info*) echo / ;;
  inspect*) echo true ;;
  exec*' busy')
    if [ "$FAULT" = late ] && [ ! -f "$DIR/waited" ]; then touch "$DIR/waited"; echo 1; else echo 0; fi ;;
  run*' -p 127.0.0.1::4280 '*)
    if [ "$FAULT" = start ] || [ -f "$DIR/waited" ]; then
      echo 'iptables: No chain/target/match by that name' >&2
      exit 125
    fi
    if [ "$FAULT" = timeout ]; then exec /bin/sleep 30; fi
    exec node -e 'globalThis.fetch = async () => {
      if (process.env.FAULT === "offline") throw Error("offline");
      return { status: 503 };
    };'"\${!#}" ;;
esac
`);
  function invoke(fault, command = [run], extra = {}) {
    fs.writeFileSync(at('calls'), '');
    const result = spawnSync('bash', command, { encoding: 'utf8', timeout: 20_000, env: {
      PATH: `${at('bin')}:${process.env.PATH}`, HOME: dir, DIR: dir, APP_DIR: at('app'), STATE: at('release'),
      DEPLOYED_FILE: deployed, MIN_FREE_GB: '0', CONFIG_FILE: at('run.env'), DATA: at('data'), DOMAIN: 'app.example.test',
      NETWORK: 'web', FAULT: fault, SMOKE: '0', ...extra,
    } });
    assert.ifError(result.error);
    const calls = fs.readFileSync(at('calls'), 'utf8');
    const probes = calls.split('\n').filter(line => line.includes(' -p 127.0.0.1::4280 '));
    for (const probe of probes) {
      const name = probe.match(/--name (\S+)/)[1];
      assert.notEqual(name, 'agent-runner');
      assert.match(probe, /--rm .*--network web claude-agent-runner:latest node -e .*https:\/\/api\.github\.com\//);
      assert.doesNotMatch(probe, / -v |--mount|--restart/);
      assert.ok(calls.includes('rm -f ' + name), 'cleanup even after a failed start or timeout');
    }
    return { status: result.status, output: result.stdout + result.stderr, calls, probes };
  }
  const unchanged = () => {
    assert.equal(fs.readFileSync(deployed, 'utf8').trim(), old);
    assert.equal(git('app', 'rev-parse', 'HEAD'), old);
  };
  return { invoke, unchanged, next, at };
}

test('a failed published port leaves the app alone, including through release and automatic rollback', { skip: process.platform === 'win32' }, t => {
  const { invoke, unchanged, next, at } = deployFixture(t);
  for (const cmd of [undefined, [at('bin', 'agent-runner-deploy'), next], ['deploy/release.sh']]) {
    const r = invoke('start', cmd);
    assert.notEqual(r.status, 0, r.output);
    assert.equal(r.probes.length, 1, r.output);
    assert.match(r.output, /could not start.*published port/i);
    assert.match(r.output, /Restarting Docker restores.*network rules/i);
    assert.doesNotMatch(r.calls, /pause-new-work|^stop |^rm (?:-f )?agent-runner\s|^run -d|smoke|old-restarted/m);
    if (cmd) unchanged();
  }
  // An ordinary smoke failure after replacement still restarts the previous version.
  const smoke = invoke('', [at('bin', 'agent-runner-deploy'), next], { SMOKE: '1' });
  assert.equal(smoke.status, 1, smoke.output);
  assert.match(smoke.calls, /stop -t .*run -d .*smoke.*old-restarted/s);
  unchanged();
});

test('a failed HTTPS request warns and continues, and the opt-out lasts only one run', { skip: process.platform === 'win32' }, t => {
  const { invoke } = deployFixture(t);
  const bypass = invoke('start', undefined, { SKIP_DEPLOY_PREFLIGHT: '1' });
  assert.equal(bypass.status, 0, bypass.output);
  assert.equal(bypass.probes.length, 0);
  for (const fault of ['offline', '']) {
    const r = invoke(fault);
    assert.equal(r.status, 0, r.output);
    assert.equal(r.probes.length, 1);
    assert.equal(r.output.includes('no internet connection'), fault === 'offline');
    assert.match(r.calls, /build -t claude-agent-runner:latest .*127\.0\.0\.1::4280.*rm -f .*pause-new-work.*stop -t 40 agent-runner.*rm agent-runner.*run -d .*127\.0\.0\.1:4280:4280/s);
  }
});

test('if Docker breaks while waiting for idle, resume the app without stopping it', { skip: process.platform === 'win32' }, t => {
  const r = deployFixture(t).invoke('late');
  assert.equal(r.status, 75, r.output);
  assert.equal(r.probes.length, 2);
  assert.match(r.calls, /pause-new-work.*busy.*127\.0\.0\.1::4280.*resume-new-work/s);
  assert.doesNotMatch(r.calls, /stop -t|rm agent-runner\b|run -d/);
});

test('a hung container start times out and cleans up before pausing the app', { skip: process.platform === 'win32' }, t => {
  const r = deployFixture(t).invoke('timeout');
  assert.equal(r.status, 75, r.output);
  assert.equal(r.probes.length, 1);
  assert.doesNotMatch(r.calls, /pause-new-work|stop -t|rm agent-runner\b|run -d/);
});

test('sites on the same server are reached directly, and later updates keep them', { skip: process.platform === 'win32' }, t => {
  const { invoke, at } = deployFixture(t);
  const started = r => r.calls.split('\n').find(line => line.startsWith('run -d '));
  assert.doesNotMatch(invoke('').calls, /--add-host/);
  const both = /--add-host nodera\.example\.test:host-gateway --add-host wiki\.example\.test:host-gateway /;
  for (const extra of [{ LOCAL_SITES: 'nodera.example.test, wiki.example.test' }, {}]) {
    const r = invoke('', undefined, extra);
    assert.equal(r.status, 0, r.output);
    assert.match(started(r), both);
    assert.match(r.probes[0], both, 'the test container is started the same way');
    assert.match(fs.readFileSync(at('run.env'), 'utf8'), /^LOCAL_SITES=nodera\.example\.test,wiki\.example\.test$/m);
  }
  const saved = fs.readFileSync(at('run.env'), 'utf8');
  for (const LOCAL_SITES of ['https://nodera.example.test', 'nodera.example.test:443', 'nodera.example.test,--privileged']) {
    const r = invoke('', undefined, { LOCAL_SITES });
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /LOCAL_SITES must be host names/);
    assert.doesNotMatch(r.calls, /^build |^run |^stop /m);
    assert.equal(fs.readFileSync(at('run.env'), 'utf8'), saved);
  }
});
