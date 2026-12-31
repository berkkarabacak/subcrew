import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const unix = { skip: process.platform === 'win32' };

function server(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...names) => path.join(dir, ...names);
  fs.mkdirSync(at('bin'));
  fs.mkdirSync(at('app/deploy'), { recursive: true });
  const program = (name, body) => fs.writeFileSync(at('bin', name), '#!/bin/bash\n' + body, { mode: 0o755 });
  program('id', 'echo 0');
  program('install', 'mkdir -p "${!#}"');
  program('curl', 'echo ok');
  program('docker', `
echo "$*" | tr '\\n' ' ' >>"$DIR/calls"
echo >>"$DIR/calls"
case "$*" in
  info*) echo / ;;
  inspect*) echo true ;;
  *'src/cli.js busy') echo 0 ;;
  *'npm test'*) cat >/dev/null ;;
  'run '*'-p 127.0.0.1::4280 '*)
    case "$PROBE" in
      broken) exit 125 ;;
      stuck) sleep 30 ;;
    esac
    # Run the actual check without contacting the internet.
    node -e '
      require("node:https").get = (url, connected) => {
        if (!url.startsWith("https://")) process.exit(1)
        const request = new (require("node:events").EventEmitter)()
        process.nextTick(() => process.env.PROBE === "offline" ? request.emit("error") : connected())
        return request
      }
    '"\${!#}" ;;
esac
`);
  for (const file of ['Dockerfile', 'deploy/config.sh', 'deploy/run.sh']) {
    // Keep host paths in the fixture, including the installed helper that run.sh can refresh.
    const source = fs.readFileSync(file, 'utf8').replaceAll('/usr/local/sbin/', '$DIR/bin/')
      .replaceAll('/var/lib/agent-runner-deploy', '$DIR/deploy-state');
    fs.writeFileSync(at('app', file), source, { mode: 0o755 });
  }
  function run(probe, script = at('app/deploy/run.sh'), extra = {}) {
    fs.writeFileSync(at('calls'), '');
    const result = spawnSync('bash', [script], { encoding: 'utf8', timeout: 15000, env: {
      PATH: `${at('bin')}:${process.env.PATH}`, HOME: dir, DIR: dir, APP_DIR: at('app'), STATE: at('state'),
      DEPLOYED_FILE: at('deploy-state/deployed'), MIN_FREE_GB: '0', DOMAIN: 'agents.example.test',
      DATA: at('data'), CONFIG_FILE: at('run.env'), NETWORK: 'web', PROBE: probe, ...extra,
    } });
    assert.ifError(result.error);
    return { ...result, calls: fs.readFileSync(at('calls'), 'utf8') };
  }
  return { at, run };
}

function checkCleanup(calls) {
  const probe = calls.match(/^run .*--name (\S+) .*127\.0\.0\.1::4280 .*$/m);
  assert.ok(probe, calls);
  assert.match(probe[0], /--rm .*--network web .*claude-agent-runner:latest node -e .*https:\/\//);
  assert.doesNotMatch(probe[0], / -v /);
  assert.notEqual(probe[1], 'agent-runner');
  const removed = calls.indexOf(`rm -f ${probe[1]} `);
  assert.ok(removed > probe.index, calls);
  return removed;
}

for (const mode of ['broken', 'stuck']) {
  test(`a ${mode} Docker start leaves the live app alone and cleans up`, unix, t => {
    const { run } = server(t);
    const { status, stderr, calls } = run(mode);
    assert.notEqual(status, 0);
    assert.match(stderr, /published port.*not stopped/);
    assert.match(stderr, /systemctl restart docker/);
    checkCleanup(calls);
    assert.doesNotMatch(calls, /pause-new-work|^stop |^rm agent-runner |^run -d /m);
  });
}

for (const mode of ['online', 'offline']) {
  test(`a container that starts ${mode} allows the update`, unix, t => {
    const { run } = server(t);
    const { status, stderr, calls } = run(mode);
    assert.equal(status, 0, stderr);
    assert.equal(/WARNING: .*HTTPS/.test(stderr), mode === 'offline');
    assert.ok(checkCleanup(calls) < calls.indexOf('pause-new-work'));
    assert.match(calls, /stop -t 40 agent-runner .*\nrm agent-runner .*\nrun -d .*127\.0\.0\.1:4280:4280 .*claude-agent-runner:latest/);
  });
}

test('skipping the Docker check only applies to this run', unix, t => {
  const { run } = server(t);
  const skipped = run('broken', undefined, { SKIP_DOCKER_PREFLIGHT: '1' });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.doesNotMatch(skipped.calls, /127\.0\.0\.1::4280/);
  assert.match(skipped.calls, /^stop /m);
  assert.notEqual(run('broken').status, 0);
});

test('release.sh and auto-deploy restore only the checkout when port publishing fails', unix, t => {
  const { at, run } = server(t);
  const git = (...args) => execFileSync('git', ['-C', at('app'), '-c', 'user.name=t', '-c', 'user.email=t@example.test',
    ...args], { encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  git('add', '.');
  git('commit', '-qm', 'running');
  const live = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'candidate');
  git('clone', '--bare', '-q', '.', at('github'));
  git('remote', 'add', 'origin', at('github'));
  git('reset', '--hard', live);
  const helper = fs.readFileSync('deploy/auto-deploy.sh', 'utf8')
    .replace('STATE=/var/lib/agent-runner-deploy', 'STATE=$DIR/deploy-state')
    .replace('LOG=/var/log/agent-runner-deploy.log', 'LOG=$DIR/deploy.log')
    .replace('/run/agent-runner-deploy.lock', '"$DIR/deploy.lock"');
  fs.writeFileSync(at('bin/agent-runner-deploy'), helper, { mode: 0o755 });
  const { status, stdout, calls } = run('broken', 'deploy/release.sh');
  assert.equal(status, 1, stdout);
  assert.match(stdout, /systemctl restart docker/);
  assert.equal(git('rev-parse', 'HEAD'), live);
  assert.equal(calls.match(/^build -t claude-agent-runner:latest /gm)?.length, 1, 'no rollback run');
  assert.doesNotMatch(calls, /pause-new-work|^stop |^rm agent-runner /m);
  checkCleanup(calls);
});
