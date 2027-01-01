import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { removeFolder } from './fixtures/remove-folder.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subcrew-clean-'));
const projectsDir = path.join(root, 'projects');
process.env.RUNNER_DATA_DIR = path.join(root, 'data');
process.env.RUNNER_PROJECTS_DIR = projectsDir;
process.env.RUNNER_SERVER = '1';
process.env.FAKE_CODEX_STATE = path.join(root, 'fake-codex');
process.env.RUNNER_CODEX_HOME = path.join(root, 'codex-home');
process.env.RUNNER_CODEX_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))]);
process.env.RUNNER_AUTO_STAND_IN = 'off';
process.env.OPENAI_API_KEY = 'sk-test-not-for-codex';
fs.mkdirSync(process.env.FAKE_CODEX_STATE, { recursive: true });

const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const mcpApp = express();
mcpApp.use(express.json({ limit: '5mb' }));
mountMemoryMcp(mcpApp);
let mcpServer = null;
for (let attempt = 0; attempt < 40 && !mcpServer; attempt++) {
  const port = 20000 + Math.floor(Math.random() * 28000);
  try {
    mcpServer = await new Promise((resolve, reject) => {
      const s = mcpApp.listen(port, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
  } catch { /* port in use, try another */ }
}
assert.ok(mcpServer, 'memory MCP server listening for the fake agent');
setServerPort(mcpServer.address().port);

const { db, now: dbNow } = await import('../src/db.js');
const { createProject, getProject, listProjects, deletableFolder } = await import('../src/projects.js');
const { BUILD_TRASH_DIR, PROJECTS_DIR } = await import('../src/paths.js');
const { cleanBuildFolders, startBuildCleanup } = await import('../src/buildCleanup.js');
const { activeRunId, projectFolderBusy, sendMessage, stopRun, withIdleProject } = await import('../src/runner.js');
const { makeBackup, cleanUpAfterRestore } = await import('../src/backup.js');

const HOUR = 3600_000;
const exists = (p) => fs.existsSync(p);

after(async () => {
  mcpServer.closeAllConnections?.();
  await new Promise((resolve) => mcpServer.close(resolve));
  db.close();
  removeFolder(root);
});

beforeEach(async () => {
  for (const p of listProjects()) stopRun(p.id);
  for (let i = 0; i < 200 && db.prepare("SELECT 1 FROM runs WHERE status = 'running'").get(); i++) await sleep(25);
  for (let i = 0; i < 200 && listProjects().some((p) => activeRunId(p.id) != null); i++) await sleep(25);
  db.exec('DELETE FROM chat_queue; DELETE FROM runs; DELETE FROM projects;');
  removeFolder(projectsDir);
  fs.mkdirSync(projectsDir, { recursive: true });
});

function makeProject(name, { folder = path.join(projectsDir, name), hoursAgo = 25 } = {}) {
  fs.mkdirSync(folder, { recursive: true });
  const p = createProject({ name, agent: 'codex', folder });
  db.prepare('UPDATE projects SET created_at = ? WHERE id = ?').run(new Date(Date.now() - hoursAgo * HOUR).toISOString(), p.id);
  return getProject(p.id);
}

function addNodeModules(parent, { packageJson = true } = {}) {
  const dir = path.join(parent, 'node_modules');
  fs.mkdirSync(path.join(dir, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pkg', 'index.js'), 'module.exports = 1;\n');
  if (packageJson) fs.writeFileSync(path.join(parent, 'package.json'), '{"name":"app"}\n');
  return dir;
}

function addTarget(parent, { cargo = true, marker = 'CACHEDIR.TAG' } = {}) {
  const dir = path.join(parent, 'target');
  fs.mkdirSync(path.join(dir, 'debug'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'debug', 'app.bin'), 'binary');
  if (cargo) fs.writeFileSync(path.join(parent, 'Cargo.toml'), '[package]\nname = "app"\n');
  if (marker) fs.writeFileSync(path.join(dir, marker), 'marker\n');
  return dir;
}

function linkDir(target, linkPath) {
  fs.symlinkSync(path.resolve(target), linkPath, 'junction');
}

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.email=test@example.test', '-c', 'user.name=Test', ...args], { cwd, env, stdio: 'pipe', windowsHide: true });
}

function gitInit(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
}

function gitCommitAll(dir, extra = []) {
  git(dir, ['add', ...extra]);
  git(dir, ['commit', '-qm', 'test commit']);
}

test('removes rebuildable folders after 24 h quiet, keeps source/.git/dist/others, logs counts once', async (t) => {
  const p = makeProject('quiet-old');
  const nm = addNodeModules(p.folder);
  const target = addTarget(p.folder);
  const subNm = addNodeModules(path.join(p.folder, 'packages', 'sub'));
  const rustSub = path.join(p.folder, 'crates', 'two');
  const subTarget = addTarget(rustSub, { marker: '.rustc_info.json' });

  const keepers = ['dist/bundle.js', 'build/out.js', '.venv/lib.py', '.cache/data', 'src/index.js']
    .map((rel) => path.join(p.folder, rel));
  for (const file of keepers) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'keep');
  }
  gitInit(p.folder);
  fs.mkdirSync(path.join(p.folder, '.git', 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(p.folder, '.git', 'node_modules', 'pkg', 'keep.js'), 'keep');

  const logs = [];
  const warns = [];
  t.mock.method(console, 'log', (...a) => logs.push(a.join(' ')));
  t.mock.method(console, 'warn', (...a) => warns.push(a.join(' ')));

  const result = await cleanBuildFolders();
  assert.deepEqual(result, { folders: 4, projects: 1 });
  for (const gone of [nm, target, subNm, subTarget]) assert.equal(exists(gone), false, gone);
  for (const file of keepers) assert.equal(exists(file), true, file);
  assert.equal(exists(path.join(p.folder, 'package.json')), true);
  assert.equal(exists(path.join(p.folder, 'Cargo.toml')), true);
  assert.equal(exists(path.join(p.folder, '.git', 'HEAD')), true);
  assert.equal(exists(path.join(p.folder, '.git', 'node_modules', 'pkg', 'keep.js')), true);
  assert.deepEqual(fs.readdirSync(BUILD_TRASH_DIR), [], 'trash is empty after deletion');
  assert.equal(logs.length, 1, 'one summary line');
  assert.match(logs[0], /4/);
  assert.match(logs[0], /1/);
  assert.ok(!logs[0].includes('node_modules') && !logs[0].includes('target') && !logs[0].includes(p.folder), logs[0]);
  assert.deepEqual(warns, []);

  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 });
  assert.equal(logs.length, 1, 'quiet sweep logs nothing');
});

test('keeps at 23 h, qualifies at exact 24 h, skips unknown idle_since', async () => {
  const kept23 = makeProject('kept-23', { hoursAgo: 23 });
  addNodeModules(kept23.folder);
  const now = Date.now();
  const exact = makeProject('exact-24');
  addNodeModules(exact.folder);
  db.prepare('UPDATE projects SET created_at = ? WHERE id = ?').run(new Date(now - 24 * HOUR).toISOString(), exact.id);
  const under = makeProject('just-under');
  addNodeModules(under.folder);
  db.prepare('UPDATE projects SET created_at = ? WHERE id = ?').run(new Date(now - 24 * HOUR + 60_000).toISOString(), under.id);
  const unknown = makeProject('unknown-since');
  addNodeModules(unknown.folder);
  db.prepare('UPDATE projects SET created_at = ? WHERE id = ?').run('not-a-date', unknown.id);

  assert.deepEqual(await cleanBuildFolders({ now }), { folders: 1, projects: 1 });
  assert.equal(exists(path.join(exact.folder, 'node_modules')), false);
  for (const p of [kept23, under, unknown]) assert.equal(exists(path.join(p.folder, 'node_modules')), true);
});

test('keeps folders while a message waits or a session runs', async () => {
  const queued = makeProject('queued-msg', { hoursAgo: 30 });
  addNodeModules(queued.folder);
  db.prepare('INSERT INTO chat_queue(project_id, text, created_at) VALUES (?, ?, ?)').run(queued.id, 'Please do this next', dbNow());

  const running = makeProject('running-session', { hoursAgo: 30 });
  addNodeModules(running.folder);
  try {
    const started = sendMessage(running.id, '[fake:wait=20000] [fake:echo] working', {});
    assert.equal(started.status, 'running');
    assert.ok(activeRunId(running.id));

    assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 });
    assert.equal(exists(path.join(queued.folder, 'node_modules')), true);
    assert.equal(exists(path.join(running.folder, 'node_modules')), true);
  } finally {
    stopRun(running.id);
    for (let i = 0; i < 300 && activeRunId(running.id) != null; i++) await sleep(50);
  }
  assert.equal(activeRunId(running.id), null);
});

