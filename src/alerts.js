// The server and the release CLI share this outbox. Only identifiers go in it.
// Read the project name and the person's current permissions again before sending.
import { randomUUID } from 'node:crypto';
import { db, now, transaction } from './db.js';
import { SERVER_MODE } from './serverMode.js';
import { webOrigin } from './webAddress.js';
import { mailOn, sendAppMail } from './signinSettings.js';
import { validMailAddress } from './mail.js';
import { sendPush } from './push.js';
import { redact } from './redact.js';
import { AGENTS } from '../public/js/agents.js';

export const defaults = {
  email: false, finished: true, automatic: false, failed: true, agent: true, release: true, update: true, disk: true,
};

export function recipient(id) {
  const user = SERVER_MODE ? db.prepare('SELECT role, email, email_proven_at FROM users WHERE id = ?').get(id)
    : id === 0 && { role: 'owner' };
  if (!user) return null;
  const row = db.prepare('SELECT options FROM alert_preferences WHERE user_id = ?').get(id);
  const options = { ...defaults, ...JSON.parse(row?.options ?? '{}') };
  const email = user.email_proven_at && validMailAddress(user.email) && mailOn() ? user.email : null;
  const devices = db.prepare(`SELECT d.* FROM alert_devices d LEFT JOIN sessions s ON d.session = s.token_hash
    WHERE d.user_id = ? AND (d.session IS NULL OR s.expires_at > ?)`).all(id, now());
  return { id, owner: user.role === 'owner', options, email, devices };
}

export function subscribers() {
  return db.prepare('SELECT user_id FROM alert_preferences').all().map(row => recipient(row.user_id))
    .filter(p => p && (p.devices.length || (p.options.email && p.email)));
}

const readRun = db.prepare(`SELECT r.id, r.project_id, r.conversation_id, r.trigger, r.started_by_kind, r.started_by_id,
  r.agent, r.status, r.end_reason, r.check_queue_id, r.review_queue_id, r.review_of, p.name, p.is_master FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = ?`);
const anyWorkingTeamJob = db.prepare("SELECT 1 FROM team_jobs WHERE state = 'working' LIMIT 1");
const agentReason = run => ['auth', 'credit', 'refused', 'usage_limit'].includes(run.end_reason);
function wants(person, kind, run) {
  if (kind === 'disk') return Boolean(person.owner && person.options.disk);
  if (!person.owner && !(run?.started_by_kind === 'web' && run.started_by_id === 'user:' + person.id)) return false;
  return person.options[kind] || (kind === 'failed' && person.options.agent && agentReason(run));
}

function enqueue(event, kind, { run = null, agent = null } = {}) {
  for (const p of subscribers()) {
    if (!wants(p, kind, run)) continue;
    // Pair the periodic check and the run in either order. Prefer the link to
    // the actual chat if the matching status alert hasn't gone out yet.
    if (kind === 'agent' && db.prepare(`SELECT 1 FROM alert_queue q JOIN runs r ON r.id = q.run_id
      WHERE q.user_id = ? AND q.created > ? AND q.agent = ? AND
        CASE WHEN ? THEN r.end_reason = 'auth' ELSE r.end_reason IN ('usage_limit','credit','refused') END`)
      .get(p.id, Date.now() - 120000, agent, Number(event.startsWith('auth-')))) continue;
    if (run && agentReason(run)) {
      const match = [p.id, run.agent, run.end_reason === 'auth' ? 'auth-%' : 'usage-%'];
      const check = "user_id = ? AND kind = 'agent' AND agent = ? AND event LIKE ?";
      if (db.prepare(`SELECT 1 FROM alert_queue WHERE ${check} AND created > ? AND (sent OR attempts > 0)`)
        .get(...match, Date.now() - 120000)) continue;
      db.prepare(`DELETE FROM alert_queue WHERE ${check} AND sent = 0`).run(...match);
    }
    db.prepare(`INSERT OR IGNORE INTO alert_queue(user_id, event, kind, run_id, agent, created)
      VALUES (?, ?, ?, ?, ?, ?)`).run(p.id, event, kind, run?.id ?? null, agent, Date.now());
  }
}

