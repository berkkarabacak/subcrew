// Work from Nodera (Settings → Nodera). People give an item of a project there to an agent here, and Nodera shows how
// far it is and what came out.
//
// This app asks Nodera every few seconds, and Nodera never calls it. Each time it names every message that it has, with
// its state, and hears which messages it does not have yet, which to stop, and whose end Nodera has. Calls and answers
// can get lost or come twice: a message is saved before anything else happens, its id stays with the chat, and it is
// named until Nodera says that it has the end. So nothing is done twice, and nothing is forgotten after a restart.
import { db, now } from './db.js';
import { bus } from './events.js';
import { redact } from './redact.js';
import { getSetting, pausedSince, rereadKey } from './settings.js';
import { webOrigin } from './webAddress.js';
import { SERVER_MODE } from './serverMode.js';
import { getServerPort } from './mcpHttp.js';
import { AGENTS, getProject } from './projects.js';
import { getConversation } from './conversations.js';
import { activeRunId, HELD_FAILED, HELD_STOPPED, queuedMessages, releaseQueued, removeQueued, stopRun } from './runner.js';
import { messageState, newTicket, sendMessageTicket } from './controlMcp.js';
import { agentAvailability, reasonWords } from './availability.js';
import { agentsNow, leftPhrase } from './credits.js';
import { AGENT_PROBLEMS } from '../public/js/agents.js';
import { mayWork, messageFor, ownAgent, places, projectFor } from './noderaWork.js';

const label = (agent) => AGENTS[agent]?.label ?? agent;
const SECOND = 1000;
/** How long what the agents have left is good for, before it is read again. */
const AGENTS_MS = 60 * SECOND;
const ANSWER_MOST = 8 * 1024 * 1024;
/** Nodera takes 1 MB in one call. Long answers of several agents at once go one call after the other. */
const ENDS_MOST = 400 * 1024;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const add = db.prepare('INSERT OR IGNORE INTO nodera_work(id, address, job, agent, request, taken_at) VALUES (?, ?, ?, ?, ?, ?)');
/** Messages of another Nodera, connected before, are none of this one's business. */
const rowsOf = db.prepare('SELECT * FROM nodera_work WHERE address = ? ORDER BY taken_at, rowid');
const allRows = () => rowsOf.all(getSetting('nodera_url'));
const read = db.prepare('SELECT * FROM nodera_work WHERE id = ?');
const drop = db.prepare('DELETE FROM nodera_work WHERE id = ? AND ended IS NOT NULL');
const askStop = db.prepare('UPDATE nodera_work SET stop = 1 WHERE id = ? AND ended IS NULL');
const saveProject = db.prepare('UPDATE nodera_work SET project_id = ? WHERE id = ?');
const saveTicket = db.prepare('UPDATE nodera_work SET ticket = ? WHERE id = ?');
const saveEnd = db.prepare('UPDATE nodera_work SET ended = ? WHERE id = ? AND ended IS NULL');
const readChat = db.prepare('SELECT * FROM nodera_chats WHERE job = ?');
/** The chat of an item. Null while the first message of a new one waits for its turn. */
const saveChat = db.prepare(`INSERT INTO nodera_chats(job, project_id, conversation_id) VALUES (?, ?, ?)
  ON CONFLICT(job) DO UPDATE SET project_id = excluded.project_id, conversation_id = excluded.conversation_id`);
const chatOfRun = db.prepare('SELECT conversation_id FROM runs WHERE id = ?');
const sentRun = db.prepare("SELECT id, project_id FROM runs WHERE started_by_kind = 'nodera' AND started_by_id = ? AND review_of IS NULL ORDER BY id LIMIT 1");
const sentQueued = db.prepare("SELECT id, project_id FROM chat_queue WHERE started_by_kind = 'nodera' AND started_by_id = ? ORDER BY id LIMIT 1");

