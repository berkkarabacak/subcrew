// Real server restarts with the agents' stand-in CLI processes and Claude Code's MCP client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { desktopScriptAuth } from './fixtures/mcp-auth.mjs';
import { removeFolder } from './fixtures/remove-folder.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = (agent) => path.join(root, 'test', 'fixtures', `fake-${agent}.mjs`);
const continuation = 'The app restarted while you were working. Continue the task from where you stopped; check the files first.';
const chatNote = 'The app restarted during this run and continued automatically.';

async function until(check, description) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(50);
  }
  assert.fail(description);
}

async function request(base, route, body) {
  const response = await fetch(new URL(route, base), body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.ok(response.ok, JSON.stringify(json));
  return json;
}

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-restart-'));
  const data = path.join(dir, 'data');
  const agyHome = path.join(data, 'antigravity');
  fs.mkdirSync(path.join(agyHome, 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
  const children = [];
  const clients = [];
  let port = 27000 + Math.floor(Math.random() * 4000);
  let auth;
  let output = '';

  t.after(async () => {
    await Promise.all(clients.map((client) => client.close().catch(() => {})));
    for (const { child, exited } of children) {
      child.kill('SIGKILL');
      await exited;
    }
    removeFolder(dir);
  });

  const query = (sql, ...args) => {
    const db = new DatabaseSync(path.join(data, 'app.db'));
    try {
      return db.prepare(sql).all(...args);
    } finally {
      db.close();
    }
  };
  const runs = (id) => query('SELECT * FROM runs WHERE project_id = ? ORDER BY id', id);
  const logs = (id) => query('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq', id);

  async function start(extraEnv = {}) {
    const env = {
      ...process.env,
      RUNNER_DATA_DIR: data,
      RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
      RUNNER_SERVER: '',
      RUNNER_LAUNCHER: '1',
      RUNNER_NO_TRAY: '1',
      RUNNER_SHUTDOWN_GRACE_MS: '2000',
      RUNNER_KIMI_QUIET_MS: '800',
      RUNNER_ANTIGRAVITY_HOME: agyHome,
      RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, cli('agy')]),
      RUNNER_CLAUDE_CLI: cli('claude'),
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      ...extraEnv,
    };
    for (const agent of ['kimi', 'codex']) {
      env[`RUNNER_${agent.toUpperCase()}_COMMAND`] = JSON.stringify([process.execPath, cli(agent)]);
      env[`FAKE_${agent.toUpperCase()}_STATE`] = dir;
    }
    let child;
    let exited;
    let info;
    // Another test file's app can already run on the port: this app then says so and stops ("already running"), and it
    // starts again on another port.
    for (let attempt = 0; !info; attempt++) {
      output = '';
      child = spawn(process.execPath, [path.join(root, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      exited = new Promise((resolve) => child.once('exit', resolve));
      children.push({ child, exited });
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      const running = await until(() => {
        if (child.exitCode !== null) return 'stopped';
        try {
          const info = JSON.parse(fs.readFileSync(path.join(data, 'runtime.json'), 'utf8'));
          if (info.pid === child.pid) return info;
        } catch {
          /* server is starting */
        }
      }, 'The server did not start');
      if (running !== 'stopped') info = running;
      else {
        assert.ok(attempt < 2 && output.includes('already running'), output);
        port = 27000 + Math.floor(Math.random() * 4000);
      }
    }
    port = info.port;
    const base = `http://127.0.0.1:${port}`;
    auth ??= await desktopScriptAuth(base);
    const client = new Client({ name: 'restart-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', base), { requestInit: { headers: auth } }));
    return {
      request: (route, body) => request(base, route, body),
      async tool(name, args) {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 35_000 });
        const content = result.content[0].text;
        assert.ok(!result.isError, `${name}: ${content}\n${output}`);
        return JSON.parse(content);
      },
      async waitStream(ticket) {
        const response = await fetch(new URL('/api/mcp', base), {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'wait_for_reply', arguments: { ticket, wait_seconds: 30 }, _meta: { progressToken: 'restart-test' } },
          }),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /text\/event-stream/);
        return response.body.getReader();
      },
      async stop(signal) {
        if (signal && process.platform !== 'win32') {
          child.kill(signal);
          assert.equal(await exited, 0, output);
        } else {
          // Windows' child.kill terminates the process. The restart endpoint calls the same graceful shutdown.
          await request(base, '/api/restart', {});
          assert.equal(await exited, 75, output);
        }
      },
      async crash() {
        child.kill('SIGKILL');
        await exited;
      },
    };
  }

  return { start, query, runs, logs, data, folder: (agent) => path.join(dir, agent), output: () => output };
}