test('git checks: untracked removed even when ignored, tracked kept, git failure kept, nested repos asked in their folder', async () => {
  const ignored = makeProject('ignored-untracked');
  gitInit(ignored.folder);
  fs.writeFileSync(path.join(ignored.folder, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(ignored.folder, 'package.json'), '{}\n');
  git(ignored.folder, ['add', '.gitignore', 'package.json']);
  git(ignored.folder, ['commit', '-qm', 'init']);
  addNodeModules(ignored.folder);
  assert.deepEqual(await cleanBuildFolders(), { folders: 1, projects: 1 }, 'ignored untracked node_modules is removed');

  const tracked = makeProject('git-tracked');
  gitInit(tracked.folder);
  fs.writeFileSync(path.join(tracked.folder, 'package.json'), '{}\n');
  addNodeModules(tracked.folder);
  git(tracked.folder, ['add', 'package.json']);
  git(tracked.folder, ['add', '-f', 'node_modules/pkg/index.js']);
  git(tracked.folder, ['commit', '-qm', 'track build file']);
  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 }, 'tracked file in node_modules keeps it');

  const broken = makeProject('broken-git');
  addNodeModules(broken.folder);
  fs.mkdirSync(path.join(broken.folder, '.git'), { recursive: true });
  fs.writeFileSync(path.join(broken.folder, '.git', 'HEAD'), 'not a valid ref\n');
  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 }, 'git failure in a project with .git keeps the folder');

  const outer = makeProject('outer-repo');
  gitInit(outer.folder);
  fs.writeFileSync(path.join(outer.folder, 'package.json'), '{}\n');
  git(outer.folder, ['add', 'package.json']);
  git(outer.folder, ['commit', '-qm', 'outer init']);
  addNodeModules(outer.folder);
  addNodeModules(path.join(outer.folder, 'other'));
  fs.writeFileSync(path.join(outer.folder, 'other', 'package.json'), '{}\n');
  const nested = path.join(outer.folder, 'packages', 'nested');
  gitInit(nested);
  fs.writeFileSync(path.join(nested, 'package.json'), '{}\n');
  addNodeModules(nested);
  git(nested, ['add', '-f', 'node_modules/pkg/index.js', 'package.json']);
  git(nested, ['commit', '-qm', 'nested tracked module']);
  assert.deepEqual(await cleanBuildFolders(), { folders: 2, projects: 1 }, 'outer and other node_modules removed, nested repo tracked module kept');
  assert.equal(exists(path.join(nested, 'node_modules', 'pkg', 'index.js')), true);
  assert.equal(exists(path.join(outer.folder, 'node_modules')), false);
  assert.equal(exists(path.join(outer.folder, 'other', 'node_modules')), false);

  const noOuterGit = makeProject('no-outer-git');
  const innerRepo = path.join(noOuterGit.folder, 'inner');
  gitInit(innerRepo);
  fs.writeFileSync(path.join(innerRepo, 'package.json'), '{}\n');
  addNodeModules(innerRepo);
  git(innerRepo, ['add', '-f', 'node_modules/pkg/index.js', 'package.json']);
  git(innerRepo, ['commit', '-qm', 'inner init']);
  const plainNm = addNodeModules(path.join(noOuterGit.folder, 'plain'));
  fs.writeFileSync(path.join(noOuterGit.folder, 'plain', 'package.json'), '{}\n');
  assert.deepEqual(await cleanBuildFolders(), { folders: 1, projects: 1 }, 'nested .git found without outer .git');
  assert.equal(exists(path.join(innerRepo, 'node_modules')), true);
  assert.equal(exists(plainNm), false);
});