let helpers = null;
/** Messages whose project is being made ready and that are being sent, by id. */
const sending = new Set();
/** How the connection is, for the settings. */
let health = { asked_at: null, problem: null };
let sentPlaces = null;
let agentsSeen = { at: 0, list: [] };
let timer = null;
let asking = false;
/** Something changed during a call, so the next one comes at once. */
let again = false;
let failures = 0;

// ---------- One message ----------

/** Ends a message here. Nodera hears it until it says that it has it. */
function end(row, report) {
  saveEnd.run(JSON.stringify(report), row.id);
  return report;
}
const stopped = (row, note) => end(row, { state: 'stopped', note });
const failed = (row, problem, more = {}) => end(row, { state: 'failed', ...more, problem: redact(String(problem)).slice(0, 1000) });

function chatAddress(projectId, chat) {
  const origin = SERVER_MODE ? webOrigin() : `http://127.0.0.1:${getServerPort()}`;
  return `${origin}/#/project/${projectId}${chat == null ? '' : `/chat/${chat}`}`;
}

/** The message is in the queue or has a session already: the app stopped between sending it and writing that down. */
function sentBefore(id) {
  const queued = sentQueued.get(id);
  if (queued) return { project: queued.project_id, queueId: queued.id };
  const run = sentRun.get(id);
  return run ? { project: run.project_id, runId: run.id } : null;
}

/** Sends a message to its agent: in the chat that the item has, or in a new one. */
async function send(row) {
  const before = sentBefore(row.id);
  if (before) {
    saveProject.run(before.project, row.id);
    saveTicket.run(newTicket({ kind: 'message', projectId: before.project, runId: before.runId, queueId: before.queueId }).id, row.id);
    return;
  }
  const order = JSON.parse(row.request);
  if (!mayWork(row.agent)) {
    failed(row, Object.hasOwn(AGENTS, row.agent)
      ? `${label(row.agent)} is paid per use, and Nodera may only use the subscriptions (Subcrew, Settings → Nodera).`
      : 'Subcrew has no such agent.');
    return;
  }
  const attribution = { kind: 'nodera', name: `${order.from.slice(0, 100)} in Nodera`, id: row.id };
  const chat = readChat.get(row.job);
  let project = chat ? getProject(chat.project_id) : null;
  const goesOn = Boolean(project && ownAgent(project) === row.agent && chat.conversation_id && getConversation(project.id, chat.conversation_id)?.deleted === false);
  if (!goesOn) project = await projectFor(order, { ...helpers, attribution });
  if (read.get(row.id)?.stop) {
    stopped(row, 'Stopped before it began.');
    return;
  }
  saveProject.run(project.id, row.id);
  const message = messageFor(project.id, order, { goesOn });
  const ticket = await sendMessageTicket(project, { message, new_chat: !goesOn, conversation_id: goesOn ? chat.conversation_id : null }, { ...helpers, attribution });
  saveTicket.run(ticket.id, row.id);
  if (!goesOn) saveChat.run(row.job, project.id, null);
}

/** What a message that is not sent yet waits for. Null when it can go. */
function waitsFor(row, rows) {
  // The agent reads an item and its comments in order, and in one chat.
  const before = rows.slice(0, rows.indexOf(row)).filter((other) => other.job === row.job && !other.ended);
  if (before.some((other) => !other.ticket) || before.length && !readChat.get(row.job)?.conversation_id)
    return { state: 'queued', note: 'It waits until the agent has the message before it.' };
  // Without another agent to take over, a session would only end at the limit.
  const out = getSetting('auto_stand_in') ? null : agentAvailability(row.agent);
  if (out && !out.available) return { state: 'waiting', note: `${label(row.agent)} is ${reasonWords(out.reason)}.`, until: iso(out.until) };
  return null;
}
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

function start(row) {
  sending.add(row.id);
  send(row).catch((err) => {
    // The app is stopping: after the start it looks whether the message got through.
    if (err.status === 503) return;
    if (!read.get(row.id)?.ticket) failed(row, err.message);
  }).finally(() => {
    sending.delete(row.id);
    lookSoon();
  });
}

