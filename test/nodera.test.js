// Work from Nodera (src/nodera.js): the real server with the stand-ins for ChatGPT and Kimi, and a stand-in for Nodera.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fakeNodera, NODERA_KEY } from './fixtures/fake-nodera.mjs';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-nodera-'));
const DATA = path.join(tmp, 'data');
const env = {
  ...process.env,
  RUNNER_DATA_DIR: DATA,
  RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'),
  RUNNER_SERVER: '',
  RUNNER_LAUNCHER: '',
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
  RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
  RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([path.join(tmp, 'not-there')]),
  RUNNER_CODEX_HOME: path.join(DATA, 'codex'),
  RUNNER_CODEX_API_HOME: path.join(DATA, 'codex-api'),
  KIMI_CODE_HOME: path.join(tmp, 'kimi'),
  FAKE_CODEX_STATE: tmp,
  FAKE_KIMI_STATE: tmp,
  RUNNER_KIMI_QUIET_MS: '100',
  RUNNER_CLAUDE_CLI: fixture('fake-claude.mjs'),
  // Nothing listens there: OpenRouter is never reached for real.
  RUNNER_OPENROUTER_BASE_URL: 'http://127.0.0.1:9/api/v1',
};

let child;
let base;
let cookie;
let nodera;

async function start() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = 43000 + Math.floor(Math.random() * 6000);
    child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const up = await new Promise((resolve) => {
      const read = (data) => {
        output += data;
        const found = output.match(/is running at (http:\/\/127\.0\.0\.1:\d+)/);
        if (found) resolve(found[1]);
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('exit', () => resolve(null));
    });
    if (up) {
      base = up;
      const page = await fetch(base);
      cookie = page.headers.get('set-cookie').split(';')[0];
      await page.arrayBuffer();
      return;
    }
    if (attempt === 2) throw new Error(output);
  }
}
async function stop(signal = 'SIGTERM') {
  const gone = once(child, 'exit');
  child.kill(signal);
  await gone;
}
async function api(method, url, body, headers = { Cookie: cookie }) {
  const response = await fetch(base + url, { method, headers: { ...headers, ...(body && { 'Content-Type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const SETTINGS = '/api/settings/nodera';
const connect = (key = NODERA_KEY) => api('PUT', SETTINGS, { address: nodera.address, key });
/** What the app has in its database, read beside it. */
function rows(sql, ...values) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  try {
    return db.prepare(sql).all(...values);
  } finally {
    db.close();
  }
}
const runsOf = (turn) => rows("SELECT * FROM runs WHERE started_by_kind = 'nodera' AND started_by_id = ? ORDER BY id", turn.id);
const memory = (project, name) => rows('SELECT content FROM memory_entries WHERE project_id = ? AND path = ?', project, name)[0]?.content;
const lastPrompt = () => fs.readFileSync(path.join(tmp, 'codex-starts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(({ command }) => command === 'exec').at(-1).prompt;
const chat = (said) => Number(said.address.match(/\/chat\/(\d+)$/)?.[1]);
/** What an agent of a usage limit looks like to the app, until `hours` from now. */
function rest(agent, hours) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  db.prepare('UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = ?').run(hours ? Date.now() + hours * 3_600_000 : null, agent);
  db.close();
}

before(async () => {
  nodera = await fakeNodera();
  // An agent that costs money could work too.
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'openrouter.key'), 'sk-or-v1-made-up');
  await start();
});
after(async () => {
  await stop('SIGKILL');
  await nodera.close();
  removeFolder(tmp);
});

test('only the owner in a browser connects it, and the key is never shown again', async () => {
  assert.equal((await api('GET', SETTINGS, null, {})).status, 401);
  assert.deepEqual((await api('GET', SETTINGS)).body, { address: '', key_saved: false, paid_agents: false, asked_at: null, problem: null, open: 0 });
  for (const body of [{ address: 'nodera', key: NODERA_KEY }, { address: 'http://nodera.example.com', key: NODERA_KEY }, { address: nodera.address, key: 'subcrew' }, { address: nodera.address }, { paid_agents: 'yes' }])
    assert.equal((await api('PUT', SETTINGS, body)).status, 400, JSON.stringify(body));

  const wrong = await connect('ncrew_a_key_of_another_time_and_place');
  assert.match(wrong.body.problem, /does not know this key/);
  const right = await connect();
  assert.equal(right.body.problem, null);
  assert.ok(right.body.asked_at);
  assert.deepEqual([right.body.address, right.body.key_saved], [nodera.address, true]);
  assert.ok(!JSON.stringify([right.body, (await api('GET', '/api/settings')).body]).includes('ncrew_'));
  assert.equal(fs.readFileSync(path.join(DATA, 'nodera.key'), 'utf8'), NODERA_KEY);

  // The subscriptions that are signed in, with the one to take first at the top. Nothing that costs money.
  assert.deepEqual(nodera.agents.map(({ agent, name, ready, note }) => [agent, name, ready, note]),
    [['codex', 'ChatGPT', true, ''], ['kimi', 'Kimi', true, ''], ['antigravity', 'Antigravity', false, 'Not signed in']]);
});

let first;
test('an item becomes a chat in a project of its own, and its result goes back', async () => {
  first = nodera.give('codex', 'The lamp remembers its light', { about: 'After a power cut it starts as it was. [fake:wait=700]' });
  const done = await nodera.until(first, 'done');
  assert.match(done.reply, /Done: wrote hello\.txt/);
  assert.deepEqual([done.tests, done.changedFiles], ['failed', 1]);
  assert.ok(done.steps > 0);
  assert.deepEqual(nodera.states(first), ['queued', 'working', 'done']);

  const [run, ...more] = runsOf(first);
  assert.equal(more.length, 0);
  assert.equal(run.started_by, 'Mira in Nodera');
  assert.equal(done.address, `${base}/#/project/${run.project_id}/chat/${run.conversation_id}`);
  const [project] = rows('SELECT * FROM projects WHERE id = ?', run.project_id);
  assert.deepEqual([project.id, project.name, project.agent, project.enabled, project.created_by_kind], [done.place, 'Lamp shop · ChatGPT', 'codex', 0, 'nodera']);
  const prompt = lastPrompt();
  for (const words of ['LAMP-1: The lamp remembers its light', 'Mira gave you this item in Nodera', 'After a power cut it starts as it was.', '/memories/nodera/README.md']) assert.ok(prompt.includes(words), words);
  assert.match(memory(project.id, '/memories/nodera/docs/start-here.md'), /The shop sells lamps\./);
  assert.match(memory(project.id, '/memories/nodera/README.md'), /start-here\.md: Start here/);

  // Nodera has the end, so it is not named any more.
  await nodera.calledAgain();
  assert.deepEqual(nodera.calls.at(-1).work, []);
  assert.deepEqual(rows('SELECT id FROM nodera_work'), []);
  // The new project can be chosen for other projects there.
  assert.ok(nodera.places.some(({ id, name, agent }) => id === project.id && name === project.name && agent === 'codex'));
  const before = nodera.calls.length;
  await nodera.calledAgain();
  assert.ok(nodera.calls.slice(before).every((call) => !call.places), 'projects are sent when they changed');
});

test('another item gets its own chat in the same project, and a comment goes on in the chat of its item', async () => {
  const second = nodera.give('codex', 'A door [fake:echo] door', {
    docs: [{ slug: 'start-here', title: 'Start here', body: 'The shop sells lamps and doors.' }, { slug: 'doors/oak', title: 'Oak', body: 'Oak it is.' }], docsLeftOut: ['The long page'],
  });
  const other = await nodera.until(second, 'done');
  const [run] = runsOf(first);
  assert.equal(other.place, run.project_id);
  assert.notEqual(chat(other), run.conversation_id);
  assert.match(memory(run.project_id, '/memories/nodera/docs/start-here.md'), /and doors/);
  assert.match(memory(run.project_id, '/memories/nodera/README.md'), /Too long to copy: The long page/);

  const comment = nodera.tell(first, 'Make it blue. [fake:echo] blue');
  const said = await nodera.until(comment, 'done');
  const [again] = runsOf(comment);
  assert.deepEqual([chat(said), again.conversation_id, again.session_id], [run.conversation_id, run.conversation_id, run.session_id]);
  assert.equal(said.reply, 'Echo 1: blue');
  assert.match(lastPrompt(), /Mira wrote a comment on LAMP-1 in Nodera:\n\nMake it blue\./);
  assert.equal(memory(run.project_id, '/memories/nodera/docs/doors-oak.md'), undefined, 'a page that is gone there is gone here');
});

test('a comment while the agent works reaches it in the same session', async () => {
  const item = nodera.give('codex', 'A lamp [fake:wait=1200] [fake:echo] lamp');
  await nodera.until(item, 'working');
  const comment = nodera.tell(item, 'And a switch. [fake:echo] switch');
  assert.equal((await nodera.until(comment, 'done')).reply, 'Echo 2: switch');
  assert.equal((await nodera.until(item, 'done')).reply, 'Echo 1: lamp');
  assert.equal(chat(nodera.said(comment)), chat(nodera.said(item)));

  // Both at once, before the first has a chat: still one chat, in order.
  const next = nodera.give('codex', 'Another [fake:echo] one');
  const soon = nodera.tell(next, 'At once. [fake:echo] two');
  assert.equal((await nodera.until(soon, 'done')).reply, 'Echo 2: two');
  assert.equal(chat(nodera.said(soon)), chat(nodera.said(next)));
});

test('nothing is done twice when answers get lost, and nothing is lost when the app is killed', async () => {
  nodera.lose = 2;
  const item = nodera.give('codex', 'Once [fake:echo] once');
  await nodera.until(item, 'done', 30_000);
  assert.equal(runsOf(item).length, 1);

  const long = nodera.give('codex', 'Long [fake:wait=2500] work');
  const waiting = nodera.give('codex', 'Later [fake:echo] later');
  await nodera.until(long, 'working');
  await nodera.until(waiting, 'queued');
  await stop('SIGKILL');
  await start();
  const done = await nodera.until(long, 'done', 30_000);
  assert.equal(done.reply, 'Continued after restart.');
  assert.match((await nodera.until(waiting, 'done', 30_000)).reply, /later/);
  // The session that was cut off went on in the same chat. Nothing else started for it.
  const runs = runsOf(long);
  assert.deepEqual(runs.map(({ status }) => status), ['interrupted', 'success']);
  assert.equal(runs[1].restart_from, runs[0].id);
  assert.equal(runsOf(waiting).length, 1);
});

test('the app was stopped between sending a message and writing that down', async () => {
  const item = nodera.give('codex', 'Once more [fake:wait=1500] [fake:echo] more');
  await nodera.until(item, 'working');
  await stop('SIGKILL');
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  db.prepare('UPDATE nodera_work SET ticket = NULL, project_id = NULL WHERE id = ?').run(item.id);
  db.close();
  await start();
  assert.equal((await nodera.until(item, 'done', 30_000)).reply, 'Continued after restart.');
  assert.deepEqual(runsOf(item).map(({ status }) => status), ['interrupted', 'success']);
});

test('work is stopped from there, and the other items go on', async () => {
  const working = nodera.give('codex', 'Endless [fake:wait=60000]');
  const queued = nodera.give('codex', 'Never [fake:echo] never');
  const other = nodera.give('codex', 'Still [fake:echo] still');
  await nodera.until(working, 'working');
  await nodera.until(other, 'queued');
  nodera.stop(queued);
  await nodera.until(queued, 'stopped');
  assert.equal(nodera.said(working).state, 'working');
  nodera.stop(working);
  await nodera.until(working, 'stopped');
  assert.match((await nodera.until(other, 'done')).reply, /still/);
  assert.equal(runsOf(queued).length, 0);

  // Somebody presses Stop in Subcrew: Nodera hears it too, also for what waited behind it.
  const here = nodera.give('codex', 'Endless again [fake:wait=60000]');
  const behind = nodera.give('codex', 'Behind [fake:echo] behind');
  const { place } = await nodera.until(here, 'working');
  await nodera.until(behind, 'queued');
  assert.equal((await api('POST', `/api/projects/${place}/stop`)).status, 200);
  assert.match((await nodera.until(here, 'stopped')).note, /pressed Stop in Subcrew/);
  assert.match((await nodera.until(behind, 'stopped')).note, /pressed Stop in Subcrew/);
});

test('a session that fails says why, and the next item is not held back by it', async () => {
  const failing = nodera.give('codex', 'Broken [fake:wait=800] [fake:fail]');
  const next = nodera.give('codex', 'Whole [fake:echo] whole');
  await nodera.until(next, 'queued');
  assert.match((await nodera.until(failing, 'failed')).problem, /too long for the model/);
  assert.match((await nodera.until(next, 'done')).reply, /whole/);

  const nowhere = nodera.give('codex', 'Nowhere', { repository: 'mira/lamps' });
  assert.match((await nodera.until(nowhere, 'failed')).problem, /GitHub|repository/i);
  assert.equal(runsOf(nowhere).length, 0);
});

test('without usage another subscription takes over, or the item waits. Never an agent that costs money', async () => {
  assert.equal((await api('PUT', '/api/settings', { stand_in_order: ['openrouter', 'kimi'] })).status, 200);
  rest('codex', 30);
  const taken = nodera.give('codex', 'Taken over [fake:wait=700] [fake:echo] over');
  const working = await nodera.until(taken, 'working');
  assert.deepEqual([working.worker, working.note], ['Kimi', 'ChatGPT is out of usage.']);
  assert.equal((await nodera.until(taken, 'done')).worker, 'Kimi');
  await nodera.calledAgain();
  const [chatgpt, kimi] = ['codex', 'kimi'].map((name) => nodera.agents.find(({ agent }) => agent === name));
  assert.deepEqual([chatgpt.ready, chatgpt.note, kimi.ready], [false, 'Out of usage', true]);
  assert.ok(Date.parse(chatgpt.until) > Date.now());

  rest('kimi', 20);
  const waits = nodera.give('codex', 'Waits [fake:echo] waits');
  const said = await nodera.until(waits, 'waiting');
  assert.ok(Date.parse(said.until) > Date.now() + 19 * 3_600_000);
  assert.match(said.note, /out of usage/);
  nodera.stop(waits);
  await nodera.until(waits, 'stopped');

  const paid = nodera.give('openrouter', 'For money');
  assert.match((await nodera.until(paid, 'failed')).problem, /paid per use/);
  assert.equal(rows("SELECT COUNT(*) AS n FROM runs WHERE agent = 'openrouter'")[0].n, 0);
  assert.ok(!nodera.agents.some(({ agent }) => agent === 'openrouter'));
  assert.equal((await api('PUT', SETTINGS, { paid_agents: true })).body.paid_agents, true);
  await nodera.calledAgain();
  assert.ok(nodera.agents.some(({ agent }) => agent === 'openrouter'), 'the owner may allow it');
  await api('PUT', SETTINGS, { paid_agents: false });
  rest('codex', 0);
  rest('kimi', 0);
});

test('a command on the server connects the running app, and disconnecting ends the calls', async () => {
  assert.deepEqual((await api('DELETE', SETTINGS)).body, { address: '', key_saved: false, paid_agents: false, asked_at: null, problem: null, open: 0 });
  await sleep(300);
  const before = nodera.calls.length;
  await sleep(700);
  assert.equal(nodera.calls.length, before);
  const cli = (input, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'connect-nodera', ...args], { env, input, encoding: 'utf8' });
  assert.equal(cli('not a key\n', nodera.address).status, 1);
  const good = cli(`${NODERA_KEY}\n`, nodera.address);
  assert.equal(good.status, 0, good.stderr);
  assert.ok(!good.stdout.includes('ncrew_'));
  await nodera.calledAgain(1);
  assert.ok(nodera.calls.length > before, 'the app found it by itself');
  assert.ok(nodera.calls.at(-1).places, 'and says again what it has');
});
