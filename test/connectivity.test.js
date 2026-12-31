import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeFolder } from './fixtures/remove-folder.mjs';
import { settingsPageHtml, wireSettingsPage } from '../public/js/settingsPages.js';
import { needsYou } from '../public/js/home.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subcrew-connectivity-'));
Object.assign(process.env, {
  RUNNER_SERVER: '1', RUNNER_PUBLIC_URL: 'https://app.example.test',
  RUNNER_DATA_DIR: path.join(root, 'data'), RUNNER_PROJECTS_DIR: path.join(root, 'projects'),
  RUNNER_CODEX_HOME: path.join(root, 'codex'), RUNNER_ANTIGRAVITY_HOME: path.join(root, 'antigravity'),
  KIMI_CODE_HOME: path.join(root, 'kimi'), RUNNER_GITHUB_API: 'https://ignored.example.test',
  RUNNER_OPENAI_BASE_URL: 'https://ignored.example.test', RUNNER_OPENROUTER_BASE_URL: 'https://ignored.example.test',
});
const { app } = await import('../src/server.js');
const { createSession, SESSION_COOKIE } = await import('../src/auth.js');
const { db, now } = await import('../src/db.js');
const { addAccount, extraAccountHome, removeAccount } = await import('../src/accounts.js');
const { setSetting } = await import('../src/settings.js');
const { checkConnectivity, sessionLostConnection } = await import('../src/connectivity.js');
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(async () => {
  await new Promise(done => server.close(done));
  db.close();
  removeFolder(root);
});

// Only the local app is real. Replace the server's outbound fetch in every test.
const local = globalThis.fetch;
const get = (url, role = 'owner') => local(`http://127.0.0.1:${server.address().port}${url}`, {
  headers: { Cookie: SESSION_COOKIE + '=' + createSession({}, role) },
});
const route = '/api/diagnostics/connectivity';
const warning = 'This server has no internet connection.';
const owner = { serverMode: true, me: { role: 'owner' } };
const others = [{ serverMode: true, me: { role: 'member' } }, { serverMode: true, guest: true }];

function addProject(name) {
  return db.prepare('INSERT INTO projects(name, folder, agent, created_at, conversation_id) VALUES (?, ?, ?, ?, 1)')
    .run(name, path.join(root, name), 'codex', now()).lastInsertRowid;
}

test('only an owner checking Help contacts providers, with GitHub included even on a fresh install', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
  for (const role of ['guest', 'member']) assert.equal((await get(route, role)).status, 403);
  assert.equal((await get('/api/diagnostics')).status, 200);
  assert.equal(outbound.mock.callCount(), 0);
  const response = await get(route + '?url=https://ignored.example.test');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), [{ name: 'GitHub', reachable: true }]);
  assert.deepEqual(outbound.mock.calls.map(call => call.arguments[0]), ['https://api.github.com/']);
});

test('fixed hosts start together, omit credentials, accept all response codes and share one five-second deadline', async t => {
  const extra = addAccount('codex', 'Second');
  const files = [path.join(extraAccountHome(extra), 'auth.json'), path.join(root, 'kimi', 'credentials', 'kimi-code.json'),
    path.join(root, 'antigravity', 'antigravity-cli', 'antigravity-oauth-token')];
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
  }
  const keys = ['api_key', 'openai_key', 'openrouter_key'];
  for (const key of keys) setSetting(key, 'fixture');
  t.after(() => {
    removeAccount(extra);
    for (const key of keys) setSetting(key, '');
    for (const file of files) fs.unlinkSync(file);
  });
  const clock = new AbortController();
  const deadlines = t.mock.method(AbortSignal, 'timeout', () => clock.signal);
  const requests = [];
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise((resolve, reject) => {
    requests.push({ url, options, resolve, reject });
    options.signal.addEventListener('abort', () => reject(new Error('timeout')));
  }));
  const result = checkConnectivity();
  assert.deepEqual(requests.map(r => r.url), [
    'https://chatgpt.com/', 'https://api.kimi.com/', 'https://cloudcode-pa.googleapis.com/',
    'https://api.anthropic.com/', 'https://api.openai.com/', 'https://openrouter.ai/', 'https://api.github.com/',
  ]);
  assert.deepEqual(deadlines.mock.calls.map(call => call.arguments), [[5000]]);
  for (const { options } of requests) {
    assert.deepEqual(options, { method: 'HEAD', credentials: 'omit', redirect: 'manual', signal: clock.signal });
  }
  [200, 302, 401, 405, 503].forEach((status, i) => requests[i].resolve(new Response(null, { status })));
  requests[5].reject(new Error('private network details'));
  clock.abort();
  assert.deepEqual(await result, ['ChatGPT', 'Kimi', 'Antigravity', 'Claude', 'OpenAI API', 'OpenRouter', 'GitHub']
    .map((name, i) => ({ name, reachable: i < 5 })));
});