/** Takes a message out of the queue, or stops the session that works on it. */
function stopWork(row, data) {
  const mine = queuedMessages(row.project_id).filter((item) => item.started_by_kind === 'nodera' && item.started_by_id === row.id);
  for (const item of mine) removeQueued(row.project_id, item.id);
  const run = activeRunId(row.project_id);
  if (run != null && run === data.session?.id) {
    stopRun(row.project_id, { alone: true });
    return false;
  }
  return mine.length > 0;
}

/** A message that the app holds back. Nobody looks at the queue here, so it goes on or ends by itself. */
function held(row, { reason, queue_item_id: item }) {
  if (reason === HELD_FAILED || /reached the account’s usage limit/.test(reason)) {
    // The session before it was another item's.
    releaseQueued(row.project_id, item);
    return { state: 'queued' };
  }
  if (/^Paused for an update/.test(reason)) return { state: 'queued', note: 'Subcrew is being updated.' };
  removeQueued(row.project_id, item);
  return reason === HELD_STOPPED || /you pressed Stop/.test(reason) ? stopped(row, 'Somebody pressed Stop in Subcrew.') : failed(row, reason);
}

const clip = (text, most) => String(text ?? '').slice(0, most);

/** What came out of a message. */
function outcomeOf(row, data) {
  const { status, session = {} } = data;
  const pull = session.github?.pull_request;
  const tests = [data.check, session.test_outcome].find((outcome) => ['passed', 'failed'].includes(outcome));
  const facts = {
    steps: data.tool_calls ?? 0, reply: clip(data.reply, 50_000), worker: data.agent && label(data.agent),
    ...(tests && { tests }),
    ...(session.changed_count != null && { changedFiles: session.changed_count }),
    ...(pull?.number && { pull: { number: pull.number, url: pull.url } }),
  };
  if (status === 'done') return end(row, { state: 'done', ...facts, problem: clip(session.github?.error && `Not saved to GitHub: ${session.github.error}`, 1000) });
  if (status === 'stopped') return end(row, { state: 'stopped', ...facts, note: row.stop ? '' : 'Somebody pressed Stop in Subcrew.' });
  if (status === 'removed') return stopped(row, row.stop ? '' : 'It was taken out of the queue in Subcrew.');
  if (status === 'gone') return stopped(row, 'The project was deleted in Subcrew.');
  if (status === 'limit_reached') return failed(row, `${session.error ?? 'The session reached a limit.'} A comment lets it go on.`, facts);
  return failed(row, session.error ?? 'Subcrew lost sight of this message.', facts);
}

/** How far a message is now, for Nodera. */
function report(row, rows) {
  if (row.ended) return JSON.parse(row.ended);
  if (!row.ticket) {
    if (sending.has(row.id)) return { state: 'queued', note: 'Subcrew gets the project ready.' };
    if (row.stop && !sentBefore(row.id)) return stopped(row, 'Stopped before it began.');
    const waits = waitsFor(row, rows);
    if (waits) return waits;
    start(row);
    return { state: 'queued' };
  }
  const { state, data } = messageState(row.ticket, helpers);
  const chat = data.session?.id == null ? null : chatOfRun.get(data.session.id)?.conversation_id;
  if (chat != null && readChat.get(row.job)?.conversation_id !== chat) saveChat.run(row.job, row.project_id, chat);
  // "done" while the session still ends: what it saves to GitHub comes with its end.
  if (state === 'final' && data.status !== 'held') return outcomeOf(row, data);
  if (row.stop && stopWork(row, data)) return stopped(row, '');
  if (data.status === 'held') return held(row, data);
  if (data.status === 'waiting_for_agent') {
    const out = agentAvailability(row.agent);
    return {
      state: 'waiting', until: data.until,
      note: out.available ? 'It starts in a moment.' : `${label(row.agent)} is ${reasonWords(out.reason)}, and no other agent can take this.`,
    };
  }
  if (data.status === 'queued') {
    const ahead = data.position_in_queue - 1;
    return { state: 'queued', note: pausedSince() ? 'Subcrew is being updated.' : ahead > 0 ? `${ahead} ahead of it.` : '' };
  }
  const out = data.agent ? agentAvailability(row.agent) : null;
  return {
    state: 'working', latest: clip(data.latest_message ?? data.reply, 2000), steps: data.tool_calls_so_far ?? data.tool_calls ?? 0,
    ...(data.agent && { worker: label(data.agent) }),
    note: out && !out.available ? `${label(row.agent)} is ${reasonWords(out.reason)}.` : '',
  };
}