test('keeps folders without package.json/Cargo.toml/markers and never removes dist, build, .venv, .cache', async () => {
  const p = makeProject('markers');
  addNodeModules(path.join(p.folder, 'no-pkg'), { packageJson: false });
  addTarget(path.join(p.folder, 'no-cargo'), { cargo: false, marker: 'CACHEDIR.TAG' });
  addTarget(path.join(p.folder, 'no-marker'), { cargo: true, marker: null });
  for (const name of ['dist', 'build', '.venv', '.cache']) {
    fs.mkdirSync(path.join(p.folder, name), { recursive: true });
    fs.writeFileSync(path.join(p.folder, name, 'keep.txt'), 'keep');
  }
  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 });
  assert.equal(exists(path.join(p.folder, 'no-pkg', 'node_modules')), true);
  assert.equal(exists(path.join(p.folder, 'no-cargo', 'target')), true);
  assert.equal(exists(path.join(p.folder, 'no-marker', 'target')), true);
  for (const name of ['dist', 'build', '.venv', '.cache']) assert.equal(exists(path.join(p.folder, name, 'keep.txt')), true);
});

test('never follows or deletes links, and touches only real direct child folders of PROJECTS_DIR', async () => {
  const outsideViaLink = path.join(root, 'outside-via-link');
  fs.mkdirSync(outsideViaLink, { recursive: true });
  addNodeModules(outsideViaLink);

  const outsideModules = path.join(root, 'outside-modules');
  fs.mkdirSync(path.join(outsideModules, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(outsideModules, 'pkg', 'keep.js'), 'keep');

  const linked = makeProject('links-inside');
  fs.writeFileSync(path.join(linked.folder, 'package.json'), '{}\n');
  linkDir(outsideViaLink, path.join(linked.folder, 'linked-dir'));
  linkDir(outsideModules, path.join(linked.folder, 'node_modules'));

  const outsideRealProject = path.join(root, 'outside-real-project');
  fs.mkdirSync(outsideRealProject, { recursive: true });
  addNodeModules(outsideRealProject);
  makeProject('outside-project-row', { folder: outsideRealProject, hoursAgo: 30 });

  const outsideJunctionTarget = path.join(root, 'outside-junction-target');
  fs.mkdirSync(outsideJunctionTarget, { recursive: true });
  addNodeModules(outsideJunctionTarget);
  const junctionProjectPath = path.join(projectsDir, 'junction-project');
  linkDir(outsideJunctionTarget, junctionProjectPath);
  makeProject('junction-project-row', { folder: junctionProjectPath, hoursAgo: 30 });

  const innerNested = path.join(projectsDir, 'container', 'inner');
  makeProject('not-direct-child', { folder: innerNested, hoursAgo: 30 });
  addNodeModules(innerNested);

  const outsideParent = path.join(root, 'outside-parent');
  fs.mkdirSync(outsideParent, { recursive: true });
  linkDir(outsideParent, path.join(projectsDir, 'junction-parent'));
  const throughLinkParent = path.join(projectsDir, 'junction-parent', 'child');
  makeProject('through-link-parent', { folder: throughLinkParent, hoursAgo: 30 });
  addNodeModules(throughLinkParent);

  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 });
  assert.equal(exists(path.join(outsideViaLink, 'node_modules', 'pkg', 'index.js')), true, 'inside symlink not followed');
  assert.equal(exists(path.join(outsideModules, 'pkg', 'keep.js')), true, 'linked node_modules target untouched');
  assert.equal(exists(path.join(outsideRealProject, 'node_modules')), true, 'outside PROJECTS_DIR untouched');
  assert.equal(exists(path.join(outsideJunctionTarget, 'node_modules')), true, 'junction project target untouched');
  assert.equal(exists(path.join(throughLinkParent, 'node_modules')), true, 'through link parent untouched');
  assert.equal(exists(path.join(innerNested, 'node_modules')), true, 'not a direct child untouched');
  assert.ok(fs.lstatSync(path.join(linked.folder, 'node_modules')));
  assert.ok(fs.lstatSync(path.join(linked.folder, 'linked-dir')));
  assert.ok(fs.lstatSync(junctionProjectPath));
});

