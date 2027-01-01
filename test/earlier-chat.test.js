// A message that goes on in an earlier chat of its project (src/runner.js conversationId): in that chat's own agent
// session, whatever the project did meanwhile, and without touching what other messages wait for.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-earlier-chat-'));
Object.assign(process.env, {
  RUNNER_DATA_DIR: path.join(tmp, 'data'),
  RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'),
  RUNNER_SERVER: '',
  RUNNER_CODEX_HOME: path.join(tmp, 'codex'),
  KIMI_CODE_HOME: path.join(tmp, 'kimi'),
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
  RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
  FAKE_CODEX_STATE: tmp,
  FAKE_KIMI_STATE: tmp,
  RUNNER_KIMI_QUIET_MS: '100',
});

const { db } = await import('../src/db.js');
const { createProject, getProject, setProjectFields } = await import('../src/projects.js');
const { setConversationDeleted } = await import('../src/conversations.js');
const { activeRunId, queuedMessages, sendMessage, stopRun } = await import('../src/runner.js');
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');

const app = express();
app.use(express.json());
mountMemoryMcp(app);
const memoryServer = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
setServerPort(memoryServer.address().port);

after(async () => {
  for (let i = 0; i < 200 && db.prepare("SELECT 1 FROM runs WHERE status = 'running'").get(); i++) await sleep(50);
  await new Promise((resolve) => memoryServer.close(resolve));
  db.close();
  removeFolder(tmp);
});

let count = 0;
function project(agent = 'codex') {
  const name = `${agent}-${++count}`;
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ agent, name, folder });
}
const run = (id) => db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
const reply = (id) => db.prepare("SELECT content FROM run_logs WHERE run_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1").get(id)?.content;
const prompt = (id) => db.prepare("SELECT content FROM run_logs WHERE run_id = ? AND type = 'prompt' ORDER BY seq LIMIT 1").get(id)?.content;
const latest = (projectId) => db.prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT 1').get(projectId);
async function idle(projectId) {
  for (let i = 0; i < 300 && (activeRunId(projectId) || queuedMessages(projectId).some((m) => !m.held_reason)); i++) await sleep(50);
  assert.equal(activeRunId(projectId), null, 'the session did not end in time');
}
async function say(projectId, text, options) {
  const sent = sendMessage(projectId, text, options);
  await idle(projectId);
  return sent.queued ? latest(projectId) : run(sent.runId);
}

test('a message goes on in the session of the chat it names, and counts only its own tokens', async () => {
  const p = project();
  const first = await say(p.id, '[fake:echo] the lamp', { newConversation: true });
  const second = await say(p.id, '[fake:echo] the door', { newConversation: true });
  assert.notEqual(first.conversation_id, second.conversation_id);
  assert.notEqual(first.session_id, second.session_id);

  const back = await say(p.id, '[fake:echo] the lamp again', { conversationId: first.conversation_id });
  assert.deepEqual([back.status, back.conversation_id, back.session_id, back.session_mode], ['success', first.conversation_id, first.session_id, 'resumed']);
  assert.match(reply(back.id), /^Echo 2: /, 'the second message of that session');
  assert.equal(back.input_tokens, first.input_tokens, 'the tokens of the earlier session are not counted again');
  assert.equal(getProject(p.id).conversation_id, first.conversation_id);

  // The chat after it is the same one again, as usual.
  const next = await say(p.id, '[fake:echo] and again');
  assert.deepEqual([next.conversation_id, next.session_id], [first.conversation_id, first.session_id]);
});

