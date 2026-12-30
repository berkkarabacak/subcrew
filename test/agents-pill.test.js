import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { removeFolder } from './fixtures/remove-folder.mjs';
import { activeCrew, crewRows, crewCost, squares, histogram } from '../public/js/agentsPill.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-pill-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
const { db } = await import('../src/db.js');
const { createProject } = await import('../src/projects.js');
const { ensureStandardEntries } = await import('../src/memory.js');
const { memoryHandlers } = await import('../src/memoryTools.js');
const { createSteps } = await import('../src/activity.js');
const { bus } = await import('../src/events.js');
const { liveSession } = await import('../src/liveSession.js');

after(async () => {
  db.close();
  await removeFolder(tmp);
});

const project = (id, fields = {}) => ({
  id, active_run_id: id, active_conversation_id: id + 10, name: 'Invoices <draft>',
  live: { id, started: id, sender: { id: '7', name: 'Claude Desktop' }, agent: 'kimi', tools: [], starts: [], done: 1, total: 3, ...fields },
});

test('the card lists the four newest active chats, with totals and sender across the whole crew', () => {
  const list = Array.from({ length: 6 }, (_, i) => project(i + 1));
  assert.equal(activeCrew([{ ...project(1), active_run_id: null }, { queued: [1] }]), null);
  const crew = activeCrew(list);
  assert.equal(crew.lead, 'claude');
  assert.equal(crew.done, 6);
  assert.equal(crew.total, 18);
  assert.deepEqual(crew.rows.map((r) => r.id), [6, 5, 4, 3]);
  const html = crewRows(crew);
  assert.equal(html.match(/<a href=/g).length, 4);
  assert.match(html, /#\/project\/6\/chat\/16/);
  assert.match(html, /\+2 more/);
  list[0].live.sender = null;
  assert.equal(activeCrew(list).lead, null);
  assert.equal(activeCrew([{ ...project(1), active_conversation_id: null }]).rows[0].href, '#/project/1');
});

test('checklists scale to four squares, with a working state for an absent plan', () => {
  const html = squares({ agent: 'kimi', done: 6, total: 11 });
  assert.equal(html.match(/<i /g).length, 4);
  assert.equal(html.match(/"full"/g).length, 2);
  assert.equal(html.match(/"half"/g).length, 1);
  assert.doesNotMatch(squares({ done: 2, total: 2 }), /half/);
  assert.match(squares({ done: 0, total: 0 }), /Working/);
});

test('cost excludes subscriptions and missing amounts, and flags estimates', () => {
  const rows = [{ agent: 'kimi', cost: 9 }, { agent: 'claude', cost: null }];
  assert.equal(crewCost(rows), '');
  rows.push({ agent: 'openrouter', cost: 0.35 });
  assert.equal(crewCost(rows), '$0.35');
  assert.equal(crewCost([...rows, { agent: 'openai', cost: 0.2 }]), '≈$0.55');
});

test('the timeline stacks recorded starts, leaving gaps and dropping old activity', () => {
  const rows = [{ agent: 'kimi', started: 0, starts: [[1, 0], [2, 10200]] }, { agent: 'codex', started: 300, starts: [[3, 10400]] }];
  assert.deepEqual(histogram(rows, 12000).slice(0, 4), [['kimi'], [], ['kimi', 'codex'], []]);
  assert.deepEqual(histogram(rows, 400000).flat(), []);
});

test('only the most recent assistant message is shown, escaped with the project name', () => {
  const crew = activeCrew([project(2, { message: { ts: '2026-12-01', content: 'old message' } }),
    project(1, { message: { ts: '2026-12-02', content: '<b>New</b>' }, tools: [{ kind: 'command', is_test: true }] })]);
  const html = crewRows(crew);
  assert.doesNotMatch(html, /old message|<b>New|<draft>/);
  assert.match(html, /&lt;b&gt;New/);
  assert.match(html, /Running tests · Invoices &lt;draft&gt;/);
  assert.equal(html.match(/speaking/g).length, 1);
});

test('live snapshots and events use the active project, redacted chat and real tools and plan', async () => {
  const p = createProject({ name: 'Sample', agent: 'codex', folder: tmp });
  ensureStandardEntries(p.id);
  const id = Number(db.prepare(`INSERT INTO runs (project_id,trigger,status,started_at,agent)
    VALUES (?, 'chat','running', ?, 'codex')`).run(p.id, new Date().toISOString()).lastInsertRowid);
  p.active_run_id = id;
  assert.equal(liveSession(p).total, 0);
  const plan = db.prepare("SELECT content FROM memory_entries WHERE project_id = ? AND path = '/memories/plan.md'").get(p.id).content;
  const setPlan = (content) => db.prepare("UPDATE memory_entries SET content = ? WHERE project_id = ? AND path = '/memories/plan.md'").run(content, p.id);
  setPlan('# Plan\n- [x] One\n- [x] Two\n');
  assert.equal(liveSession(p).total, 0, 'a finished plan says nothing about the work now');
  setPlan('# Plan\n- [x] One\n- [ ] Two\n');
  assert.deepEqual([liveSession(p).done, liveSession(p).total], [1, 2]);
  setPlan(plan);
  assert.equal(liveSession({ ...p, id: p.id + 1 }), null);
  const log = db.prepare('INSERT INTO run_logs(run_id,seq,ts,type,content) VALUES (?,?,?,?,?)');
  log.run(id, 1, new Date().toISOString(), 'assistant', 'See /connect/example');
  log.run(id, 2, new Date().toISOString(), 'tool_result', 'private output');
  const events = [];
  const listener = (ev) => events.push(ev);
  bus.on('event', listener);
  try {
    await memoryHandlers(p.id, {}).memory({ command: 'create', path: '/memories/plan.md', file_text: '- [x] Read\n- [~] Edit\n- [ ] Test' });
    const steps = createSteps({ runId: id, projectId: p.id, ctx: { conversationId: id } });
    const tool = steps.start({ key: 'a', kind: 'command', label: 'npm test' });
    const snapshot = liveSession(p);
    assert.deepEqual([snapshot.done, snapshot.total], [1, 3]);
    assert.equal(snapshot.message.content, 'See /connect/[REDACTED]');
    assert.equal(snapshot.tools[0].id, tool);
    assert.equal(snapshot.starts.length, 1);
    steps.end('a');
    assert.deepEqual(liveSession(p).tools, []);
    const background = createSteps({ runId: id, projectId: p.id });
    background.start({ key: 'b' });
    background.end('b');
    assert.deepEqual(events.map((e) => e.type), ['memory-changed', 'work', 'work']);
    assert.equal(events[1].data.tool.is_test, true);
    assert.equal(events[2].data.ended, tool);
    assert.doesNotMatch(JSON.stringify(events), /npm test|private output/);
  } finally {
    bus.off('event', listener);
  }
});
