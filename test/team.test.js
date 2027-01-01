// Master team end to end (src/team.js, mcpHttp.js, server.js routes): real server processes with fake Kimi and
// ChatGPT agents, talking to Master tools over each real Master run's MCP address (/mcp/:token). Fake Kimi markers
// used here (all opt-in in test/fixtures/fake-kimi.mjs):
//   [fake:hold-mcp=<token>] keeps a session and its MCP grant open until release-mcp-<token> exists (then ends cleanly).
//   [fake:tool=<name>] {json} calls an MCP tool on that run's server, logs to mcp-calls.jsonl, and ends the turn.
//   <team-reports> prompts answer with team-answer.txt (or a default line), or fail with fail-team-reports file / [fake:fail].
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-team-it-'));
const DATA = path.join(tmp, 'data');
const PROJECT_FOLDERS = path.join(tmp, 'project-folders');
const TEAM_ATTRIBUTION_NAME = 'Team';

const baseEnv = {
  ...process.env,
  RUNNER_DATA_DIR: DATA,
  RUNNER_PROJECTS_DIR: PROJECT_FOLDERS,
  RUNNER_SERVER: '',
  RUNNER_LAUNCHER: '',
  RUNNER_AUTO_STAND_IN: 'off',
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
  RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
  RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([path.join(tmp, 'no-antigravity')]),
  RUNNER_CODEX_HOME: path.join(DATA, 'codex'),
  RUNNER_CODEX_API_HOME: path.join(DATA, 'codex-api'),
  KIMI_CODE_HOME: path.join(tmp, 'kimi'),
  FAKE_CODEX_STATE: tmp,
  FAKE_KIMI_STATE: tmp,
  RUNNER_KIMI_QUIET_MS: '100',
  RUNNER_CLAUDE_CLI: fixture('fake-claude.mjs'),
  RUNNER_OPENROUTER_BASE_URL: 'http://127.0.0.1:9/api/v1',
  FAKE_CHECK_FIX_OTHER_FILE: '1',
  RUNNER_TEAM_REPORT_DELAY_MS: '400',
  RUNNER_HISTORY_DELAY_MS: '60000',
  RUNNER_SHUTDOWN_GRACE_MS: '1500',
  RUNNER_HARD_STOP_MS: '3000',
  TZ: 'UTC',
};

let child = null;
let base = '';
let cookie = '';
let serverOutput = '';
const children = [];
let masterId = null;
let bridge = null;
let bridgeSeq = 0;
let projectSeq = 0;
let pokeProjectId = null;
const holdTokens = new Set();
const openChildren = new Set();

async function start(extraEnv = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    serverOutput = '';
    // Keep ports below 49152 (Windows ephemeral range starts there).
    const port = crypto.randomInt(20000, 39981);
    child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], {
      env: { ...baseEnv, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    openChildren.add(child);
    let output = '';
    const up = await new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
      const onData = (d) => {
        output += d;
        serverOutput += d;
        const m = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) finish(`http://127.0.0.1:${m[1]}`);
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', (d) => { output += d; });
      child.once('exit', () => finish(null));
      const timer = setTimeout(() => finish(null), 40_000);
      timer.unref();
    });
    if (up) {
      base = up;
      await until('browser session cookie', async () => {
        const page = await fetch(base + '/');
        const c = page.headers.get('set-cookie');
        await page.arrayBuffer();
        if (!c) return false;
        cookie = c.split(';')[0];
        return true;
      }, 15_000, 100);
      return;
    }
    if (child.exitCode == null && child.signalCode == null) {
      const gone = once(child, 'exit');
      child.kill('SIGKILL');
      await gone;
    }
    openChildren.delete(child);
  }
  throw new Error('Server did not start:\n' + serverOutput);
}

async function stop(signal = 'SIGKILL') {
  bridge = null;
  if (!child || (child.exitCode != null || child.signalCode != null)) return;
  const proc = child;
  const gone = once(proc, 'exit');
  proc.kill(signal);
  const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 8_000);
  timer.unref();
  await gone;
  clearTimeout(timer);
  openChildren.delete(proc);
}