test('linked node_modules candidate itself is never deleted or moved', async () => {
  const outsideModules = path.join(root, 'real-modules-elsewhere');
  fs.mkdirSync(path.join(outsideModules, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(outsideModules, 'pkg', 'index.js'), 'keep');
  const p = makeProject('linked-nm');
  fs.writeFileSync(path.join(p.folder, 'package.json'), '{}\n');
  linkDir(outsideModules, path.join(p.folder, 'node_modules'));

  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 });
  assert.equal(exists(path.join(outsideModules, 'pkg', 'index.js')), true);
  assert.ok(fs.lstatSync(path.join(p.folder, 'node_modules')));
});

test('shared folder with a busy or non-quiet project, and nested project folders, stay untouched', async (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (...a) => warns.push(a.join(' ')));

  const sharedFolder = path.join(projectsDir, 'shared-folder');
  const a = makeProject('share-a', { folder: sharedFolder, hoursAgo: 30 });
  const b = makeProject('share-b', { folder: sharedFolder, hoursAgo: 30 });
  addNodeModules(sharedFolder);

  const q = db.prepare('INSERT INTO chat_queue(project_id, text, created_at) VALUES (?, ?, ?)').run(b.id, 'later', dbNow());
  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 }, 'sibling has waiting message');
  db.prepare('DELETE FROM chat_queue WHERE id = ?').run(q.lastInsertRowid);

  await withIdleProject(b.id, async () => {
    assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 }, 'sibling folder lock held');
  });
  assert.equal(exists(path.join(sharedFolder, 'node_modules')), true);

  await withIdleProject(a.id, async () => {
    assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 }, 'first project busy');
  });
  assert.equal(exists(path.join(sharedFolder, 'node_modules')), true);
  assert.deepEqual(warns, [], 'busy projects are skipped quietly');

  assert.deepEqual(await cleanBuildFolders(), { folders: 1, projects: 1 }, 'both quiet: shared folder cleaned once');
  assert.equal(exists(path.join(sharedFolder, 'node_modules')), false);
  assert.equal(exists(sharedFolder), true);

  const outer = makeProject('outer-shared-test', { hoursAgo: 30 });
  addNodeModules(outer.folder);
  const innerFolder = path.join(outer.folder, 'packages', 'inner');
  const inner = makeProject('inner-shared-test', { folder: innerFolder, hoursAgo: 30 });
  addNodeModules(innerFolder);

  db.prepare('INSERT INTO chat_queue(project_id, text, created_at) VALUES (?, ?, ?)').run(inner.id, 'busy inner', dbNow());
  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 }, 'nested project row not quiet blocks outer walk');
  assert.equal(exists(path.join(outer.folder, 'node_modules')), true);
  assert.equal(exists(path.join(innerFolder, 'node_modules')), true);

  db.exec('DELETE FROM chat_queue');
  const both = await cleanBuildFolders();
  assert.equal(both.folders, 2);
  assert.equal(exists(path.join(outer.folder, 'node_modules')), false);
  assert.equal(exists(path.join(innerFolder, 'node_modules')), false);
  assert.deepEqual(warns, []);
});

