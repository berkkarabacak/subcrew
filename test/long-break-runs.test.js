// End-to-end tests of "fresh start after a long break" with the fake Kimi and fake Codex agents, plus the related
// behaviours to check: next message, Undo/restore points, send_message hint, fresh_every counter, stand-ins, accounts,
// deleted chat, model/effort change, old rows, public API/MCP replies.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subcrew-lb-runs-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_SERVER = '';
process.env.RUNNER_AUTO_STAND_IN = 'off';
process.env.RUNNER_KIMI_QUIET_MS = '300';
process.env.FAKE_KIMI_STATE = path.join(tmp, 'fake-kimi-state');
process.env.FAKE_CODEX_STATE = path.join(tmp, 'fake-codex-state');
fs.mkdirSync(process.env.FAKE_KIMI_STATE, { recursive: true });
fs.mkdirSync(process.env.FAKE_CODEX_STATE, { recursive: true });
process.env.KIMI_CODE_HOME = path.join(tmp, 'kimi-main-home');
process.env.RUNNER_CODEX_HOME = path.join(tmp, 'codex-main-home');
process.env.RUNNER_KIMI_COMMAND = JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]);
process.env.RUNNER_CODEX_COMMAND = JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]);
delete process.env.FAKE_KIMI_AUTH;
delete process.env.FAKE_CODEX_AUTH;

const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const mcpApp = express();
mcpApp.use(express.json({ limit: '5mb' }));
mountMemoryMcp(mcpApp);
const memoryServer = await new Promise((resolve) => {
  const s = mcpApp.listen(0, '127.0.0.1', () => resolve(s));
});
setServerPort(memoryServer.address().port);

const { createProject, getProject, setProjectFields, updateProject } = await import('../src/projects.js');
const { ensureStandardEntries } = await import('../src/memory.js');
const { startRun, stopRun, activeRunId, activeRunCount, sendMessage, queueMessage, queuedMessages } = await import('../src/runner.js');
const { setSetting, getSetting } = await import('../src/settings.js');
const { db } = await import('../src/db.js');
const { extraAccountHome, addAccount, accountsFor } = await import('../src/accounts.js');
const { codexHome } = await import('../src/agents/codexInfo.js');
const { kimiHomeDir } = await import('../src/agents/kimiRecord.js');
const { setConversationDeleted } = await import('../src/conversations.js');
const { restoreFolder, restorePointAvailable } = await import('../src/restorePoints.js');
const { sendMessageTicket, mountControlMcp } = await import('../src/controlMcp.js');
const { runFacts } = await import('../src/publicApi.js');

after(async () => {
  for (const { id } of db.prepare('SELECT id FROM projects').all()) stopRun(id);
  const deadline = Date.now() + 15_000;
  while (activeRunCount() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  memoryServer.close();
  db.close();
  removeFolder(tmp);
});

const MIN = 60_000;
const HOUR = 3_600_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUIET_TEXT = "Fresh start after a break of 3 hours, to save tokens. The agent has the latest messages and the project's memory.";

let counter = 0;
function newProject(agent, extra = {}) {
  const name = `lb-${agent}-${++counter}`;
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  const p = createProject({
    name, folder, agent, task_prompt: extra.task ?? 'Keep going on the plan.',
    schedule: { type: 'interval', minutes: 30 }, model: extra.model, effort: extra.effort,
  });
  ensureStandardEntries(p.id);
  return getProject(p.id);
}

function runRow(runId) {
  const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  r.logs = db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(r.id);
  return r;
}

async function waitIdle(projectId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && activeRunId(projectId)) await sleep(50);
  assert.equal(activeRunId(projectId), null, `run on project ${projectId} did not finish in time`);
}

async function waitSessionId(runId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db.prepare('SELECT session_id FROM runs WHERE id = ?').get(runId);
    if (row?.session_id) return row.session_id;
    await sleep(25);
  }
  throw new Error(`run ${runId} got no session_id in time`);
}

const homeForAccount = (agent, accountId) => {
  const def = agent === 'kimi' ? kimiHomeDir(undefined) : codexHome();
  if (accountId == null) return def;
  const acc = db.prepare('SELECT * FROM agent_accounts WHERE id = ?').get(accountId);
  return (acc && extraAccountHome(acc)) || def;
};

// entries: [inputOther, inputCacheCreation, inputCacheRead] triples, with 'compact' markers between them.
function writeKimiUsage(kimiHome, sessionId, entries) {
  const dir = path.join(kimiHome, 'sessions', `ctx_${sessionId}`, sessionId);
  const wire = path.join(dir, 'agents', 'main', 'wire.jsonl');
  fs.mkdirSync(path.dirname(wire), { recursive: true });
  const lines = entries.map((entry) => JSON.stringify(entry === 'compact'
    ? { type: 'context.compact', agentId: 'main', time: Date.now() }
    : {
        type: 'context.append_loop_event', agentId: 'main', time: Date.now(),
        event: { type: 'step.end', turnId: '1', step: 1, usage: { inputOther: entry[0], inputCacheCreation: entry[1], inputCacheRead: entry[2], output: 40 } },
      }));
  fs.appendFileSync(wire, lines.join('\n') + '\n');
  fs.mkdirSync(kimiHome, { recursive: true });
  fs.appendFileSync(path.join(kimiHome, 'session_index.jsonl'), JSON.stringify({ sessionId, sessionDir: dir, workDir: path.join(tmp, 'wd') }) + '\n');
}