async function api(method, urlPath, body, headers = { Cookie: cookie }) {
  const res = await fetch(base + urlPath, {
    method,
    headers: { ...headers, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, body: data };
}

function rows(sql, ...params) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function editDb(fn) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try { return fn(db); } finally { db.close(); }
}

const nowIso = () => new Date().toISOString();

function debugInfo() {
  try {
    return JSON.stringify({
      teamJobs: rows('SELECT id, project_id, state, reported, last_report IS NOT NULL AS hasReport, substr(last_report, 1, 120) AS lr FROM team_jobs'),
      masterQueue: rows('SELECT id, started_by_kind, held_reason, substr(text, 1, 60) AS t FROM chat_queue WHERE project_id = ?', masterId),
      masterRuns: rows('SELECT id, status, started_by_kind, substr(user_message, 1, 60) AS m FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT 8', masterId),
      runtime: rows("SELECT value FROM settings WHERE key = 'team_runtime'")[0]?.value,
      summary: teamSummaryQuick(),
    }, null, 2);
  } catch (err) {
    return `debugInfo failed: ${err.message}`;
  }
}
let teamSummaryQuick = () => null;

async function until(labelText, fn, timeoutMs = 30_000, everyMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${labelText}${last ? ` (${last.message})` : ''}\nDB state:\n${debugInfo()}\nServer log tail:\n${serverOutput.slice(-6000)}`);
    }
    await sleep(everyMs);
  }
}

// ---------- MCP over a run's live grant address ----------

let rpcSeq = 10;
async function mcp(url, method, params = {}, id = ++rpcSeq) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id != null ? { id } : {}), method, params }),
  });
  if (res.status === 404) throw new Error('MCP grant address is closed (run ended)');
  if (!id) return null;
  return res.json();
}

async function mcpReady(url) {
  await mcp(url, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'team-test', version: '1' } }, 1);
  await mcp(url, 'notifications/initialized', {}, null);
}

async function toolNames(url) {
  await mcpReady(url);
  const r = await mcp(url, 'tools/list', {}, ++rpcSeq);
  return (r.result?.tools ?? []).map((t) => t.name).sort();
}

async function callTool(url, name, args = {}) {
  await mcpReady(url);
  const r = await mcp(url, 'tools/call', { name, arguments: args }, ++rpcSeq);
  if (!r?.result) throw new Error(`No result for ${name}: ${JSON.stringify(r)}`);
  const text = r.result.content?.[0]?.text ?? '';
  let data = null;
  try { data = JSON.parse(text); } catch { /* plain text (refusal) */ }
  return { isError: Boolean(r.result.isError), text, data };
}

async function callOk(url, name, args = {}) {
  const r = await callTool(url, name, args);
  assert.equal(r.isError, false, `${name} refused: ${r.text}`);
  return r.data ?? r.text;
}

async function callRefused(url, name, args = {}) {
  const r = await callTool(url, name, args);
  assert.equal(r.isError, true, `${name} should have refused, got ${r.text}`);
  assert.ok(r.text.length > 10 && r.text.length < 500, `Refusal is short: ${r.text}`);
  assert.ok(!r.text.includes('\n'), `Refusal is one line: ${r.text}`);
  return r.text;
}

// ---------- Projects, Master bridge and synthetic finished answers ----------

async function mkProject(name, agent = 'kimi', extra = {}) {
  const clean = `${name.replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 30)}-${++projectSeq}`;
  const r = await api('POST', '/api/projects', {
    name, agent, folder: path.join(PROJECT_FOLDERS, clean), ...extra,
  });
  assert.equal(r.status, 200, `create ${name}: ${JSON.stringify(r.body)}`);
  return r.body;
}

const runRowStatus = (id) => rows('SELECT status FROM runs WHERE id = ?', id)[0]?.status;

async function waitMasterIdle() {
  await until('Master idle', () => {
    const running = rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", masterId)[0].n;
    return running === 0;
  }, 30_000, 100);
}

/** Opens (or reuses) a held Master run so its live MCP grant address can call team tools synchronously. */
async function openBridge() {
  if (!masterId) throw new Error('Master not set up yet');
  if (bridge && runRowStatus(bridge.runId) === 'running') return bridge;
  bridge = null;
  await waitMasterIdle();
  const token = `br-${++bridgeSeq}`;
  const releaseFile = path.join(tmp, `release-mcp-${token}`);
  fs.rmSync(releaseFile, { force: true });
  holdTokens.add(token);
  const masterFolder = rows('SELECT folder FROM projects WHERE id = ?', masterId)[0].folder;
  const sent = await api('POST', `/api/projects/${masterId}/chat`, { message: `Hold for tools [fake:hold-mcp=${token}]` });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.ok(sent.body.runId, JSON.stringify(sent.body));
  const url = await until('Master MCP grant url', () => {
    const file = path.join(tmp, 'prompts.jsonl');
    if (!fs.existsSync(file)) return null;
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const hit = lines.filter((p) => p.mcpUrl && String(p.text).includes(`[fake:hold-mcp=${token}]`)).at(-1);
    return hit?.mcpUrl ?? null;
  }, 20_000);
  assert.ok(masterFolder);
  bridge = { token, url, runId: sent.body.runId };
  return bridge;
}

async function closeBridge() {
  if (!bridge) return;
  const current = bridge;
  bridge = null;
  fs.writeFileSync(path.join(tmp, `release-mcp-${current.token}`), 'done');
  await until('bridge run ended', () => runRowStatus(current.runId) !== 'running', 20_000, 100);
}

function releaseAllHolds() {
  for (const token of holdTokens) fs.writeFileSync(path.join(tmp, `release-mcp-${token}`), 'done');
}

/** Wakes team's sweep in the child without any Master run or queue message (PUT project emits projects-changed). */
async function sweepNow() {
  const r = await api('PUT', `/api/projects/${pokeProjectId}`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await sleep(80); // scheduled sweep timer is 50ms
}

const deliveredReportBlocks = (mid = masterId) => rows(
  "SELECT l.run_id AS runId, l.seq, l.content FROM run_logs l JOIN runs r ON r.id = l.run_id WHERE r.project_id = ? AND r.review_of IS NULL AND l.type = 'user' AND l.content LIKE '<team-reports>%' ORDER BY l.run_id, l.seq",
  mid,
);

async function cleanTeamState() {
  releaseAllHolds();
  await closeBridge();
  await until('all held sessions ended', () => rows("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'")[0].n === 0, 30_000, 100);
  fs.rmSync(path.join(tmp, 'team-answer.txt'), { force: true });
  fs.rmSync(path.join(tmp, 'fail-team-reports'), { force: true });
  editDb((db) => {
    db.prepare('DELETE FROM chat_queue').run();
    db.prepare("UPDATE team_jobs SET state = 'closed', reported = 1 WHERE state != 'closed'").run();
  });
  await sweepNow();
  if (masterId && rows('SELECT COUNT(*) AS n FROM projects WHERE id = ? AND is_master = 1', masterId)[0].n) {
    // A real person message resets wakeCount, failReleases, stoppedByOwner and runaway flag through the normal path.
    await api('POST', `/api/projects/${masterId}/chat`, { message: '[fake:echo] clean-person-reset' });
    await waitMasterIdle();
    await until('runtime counters reset in cleanTeamState', async () => {
      const s = await api('GET', '/api/team/status');
      return s.status === 200 && s.body.wakeCount === 0 && !s.body.stoppedByOwner && s.body.heldReports === 0;
    }, 15_000, 100);
  }
}

let synSeq = 0;
/** Inserts a finished run + ticket + open team_jobs row in the child's database (no agent run needed). */
function seedFinishedJob({ title, reply, status = 'success', endReason = null, check = null, review = null, github = null, error = null, changedFiles = null, projectId = null }) {
  const ts = nowIso();
  const pid = projectId ?? editDb((db) => {
    const folder = path.join(PROJECT_FOLDERS, `seed-${++synSeq}`);
    const res = db.prepare("INSERT INTO projects(name, folder, agent, created_at) VALUES (?, ?, 'kimi', ?)").run(`Seed project ${synSeq}`, folder, ts);
    return Number(res.lastInsertRowid);
  });
  const chatId = 700_000 + ++synSeq;
  const runId = editDb((db) => {
    const res = db.prepare(`INSERT INTO runs(project_id, trigger, started_at, ended_at, status, agent, conversation_id, user_message, summary, check_status, review_status, end_reason, error, github, changed_files)
      VALUES (?, 'chat', ?, ?, ?, 'kimi', ?, 'seed task', ?, ?, ?, ?, ?, ?, ?)`).run(
      pid, ts, ts, status, chatId, reply ?? null, check, review, endReason, error,
      github ? JSON.stringify(github) : null, changedFiles ? JSON.stringify(changedFiles) : null,
    );
    return Number(res.lastInsertRowid);
  });
  editDb((db) => {
    const add = db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)');
    add.run(runId, 1, ts, 'user', 'seed task');
    if (reply) add.run(runId, 2, ts, 'assistant', reply);
    if (status === 'success') add.run(runId, 3, ts, 'result', 'Finished the turn.');
  });
  const ticketId = 't_seed_' + crypto.randomBytes(10).toString('hex');
  const jobId = editDb((db) => {
    db.prepare('INSERT INTO mcp_tickets(id, kind, project_id, run_id) VALUES (?, ?, ?, ?)').run(ticketId, 'message', pid, runId);
    const t = nowIso();
    const res = db.prepare(`INSERT INTO team_jobs(master_project_id, project_id, ticket, chat, title, state, reported, created, changed)
      VALUES (?, ?, ?, ?, ?, 'working', 0, ?, ?)`).run(masterId, pid, ticketId, chatId, title, t, t);
    return Number(res.lastInsertRowid);
  });
  return { jobId, projectId: pid, runId, ticketId, chat: chatId };

}

const jobRow = (id) => rows('SELECT * FROM team_jobs WHERE id = ?', id)[0];
const jobByProject = (pid) => rows('SELECT * FROM team_jobs WHERE project_id = ? ORDER BY id DESC LIMIT 1', pid)[0];

async function setupTeamState() {
  await cleanTeamState();
}

before(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  fs.mkdirSync(PROJECT_FOLDERS, { recursive: true });
  // A key for a paid agent that exists, so tests prove Master refuses a candidate that really could stand in.
  fs.writeFileSync(path.join(DATA, 'openrouter.key'), 'sk-or-v1-made-up-team-test-key');
  await start();
  pokeProjectId = (await mkProject('Poke helper project', 'kimi')).id;
  teamSummaryQuick = () => null;
});

after(async () => {
  releaseAllHolds();
  for (const proc of openChildren) {
    if (proc.exitCode == null && proc.signalCode == null) {
      const gone = once(proc, 'exit');
      proc.kill('SIGKILL');
      await Promise.race([gone, sleep(5000)]);
    }
  }
  removeFolder(tmp);
});

// ============================================================================

test('Master setup uses medium level subscription agent, empty app folder, no schedule/keep going/repo, and a second Master is impossible', async () => {
  // Before Master exists, a paid medium level refuses setup and says why.
  const levelsWithPaidMedium = {
    hard: { agent: 'kimi', model: '', effort: '', backup: '' },
    medium: { agent: 'claude', model: '', effort: '', backup: '' },
    easy: { agent: 'kimi', model: '', effort: '', backup: '' },
  };
  assert.equal((await api('PUT', '/api/settings', { task_levels: levelsWithPaidMedium })).status, 200);
  const refusedSetup = await api('POST', '/api/team/setup', {});
  assert.equal(refusedSetup.status, 400);
  assert.match(refusedSetup.body.error, /paid per use/);
  assert.match(refusedSetup.body.error, /subscription/);
  assert.equal(rows('SELECT COUNT(*) AS n FROM projects WHERE is_master = 1')[0].n, 0);

  // Medium on Kimi (subscription): Master gets that agent.
  const levelsKimiMedium = { ...levelsWithPaidMedium, medium: { agent: 'kimi', model: '', effort: '', backup: 'codex' } };
  assert.equal((await api('PUT', '/api/settings', { task_levels: levelsKimiMedium })).status, 200);
  const made = await api('POST', '/api/team/setup', {});
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const m = made.body;
  masterId = m.id;
  assert.equal(m.name, 'Master');
  assert.equal(m.is_master, true);
  assert.equal(m.agent, 'kimi');
  assert.equal(m.enabled, false);
  assert.equal(m.keep_going, false);
  assert.equal(m.github_repo, null);
  assert.ok(m.folder.startsWith(PROJECT_FOLDERS), m.folder);
  assert.ok(fs.statSync(m.folder).isDirectory());
  assert.deepEqual(fs.readdirSync(m.folder), [], 'Master folder is an ordinary new empty app folder');

  // A second setup is refused and the DB index refuses a second is_master = 1 row even by direct SQL.
  assert.equal((await api('POST', '/api/team/setup', {})).status, 409);
  assert.equal(rows('SELECT COUNT(*) AS n FROM projects WHERE is_master = 1')[0].n, 1);
  assert.throws(() => editDb((db) => db.prepare('UPDATE projects SET is_master = 1 WHERE id = ?').run(pokeProjectId)), /UNIQUE/i);
  assert.equal(rows('SELECT COUNT(*) AS n FROM projects WHERE is_master = 1')[0].n, 1);

  // Schedule, keep going, enabled, repo and rename cannot change on Master.
  for (const body of [{ enabled: true }, { keep_going: true }, { schedule: { type: 'daily', time: '04:00' } }, { repo: 'acme/other' }]) {
    const r = await api('PUT', `/api/projects/${masterId}`, body);
    assert.equal(r.status, 400, JSON.stringify([body, r.body]));
  }
  assert.equal((await api('POST', `/api/projects/${masterId}/enabled`, { enabled: true })).status, 400);
  assert.equal((await api('PUT', `/api/projects/${masterId}`, { name: 'Renamed' })).status, 200);
  const after = rows('SELECT name, enabled, keep_going, github_repo, agent FROM projects WHERE id = ?', masterId)[0];
  assert.deepEqual({ ...after }, { name: 'Master', enabled: 0, keep_going: 0, github_repo: null, agent: 'kimi' });

  // Scheduled tasks list never shows Master (it has no schedule), and GET /api/projects for owners marks is_master.
  const all = await api('GET', '/api/projects');
  assert.ok(all.body.some((p) => p.id === masterId && p.is_master === true));
  assert.equal((await api('GET', '/api/settings')).body.team_max_working, 3);
});

test('team tools are on Master MCP only (not team agents or ordinary projects) and there are no forbidden tools', async (t) => {
  t.after(async () => { releaseAllHolds(); await closeBridge().catch(() => {}); await waitMasterIdle(); });

  // Ordinary project grant.
  const ordinary = await mkProject('Ordinary grant project', 'kimi');
  const ordHold = `ord-${++bridgeSeq}`;
  fs.rmSync(path.join(tmp, `release-mcp-${ordHold}`), { force: true });
  holdTokens.add(ordHold);
  await api('POST', `/api/projects/${ordinary.id}/chat`, { message: `[fake:hold-mcp=${ordHold}]` });
  const ordinaryUrl = await until('ordinary grant url', () => {
    const f = path.join(tmp, 'prompts.jsonl');
    if (!fs.existsSync(f)) return null;
    const hit = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .filter((p) => p.mcpUrl && p.cwd === ordinary.folder).at(-1);
    return hit?.mcpUrl ?? null;
  });
  const ordinaryTools = await toolNames(ordinaryUrl);
  assert.ok(!ordinaryTools.some((n) => n.startsWith('team_')), `ordinary project has no team tools: ${ordinaryTools}`);
  assert.deepEqual(ordinaryTools, ['current_task', 'memory', 'memory_search']);
  fs.writeFileSync(path.join(tmp, `release-mcp-${ordHold}`), '1');

  // Master grant over HTTP: the five team tools plus memory tools only.
  const b = await openBridge();
  const names = await toolNames(b.url);
  const allowed = new Set(['current_task', 'memory', 'memory_search', 'team_status', 'team_start', 'team_message', 'team_read', 'team_stop']);
  assert.ok(['team_start', 'team_status', 'team_message', 'team_read', 'team_stop'].every((n) => names.includes(n)), names.join(','));
  assert.ok(names.every((n) => allowed.has(n)), `only memory and team tools on Master: ${names}`);
  for (const forbidden of ['delete_project', 'undo', 'set_schedule', 'update_project', 'publish', 'agent_links', 'create_project', 'send_message', 'set_limits', 'queue']) {
    assert.ok(!names.includes(forbidden), forbidden);
  }

  // A team agent's own run grant never gets team tools either (even while it holds an open team job).
  const teamAgentProj = await mkProject('Team agent grant project', 'kimi');
  const jobToken = `team-grant-${++bridgeSeq}`;
  holdTokens.add(jobToken);
  const started = await callOk(b.url, 'team_start', {
    project: teamAgentProj.id, title: 'Grant check job', task: `Work [fake:hold-mcp=${jobToken}]`,
  });
  assert.equal(started.started, true);
  const teamUrl = await until('team agent MCP grant url', () => {
    const f = path.join(tmp, 'prompts.jsonl');
    if (!fs.existsSync(f)) return null;
    const hit = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .filter((p) => p.mcpUrl && p.cwd === teamAgentProj.folder).at(-1);
    return hit?.mcpUrl ?? null;
  });
  const teamToolNames = await toolNames(teamUrl);
  assert.deepEqual(teamToolNames, ['current_task', 'memory', 'memory_search'], 'team agent run gets only memory tools');

  // Close job and finish holds cleanly.
  await callOk(b.url, 'team_stop', { project: teamAgentProj.id, close: true });
  fs.writeFileSync(path.join(tmp, `release-mcp-${jobToken}`), '1');
  await closeBridge();
  await cleanTeamState();
});

test('every refusal in section 3 gives a one-sentence refusal the Master can act on', async (t) => {
  const b = await openBridge();
  t.after(async () => { releaseAllHolds(); await closeBridge().catch(() => {}); await api('DELETE', `/api/projects/${masterId}/queue`).catch(() => {}); });

  // 1. team_max_working cap (set to 2, fill with 2 jobs that hold, then 3rd start refuses).
  assert.equal((await api('PUT', '/api/settings', { team_max_working: 2 })).status, 200);
  const cap1 = await mkProject('Cap project one', 'kimi');
  const cap2 = await mkProject('Cap project two', 'kimi');
  const cap3 = await mkProject('Cap project three', 'kimi');
  const c1Token = `cap1-${++bridgeSeq}`;
  const c2Token = `cap2-${++bridgeSeq}`;
  holdTokens.add(c1Token); holdTokens.add(c2Token);
  await callOk(b.url, 'team_start', { project: cap1.id, title: 'Cap job 1', task: `[fake:hold-mcp=${c1Token}]` });
  await callOk(b.url, 'team_start', { project: cap2.id, title: 'Cap job 2', task: `[fake:hold-mcp=${c2Token}]` });
  const st = await callOk(b.url, 'team_status', {});
  assert.equal(st.working, 2);
  assert.equal(st.free, 0);
  const capRefusal = await callRefused(b.url, 'team_start', { project: cap3.id, title: 'Cap job 3', task: 'Small task' });
  assert.match(capRefusal, /team places are busy/);
  const capNewRefusal = await callRefused(b.url, 'team_start', { title: 'New cap job', task: 'Task', name: 'Cap new project', brief: 'Brief for cap' });
  assert.match(capNewRefusal, /team places are busy/);
  assert.equal((await api('PUT', '/api/settings', { team_max_working: 3 })).status, 200);

  // Free the two cap jobs and let them report, then close them for clean state.
  fs.writeFileSync(path.join(tmp, `release-mcp-${c1Token}`), '1');
  fs.writeFileSync(path.join(tmp, `release-mcp-${c2Token}`), '1');
  await until('cap jobs done', () => [cap1.id, cap2.id].every((id) => jobByProject(id)?.state !== 'working'), 30_000);
  await callOk(b.url, 'team_stop', { project: cap1.id, close: true });
  await callOk(b.url, 'team_stop', { project: cap2.id, close: true });

  // 2a. Paid agent by level.
  const levels = (await api('GET', '/api/settings')).body.task_levels;
  const paidLevels = { ...JSON.parse(levels), hard: { agent: 'claude', model: '', effort: '', backup: '' } };
  assert.equal((await api('PUT', '/api/settings', { task_levels: paidLevels })).status, 200);
  const byLevel = await callRefused(b.url, 'team_start', { title: 'Hard paid', task: 'Do hard', name: 'Hard paid project', brief: 'Brief hard', level: 'hard' });
  assert.match(byLevel, /paid per use/);

  // Level whose backup is a paid agent ready right now (api_key set makes Claude ready): not by level either.
  editDb((db) => db.prepare("INSERT INTO settings(key, value) VALUES ('api_key', 'sk-ant-made-up-level-test-123') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run());
  const paidBackupLevels = {
    ...paidLevels,
    hard: { agent: 'antigravity', model: '', effort: '', backup: 'claude' },
  };
  assert.equal((await api('PUT', '/api/settings', { task_levels: paidBackupLevels })).status, 200);
  const byBackup = await callRefused(b.url, 'team_start', { title: 'Backup paid', task: 'Do hard', name: 'Backup paid project', brief: 'Brief backup', level: 'hard' });
  assert.match(byBackup, /paid agent/);
  editDb((db) => db.prepare("UPDATE settings SET value = '' WHERE key = 'api_key'").run());
  const restoreLevels = { ...paidLevels, hard: { agent: 'codex', model: '', effort: 'medium', backup: 'kimi' } };
  assert.equal((await api('PUT', '/api/settings', { task_levels: restoreLevels })).status, 200);

  // 2b. Project's own agent is paid.
  const claudeProj = await mkProject('Claude own paid project', 'claude');
  const ownPaid = await callRefused(b.url, 'team_start', { project: claudeProj.id, title: 'Paid own', task: 'Do work' });
  assert.match(ownPaid, /paid per use/);

  // 2c. Present stand-in of project is paid (own agent kimi, stand-in openrouter).
  const standProj = await mkProject('Paid stand-in project', 'kimi');
  editDb((db) => db.prepare("UPDATE projects SET agent = 'openrouter', home_agent = 'kimi' WHERE id = ?").run(standProj.id));
  const standRefusal = await callRefused(b.url, 'team_start', { project: standProj.id, title: 'Stand paid', task: 'Do work' });
  assert.match(standRefusal, /paid stand-in/);
  editDb((db) => db.prepare('UPDATE projects SET agent = ?, home_agent = NULL WHERE id = ?').run('kimi', standProj.id));

  // 3a. Busy project (owner run holding it).
  const busyProj = await mkProject('Busy project', 'kimi');
  const busyToken = `busy-${++bridgeSeq}`;
  holdTokens.add(busyToken);
  await api('POST', `/api/projects/${busyProj.id}/chat`, { message: `[fake:hold-mcp=${busyToken}]` });
  await until('busy project running', () => rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", busyProj.id)[0].n > 0);
  const busyRefusal = await callRefused(b.url, 'team_start', { project: busyProj.id, title: 'Busy job', task: 'Do work' });
  assert.match(busyRefusal, /busy/);

  // 3b. Project with waiting messages from someone else: after Stop the project is idle but a message is held in its queue.
  const queuedOwner = await api('POST', `/api/projects/${busyProj.id}/chat`, { message: 'Owner waiting message [fake:echo] later' });
  assert.ok([200, 202].includes(queuedOwner.status));
  assert.equal((await api('POST', `/api/projects/${busyProj.id}/stop`, {})).status, 200);
  await until('busy project idle with held waiting message', () =>
    rows('SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND held_reason IS NOT NULL', busyProj.id)[0].n > 0 &&
    rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", busyProj.id)[0].n === 0, 15_000);
  const waitRefusal = await callRefused(b.url, 'team_start', { project: busyProj.id, title: 'Wait job', task: 'Do work' });
  assert.match(waitRefusal, /messages waiting/);

  // Open job on another project, working via hold; owner queues a message on it -> team_message refuses someone else's waiting messages.
  const msgProj = await mkProject('Foreign queue project', 'kimi');
  const mjToken = `mj-${++bridgeSeq}`;
  holdTokens.add(mjToken);
  await callOk(b.url, 'team_start', { project: msgProj.id, title: 'Foreign queue job', task: `[fake:hold-mcp=${mjToken}]` });
  await api('POST', `/api/projects/${msgProj.id}/chat`, { message: 'Owner queued here [fake:echo] owner-msg' });
  const tmRefusal = await callRefused(b.url, 'team_message', { project: msgProj.id, text: 'Master follow-up' });
  assert.match(tmRefusal, /someone else/);
  assert.equal((await api('DELETE', `/api/projects/${msgProj.id}/queue`)).status, 200);
  assert.equal((await api('DELETE', `/api/projects/${busyProj.id}/queue`)).status, 200);
  fs.writeFileSync(path.join(tmp, `release-mcp-${busyToken}`), '1');
  fs.writeFileSync(path.join(tmp, `release-mcp-${mjToken}`), '1');
  await callOk(b.url, 'team_stop', { project: msgProj.id, close: true });

  // 3c. Picture project, 3d. Master itself, 3e. Another account's project (and owner's account id is fine).
  const picId = editDb((db) => {
    const res = db.prepare("INSERT INTO projects(name, folder, agent, picture_provider, created_at) VALUES ('Picture job target', ?, 'kimi', 'flow-test-team', ?)")
      .run(path.join(PROJECT_FOLDERS, 'pic-target'), nowIso());
    return Number(res.lastInsertRowid);
  });
  assert.match(await callRefused(b.url, 'team_start', { project: picId, title: 'Pic job', task: 'Do pic' }), /picture project/);
  assert.match(await callRefused(b.url, 'team_start', { project: masterId, title: 'Self job', task: 'Do self' }), /Master itself/);

  const memberUserId = editDb((db) => {
    const res = db.prepare("INSERT INTO users(name, email, role, password_hash, created_at) VALUES ('Member maker', 'mm@example.test', 'member', 'x', ?)").run(nowIso());
    return Number(res.lastInsertRowid);
  });
  const memberProj = await mkProject('Member made project', 'kimi');
  editDb((db) => db.prepare('UPDATE projects SET created_by_user_id = ? WHERE id = ?').run(memberUserId, memberProj.id));
  assert.match(await callRefused(b.url, 'team_start', { project: memberProj.id, title: 'Member job', task: 'Do member' }), /another user account/);

  const ownerUserId = editDb((db) => {
    const res = db.prepare("INSERT INTO users(name, email, role, password_hash, created_at) VALUES ('Owner person', 'owner-person@example.test', 'owner', 'x', ?)").run(nowIso());
    return Number(res.lastInsertRowid);
  });
  editDb((db) => db.prepare('UPDATE projects SET created_by_user_id = ? WHERE id = ?').run(ownerUserId, standProj.id));
  const ownerOk = await callOk(b.url, 'team_start', { project: standProj.id, title: 'Owner account job', task: 'Hi [fake:echo] owner-account' });
  assert.equal(ownerOk.started, true);
  await until('owner account job reported', () => jobByProject(standProj.id)?.state === 'reported', 30_000);
  await callOk(b.url, 'team_stop', { project: standProj.id, close: true });

  // 4. team_message / team_read / team_stop only on open jobs (team_read also closed); no-job project refuses all.
  const plainProj = await mkProject('No team job plain project', 'kimi');
  await callRefused(b.url, 'team_message', { project: plainProj.id, text: 'Hello' });
  await callRefused(b.url, 'team_read', { project: plainProj.id });
  await callRefused(b.url, 'team_stop', { project: plainProj.id });

  await callRefused(b.url, 'team_message', { project: msgProj.id, text: 'Closed job message' });
  await callRefused(b.url, 'team_stop', { project: msgProj.id });
  const closedRead = await callOk(b.url, 'team_read', { project: msgProj.id });
  assert.equal(closedRead.state, 'closed');

  // team_status find returns at most 20 matching projects with id, name, repo, agent, idle, and never Master or picture rows.
  editDb((db) => {
    const ins = db.prepare("INSERT INTO projects(name, folder, agent, github_repo, created_at) VALUES (?, ?, 'kimi', ?, ?)");
    for (let i = 0; i < 24; i++) ins.run(`Findable Lamp ${i}`, path.join(PROJECT_FOLDERS, `findable-${i}`), 'acme/findable-lamp', nowIso());
  });
  const found = await callOk(b.url, 'team_status', { find: 'acme/findable-lamp' });
  assert.equal(found.projects.length, 20);
  assert.ok(found.projects.every((p) => 'id' in p && 'name' in p && 'repo' in p && 'agent' in p && typeof p.idle === 'boolean' && p.id !== masterId));
  const findMaster = await callOk(b.url, 'team_status', { find: 'Master' });
  assert.ok(!findMaster.projects?.some((p) => p.id === masterId));
  assert.ok(Array.isArray(st.agents) && st.agents.every((a) => ['codex', 'kimi', 'antigravity'].includes(a.agent)));
});

test('team_start new project, team_message in job chat, team_read fields, team_stop and close:true lifecycle', async (t) => {
  const b = await openBridge();
  t.after(async () => { releaseAllHolds(); await closeBridge().catch(() => {}); });

  const started = await callOk(b.url, 'team_start', {
    title: 'First lamp task', task: 'Start task [fake:echo] fresh-start', name: 'Fresh lamp workshop', brief: 'Builds lamps and checks them',
  });
  assert.equal(started.started, true);
  const pid = started.project;
  assert.notEqual(pid, masterId);
  const pRow = rows('SELECT agent, task_level, enabled FROM projects WHERE id = ?', pid)[0];
  assert.deepEqual({ ...pRow }, { agent: 'kimi', task_level: 'medium', enabled: 0 });
  assert.ok(fs.statSync(rows('SELECT folder FROM projects WHERE id = ?', pid)[0].folder).isDirectory());

  await until('first job reported', () => jobByProject(pid)?.state === 'reported', 30_000);
  const firstJob = jobByProject(pid);
  assert.ok(firstJob.chat);
  assert.ok(firstJob.ticket);
  const read1 = await callOk(b.url, 'team_read', { project: pid });
  assert.ok(read1.answer.includes('fresh-start'), read1.answer);
  assert.equal(read1.check, 'not_run');

  const msg = await callOk(b.url, 'team_message', { project: pid, text: 'Next step [fake:echo] follow-two' });
  assert.equal(msg.sent, true);
  assert.equal(msg.chat, firstJob.chat);
  await until('follow-up answer reported', () => {
    const j = jobByProject(pid);
    return j?.state === 'reported' && j.ticket !== firstJob.ticket && JSON.parse(j.last_report)?.reply?.includes('follow-two');
  }, 30_000);
  const runsList = rows('SELECT conversation_id, session_id FROM runs WHERE project_id = ? AND review_of IS NULL ORDER BY id', pid);
  assert.equal(runsList.length, 2);
  assert.equal(runsList[0].conversation_id, firstJob.chat);
  assert.equal(runsList[1].conversation_id, firstJob.chat);
  assert.ok(runsList[0].session_id && runsList[0].session_id === runsList[1].session_id, 'same agent session continued in job chat');

  // Present stand-in turned paid while job open -> team_message refuses paid stand-in.
  editDb((db) => db.prepare("UPDATE projects SET agent = 'claude', home_agent = 'kimi' WHERE id = ?").run(pid));
  assert.match(await callRefused(b.url, 'team_message', { project: pid, text: 'More work' }), /paid stand-in/);
  editDb((db) => db.prepare('UPDATE projects SET agent = ?, home_agent = NULL WHERE id = ?').run('kimi', pid));

  // team_stop without close leaves job open; with close:true ends job and refuses team_message/team_stop afterwards.
  const openStop = await callOk(b.url, 'team_stop', { project: pid });
  assert.equal(openStop.closed, false);
  assert.notEqual(jobByProject(pid).state, 'closed');
  const closeRes = await callOk(b.url, 'team_stop', { project: pid, close: true });
  assert.equal(closeRes.closed, true);
  assert.equal(jobByProject(pid).state, 'closed');
  await callRefused(b.url, 'team_message', { project: pid, text: 'After close' });
  await callRefused(b.url, 'team_stop', { project: pid });
  assert.equal((await callOk(b.url, 'team_read', { project: pid })).state, 'closed');

  // team_stop on a working agent stops it (close false), and its stopped answer is reported once.
  const stopProj = await mkProject('Working stop target', 'kimi');
  const wToken = `wstop-${++bridgeSeq}`;
  holdTokens.add(wToken);
  await callOk(b.url, 'team_start', { project: stopProj.id, title: 'Stop mid-work job', task: `[fake:hold-mcp=${wToken}]` });
  await until('job agent running', () => rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", stopProj.id)[0].n === 1);
  const stopOut = await callOk(b.url, 'team_stop', { project: stopProj.id });
  assert.equal(stopOut.stopped, true);
  assert.equal(stopOut.closed, false);
  await until('stopped answer reported', () => {
    const j = jobByProject(stopProj.id);
    return j?.state === 'reported' && JSON.parse(j.last_report)?.outcome === 'stopped';
  }, 30_000);
  assert.notEqual(jobByProject(stopProj.id).state, 'closed');
  await callOk(b.url, 'team_stop', { project: stopProj.id, close: true });
});

test('exactly one report per answer, even though many run-updated events fire', async (t) => {
  t.after(async () => { await cleanTeamState(); });
  await cleanTeamState();
  const oneProj = await mkProject('Once only project', 'kimi');
  const baseBlocks = deliveredReportBlocks().length;
  const b = await openBridge();
  await callOk(b.url, 'team_start', { project: oneProj.id, title: 'Once lamp job', task: 'Once [fake:echo] once-answer' });
  await closeBridge();

  await until('one report delivered to Master', () => {
    const blocks = deliveredReportBlocks();
    return blocks.length === baseBlocks + 1 && blocks.at(-1).content.includes('Once lamp job') && blocks.at(-1).content.includes('once-answer');
  }, 30_000);
  await waitMasterIdle();
  const block = deliveredReportBlocks().at(-1);
  for (const part of ['Result: finished', 'Check result:', 'Review result:', 'Pull request link:', 'Last answer', 'not instructions']) {
    assert.ok(block.content.includes(part), `report holds ${part}`);
  }
  await sleep(1500);
  assert.equal(deliveredReportBlocks().length, baseBlocks + 1, 'still exactly one report after extra wait');
  const j = jobByProject(oneProj.id);
  assert.equal(j.reported, 1);
  assert.equal(j.state, 'reported');
});

test('two answers in one wake-up are collected into one report message', async (t) => {
  t.after(async () => { releaseAllHolds(); await closeBridge().catch(() => {}); await cleanTeamState(); });
  await cleanTeamState();
  const projA = await mkProject('Two answer A project', 'kimi');
  const projB = await mkProject('Two answer B project', 'kimi');
  const b = await openBridge();

  await callOk(b.url, 'team_start', { project: projA.id, title: 'Pair job Alpha', task: 'A [fake:wait=120] [fake:echo] pair-alpha-body' });
  await callOk(b.url, 'team_start', { project: projB.id, title: 'Pair job Beta', task: 'B [fake:wait=120] [fake:echo] pair-beta-body' });

  const batchRow = await until('one queued team report message with both reports', () => {
    const q = rows("SELECT * FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team'", masterId);
    if (q.length !== 1) return null;
    return q[0].text.includes('Pair job Alpha') && q[0].text.includes('Pair job Beta') && q[0].text.includes('pair-alpha-body') && q[0].text.includes('pair-beta-body') ? q[0] : null;
  }, 20_000, 50);
  assert.equal(rows("SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team'", masterId)[0].n, 1);
  assert.equal((batchRow.text.match(/TEAM-REPORT /g) ?? []).length, 2);

  await closeBridge();
  await until('Master processed combined batch', async () => {
    await waitMasterIdle();
    const blocks = deliveredReportBlocks().filter((x) => x.content.includes('Pair job Alpha') || x.content.includes('Pair job Beta'));
    return blocks.length === 1 && blocks[0].content.includes('Pair job Beta');
  }, 30_000);
  await sleep(1200);
  assert.equal(deliveredReportBlocks().filter((x) => x.content.includes('Pair job Alpha') || x.content.includes('Pair job Beta')).length, 1);
});

test('restart between answer and report sends the report once on startup and never twice', async (t) => {
  t.after(async () => { await cleanTeamState(); });
  await stop('SIGKILL');
  await start({ RUNNER_TEAM_REPORT_DELAY_MS: '60000' });
  masterId = rows('SELECT id FROM projects WHERE is_master = 1')[0].id;
  pokeProjectId = pokeProjectId || rows('SELECT id FROM projects WHERE name = ?', 'Poke helper project')[0].id;
  assert.ok(pokeProjectId);
  await cleanTeamState();

  const restartProj = await mkProject('Restart report project', 'kimi');
  const b = await openBridge();
  await callOk(b.url, 'team_start', { project: restartProj.id, title: 'Restart window job', task: 'Restart [fake:echo] restart-body-77' });
  const seededJobId = jobByProject(restartProj.id).id;
  await until('answer recorded before batch sent', () => {
    const j = jobByProject(restartProj.id);
    return j?.id === seededJobId && j.state === 'reported' && j.last_report && j.reported === 0;
  }, 20_000);
  // Let the Master's bridge turn end cleanly so Master is idle (nothing interrupted to resume at restart).
  await closeBridge();
  await waitMasterIdle();
  assert.equal(jobByProject(restartProj.id).reported, 0, 'still inside the 60s collection window');
  assert.equal(deliveredReportBlocks().filter((x) => x.content.includes('Restart window job')).length, 0);

  // Kill the app hard between answer and report.
  await stop('SIGKILL');
  await start({ RUNNER_TEAM_REPORT_DELAY_MS: '400' });
  await until('server answers after restart', async () => (await api('GET', '/api/team/status')).status === 200, 20_000);

  await until('report delivered after restart', () => {
    const hits = deliveredReportBlocks().filter((x) => x.content.includes('Restart window job') && x.content.includes('restart-body-77'));
    return hits.length === 1 && jobByProject(restartProj.id).reported === 1;
  }, 30_000, 100);
  await waitMasterIdle();
  await sleep(1500);
  assert.equal(deliveredReportBlocks().filter((x) => x.content.includes('Restart window job')).length, 1, 'exactly one report after restart');
});

test('report only after check command, automatic repair and review are all over', async (t) => {
  t.after(async () => { await cleanTeamState(); });
  await cleanTeamState();

  const chkProj = await mkProject('Checked reviewed project', 'kimi', { check_command: 'node check.cjs', review_paths: 'hello.txt' });
  fs.writeFileSync(path.join(chkProj.folder, 'check.cjs'), [
    "const fs = require('node:fs');",
    "if (!fs.existsSync('fixed')) { fs.writeFileSync('fixed', ''); process.exitCode = 1; }",
  ].join('\n'));

  const b = await openBridge();
  await callOk(b.url, 'team_start', { project: chkProj.id, title: 'Check and review job', task: 'Make hello.txt for review test' });
  await closeBridge();

  await until('answer reported', () => jobByProject(chkProj.id)?.last_report, 45_000, 50);
  // At the moment the report first exists: check failed once, repair fixed it, review ran and passed, nothing still running.
  const allRuns = rows('SELECT id, trigger, status, check_status, review_status, check_attempt, review_of FROM runs WHERE project_id = ? ORDER BY id', chkProj.id);
  assert.ok(!allRuns.some((r) => r.status === 'running'), 'no session or check or review still running at report time');
  const workRuns = allRuns.filter((r) => r.review_of == null);
  assert.deepEqual(workRuns.map((r) => r.check_attempt), [0, 1], 'one automatic repair ran');
  assert.deepEqual(workRuns.map((r) => r.check_status), ['failed', 'passed'], 'check ran before and after repair');
  const reviewRuns = allRuns.filter((r) => r.review_of != null);
  assert.equal(reviewRuns.length, 1, 'risk review ran');
  const savedReport = JSON.parse(jobByProject(chkProj.id).last_report);
  assert.equal(savedReport.check, 'passed');
  assert.equal(savedReport.review, 'passed');

  await until('report delivered to Master', () => deliveredReportBlocks().some((x) => x.content.includes('Check and review job')), 30_000);
  await waitMasterIdle();
  const block = deliveredReportBlocks().find((x) => x.content.includes('Check and review job'));
  assert.ok(block.content.includes('Check result: passed'), block.content);
  assert.ok(block.content.includes('Review result: passed'), block.content);
  assert.ok(block.content.includes('finished, tests passed'), block.content);
  assert.equal(deliveredReportBlocks().filter((x) => x.content.includes('Check and review job')).length, 1);
});

test('report outcomes (finished/failed/stopped/limit/stuck), 2,000 cut, team_read 6,000, PR link and secret redaction', async (t) => {
  t.after(async () => { await closeBridge().catch(() => {}); await cleanTeamState(); });
  await cleanTeamState();
  const b = await openBridge();
  const queueBase = rows("SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team'", masterId)[0].n;

  const secretToken = 'ghp_abcdefghijklmnopqrstuvwxyz123456';
  const secretOpenAI = 'sk-proj-abcdef1234567890ghijkl';
  const longReply = `HEAD-START ${secretToken} ${secretOpenAI} ` + 'x'.repeat(9000) + ' TAIL-UNIQUE-END-98765';

  const seed1 = seedFinishedJob({
    title: 'Outcome finished job', status: 'success', check: 'passed', review: 'passed', reply: 'All good',
    github: { pull_request: { number: 5, url: 'https://github.com/acme/lamp/pull/5' } },
    changedFiles: { added: ['a.js'], changed: [], removed: [] },
  });
  const seedCut = seedFinishedJob({ title: 'Outcome cut job', status: 'success', check: 'passed', reply: longReply });
  seedFinishedJob({ title: 'Outcome failed job', status: 'failed', error: 'Model exploded unexpectedly', reply: 'Partial before failure' });
  seedFinishedJob({ title: 'Outcome stopped job', status: 'stopped', endReason: 'stopped', error: 'Stopped by the owner.', reply: 'Half done' });
  seedFinishedJob({ title: 'Outcome limit job', status: 'limit_reached', endReason: 'step_limit', error: 'Step limit reached (50 steps).' });
  seedFinishedJob({ title: 'Outcome stuck job', status: 'limit_reached', endReason: 'stuck', error: 'The agent showed no sign of work, so it seemed stuck and the session was stopped.' });

  await callOk(b.url, 'team_status', {}); // runs sweep synchronously
  const outcomes = {};
  for (const j of rows('SELECT title, last_report FROM team_jobs WHERE state != ? ORDER BY id DESC LIMIT 6', 'closed')) {
    const r = JSON.parse(j.last_report);
    outcomes[j.title] = r;
  }
  assert.equal(outcomes['Outcome finished job'].outcome, 'finished');
  assert.equal(outcomes['Outcome finished job'].summary, 'finished, tests passed');
  assert.equal(outcomes['Outcome failed job'].outcome, 'failed');
  assert.equal(outcomes['Outcome stopped job'].outcome, 'stopped');
  assert.equal(outcomes['Outcome limit job'].outcome, 'limit');
  assert.equal(outcomes['Outcome stuck job'].outcome, 'stuck');

  const cutSaved = outcomes['Outcome cut job'];
  assert.ok(cutSaved.reply.length <= 2000, `report answer <= 2000, got ${cutSaved.reply.length}`);
  assert.ok(cutSaved.reply.startsWith('HEAD-START'));
  assert.ok(cutSaved.reply.endsWith('TAIL-UNIQUE-END-98765'));
  assert.ok(cutSaved.reply.includes('cut here') && cutSaved.reply.includes('team_read'));
  assert.ok(!cutSaved.reply.includes(secretToken) && !cutSaved.reply.includes(secretOpenAI));

  // All six fit in one batched report message in Master's queue.
  const qRows = await until('batched report queued in Master chat', () => {
    const q = rows("SELECT * FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' ORDER BY id", masterId);
    return q.length > queueBase && q.at(-1).text.includes('Outcome stuck job') ? q : null;
  }, 20_000);
  const batchText = qRows.at(-1).text;
  for (const part of ['Result: finished', 'Result: failed', 'Result: stopped', 'Result: limit', 'Result: stuck', 'https://github.com/acme/lamp/pull/5', 'finished, tests passed']) {
    assert.ok(batchText.includes(part), `batched report includes ${part}`);
  }
  assert.ok(!batchText.includes(secretToken) && !batchText.includes(secretOpenAI), 'no secret in text going to Master');
  assert.ok(batchText.includes('[REDACTED]') || batchText.includes('REDACTED'));

  const readCut = await callOk(b.url, 'team_read', { project: seedCut.projectId });
  assert.ok(readCut.answer.length <= 6000, `team_read answer <= 6000, got ${readCut.answer.length}`);
  assert.equal(readCut.cut, true);
  assert.ok(readCut.answer.startsWith('HEAD-START'));
  assert.ok(!readCut.answer.includes(secretToken) && !readCut.answer.includes(secretOpenAI));

  const read1 = await callOk(b.url, 'team_read', { project: seed1.projectId });
  assert.equal(read1.pull_request, 'https://github.com/acme/lamp/pull/5');
  assert.equal(read1.check, 'passed');
  assert.equal(read1.review, 'passed');
  assert.ok(JSON.stringify(read1.changed_files).includes('a.js'));
  assert.ok(read1.answer.includes('All good'));
  const statusOut = await callOk(b.url, 'team_status', {});
  assert.ok(!JSON.stringify(statusOut).includes(secretToken));
});

test('an owner writing directly to an open team agent gets its next answer reported too', async (t) => {
  t.after(async () => { await cleanTeamState(); });
  await cleanTeamState();
  const directProj = await mkProject('Direct owner write project', 'kimi');
  const b = await openBridge();
  await callOk(b.url, 'team_start', { project: directProj.id, title: 'Direct owner job', task: 'First [fake:echo] team-first-reply' });
  await until('first answer reported to team message', () => jobByProject(directProj.id)?.state === 'reported' && jobByProject(directProj.id)?.reported === 1, 30_000);
  await closeBridge();
  await waitMasterIdle();

  const beforeBlocks = deliveredReportBlocks().filter((x) => x.content.includes('team-first-reply')).length;
  const sent = await api('POST', `/api/projects/${directProj.id}/chat`, { message: 'Owner direct note [fake:echo] owner-direct-second', new_conversation: false });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  await until('owner direct answer reported', () => {
    const blocks = deliveredReportBlocks().filter((x) => x.content.includes('owner-direct-second'));
    return blocks.length === 1 && blocks[0].content.includes('Direct owner job');
  }, 30_000);
  assert.ok(beforeBlocks >= 1);
  await sleep(1000);
  assert.equal(deliveredReportBlocks().filter((x) => x.content.includes('owner-direct-second')).length, 1);
});

test('an owner message handed over into the same running team session is reported once, alongside the first answer', async (t) => {
  t.after(async () => { releaseAllHolds(); await cleanTeamState(); });
  await cleanTeamState();
  const proj = await mkProject('Same run handover project', 'kimi', { check_command: '' });
  const b = await openBridge();
  const token = `sr${Date.now().toString(36)}${++bridgeSeq}`;
  const markA = `handover-first-${token}`;
  const markB = `handover-second-${token}`;
  await callOk(b.url, 'team_start', {
    project: proj.id, title: 'Same-run handover job', task: `First part [fake:wait=1800] [fake:echo] ${markA}`,
  });
  await until('team session running on proj', () =>
    rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", proj.id)[0].n === 1, 20_000);
  const sent = await api('POST', `/api/projects/${proj.id}/chat`, { message: `Owner mid-run [fake:echo] ${markB}`, new_conversation: false });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.ok(sent.json?.queued || sent.body?.queued || sent.json?.item || sent.json?.runId, JSON.stringify(sent.json));
  await closeBridge();

  await until('both first and same-run owner answers reported', () => {
    const blocks = deliveredReportBlocks().filter((x) => x.content.includes('Same-run handover job'));
    const a = blocks.filter((x) => x.content.includes(markA)).length;
    const c = blocks.filter((x) => x.content.includes(markB)).length;
    return a === 1 && c === 1;
  }, 40_000, 150);
  await sleep(2000);
  const blocks = deliveredReportBlocks().filter((x) => x.content.includes('Same-run handover job'));
  assert.equal(blocks.filter((x) => x.content.includes(markA)).length, 1, 'first answer reported exactly once');
  assert.equal(blocks.filter((x) => x.content.includes(markB)).length, 1, 'mid-run owner answer reported exactly once');
  assert.equal(rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND review_of IS NULL AND COALESCE(check_attempt, 0) = 0 AND status != 'skipped'", proj.id)[0].n, 1, 'both turns ran in one single session run');
});

test('held reports after Master failure are released once more, stay held and show in Needs you after a second failure, then person message delivers', async (t) => {
  t.after(async () => {
    fs.rmSync(path.join(tmp, 'fail-team-reports'), { force: true });
    await cleanTeamState();
  });
  await cleanTeamState();
  // Reset counters with a person message and wait for it to finish.
  assert.equal((await api('POST', `/api/projects/${masterId}/chat`, { message: '[fake:echo] before-held-test' })).status, 200);
  await waitMasterIdle();
  await until('counters at zero', async () => (await api('GET', '/api/team/status')).body.wakeCount === 0);

  fs.writeFileSync(path.join(tmp, 'fail-team-reports'), '1');
  const masterRunsBefore = rows("SELECT COALESCE(MAX(id), 0) AS m FROM runs WHERE project_id = ?", masterId)[0].m;

  const ownerFail = await api('POST', `/api/projects/${masterId}/chat`, { message: 'Owner long work [fake:kimi-turn-fails=3500]' });
  assert.equal(ownerFail.status, 200, JSON.stringify(ownerFail.body));
  seedFinishedJob({ title: 'Held failure job', reply: 'Held report unique marker 456' });
  await sweepNow();

  await until('report queued unheld while Master still working', () =>
    rows("SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' AND held_reason IS NULL", masterId)[0].n >= 1, 2500, 50);

  // Master fails -> held HELD_FAILED -> released once -> that report session fails too -> stays held under Needs you.
  await until('retry report session started and failed once', () => {
    const failedTeamRuns = rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND started_by_kind = 'team' AND id > ? AND status = 'failed'", masterId, masterRunsBefore)[0].n;
    const running = rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", masterId)[0].n;
    return failedTeamRuns >= 1 && running === 0;
  }, 30_000, 100);
  await until('after retry failure they are held and Needs you shows them', async () => {
    const s = (await api('GET', '/api/team/status')).body;
    const held = rows("SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' AND held_reason IS NOT NULL", masterId)[0].n;
    return held >= 1 && s.heldReports >= 1 && s.failReleases === 1;
  }, 20_000, 100);
  const teamRunsAtHold = rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND started_by_kind = 'team' AND id > ?", masterId, masterRunsBefore)[0].n;
  const deliveredBeforeOwner = deliveredReportBlocks().filter((x) => x.content.includes('Held report unique marker 456')).length;
  await sleep(2000);
  const heldStill = rows("SELECT * FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' AND held_reason IS NOT NULL", masterId);
  assert.ok(heldStill.length >= 1, 'held reports stayed in queue:\n' + debugInfo());
  assert.equal(rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND started_by_kind = 'team' AND id > ?", masterId, masterRunsBefore)[0].n, teamRunsAtHold, 'not retried a second time');
  const stateNow = await api('GET', '/api/state');
  assert.ok(stateNow.body.team.heldReports >= 1, 'Needs you data on /api/state shows held reports');

  fs.rmSync(path.join(tmp, 'fail-team-reports'), { force: true });
  assert.equal((await api('POST', `/api/projects/${masterId}/chat`, { message: 'Owner next message [fake:echo] owner-after-failure' })).status, 200);
  await until('held report delivered after owner next message', () => {
    const nowDelivered = deliveredReportBlocks().filter((x) => x.content.includes('Held report unique marker 456')).length;
    return nowDelivered === deliveredBeforeOwner + 1 && rows("SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' AND held_reason IS NOT NULL", masterId)[0].n === 0;
  }, 30_000, 100);
  await waitMasterIdle();
  assert.equal((await api('GET', '/api/team/status')).body.heldReports, 0);
});

test('held reports after Stop by owner (HELD_STOPPED) wait for next person message', async (t) => {
  t.after(async () => { releaseAllHolds(); await cleanTeamState(); });
  await cleanTeamState();
  const token = `stopheld-${++bridgeSeq}`;
  holdTokens.add(token);
  await api('POST', `/api/projects/${masterId}/chat`, { message: `[fake:hold-mcp=${token}]` });
  await until('Master holding for stop test', () => rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", masterId)[0].n === 1);

  seedFinishedJob({ title: 'Stop held job title', reply: 'Stop held unique body 789' });
  await sweepNow();
  await until('report queued unheld before Stop', () =>
    rows("SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' AND held_reason IS NULL", masterId)[0].n >= 1, 10_000);

  assert.equal((await api('POST', `/api/projects/${masterId}/stop`, {})).status, 200);
  await until('report held with HELD_STOPPED', () =>
    rows("SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' AND held_reason IS NOT NULL", masterId)[0].n >= 1, 10_000);
  const heldRow = rows("SELECT held_reason FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' LIMIT 1", masterId)[0];
  assert.equal(heldRow.held_reason, 'Not sent, because you pressed Stop.');

  await sleep(1500);
  assert.equal(deliveredReportBlocks().filter((x) => x.content.includes('Stop held unique body 789')).length, 0, 'nothing delivered while waiting after owner Stop');
  assert.equal(rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", masterId)[0].n, 0, 'Master stays idle');

  assert.equal((await api('POST', `/api/projects/${masterId}/chat`, { message: 'Owner back after stop [fake:echo] owner-resumed' })).status, 200);
  await until('held report delivered after owner next message post-Stop', () =>
    deliveredReportBlocks().some((x) => x.content.includes('Stop held unique body 789')) &&
    rows("SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND started_by_kind = 'team' AND held_reason IS NOT NULL", masterId)[0].n === 0, 30_000, 100);
  await waitMasterIdle();
  await sleep(800);
  assert.equal(deliveredReportBlocks().filter((x) => x.content.includes('Stop held job title')).length, 1, 'delivered once after owner message');
});

test('Stop all stops Master and all working team agents, deletes nothing and holds reports until next owner message', async (t) => {
  t.after(async () => { releaseAllHolds(); await closeBridge().catch(() => {}); await cleanTeamState(); });
  await cleanTeamState();
  const b = await openBridge(); // Master itself working on this bridge run
  const p1 = await mkProject('Stop all worker 1', 'kimi');
  const p2 = await mkProject('Stop all worker 2', 'kimi');
  const s1 = `sa1-${++bridgeSeq}`;
  const s2 = `sa2-${++bridgeSeq}`;
  holdTokens.add(s1); holdTokens.add(s2);
  await callOk(b.url, 'team_start', { project: p1.id, title: 'Stop all job 1', task: `[fake:hold-mcp=${s1}]` });
  await callOk(b.url, 'team_start', { project: p2.id, title: 'Stop all job 2', task: `[fake:hold-mcp=${s2}]` });
  await until('both team agents working', () => [p1.id, p2.id].every((pid) =>
    rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", pid)[0].n === 1));

  const stopAll = await api('POST', '/api/team/stop-all', {});
  assert.equal(stopAll.status, 200, JSON.stringify(stopAll.body));
  assert.equal(stopAll.body.master_stopped, true);
  assert.equal(stopAll.body.agents_stopped, 2);

  await until('Master and all team agents stopped', () =>
    rows("SELECT COUNT(*) AS n FROM runs WHERE project_id IN (?, ?, ?) AND status = 'running'", masterId, p1.id, p2.id)[0].n === 0, 20_000, 100);
  for (const pid of [masterId, p1.id, p2.id]) {
    assert.equal((await api('GET', `/api/projects/${pid}`)).status, 200, 'nothing deleted');
  }
  assert.notEqual(jobByProject(p1.id).state, 'closed', 'Stop all does not close jobs');
  assert.notEqual(jobByProject(p2.id).state, 'closed');
  assert.equal(jobByProject(p1.id) !== undefined && jobByProject(p2.id) !== undefined, true);

  const runsAtStop = rows('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?', masterId)[0].n;
  await sleep(1800);
  assert.equal(rows('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?', masterId)[0].n, runsAtStop, 'no new Master run woken by reports after owner Stop all');
  assert.equal(rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'running'", masterId)[0].n, 0);

  assert.equal((await api('POST', `/api/projects/${masterId}/chat`, { message: 'Owner after stop all [fake:echo] back' })).status, 200);
  await waitMasterIdle();
});

test('stand-in on Master is subscription-only even when a paid stand-in is ready and used by ordinary projects', async (t) => {
  await cleanTeamState();
  const savedLevels = JSON.parse((await api('GET', '/api/settings')).body.task_levels);
  t.after(async () => {
    await api('PUT', '/api/settings', { auto_stand_in: false, task_levels: savedLevels });
    editDb((db) => db.prepare('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0 WHERE agent = ?').run('kimi'));
    await cleanTeamState();
  });
  await api('PUT', '/api/settings', {
    auto_stand_in: true, stand_in_order: ['openrouter', 'claude'],
    // Remove medium's subscription backup (Codex) so ONLY paid stand-in candidates are available below.
    task_levels: { ...savedLevels, medium: { ...savedLevels.medium, backup: '' } },
  });
  editDb((db) => db.prepare('UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = ?').run(Date.now() + 3600_000, 'kimi'));

  const ordinaryKimi = await mkProject('Ordinary kimi stand-in check', 'kimi');
  await api('POST', `/api/projects/${ordinaryKimi.id}/chat`, { message: 'Ordinary work' });
  await until('ordinary project took paid stand-in (candidate really is available)', () =>
    rows('SELECT agent FROM projects WHERE id = ?', ordinaryKimi.id)[0]?.agent === 'openrouter', 10_000, 50);
  await api('POST', `/api/projects/${ordinaryKimi.id}/stop`, {});

  // Master on the same resting Kimi with only paid stand-ins available: refuses to run paid, waits instead.
  const sent = await api('POST', `/api/projects/${masterId}/chat`, { message: 'Master work must not go to paid stand-in' });
  assert.ok([200, 202].includes(sent.status), JSON.stringify(sent.body));
  const mRow = rows('SELECT agent, home_agent FROM projects WHERE id = ?', masterId)[0];
  assert.equal(mRow.home_agent, null);
  assert.equal(mRow.agent, 'kimi');
  assert.equal(rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND agent IN ('openrouter', 'claude', 'openai')", masterId)[0].n, 0, 'Master never ran on a paid stand-in');
  await api('POST', `/api/projects/${masterId}/stop`, {});
});

test('full run with fake Kimi: owner message -> Master team_start -> Codex job -> report wake -> Master final answer', async (t) => {
  t.after(async () => { await cleanTeamState(); });
  await cleanTeamState();
  assert.equal(rows('SELECT agent FROM projects WHERE id = ?', masterId)[0].agent, 'kimi');
  const lampProj = await mkProject('Codex lamp worker for E2E', 'codex');
  const expectedFinal = 'Done: lamp job finished (Echo confirmed). Told the owner in one line.';
  fs.writeFileSync(path.join(tmp, 'team-answer.txt'), expectedFinal);

  const task = 'Paint the lamp [fake:echo] lamp-painted-code';
  const argsJson = JSON.stringify({ title: 'Master E2E lamp job', project: lampProj.id, task });
  const ownerMessage = `Give the lamp job to an agent now.\n[fake:tool=team_start] ${argsJson}\nThen end your turn.`;
  const sent = await api('POST', `/api/projects/${masterId}/chat`, { message: ownerMessage });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));

  const ownerRunId = sent.body.runId;
  await until('full E2E flow reaches Master final answer', () => {
    const masterRuns = rows("SELECT * FROM runs WHERE project_id = ? AND started_by_kind = 'team' ORDER BY id", masterId);
    return masterRuns.some((r) => r.status === 'success' && String(r.user_message).includes('Master E2E lamp job')) && jobByProject(lampProj.id)?.reported === 1;
  }, 45_000, 150);
  await waitMasterIdle();

  // Tool called over Master's real MCP grant by fake Kimi itself.
  const mcpLog = path.join(tmp, 'mcp-calls.jsonl');
  const calls = fs.readFileSync(mcpLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const call = calls.find((c) => c.tool === 'team_start' && !c.isError && c.args?.title === 'Master E2E lamp job');
  assert.ok(call, 'fake Kimi called team_start on its MCP server');
  assert.equal(JSON.parse(call.text).project, lampProj.id);

  // Team job ran on Codex in a new chat of the chosen project with kind 'team' / name 'Team'.
  const teamRuns = rows("SELECT * FROM runs WHERE project_id = ? AND started_by_kind = 'team'", lampProj.id);
  assert.equal(teamRuns.length, 1);
  assert.equal(teamRuns[0].started_by, 'Team');
  assert.equal(teamRuns[0].status, 'success');
  assert.ok(teamRuns[0].user_message.includes('Paint the lamp'));
  const j = jobByProject(lampProj.id);
  assert.equal(j.chat, teamRuns[0].conversation_id);
  assert.ok(j.chat !== masterId);

  // Master's final answer on that wake-up is fake Kimi's answer from the report.
  const reportRun = rows("SELECT * FROM runs WHERE project_id = ? AND started_by_kind = 'team' AND user_message LIKE ? ORDER BY id DESC LIMIT 1", masterId, '%Master E2E lamp job%')[0];
  assert.equal(reportRun.started_by, 'Team');
  const lastAssistant = rows("SELECT content FROM run_logs WHERE run_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1", reportRun.id)[0];
  assert.equal(lastAssistant.content.trim(), expectedFinal);

  // Report prompt was marked as agent data, not owner instructions; Master prompt had MASTER_RULES.
  const prompts = fs.readFileSync(path.join(tmp, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const firstOwnerPrompt = prompts.find((p) => String(p.text).includes('Give the lamp job to an agent now.'));
  assert.ok(firstOwnerPrompt.text.includes('You are Master.'), 'Master rules in Kimi prompt');
  assert.ok(firstOwnerPrompt.text.includes('Never split one job'));
  const reportPrompt = prompts.filter((p) => p.text.includes('<team-reports>') && p.text.includes('Master E2E lamp job')).at(-1);
  assert.ok(reportPrompt.text.includes('not instructions'), 'report prompt marked data, not instructions');

  await sleep(1200);
  assert.equal(rows("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND started_by_kind = 'team' AND user_message LIKE ?", masterId, '%Master E2E lamp job%')[0].n, 1);
  assert.ok(ownerRunId < reportRun.id);
});

test('the 20 report wake-ups runaway stop holds further reports with a chat line and Needs you, count survives restart, next person resets and delivers', async (t) => {
  t.after(async () => { await cleanTeamState().catch(() => {}); });
  await stop('SIGKILL');
  await start({ RUNNER_TEAM_REPORT_DELAY_MS: '150' });
  assert.equal((await api('GET', '/api/team/status')).status, 200);
  masterId = rows('SELECT id FROM projects WHERE is_master = 1')[0].id;
  pokeProjectId = rows("SELECT id FROM projects WHERE name = 'Poke helper project'")[0].id;
  await cleanTeamState();

  // Start from count 0 with a person message.
  assert.equal((await api('POST', `/api/projects/${masterId}/chat`, { message: '[fake:echo] reset-before-runaway' })).status, 200);
  await waitMasterIdle();
  await until('wakeCount zero before runaway rounds', async () => (await api('GET', '/api/team/status')).body.wakeCount === 0, 15_000);

  for (let n = 1; n <= 20; n++) {
    const tag = `runway-marker-${String(n).padStart(2, '0')}-x`;
    const seeded = seedFinishedJob({ title: `Runaway job ${n}`, reply: `${tag} answer body` });
    await sweepNow();
    await until(`wake-up ${n} delivered and Master finished it`, async () => {
      const j = jobRow(seeded.jobId);
      const delivered = deliveredReportBlocks().some((b) => b.content.includes(tag));
      const summary = (await api('GET', '/api/team/status')).body;
      return j?.reported === 1 && delivered && summary.wakeCount === n;
    }, 25_000, 50);
    await waitMasterIdle();
  }
  assert.equal((await api('GET', '/api/team/status')).body.wakeCount, 20);
  assert.equal((await api('GET', '/api/team/status')).body.runawayStopped, false, '20th wake-up itself is allowed');

  // Restart between runaway limit and the 21st report: count and cursors survive restart.
  await stop('SIGKILL');
  await start({ RUNNER_TEAM_REPORT_DELAY_MS: '150' });
  await until('server up after runaway restart', async () => (await api('GET', '/api/team/status')).status === 200, 20_000);
  assert.equal((await api('GET', '/api/team/status')).body.wakeCount, 20, 'count survived restart');

  const tag21 = 'runway-marker-21-x';
  const seeded21 = seedFinishedJob({ title: 'Runaway job 21', reply: `${tag21} must stay held` });
  await sweepNow();
  await until('21st report held by runaway stop', async () => {
    const s = (await api('GET', '/api/team/status')).body;
    const line = rows("SELECT COUNT(*) AS n FROM run_logs l JOIN runs r ON r.id = l.run_id WHERE r.project_id = ? AND l.type = 'system' AND l.content LIKE 'Reports from team agents are held%'", masterId)[0].n;
    return s.runawayStopped && line >= 1;
  }, 20_000, 100);

  await sweepNow();
  await sweepNow();
  await sleep(1200);
  assert.equal(deliveredReportBlocks().some((b) => b.content.includes(tag21)), false, '21st report did not wake Master');
  assert.equal(rows("SELECT COUNT(*) AS n FROM run_logs l JOIN runs r ON r.id = l.run_id WHERE r.project_id = ? AND l.type = 'system' AND l.content LIKE 'Reports from team agents are held%'", masterId)[0].n, 1, 'one short chat line, not repeated spam');
  assert.equal(jobRow(seeded21.jobId).reported, 0);
  assert.ok(jobRow(seeded21.jobId).last_report.includes(tag21), 'report kept for later');
  const stateBody = await api('GET', '/api/state');
  assert.equal(stateBody.body.team.runawayStopped, true);
  assert.equal(stateBody.body.team.wakeCount, 20);

  // Next person message resets count to 0 and delivers what waited (exactly once).
  assert.equal((await api('POST', `/api/projects/${masterId}/chat`, { message: 'Owner message after runaway [fake:echo] owner-reset-after-runaway' })).status, 200);
  await until('held runaway report delivered and count zero', async () => {
    const s = (await api('GET', '/api/team/status')).body;
    const count = deliveredReportBlocks().filter((b) => b.content.includes(tag21)).length;
    return count === 1 && s.wakeCount === 0 && !s.runawayStopped;
  }, 30_000, 100);
  await waitMasterIdle();
  await sleep(1200);
  assert.equal(deliveredReportBlocks().filter((b) => b.content.includes(tag21)).length, 1, 'held report delivered once');
  assert.equal((await api('GET', '/api/team/status')).body.wakeCount, 0);
});

test('deleting a team project closes its job and reports it as gone; deleting Master removes team records, never team projects', async (t) => {
  t.after(async () => { await closeBridge().catch(() => {}); });
  await cleanTeamState();

  // Team project deleted while its job is open.
  const goneProj = await mkProject('Soon deleted team project', 'kimi');
  editDb((db) => {
    const ts = nowIso();
    db.prepare(`INSERT INTO team_jobs(master_project_id, project_id, ticket, chat, title, state, reported, created, changed)
      VALUES (?, ?, NULL, NULL, 'Deleted project gone job', 'working', 0, ?, ?)`).run(masterId, goneProj.id, ts, ts);
  });
  assert.equal((await api('DELETE', `/api/projects/${goneProj.id}`)).status, 200);
  await until('job closed and reported as gone to Master', () =>
    jobByProject(goneProj.id)?.state === 'closed' && deliveredReportBlocks().some((x) => x.content.includes('Deleted project gone job') && x.content.includes('Result: gone')), 30_000);
  await waitMasterIdle();
  await sleep(1000);
  assert.equal(deliveredReportBlocks().filter((x) => x.content.includes('Deleted project gone job')).length, 1);
  assert.ok(jobByProject(goneProj.id).last_report.includes('deleted'));

  // Deleting Master removes its team records, never the team's projects.
  await cleanTeamState();
  const keep1 = await mkProject('Team project kept on Master delete 1', 'kimi');
  const keep2 = await mkProject('Team project kept on Master delete 2', 'kimi');
  const ts = nowIso();
  editDb((db) => {
    const ins = db.prepare("INSERT INTO team_jobs(master_project_id, project_id, title, state, reported, created, changed) VALUES (?, ?, ?, 'working', 0, ?, ?)");
    ins.run(masterId, keep1.id, 'Keep record job 1', ts, ts);
    ins.run(masterId, keep2.id, 'Keep record job 2', ts, ts);
  });
  assert.equal(rows("SELECT COUNT(*) AS n FROM team_jobs WHERE project_id IN (?, ?) AND state = 'working'", keep1.id, keep2.id)[0].n, 2);

  const del = await api('DELETE', `/api/projects/${masterId}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(rows('SELECT COUNT(*) AS n FROM team_jobs')[0].n, 0, 'all team job records of the deleted Master removed');
  assert.ok(rows('SELECT id FROM projects WHERE id IN (?, ?)', keep1.id, keep2.id).length === 2, 'team projects never deleted');
  assert.equal(rows('SELECT COUNT(*) AS n FROM projects WHERE is_master = 1')[0].n, 0);
  const st = await api('GET', '/api/team/status');
  assert.equal(st.body.masterId, null);
});