test('empties .subcrew-trash leftovers without following links inside it, and refuses a symlink trash', async (t) => {
  const outsideKeep = path.join(root, 'trash-link-target');
  fs.mkdirSync(outsideKeep, { recursive: true });
  fs.writeFileSync(path.join(outsideKeep, 'precious.txt'), 'keep');
  fs.mkdirSync(path.join(BUILD_TRASH_DIR, 'leftover-id', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(BUILD_TRASH_DIR, 'leftover-id', 'node_modules', 'junk.js'), 'junk');
  fs.writeFileSync(path.join(BUILD_TRASH_DIR, 'loose.txt'), 'junk');
  linkDir(outsideKeep, path.join(BUILD_TRASH_DIR, 'leftover-link'));

  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 });
  assert.deepEqual(fs.readdirSync(BUILD_TRASH_DIR), []);
  assert.equal(exists(path.join(outsideKeep, 'precious.txt')), true, 'inner symlink target untouched');

  fs.rmSync(BUILD_TRASH_DIR, { recursive: true, force: true });
  const outsideTrash = path.join(root, 'outside-trash-target');
  fs.mkdirSync(outsideTrash, { recursive: true });
  fs.writeFileSync(path.join(outsideTrash, 'keep.txt'), 'keep');
  linkDir(outsideTrash, BUILD_TRASH_DIR);

  const p = makeProject('while-trash-linked');
  addNodeModules(p.folder);
  const warns = [];
  t.mock.method(console, 'warn', (...a) => warns.push(a.join(' ')));
  assert.deepEqual(await cleanBuildFolders(), { folders: 0, projects: 0 });
  assert.equal(exists(path.join(p.folder, 'node_modules')), true, 'nothing moved into a linked trash');
  assert.equal(exists(path.join(outsideTrash, 'keep.txt')), true);
  assert.ok(fs.lstatSync(BUILD_TRASH_DIR));
  assert.equal(warns.length, 1, 'refusal is reported with a warning');
});