async function project(server, app, agent) {
  return (await server.request('/api/projects', { name: agent, agent, folder: app.folder(agent) })).id;
}

test('startup leaves an old Gemini schedule off and does not resume its interrupted run', async (t) => {
  const reason = 'Gemini was removed from the app. Make a new project with Antigravity, which uses your Google AI plan.';
  const app = harness(t);
  const before = await app.start();
  const id = await project(before, app, 'kimi');
  await before.stop();
  app.query("UPDATE projects SET agent = 'gemini', enabled = 1, schedule = ? WHERE id = ?", JSON.stringify({ type: 'cron', expr: '* * * * *' }), id);
  app.query("UPDATE settings SET value = ? WHERE key = 'heartbeat'", new Date(Date.now() - 10 * 60_000).toISOString());
  app.query("INSERT INTO runs (project_id, trigger, started_at, status, agent) VALUES (?, 'schedule', ?, 'interrupted', 'gemini')", id, new Date().toISOString());

  const after = await app.start();
  const saved = await after.request(`/api/projects/${id}`);
  assert.equal(saved.enabled, false);
  assert.equal(saved.next_run, null);
  assert.equal(saved.run_blocked_reason, reason);
  assert.ok(app.output().includes(reason));
  assert.deepEqual(app.runs(id).map((run) => [run.status, run.error]), [['failed', reason]]);
});