/** Everything that is open here, with where its chat is. */
function workNow() {
  const rows = allRows();
  let ends = 0;
  return rows.map((row) => {
    let said;
    try {
      said = report(row, rows);
    } catch (err) {
      console.error('Nodera: a message could not be looked at:', redact(err.stack ?? err.message));
      said = { state: 'working', note: 'Subcrew could not look at it just now.' };
    }
    // An end that waits for the next call is still work that Subcrew has.
    if (['done', 'failed', 'stopped'].includes(said.state)) {
      const size = Buffer.byteLength(JSON.stringify(said));
      if (ends && ends + size > ENDS_MOST) said = { state: 'working' };
      else ends += size;
    }
    const { project_id } = read.get(row.id) ?? row;
    const chat = readChat.get(row.job)?.conversation_id;
    return { id: row.id, ...said, ...(project_id && { place: project_id, address: chatAddress(project_id, chat) }) };
  });
}

// ---------- The agents ----------

/** The agents that Nodera may give work to, the one to take first at the top. */
async function offeredAgents() {
  if (Date.now() - agentsSeen.at < AGENTS_MS && agentsSeen.paid === getSetting('nodera_paid_agents')) return agentsSeen.list;
  const paid = getSetting('nodera_paid_agents');
  const { problems, credits, suggested_order, not_suggested } = await agentsNow('medium');
  const list = [...suggested_order, ...not_suggested].map(({ agent }) => agent)
    .filter((agent) => mayWork(agent) && !['install', 'key'].includes(problems[agent]))
    .map((agent) => ({ agent, name: label(agent), left: (credits[agent] && leftPhrase(credits[agent])) ?? '', problem: problems[agent] }));
  agentsSeen = { at: Date.now(), paid, list };
  return list;
}

/** The same with what changes from one moment to the next. */
const agentsForNodera = async () => (await offeredAgents()).map(({ agent, name, left, problem }) => {
  const { available, reason, until } = agentAvailability(agent);
  const why = !available ? reasonWords(reason) : { signin: 'not signed in', unknown: AGENT_PROBLEMS.unknown }[problem];
  return { agent, name, ready: !why, note: why ? why[0].toUpperCase() + why.slice(1) : left, ...(!available && until && { until: iso(until) }) };
});

// ---------- The calls ----------

class NoderaError extends Error {}

