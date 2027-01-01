// Context size readers (Codex rollout last_token_usage, Kimi wire.jsonl step.end via session_index.jsonl) with small
// made-up files, plus runs.context_tokens migration on an old database and the setting's home, backup and owner rules.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subcrew-ctx-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_SERVER = '';

const { readCodexContextTokens, codexContextTokensOfText } = await import('../src/credits.js');
const { readKimiContextTokens, kimiContextTokensOfText, kimiContextWireFile } = await import('../src/agents/kimiRecord.js');
const { DEFAULTS, getSetting, setSetting, publicSettings } = await import('../src/settings.js');
const { PORTABLE_SETTINGS, SECRET_SETTINGS, LOCAL_SETTINGS } = await import('../src/backup.js');
const { db } = await import('../src/db.js');
const { settingsPageHtml } = await import('../public/js/settingsPages.js');
const { SETTINGS_PAGES, searchSettings, settingsAvailable } = await import('../public/js/settingsCatalog.js');
const { MEMBER_WRITE_ROUTES, OWNER_ONLY_WRITE_ROUTES, routeIn } = await import('../src/memberLimits.js');

after(() => {
  db.close();
  removeFolder(tmp);
});

const tid = '01a22c4d-af2a-7df2-bf8c-598b23a55da8';

function codexFile(home, id = tid, day = '2026-12-20', compressed = false) {
  const [y, m, d] = day.split('-');
  const dir = path.join(home, 'sessions', y, m, d);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `rollout-2026-12-20T10-00-00-${id}.jsonl${compressed ? '.zst' : ''}`);
}
const writeLines = (file, lines) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
};
const tokenCount = (inputTokens, cachedInputTokens = 0, info = {}) => ({
  timestamp: '2026-12-20T10:00:01.000Z',
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: {
      total_token_usage: { input_tokens: 8_888_888, cached_input_tokens: 8_800_000, output_tokens: 50_000 },
      last_token_usage: { input_tokens: inputTokens, cached_input_tokens: cachedInputTokens, output_tokens: 42, total_tokens: inputTokens + 42 },
      model_context_window: 400_000,
      ...info,
    },
  },
});

test('Codex: context size is last_token_usage.input_tokens (total input incl. cached) of last token_count with it', async () => {
  const home = path.join(tmp, 'codex-basic');
  writeLines(codexFile(home), [
    { type: 'turn_context', payload: {} },
    tokenCount(12_000, 500),
    { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: {} } },
    tokenCount(135_500, 130_000),
    { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 3 } } } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { output_tokens: 3 } } } },
  ]);
  assert.equal(await readCodexContextTokens(home, tid), 135_500, 'input_tokens already includes cached_input_tokens and total_token_usage is ignored');

  assert.equal(codexContextTokensOfText(JSON.stringify({ type: 'token_count', info: { last_token_usage: { input_tokens: 77 } } })), 77);
});

test('Codex: after compaction the next model call counts', async () => {
  const home = path.join(tmp, 'codex-compact');
  writeLines(codexFile(home), [
    tokenCount(210_000, 205_000),
    { type: 'event_msg', payload: { type: 'context_compacted' } },
    tokenCount(38_500, 12_000),
  ]);
  assert.equal(await readCodexContextTokens(home, tid), 38_500);
});

test('Codex: reads only the tail of the file, and .zst files when small', async () => {
  const home = path.join(tmp, 'codex-tail');
  const farOld = tokenCount(999_999, 0);
  const filler = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(8_000) } });
  // Only an early token_count, more than 512 KB from the end: must not be read.
  writeLines(codexFile(home, tid, '2026-12-20'), [farOld, ...Array.from({ length: 80 }, () => filler)]);
  assert.equal(await readCodexContextTokens(home, tid), null, 'reader does not scan old parts of a huge rollout file');

  const home2 = path.join(tmp, 'codex-tail2');
  writeLines(codexFile(home2, tid, '2026-12-20'), [farOld, ...Array.from({ length: 80 }, () => filler), tokenCount(41_000, 40_000)]);
  assert.equal(await readCodexContextTokens(home2, tid), 41_000);

  if (typeof zlib.zstdCompressSync === 'function') {
    const zhome = path.join(tmp, 'codex-zst');
    const text = [tokenCount(10_000), tokenCount(150_250, 149_000)].map((l) => JSON.stringify(l)).join('\n') + '\n';
    fs.writeFileSync(codexFile(zhome, tid, '2026-12-20', true), zlib.zstdCompressSync(Buffer.from(text)));
    assert.equal(await readCodexContextTokens(zhome, tid), 150_250);
  }
});

