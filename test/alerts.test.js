import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';
import https from 'node:https';
import vm from 'node:vm';
import { EventEmitter, once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { removeFolder } from './fixtures/remove-folder.mjs';
import { alertsPage } from '../public/js/alerts.js';
import { SETTINGS_PAGES } from '../public/js/settingsCatalog.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subcrew-alerts-'));
process.env.RUNNER_DATA_DIR = path.join(root, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(root, 'projects');
process.env.RUNNER_SERVER = '1';
process.env.RUNNER_PUBLIC_URL = 'https://app.example.test';
const { app } = await import('../src/server.js');
const { runEndReason } = await import('../src/activity.js');
const { emit } = await import('../src/events.js');
const { startAlerts, checkDisk } = await import('../src/alertWatcher.js');
const { db, now } = await import('../src/db.js');
const { createSession, insertUser, SESSION_COOKIE } = await import('../src/auth.js');
const { getSetting, setSetting, publicSettings } = await import('../src/settings.js');
const { pushTarget, checkSubscription, sendPush } = await import('../src/push.js');
const { recipient, queueRun, noteOutage, queueRelease, flushAlerts, deliver } = await import('../src/alerts.js');
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(async () => {
  await new Promise(done => server.close(done));
  db.close();
  removeFolder(root);
});

const people = ['owner', 'member', 'member'].map((role, i) => insertUser({
  name: role, email: 'account' + i + '@example.test', passwordHash: 'unused', role, emailProvenAt: now(),
}));
const [owner, member, other] = people;
db.prepare('INSERT INTO projects(name, folder, created_at, conversation_id) VALUES (?, ?, ?, ?)').run('Garden', root, now(), 111);

beforeEach(() => {
  db.exec('DELETE FROM alert_preferences; DELETE FROM alert_outages; DELETE FROM runs;');
  setSetting('mail_on', false);
});
function device(user) {
  db.prepare('INSERT OR IGNORE INTO alert_preferences(user_id) VALUES (?)').run(user.id);
  db.prepare('INSERT INTO alert_devices(user_id,label,endpoint,keys,added) VALUES (?,?,?,?,?)')
    .run(user.id, 'Browser', 'https://notify.example.test/' + user.id, '{}', now());
}
function run(status = 'success', trigger = 'chat', kind = 'web', reason = status) {
  return Number(db.prepare(`INSERT INTO runs (project_id, conversation_id, trigger, started_at, started_by_kind, started_by_id,
    status, agent, end_reason, error, summary) VALUES (1, 42, ?, ?, ?, ?, ?, 'codex', ?, '/private/path', 'private message')`)
    .run(trigger, now(), kind, 'user:' + member.id, status, reason).lastInsertRowid);
}
async function collect() {
  const sent = [];
  await flushAlerts(async (p, alert) => sent.push({ id: p.id, ...alert }), Date.now() + 15000);
  return sent;
}
function browser(user) {
  const token = createSession({}, user ? { userId: user.id } : 'guest');
  return async (method = 'GET', suffix = '', body) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/alerts' + suffix, {
      method, headers: { Cookie: SESSION_COOKIE + '=' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
}

test('off by default, then only in-app chat completions unless enabled, personal for Members', async t => {
  queueRun(run());
  assert.deepEqual(await collect(), []);
  people.forEach(device);
  for (const [trigger, kind] of [['schedule', 'schedule'], ['continue', 'computer'], ['chat', 'mcp'], ['manual', 'web']]) {
    queueRun(run('success', trigger, kind));
  }
  for (const status of ['running', 'skipped', 'stopped', 'interrupted']) queueRun(run(status));
  assert.deepEqual(await collect(), []);
  const id = run();
  t.after(startAlerts());
  emit('run-updated', { runId: id, status: 'success' });
  emit('run-updated', { runId: id, status: 'success' });
  assert.deepEqual(await collect(), [owner, member].map(user => ({
    id: user.id, title: 'Garden', body: 'The agent finished the work.', href: '#/project/1/chat/42',
  })));
  queueRun(id);
  assert.deepEqual(await collect(), []);
  assert.equal((await browser(owner)('PUT', '', { automatic: true })).status, 200);
  queueRun(run('success', 'chat', 'mcp'));
  assert.deepEqual((await collect()).map(m => m.id), [owner.id]);
});

test('automatic check fixes are quiet, a final failure alerts the owner like a failed session', async () => {
  device(owner);
  const first = run();
  db.prepare("UPDATE runs SET check_status = 'failed', check_queue_id = 17 WHERE id = ?").run(first);
  queueRun(first);
  assert.deepEqual(await collect(), []);
  const last = run('failed', 'chat', 'mcp', 'error');
  db.prepare("UPDATE runs SET check_status = 'failed' WHERE id = ?").run(last);
  queueRun(last);
  assert.deepEqual((await collect()).map(m => m.id), [owner.id]);
});

test('burst groups stay in their chat, omit private text and recheck permissions and switches', async () => {
  people.forEach(device);
  queueRun(run());
  queueRun(run('limit_reached', 'chat', 'web', 'stuck'));
  await browser(member)('PUT', '', { failed: false, finished: false });
  await flushAlerts(async () => assert.fail('sent too early'));
  assert.deepEqual(await collect(), [{ id: owner.id, title: 'Garden', body: 'The session got stuck. And 1 more.', href: '#/project/1/chat/42' }]);
  queueRun(run('failed', 'schedule', 'schedule'));
  db.prepare("UPDATE users SET role='member' WHERE id=?").run(owner.id);
  assert.deepEqual(await collect(), []);
  db.prepare("UPDATE users SET role='owner' WHERE id=?").run(owner.id);
});

test('usage and sign-in report once per outage, also across the run and watcher', async () => {
  people.forEach(device);
  queueRun(run('limit_reached', 'chat', 'web', 'usage_limit'));
  noteOutage('codex', 'usage');
  noteOutage('codex', 'usage');
  const usage = await collect();
  assert.equal(usage.length, 2);
  assert.match(usage[0].body, /usage/);
  const reason = runEndReason({ status: 'failed', error: 'Codex CLI is installed but not signed in with ChatGPT.' });
  assert.equal(reason, 'auth');
  queueRun(run('failed', 'chat', 'web', reason));
  assert.ok((await collect()).every(m => m.body === 'The agent needs sign-in.'));
  noteOutage('kimi', 'auth');
  noteOutage('kimi', 'auth');
  assert.deepEqual(await collect(), [{ id: owner.id, title: 'Subcrew', body: 'Kimi needs sign-in.', href: '#/settings/kimi' }]);
  noteOutage('kimi', undefined);
  noteOutage('kimi', 'auth');
  assert.equal((await collect()).length, 1);
});

test('release CLI persists reports once, only for owners', async () => {
  people.forEach(device);
  execFileSync(process.execPath, ['src/cli.js', 'alert-failure', 'release', 'abcdef']);
  queueRelease('release', 'abcdef');
  queueRelease('update', 'program');
  const messages = await collect();
  assert.deepEqual(messages.map(m => m.id), [owner.id, owner.id]);
  assert.match(messages[0].body, /release failed/);
  assert.match(messages[1].body, /update failed/);
});

test('push rejects local addresses, mixed DNS and alternate schemes and pins a public reply', async () => {
  const good = { address: '8.8.8.8', family: 4 };
  for (const url of ['http://push.test/a', 'https://localhost/a', 'https://[::1]/', 'https://127.1/', 'https://2130706433/',
    'https://example.test:444/', 'https://a@push.test/']) await assert.rejects(pushTarget(url, async () => [good]));
  for (const address of ['127.0.0.1', '10.0.0.1', '172.20.1.1', '192.168.0.2', '169.254.169.254', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1']) {
    await assert.rejects(pushTarget('https://push.test/id', async () => [good, { address }]));
  }
  const pinned = await pushTarget('https://push.test/id', async () => [good]);
  pinned.lookup('push.test', { all: true }, (error, answers) => assert.deepEqual(answers, [good]));
});

test('push checks DNS again after enrollment and refuses a changed private address before connection', async t => {
  let address = '8.8.8.8';
  t.mock.method(dns, 'lookup', async () => [{ address, family: 4 }]);
  const connect = t.mock.method(https, 'request', () => assert.fail('unexpected connection'));
  const subscription = await checkSubscription({
    endpoint: 'https://push.example.test/device',
    keys: { auth: randomBytes(16).toString('base64url'), p256dh: generateVAPIDKeys().publicKey },
  });
  address = '10.0.0.1';
  await assert.rejects(sendPush(subscription, {}), /Invalid push address/);
  assert.equal(connect.mock.callCount(), 0);
});

test('real browser routes, encrypted test push, no exposed subscriptions, removal and session revocation', async t => {
  const api = browser(member);
  assert.equal((await browser(null)()).status, 403);
  assert.equal((await api('PUT', '', { release: true })).status, 400);
  assert.equal((await api('PUT', '', { email: true })).status, 400);
  const initial = (await api()).data;
  assert.equal(initial.publicKey.length, 87);
  assert.equal(publicSettings().vapid_key, undefined);
  assert.ok(!JSON.stringify(initial).includes(JSON.parse(getSetting('vapid_key')).privateKey));
  assert.equal((await api('POST', '/test')).status, 400);
  const keys = { auth: randomBytes(16).toString('base64url'), p256dh: generateVAPIDKeys().publicKey };
  const sub = { endpoint: 'https://push.example.test/device', keys };
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  assert.equal((await api('POST', '/devices', { ...sub, endpoint: 'https://127.1/' })).status, 400);
  const add = async () => {
    const { data, status } = await api('POST', '/devices', sub);
    assert.equal(status, 200);
    assert.equal(data.devices.length, 1);
    assert.doesNotMatch(JSON.stringify(data), /endpoint|p256dh/);
    return data.devices[0].id;
  };
  await add();
  const id = await add();
  await browser(other)('DELETE', '/devices/' + id);
  assert.equal((await api()).data.devices.length, 1);
  let encrypted = false;
  t.mock.method(https, 'request', (url, opts, callback) => {
    const req = new EventEmitter();
    req.end = body => {
      encrypted = opts.method === 'POST' && !!opts.headers.Authorization && !body.includes('test alert') && opts.agent === false;
      callback({ statusCode: 201, destroy() {} });
    };
    return req;
  });
  assert.equal((await api('POST', '/test')).status, 200);
  assert.ok(encrypted);
  assert.equal((await api('DELETE', '/devices/' + id)).data.devices.length, 0);
  await add();
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(member.id);
  assert.equal(recipient(member.id).devices.length, 0);
});

test('email uses the account and app settings, dead devices and deleted people disappear', async () => {
  const user = insertUser({ name: 'Temporary', role: 'member', email: 'temp@example.test', emailProvenAt: now(), passwordHash: 'unused' });
  device(user);
  setSetting('smtp_user', 'app@example.test');
  setSetting('smtp_password', randomBytes(16).toString('hex'));
  setSetting('mail_on', true);
  assert.equal((await browser(user)('PUT', '', { email: true })).status, 200);
  const mail = [];
  const send = async () => deliver(recipient(user.id), { title: 'Garden', body: 'Finished.', href: '#/project/1/chat/42' },
    { push: async () => 410, mail: async item => mail.push(item) });
  assert.equal(await send(), 1);
  assert.equal(mail[0].to, user.email);
  assert.ok(mail[0].text.includes('https://app.example.test/#/project/1/chat/42'));
  assert.equal(recipient(user.id).devices.length, 0);
  setSetting('mail_on', false);
  assert.equal(await send(), 0);
  db.prepare('UPDATE users SET email = ? WHERE id = ?').run('changed@example.test', user.id);
  assert.equal(recipient(user.id).options.email, false);
  device(user);
  db.prepare('DELETE FROM users WHERE id=?').run(user.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM alert_devices').get().n, 0);
});

test('settings use named switches, iPhone guidance and role-specific controls', () => {
  const page = alertsPage({ serverMode: true, me: member });
  assert.match(page, /Home Screen/);
  assert.match(page, /Turn on for this device/);
  assert.match(page, /Send a test alert/);
  assert.match(page, /for="alert-finished"/);
  assert.doesNotMatch(page, /alert-release|alert-update|alert-automatic/);
  assert.match(alertsPage({ serverMode: true, me: owner }), /alert-release/);
  assert.doesNotMatch(alertsPage({ serverMode: false }), /alert-email/);
  const listeners = {};
  const opened = [];
  const self = {
    addEventListener(type, fn) { listeners[type] = fn; },
    location: { origin: 'https://app.example.test' },
    clients: { matchAll: async () => [], openWindow(url) { opened.push(url); } },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../public/alerts-sw.js', import.meta.url), 'utf8'), { self, URL });
  const click = data => new Promise(resolve => listeners.notificationclick({
    notification: { data, close() {} }, waitUntil: resolve,
  }));
  return Promise.all([click('#/project/1/chat/42'), click('https://outside.test')]).then(() => {
    assert.deepEqual(opened, ['https://app.example.test/#/project/1/chat/42', 'https://app.example.test/']);
  });
});

test('a later chat gets its own grouping window even when a release is due', async () => {
  device(owner);
  queueRelease('release', 'due');
  db.exec('UPDATE alert_queue SET created = created - 15000');
  queueRun(run());
  const sent = [];
  await flushAlerts(async (_, payload) => sent.push(payload.href));
  assert.deepEqual(sent, ['#/']);
  queueRun(run());
  const later = await collect();
  assert.equal(later.length, 1);
  assert.match(later[0].body, /1 more/);
});

test('outage deduplication handles either arrival order and keeps unrelated problems', async () => {
  device(owner);
  noteOutage('codex', 'usage');
  assert.equal((await collect()).length, 1);
  queueRun(run('limit_reached', 'chat', 'web', 'usage_limit'));
  assert.deepEqual(await collect(), []);
  noteOutage('codex', 'auth');
  queueRun(run('limit_reached', 'chat', 'web', 'credit'));
  assert.ok((await collect()).some(m => m.body.includes('sign-in')));
});

test('a recovered outage does not send a stale alert and a new outage can alert again', async () => {
  device(owner);
  queueRun(run('failed', 'chat', 'web', 'auth'));
  noteOutage('codex', 'auth');
  assert.equal((await collect()).length, 1);
  noteOutage('codex', undefined);
  noteOutage('codex', 'auth');
  assert.equal((await collect()).length, 1);
  noteOutage('kimi', 'auth');
  noteOutage('kimi', undefined);
  assert.deepEqual(await collect(), []);
});

test('temporary delivery failures are retried without resending successful alerts', async t => {
  people.forEach(device);
  queueRun(run());
  t.mock.method(console, 'warn', () => {});
  const at = Date.now() + 15000;
  const calls = [];
  const send = async person => {
    calls.push(person.id);
    return person.id === owner.id && calls.length === 1 ? 0 : 1;
  };
  await flushAlerts(send, at);
  await flushAlerts(send, at + 1000);
  assert.deepEqual(calls, [owner.id, member.id]);
  await flushAlerts(send, at + 120000);
  await flushAlerts(send, at + 240000);
  assert.deepEqual(calls, [owner.id, member.id, owner.id]);
});

test('a changed, unconfirmed address cannot receive project names', async () => {
  setSetting('smtp_user', 'app@example.test');
  setSetting('smtp_password', randomBytes(16).toString('hex'));
  setSetting('mail_on', true);
  const api = browser(member);
  assert.equal((await api('PUT', '', { email: true })).status, 200);
  const { email, email_proven_at } = db.prepare('SELECT * FROM users WHERE id = ?').get(member.id);
  try {
    db.prepare('UPDATE users SET email = ?, email_proven_at = NULL WHERE id = ?').run('typo@example.test', member.id);
    assert.equal(recipient(member.id).options.email, false);
    assert.equal((await api('PUT', '', { email: true })).status, 400);
    assert.equal(recipient(member.id).email, null);
  } finally {
    db.prepare('UPDATE users SET email = ?, email_proven_at = ? WHERE id = ?').run(email, email_proven_at, member.id);
  }
});

test('a damaged signing file never reaches a browser or error log', async t => {
  const previous = getSetting('vapid_key');
  t.after(() => setSetting('vapid_key', previous));
  const warnings = [];
  t.mock.method(console, 'error', text => warnings.push(text));
  setSetting('vapid_key', 'broken-file-content');
  const response = await browser(member)();
  assert.ok(!JSON.stringify([response, warnings]).includes('broken-'));
});

test('script tokens cannot read or change alerts even alongside an owner cookie', async () => {
  const { createAccessToken } = await import('../src/auth.js');
  const { token } = createAccessToken('fixture', owner.id);
  const cookie = SESSION_COOKIE + '=' + createSession({}, { userId: owner.id });
  for (const method of ['GET', 'PUT']) {
    for (const Cookie of ['', cookie]) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/alerts', {
        method, headers: { Cookie, Authorization: 'Bearer ' + token },
      });
      assert.ok([401, 403].includes(response.status));
    }
  }
});

test('a project overlapping app data cannot export subscriptions through database files', async () => {
  const { makeBackup } = await import('../src/backup.js');
  const { DATA_DIR, DB_BACKUP_DIR, backupDatabaseIfDue } = await import('../src/db.js');
  const { buffer } = await import('node:stream/consumers');
  device(owner);
  queueRelease('update', 'sample');
  backupDatabaseIfDue();
  for (const dir of [DATA_DIR, DB_BACKUP_DIR]) {
    db.prepare('UPDATE projects SET folder = ? WHERE id = 1').run(dir);
    try {
      const zip = await buffer(makeBackup({ withFiles: true }).outputStream);
      assert.ok(!zip.includes('app.db') && !zip.includes('vapid.key') && !/app-\d{4}-\d\d-\d\d\.db/.test(zip.toString('latin1')));
    } finally {
      db.prepare('UPDATE projects SET folder = ? WHERE id = 1').run(root);
    }
  }
});

test('the deployed signing key path in the handover follows the container data directory', () => {
  const data = fs.readFileSync('Dockerfile', 'utf8').match(/RUNNER_DATA_DIR=(\S+)/)[1];
  assert.ok(fs.readFileSync('deploy/HANDOVER.md', 'utf8').includes(data + '/vapid.key'));
});

test('after a restart, a claimed alert is retried once and a sent alert stays sent', async () => {
  device(owner);
  const id = run();
  queueRun(id);
  const child = code => execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { flushAlerts } from './src/alerts.js';" + code], { timeout: 10000 });
  child('await flushAlerts(() => process.exit(0), Date.now() + 15000)');
  assert.deepEqual(await collect(), []);
  const sent = [];
  await flushAlerts(async (_, payload) => sent.push(payload.href), Date.now() + 150000);
  assert.deepEqual(sent, ['#/project/1/chat/42']);
  queueRun(id);
  child('await flushAlerts(() => process.exit(1), Date.now() + 300000)');
});

test('a temporary push error on one device retries only that device', async () => {
  device(owner);
  db.prepare("INSERT INTO alert_devices(user_id,label,endpoint,keys,added) VALUES (?,?,?,?,?)")
    .run(owner.id, 'Phone', 'https://notify.example.test/phone', '{}', now());
  queueRun(run());
  const attempts = [];
  const send = (person, payload, options) => deliver(person, payload, {
    ...options,
    push: async ({ endpoint }) => {
      const phone = endpoint.endsWith('/phone');
      attempts.push(phone ? 'phone' : 'desktop');
      return phone && attempts.filter(a => a === 'phone').length === 1 ? 503 : 201;
    },
  });
  const at = Date.now() + 15000;
  await flushAlerts(send, at);
  assert.deepEqual(attempts.slice().sort(), ['desktop', 'phone']);
  // A fresh process sees only the failed destination as due.
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { flushAlerts } from './src/alerts.js';
    await flushAlerts(({ devices }) => {
      process.exit(devices.length === 1 && devices[0].label === 'Phone' ? 0 : 1);
    }, ${at + 120000});
    process.exit(1);
  `], { timeout: 10000 });
  await flushAlerts(send, at + 240000);
  await flushAlerts(send, at + 360000);
  assert.deepEqual(attempts.slice(2), ['phone']);
});

const GB = 1024 ** 3;
const DISK_BODY = "The server's disk is almost full. Less than 10 GB is free.";
const diskOutage = () => db.prepare('SELECT reason FROM alert_outages WHERE agent = ?').get('disk');

test('disk alert warns once below 10 GB, holds through 11 GB, survives restart and re-arms above 12 GB', async (t) => {
  device(owner);
  device(member);
  let free = 9 * GB;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: free, bsize: 1 }));

  checkDisk();
  const expected = [{ id: owner.id, title: 'Subcrew', body: DISK_BODY, href: '#/settings/alerts' }];
  assert.deepEqual(await collect(), expected, 'owner alerted once, member gets none');
  assert.equal(diskOutage()?.reason, 'low');

  checkDisk();
  assert.deepEqual(await collect(), [], 'still below 10 GB does not repeat');
  free = 11 * GB;
  checkDisk();
  assert.deepEqual(await collect(), [], '11 GB does not re-arm or repeat');
  free = 9.5 * GB;
  checkDisk();
  assert.deepEqual(await collect(), [], 'dipping under 10 GB again without passing 12 GB does not repeat');

  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    fs.statfsSync = () => ({ bavail: 9.5 * 1024 ** 3, bsize: 1 });
    const { checkDisk } = await import('./src/alertWatcher.js');
    const { db } = await import('./src/db.js');
    checkDisk();
    db.close();
  `], { timeout: 15000 });
  assert.deepEqual(await collect(), [], 'alerted low state survives a restart');

  free = 12 * GB;
  checkDisk();
  assert.deepEqual(await collect(), [], 'exactly 12 GB is not above 12 GB');
  free = 12.5 * GB;
  checkDisk();
  assert.equal(diskOutage(), undefined, 'above 12 GB clears the outage');
  free = 9 * GB;
  checkDisk();
  assert.deepEqual(await collect(), expected, 'below 10 GB again after recovery alerts anew');
});