export function queueRun(id) {
  const run = readRun.get(id);
  if (!run || run.check_queue_id || run.review_queue_id || run.review_of != null || !['failed', 'limit_reached', 'success'].includes(run.status)) return;
  // A Master session woken by team reports is quiet while team jobs still work; once none do, it is a finished chat for owners.
  if (run.status === 'success' && run.is_master && run.started_by_kind === 'team') {
    if (anyWorkingTeamJob.get()) return;
    enqueue('run-' + id, 'finished', { run, agent: null });
    return;
  }
  // Sessions kind 'team' on team agents are not 'chat' here, so they count as 'automatic' (off by default).
  const chat = run.trigger === 'chat' && ['web', 'computer'].includes(run.started_by_kind);
  enqueue('run-' + id, run.status === 'success' ? (chat ? 'finished' : 'automatic') : 'failed',
    { run, agent: agentReason(run) ? run.agent : null });
}

export function queueRelease(kind, key) {
  if (!['release', 'update'].includes(kind) || !/^[a-zA-Z0-9._-]{1,128}$/.test(key ?? '')) throw new Error('Invalid release report.');
  transaction(() => enqueue(kind + '-' + key, kind), 'IMMEDIATE');
}

// Remember an outage across restarts. A recovery allows the next outage to alert.
export function noteOutage(agent, reason) {
  const previous = db.prepare('SELECT reason FROM alert_outages WHERE agent = ?').get(agent)?.reason;
  if (previous === reason) return;
  transaction(() => {
    if (!reason) {
      db.prepare("DELETE FROM alert_queue WHERE kind = 'agent' AND sent = 0 AND agent = ?").run(agent);
      // Old events still deduplicate by ID, but must not suppress a new outage.
      db.prepare('UPDATE alert_queue SET agent = NULL WHERE agent = ?').run(agent);
      return db.prepare('DELETE FROM alert_outages WHERE agent = ?').run(agent);
    }
    db.prepare('INSERT OR REPLACE INTO alert_outages VALUES (?, ?)').run(agent, reason);
    enqueue(reason + '-' + randomUUID(), 'agent', { agent });
  });
}

// Disk space reuses alert_outages under its own key, kept apart from agent rows and agent fields in alert_queue.
// Without an Owner listening, low space is left unrecorded so someone turning alerts on later still hears about it.
export function noteDiskOutage(low) {
  const previous = db.prepare('SELECT reason FROM alert_outages WHERE agent = ?').get('disk');
  if (low) {
    if (previous || !subscribers().some(p => wants(p, 'disk', null))) return;
    transaction(() => {
      db.prepare('INSERT OR REPLACE INTO alert_outages VALUES (?, ?)').run('disk', 'low');
      enqueue('disk-' + randomUUID(), 'disk');
    });
    return;
  }
  if (!previous) return;
  transaction(() => {
    db.prepare("DELETE FROM alert_queue WHERE kind = 'disk' AND sent = 0").run();
    db.prepare('DELETE FROM alert_outages WHERE agent = ?').run('disk');
  });
}

function projectTitle(name) {
  const clean = redact(name).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
  return !clean || /[\\/]|\[REDACTED\]/.test(clean) ? 'Subcrew' : clean.slice(0, 80);
}

function message(item, run) {
  if (run) {
    const title = projectTitle(run.name);
    const href = '#/project/' + run.project_id + '/chat/' + (run.conversation_id ?? run.id);
    let body = 'The agent finished the work.';
    if (item.kind === 'failed') {
      body = run.end_reason === 'auth' ? 'The agent needs sign-in.'
        : ['usage_limit', 'credit'].includes(run.end_reason) ? 'The agent ran out of usage or credit.'
        : ['stuck', 'loop'].includes(run.end_reason) ? 'The session got stuck.'
        : run.status === 'limit_reached' ? 'The session reached a limit.' : 'The session failed.';
    }
    return { title, body, href };
  }
  if (item.kind === 'disk') {
    return { title: 'Subcrew', body: "The server's disk is almost full. Less than 10 GB is free.", href: '#/settings/alerts' };
  }
  if (item.kind === 'agent') {
    const agent = AGENTS.find(a => a.id === item.agent);
    const problem = item.event.startsWith('auth-') ? ' needs sign-in.' : ' is out of usage or credit.';
    return { title: 'Subcrew', body: agent.label + problem, href: '#/settings/' + agent.page };
  }
  return { title: 'Subcrew', body: item.kind === 'update' ? 'An agent program update failed.' : 'A server release failed.', href: '#/' };
}