test('Codex: broken, missing, partial or invalid records give null and never throw', async () => {
  const home = path.join(tmp, 'codex-broken');
  assert.equal(await readCodexContextTokens(path.join(tmp, 'no-such-codex-home'), tid), null);
  for (const badId of ['../escape', 'short', '', null, undefined]) assert.equal(await readCodexContextTokens(home, badId), null);

  const f = codexFile(home, '11111111-2222-3333-4444-555555555555');
  writeLines(f, ['{"type":"event_msg","payload":{"type":"token_count",', '{"broken":']);
  assert.equal(await readCodexContextTokens(home, '11111111-2222-3333-4444-555555555555'), null, 'all broken lines -> null');

  fs.appendFileSync(f, JSON.stringify(tokenCount(50_000)) + '\n');
  const cut = JSON.stringify(tokenCount(60_000)).slice(0, -20);
  fs.appendFileSync(f, cut); // cut last line, no newline
  assert.equal(await readCodexContextTokens(home, '11111111-2222-3333-4444-555555555555'), 50_000, 'cut tail line skipped, previous good one found');

  writeLines(codexFile(home, '99999999-2222-3333-4444-555555555555'), [
    tokenCount(40_000),
    tokenCount('not-a-number'),
    tokenCount(70_000, 0, { last_token_usage: { input_tokens: null } }),
  ]);
  assert.equal(await readCodexContextTokens(home, '99999999-2222-3333-4444-555555555555'), 40_000, 'non-numeric or null input_tokens skipped');
});

const sid = 'session_test_0001_abcd';
const stepEnd = (inputOther, inputCacheCreation, inputCacheRead, extra = {}) => ({
  type: 'context.append_loop_event',
  agentId: 'main',
  event: { type: 'step.end', turnId: '1', step: 1, usage: { inputOther, output: 77, inputCacheCreation, inputCacheRead }, ...extra },
});
const writeIndex = (kimiHome, entries) => {
  fs.mkdirSync(kimiHome, { recursive: true });
  writeLines(path.join(kimiHome, 'session_index.jsonl'), entries);
};
const wireIn = (dir) => path.join(dir, 'agents', 'main', 'wire.jsonl');

test('Kimi: finds main wire.jsonl via session_index sessionDir and sums the three input fields of the last step.end', () => {
  const home = path.join(tmp, 'kimi-basic');
  // A decoy session folder that a directory scan would pick first (alphabetically earlier), plus decoy sub-agent file.
  writeLines(wireIn(path.join(home, 'sessions', 'wd_aaa_decoy', sid)), [stepEnd(500_000, 0, 0)]);
  const realDir = path.join(home, 'sessions', 'custom-workdir-name', sid);
  const mainWire = wireIn(realDir);
  writeLines(mainWire, [
    { type: 'turn.prompt', turnId: 1, trigger: 'normal', agentId: 'main' },
    stepEnd(1_000, 2_000, 130_000), // 133,000
    { type: 'context.append_loop_event', agentId: 'main', event: { type: 'content.part', part: { type: 'text', text: 'working' } } },
    stepEnd(5_000, 10_000, 140_000), // 155,000
    { type: 'context.append_loop_event', agentId: 'subagent', event: { type: 'step.end', usage: { inputOther: 999_999, inputCacheCreation: 0, inputCacheRead: 0 } } },
    { type: 'context.append_loop_event', agentId: 'main', event: { type: 'step.end', usage: null } },
    { type: 'turn.ended', turnId: 1, reason: 'completed', agentId: 'main' },
  ]);
  writeLines(path.join(realDir, 'agents', 'sub', 'wire.jsonl'), [stepEnd(777_777, 0, 0)]);
  writeIndex(home, [
    '{"broken json line',
    { sessionId: 'session_other', sessionDir: path.join(home, 'sessions', 'wd_aaa_decoy', sid) },
    { sessionId: sid, sessionDir: realDir, workDir: '/somewhere/project' },
  ]);

  assert.equal(readKimiContextTokens(home, sid), 155_000, 'sum of inputOther + inputCacheCreation + inputCacheRead of last valid main step.end');
  assert.equal(kimiContextWireFile(home, sid), mainWire);
  assert.equal(kimiContextTokensOfText(JSON.stringify(stepEnd(10, 20, 30))), 60);
  assert.equal(kimiContextTokensOfText(JSON.stringify(stepEnd(10, undefined, 30))), 40, 'missing optional cache part counts as 0');
});