test('shutdown records interrupted CLI sessions, then restores the same chats, queued turns and MCP tickets', { timeout: 85_000 }, async (t) => {
  const app = harness(t);
  const before = await app.start();
  app.query("INSERT INTO settings (key, value) VALUES ('api_key', 'fixture-only') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const agents = ['kimi', 'codex', 'claude', 'antigravity'];
  const ids = await Promise.all(agents.map((agent) => project(before, app, agent)));
  const [kimi, codex] = ids;
  for (const id of ids) await before.tool('set_limits', { project: id, review_paths: '' });
  const send = (id, message) => before.tool('send_message', { project: id, message, wait_seconds: 0 });
  const first = await send(kimi, '[fake:wait=2000] [fake:echo] first');
  const delivered = await send(kimi, '[fake:hang] second');
  const waiting = [await send(kimi, '[fake:echo] third'), await send(kimi, '[fake:echo] fourth')];
  const others = await Promise.all(ids.slice(1).map((id) => send(id, '[fake:hang] work in progress')));
  assert.equal(delivered.status, 'queued');
  assert.deepEqual(waiting.map((ticket) => ticket.status), ['queued', 'queued']);

  await until(() => ids.every((id) => app.runs(id)[0]?.session_id), `Agent sessions did not start\n${app.output()}`);
  const original = ids.map((id) => app.runs(id)[0]);
  // The second Kimi message has left the queue and is already working when we cut the connection.
  await until(() => app.logs(original[0].id).some((log) => log.type === 'user' && log.content === '[fake:hang] second'), 'Queued message was not delivered');
  const reader = await before.waitStream(others[0].ticket);
  const frame = await reader.read();
  assert.match(Buffer.from(frame.value).toString(), /notifications\/progress/);
  const cut = assert.rejects(async () => {
    while (!(await reader.read()).done) { /* read until the connection is cut */ }
  });
  await Promise.all([before.stop('SIGTERM'), cut]);

  for (const id of ids) {
    const [run] = app.runs(id);
    assert.equal(run.status, 'interrupted');
    assert.equal(run.error, 'Interrupted by restart.');
    assert.ok(run.session_id);
  }
  const queued = app.query('SELECT text, held_reason FROM chat_queue WHERE project_id = ? ORDER BY id', kimi);
  assert.deepEqual(queued.map((row) => [row.text, row.held_reason]), [['[fake:echo] third', null], ['[fake:echo] fourth', null]]);

  const after = await app.start();
  const wait = (ticket) => after.tool('wait_for_reply', { ticket, wait_seconds: 25 });
  const results = await Promise.all([first, delivered, ...waiting, ...others].map(({ ticket }) => wait(ticket)));
  assert.deepEqual(results.map((result) => result.status), Array(results.length).fill('done'));
  assert.match(results[0].reply, /first$/);
  assert.match(results[1].reply, /Continued after restart\.$/);
  assert.match(results[2].reply, /third$/);
  assert.match(results[3].reply, /fourth$/);
  for (const result of results.slice(4)) assert.equal(result.reply, 'Continued after restart.');
  assert.equal(results[4].session.id, app.runs(codex)[1].id);
  await until(() => ids.every((id) => app.runs(id)[1]?.status === 'success'), 'Resumed runs did not settle');
  for (const [index, id] of ids.entries()) {
    const [cutRun, resumed] = app.runs(id);
    assert.equal(cutRun.id, original[index].id);
    assert.equal(resumed.restart_from, cutRun.id);
    assert.equal(resumed.conversation_id, cutRun.conversation_id);
    assert.equal(resumed.session_id, original[index].session_id, `${agents[index]} should reuse its CLI session`);
    assert.equal(resumed.session_mode, 'resumed');
    const logs = app.logs(resumed.id);
    assert.ok(logs.some((log) => log.type === 'system' && log.content === chatNote));
    const prompt = logs.find((log) => log.type === 'prompt').content;
    assert.ok(prompt.startsWith(continuation));
    if (agents[index] === 'claude') assert.match(prompt, /Original request:\n\[fake:hang\] work in progress/);
  }
  const resumedKimiLogs = app.logs(app.runs(kimi)[1].id);
  assert.deepEqual(resumedKimiLogs.filter((log) => log.type === 'user').map((log) => log.content), ['[fake:echo] third', '[fake:echo] fourth']);
  assert.equal(app.query('SELECT id FROM chat_queue WHERE project_id = ?', kimi).length, 0);
  await after.stop();
});

test('a ticket reports failure after two automatic resumes, even when the shutdown grace period expires', { timeout: 60_000 }, async (t) => {
  const app = harness(t);
  const env = { FAKE_RESTART_WAIT: '1', RUNNER_SHUTDOWN_GRACE_MS: '300' };
  let server = await app.start(env);
  const id = await project(server, app, 'kimi');
  const { ticket } = await server.tool('send_message', { project: id, message: '[fake:hang-hard] never complete', wait_seconds: 0 });
  for (let attempt = 0; attempt < 3; attempt++) {
    await until(() => {
      const run = app.runs(id).at(-1);
      return run?.restart_count === attempt && app.logs(run.id).some((log) => log.type === 'tool');
    }, `Attempt ${attempt} did not start\n${app.output()}`);
    await server.stop('SIGINT');
    assert.equal(app.runs(id).at(-1).status, 'interrupted');
    server = await app.start(env);
  }
  const result = await server.tool('wait_for_reply', { ticket, wait_seconds: 0 });
  assert.equal(result.status, 'failed');
  assert.match(result.session.error, /two automatic resumes/);
  const runs = app.runs(id);
  assert.deepEqual(runs.map((run) => run.status), ['interrupted', 'interrupted', 'failed']);
  assert.equal(new Set(runs.map((run) => run.session_id)).size, 1);
  await server.stop();
});

test('after a forced exit, OpenRouter resumes with its saved history and the same ticket', { timeout: 60_000 }, async (t) => {
  const app = harness(t);
  fs.writeFileSync(path.join(app.data, 'openrouter.key'), 'fixture-only');
  const received = [];
  const fake = http.createServer(async (req, res) => {
    if (req.url.startsWith('/models?')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'fixture/restart', supported_parameters: ['tools'] }] }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    received.push(messages);
    const latest = messages.at(-1).content;
    res.setHeader('content-type', 'text/event-stream');
    res.write(': keep-alive\n\n');
    const restarting = latest.startsWith(continuation);
    if (!restarting && latest.includes('Hold this reply')) return;
    const content = restarting ? 'OpenRouter continued.' : 'OpenRouter remembered.';
    const event = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }], usage: { cost: 0 } };
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
  });
  t.after(() => {
    fake.close();
    fake.closeAllConnections();
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const env = { RUNNER_OPENROUTER_BASE_URL: `http://127.0.0.1:${fake.address().port}` };
  const before = await app.start(env);
  const id = await project(before, app, 'openrouter');
  const initial = await before.tool('send_message', { project: id, message: 'Remember this context', wait_seconds: 10 });
  assert.equal(initial.reply, 'OpenRouter remembered.');
  const { ticket } = await before.tool('send_message', { project: id, message: 'Hold this reply', wait_seconds: 0 });
  await until(() => received.length === 2, 'The in-flight OpenRouter request was not received');
  const cut = app.runs(id).at(-1);
  await before.crash();
  assert.equal(app.runs(id).at(-1).status, 'running');

  const after = await app.start(env);
  const result = await after.tool('wait_for_reply', { ticket, wait_seconds: 15 });
  assert.equal(result.reply, 'OpenRouter continued.');
  assert.ok(received[2].at(-1).content.startsWith(continuation));
  assert.ok(received[2].some((item) => item.content === 'OpenRouter remembered.'));
  assert.ok(received[2].slice(0, -1).some((item) => item.role === 'user' && item.content.includes('Hold this reply')));
  const [interrupted, resumed] = app.runs(id).slice(1);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(resumed.session_id, cut.session_id);
  assert.equal(resumed.conversation_id, cut.conversation_id);
  await after.stop();
});

