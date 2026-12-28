// The start page (public/js/home.js): which rows "Needs you" and "Working now" show. And the files the sign-in page may load.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';
import { needsYou, workingNow, usableProjects } from '../public/js/home.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-overview-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
process.env.RUNNER_SERVER = '';

const { db } = await import('../src/db.js');
const { isOpenPath } = await import('../src/auth.js');

after(async () => {
  db.close();
  await removeFolder(tmp);
});

const NOW = Date.parse('2026-12-29T12:00:00Z');
const HOUR = 3_600_000;
const ago = (hours) => new Date(NOW - hours * HOUR).toISOString();
const ready = { codex: { installed: true, loggedIn: true }, kimi: { installed: true, loggedIn: true } };
const settings = { has_api_key: true, openai_key_masked: 'x', openrouter_key_masked: 'x', auto_stand_in: true };
const project = (id, status, fields = {}) => ({
  id, name: `Project ${id}`, agent: 'kimi', sidebar_conversation_id: id * 10, queued: [],
  last_run: status && { status, started_at: ago(3), ended_at: ago(2), conversation_id: id * 10 }, ...fields,
});
const needs = (fields) => needsYou({ agents: ready, settings, agentsAvailability: {}, counts: { kimi: 1 }, ...fields }, NOW);

test('"Needs you" is empty while everything is fine', () => {
  assert.deepEqual(needs({ projects: [] }), []);
  assert.deepEqual(needs({ projects: [project(1, 'success'), project(2, null)] }), []);
});

test('it names projects whose last session failed or reached a limit, for 7 days, with a link to the chat', () => {
  const ended = (hours) => ({ last_run: { status: 'failed', started_at: ago(hours + 1), ended_at: ago(hours), conversation_id: 30 } });
  assert.deepEqual(needs({ projects: [project(1, 'failed'), project(2, 'limit_reached')] }).map((r) => [r.title, r.text, r.at, r.href]), [
    ['Project 1', 'Last session failed', ago(2), '#/project/1/chat/10'],
    ['Project 2', 'Last session reached a limit', ago(2), '#/project/2/chat/20'],
  ]);
  assert.equal(needs({ projects: [project(3, 'failed', ended(24 * 6))] }).length, 1);
  assert.deepEqual(needs({ projects: [project(3, 'failed', ended(24 * 8))] }), []);
});

test('it leaves out what waits for nobody', () => {
  assert.deepEqual(needs({ projects: [
    project(1, 'stopped'), // stopped by hand
    project(2, 'interrupted'), // the app continues it
    project(3, 'failed', { active_run_id: 9 }), // already at work again
    project(4, 'failed', { queued: [{ held_reason: null }] }), // the next message starts by itself
    project(5, 'failed', { queued: [{ held_reason: 'Waiting for Kimi: out of usage until today 21:00.' }] }), // so does this one
    project(6, 'failed', { sidebar_conversation_id: null }), // its chat was deleted
    project(7, 'failed', { sidebar_conversation_id: 71 }), // the same, and another chat is left
    project(8, 'failed', { run_blocked_reason: 'This agent is retired.' }),
  ] }), []);
});

test('it counts held messages, on the same row as a failed session', () => {
  const held = { held_reason: 'Held because the previous session failed.' };
  assert.deepEqual(needs({ projects: [project(1, 'success', { queued: [held] }), project(2, 'failed', { queued: [held, held] })] }).map((r) => [r.text, r.at]), [
    ['1 message waits for you to send it', null],
    ['Last session failed · 2 messages wait for you to send them', ago(2)],
  ]);
});

test('an agent that cannot work comes first, and only when it has work', () => {
  const availability = { codex: { agent: 'codex', available: false, reason: 'cap', until: '2027-01-01T00:00:00Z', projects: 2, takes_new_work_instead: 'kimi' } };
  const rows = needs({
    projects: [project(1, 'failed', { agent: 'claude' })],
    agents: { ...ready, kimi: { installed: true, loggedIn: false }, antigravity: { installed: false } },
    settings: { ...settings, has_api_key: false }, agentsAvailability: availability, counts: { kimi: 1, claude: 1, codex: 2 },
  });
  assert.deepEqual(rows.map((r) => [r.title, r.href]), [
    ['ChatGPT', '#/settings/chatgpt/monthly-cap'], ['Kimi', '#/settings/kimi'], ['Claude', '#/settings/claude'], ['Project 1', '#/project/1/chat/10'],
  ]);
  assert.match(rows[0].text, /^reached its monthly cap until .+\. Kimi takes its new work until then\.$/);
  assert.equal(rows[1].text, 'is not signed in.');
  assert.equal(rows[2].text, 'has no API key.');
});

test('while an agent is out, its row stands for the failed sessions of its projects', () => {
  const kimi = { agent: 'kimi', available: false, reason: 'usage', until: null, until_known: false, projects: 2 };
  assert.deepEqual(needs({ projects: [project(1, 'failed'), project(2, 'failed')], agentsAvailability: { kimi } }).map((r) => r.title), ['Kimi']);
});

test('"Working now" links to the chat the agent is in', () => {
  const busy = project(1, 'running', { active_run_id: 5, active_conversation_id: 12 });
  const chats = { 1: [{ id: 11, title: 'Old' }, { id: 12, title: 'Paint the fence' }] };
  assert.deepEqual(workingNow([busy, project(2, 'success')], chats).map((r) => [r.title, r.text, r.at, r.href]), [
    ['Project 1', 'Paint the fence', ago(3), '#/project/1/chat/12'],
  ]);
  assert.equal(workingNow([{ ...busy, active_conversation_id: null }])[0].href, '#/project/1');
});

test('the project picker offers what can take work, the latest activity first', () => {
  const list = [project(1, 'success', { last_run: { status: 'success', ended_at: ago(9) } }), project(2, 'success'), project(3, 'success', { run_blocked_reason: 'Retired.' })];
  assert.deepEqual(usableProjects(list).map((p) => p.id), [2, 1]);
});

test('the sign-in page may load every file its moving colours need, and nothing else opens with it', () => {
  const served = { '/vendor/paper-shaders/': 'node_modules/@paper-design/shaders/dist/', '/js/': 'public/js/' };
  const fileOf = (url) => {
    const [prefix, dir] = Object.entries(served).find(([start]) => url.startsWith(start));
    return path.join(ROOT, dir, url.slice(prefix.length));
  };
  const seen = new Set();
  const walk = (url) => {
    if (seen.has(url)) return;
    seen.add(url);
    assert.ok(isOpenPath('GET', url), `${url} is open before sign-in`);
    const source = fs.readFileSync(fileOf(url), 'utf8');
    for (const [, target] of source.matchAll(/^import\s[^;]*?from\s*["'](\.[^"']+)["']/gm)) walk(new URL(target, `http://x${url}`).pathname);
  };
  for (const url of ['/js/login.js', '/js/colours.js', '/vendor/paper-shaders/shader-mount.js', '/vendor/paper-shaders/shaders/mesh-gradient.js']) walk(url);
  for (const url of ['/js/home.js', '/js/motion.js', '/home.css', '/vendor/paper-shaders/index.js']) {
    assert.equal(isOpenPath('GET', url), false, url);
  }
});