test('Kimi: after compaction the next model call counts', () => {
  const home = path.join(tmp, 'kimi-compact');
  const realDir = path.join(home, 'sessions', 'wd_proj', sid);
  writeLines(wireIn(realDir), [
    stepEnd(10_000, 0, 240_000),
    { type: 'context.compact', agentId: 'main' },
    stepEnd(1_500, 25_000, 3_500), // 30,000
  ]);
  writeIndex(home, [{ sessionId: sid, sessionDir: realDir }]);
  assert.equal(readKimiContextTokens(home, sid), 30_000);
});

test('Kimi: reads only the end of wire.jsonl', () => {
  const home = path.join(tmp, 'kimi-tail');
  const realDir = path.join(home, 'sessions', 'wd_proj', sid);
  const filler = JSON.stringify({ type: 'context.append_loop_event', agentId: 'main', event: { type: 'content.part', part: { text: 'x'.repeat(8_000) } } });
  writeLines(wireIn(realDir), [stepEnd(900_000, 0, 0), ...Array.from({ length: 80 }, () => filler)]);
  writeIndex(home, [{ sessionId: sid, sessionDir: realDir }]);
  assert.equal(readKimiContextTokens(home, sid), null, 'a step.end more than 512 KB before the end is not read');

  fs.appendFileSync(wireIn(realDir), JSON.stringify(stepEnd(200, 100, 130_000)) + '\n');
  assert.equal(readKimiContextTokens(home, sid), 130_300);
});

test('Kimi: broken, missing, tombstone and missing sessionDir entries give null, never throw', () => {
  const home = path.join(tmp, 'kimi-broken');
  assert.equal(readKimiContextTokens(path.join(tmp, 'no-such-kimi-home'), sid), null);
  writeIndex(home, ['not json', '{"sessionId":', { sessionId: sid }]);
  assert.equal(readKimiContextTokens(home, sid), null, 'entry without sessionDir gives null');
  assert.equal(readKimiContextTokens(home, 'session_missing_id'), null);

  const realDir = path.join(home, 'sessions', 'wd_x', sid);
  writeIndex(home, [{ sessionId: sid, sessionDir: realDir }]);
  assert.equal(readKimiContextTokens(home, sid), null, 'missing wire.jsonl gives null');

  writeLines(wireIn(realDir), ['{"type":"context.append_loop_event"', 'broken', JSON.stringify(stepEnd(50, 60, 70)) + 'EXTRA-CUT']);
  assert.equal(readKimiContextTokens(home, sid), null, 'all broken wire lines give null');
  writeLines(wireIn(realDir), [stepEnd(50, 60, 70), 'CUT LINE NO NEWLINE']);
  assert.equal(readKimiContextTokens(home, sid), 180);

  // Tombstone appended later marks the session deleted.
  writeIndex(home, [{ sessionId: sid, sessionDir: realDir }, { sessionId: sid, deleted: true }]);
  assert.equal(readKimiContextTokens(home, sid), null);
  writeIndex(home, [{ sessionId: sid, deleted: true }, { sessionId: sid, sessionDir: realDir }]);
  assert.equal(readKimiContextTokens(home, sid), 180, 'a later live entry wins over an older tombstone');
});

