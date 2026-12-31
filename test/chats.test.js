// Chat titles, pins and soft deletion: metadata, ordering, fresh sessions and the HTTP routes used by the sidebar.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-chats-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
process.env.FAKE_KIMI_STATE = tmp;
process.env.RUNNER_KIMI_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-kimi.mjs', import.meta.url))]);
process.env.RUNNER_KIMI_QUIET_MS = '800';

const { db, now, transaction } = await import('../src/db.js');
const { createProject, getProject, setProjectFields } = await import('../src/projects.js');
const { ensureStandardEntries } = await import('../src/memory.js');
const {
  conversationTitle, cleanConversationTitle, getConversation, updateConversation, setConversationDeleted,
  listConversations, allConversations, recentConversations, setConversationOrder, MAX_CONVERSATION_TITLE,
} = await import('../src/conversations.js');
const { startRun, stopAllRuns, activeRunId, queueMessage, queuedMessages, clearQueue } = await import('../src/runner.js');
const { guestAllows, isOpenPath } = await import('../src/auth.js');

const express = (await import('express')).default;
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const memoryApp = express();
memoryApp.use(express.json({ limit: '5mb' }));
mountMemoryMcp(memoryApp);
const memoryServer = await new Promise((resolve) => {
  const s = memoryApp.listen(0, '127.0.0.1', () => resolve(s));
});
setServerPort(memoryServer.address().port);

let child = null;
after(async () => {
  child?.kill();
  await stopAllRuns(2000);
  memoryServer.close();
  db.close();
  removeFolder(tmp);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const make = (name) => {
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ name, agent: 'kimi', folder });
};
function conversation(projectId, message = null) {
  const res = db
    .prepare("INSERT INTO runs (project_id, trigger, started_at, status, conversation_id, user_message) VALUES (?, 'chat', ?, 'success', NULL, ?)")
    .run(projectId, now(), message);
  const id = Number(res.lastInsertRowid);
  db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?').run(id, id);
  return id;
}
const chatIds = (projectId) => listConversations(projectId).map((c) => c.id);
const meta = (id) => db.prepare('SELECT * FROM conversation_meta WHERE conversation_id = ?').get(id);

async function waitIdle(projectId) {
  for (let i = 0; i < 200 && activeRunId(projectId); i++) await sleep(100);
  assert.equal(activeRunId(projectId), null, 'the run did not finish in time');
}

test('a custom title is cleaned and used everywhere; empty or null restores the automatic title', () => {
  const p = make('Titles');
  const id = conversation(p.id, '  First **question**\nand another line');
  assert.equal(conversationTitle(id), 'First question');

  let changed = updateConversation(p.id, id, { title: '  My\n   own\t chat  ' });
  assert.equal(changed.title, 'My own chat', 'trimmed and on one line');
  assert.equal(conversationTitle(id), 'My own chat');
  assert.equal(listConversations(p.id)[0].title, 'My own chat');
  assert.equal(recentConversations(p.id, 1)[0].title, 'My own chat');
  assert.equal(getConversation(p.id, id).title, 'My own chat');

  for (const title of ['', '  \n ', null]) {
    changed = updateConversation(p.id, id, { title });
    assert.equal(changed.title, 'First question');
    assert.equal(meta(id).title, null);
  }
  const exact = `${'a'.repeat(MAX_CONVERSATION_TITLE - 2)}😀`;
  assert.equal(cleanConversationTitle(exact), exact, 'a whole surrogate pair at the limit stays');
  const cut = cleanConversationTitle(`${'a'.repeat(MAX_CONVERSATION_TITLE - 1)}😀`);
  assert.equal(cut, 'a'.repeat(MAX_CONVERSATION_TITLE - 1), 'a pair is never cut in half');
  assert.ok(cut.length <= MAX_CONVERSATION_TITLE);

  for (const title of [42, false, {}, []]) {
    assert.throws(() => updateConversation(p.id, id, { title }), (err) => err.status === 400);
  }
  for (const pinned of ['yes', 1, null, {}]) {
    assert.throws(() => updateConversation(p.id, id, { pinned }), (err) => err.status === 400);
  }
  assert.equal(getConversation(p.id, 999999), null);
  assert.throws(() => updateConversation(p.id, 999999, { title: 'No' }), (err) => err.status === 404);
});