test('while another chat works, it waits for its own turn instead of joining that session', async () => {
  const p = project();
  const first = await say(p.id, '[fake:echo] one', { newConversation: true });
  const working = sendMessage(p.id, '[fake:wait=600] two', { newConversation: true });
  const queued = sendMessage(p.id, '[fake:echo] back to one', { conversationId: first.conversation_id });
  assert.equal(queued.queued, true);
  await idle(p.id);
  const back = latest(p.id);
  assert.notEqual(back.id, working.runId, 'a session of its own');
  assert.deepEqual([back.conversation_id, back.session_id], [first.conversation_id, first.session_id]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM run_logs WHERE run_id = ? AND type = 'user'").get(working.runId).n, 1);

  // For the chat that works now, it does join.
  const again = sendMessage(p.id, '[fake:wait=600] more', { conversationId: first.conversation_id });
  sendMessage(p.id, '[fake:echo] and this', { conversationId: first.conversation_id });
  await idle(p.id);
  assert.equal(latest(p.id).id, again.runId);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM run_logs WHERE run_id = ? AND type = 'user'").get(again.runId).n, 2);
});

test('a chat whose session cannot go on starts a fresh one that reads what was said, in the same chat', async () => {
  const p = project();
  const first = await say(p.id, '[fake:echo] remember the blue lamp', { newConversation: true });
  await say(p.id, '[fake:echo] other work', { newConversation: true });
  // Codex lost the session.
  const file = path.join(tmp, 'codex-threads.json');
  const threads = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete threads[first.session_id];
  fs.writeFileSync(file, JSON.stringify(threads));
  const back = await say(p.id, '[fake:echo] go on', { conversationId: first.conversation_id });
  assert.deepEqual([back.status, back.conversation_id, back.session_mode], ['success', first.conversation_id, 'fresh (resume failed)']);
  assert.match(reply(back.id), /^Echo 1: /);

  // The last session of the chat failed: the next one is fresh, with the messages before it.
  await say(p.id, '[fake:echo] elsewhere', { newConversation: true });
  db.prepare("UPDATE runs SET status = 'failed', turns = 1 WHERE id = ?").run(back.id);
  const again = await say(p.id, '[fake:echo] once more', { conversationId: first.conversation_id });
  assert.deepEqual([again.conversation_id, again.session_mode], [first.conversation_id, 'fresh']);
  assert.notEqual(again.session_id, back.session_id);
  assert.match(prompt(again.id), /remember the blue lamp/);
  assert.doesNotMatch(prompt(again.id), /elsewhere/);
});

test('another agent than the one of that chat takes it over with a hand-over', async () => {
  const p = project('kimi');
  const first = await say(p.id, '[fake:answer] the blue lamp', { newConversation: true });
  await say(p.id, '[fake:answer] other work', { newConversation: true });
  setProjectFields(p.id, { agent: 'codex', session_id: null, session_account_id: null, runs_on_session: 0 });
  const back = await say(p.id, '[fake:echo] go on', { conversationId: first.conversation_id });
  assert.deepEqual([back.status, back.agent, back.conversation_id, back.session_mode], ['success', 'codex', first.conversation_id, 'fresh (agent changed)']);
  assert.match(prompt(back.id), /the blue lamp/);
});

test('a deleted chat does not come back: the message starts a new one', async () => {
  const p = project();
  const first = await say(p.id, '[fake:echo] one', { newConversation: true });
  await say(p.id, '[fake:echo] two', { newConversation: true });
  setConversationDeleted(p.id, first.conversation_id, true);
  const back = await say(p.id, '[fake:echo] three', { conversationId: first.conversation_id });
  assert.equal(back.status, 'success');
  assert.equal(back.conversation_id, back.id);
});

test('a session stopped alone leaves the other messages their turn; Stop holds them', async () => {
  const p = project();
  const from = (id) => ({ kind: 'nodera', name: 'Mira in Nodera', id });
  const hang = sendMessage(p.id, '[fake:wait=20000] one', { newConversation: true, attribution: from('a') });
  for (const id of ['b', 'c']) sendMessage(p.id, `[fake:echo] ${id}`, { newConversation: true, attribution: from(id) });
  assert.deepEqual(queuedMessages(p.id).map((m) => m.new_conversation), [true, true], 'each in a chat of its own');
  await sleep(300);
  assert.equal(stopRun(p.id, { alone: true }), true);
  await idle(p.id);
  assert.equal(run(hang.runId).status, 'stopped');
  const chats = db.prepare("SELECT status, conversation_id, started_by, started_by_id FROM runs WHERE project_id = ? AND id > ? ORDER BY id").all(p.id, hang.runId);
  assert.deepEqual(chats.map((row) => [row.status, row.started_by, row.started_by_id]), [['success', 'Mira in Nodera', 'b'], ['success', 'Mira in Nodera', 'c']]);
  assert.notEqual(chats[0].conversation_id, chats[1].conversation_id);

  sendMessage(p.id, '[fake:wait=20000] one', { newConversation: true });
  sendMessage(p.id, '[fake:echo] two');
  await sleep(300);
  stopRun(p.id);
  await idle(p.id);
  assert.match(queuedMessages(p.id)[0].held_reason, /you pressed Stop/);
});