test('Kimi: never leaves the sessions folder, even via .. or symlinks, and never reads a wire file outside it', () => {
  const home = path.join(tmp, 'kimi-escape');
  const outsideDir = path.join(tmp, 'outside-sessions', sid);
  writeLines(wireIn(outsideDir), [stepEnd(500_000, 0, 0)]);

  // Absolute path outside sessions.
  writeIndex(home, [{ sessionId: sid, sessionDir: outsideDir }]);
  assert.equal(kimiContextWireFile(home, sid), null);
  assert.equal(readKimiContextTokens(home, sid), null);

  // Relative path with .. escaping sessions.
  writeIndex(home, [{ sessionId: sid, sessionDir: path.join('sessions', '..', '..', 'outside-sessions', sid) }]);
  assert.equal(readKimiContextTokens(home, sid), null);

  // Symlink inside sessions pointing to a directory outside sessions.
  const linkParent = path.join(home, 'sessions', 'wd_links');
  fs.mkdirSync(linkParent, { recursive: true });
  const linkDir = path.join(linkParent, sid);
  fs.symlinkSync(outsideDir, linkDir, 'junction'); // Windows allows junctions without special rights
  writeIndex(home, [{ sessionId: sid, sessionDir: linkDir }]);
  assert.equal(kimiContextWireFile(home, sid), null, 'symlinked sessionDir escaping sessions is refused');
  assert.equal(readKimiContextTokens(home, sid), null);

  // Real directory inside sessions, but wire.jsonl itself is a symlink to a file outside sessions.
  const realDir = path.join(home, 'sessions', 'wd_real', sid);
  fs.mkdirSync(path.dirname(wireIn(realDir)), { recursive: true });
  const outsideWire = path.join(tmp, 'outside-wire.jsonl');
  writeLines(outsideWire, [stepEnd(500_000, 0, 0)]);
  let linked = true;
  try {
    fs.symlinkSync(outsideWire, wireIn(realDir));
  } catch (err) {
    if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
    linked = false; // Windows needs special rights for links to files
  }
  if (linked) {
    writeIndex(home, [{ sessionId: sid, sessionDir: realDir }]);
    assert.equal(kimiContextWireFile(home, sid), null, 'symlinked wire.jsonl escaping sessions is refused');
    assert.equal(readKimiContextTokens(home, sid), null);
  }

  // Sanity: normal relative sessionDir inside sessions works.
  writeLines(wireIn(path.join(home, 'sessions', 'wd_rel', 's2')), [stepEnd(10, 20, 30)]);
  writeIndex(home, [{ sessionId: 's2', sessionDir: 'sessions/wd_rel/s2' }]);
  assert.equal(readKimiContextTokens(home, 's2'), 60);
});

test('Kimi: named pipes (FIFOs) without writers and directories never block or crash reading context', { timeout: 10_000 }, (t) => {
  if (process.platform === 'win32') return t.skip('POSIX named pipes only');
  // 1. session_index.jsonl itself is a FIFO with no writer.
  const homeA = path.join(tmp, 'kimi-fifo-index');
  fs.mkdirSync(homeA, { recursive: true });
  execFileSync('mkfifo', [path.join(homeA, 'session_index.jsonl')]);
  let t0 = Date.now();
  assert.equal(readKimiContextTokens(homeA, sid), null);
  assert.ok(Date.now() - t0 < 2_000, 'FIFO session_index did not block');

  // 2. wire.jsonl is a FIFO with no writer, inside a valid sessionDir.
  const homeB = path.join(tmp, 'kimi-fifo-wire');
  const dirB = path.join(homeB, 'sessions', 'wd_x', sid);
  fs.mkdirSync(path.dirname(wireIn(dirB)), { recursive: true });
  execFileSync('mkfifo', [wireIn(dirB)]);
  writeIndex(homeB, [{ sessionId: sid, sessionDir: dirB }]);
  t0 = Date.now();
  assert.equal(readKimiContextTokens(homeB, sid), null);
  assert.ok(Date.now() - t0 < 2_000, 'FIFO wire.jsonl did not block');

  // 3. wire.jsonl path is a directory: not a regular file -> null.
  fs.rmSync(wireIn(dirB));
  fs.mkdirSync(wireIn(dirB));
  assert.equal(readKimiContextTokens(homeB, sid), null);
  assert.equal(kimiContextTokensOfText(''), null);
});