async function checkedProject(server, name, script) {
  const project = await server.tool('create_project', {
    name, agent: 'kimi', brief: 'A project with automatic checks.', check_command: 'node check.cjs',
  });
  assert.equal(project.check_command, 'node check.cjs');
  const file = name => path.join(project.folder, name);
  fs.writeFileSync(file('check.cjs'), "const fs = require('node:fs');\n" + script);
  const send = async (message = 'Make a change') =>
    (await server.tool('send_message', { project: project.id, message, wait_seconds: 0 })).ticket;
  return { id: project.id, file, send };
}

test('project checks keep the session busy and MCP waits for the check before handing over another request', async t => {
  const app = harness(t);
  const server = await app.start();
  const { id, file, send } = await checkedProject(server, 'Check order', `
    fs.appendFileSync('starts', 'x');
    const timer = setInterval(() => { if (fs.existsSync('release')) clearInterval(timer); }, 40);
  `);
  const settings = () => server.tool('get_project', { project: id });
  assert.equal((await settings()).check_command, 'node check.cjs');
  const ticket = await send();
  await until(() => fs.existsSync(file('starts')), 'check did not start');
  const wait = (ticket, wait_seconds = 15) => server.tool('wait_for_reply', { ticket, wait_seconds });
  assert.equal((await wait(ticket, 0)).status, 'working');
  const second = await send('[fake:echo] No changes');
  assert.equal((await wait(second, 0)).status, 'queued');
  assert.equal(app.runs(id).length, 1);
  assert.equal(app.runs(id)[0].status, 'running');
  fs.writeFileSync(file('release'), '');
  const done = await wait(ticket);
  assert.equal(done.check, 'passed');
  assert.equal((await wait(second)).check, 'not_run');
  assert.equal(fs.readFileSync(file('starts'), 'utf8'), 'x');
  const [first, next] = app.runs(id);
  assert.equal(next.check_attempt, 0);
  assert.ok(first.check_ms > 0);
  assert.match(app.logs(first.id).find(l => l.type === 'prompt').content, /app runs .node check\.cjs. itself after you finish\. Run only the affected tests/);
  const step = app.query("SELECT * FROM run_steps WHERE kind = 'check' AND run_id = ?", first.id)[0];
  assert.equal(step.status, 'ok');
  assert.equal(step.is_test, 1);
  assert.equal(app.logs(first.id).filter(l => l.type === 'user').length, 1);

  await server.tool('set_limits', { project: id, check_command: 'missing-subcrew-command-9205' });
  const missing = await wait(await send());
  assert.equal(missing.check, 'not_run');
  assert.match(missing.check_note, /Could not run checks/);
  assert.equal(app.runs(id).length, 3);
  assert.equal((await server.tool('set_limits', { project: id, check_command: '' })).check_command, '');
  assert.equal((await settings()).check_command, '');
  assert.equal((await wait(await send())).check, 'not_run');
});