test('renames inside withIdleProject and deletes trash after the lock, one sweep at a time; trash stays out of backups', async (t) => {
  const p = makeProject('atomic-move');
  addNodeModules(p.folder);
  addTarget(p.folder);
  fs.mkdirSync(path.join(BUILD_TRASH_DIR, 'old-leftover'), { recursive: true });
  fs.writeFileSync(path.join(BUILD_TRASH_DIR, 'old-leftover', 'x'), 'x');

  const origRm = fs.promises.rm;
  const busyDuringTrashRm = [];
  t.mock.method(fs.promises, 'rm', (target, options) => {
    if (path.dirname(path.resolve(String(target))) === BUILD_TRASH_DIR) busyDuringTrashRm.push(projectFolderBusy(p.id));
    return origRm(target, options);
  });

  const [r1, r2] = await Promise.all([cleanBuildFolders(), cleanBuildFolders()]);
  assert.equal(r1.folders + r2.folders, 2, 'overlapping sweep calls never clean twice');
  assert.equal(r1.projects + r2.projects, 1);
  assert.equal(exists(path.join(p.folder, 'node_modules')), false);
  assert.equal(exists(path.join(p.folder, 'target')), false);
  assert.deepEqual(busyDuringTrashRm.slice().sort(), [false, false], 'trash deleted after project lock released');
  assert.deepEqual(fs.readdirSync(BUILD_TRASH_DIR), []);

  fs.mkdirSync(path.join(BUILD_TRASH_DIR, 'backup-probe'), { recursive: true });
  fs.writeFileSync(path.join(BUILD_TRASH_DIR, 'backup-probe', 'junk-probe-file.txt'), 'probe');
  const zip = await buffer(makeBackup({ withFiles: true }).outputStream);
  const zipText = zip.toString('latin1');
  assert.ok(!zipText.includes('.subcrew-trash') && !zipText.includes('junk-probe-file.txt'));
  assert.ok(listProjects().every((row) => !row.folder.includes('.subcrew-trash')));
  assert.ok(deletableFolder({ folder: BUILD_TRASH_DIR, folder_by_app: true }, []).keep);
  cleanUpAfterRestore();
  assert.equal(exists(path.join(BUILD_TRASH_DIR, 'backup-probe', 'junk-probe-file.txt')), true, 'restore cleanup ignores it');
  await cleanBuildFolders();
  assert.deepEqual(fs.readdirSync(BUILD_TRASH_DIR), []);
});