test('disk alert drops an unsent message on recovery and ignores statfs failures', (t) => {
  device(owner);
  let fail = false;
  let free = 9 * GB;
  t.mock.method(fs, 'statfsSync', () => {
    if (fail) throw new Error('statfs unsupported');
    return { bavail: free, bsize: 1 };
  });
  return (async () => {
    fail = true;
    checkDisk();
    assert.deepEqual(await collect(), []);
    assert.equal(diskOutage(), undefined);
    const { diagnostics, freeDiskBytes } = await import('../src/system.js');
    assert.equal(freeDiskBytes(), null);
    assert.equal((await diagnostics()).free_disk_gb, null);

    fail = false;
    assert.equal(freeDiskBytes(), 9 * GB);
    assert.equal((await diagnostics()).free_disk_gb, 9);
    checkDisk();
    assert.equal(diskOutage()?.reason, 'low');
    assert.ok(db.prepare("SELECT 1 FROM alert_queue WHERE kind = 'disk' AND sent = 0").get());

    free = 12.2 * GB;
    checkDisk();
    assert.equal(diskOutage(), undefined);
    assert.deepEqual(await collect(), [], 'unsent disk alert dropped when space came back');
  })();
});

test('disk alert is owners-only, on by default over saved options, and not used up without a subscriber or with option off', async (t) => {
  let free = 9 * GB;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: free, bsize: 1 }));

  checkDisk();
  assert.deepEqual(await collect(), []);
  assert.equal(diskOutage(), undefined, 'nobody subscribed does not use up the alert');

  device(member);
  checkDisk();
  assert.deepEqual(await collect(), [], 'only a member subscribed still does not use it up');
  assert.equal(diskOutage(), undefined);

  db.prepare('INSERT INTO alert_preferences(user_id, options) VALUES (?, ?)').run(owner.id, JSON.stringify({ agent: true }));
  device(owner);
  assert.equal(recipient(owner.id).options.disk, true, 'defaults merge into previously saved options');

  checkDisk();
  const expected = [{ id: owner.id, title: 'Subcrew', body: DISK_BODY, href: '#/settings/alerts' }];
  assert.deepEqual(await collect(), expected, 'owner subscribing later while still low gets the alert');

  free = 13 * GB;
  checkDisk();
  assert.deepEqual(await collect(), []);
  assert.equal((await browser(owner)('PUT', '', { disk: false })).status, 200);
  free = 9 * GB;
  checkDisk();
  assert.deepEqual(await collect(), [], 'option off gives no alert');
  assert.equal(diskOutage(), undefined);

  assert.equal((await browser(owner)('PUT', '', { disk: true })).status, 200);
  checkDisk();
  assert.deepEqual(await collect(), expected);

  assert.equal((await browser(member)('PUT', '', { disk: true })).status, 400);
  assert.equal((await browser(member)('PUT', '', { disk: false })).status, 400);
  assert.doesNotMatch(alertsPage({ serverMode: true, me: member }), /alert-disk/);
  assert.match(alertsPage({ serverMode: true, me: owner }), /alert-disk/);
  assert.doesNotMatch(alertsPage({ serverMode: false, me: owner }), /alert-disk/);
  const rows = SETTINGS_PAGES.alerts.rows;
  const at = rows.findIndex(r => r.id === 'disk');
  assert.equal(rows[at - 1]?.id, 'update');
  assert.deepEqual(rows[at], { id: 'disk', name: 'Server disk almost full', description: 'When less than 10 GB is free.', forRole: 'owner' });
});