test('project checks send only redacted failure excerpts, up to two fixes per request in the same chat', async t => {
  const app = harness(t);
  const server = await app.start();
  const { id, send, file } = await checkedProject(server, 'Check failures', `
    if (fs.existsSync('fixed')) process.exit(0);
    if (fs.existsSync('once')) fs.writeFileSync('fixed', '');
    console.log('not ok 14 - subtraction ' + 'ghp_' + 'dummyForRedaction');
    console.log('routine progress'.repeat(1500));
    console.log('end of report');
    process.exitCode = 7;
  `);
  const wait = ticket => server.tool('wait_for_reply', { ticket, wait_seconds: 25 });
  const failed = await wait(await send());
  assert.equal(failed.check, 'failed');
  assert.match(failed.check_excerpt, /Exit code 7\nnot ok 14/);
  assert.ok(failed.check_excerpt.length < 650);
  const runs = app.runs(id);
  assert.deepEqual(runs.map(r => r.check_attempt), [0, 1, 2]);
  assert.equal(new Set(runs.map(r => r.conversation_id)).size, 1);
  assert.equal(runs[2].status, 'failed');
  assert.equal(runs[2].check_queue_id, null);
  for (const [i, run] of runs.entries()) {
    assert.equal(run.check_status, 'failed');
    assert.ok(run.check_detail.length <= 3000);
    assert.match(run.check_detail, /not ok 14 - subtraction \[REDACTED\]/);
    assert.match(run.check_detail, /end of report$/);
    assert.doesNotMatch(JSON.stringify(app.logs(run.id)), /dummyForRedaction/);
    if (i) {
      assert.ok(run.user_message.length <= 3000);
      assert.ok(run.user_message.endsWith(runs[i - 1].check_detail));
    }
  }
  fs.writeFileSync(file('once'), '');
  const fixed = await wait(await send('New request'));
  assert.equal(fixed.check, 'passed');
  assert.deepEqual(app.runs(id).slice(3).map(r => r.check_attempt), [0, 1]);
});