test('startBuildCleanup uses unref timers, a few minutes then hourly, and stops cleanly', async (t) => {
  const scheduled = [];
  const cleared = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const handle = { fn, ms, unrefCalled: false, unref() { this.unrefCalled = true; return this; } };
    scheduled.push(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => cleared.push(handle));

  const stop = startBuildCleanup();
  assert.equal(scheduled.length, 1);
  assert.ok(scheduled[0].ms >= 2 * 60_000 && scheduled[0].ms <= 10 * 60_000, 'first sweep after a few minutes');
  assert.equal(scheduled[0].unrefCalled, true);

  await scheduled[0].fn();
  assert.equal(scheduled.length, 2, 'next sweep scheduled after the first finishes');
  assert.equal(scheduled[1].ms, 60 * 60_000);
  assert.equal(scheduled[1].unrefCalled, true);

  stop();
  assert.deepEqual(cleared, [scheduled[1]]);
});

test('outside server mode cleanBuildFolders and startBuildCleanup do nothing', () => {
  const childEnv = {
    ...process.env,
    RUNNER_SERVER: '0',
    RUNNER_DATA_DIR: path.join(root, 'desktop-data'),
    RUNNER_PROJECTS_DIR: path.join(root, 'desktop-projects'),
  };
  const script = `
    import fs from 'node:fs';
    import path from 'node:path';
    const projectsDir = process.env.RUNNER_PROJECTS_DIR;
    const folder = path.join(projectsDir, 'desk-app');
    fs.mkdirSync(path.join(folder, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'package.json'), '{}');
    fs.writeFileSync(path.join(folder, 'node_modules', 'pkg', 'index.js'), '1');
    fs.mkdirSync(path.join(projectsDir, '.subcrew-trash', 'old'), { recursive: true });
    fs.writeFileSync(path.join(projectsDir, '.subcrew-trash', 'old', 'left.txt'), 'x');
    const { db } = await import('./src/db.js');
    const { createProject } = await import('./src/projects.js');
    const { cleanBuildFolders, startBuildCleanup } = await import('./src/buildCleanup.js');
    createProject({ name: 'Desk', agent: 'codex', folder });
    db.prepare('UPDATE projects SET created_at = ?').run(new Date(Date.now() - 48 * 3600e3).toISOString());
    let timers = 0;
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (...args) => { timers++; return realSetTimeout(...args); };
    const stop = startBuildCleanup();
    globalThis.setTimeout = realSetTimeout;
    stop();
    const result = await cleanBuildFolders();
    db.close();
    console.log(JSON.stringify({
      result, timers,
      kept: fs.existsSync(path.join(folder, 'node_modules', 'pkg', 'index.js')),
      trashKept: fs.existsSync(path.join(projectsDir, '.subcrew-trash', 'old', 'left.txt')),
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot, env: childEnv, encoding: 'utf8', timeout: 30_000,
  });
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1)), {
    result: { folders: 0, projects: 0 }, timers: 0, kept: true, trashKept: true,
  });
  assert.equal(PROJECTS_DIR, projectsDir);
});