export async function deliver(person, payload, { push = sendPush, mail = sendAppMail, onFailure } = {}) {
  const sends = person.devices.map(async device => {
    const code = await push({ endpoint: device.endpoint, keys: JSON.parse(device.keys) }, payload);
    if (code === 404 || code === 410) db.prepare('DELETE FROM alert_devices WHERE id = ?').run(device.id);
    return code >= 200 && code < 300;
  });
  if (person.options.email && person.email && mailOn()) {
    sends.push(mail({ to: person.email, subject: payload.title + ' · ' + payload.body,
      text: payload.title + '\n' + payload.body + '\n\n' + webOrigin() + '/' + payload.href }).then(() => true));
  }
  const results = await Promise.allSettled(sends);
  // Email is the only destination after the devices. Store only local IDs.
  results.forEach((result, index) => {
    if (!result.value) onFailure?.(person.devices[index]?.id ?? 'email');
  });
  return results.filter(r => r.value === true).length;
}

// Each chat gets its own grouping window. Claim due groups before network
// I/O. A crash leaves a short lease, so a restart can finish pending work.
export async function flushAlerts(send = deliver, at = Date.now()) {
  const rows = db.prepare('SELECT * FROM alert_queue WHERE sent = 0 AND retry_at <= ? ORDER BY created').all(at);
  if (!rows.length || rows[0].created > at - 12000) return;
  const groups = new Map();
  const discard = [];
  for (const item of rows) {
    const person = recipient(item.user_id);
    const run = item.run_id && readRun.get(item.run_id);
    if (person && item.retry_targets) {
      const targets = JSON.parse(item.retry_targets);
      person.devices = person.devices.filter(device => targets.includes(device.id));
      if (!targets.includes('email')) person.email = null;
    }
    if (!person || !wants(person, item.kind, run) || (!person.devices.length && !(person.email && person.options.email))) {
      discard.push(item);
      continue;
    }
    const payload = message(item, run);
    const key = person.id + ':' + payload.href + (run ? '' : item.kind) + ':' + (item.retry_targets ?? '');
    const group = groups.get(key) ?? { person, payload, items: [] };
    if (item.kind === 'failed') group.payload = payload;
    group.items.push(item);
    groups.set(key, group);
  }
  const due = [...groups.values()].filter(group => group.items[0].created <= at - 12000);
  const mark = db.prepare('UPDATE alert_queue SET sent = 1 WHERE user_id = ? AND event = ?');
  const claim = db.prepare('UPDATE alert_queue SET attempts = attempts + 1, retry_at = ? WHERE user_id = ? AND event = ?');
  transaction(() => {
    for (const item of discard) mark.run(item.user_id, item.event);
    for (const { items } of due) {
      for (const item of items) claim.run(at + 120000, item.user_id, item.event);
    }
    db.prepare('DELETE FROM alert_queue WHERE sent = 1 AND created < ?').run(at - 30 * 86400000);
  });
  const retry = db.prepare('UPDATE alert_queue SET retry_targets = ? WHERE user_id = ? AND event = ?');
  await Promise.all(due.map(async ({ person, payload, items }) => {
    if (items.length > 1) payload.body += ' And ' + (items.length - 1) + ' more.';
    let sent = 0;
    const failed = [];
    try { sent = await send(person, payload, { onFailure: id => failed.push(id) }); } catch { /* never log provider errors or endpoints */ }
    if (!sent) console.warn('No alert destination accepted the message.');
    // Retry twice, excluding destinations that already accepted the message.
    transaction(() => {
      for (const item of items) {
        if (item.attempts >= 2 || (sent && !failed.length)) mark.run(item.user_id, item.event);
        else if (failed.length) retry.run(JSON.stringify(failed), item.user_id, item.event);
      }
    });
  }));
}