test('project checks restart once without replaying the agent and remain busy for deployment', async t => {
  const app = harness(t);
  let server = await app.start();
  const { id, send, file } = await checkedProject(server, 'Restart check', `
    fs.appendFileSync('count', 'x');
    if (fs.statSync('count').size === 1) setTimeout(() => fs.writeFileSync('leaked', ''), 2000);
    setInterval(() => {}, 500);
  `);
  const ticket = await send();
  const count = () => fs.existsSync(file('count')) && fs.readFileSync(file('count'), 'utf8').length;
  await until(() => count() === 1, 'check not started');
  if (process.platform === 'win32') await server.stop();
  else await server.crash();
  server = await app.start();
  await until(() => count() === 2, 'check not restarted');
  const busy = execFileSync(process.execPath, [path.join(root, 'src', 'cli.js'), 'busy'], {
    env: { ...process.env, RUNNER_DATA_DIR: app.data }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(busy.trim(), '1');
  await server.stop();
  server = await app.start();
  const final = await server.tool('wait_for_reply', { ticket, wait_seconds: 5 });
  assert.equal(final.check, 'not_run');
  assert.match(final.check_note, /twice/);
  assert.equal(count(), 2);
  assert.equal(fs.existsSync(file('leaked')), false);
  assert.equal(app.runs(id).length, 1);
});

test('project checks stop with their children and do not start after a stopped agent changed files', async t => {
  const app = harness(t);
  const server = await app.start();
  const { id, send, file } = await checkedProject(server, 'Stop check', `
    require('node:child_process').spawn(process.execPath, ['child.cjs'], { stdio: 'inherit' });
  `);
  fs.writeFileSync(file('child.cjs'), `
    const fs = require('node:fs');
    fs.writeFileSync('started', '');
    setTimeout(() => fs.writeFileSync('orphan', ''), 1000);
  `);
  const stop = async ticket => {
    await server.tool('stop', { project: id });
    const final = await server.tool('wait_for_reply', { ticket, wait_seconds: 5 });
    assert.equal(final.check, 'not_run');
    assert.equal(final.session.status, 'stopped');
  };
  const ticket = await send();
  await until(() => fs.existsSync(file('started')), 'child not started');
  await stop(ticket);
  await sleep(1100);
  assert.equal(fs.existsSync(file('orphan')), false);
  const slow = await send('[fake:slow]');
  await until(() => app.runs(id)[1] && app.logs(app.runs(id)[1].id).some(l => l.type === 'prompt'), 'agent did not start');
  fs.writeFileSync(file('edit'), '');
  await stop(slow);
  assert.equal(app.runs(id)[1].check_status, null);
});

test('a run_now ticket follows a fix ahead of queued messages, including across a fresh agent session', async t => {
  const app = harness(t);
  const server = await app.start();
  const { id, file, send } = await checkedProject(server, 'Scheduled check', `
    if (!fs.existsSync('first')) {
      fs.writeFileSync('first', '');
      const timer = setInterval(() => {
        if (!fs.existsSync('release')) return;
        clearInterval(timer);
        console.error('FAIL scheduled test');
        process.exitCode = 4;
      }, 40);
    }
  `);
  const work = await server.tool('run_now', { project: id, wait_seconds: 0 });
  await until(() => fs.existsSync(file('first')), 'scheduled check did not start');
  const wait = (ticket, wait_seconds = 20) => server.tool('wait_for_reply', { ticket, wait_seconds });
  assert.equal((await wait(work.ticket, 0)).status, 'working');
  const later = await send('[fake:echo] Next request');
  app.query('UPDATE projects SET fresh_pending = 1 WHERE id = ?', id);
  fs.writeFileSync(file('release'), '');
  const fixed = await wait(work.ticket);
  assert.equal(fixed.check, 'passed');
  assert.equal((await wait(later)).check, 'not_run');
  const runs = app.runs(id);
  assert.deepEqual(runs.map(r => r.check_attempt), [0, 1, 0]);
  assert.equal(runs[0].conversation_id, runs[1].conversation_id);
  assert.equal(fixed.session.id, runs[1].id);
  assert.match(runs[1].user_message, /Exit code 4\nFAIL scheduled test/);
});

async function reviewedProject(server, name) {
  const project = await checkedProject(server, name, 'process.exit(0);');
  await server.tool('set_limits', { project: project.id, review_paths: 'hello.txt' });
  return project;
}

test('risky review runs once after checks, sends one repair, and stops there', { timeout: 60_000 }, async t => {
  const app = harness(t);
  const findings = { findings: [
    { file: 'hello.txt', line: 1, problem: 'The greeting is unsafe.' },
    { file: 'hello.txt', line: 2, problem: 'The session id is exposed.' },
  ] };
  const server = await app.start({ FAKE_REVIEW_ANSWER: JSON.stringify(findings) });
  const { id, send } = await reviewedProject(server, 'Review and repair');
  const done = await server.tool('wait_for_reply', { ticket: await send('Make the auth change'), wait_seconds: 25 });
  assert.equal(done.review, 'findings', JSON.stringify(done));
  assert.equal(done.review_count, 2);
  assert.equal(done.check, 'passed');
  const runs = app.runs(id);
  assert.deepEqual(runs.map(run => run.trigger), ['chat', 'review', 'chat']);
  assert.equal(runs[1].review_of, runs[0].id);
  assert.equal(runs[2].review_repair_of, runs[0].id);
  assert.equal(runs[2].review_status, 'findings');
  assert.equal(new Set(runs.map(run => run.conversation_id)).size, 1);
  assert.notEqual(runs[0].session_id, runs[1].session_id);
  assert.ok(!['claude', 'openai', 'openrouter'].includes(runs[1].agent));
  const reviewPrompt = app.logs(runs[1].id).find(log => log.type === 'prompt').content;
  assert.ok(reviewPrompt.startsWith('SUBCREW RISK REVIEW'));
  assert.match(reviewPrompt, /Make the auth change/);
  assert.match(reviewPrompt, /hello.txt/);
  assert.doesNotMatch(reviewPrompt, /A project with automatic checks/);
  assert.match(app.logs(runs[2].id).find(log => log.type === 'prompt').content, /prove it against the code and the request before fixing it. Skip wrong findings/);
  await server.stop();
});

test('a clean risky review passes without a repair', async t => {
  const app = harness(t);
  const server = await app.start({ FAKE_REVIEW_ANSWER: '{"findings":[]}' });
  const { id, send } = await reviewedProject(server, 'Review passes');
  const done = await server.tool('wait_for_reply', { ticket: await send(), wait_seconds: 25 });
  assert.equal(done.review, 'passed');
  assert.equal(app.runs(id).filter(run => run.trigger === 'review').length, 1);
  assert.equal(app.runs(id).length, 2);
  await server.stop();
});

test('Stop during a risky review prevents the repair', async t => {
  const app = harness(t);
  const server = await app.start({ FAKE_REVIEW_HANG: '1', FAKE_REVIEW_ANSWER: '{"findings":[]}' });
  const { id, send } = await reviewedProject(server, 'Stop review');
  const ticket = await send();
  await until(() => app.runs(id).some(run => run.review_of && run.status === 'running'), 'review did not start');
  await server.tool('stop', { project: id });
  const done = await server.tool('wait_for_reply', { ticket, wait_seconds: 10 });
  assert.equal(done.review, 'not_run');
  assert.match(done.review_note, /stopped/);
  assert.equal(done.session.status, 'stopped');
  assert.equal(app.runs(id).length, 2);
  assert.equal(app.query('SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND text LIKE \'%risky-change review%\'', id)[0].n, 0);
  await server.stop();
});

test('restart during a risky review neither repeats it nor resumes the original job', { timeout: 60_000 }, async t => {
  const app = harness(t);
  let server = await app.start({ FAKE_REVIEW_HANG: '1', FAKE_REVIEW_ANSWER: '{"findings":[]}' });
  const { id, send } = await reviewedProject(server, 'Restart review');
  const ticket = await send();
  await until(() => app.runs(id).some(run => run.review_of && run.status === 'running'), 'review did not start');
  await server.crash();
  server = await app.start();
  const done = await server.tool('wait_for_reply', { ticket, wait_seconds: 10 });
  assert.equal(done.review, 'not_run');
  assert.match(done.review_note, /restart/);
  const runs = app.runs(id);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].status, 'success');
  assert.equal(runs[1].status, 'failed');
  assert.equal(app.query('SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND text LIKE \'%risky-change review%\'', id)[0].n, 0);
  await server.stop();
});