test('a 1.11.1 database gains runs.context_tokens as NULL on old runs and passes integrity check', () => {
  const oldDir = path.join(tmp, 'old-1.11.1-data');
  fs.mkdirSync(oldDir, { recursive: true });
  const oldDbFile = path.join(oldDir, 'app.db');
  db.exec(`VACUUM INTO '${oldDbFile.replace(/'/g, "''")}'`);

  const raw = new DatabaseSync(oldDbFile);
  raw.exec('PRAGMA foreign_keys = OFF; ALTER TABLE runs DROP COLUMN context_tokens;');
  raw.prepare("INSERT INTO runs(project_id, trigger, started_at, ended_at, status, session_id) VALUES (1, 'chat', '2026-12-01T10:00:00.000Z', '2026-12-01T10:05:00.000Z', 'success', 'old-session')").run();
  const beforeCount = raw.prepare('SELECT COUNT(*) AS n FROM runs').get().n;
  raw.close();

  const script = `
    const { db } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'db.js')).href)});
    const cols = db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
    const count = db.prepare('SELECT COUNT(*) AS n FROM runs').get().n;
    const oldRow = db.prepare("SELECT context_tokens FROM runs WHERE session_id = 'old-session'").get();
    const integrity = db.prepare('PRAGMA integrity_check').get();
    console.log('RESULT:' + JSON.stringify({ has: cols.includes('context_tokens'), count, oldVal: oldRow?.context_tokens, integrity: Object.values(integrity)[0] }));
    db.close();
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, RUNNER_DATA_DIR: oldDir, RUNNER_SERVER: '' }, timeout: 30_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const line = child.stdout.split('\n').find((l) => l.startsWith('RESULT:'));
  assert.ok(line, child.stdout);
  const result = JSON.parse(line.slice(7));
  assert.deepEqual(result, { has: true, count: beforeCount, oldVal: null, integrity: 'ok' });
});

test('fresh_after_break setting: on by default, boolean, portable in backups, owner-only like Save tokens', () => {
  assert.equal(DEFAULTS.fresh_after_break, true);
  assert.equal(getSetting('fresh_after_break'), true);
  assert.equal(publicSettings().fresh_after_break, true);
  assert.equal(PORTABLE_SETTINGS.fresh_after_break, 'Fresh start after a long break');
  assert.ok(!Object.hasOwn(SECRET_SETTINGS, 'fresh_after_break'));
  assert.ok(!LOCAL_SETTINGS.includes('fresh_after_break'));

  setSetting('fresh_after_break', false);
  assert.equal(getSetting('fresh_after_break'), false);
  assert.equal(typeof getSetting('fresh_after_break'), 'boolean');
  assert.equal(publicSettings().fresh_after_break, false);
  setSetting('fresh_after_break', 'true');
  assert.equal(getSetting('fresh_after_break'), true);

  // A backup made by 1.11.1 has no fresh_after_break key: restore skips missing keys and a missing row reads default true.
  db.prepare("DELETE FROM settings WHERE key = 'fresh_after_break'").run();
  assert.equal(getSetting('fresh_after_break'), true);

  // Same server/UI gating as Save tokens: PUT /api/settings is owner-only, limits page not for members.
  assert.equal(routeIn(MEMBER_WRITE_ROUTES, 'PUT', '/api/settings'), false);
  assert.equal(routeIn(OWNER_ONLY_WRITE_ROUTES, 'PUT', '/api/settings'), true);
  const ownerFlags = { serverMode: true, me: { role: 'owner' } };
  const memberFlags = { serverMode: true, me: { role: 'member' } };
  assert.equal(settingsAvailable(SETTINGS_PAGES.limits, memberFlags), false);
  assert.equal(settingsAvailable(SETTINGS_PAGES.limits, ownerFlags), true);
  assert.equal(
    searchSettings('fresh start after a long break', memberFlags).some((r) => r.row === 'fresh-after-break'),
    searchSettings('save tokens', memberFlags).some((r) => r.row === 'save-tokens')
  );
  assert.ok(searchSettings('fresh start after a long break', ownerFlags).some((r) => r.row === 'fresh-after-break'));

  const html = settingsPageHtml('limits', { settings: { ...DEFAULTS } });
  assert.match(html, /type="checkbox" role="switch" name="fresh_after_break"[^>]* checked/);
  assert.ok(html.indexOf('name="fresh_after_break"') > html.indexOf('name="save_tokens"'), 'row sits after Save tokens');
  assert.ok(html.indexOf('name="fresh_after_break"') < html.indexOf('name="stuck_minutes"'));
  const row = SETTINGS_PAGES.limits.rows.find((r) => r.id === 'fresh-after-break');
  assert.equal(row.name, 'Fresh start after a long break');
  assert.equal(row.description.split('.').length - 1, 1, 'description is one plain sentence');
  assert.ok(row.description.endsWith('.'));
});