test('the minute timer checks disk even when agent alerts are off, and disk checks stay web-only', async (t) => {
  device(owner);
  assert.equal((await browser(owner)('PUT', '', { agent: false })).status, 200);
  t.mock.method(fs, 'statfsSync', () => ({ bavail: 8 * GB, bsize: 1 }));

  const intervals = [];
  const realSetInterval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    intervals.push({ fn, ms });
    return realSetInterval(() => {}, 2_000_000_000).unref();
  });
  const stop = startAlerts();
  try {
    const minute = intervals.find(i => i.ms === 60000);
    assert.ok(minute, 'existing 60 second timer registered');
    minute.fn();
    const sent = await collect();
    assert.deepEqual(sent, [{ id: owner.id, title: 'Subcrew', body: DISK_BODY, href: '#/settings/alerts' }]);
  } finally {
    stop();
  }

  const childEnv = {
    ...process.env,
    RUNNER_SERVER: '0',
    RUNNER_DATA_DIR: path.join(root, 'desktop-alert-data'),
    RUNNER_PROJECTS_DIR: path.join(root, 'desktop-alert-projects'),
  };
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    fs.statfsSync = () => ({ bavail: 5 * 1024 ** 3, bsize: 1 });
    const { db } = await import('./src/db.js');
    const { checkDisk, startAlerts } = await import('./src/alertWatcher.js');
    checkDisk();
    const stop = startAlerts();
    stop();
    const outages = db.prepare("SELECT COUNT(*) AS n FROM alert_outages WHERE agent = 'disk'").get().n;
    const queued = db.prepare("SELECT COUNT(*) AS n FROM alert_queue WHERE kind = 'disk'").get().n;
    db.close();
    console.log(JSON.stringify({ outages, queued }));
  `], { env: childEnv, encoding: 'utf8', timeout: 15000 });
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1)), { outages: 0, queued: 0 });
});