test('a reviewer that changes files is restored and counts as not run', async t => {
  const app = harness(t);
  const findings = { findings: [{ file: 'hello.txt', line: 1, problem: 'Unverified problem.' }] };
  const server = await app.start({ FAKE_REVIEW_TAMPER: '1', FAKE_REVIEW_ANSWER: JSON.stringify(findings) });
  const { id, file, send } = await reviewedProject(server, 'Reviewer writes');
  const done = await server.tool('wait_for_reply', { ticket: await send(), wait_seconds: 25 });
  assert.equal(done.review, 'not_run');
  assert.match(done.review_note, /changed files/);
  assert.equal(fs.existsSync(file('reviewer-write.txt')), false);
  assert.equal(fs.existsSync(file('hello.txt')), true);
  assert.equal(app.runs(id).length, 2);
  assert.equal(app.query('SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ? AND text LIKE \'%risky-change review%\'', id)[0].n, 0);
  await server.stop();
});

test('a hard restart also restores files written by the reviewer', { timeout: 60_000 }, async t => {
  const app = harness(t);
  let server = await app.start({ FAKE_REVIEW_HANG: '1', FAKE_REVIEW_TAMPER: '1', FAKE_REVIEW_ANSWER: '{"findings":[]}' });
  const { id, file, send } = await reviewedProject(server, 'Restart reviewer writes');
  const ticket = await send();
  await until(() => fs.existsSync(file('reviewer-write.txt')), 'reviewer did not write its marker');
  await server.crash();
  server = await app.start();
  const done = await server.tool('wait_for_reply', { ticket, wait_seconds: 10 });
  assert.equal(done.review, 'not_run');
  assert.equal(fs.existsSync(file('reviewer-write.txt')), false);
  await server.stop();
});