test('Help checks on opening and on demand, distinguishes partial failure and keeps Move local', async t => {
  for (const context of others) assert.doesNotMatch(settingsPageHtml('help', context), /check-connections/);
  for (const context of [owner, {}]) assert.match(settingsPageHtml('help', context), /check-connections/);
  const button = {}, results = {};
  const parts = { '#check-connections': button, '#connections': results, '#diag': {}, '#open-app': {}, '#app-folder': {} };
  const page = { querySelector: id => parts[id], querySelectorAll: () => [], addEventListener() {} };
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url !== route) return Response.json({ agent_engine: {} });
    if (++checks === 3) throw new Error('browser disconnected');
    return Response.json([{ name: 'OpenAI API', reachable: false }, { name: 'GitHub', reachable: checks === 2 }]);
  });
  wireSettingsPage(page, 'move', {});
  assert.equal(checks, 0);
  wireSettingsPage(page, 'help', { ...owner, onRows() {} });
  assert.equal(button.disabled, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 1);
  assert.equal(button.disabled, false);
  assert.ok(results.innerHTML.includes(warning));
  assert.equal(results.innerHTML.match(/Not reachable/g).length, 2);
  await button.onclick();
  assert.equal(checks, 2);
  assert.ok(!results.innerHTML.includes(warning));
  assert.match(results.innerHTML, /OpenAI API.*Not reachable.*GitHub.*Reachable/s);
  await button.onclick();
  assert.ok(!results.innerHTML.includes(warning));
  assert.match(results.innerHTML, /Could not check/);
});

test('Home uses only the latest session and sends only the owner a flag, never the error', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected request'); });
  const projectId = addProject('Garden');
  const insert = db.prepare(`INSERT INTO runs (project_id, conversation_id, trigger, started_at, ended_at, status, agent, error)
    VALUES (?, 1, 'chat', ?, ?, ?, 'codex', ?)`);
  insert.run(projectId, now(), now(), 'failed', 'getaddrinfo ENOTFOUND private.example.test');
  for (const role of ['guest', 'member', 'owner']) {
    const [p] = await (await get('/api/projects?home=1', role)).json();
    assert.equal(p.last_run.no_internet, role === 'owner' ? true : undefined);
    assert.doesNotMatch(JSON.stringify(p), /private\.example/);
    if (role === 'owner') {
      const projects = [p, { ...p, id: 2 }];
      const warnings = context => needsYou({ ...context, projects }).filter(row => row.text === warning);
      assert.deepEqual(warnings(owner).map(row => row.href), ['#/settings/help']);
      for (const other of others) assert.deepEqual(warnings(other), []);
      assert.deepEqual(needsYou({ ...owner, projects }, Date.now() + 8 * 86400000), []);
    }
  }
  assert.equal((await (await get('/api/projects')).json())[0].last_run.no_internet, undefined);
  insert.run(projectId, now(), now(), 'success', null);
  assert.equal((await (await get('/api/projects?home=1')).json())[0].last_run.no_internet, undefined);
  assert.equal(outbound.mock.callCount(), 0);
});

test('a reconnect warning counts while stuck and after a quiet stop, until work resumes', () => {
  const projectId = addProject('House');
  const id = Number(db.prepare(`INSERT INTO runs (project_id, trigger, started_at, status, agent)
    VALUES (?, 'chat', ?, 'running', 'codex')`).run(projectId, now()).lastInsertRowid);
  const running = { id, status: 'running', agent: 'codex' };
  const stopped = { ...running, status: 'limit_reached', end_reason: 'stuck' };
  const line = 'ChatGPT cannot be reached at the moment. It keeps trying.';
  let seq = 0;
  const log = (type, content) => db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)')
    .run(id, ++seq, now(), type, content);
  log('user', line);
  assert.equal(sessionLostConnection(stopped), false);
  log('warning', line);
  assert.equal(sessionLostConnection(running), true);
  const project = { id: projectId, agent: 'codex', active_run_id: id, last_run: { ...running, no_internet: true } };
  assert.equal(needsYou({ ...owner, projects: [project] })[0].text, warning);
  assert.deepEqual(needsYou({ ...owner, projects: [{ ...project, active_run_id: id + 1 }] }), []);
  log('warning', 'No sign of work from the agent for 30 minutes. It seems stuck, so the session is being stopped.');
  log('result', 'Ended (cancelled)');
  assert.equal(sessionLostConnection(stopped), true);
  log('assistant', 'Back at work.');
  assert.equal(sessionLostConnection(running), false);
  assert.equal(sessionLostConnection(stopped), false);
  log('warning', 'OpenAI API cannot be reached at the moment. It keeps trying.');
  assert.equal(sessionLostConnection({ ...running, agent: 'openai' }), true);
  log('tool', 'Reading a file');
  assert.equal(sessionLostConnection({ ...running, agent: 'openai' }), false);
});

test('session connection errors exclude ordinary failures, HTTP errors, limits and manual stops', () => {
  for (const error of ['fetch failed', 'connect ENETUNREACH', 'Could not resolve host: github.com', 'Network is unreachable',
    'Could not reach api.anthropic.com. Check the internet connection.', 'GitHub could not be reached. Try again.',
    'API Error: Unable to connect to API (Connection error.)', 'dial tcp: lookup api.kimi.com: no such host',
    'Codex CLI reported a problem: error sending request for url', 'The connection to OpenRouter was interrupted. Try again later.']) {
    assert.equal(sessionLostConnection({ status: 'failed', error }), true, error);
  }
  for (const error of ['429 rate limited', 'HTTP 503', 'Network error: unexpected status 502', 'API key was rejected', 'Command timed out', 'No sign of work']) {
    assert.equal(sessionLostConnection({ status: 'failed', error }), false, error);
  }
  for (const status of ['success', 'stopped', 'interrupted', 'skipped']) {
    assert.equal(sessionLostConnection({ status, error: 'fetch failed' }), false);
  }
});
