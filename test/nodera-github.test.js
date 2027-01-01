// Work from Nodera on a repository: the pull request that Subcrew opens comes back with the result, and a comment goes
// on in the same one, also after another item had the folder. GitHub is a local bare repository and a stand-in API.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeNodera, NODERA_KEY } from './fixtures/fake-nodera.mjs';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-nodera-github-'));
const bare = path.join(tmp, 'remotes', 'mira', 'lamps.git');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Mira', '-c', 'user.email=mira@example.test', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const pulls = [];
let github;
let app;
let base;
let nodera;

before(async () => {
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README.md'), '# Lamps\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'Lamps');
  git(tmp, 'clone', '-q', '--bare', seed, bare);

  github = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const answer = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/user') return answer(200, { id: 1, login: 'mira' });
    if (url.pathname === '/repos/mira/lamps') return answer(200, { default_branch: 'main', permissions: { push: true } });
    if (url.pathname === '/repos/mira/lamps/pulls' && req.method === 'POST') {
      let text = '';
      for await (const part of req) text += part;
      const number = pulls.length + 1;
      pulls.push({ ...JSON.parse(text), number, state: 'open', html_url: `https://github.com/mira/lamps/pull/${number}` });
      return answer(201, pulls.at(-1));
    }
    if (url.pathname === '/repos/mira/lamps/pulls') return answer(200, pulls.filter((pull) => `mira:${pull.head}` === url.searchParams.get('head')));
    const pull = pulls[Number(url.pathname.split('/').at(-1)) - 1];
    return pull ? answer(200, pull) : answer(404, {});
  });
  await new Promise((resolve) => github.listen(0, '127.0.0.1', resolve));
  const data = path.join(tmp, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'github-token.key'), 'github_pat_made_up_for_this_test_only');
  nodera = await fakeNodera();
  app = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${43000 + Math.floor(Math.random() * 6000)}`], {
    env: {
      ...process.env, RUNNER_DATA_DIR: data, RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'), RUNNER_SERVER: '', RUNNER_LAUNCHER: '',
      RUNNER_GITHUB_API: `http://127.0.0.1:${github.address().port}`, RUNNER_GITHUB_GIT: new URL(`file://${path.join(tmp, 'remotes')}`).href,
      RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]),
      RUNNER_CODEX_HOME: path.join(data, 'codex'), KIMI_CODE_HOME: path.join(tmp, 'kimi'), FAKE_CODEX_STATE: tmp,
      RUNNER_KIMI_COMMAND: JSON.stringify([path.join(tmp, 'not-there')]), RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([path.join(tmp, 'not-there')]),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  app.stderr.on('data', (text) => (output += text));
  base = await new Promise((resolve, reject) => {
    app.stdout.on('data', (text) => {
      output += text;
      const found = output.match(/is running at (http:\/\/127\.0\.0\.1:\d+)/);
      if (found) resolve(found[1]);
    });
    app.once('exit', () => reject(new Error(output)));
  });
  const page = await fetch(base);
  const cookie = page.headers.get('set-cookie').split(';')[0];
  await page.arrayBuffer();
  const connected = await fetch(`${base}/api/settings/nodera`, { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ address: nodera.address, key: NODERA_KEY }) });
  assert.equal(connected.status, 200);
});
after(async () => {
  const gone = app && once(app, 'exit');
  app?.kill('SIGKILL');
  await gone;
  await nodera?.close();
  await new Promise((resolve) => github.close(resolve));
  removeFolder(tmp);
});

test('each item has its own pull request, and a comment goes on in it', async () => {
  const lamp = nodera.give('codex', 'The lamp remembers its light', { repository: 'mira/lamps' });
  const done = await nodera.until(lamp, 'done', 40_000);
  assert.equal(done.problem, '');
  assert.deepEqual(done.pull, { number: 1, url: 'https://github.com/mira/lamps/pull/1' });
  // The key is in the title and in the commit, which is how Nodera finds both.
  assert.equal(pulls[0].title, 'LAMP-1: The lamp remembers its light');
  assert.match(git(bare, 'log', '-1', '--format=%s', pulls[0].head), /^LAMP-1: The lamp remembers its light/);

  const door = await nodera.until(nodera.give('codex', 'A door', { repository: 'mira/lamps' }), 'done', 40_000);
  assert.equal(door.place, done.place, 'the same project, whatever its name there');
  assert.equal(door.pull.number, 2);
  assert.notEqual(pulls[1].head, pulls[0].head);

  const before = git(bare, 'rev-parse', pulls[0].head);
  const again = await nodera.until(nodera.tell(lamp, 'And a switch.'), 'done', 40_000);
  assert.equal(again.pull.number, 1);
  assert.equal(pulls.length, 2);
  // The stand-in writes the name of its session in the file, and that is the one of the first time: nothing changed.
  assert.equal(git(bare, 'rev-parse', pulls[0].head), before);
  assert.equal(git(bare, 'rev-parse', 'main'), git(path.join(tmp, 'seed'), 'rev-parse', 'HEAD'), 'nothing is merged');
});