test('pinned chats come first, each group keeps its dragged order, and ordering preserves all metadata', () => {
  const p = make('Pinned order');
  const [one, two, three] = [conversation(p.id, 'One'), conversation(p.id, 'Two'), conversation(p.id, 'Three')];
  setConversationOrder(p.id, [one, two, three]);
  updateConversation(p.id, one, { pinned: true });
  updateConversation(p.id, three, { title: 'Third chat', pinned: true });
  assert.deepEqual(chatIds(p.id), [one, three, two]);

  const four = conversation(p.id, 'Four');
  assert.deepEqual(chatIds(p.id), [one, three, four, two], 'a new unpinned chat leads only its own group');
  const five = conversation(p.id, 'Five');
  updateConversation(p.id, five, { pinned: true });
  assert.deepEqual(chatIds(p.id), [five, one, three, four, two], 'a newly pinned, never placed chat leads the pinned group');

  updateConversation(p.id, two, { title: 'Keep this', pinned: true });
  setConversationDeleted(p.id, two, true);
  setConversationOrder(p.id, [two, five, three, one, four]);
  assert.deepEqual(chatIds(p.id), [five, three, one, four], 'deleted chats are hidden');
  assert.ok(!recentConversations(p.id, 20).some((c) => c.id === two), 'recent chats hide it too');
  assert.equal(meta(two).title, 'Keep this');
  assert.ok(meta(two).pinned_at);
  assert.ok(meta(two).deleted_at);
  assert.equal(meta(two).position, 0, 'setting a position kept the other columns');
  assert.equal(meta(three).title, 'Third chat');

  const restored = setConversationDeleted(p.id, two, false);
  assert.equal(restored.deleted, false);
  assert.equal(restored.title, 'Keep this');
  assert.equal(restored.pinned, true);
  assert.deepEqual(chatIds(p.id), [two, five, three, one, four]);
  assert.deepEqual(recentConversations(p.id, 2).map((c) => c.id), [five, four], 'recent chats still use recency, not pin order');
});

test('the start page lists the chats of all projects: the last active first, without the deleted ones', () => {
  const [one, two] = [make('All chats one'), make('All chats two')];
  const run = db.prepare(`INSERT INTO runs (project_id, trigger, started_at, ended_at, status, conversation_id, user_message, summary, agent)
    VALUES (?, 'chat', ?, ?, ?, ?, ?, ?, ?)`);
  const [asked, named, scheduled, gone] = [conversation(one.id, 'Asked *first*'), conversation(two.id, 'Has a name'), conversation(one.id), conversation(two.id, 'Deleted')];
  db.prepare("UPDATE runs SET started_at = '2026-01-01T08:00:00.000Z' WHERE id IN (?, ?, ?, ?)").run(asked, named, scheduled, gone);
  // The chat's newest session says when it was last active, how that ended, and which agent did it.
  run.run(one.id, '2026-01-02T08:00:00.000Z', '2026-01-02T09:00:00.000Z', 'failed', asked, 'Asked later', null, 'codex');
  run.run(one.id, '2026-01-03T08:00:00.000Z', null, 'running', scheduled, null, 'This session, I built the page. More.', 'kimi');
  updateConversation(two.id, named, { title: 'My name', pinned: true });
  setConversationDeleted(two.id, gone, true);

  const ours = (activeOf) => allConversations(activeOf).filter((c) => [one.id, two.id].includes(c.project_id));
  const common = { running: false, pinned: false };
  assert.deepEqual(ours((projectId) => (projectId === one.id ? scheduled : null)), [
    { ...common, id: scheduled, project_id: one.id, project: 'All chats one', agent: 'kimi', title: 'Built the page', last_active: '2026-01-03T08:00:00.000Z', last_status: 'running', running: true },
    { ...common, id: asked, project_id: one.id, project: 'All chats one', agent: 'codex', title: 'Asked first', last_active: '2026-01-02T09:00:00.000Z', last_status: 'failed' },
    { ...common, id: named, project_id: two.id, project: 'All chats two', agent: 'kimi', title: 'My name', last_active: '2026-01-01T08:00:00.000Z', last_status: 'success', pinned: true },
  ]);
  setConversationDeleted(two.id, gone, false);
  assert.ok(ours().some((c) => c.id === gone), 'a chat brought back is listed again');
  assert.ok(ours().every((c) => c.title === conversationTitle(c.id) && !c.running));
  // The project that keeps the picture jobs is not one of the owner's.
  db.prepare("UPDATE projects SET picture_provider = 'openai' WHERE id = ?").run(two.id);
  assert.ok(ours().every((c) => c.project_id === one.id));
  // Else the real server of a later test would go on with it when it starts, as with any interrupted session.
  db.prepare("UPDATE runs SET status = 'success', ended_at = started_at WHERE status = 'running' AND project_id = ?").run(one.id);
});