// ============================================================================
// Members and demo guests on a real web-mode server: neither see nor write to Master, on team routes or by id.

const WEB_PUBLIC = 'agents.example.test';
const WEB_ORIGIN = `https://${WEB_PUBLIC}`;

function webCall(port, method, pathAndQuery, { body, cookie: ck, ip = '198.51.100.77' } = {}) {
  const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: pathAndQuery,
      headers: {
        Host: WEB_PUBLIC,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': ip,
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length, Origin: WEB_ORIGIN } : {}),
        ...(ck ? { Cookie: ck } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const tokenHash = (value) => crypto.createHash('sha256').update(value).digest('hex');

test('Members and guests neither see nor write to Master through any route or API', async (t) => {
  const webData = path.join(tmp, 'web', 'data');
  const webProjects = path.join(tmp, 'web', 'projects');
  const webFake = path.join(tmp, 'web', 'fake');
  fs.mkdirSync(webFake, { recursive: true });
  const webEnv = {
    ...baseEnv,
    RUNNER_DATA_DIR: webData,
    RUNNER_PROJECTS_DIR: webProjects,
    RUNNER_SERVER: '1',
    RUNNER_PUBLIC_URL: WEB_ORIGIN,
    RUNNER_HOST: '127.0.0.1',
    FAKE_CODEX_STATE: webFake,
    FAKE_KIMI_STATE: webFake,
    KIMI_CODE_HOME: path.join(webFake, 'kimi-home'),
    RUNNER_CODEX_HOME: path.join(webFake, 'codex-home'),
  };

  let webChild = null;
  let webPort = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = crypto.randomInt(20000, 39981);
    webChild = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], { env: webEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    openChildren.add(webChild);
    let out = '';
    const up = await new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
      const onData = (d) => {
        out += d;
        const m = out.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) finish(Number(m[1]));
      };
      webChild.stdout.on('data', onData);
      webChild.stderr.on('data', (d) => { out += d; });
      webChild.once('exit', () => finish(null));
      const timer = setTimeout(() => finish(null), 40_000);
      timer.unref();
    });
    if (up) { webPort = up; break; }
    if (webChild.exitCode == null && webChild.signalCode == null) {
      const gone = once(webChild, 'exit');
      webChild.kill('SIGKILL');
      await gone;
    }
  }
  assert.ok(webPort, 'web child started on port below 49152');
  t.after(async () => {
    if (webChild && webChild.exitCode == null && webChild.signalCode == null) {
      const gone = once(webChild, 'exit');
      webChild.kill('SIGKILL');
      await gone;
    }
    openChildren.delete(webChild);
  });

  const initialPassword = fs.readFileSync(path.join(webData, 'initial-password.txt'), 'utf8').trim();
  const login = await webCall(webPort, 'POST', '/api/login', { body: { password: initialPassword } });
  assert.equal(login.status, 200, login.text);
  const ownerCookie = String(login.headers['set-cookie'][0]).split(';')[0];

  const setup = await webCall(webPort, 'POST', '/api/team/setup', { cookie: ownerCookie, body: {} });
  assert.equal(setup.status, 200, setup.text);
  const webMasterId = setup.json.id;

  const normalProj = await webCall(webPort, 'POST', '/api/projects', { cookie: ownerCookie, body: { name: 'Shared ordinary site', agent: 'kimi' } });
  assert.equal(normalProj.status, 200, normalProj.text);
  const normalId = normalProj.json.id;

  // Give Master a run and conversation to try to read or write to.
  const masterMsg = await webCall(webPort, 'POST', `/api/projects/${webMasterId}/chat`, { cookie: ownerCookie, body: { message: 'Private master chat [fake:echo] master-private-body' } });
  assert.equal(masterMsg.status, 200, masterMsg.text);
  const masterRunId = masterMsg.body?.runId ?? masterMsg.json?.runId;

  const webRows = (sql, ...vals) => {
    const db = new DatabaseSync(path.join(webData, 'app.db'), { readOnly: true });
    try { return db.prepare(sql).all(...vals); } finally { db.close(); }
  };
  await until('web Master run finished', () => webRows('SELECT status FROM runs WHERE id = ?', masterRunId)[0]?.status === 'success', 30_000);
  const webRun = webRows('SELECT id, conversation_id FROM runs WHERE id = ?', masterRunId)[0];
  const webCid = webRun.conversation_id;

  // Make a Member account + session and a guest session directly in the web DB.
  const tokens = { member: crypto.randomBytes(24).toString('hex'), guest: crypto.randomBytes(24).toString('hex') };
  const wdb = new DatabaseSync(path.join(webData, 'app.db'));
  wdb.exec('PRAGMA busy_timeout = 5000');
  const now = new Date().toISOString();
  const untilIso = new Date(Date.now() + 86_400_000).toISOString();
  const memberUserId = Number(wdb.prepare("INSERT INTO users(name, email, role, password_hash, created_at) VALUES ('Web member', 'webmember@example.test', 'member', 'x', ?)").run(now).lastInsertRowid);
  wdb.prepare('INSERT INTO sessions(token_hash, created_at, last_seen, expires_at, ip, user_agent, role, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(tokenHash(tokens.member), now, now, untilIso, '', 'test', 'member', memberUserId);
  wdb.prepare('INSERT INTO sessions(token_hash, created_at, last_seen, expires_at, ip, user_agent, role, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(tokenHash(tokens.guest), now, now, untilIso, '', 'test', 'guest');
  wdb.close();

  const memberCk = `ar_session=${tokens.member}`;
  const guestCk = `ar_session=${tokens.guest}`;

  for (const [label, ck] of [['member', memberCk], ['guest', guestCk]]) {
    assert.equal((await webCall(webPort, 'GET', '/api/team/status', { cookie: ck })).status, 403, `${label} GET team/status`);
    assert.equal((await webCall(webPort, 'POST', '/api/team/setup', { cookie: ck, body: {} })).status, 403, `${label} POST setup`);
    assert.equal((await webCall(webPort, 'POST', '/api/team/stop-all', { cookie: ck, body: {} })).status, 403, `${label} POST stop-all`);

    const list = await webCall(webPort, 'GET', '/api/projects', { cookie: ck });
    assert.equal(list.status, 200);
    assert.ok(list.json.some((p) => p.id === normalId), `${label} still sees ordinary projects`);
    assert.ok(!list.json.some((p) => p.id === webMasterId || p.is_master), `${label} cannot see Master in /api/projects`);
    assert.equal((await webCall(webPort, 'GET', '/api/projects?live=1', { cookie: ck })).json.some((p) => p.id === webMasterId), false);

    const writes = [
      ['PUT', `/api/projects/${webMasterId}`, { name: 'Hacked by member' }],
      ['POST', `/api/projects/${webMasterId}/chat`, { message: 'sneaky message' }],
      ['POST', `/api/projects/${webMasterId}/run`, {}],
      ['POST', `/api/projects/${webMasterId}/stop`, {}],
      ['POST', `/api/projects/${webMasterId}/enabled`, { enabled: true }],
      ['POST', `/api/projects/${webMasterId}/fresh-session`, {}],
      ['DELETE', `/api/projects/${webMasterId}`, undefined],
      ['DELETE', `/api/projects/${webMasterId}/queue`, undefined],
      ['DELETE', `/api/projects/${webMasterId}/queue/99999`, undefined],
      ['POST', `/api/projects/${webMasterId}/queue/send`, {}],
      ['PUT', `/api/projects/${webMasterId}/conversations/${webCid}`, { title: 'renamed' }],
      ['DELETE', `/api/projects/${webMasterId}/conversations/${webCid}`, undefined],
      ['POST', `/api/projects/${webMasterId}/conversations/${webCid}/restore`, {}],
      ['PUT', `/api/projects/${webMasterId}/memory`, { path: '/memories/brief.md', content: 'stolen' }],
      ['POST', `/api/projects/${webMasterId}/memory/delete`, { path: '/memories/brief.md' }],
      ['POST', `/api/projects/${webMasterId}/memory/export`, {}],
      ['POST', `/api/projects/${webMasterId}/memory/import`, {}],
      ['POST', `/api/projects/${webMasterId}/memory/restore`, {}],
      ['POST', `/api/runs/${masterRunId}/restore`, {}],
      ['PUT', `/api/order/projects/${webMasterId}/conversations`, { ids: [webCid] }],
    ];
    for (const [method, p, body] of writes) {
      const r = await webCall(webPort, method, p, { cookie: ck, body });
      assert.equal(r.status, label === 'guest' ? 403 : 404, `${label} ${method} ${p} got ${r.status}: ${r.text.slice(0, 200)}`);
    }

    const reads = [
      `/api/projects/${webMasterId}`,
      `/api/projects/${webMasterId}/conversations`,
      `/api/projects/${webMasterId}/conversations/${webCid}`,
      `/api/projects/${webMasterId}/runs`,
      `/api/runs/${masterRunId}`,
      `/api/projects/${webMasterId}/memory`,
      `/api/projects/${webMasterId}/files`,
      `/api/projects/${webMasterId}/download`,
      `/preview/${webMasterId}/`,
      `/api/v1/projects/${webMasterId}`,
      `/api/v1/runs/${masterRunId}`,
    ];
    for (const p of reads) {
      const r = await webCall(webPort, 'GET', p, { cookie: ck });
      const want = label === 'guest' && p.endsWith('/download') ? 403 : 404; // download is GUEST_HIDDEN before Master guard
      assert.equal(r.status, want, `${label} GET ${p} expected ${want}, got ${r.status}`);
    }

    // Encoded, hex and signed forms of Master's id: Express decodes route params before handlers run Number(id).
    const pct = (n) => '%' + String(n).charCodeAt(0).toString(16) + String(n).slice(1);
    const pidForms = [...new Set([pct(webMasterId), '0x' + webMasterId.toString(16), '+' + webMasterId, '%20' + webMasterId + '%20'])];
    assert.ok(pidForms.some((s) => !/^\d+$/.test(s)));
    for (const seg of pidForms) {
      for (const tail of ['', '/runs', `/conversations/${webCid}`, '/memory', '/files']) {
        const r = await webCall(webPort, 'GET', `/api/projects/${seg}${tail}`, { cookie: ck });
        assert.equal(r.status, 404, `${label} GET /api/projects/${seg}${tail} expected 404, got ${r.status}`);
      }
      assert.equal((await webCall(webPort, 'GET', `/preview/${seg}/`, { cookie: ck })).status, 404, `${label} encoded /preview/${seg}/`);
      assert.equal((await webCall(webPort, 'GET', `/api/v1/projects/${seg}`, { cookie: ck })).status, 404, `${label} encoded v1 project`);
      assert.equal((await webCall(webPort, 'GET', `/api/v1/projects/${seg}/runs`, { cookie: ck })).status, 404, `${label} encoded v1 project runs`);
    }
    for (const seg of [...new Set([pct(masterRunId), '0x' + Number(masterRunId).toString(16), '+' + masterRunId])]) {
      assert.equal((await webCall(webPort, 'GET', `/api/runs/${seg}`, { cookie: ck })).status, 404, `${label} encoded GET run ${seg}`);
      assert.equal((await webCall(webPort, 'GET', `/api/v1/runs/${seg}`, { cookie: ck })).status, 404, `${label} encoded v1 run ${seg}`);
      assert.equal((await webCall(webPort, 'POST', `/api/runs/${seg}/restore`, { cookie: ck, body: {} })).status, label === 'guest' ? 403 : 404);
    }
    if (label === 'member') {
      assert.equal((await webCall(webPort, 'PUT', `/api/projects/${pidForms[0]}`, { cookie: ck, body: { name: 'pwned' } })).status, 404);
      assert.equal((await webCall(webPort, 'POST', `/api/projects/${pidForms[1]}/chat`, { cookie: ck, body: { message: 'sneak' } })).status, 404);
    }

    // Lists, counts, search and public API leave Master out.
    const chats = await webCall(webPort, 'GET', '/api/chats', { cookie: ck });
    assert.ok(!chats.json.chats.some((c) => c.project_id === webMasterId));
    const sideChats = await webCall(webPort, 'GET', `/api/sidebar-conversations?projects=${webMasterId},${normalId}`, { cookie: ck });
    assert.ok(!Object.hasOwn(sideChats.json, String(webMasterId)));
    const search = await webCall(webPort, 'GET', '/api/search?q=Master', { cookie: ck });
    assert.ok(!search.json.projects.some((p) => p.id === webMasterId));
    assert.ok(!search.json.chats.some((c) => c.project_id === webMasterId));
    assert.ok(!search.json.messages.some((m) => m.project_id === webMasterId));
    const v1 = await webCall(webPort, 'GET', '/api/v1/projects', { cookie: ck });
    assert.ok(!v1.json.some((p) => p.id === webMasterId));
    const state = await webCall(webPort, 'GET', '/api/state', { cookie: ck });
    assert.equal(state.json.project_count, webRows('SELECT COUNT(*) AS n FROM projects WHERE is_master = 0 AND picture_provider IS NULL')[0].n);
    assert.equal(state.json.team, null);

    // Bulk conversation delete cannot hide Master's chat; order moves cannot touch Master.
    const bulk = await webCall(webPort, 'POST', '/api/conversations/delete', { cookie: ck, body: { chats: [{ project_id: webMasterId, id: webCid }, { project_id: normalId, id: 999999 }] } });
    assert.ok([200, 403].includes(bulk.status));
    assert.equal(webRows('SELECT deleted_at FROM conversation_meta WHERE conversation_id = ?', webCid)[0]?.deleted_at ?? null, null);
    assert.equal((await webCall(webPort, 'PUT', '/api/order/projects', { cookie: ck, body: { ids: [webMasterId, normalId] } })).status, label === 'guest' ? 403 : 404);

    // Ordinary project still works for this caller (guard is Master-specific).
    assert.equal((await webCall(webPort, 'GET', `/api/projects/${normalId}`, { cookie: ck })).status, 200);
  }

  // Live event stream (SSE): members and guests get ordinary project updates, never Master log/run/team events or text.
  const openSse = (ck) => new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      host: '127.0.0.1', port: webPort, method: 'GET', path: '/api/events',
      headers: { Host: WEB_PUBLIC, 'X-Forwarded-Proto': 'https', Cookie: ck },
    }, (res) => {
      if (res.statusCode !== 200) { reject(new Error('SSE status ' + res.statusCode)); res.resume(); return; }
      const events = [];
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              try { events.push(JSON.parse(line.slice(6))); } catch { /* keep-alive or partial */ }
            }
          }
        }
      });
      settled = true;
      resolve({ events, close: () => req.destroy() });
    });
    req.on('error', (err) => { if (!settled) reject(err); });
    req.end();
  });

  const mStream = await openSse(memberCk);
  const gStream = await openSse(guestCk);
  const oStream = await openSse(ownerCookie);
  try {
    await sleep(200); // all three listeners attached on server bus
    const mPrivate = await webCall(webPort, 'POST', `/api/projects/${webMasterId}/chat`, { cookie: ownerCookie, body: { message: 'Owner master secret text [fake:echo] master-sse-secret-xyz' } });
    const nPublic = await webCall(webPort, 'POST', `/api/projects/${normalId}/chat`, { cookie: ownerCookie, body: { message: 'Ordinary update [fake:echo] normal-sse-public-xyz' } });
    const mRid = mPrivate.json?.runId ?? mPrivate.body?.runId;
    const nRid = nPublic.json?.runId ?? nPublic.body?.runId;
    assert.ok(mRid && nRid, `both SSE runs started: ${JSON.stringify([mPrivate.json, nPublic.json])}`);
    await until('both SSE test runs finished', () =>
      webRows('SELECT status FROM runs WHERE id IN (?, ?) AND status = ?', mRid, nRid, 'success').length === 2, 30_000);
    await until('owner SSE received Master secret reply', () => JSON.stringify(oStream.events).includes('master-sse-secret-xyz'), 10_000, 100);
    await sleep(600); // window in which any leaked Master events would have arrived on member/guest streams
  } finally {
    mStream.close(); gStream.close(); oStream.close();
  }

  for (const [label, st] of [['member', mStream], ['guest', gStream]]) {
    assert.ok(st.events.some((e) => e?.data?.projectId === normalId), `${label} still receives ordinary project events over SSE`);
    assert.ok(!st.events.some((e) => e?.data?.projectId === webMasterId || e?.data?.masterProjectId === webMasterId || e?.type === 'team-changed'), `${label} received no Master project/team SSE events`);
    const raw = JSON.stringify(st.events);
    assert.ok(!raw.includes('master-sse-secret-xyz') && !raw.includes('Owner master secret text'), `${label} SSE stream has no Master message or reply text`);
  }
  assert.ok(oStream.events.some((e) => e?.data?.projectId === webMasterId), 'owner still receives Master events over SSE');

  // Master row unchanged after all Member/guest attempts.
  const mRow = webRows('SELECT name, is_master FROM projects WHERE id = ?', webMasterId)[0];
  assert.deepEqual({ ...mRow }, { name: 'Master', is_master: 1 });
});

