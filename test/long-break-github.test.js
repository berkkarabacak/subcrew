// A long-break fresh start on a GitHub project keeps the chat's branch and its open pull request: verified against a
// local bare git remote over smart HTTP (git http-backend) and a local GitHub API, with the fake Kimi agent.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subcrew-lb-git-'));
const remotes = path.join(tmp, 'remotes');
const bare = path.join(remotes, 'owner', 'repo.git');
const token = 'github_pat_test_token_1234567890abcdef';
const basic = 'Basic ' + Buffer.from('x-access-token:' + token).toString('base64');

process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_SERVER = '';
process.env.RUNNER_AUTO_STAND_IN = 'off';
process.env.KIMI_CODE_HOME = path.join(tmp, 'kimi-home');
process.env.FAKE_KIMI_STATE = path.join(tmp, 'kimi-state');
fs.mkdirSync(process.env.FAKE_KIMI_STATE, { recursive: true });
process.env.RUNNER_KIMI_COMMAND = JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]);
process.env.RUNNER_KIMI_QUIET_MS = '300';

let apiServer;
let mcpServer;
let dbRef;
let activeRunCountRef;
let stopRunRef;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

after(async () => {
  try {
    for (const { id } of dbRef.prepare('SELECT id FROM projects').all()) stopRunRef?.(id);
    const deadline = Date.now() + 15_000;
    while (activeRunCountRef?.() && Date.now() < deadline) await sleep(100);
    dbRef?.close();
  } catch { /* cleanup best effort */ }
  mcpServer?.closeAllConnections?.();
  mcpServer?.close();
  apiServer?.closeAllConnections?.();
  apiServer?.close();
  removeFolder(tmp);
});

const prs = [];