test('a transaction inside another one is undone alone when it fails, and with the outer one when that fails', () => {
  const p = make('Together');
  const [one, two, three] = [conversation(p.id, 'One'), conversation(p.id, 'Two'), conversation(p.id, 'Three')];
  const fail = () => { throw new Error('no'); };
  transaction(() => {
    setConversationDeleted(p.id, one, true);
    assert.throws(() => transaction(() => { setConversationDeleted(p.id, two, true); fail(); }), /no/);
    setConversationDeleted(p.id, three, true);
  });
  assert.deepEqual(chatIds(p.id), [two]);
  assert.throws(() => transaction(() => { setConversationDeleted(p.id, two, true); fail(); }), /no/);
  assert.deepEqual(chatIds(p.id), [two], 'nothing of it stays');
  transaction(() => setConversationDeleted(p.id, two, true));
  assert.deepEqual(chatIds(p.id), [], 'the next one is saved as usual');
});

test('the start page\'s chats need a sign-in; a demo guest may look at them and delete none', () => {
  for (const url of ['/api/chats', '/js/chatList.js', '/chat-list.css']) assert.equal(isOpenPath('GET', url), false, url);
  assert.equal(guestAllows('GET', '/api/chats'), true);
  assert.equal(guestAllows('POST', '/api/conversations/delete'), false);
});

test('a deleted current chat is never continued by the next message or scheduled run', async () => {
  const p = make('Fresh after deletion');
  ensureStandardEntries(p.id);
  const first = startRun(p.id, 'chat', { message: 'First chat' });
  await waitIdle(p.id);
  let row = db.prepare('SELECT * FROM runs WHERE id = ?').get(first.runId);
  assert.equal(row.status, 'success', row.error);
  const oldSession = row.session_id;
  assert.ok(oldSession);

  setConversationDeleted(p.id, first.conversationId, true);
  const second = startRun(p.id, 'chat', { message: 'A new chat after deletion' });
  assert.notEqual(second.conversationId, first.conversationId);
  await waitIdle(p.id);
  row = db.prepare('SELECT * FROM runs WHERE id = ?').get(second.runId);
  assert.equal(row.status, 'success', row.error);
  assert.equal(row.conversation_id, second.runId);
  assert.equal(row.session_mode, 'fresh');
  assert.notEqual(row.session_id, oldSession);

  setConversationDeleted(p.id, second.conversationId, true);
  const scheduled = startRun(p.id, 'schedule');
  assert.notEqual(scheduled.conversationId, second.conversationId);
  await waitIdle(p.id);
  row = db.prepare('SELECT * FROM runs WHERE id = ?').get(scheduled.runId);
  assert.equal(row.status, 'success', row.error);
  assert.equal(row.conversation_id, scheduled.runId);
  assert.equal(row.session_mode, 'fresh');
  assert.notEqual(row.session_id, second.conversationId);
});