test('restart restores a reviewer that finished just before its parent was finalized', { timeout: 60_000 }, async t => {
  const app = harness(t);
  let server = await app.start({ FAKE_REVIEW_HANG: '1', FAKE_REVIEW_TAMPER: '1' });
  const { id, file, send } = await reviewedProject(server, 'Finished reviewer restart');
  const ticket = await send();
  await until(() => fs.existsSync(file('reviewer-write.txt')), 'reviewer did not write its marker');
  await server.crash();
  const reviewer = app.runs(id).find(run => run.review_of);
  app.query("UPDATE runs SET status = 'success', ended_at = ?, end_reason = 'completed' WHERE id = ?", new Date().toISOString(), reviewer.id);
  server = await app.start();
  const done = await server.tool('wait_for_reply', { ticket, wait_seconds: 10 });
  assert.equal(done.review, 'not_run');
  assert.equal(fs.existsSync(file('reviewer-write.txt')), false);
  await server.stop();
});

test('review still sees a risky first-session change after a check fix', async t => {
  const app = harness(t);
  const server = await app.start({ FAKE_REVIEW_ANSWER: '{"findings":[]}' });
  const { id, send } = await checkedProject(server, 'Review after check fix', `
    if (!fs.existsSync('fixed')) {
      fs.writeFileSync('fixed', '');
      process.exitCode = 1;
    }
  `);
  await server.tool('set_limits', { project: id, review_paths: 'hello.txt' });
  const done = await server.tool('wait_for_reply', { ticket: await send(), wait_seconds: 25 });
  assert.equal(done.review, 'passed', JSON.stringify(done));
  assert.deepEqual(app.runs(id).map(run => run.trigger), ['chat', 'chat', 'review']);
  assert.deepEqual(app.runs(id).map(run => run.check_attempt), [0, 1, 0]);
  await server.stop();
});