async function call(address, body) {
  const key = getSetting('nodera_key') || rereadKey('nodera_key');
  let response;
  try {
    response = await fetch(new URL('/api/v1/crew/sync', address), {
      // The key goes to this address and nowhere else.
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20 * SECOND),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
  } catch {
    throw new NoderaError('Nodera does not answer. Subcrew tries again by itself.');
  }
  if (response.status === 401 || response.status === 403) {
    if (rereadKey('nodera_key') !== key) return call(address, body);
    throw new NoderaError('Nodera does not know this key. Make a new one in Nodera under Agents.');
  }
  if (!response.ok) throw new NoderaError(`Nodera answered with an error (${response.status}). Subcrew tries again by itself.`);
  let size = 0;
  const parts = [];
  for await (const part of response.body) {
    size += part.length;
    if (size > ANSWER_MOST) throw new NoderaError('The answer from Nodera is too long.');
    parts.push(part);
  }
  try {
    const answer = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (['orders', 'stop', 'settled'].every((field) => Array.isArray(answer[field]))) return answer;
  } catch { /* said below */ }
  throw new NoderaError('This address does not answer like Nodera.');
}

const text = (value) => typeof value === 'string';
const validOrder = (order) => ID.test(order?.id) && ID.test(order.job) && text(order.agent) && text(order.from) && text(order.about) &&
  text(order.item?.key) && text(order.item.title) && ID.test(order.project?.id) && text(order.project.key) && text(order.project.name) &&
  Array.isArray(order.docs) && order.docs.every((page) => text(page?.slug) && text(page.title) && text(page.body)) && Array.isArray(order.docsLeftOut);

/** One call, and everything that its answer asks for. Returns the seconds until the next one. */
async function look() {
  const address = getSetting('nodera_url');
  const offered = places();
  const placesNow = JSON.stringify(offered);
  const answer = await call(address, {
    address: SERVER_MODE ? webOrigin() : `http://127.0.0.1:${getServerPort()}`,
    agents: await agentsForNodera(), ...(placesNow !== sentPlaces && { places: offered }), work: workNow(),
  });
  // Disconnected meanwhile.
  if (address !== getSetting('nodera_url')) return 0.2;
  sentPlaces = placesNow;
  for (const id of answer.settled) drop.run(String(id));
  for (const order of answer.orders) {
    if (validOrder(order)) add.run(order.id, address, order.job, order.agent, JSON.stringify(order), now());
    else console.warn('Nodera sent a message that Subcrew does not understand.');
  }
  for (const id of answer.stop) askStop.run(String(id));
  // Nodera hears at once that a message arrived, and that one stopped.
  if (answer.orders.length || answer.stop.length) return 0.3;
  return Math.min(60, Math.max(0.1, Number(answer.seconds) || 5));
}

const connected = () => Boolean(getSetting('nodera_url') && (getSetting('nodera_key') || rereadKey('nodera_key')));

async function tick() {
  if (asking) {
    again = true;
    return;
  }
  clearTimeout(timer);
  // A command on the server can connect it, so this looks again now and then.
  let seconds = 5;
  asking = true;
  const address = getSetting('nodera_url');
  try {
    if (connected()) {
      seconds = await look();
      failures = 0;
      if (address === getSetting('nodera_url')) health = { asked_at: now(), problem: null };
    }
  } catch (err) {
    failures += 1;
    seconds = Math.min(60, 2 ** failures);
    const problem = err instanceof NoderaError ? err.message : 'Something went wrong in Subcrew. It tries again by itself.';
    if (!(err instanceof NoderaError)) console.error('Nodera:', redact(err.stack ?? err.message));
    else if (health.problem !== problem) console.warn(`Nodera: ${problem}`);
    health = { ...health, problem };
  } finally {
    asking = false;
    schedule(again && !failures ? 0.2 : seconds);
    again = false;
  }
}

function schedule(seconds) {
  clearTimeout(timer);
  if (!helpers) return;
  timer = setTimeout(tick, seconds * SECOND);
  timer.unref?.();
}

/** Something happened to a message, so Nodera hears it now. */
function lookSoon() {
  if (asking) again = true;
  else if (!failures && connected()) schedule(0.2);
}

const isOurs = db.prepare('SELECT 1 FROM nodera_work WHERE project_id = ? AND ended IS NULL LIMIT 1');
function onEvent({ type, data }) {
  if (type === 'run-updated' && isOurs.get(Number(data.projectId))) lookSoon();
}

/** Starts asking. `deps`: what src/server.js gives to the control MCP too. */
export function startNodera(deps) {
  helpers = deps;
  bus.on('event', onEvent);
  tick();
}

export function stopNodera() {
  helpers = null;
  clearTimeout(timer);
  bus.off('event', onEvent);
}

// ---------- For the settings ----------

/** The connection changed: forget how the last one was, and ask at once. */
export function noderaChanged() {
  health = { asked_at: null, problem: null };
  sentPlaces = null;
  agentsSeen = { at: 0, list: [] };
  failures = 0;
  return helpers ? tick() : undefined;
}

export const noderaHealth = () => ({ ...health, open: allRows().filter((row) => !row.ended).length });