async function startServer() {
  for (let attempt = 0; ; attempt++) {
    const port = 42000 + Math.floor(Math.random() * 7000);
    const env = { ...process.env, RUNNER_SERVER: '', RUNNER_LAUNCHER: '' };
    child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const up = await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        output += d;
        const m = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) resolve(Number(m[1]));
      });
      child.stderr.on('data', (d) => (output += d));
      child.once('exit', () => resolve(null));
      setTimeout(() => resolve(null), 30_000).unref();
    });
    if (up) return up;
    child.kill();
    if (attempt >= 2) throw new Error(`The server did not start:\n${output}`);
  }
}

function call(port, method, urlPath, json) {
  const data = json === undefined ? null : Buffer.from(JSON.stringify(json));
  const headers = { Host: '127.0.0.1', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, json: body ? JSON.parse(body) : null }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function listenForEvents(port) {
  const events = [];
  let req;
  await new Promise((resolve, reject) => {
    req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: '127.0.0.1' } }, (res) => {
      let rest = '';
      res.on('data', (chunk) => {
        rest += chunk;
        let end;
        while ((end = rest.indexOf('\n\n')) >= 0) {
          const block = rest.slice(0, end);
          rest = rest.slice(end + 2);
          const data = block.split('\n').find((line) => line.startsWith('data: '));
          if (data) events.push(JSON.parse(data.slice(6)));
        }
      });
      resolve();
    });
    req.on('error', reject);
  });
  return {
    events,
    close: () => req.destroy(),
    waitFor: async (type, by) => {
      for (let i = 0; i < 100; i++) {
        if (events.some((ev) => ev.type === type && ev.data?.by === by)) return;
        await sleep(20);
      }
      assert.fail(`event ${type} by ${by} did not arrive`);
    },
  };
}

async function waitForHttpRun(port, runId) {
  for (let i = 0; i < 200; i++) {
    const r = await call(port, 'GET', `/api/runs/${runId}`);
    if (r.json?.status !== 'running') return r.json;
    await sleep(100);
  }
  return assert.fail('the HTTP run did not finish in time');
}