async function githubAPI(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/git/')) return gitHTTP(req, res, url);
  const respond = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  if (req.headers.authorization !== 'Bearer ' + token) return respond(401, { message: 'Bad credentials' });
  if (url.pathname === '/user') return respond(200, { id: 123, login: 'test-user', name: 'Test User' });
  if (url.pathname === '/repos/owner/repo') return respond(200, { default_branch: 'main', permissions: { push: true } });
  if (url.pathname === '/repos/owner/repo/pulls') {
    if (req.method === 'GET') {
      return respond(200, prs.filter((pr) => pr.state === 'open' && 'owner:' + pr.head === url.searchParams.get('head')));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const pr = { ...body, number: prs.length + 1, state: 'open', html_url: `https://github.example/owner/repo/pull/${prs.length + 1}` };
    prs.push(pr);
    return respond(201, pr);
  }
  const id = Number(url.pathname.split('/').at(-1));
  if (url.pathname.startsWith('/repos/owner/repo/pulls/') && prs[id - 1]) return respond(200, prs[id - 1]);
  return respond(404, { message: 'Not found' });
}

async function gitHTTP(req, res, url) {
  if (req.headers.authorization !== basic) return res.writeHead(401).end();
  const backend = spawn('git', ['http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: remotes,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname.slice('/git'.length),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      CONTENT_LENGTH: req.headers['content-length'] ?? '',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  backend.stdin.on('error', () => {});
  req.pipe(backend.stdin);
  let headers = Buffer.alloc(0);
  for await (const chunk of backend.stdout) {
    if (res.headersSent) {
      res.write(chunk);
      continue;
    }
    headers = Buffer.concat([headers, chunk]);
    const end = headers.indexOf('\r\n\r\n');
    if (end < 0) continue;
    let status = 200;
    for (const header of headers.subarray(0, end).toString().split('\r\n')) {
      const sep = header.indexOf(':');
      const name = header.slice(0, sep);
      const value = header.slice(sep + 1).trim();
      if (name === 'Status') status = Number(value.split(' ')[0]);
      else res.setHeader(name, value);
    }
    res.writeHead(status);
    res.write(headers.subarray(end + 4));
  }
  if (!res.headersSent) res.writeHead(502);
  res.end();
}

test('long-break fresh start on a GitHub project keeps the branch, the open PR and the conversation', async () => {
  apiServer = http.createServer((req, res) => githubAPI(req, res).catch((err) => res.writeHead(500).end(String(err))));
  apiServer.listen(0, '127.0.0.1');
  await once(apiServer, 'listening');
  const port = apiServer.address().port;

  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(tmp, 'init', '--bare', '--initial-branch=main', bare);
  git(bare, 'config', 'http.receivepack', 'true');
  const seed = path.join(tmp, 'seed');
  git(tmp, 'clone', bare, seed);
  fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=Tester', '-c', 'user.email=test@example.test', 'commit', '-m', 'Initial');
  git(seed, 'push', 'origin', 'main');

  process.env.RUNNER_GITHUB_API = `http://127.0.0.1:${port}`;
  process.env.RUNNER_GITHUB_GIT = `http://127.0.0.1:${port}/git`;

  const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
  const express = (await import('express')).default;
  const mcpApp = express();
  mcpApp.use(express.json({ limit: '5mb' }));
  mountMemoryMcp(mcpApp);
  mcpServer = await new Promise((resolve) => {
    const s = mcpApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  setServerPort(mcpServer.address().port);

  const { setSetting } = await import('../src/settings.js');
  setSetting('github_token', token);
  const { createProject, getProject } = await import('../src/projects.js');
  const { ensureStandardEntries } = await import('../src/memory.js');
  const runner = await import('../src/runner.js');
  const { startRun, activeRunId, activeRunCount, stopRun } = runner;
  const { db } = await import('../src/db.js');
  dbRef = db;
  activeRunCountRef = activeRunCount;
  stopRunRef = stopRun;

  const folder = path.join(tmp, 'work');
  git(tmp, 'clone', '-c', 'core.autocrlf=false', bare, folder);
  git(folder, 'remote', 'set-url', 'origin', `http://127.0.0.1:${port}/git/owner/repo.git`);
  let p = createProject({ name: 'GH break', folder, agent: 'kimi', task_prompt: 'Keep going.', schedule: { type: 'interval', minutes: 30 } });
  ensureStandardEntries(p.id);
  const { setProjectFields } = await import('../src/projects.js');
  setProjectFields(p.id, { github_repo: 'owner/repo', github_base: 'main' });
  p = getProject(p.id);

  const runAndWait = async (message, usages) => {
    const started = startRun(p.id, 'chat', { message: usages ? `[fake:wait=1200] ${message}` : message });
    assert.equal(started.status, 'running');
    if (usages) {
      let sid = null;
      for (let i = 0; i < 400 && !sid; i++) {
        sid = db.prepare('SELECT session_id FROM runs WHERE id = ?').get(started.runId)?.session_id;
        if (!sid) await sleep(25);
      }
      { const r = db.prepare('SELECT status, error FROM runs WHERE id = ?').get(started.runId); assert.ok(sid, `no session id: ${r.status} ${r.error}`); }
      const home = process.env.KIMI_CODE_HOME;
      const dir = path.join(home, 'sessions', `ctx_${sid}`, sid);
      fs.mkdirSync(path.join(dir, 'agents', 'main'), { recursive: true });
      fs.appendFileSync(path.join(dir, 'agents', 'main', 'wire.jsonl'), JSON.stringify({
        type: 'context.append_loop_event', agentId: 'main', event: { type: 'step.end', usage: { inputOther: 5_000, inputCacheCreation: 5_000, inputCacheRead: 140_000, output: 10 } },
      }) + '\n');
      fs.appendFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ sessionId: sid, sessionDir: dir }) + '\n');
    }
    for (let i = 0; i < 600 && activeRunId(p.id); i++) await sleep(50);
    assert.equal(activeRunId(p.id), null, 'run finished in time');
    return db.prepare('SELECT * FROM runs WHERE id = ?').get(started.runId);
  };

  const r1 = await runAndWait('First feature on branch', [[5_000, 5_000, 140_000]]);
  assert.equal(r1.status, 'success', r1.error);
  assert.equal(r1.context_tokens, 150_000);
  assert.ok(r1.github_branch && r1.github_branch.startsWith('agent/'));
  assert.equal(prs.length, 1, 'one PR opened for first session');
  const branch = r1.github_branch;
  const metaBefore = db.prepare('SELECT github_branch, github_pr FROM conversation_meta WHERE conversation_id = ?').get(r1.conversation_id);
  assert.ok(metaBefore?.github_pr);

  db.prepare('UPDATE runs SET ended_at = ? WHERE id = ?').run(new Date(Date.now() - 3 * 3_600_000).toISOString(), r1.id);
  const r2 = await runAndWait('Follow-up after 3 hour break', [[5_000, 5_000, 140_000]]);
  assert.equal(r2.status, 'success', r2.error);
  assert.equal(r2.conversation_id, r1.conversation_id, 'same chat conversation');
  assert.notEqual(r2.session_id, r1.session_id, 'new Kimi session');
  assert.equal(r2.session_mode, 'fresh (long break)');
  assert.equal(r2.github_branch, branch, 'same GitHub branch on the run');
  const metaAfter = db.prepare('SELECT github_branch, github_pr FROM conversation_meta WHERE conversation_id = ?').get(r1.conversation_id);
  assert.deepEqual(metaAfter, metaBefore, 'conversation branch and PR records unchanged');
  assert.equal(prs.length, 1, 'no second pull request opened');

  const agentRefs = git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/agent/').split('\n').filter(Boolean);
  assert.deepEqual(agentRefs, [`refs/heads/${branch}`], 'only the one chat branch exists on the remote');
  const logs2 = db.prepare('SELECT type, content FROM run_logs WHERE run_id = ?').all(r2.id);
  assert.equal(logs2.filter((l) => l.content.startsWith('Fresh start after ')).length, 1);
});