// entries: last_token_usage.input_tokens numbers, with 'compact' markers between them.
function writeCodexUsage(codexHomeDir, threadId, entries) {
  const now = new Date();
  const dir = path.join(codexHomeDir, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${now.toISOString().slice(0, 19).replace(/:/g, '-')}-${threadId}.jsonl`);
  const lines = entries.map((entry) => entry === 'compact'
    ? JSON.stringify({ type: 'compacted', payload: { message: 'summary' } })
    : JSON.stringify({
        timestamp: now.toISOString(), type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 9_999_999, cached_input_tokens: 9_000_000 },
            last_token_usage: { input_tokens: entry, cached_input_tokens: Math.floor(entry / 2), output_tokens: 30, total_tokens: entry + 30 },
          },
        },
      }));
  fs.appendFileSync(file, lines.join('\n') + '\n');
}

async function writeContextForRun(agent, runId, usages) {
  const sessionId = await waitSessionId(runId);
  const accountId = db.prepare('SELECT session_account_id FROM runs WHERE id = ?').get(runId)?.session_account_id;
  const home = homeForAccount(agent, accountId);
  if (agent === 'kimi') writeKimiUsage(home, sessionId, usages);
  else if (agent === 'codex') writeCodexUsage(home, sessionId, usages);
}

async function runAndWait(p, { trigger = 'chat', message = '[fake:answer] quick answer', usages = null, restart = null, extra = {} } = {}) {
  const opts = { ...extra };
  if (message != null) {
    opts.message = usages && trigger === 'chat' && !message.includes('[fake:wait') ? `[fake:wait=1200] ${message}` : message;
  }
  if (restart) opts.restart = restart;
  const started = startRun(p.id, trigger, opts);
  assert.equal(started.status, 'running', JSON.stringify(started));
  if (usages) await writeContextForRun(p.agent, started.runId, usages);
  await waitIdle(p.id);
  return runRow(started.runId);
}

function ageSession(projectId, sessionId, msAgo) {
  db.prepare('UPDATE runs SET ended_at = ? WHERE project_id = ? AND session_id = ? AND review_of IS NULL')
    .run(new Date(Date.now() - msAgo).toISOString(), projectId, sessionId);
}

const systemLines = (r) => r.logs.filter((l) => l.type === 'system').map((l) => l.content);
const promptOf = (r) => r.logs.find((l) => l.type === 'prompt')?.content ?? '';
const longBreakLines = (r) => systemLines(r).filter((l) => l.startsWith('Fresh start after '));
const sessionStartLines = (r) => systemLines(r).filter((l) => l.startsWith('Fresh start after ') || l.startsWith('Starting a fresh ') || l.startsWith('Continuing the previous '));

function usageEntries(agent, lastTotal, firstTotal = 20_000) {
  return agent === 'kimi' ? [[firstTotal, 0, 0], [1_000, 4_000, lastTotal - 5_000]] : [firstTotal, lastTotal];
}

for (const agent of ['kimi', 'codex']) {
  const label = agent === 'kimi' ? 'Kimi' : 'ChatGPT';

  test(`${label}: context saved per run from last model call; long break + large context -> fresh session in same chat, hand-over, one quiet line; next message resumes it`, async () => {
    const p = newProject(agent);
    const r1 = await runAndWait(p, { message: '[fake:echo] Result BLUE-42', usages: usageEntries(agent, 150_000, 15_000) });
    assert.equal(r1.status, 'success', r1.error);
    assert.equal(r1.context_tokens, 150_000, 'last step.end / token_count used, not earlier one');
    assert.equal(r1.session_mode, 'fresh');
    const cid = r1.conversation_id;

    ageSession(p.id, r1.session_id, 3 * HOUR);
    const r2 = await runAndWait(p, { message: '[fake:echo] Second request GREEN-7', usages: usageEntries(agent, 155_000, 30_000) });
    assert.equal(r2.status, 'success', r2.error);
    assert.equal(r2.conversation_id, cid, 'same conversation id');
    assert.ok(r2.session_id && r2.session_id !== r1.session_id, 'a new agent session id');
    assert.equal(r2.session_mode, 'fresh (long break)');
    assert.equal(r2.context_tokens, 155_000, 'context of the new session saved too');
    assert.deepEqual(longBreakLines(r2), [QUIET_TEXT], 'exactly one quiet line with the expected wording');
    assert.deepEqual(sessionStartLines(r2), [QUIET_TEXT], 'no second Starting/Continuing line next to it');

    const p2 = getProject(p.id);
    assert.equal(p2.session_id, r2.session_id, 'project now points at the new session');
    assert.equal(p2.conversation_id, cid);
    assert.equal(p2.runs_on_session, 1, 'fresh_every session counter reset to 1');
    assert.equal(p2.fresh_pending, false);

    const prompt = promptOf(r2);
    assert.ok(prompt.includes('<brief path="/memories/brief.md">'), 'project memory in fresh prompt');
    assert.ok(prompt.includes('# Fresh start after a long break'));
    assert.ok(prompt.includes('this chat was continued after a long break'));
    assert.ok(prompt.includes('the files are as the last session left them'));
    assert.ok(prompt.includes('`git diff`/`git log`'));
    assert.ok(prompt.includes("Agent's last final reply:\n\nEcho 1: Result BLUE-42"), 'last final reply in hand-over');
    const handoff = prompt.slice(prompt.indexOf('# Fresh start after a long break'));
    assert.ok(!handoff.includes('Second request GREEN-7'), 'current request not repeated in hand-over');
    assert.ok(prompt.includes('Second request GREEN-7'), 'current request in prompt');

    // The very next message continues the new session even if the new session is already large (break is short).
    db.prepare('UPDATE runs SET context_tokens = 190000 WHERE id = ?').run(r2.id);
    const r3 = await runAndWait(p, { message: '[fake:answer] follow up on new session' });
    assert.equal(r3.status, 'success', r3.error);
    assert.equal(r3.session_mode, 'resumed');
    assert.equal(r3.session_id, r2.session_id, 'continues the fresh session started after the break');
    assert.equal(r3.conversation_id, cid);
    assert.deepEqual(longBreakLines(r3), []);
    assert.ok(sessionStartLines(r3).some((l) => l.startsWith('Continuing the previous')));
    assert.ok(!promptOf(r3).includes('<brief'), 'resumed session gets short chat prompt, not fresh memory prompt');
    assert.equal(getProject(p.id).runs_on_session, 2);
  });

  test(`${label}: short break -> resumes saved session`, async () => {
    const p = newProject(agent);
    const r1 = await runAndWait(p, { usages: usageEntries(agent, 150_000) });
    assert.equal(r1.context_tokens, 150_000);
    ageSession(p.id, r1.session_id, 20 * MIN);
    const r2 = await runAndWait(p, { message: '[fake:answer] short break follow-up' });
    assert.equal(r2.session_mode, 'resumed');
    assert.equal(r2.session_id, r1.session_id);
    assert.equal(r2.conversation_id, r1.conversation_id);
    assert.deepEqual(longBreakLines(r2), []);
    assert.ok(!promptOf(r2).includes('# Fresh start after a long break'));
  });

  test(`${label}: context at 120,000 border, unknown context (old 1.11.1 run) or unknown end time -> resumes`, async () => {
    const p = newProject(agent);
    const exact = agent === 'kimi' ? [[100_000, 0, 20_000]] : [120_000];
    const r1 = await runAndWait(p, { usages: exact });
    assert.equal(r1.context_tokens, 120_000);
    ageSession(p.id, r1.session_id, 3 * HOUR);
    const r2 = await runAndWait(p, { message: '[fake:answer] border follow-up' });
    assert.equal(r2.session_mode, 'resumed');
    assert.equal(r2.session_id, r1.session_id);

    // Simulate a 1.11.1 row with no context size: context_tokens NULL, ended_at 4 hours ago.
    db.prepare('UPDATE runs SET context_tokens = NULL WHERE project_id = ? AND session_id = ?').run(p.id, r1.session_id);
    ageSession(p.id, r1.session_id, 4 * HOUR);
    const r3 = await runAndWait(p, { message: '[fake:answer] unknown context follow-up' });
    assert.equal(r3.session_mode, 'resumed');
    assert.equal(r3.session_id, r1.session_id);
    assert.deepEqual(longBreakLines(r3), []);

    // Large context again, but unknown end time (ended_at NULL): continue as today.
    db.prepare('UPDATE runs SET context_tokens = 180000, ended_at = NULL WHERE id = ?').run(r3.id);
    const r4 = await runAndWait(p, { message: '[fake:answer] unknown end follow-up' });
    assert.equal(r4.session_mode, 'resumed');
    assert.equal(r4.session_id, r1.session_id);
    assert.deepEqual(longBreakLines(r4), []);
  });

  test(`${label}: setting off -> resumes`, async () => {
    const p = newProject(agent);
    const r1 = await runAndWait(p, { usages: usageEntries(agent, 150_000) });
    ageSession(p.id, r1.session_id, 3 * HOUR);
    setSetting('fresh_after_break', false);
    try {
      const r2 = await runAndWait(p, { message: '[fake:answer] setting off follow-up' });
      assert.equal(r2.session_mode, 'resumed');
      assert.equal(r2.session_id, r1.session_id);
      assert.deepEqual(longBreakLines(r2), []);
      assert.ok(!promptOf(r2).includes('# Fresh start after a long break'));
    } finally {
      setSetting('fresh_after_break', true);
    }
  });

  test(`${label}: app restart resume never long-breaks`, async () => {
    const p = newProject(agent);
    const r1 = await runAndWait(p, { usages: usageEntries(agent, 160_000) });
    ageSession(p.id, r1.session_id, 3 * HOUR);
    const proj = getProject(p.id);
    const r2 = await runAndWait(p, {
      message: '[fake:answer] continue after restart',
      restart: {
        runId: r1.id, conversationId: r1.conversation_id, seq: 1, count: 1,
        sessionId: r1.session_id, accountId: proj.session_account_id, requestRunId: r1.id, repeatRequest: false,
      },
    });
    assert.equal(r2.session_mode, 'resumed');
    assert.equal(r2.session_id, r1.session_id);
    assert.deepEqual(longBreakLines(r2), []);
    assert.ok(!promptOf(r2).includes('# Fresh start after a long break'));
  });

  test(`${label}: check follow-up, review repair and review run never long-break`, async () => {
    const p = newProject(agent);
    const r1 = await runAndWait(p, { usages: usageEntries(agent, 160_000) });
    ageSession(p.id, r1.session_id, 3 * HOUR);

    const checkItem = queueMessage(p.id, 'Automatic checks failed. Fix the failures below.\nSome output');
    db.prepare('UPDATE runs SET check_queue_id = ? WHERE id = ?').run(checkItem.id, r1.id);
    const rCheck = await runAndWait(p, { message: `${checkItem.text} [fake:answer]`, extra: { queueId: checkItem.id } });
    assert.equal(rCheck.session_mode, 'resumed', 'check follow-up resumed');
    assert.equal(rCheck.session_id, r1.session_id);
    assert.deepEqual(longBreakLines(rCheck), []);

    ageSession(p.id, r1.session_id, 3 * HOUR);
    const repairItem = queueMessage(p.id, 'Automatic risky-change review found 1 possible problem. Fix it.');
    db.prepare('UPDATE runs SET review_queue_id = ? WHERE id = ?').run(repairItem.id, r1.id);
    const rRepair = await runAndWait(p, { message: `${repairItem.text} [fake:answer]`, extra: { queueId: repairItem.id } });
    assert.equal(rRepair.session_mode, 'resumed', 'review repair resumed');
    assert.equal(rRepair.session_id, r1.session_id);
    assert.deepEqual(longBreakLines(rRepair), []);
    assert.equal(queuedMessages(p.id).length, 0);

    ageSession(p.id, r1.session_id, 3 * HOUR);
    const rReview = await runAndWait(p, {
      trigger: 'review', message: null,
      extra: { review: { reviewOf: r1.id, agent, prompt: 'SUBCREW RISK REVIEW only this diff', requestRunId: r1.id, conversationId: r1.conversation_id } },
    });
    assert.equal(rReview.review_of, r1.id);
    assert.equal(rReview.status, 'success', rReview.error);
    assert.equal(promptOf(rReview), 'SUBCREW RISK REVIEW only this diff', 'reviewer gets only its review prompt');
    assert.deepEqual(longBreakLines(rReview), []);
    const proj = getProject(p.id);
    assert.equal(proj.session_id, r1.session_id, 'reviewer session never replaces project session');
    assert.equal(proj.conversation_id, r1.conversation_id);
  });
}

test('hand-over picks final reply after last tool, cuts at 2,000 and 6,000, and leaves out reviewer runs and automatic check/review messages', async () => {
  const p = newProject('kimi');
  const r1 = await runAndWait(p, { message: '[fake:echo] FINAL_REPLY_ZEBRA', usages: usageEntries('kimi', 150_000) });
  assert.equal(r1.status, 'success');

  // Shift r1's last assistant reply up by 100 seqs and place synthetic earlier rows in the free space below it.
  const replySeq = db.prepare("SELECT MAX(seq) AS seq FROM run_logs WHERE run_id = ? AND type = 'assistant'").get(r1.id).seq;
  db.prepare('UPDATE run_logs SET seq = seq + 100 WHERE run_id = ? AND seq >= ?').run(r1.id, replySeq);
  const insLog = db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)');
  const ts = new Date().toISOString();
  insLog.run(r1.id, replySeq + 1, ts, 'assistant', 'EARLY_CHATTER_NOT_FINAL');
  insLog.run(r1.id, replySeq + 2, ts, 'tool', 'Ran a tool');
  const longOlder = 'x'.repeat(1990) + 'IN2000' + 'y'.repeat(300) + 'OUT2000';
  insLog.run(r1.id, replySeq + 3, ts, 'user', longOlder);
  insLog.run(r1.id, replySeq + 4, ts, 'user', 'Automatic checks failed. Fix the failures below.\nSECRET-CHECK-DETAIL');
  insLog.run(r1.id, replySeq + 5, ts, 'user', 'Automatic risky-change review found 1 possible problem.\nSECRET-REPAIR-DETAIL');

  // A reviewer run in the same conversation AFTER r1 with its own assistant opinion: must be left out completely.
  const revId = Number(db.prepare(`INSERT INTO runs(project_id, trigger, started_at, ended_at, status, conversation_id, session_id, session_mode, review_of, agent, turns)
    VALUES (?, 'review', ?, ?, 'success', ?, 'reviewer-session', 'fresh', ?, 'kimi', 1)`).run(p.id, ts, ts, r1.conversation_id, r1.id).lastInsertRowid);
  insLog.run(revId, 1, ts, 'assistant', 'SECRET-REVIEWER-OPINION');

  ageSession(p.id, r1.session_id, 3 * HOUR);
  const r2 = await runAndWait(p, { message: '[fake:answer] CURRENT_REQUEST_ONLY_HERE' });
  assert.equal(r2.session_mode, 'fresh (long break)');

  const prompt = promptOf(r2);
  const replySection = prompt.split("Agent's last final reply:\n\n")[1];
  assert.equal(replySection.trimEnd(), 'Echo 1: FINAL_REPLY_ZEBRA', 'last final reply after last tool, from non-review run');
  assert.ok(prompt.includes('Agent: EARLY_CHATTER_NOT_FINAL'), 'earlier assistant message kept in earlier messages');
  assert.ok(prompt.includes('IN2000'), 'part of long message inside 2,000 chars kept');
  assert.ok(!prompt.includes('OUT2000'), 'part of long message past 2,000 chars cut');
  assert.ok(!prompt.includes('SECRET-CHECK-DETAIL'), 'automatic check message left out');
  assert.ok(!prompt.includes('SECRET-REPAIR-DETAIL'), 'automatic review repair message left out');
  assert.ok(!prompt.includes('SECRET-REVIEWER-OPINION'), 'reviewer run output left out');

  // Last reply cut at 6,000 characters in the real prompt too.
  const pLong = newProject('codex');
  const longReplyText = 'Q'.repeat(6_500);
  const lr1 = await runAndWait(pLong, { message: `[fake:echo] ${longReplyText}`, usages: usageEntries('codex', 150_000) });
  assert.equal(lr1.status, 'success');
  ageSession(pLong.id, lr1.session_id, 3 * HOUR);
  const lr2 = await runAndWait(pLong, { message: '[fake:answer] next' });
  const section = promptOf(lr2).split("Agent's last final reply:\n\n")[1];
  assert.ok(section.startsWith(`Echo 1: ${'Q'.repeat(6_000 - 'Echo 1: '.length)}`), 'reply cut at 6,000 chars');
  assert.equal(section.trimEnd().length, 6_000);
});

test('thinking effort change and fresh_every session limit at the same moment win with their own single line; ChatGPT model change starts long-break fresh with new model', async () => {
  for (const agent of ['kimi', 'codex']) {
    const p = newProject(agent, { effort: 'low' });
    const r1 = await runAndWait(p, { usages: usageEntries(agent, 150_000) });
    updateProject(p.id, { effort: 'high' });
    ageSession(p.id, r1.session_id, 3 * HOUR);
    const r2 = await runAndWait(p, { message: '[fake:answer] effort changed after long break' });
    assert.notEqual(r2.session_mode, 'fresh (long break)');
    assert.deepEqual(longBreakLines(r2), [], `${agent}: effort change does not also log long-break line`);
    assert.equal(sessionStartLines(r2).length, 1, `${agent}: exactly one session line`);
    assert.match(sessionStartLines(r2)[0], /the thinking effort was changed/);
  }

  const pc = newProject('codex', { model: 'gpt-5.5' });
  const cr1 = await runAndWait(pc, { usages: usageEntries('codex', 150_000) });
  assert.equal(cr1.model, 'gpt-5.5');
  updateProject(pc.id, { model: 'gpt-5.6-sol' });
  ageSession(pc.id, cr1.session_id, 3 * HOUR);
  const cr2 = await runAndWait(pc, { message: '[fake:answer] model changed after long break' });
  assert.equal(cr2.session_mode, 'fresh (long break)');
  assert.deepEqual(longBreakLines(cr2), [sessionStartLines(cr2)[0]]);
  assert.equal(sessionStartLines(cr2).length, 1, 'one line, not both model-changed and long-break lines');
  assert.equal(cr2.model, 'gpt-5.6-sol', 'new model used for the fresh session');

  // fresh_every session counter: a chat at its max runs uses its existing fresh reason and counter, not long break.
  const pf = newProject('kimi');
  const fr1 = await runAndWait(pf, { usages: usageEntries('kimi', 150_000) });
  db.prepare('UPDATE projects SET fresh_every = 1, runs_on_session = 3 WHERE id = ?').run(pf.id);
  ageSession(pf.id, fr1.session_id, 3 * HOUR);
  const fr2 = await runAndWait(pf, { message: '[fake:answer] after fresh_every limit' });
  assert.notEqual(fr2.session_mode, 'fresh (long break)');
  assert.deepEqual(longBreakLines(fr2), []);
  assert.equal(sessionStartLines(fr2).length, 1);
  assert.match(sessionStartLines(fr2)[0], /3 runs on the previous session/);
});

test('agent change in the same moment keeps its own hand-over and one agent-changed line', async () => {
  const p = newProject('kimi');
  const r1 = await runAndWait(p, { usages: usageEntries('kimi', 150_000) });
  // Pretend last working agent in this chat was Codex and the project's session_id is not set (stand-in hand-back path).
  db.prepare("UPDATE runs SET agent = 'codex' WHERE id = ?").run(r1.id);
  setProjectFields(p.id, { session_id: null, runs_on_session: 0 });
  ageSession(p.id, r1.session_id, 3 * HOUR);
  const r2 = await runAndWait(p, { message: '[fake:answer] agent hand-back' });
  assert.equal(r2.conversation_id, r1.conversation_id, 'agent change also keeps the chat');
  assert.deepEqual(longBreakLines(r2), []);
  assert.ok(!promptOf(r2).includes('# Fresh start after a long break'));
  assert.ok(promptOf(r2).includes('# Continuing with a new agent session'), 'standard agent-change hand-over used');
  assert.equal(sessionStartLines(r2).length, 1);
  assert.match(sessionStartLines(r2)[0], /the agent changed/);
});

test('real stand-in agent taking over after a long break does the agent-change hand-over, never the long-break fresh start', async () => {
  const p = newProject('kimi');
  const r1 = await runAndWait(p, { usages: usageEntries('kimi', 150_000) });
  ageSession(p.id, r1.session_id, 4 * HOUR);
  setSetting('auto_stand_in', true);
  setSetting('stand_in_order', ['codex', 'kimi']);
  db.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'kimi'").run(Date.now() + 2 * 24 * HOUR);
  try {
    const r2 = await runAndWait(p, { trigger: 'manual', message: null });
    assert.equal(r2.agent, 'codex', 'stand-in Codex did the run');
    assert.equal(r2.conversation_id, r1.conversation_id);
    assert.deepEqual(longBreakLines(r2), []);
    assert.ok(!promptOf(r2).includes('# Fresh start after a long break'));
    assert.ok(promptOf(r2).includes('# Continuing with a new agent session'), 'stand-in gets the standard hand-over');
  } finally {
    db.prepare('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0 WHERE agent = ?').run('kimi');
    setSetting('auto_stand_in', false);
    setSetting('stand_in_order', ['codex', 'antigravity', 'kimi']);
  }
});

test('scheduled and keep-going (no-message) sessions follow the long-break rule too', async () => {
  const p = newProject('kimi', { task: '[fake:wait=1200] Keep going on the plan.' });
  const r1 = await runAndWait(p, { trigger: 'manual', message: null, usages: [[5_000, 5_000, 140_000]] });
  assert.equal(r1.status, 'success', r1.error);
  assert.equal(r1.context_tokens, 150_000);

  ageSession(p.id, r1.session_id, HOUR);
  const r2 = await runAndWait(p, { trigger: 'continue', message: null, usages: [[5_000, 5_000, 130_000]] });
  assert.equal(r2.status, 'success', r2.error);
  assert.equal(r2.conversation_id, r1.conversation_id);
  assert.notEqual(r2.session_id, r1.session_id);
  assert.equal(r2.session_mode, 'fresh (long break)');
  assert.deepEqual(longBreakLines(r2), ["Fresh start after a break of 1 hour, to save tokens. The agent has the latest messages and the project's memory."]);
  assert.ok(promptOf(r2).includes('Started automatically because nothing was waiting. Do the next open plan step.'), 'keep-going line in buildPrompt');
  assert.ok(promptOf(r2).includes('# Fresh start after a long break'));
  assert.ok(promptOf(r2).includes('<brief path="/memories/brief.md">'));

  // Next keep-going run right after it resumes the new session.
  const r3 = await runAndWait(p, { trigger: 'continue', message: null });
  assert.equal(r3.session_mode, 'resumed');
  assert.equal(r3.session_id, r2.session_id);
  assert.deepEqual(longBreakLines(r3), []);
});

test('deleted chat never gets a long-break start inside it', async () => {
  const p = newProject('kimi');
  const r1 = await runAndWait(p, { usages: usageEntries('kimi', 150_000) });
  db.prepare('INSERT INTO conversation_meta(conversation_id, project_id) VALUES (?, ?) ON CONFLICT(conversation_id) DO NOTHING').run(r1.conversation_id, p.id);
  db.prepare('UPDATE conversation_meta SET deleted_at = ? WHERE conversation_id = ?').run(new Date().toISOString(), r1.conversation_id);
  ageSession(p.id, r1.session_id, 3 * HOUR);
  const r2 = await runAndWait(p, { message: '[fake:answer] after chat deleted' });
  assert.notEqual(r2.conversation_id, r1.conversation_id, 'new conversation id for deleted chat');
  assert.equal(r2.conversation_id, r2.id);
  assert.deepEqual(longBreakLines(r2), []);

  // Real hide-current-chat flow through setConversationDeleted, then next message starts a separate chat.
  const p2 = newProject('codex');
  const c1 = await runAndWait(p2, { usages: usageEntries('codex', 150_000) });
  const proj = getProject(p2.id);
  setConversationDeleted(p2.id, c1.conversation_id, true, { session_id: proj.session_id, fresh_pending: 0 });
  ageSession(p2.id, c1.session_id, 3 * HOUR);
  const c2 = await runAndWait(p2, { message: '[fake:answer] after hide' });
  assert.notEqual(c2.conversation_id, c1.conversation_id);
  assert.deepEqual(longBreakLines(c2), []);
});

test('Undo restore points on a long-break run restore the folder and keep the chat', async () => {
  const p = newProject('codex');
  const r1 = await runAndWait(p, { message: '[fake:wait=1200] first build', usages: usageEntries('codex', 150_000) });
  assert.equal(r1.status, 'success', r1.error);
  ageSession(p.id, r1.session_id, 3 * HOUR);
  const r2 = await runAndWait(p, { message: '[fake:wait=1200] second build' });
  assert.equal(r2.status, 'success', r2.error);
  assert.equal(r2.conversation_id, r1.conversation_id);
  assert.equal(r2.session_mode, 'fresh (long break)');

  const ref = r2.restore_ref ? JSON.parse(r2.restore_ref) : null;
  assert.ok(ref && restorePointAvailable(ref), 'run has a usable restore point');
  const beforeUndo = fs.readFileSync(path.join(p.folder, 'hello.txt'), 'utf8');
  assert.equal(beforeUndo, `hello from thread ${r2.session_id}\n`);
  const { problems } = await restoreFolder(p.folder, ref);
  assert.deepEqual(problems, []);
  const afterUndo = fs.readFileSync(path.join(p.folder, 'hello.txt'), 'utf8');
  assert.equal(afterUndo, `hello from thread ${r1.session_id}\n`, 'folder restored to how it was before run 2');
});

test('two accounts of the same agent: context read from the session account home and fresh session kept on it', async () => {
  const mainAcc = accountsFor('kimi').find((a) => a.is_main);
  const added = addAccount('kimi', 'Second');
  const acc2 = accountsFor('kimi').find((a) => a.id === (added?.id ?? added));
  assert.ok(acc2 && !acc2.is_main);
  db.prepare('UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE id = ?').run(Date.now() + HOUR, mainAcc.id);
  try {
    const p = newProject('kimi');
    const r1 = await runAndWait(p, { message: '[fake:echo] on second account', usages: [[10_000, 20_000, 130_000]] });
    assert.equal(r1.session_account_id, acc2.id);
    assert.equal(r1.account_label, 'Second');
    assert.equal(r1.context_tokens, 160_000, 'read from second account KIMI_CODE_HOME');
    assert.equal(getProject(p.id).session_account_id, acc2.id);

    ageSession(p.id, r1.session_id, 45 * MIN);
    const r2 = await runAndWait(p, { message: '[fake:echo] long break on second', usages: [[20_000, 30_000, 110_000]] });
    assert.equal(r2.status, 'success', r2.error);
    assert.equal(r2.session_mode, 'fresh (long break)');
    assert.equal(r2.conversation_id, r1.conversation_id);
    assert.notEqual(r2.session_id, r1.session_id);
    assert.equal(r2.session_account_id, acc2.id);
    assert.equal(r2.context_tokens, 160_000, 'new session context also read from second account home');
    assert.deepEqual(longBreakLines(r2), ["Fresh start after a break of 45 minutes, to save tokens. The agent has the latest messages and the project's memory."]);
  } finally {
    db.prepare('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0 WHERE id = ?').run(mainAcc.id);
    db.prepare('DELETE FROM agent_accounts WHERE id = ?').run(acc2.id);
  }
});

test('messages handed to a session that is still running never start a long-break run', async () => {
  const p = newProject('kimi');
  const r1 = await runAndWait(p, { usages: usageEntries('kimi', 150_000) });
  ageSession(p.id, r1.session_id, 10 * MIN);

  const countBefore = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?').get(p.id).n;
  const started = startRun(p.id, 'chat', { message: '[fake:wait=1200] [fake:answer] first of two' });
  assert.equal(started.status, 'running');
  await waitSessionId(started.runId);
  await sleep(150);
  const sent = sendMessage(p.id, 'second while busy [fake:answer]');
  assert.equal(sent.queued, true, 'second message queued for the running session');
  await waitIdle(p.id);

  const afterCount = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?').get(p.id).n;
  assert.equal(afterCount, countBefore + 1, 'only one new run row was created; second message went into the running session');
  const r2 = runRow(started.runId);
  assert.equal(r2.session_mode, 'resumed');
  assert.equal(r2.session_id, r1.session_id);
  const users = r2.logs.filter((l) => l.type === 'user').map((l) => l.content);
  assert.ok(users.includes('[fake:wait=1200] [fake:answer] first of two'));
  assert.ok(users.includes('second while busy [fake:answer]'));
  assert.deepEqual(longBreakLines(r2), []);
  assert.equal(queuedMessages(p.id).length, 0);
});

test('send_message reuse hint (chatHint) stops calling a freshly long-break-started chat large', async () => {
  const p = newProject('kimi');
  const r1 = await runAndWait(p, { usages: usageEntries('kimi', 150_000) });
  const ts = new Date().toISOString();
  const ins = db.prepare(`INSERT INTO runs(project_id, trigger, started_at, ended_at, status, conversation_id, session_id, session_mode, turns, input_tokens, agent)
    VALUES (?, 'chat', ?, ?, 'success', ?, ?, 'resumed', 2, 240000, 'kimi')`);
  for (let i = 0; i < 9; i++) ins.run(p.id, ts, ts, r1.conversation_id, r1.session_id);

  const helpers = { ensureAgentReady: async () => {}, attribution: undefined };
  const control = await sendMessageTicket(getProject(p.id), { message: '[fake:answer] control' }, helpers);
  assert.match(control.hint ?? '', /new_chat: true/, 'control: hint warns when chat has many large runs');
  await waitIdle(p.id);

  // Make the session qualify for long break and run via MCP sendMessageTicket itself.
  db.prepare('UPDATE runs SET context_tokens = 150000 WHERE project_id = ? AND session_id = ?').run(p.id, r1.session_id);
  ageSession(p.id, r1.session_id, 3 * HOUR);
  const freshTicket = await sendMessageTicket(getProject(p.id), { message: '[fake:answer] long break ticket' }, helpers);
  assert.equal(freshTicket.hint, undefined, 'the message that triggers a long-break fresh start gets no old large-chat hint');
  await waitIdle(p.id);
  const lr = runRow(freshTicket.runId);
  assert.equal(lr.session_mode, 'fresh (long break)');

  // Old runs in this conversation are still >10 with huge input_tokens, but the current session just started fresh.
  db.prepare('UPDATE runs SET input_tokens = 1000, turns = 2 WHERE id = ?').run(lr.id);
  try {
    const afterTicket = await sendMessageTicket(getProject(p.id), { message: '[fake:answer] after fresh start' }, helpers);
    assert.equal(afterTicket.hint, undefined, 'no "chat is large" hint right after a long-break fresh start');
  } finally {
    await waitIdle(p.id);
  }
});

test('multi-turn run without tool calls: last reply is only the last turn, and the intervening exchange stays in hand-over', async () => {
  const p = newProject('kimi');
  const started = startRun(p.id, 'chat', { message: '[fake:wait=1200] [fake:echo] TURN_ONE_ALPHA' });
  assert.equal(started.status, 'running');
  await writeContextForRun('kimi', started.runId, usageEntries('kimi', 150_000));
  const queued = sendMessage(p.id, '[fake:echo] TURN_TWO_BETA');
  assert.equal(queued.queued, true);
  await waitIdle(p.id);

  const r1 = runRow(started.runId);
  assert.equal(r1.status, 'success', r1.error);
  assert.equal(r1.context_tokens, 150_000);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?').get(p.id).n, 1, 'both turns ran in one run');
  const users = r1.logs.filter((l) => l.type === 'user').map((l) => l.content);
  assert.ok(users.some((u) => u.includes('TURN_ONE_ALPHA')) && users.some((u) => u.includes('TURN_TWO_BETA')));
  const lastAssistant = r1.logs.filter((l) => l.type === 'assistant').at(-1).content;
  assert.ok(lastAssistant.includes('TURN_TWO_BETA'), lastAssistant);

  ageSession(p.id, r1.session_id, 3 * HOUR);
  const r2 = await runAndWait(p, { message: '[fake:answer] after multi-turn run' });
  assert.equal(r2.session_mode, 'fresh (long break)');
  const prompt = promptOf(r2);
  const replySection = prompt.split("Agent's last final reply:\n\n")[1].trimEnd();
  assert.equal(replySection, lastAssistant, 'last final reply is only turn 2 answer, not turn 1 + turn 2 merged');
  const handoff = prompt.slice(prompt.indexOf('# Fresh start after a long break'));
  assert.match(handoff, /Owner: [^\n]*TURN_ONE_ALPHA/, 'turn 1 owner message in recent messages');
  assert.match(handoff, /Agent: [^\n]*TURN_ONE_ALPHA/, 'turn 1 agent answer in recent messages');
  assert.match(handoff, /Owner: [^\n]*TURN_TWO_BETA/, 'intervening turn 2 owner message before last reply is kept');
});

test('run that did tools and hit its limit without a final reply: latest owner request still reaches keep-going hand-over', async () => {
  const p = newProject('kimi');
  const r1 = await runAndWait(p, { message: '[fake:echo] EARLIER_FINAL_REPLY', usages: usageEntries('kimi', 150_000) });
  assert.equal(r1.status, 'success');
  const ts = new Date().toISOString();
  const oldTs = new Date(Date.now() - 3 * HOUR).toISOString();
  const failedId = Number(db.prepare(`INSERT INTO runs(project_id, trigger, started_at, ended_at, status, error, session_id, session_mode, conversation_id, agent, turns, context_tokens)
    VALUES (?, 'chat', ?, ?, 'limit_reached', 'Step limit reached (2 steps).', ?, 'resumed', ?, 'kimi', 2, 150000)`)
    .run(p.id, oldTs, oldTs, r1.session_id, r1.conversation_id).lastInsertRowid);
  const ins = db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)');
  ins.run(failedId, 1, ts, 'user', 'UNANSWERED_OWNER_TASK_XYZ');
  ins.run(failedId, 2, ts, 'tool', 'Read index.html');
  ins.run(failedId, 3, ts, 'tool', 'npm test');

  const r2 = await runAndWait(p, { trigger: 'continue', message: null });
  assert.equal(r2.session_mode, 'fresh (long break)');
  const prompt = promptOf(r2);
  const handoff = prompt.slice(prompt.indexOf('# Fresh start after a long break'));
  assert.ok(handoff.includes('UNANSWERED_OWNER_TASK_XYZ'), 'unanswered owner request from the limited run is in hand-over');
  assert.ok(handoff.includes('EARLIER_FINAL_REPLY'), 'previous final reply still present');
});

test('progress notes of a long run do not push the owner\'s earlier messages out of the hand-over', async () => {
  const p = newProject('kimi');
  const r1 = await runAndWait(p, { message: '[fake:echo] OWNER_DECISION_KEEP_ME', usages: usageEntries('kimi', 150_000) });
  const ts = new Date(Date.now() - 3 * HOUR).toISOString();
  const longId = Number(db.prepare(`INSERT INTO runs(project_id, trigger, started_at, ended_at, status, session_id, session_mode, conversation_id, agent, turns, context_tokens)
    VALUES (?, 'chat', ?, ?, 'success', ?, 'resumed', ?, 'kimi', 90, 150000)`).run(p.id, ts, ts, r1.session_id, r1.conversation_id).lastInsertRowid);
  const ins = db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)');
  let seq = 0;
  ins.run(longId, ++seq, ts, 'user', 'Do the long job');
  for (let i = 0; i < 90; i++) {
    ins.run(longId, ++seq, ts, 'assistant', `PROGRESS_NOTE ${i} ${'x'.repeat(400)}`);
    ins.run(longId, ++seq, ts, 'tool', 'Read a file');
  }
  ins.run(longId, ++seq, ts, 'assistant', 'FINAL_ANSWER_OF_LONG_JOB');
  const prompt = promptOf(await runAndWait(p, { message: '[fake:answer] go on' }));
  const handoff = prompt.slice(prompt.indexOf('# Fresh start after a long break'));
  for (const text of ['OWNER_DECISION_KEEP_ME', 'Do the long job', 'FINAL_ANSWER_OF_LONG_JOB']) assert.ok(handoff.includes(text), text);
  assert.ok(!handoff.includes('PROGRESS_NOTE'));
});

test('long break then account switch on usage limit: replacement account gets the preceding exchange from this run', async (t) => {
  setSetting('switch_accounts_on_limit', true);
  const extra = addAccount('codex', 'Work lb-switch');
  t.after(() => {
    setSetting('switch_accounts_on_limit', false);
    db.prepare("UPDATE agent_accounts SET rest_until = NULL, reset_known = 0 WHERE agent = 'codex'").run();
    db.prepare('DELETE FROM agent_accounts WHERE id = ?').run(extra.id);
  });

  const p = newProject('codex');
  const r1 = await runAndWait(p, { message: '[fake:wait=1200] initial build without markers', usages: usageEntries('codex', 150_000) });
  assert.equal(r1.context_tokens, 150_000);
  ageSession(p.id, r1.session_id, 3 * HOUR);

  const startsFile = path.join(process.env.FAKE_CODEX_STATE, 'codex-starts.jsonl');
  const beforeLines = fs.existsSync(startsFile) ? fs.readFileSync(startsFile, 'utf8').split('\n').filter(Boolean).length : 0;

  const start = startRun(p.id, 'chat', { message: '[fake:wait=700] [fake:echo] FIRST_EXCHANGE_BLUE' });
  assert.equal(start.status, 'running');
  const followUp = '[fake:main-quota] [fake:answer] FOLLOW_UP_AFTER_LIMIT';
  await sleep(150);
  assert.equal(sendMessage(p.id, followUp).queued, true);
  await waitIdle(p.id);

  const r2 = runRow(start.runId);
  assert.equal(r2.status, 'success', r2.error);
  assert.equal(r2.session_account_id, extra.id, 'finished on the replacement account');
  assert.equal(r2.conversation_id, r1.conversation_id);
  assert.equal(r2.session_mode.startsWith('fresh'), true);
  assert.equal(longBreakLines(r2).length, 1, 'long-break quiet line logged only once');

  const newStarts = fs.readFileSync(startsFile, 'utf8').split('\n').filter(Boolean).slice(beforeLines).map((l) => JSON.parse(l));
  const switchExec = newStarts.filter((s) => s.command === 'exec' && s.codexHome === extraAccountHome(extra))[0];
  assert.ok(switchExec, 'replacement account ran an exec');
  assert.equal(switchExec.resume, null, 'replacement account started a fresh session');
  assert.match(switchExec.prompt, /Owner: [^\n]*FIRST_EXCHANGE_BLUE/, 'owner first message given to replacement account');
  assert.match(switchExec.prompt, /Agent: [^\n]*FIRST_EXCHANGE_BLUE/, 'account A answer before limit given to replacement account');
  assert.equal(switchExec.prompt.split('FOLLOW_UP_AFTER_LIMIT').length - 1, 1, 'current follow-up in prompt once, not duplicated');
});

test('run row is never observed finished before context, activity end reason and project session are saved', async () => {
  const p = newProject('codex');
  const started = startRun(p.id, 'chat', { message: '[fake:wait=1200] [fake:echo] Poll finish check' });
  assert.equal(started.status, 'running');
  await writeContextForRun('codex', started.runId, [40_000, 150_000]);

  let observed = null;
  const timer = setInterval(() => {
    if (observed) return;
    const r = db.prepare('SELECT status, session_id, context_tokens, end_reason FROM runs WHERE id = ?').get(started.runId);
    if (r && r.status !== 'running') observed = { ...r, projSession: getProject(p.id).session_id };
  }, 1);
  try {
    await waitIdle(p.id);
  } finally {
    clearInterval(timer);
  }
  const finalRow = runRow(started.runId);
  assert.equal(finalRow.status, 'success', finalRow.error);
  assert.equal(finalRow.context_tokens, 150_000);
  assert.equal(getProject(p.id).session_id, finalRow.session_id);
  assert.ok(observed, '1ms poller observed the run leaving running status');
  assert.equal(observed.context_tokens, 150_000, 'context_tokens already saved when status first became non-running');
  assert.equal(observed.projSession, finalRow.session_id, 'project.session_id already points to new session');
  assert.ok(observed.end_reason != null, 'end_reason already written when status first became non-running');
});

test('public API runFacts, MCP get_conversation and startRun return shape stay unchanged when context_tokens is set', async () => {
  const p = newProject('kimi');
  let startedKeys;
  const origStart = startRun(p.id, 'chat', { message: '[fake:answer] first' });
  startedKeys = Object.keys(origStart).sort();
  await waitIdle(p.id);
  assert.deepEqual(startedKeys, ['conversationId', 'runId', 'status']);

  const testRunRow = (r) => ({
    ...r,
    changed_files: r.changed_files ? JSON.parse(r.changed_files) : null,
    github: r.github ? JSON.parse(r.github) : null,
  });

  const apiApp = express();
  apiApp.use(express.json({ limit: '5mb' }));
  mountControlMcp(apiApp, {
    runRow: testRunRow,
    ensureAgentReady: async () => {},
    projectSummary: () => ({}),
    createProjectFromBody: () => ({}),
    updateProjectFromBody: () => ({}),
    deleteProjectFromApp: () => ({}),
    restoreRunFolder: async () => ({}),
    publishProject: async () => ({}),
  });
  const mcpServer = await new Promise((resolve) => {
    const s = apiApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const client = new Client({ name: 'lb-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpServer.address().port}/api/mcp`)));
    const call = async () => JSON.parse((await client.callTool({ name: 'get_conversation', arguments: { project: p.id } })).content[0].text);

    db.prepare('UPDATE runs SET context_tokens = NULL WHERE project_id = ?').run(p.id);
    const beforeMcp = await call();
    const rowBefore = runRow(db.prepare('SELECT id FROM runs WHERE project_id = ?').get(p.id).id);
    const beforeApi = runFacts(rowBefore, { runRow: testRunRow });

    db.prepare('UPDATE runs SET context_tokens = 180000 WHERE project_id = ?').run(p.id);
    const afterMcp = await call();
    const rowAfter = runRow(rowBefore.id);
    assert.ok(rowAfter.context_tokens === 180_000, 'column really is populated in DB');
    const afterApi = runFacts(rowAfter, { runRow: testRunRow });

    assert.deepEqual(afterMcp, beforeMcp, 'MCP get_conversation reply byte-for-byte identical');
    assert.deepEqual(afterApi, beforeApi, 'public API runFacts reply identical');
    assert.ok(beforeMcp.sessions.length >= 1 && beforeMcp.sessions.every((s) => !('context_tokens' in s)));
    assert.ok(!('context_tokens' in afterApi));
  } finally {
    await client.close().catch(() => {});
    mcpServer.close();
  }
});