test('a result action cannot switch chats, queue behind a new chat or undo a newer run by mistake', async t => {
  const { app } = await import('../src/server.js');
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  const p = make('Result checks');
  const id = conversation(p.id, 'Previous work');
  setProjectFields(p.id, { conversation_id: id, session_id: 'older-session' });
  db.prepare('UPDATE runs SET session_id = ? WHERE id = ?').run('older-session', id);
  const { createRestorePoint } = await import('../src/restorePoints.js');
  const snapshot = await createRestorePoint(p, id, 1);
  assert.equal(snapshot.type, 'zip');
  db.prepare('UPDATE runs SET restore_ref = ? WHERE id = ?').run(JSON.stringify(snapshot), id);
  const marker = path.join(p.folder, 'later.txt');
  fs.writeFileSync(marker, 'keep');
  const post = (url, body) => call(port, 'POST', url, body);
  const expected = { expected_conversation_id: id, expected_last_run_id: id };
  const resume = () => post('/api/projects/' + p.id + '/chat', { ...expected, message: 'continue' });
  const undo = () => post('/api/runs/' + id + '/restore', expected);
  const refuse = async action => assert.equal((await action()).status, 409);
  await t.test('changed folder', () => refuse(() => post('/api/runs/' + id + '/restore', { ...expected, expected_folder: 'elsewhere' })));
  const newer = conversation(p.id, 'A later turn');
  db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?').run(id, newer);
  await t.test('later turn since Undo was opened', () => refuse(undo));
  setProjectFields(p.id, { conversation_id: newer });
  await t.test('older chat', () => refuse(undo));
  setProjectFields(p.id, { conversation_id: id });
  assert.ok(fs.existsSync(marker), 'stale Undo must leave later work alone');
  await t.test('Continue on a stale result', () => refuse(resume));
  db.prepare('DELETE FROM runs WHERE id = ?').run(newer);
  setProjectFields(p.id, { conversation_id: id, fresh_pending: 1 });
  await t.test('a fresh conversation is due', () => refuse(resume));
  setProjectFields(p.id, { conversation_id: id, fresh_pending: 0 });
  const { pauseNewWork, resumeNewWork } = await import('../src/settings.js');
  pauseNewWork();
  try {
    await t.test('server paused for an update', () => refuse(resume));
    assert.deepEqual(queuedMessages(p.id), []);
  } finally { resumeNewWork(); }
  queueMessage(p.id, 'Different chat', { newConversation: true });
  await t.test('queued new conversation', () => refuse(resume));
  assert.equal(queuedMessages(p.id).length, 1);
  clearQueue(p.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?').get(p.id).n, 1);
});

test('each fresh chat a master agent asks for stays apart, while the app joins what is typed for one new chat', () => {
  const p = make('Queued tasks');
  const starts = () => queuedMessages(p.id).map((m) => m.new_conversation);
  for (const text of ['Task one', 'Task two']) queueMessage(p.id, text, { newConversation: true, attribution: { kind: 'mcp', name: 'Claude', id: '1' } });
  assert.deepEqual(starts(), [true, true]);
  clearQueue(p.id);
  for (const text of ['New chat', 'And this too']) queueMessage(p.id, text, { newConversation: true });
  assert.deepEqual(starts(), [true, false]);
  clearQueue(p.id);
});

test('the real server renames, pins, soft-deletes and restores chats and refuses unsafe requests', async () => {
  const p = make('Web chats');
  const other = make('Another web project');
  const first = conversation(p.id, 'Original question');
  const second = conversation(p.id, 'Second question');
  const foreign = conversation(other.id, 'Other chat');
  ensureStandardEntries(p.id);
  ensureStandardEntries(other.id);
  const keepFile = path.join(p.folder, 'keep.txt');
  fs.writeFileSync(keepFile, 'keep me');
  db.prepare('INSERT INTO run_logs (run_id, seq, ts, type, content) VALUES (?, 1, ?, ?, ?)').run(second, now(), 'assistant', 'Kept log');
  db.prepare('UPDATE runs SET cost_usd = 1.25, restore_ref = ? WHERE id = ?').run(JSON.stringify({ type: 'zip', files: 0 }), second);
  const memoryCount = db.prepare('SELECT COUNT(*) AS n FROM memory_entries WHERE project_id = ?').get(p.id).n;

  const port = await startServer();
  const stream = await listenForEvents(port);
  const ok = async (method, url, json) => {
    const r = await call(port, method, url, json);
    assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  try {
    let changed = await ok('PUT', `/api/projects/${p.id}/conversations/${first}`, { title: '  A name\nof mine  ', pinned: true, page: 'rename-pin' });
    assert.equal(changed.title, 'A name of mine');
    assert.equal(changed.pinned, true);
    await stream.waitFor('sidebar-changed', 'rename-pin');
    await ok('PUT', `/api/order/projects/${p.id}/conversations`, { ids: [second, first], page: 'order-page' });
    await stream.waitFor('sidebar-changed', 'order-page');
    assert.equal(meta(first).title, 'A name of mine');
    assert.ok(meta(first).pinned_at, 'the order route kept the pin');

    const beforeRefused = stream.events.length;
    for (const body of [{ title: 42 }, { title: false }, { title: {} }, { pinned: 'yes' }, { pinned: 1 }, { pinned: null }]) {
      const r = await call(port, 'PUT', `/api/projects/${p.id}/conversations/${first}`, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    for (const [method, url, body] of [
      ['PUT', `/api/projects/999999/conversations/${first}`, { title: 'No' }],
      ['PUT', `/api/projects/${p.id}/conversations/999999`, { pinned: true }],
      ['PUT', `/api/projects/${other.id}/conversations/${first}`, { title: 'No' }],
      ['DELETE', `/api/projects/${p.id}/conversations/999999`, undefined],
      ['DELETE', `/api/projects/${other.id}/conversations/${first}`, undefined],
      ['POST', `/api/projects/${p.id}/conversations/999999/restore`, {}],
      ['POST', `/api/projects/${other.id}/conversations/${first}/restore`, {}],
      ['GET', `/api/projects/${other.id}/conversations/${first}`, undefined],
    ]) {
      const r = await call(port, method, url, body);
      assert.equal(r.status, 404, `${method} ${url}`);
    }
    await sleep(50);
    assert.equal(stream.events.length, beforeRefused, 'refused requests did not announce a change');

    changed = await ok('PUT', `/api/projects/${p.id}/conversations/${first}`, { title: null, page: 'reset-title' });
    assert.equal(changed.title, 'Original question');
    await stream.waitFor('sidebar-changed', 'reset-title');
    changed = await ok('PUT', `/api/projects/${p.id}/conversations/${second}`, { title: `${'x'.repeat(79)}😀`, page: 'long-title' });
    assert.equal(changed.title, 'x'.repeat(79), 'HTTP never stores half an emoji');

    setProjectFields(p.id, { conversation_id: first });
    queueMessage(p.id, 'Waiting for the current chat');
    changed = await ok('DELETE', `/api/projects/${p.id}/conversations/${second}`, { page: 'delete-noncurrent' });
    assert.equal(changed.deleted, true, 'a queue for another chat does not block deletion');
    let detail = await ok('GET', `/api/projects/${p.id}/conversations/${second}`);
    assert.equal(detail.deleted, true);
    assert.equal(detail.runs.length, 1);
    assert.equal(detail.runs[0].logs.length, 1);
    assert.equal(detail.runs[0].cost_usd, 1.25);
    assert.ok(fs.existsSync(keepFile));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE conversation_id = ?').get(second).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM run_logs WHERE run_id = ?').get(second).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_entries WHERE project_id = ?').get(p.id).n, memoryCount);
    assert.deepEqual((await ok('GET', `/api/projects/${p.id}/conversations`)).map((c) => c.id), [first]);
    assert.deepEqual(recentConversations(p.id, 10).map((c) => c.id), [first]);

    const queued = await call(port, 'DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'refused-queue' });
    assert.equal(queued.status, 409);
    assert.match(queued.json.error, /current chat.*queue/);
    assert.equal(getConversation(p.id, first).deleted, false);
    await ok('POST', `/api/projects/${p.id}/conversations/${second}/restore`, { page: 'restore-page' });
    await stream.waitFor('sidebar-changed', 'restore-page');
    assert.equal(getConversation(p.id, second).deleted, false);
    assert.deepEqual((await ok('GET', `/api/projects/${p.id}/conversations`)).map((c) => c.id), [first, second]);
    clearQueue(p.id);

    await ok('DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'delete-current' });
    await stream.waitFor('sidebar-changed', 'delete-current');
    const project = await ok('GET', `/api/projects/${p.id}`);
    assert.equal(project.conversation_id, null);
    assert.equal(project.fresh_pending, true);
    detail = await ok('GET', `/api/projects/${p.id}/conversations/${first}`);
    assert.equal(detail.deleted, true);
    assert.equal(detail.current, false);
    await ok('POST', `/api/projects/${p.id}/conversations/${first}/restore`, { page: 'restore-current' });
    let currentProject = await ok('GET', `/api/projects/${p.id}`);
    assert.equal(currentProject.conversation_id, first, 'an untouched deleted current chat becomes current again');
    assert.equal(currentProject.fresh_pending, false, 'its previous fresh-session setting comes back too');

    setProjectFields(p.id, { fresh_pending: 1 });
    await ok('DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'delete-current-fresh' });
    await ok('DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'delete-again' }); // asked twice: no harm
    await ok('POST', `/api/projects/${p.id}/conversations/${first}/restore`, { page: 'restore-current-fresh' });
    currentProject = await ok('GET', `/api/projects/${p.id}`);
    assert.equal(currentProject.conversation_id, first);
    assert.equal(currentProject.fresh_pending, true, 'a previously requested fresh session stays requested');

    await ok('DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'delete-before-new-run' });
    const newer = await call(port, 'POST', `/api/projects/${p.id}/chat`, { message: '[fake:activity] [fake:parallel] A newer chat' });
    assert.equal(newer.status, 200, JSON.stringify(newer.json));
    assert.notEqual(newer.json.conversationId, first);
    const finished = await waitForHttpRun(port, newer.json.runId);
    assert.equal(finished.test_outcome, 'unknown', 'the tool only returned "ok"');
    assert.equal(finished.earlier_tests_failed, false);
    // Reopening an older chat uses the stored command and output, even with a missed timing flag.
    const updateLog = db.prepare('UPDATE run_logs SET content = ? WHERE run_id = ? AND seq = ?');
    const [step, earlier] = finished.steps;
    assert.ok(earlier.result_seq < step.result_seq);
    updateLog.run('ℹ fail 1', finished.id, earlier.result_seq);
    updateLog.run("$ /bin/bash -lc 'ulimit -c 0; timeout 180 npm test | tail'", finished.id, step.log_seq);
    updateLog.run('ℹ tests 15\nℹ pass 15\nℹ fail 0', finished.id, step.result_seq);
    db.prepare('UPDATE run_steps SET is_test = 0 WHERE run_id = ?').run(finished.id);
    const saved = await ok('GET', `/api/projects/${p.id}/conversations/${newer.json.conversationId}`);
    assert.equal(saved.runs[0].test_outcome, 'passed');
    assert.equal(saved.runs[0].earlier_tests_failed, true);
    await ok('POST', `/api/projects/${p.id}/conversations/${first}/restore`, { page: 'restore-after-new-run' });
    currentProject = await ok('GET', `/api/projects/${p.id}`);
    assert.equal(currentProject.conversation_id, newer.json.conversationId, 'restoring an older chat never displaces a newer run');
    assert.equal(getConversation(p.id, first).deleted, false, 'the older chat itself still comes back');

    // Many at once: what cannot be deleted is named, and does not stop the others.
    const third = conversation(p.id, 'Third question');
    assert.equal((await call(port, 'POST', '/api/conversations/delete', { chats: [] })).status, 400);
    assert.equal((await call(port, 'POST', '/api/conversations/delete', {})).status, 400);
    setProjectFields(other.id, { conversation_id: foreign });
    queueMessage(other.id, 'Waiting for the current chat');
    const wanted = [[p.id, second], [p.id, third], [other.id, foreign], [p.id, foreign], [p.id, 999999], [999999, second]]
      .map(([project_id, id]) => ({ project_id, id }));
    const many = await ok('POST', '/api/conversations/delete', { chats: [...wanted, null], page: 'delete-many' });
    await stream.waitFor('sidebar-changed', 'delete-many');
    assert.deepEqual(many.done, wanted.slice(0, 2));
    assert.equal(many.failed.length, 5);
    assert.match(many.failed[0].error, /current chat.*queue/);
    assert.match(many.failed[1].error, /not found/, 'a chat of another project is not deleted');
    for (const id of [second, third]) assert.equal(getConversation(p.id, id).deleted, true);
    assert.equal(getConversation(other.id, foreign).deleted, false);
    assert.equal(stream.events.filter((ev) => ev.data?.by === 'delete-many').length, 1, 'other pages are told once, not once per chat');
    const back = await ok('POST', '/api/conversations/restore', { chats: many.done, page: 'restore-many' });
    await stream.waitFor('sidebar-changed', 'restore-many');
    assert.deepEqual(back, { done: many.done, failed: [] });
    for (const id of [second, third]) assert.equal(getConversation(p.id, id).deleted, false);
    clearQueue(other.id);

    const running = await call(port, 'POST', `/api/projects/${other.id}/chat`, { message: '[fake:slow] Keep this chat running' });
    assert.equal(running.status, 200, JSON.stringify(running.json));
    assert.equal(running.json.conversationId, foreign);
    const busy = await call(port, 'POST', `/api/projects/${other.id}/chat`, { message: 'continue', expected_conversation_id: foreign });
    assert.equal(busy.status, 409);
    const { chats } = await ok('GET', '/api/chats');
    assert.deepEqual(chats.filter((c) => c.running).map((c) => [c.id, c.project_id, c.project]), [[foreign, other.id, other.name]]);
    assert.equal(chats[0].id, foreign, 'the chat that works now is the last active one');
    assert.deepEqual(chats.map((c) => c.last_active), chats.map((c) => c.last_active).sort().reverse());
    const refused = await call(port, 'DELETE', `/api/projects/${other.id}/conversations/${foreign}`, { page: 'refused-running' });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /running now/);
    await ok('POST', `/api/projects/${other.id}/stop`);
    const stopped = await waitForHttpRun(port, running.json.runId);
    assert.equal(stopped.status, 'stopped');

    const endpoint = `/api/projects/${p.id}`;
    const stale = await call(port, 'POST', endpoint + '/chat', { message: 'continue', expected_conversation_id: first });
    assert.equal(stale.status, 409);
    const current = newer.json.conversationId;
    const started = await ok('POST', endpoint + '/chat', { message: 'continue', expected_conversation_id: current });
    assert.equal(started.conversationId, current);
    const continued = await waitForHttpRun(port, started.runId);
    assert.equal(continued.user_message, 'continue');
    const chat = await ok('GET', endpoint + '/conversations/' + current);
    assert.equal(chat.runs.at(-1).test_outcome, continued.test_outcome);

    for (const by of ['delete-noncurrent', 'restore-page', 'delete-current', 'restore-current', 'long-title']) {
      await stream.waitFor('sidebar-changed', by);
    }
  } finally {
    stream.close();
  }
});


test('a reviewer never becomes the chat last session, last activity or automatic title', () => {
  const p = make('Review recency');
  const ordinary = conversation(p.id);
  const ended = '2026-01-01T00:00:00.000Z';
  db.prepare('UPDATE runs SET ended_at = ?, summary = NULL WHERE id = ?').run(ended, ordinary);
  const reviewer = Number(db.prepare(`INSERT INTO runs(project_id, trigger, started_at, ended_at, status, conversation_id, summary, agent, review_of)
    VALUES (?, 'review', '2026-01-02T00:00:00.000Z', '2026-01-02T01:00:00.000Z', 'success', ?, '{"findings":[]}', 'codex', ?)`).run(p.id, ordinary, ordinary).lastInsertRowid);
  assert.ok(reviewer > ordinary);
  const listed = listConversations(p.id).find(chat => chat.id === ordinary);
  assert.equal(listed.last_run, ordinary);
  assert.equal(listed.last_status, 'success');
  assert.equal(listed.title, 'Scheduled session');
  const all = allConversations().find(chat => chat.id === ordinary);
  assert.equal(all.last_active, ended);
  assert.equal(all.last_status, 'success');
  assert.equal(all.title, 'Scheduled session');
});
