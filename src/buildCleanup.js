// Server mode only: removes rebuildable dependency and Rust target folders from projects that have been idle
// for 24 hours. A folder is renamed into PROJECTS_DIR/.subcrew-trash while the project is locked, then deleted
// after the lock is released, so a crash never leaves a half-deleted folder inside a project.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { BUILD_TRASH_DIR, PROJECTS_DIR, isInside, samePath } from './paths.js';
import { SERVER_MODE } from './serverMode.js';
import { db } from './db.js';
import { resolveFolder } from './projects.js';
import { idleFacts } from './idle.js';
import { projectFolderBusy, withIdleProject } from './runner.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_SWEEP_MS = 5 * 60_000;
const SWEEP_EVERY_MS = 60 * 60_000;
const CANDIDATES = new Set(['node_modules', 'target']);

let sweeping = false;

function warn() {
  console.warn('Subcrew build cleanup could not finish part of its sweep.');
}

function hydrateRow(row) {
  return row ? { ...row, folder: resolveFolder(row.folder) } : null;
}

function projectRows() {
  return db.prepare('SELECT * FROM projects').all().map(hydrateRow);
}

function freshProject(id) {
  return hydrateRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(Number(id)));
}

function isLinkAt(full, st = null) {
  try {
    const info = st ?? fs.lstatSync(full);
    if (info.isSymbolicLink()) return true;
    const real = fs.realpathSync(full);
    const expected = path.join(fs.realpathSync(path.dirname(full)), path.basename(full));
    return process.platform === 'win32' ? real.toLowerCase() !== expected.toLowerCase() : real !== expected;
  } catch {
    return true;
  }
}

function realProjectRoot(folder) {
  if (!folder || typeof folder !== 'string') return null;
  try {
    const abs = path.resolve(folder);
    const st = fs.lstatSync(abs);
    if (isLinkAt(abs, st) || !st.isDirectory()) return null;
    const real = fs.realpathSync(abs);
    if (!samePath(path.dirname(real), PROJECTS_DIR) || samePath(real, BUILD_TRASH_DIR)) return null;
    return real;
  } catch {
    return null;
  }
}

function isPlainDir(folder) {
  try {
    const st = fs.lstatSync(folder);
    return !isLinkAt(folder, st) && st.isDirectory();
  } catch {
    return false;
  }
}

function isFile(file) {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

function quietLongEnough(project, now) {
  const facts = idleFacts(project, { now });
  if (!facts.idle || !facts.idle_since) return false;
  const since = Date.parse(facts.idle_since);
  return Number.isFinite(since) && now - since >= DAY_MS;
}

function siblingQuiet(other, now) {
  return !projectFolderBusy(other.id) && isPlainDir(other.folder) && quietLongEnough(other, now);
}

function qualifies(project, now, rows, knownReal = realProjectRoot(project.folder)) {
  if (!knownReal || !quietLongEnough(project, now)) return false;
  return rows.every((other) => other.id === project.id ||
    (!samePath(other.folder, knownReal) && !isInside(other.folder, knownReal)) ||
    siblingQuiet(other, now));
}

function stillQualifies(projectId, now, expectedReal = null) {
  const fresh = freshProject(projectId);
  if (!fresh) return false;
  const real = realProjectRoot(fresh.folder);
  return Boolean(real && (!expectedReal || samePath(real, expectedReal)) && qualifies(fresh, now, projectRows(), real));
}

function ensureTrashDir() {
  let st = null;
  try {
    st = fs.lstatSync(BUILD_TRASH_DIR);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (st && isLinkAt(BUILD_TRASH_DIR, st)) throw Object.assign(new Error('Trash folder is a link.'), { code: 'ETRASHLINK' });
  if (st && !st.isDirectory()) fs.rmSync(BUILD_TRASH_DIR, { force: true });
  fs.mkdirSync(BUILD_TRASH_DIR, { recursive: true });
  st = fs.lstatSync(BUILD_TRASH_DIR);
  if (isLinkAt(BUILD_TRASH_DIR, st) || !st.isDirectory()) throw Object.assign(new Error('Trash folder unavailable.'), { code: 'ETRASHLINK' });
  return BUILD_TRASH_DIR;
}

async function resetTrash() {
  try {
    const st = fs.lstatSync(BUILD_TRASH_DIR);
    if (isLinkAt(BUILD_TRASH_DIR, st)) return false;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  await fs.promises.rm(BUILD_TRASH_DIR, { recursive: true, force: true });
  ensureTrashDir();
  return true;
}

function candidateMarkers(folder, parent, name) {
  if (name === 'node_modules') return isFile(path.join(parent, 'package.json'));
  return isFile(path.join(parent, 'Cargo.toml')) &&
    (isFile(path.join(folder, 'CACHEDIR.TAG')) || isFile(path.join(folder, '.rustc_info.json')));
}

function hasDotGit(fromDir, rootDir) {
  const stop = path.resolve(rootDir);
  for (let current = path.resolve(fromDir); ; current = path.dirname(current)) {
    const rel = path.relative(stop, current);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    if (fs.existsSync(path.join(current, '.git'))) return true;
    if (current === stop) return false;
  }
}

function gitLsFiles(cwd, relPath) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  });
  const config = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'credential.helper=',
    '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
  return new Promise((resolve) => {
    execFile('git', [...config, 'ls-files', '-z', '--', relPath], {
      cwd, env, windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
    }, (err, stdout) => resolve(err ? null : String(stdout ?? '')));
  });
}

async function walkBuildFolders(dir, realRoot, projectId, now, found) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    let st;
    try {
      st = await fs.promises.lstat(full);
    } catch {
      continue;
    }
    if (isLinkAt(full, st) || !st.isDirectory()) continue;
    if (!CANDIDATES.has(entry.name)) {
      await walkBuildFolders(full, realRoot, projectId, now, found);
      continue;
    }
    try {
      if (!candidateMarkers(full, dir, entry.name)) continue;
      if (!stillQualifies(projectId, now, realRoot)) continue;
      if (hasDotGit(dir, realRoot)) {
        const rel = path.relative(dir, full).split(path.sep).join('/');
        const tracked = await gitLsFiles(dir, rel);
        if (tracked === null || tracked.length > 0) continue;
      }
      // Nothing may run between this check and the rename.
      if (!stillQualifies(projectId, now, realRoot)) continue;
      const current = fs.lstatSync(full);
      if (isLinkAt(full, current) || !current.isDirectory()) continue;
      if (!isInside(fs.realpathSync(full), realRoot)) continue;
      const dest = path.join(ensureTrashDir(), randomUUID());
      fs.renameSync(full, dest);
      found.push(dest);
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes(err?.code)) warn();
    }
  }
}

export async function cleanBuildFolders({ now = Date.now() } = {}) {
  const counts = { folders: 0, projects: 0 };
  if (!SERVER_MODE || sweeping) return counts;
  sweeping = true;
  try {
    if (!(await resetTrash())) {
      console.warn('Subcrew build cleanup skipped because its trash folder is a link.');
      return counts;
    }
    const rows = projectRows();
    for (const project of rows) {
      if (!qualifies(project, now, rows) || projectFolderBusy(project.id)) continue;
      const found = [];
      try {
        await withIdleProject(project.id, async () => {
          if (!stillQualifies(project.id, now)) return;
          const realRoot = realProjectRoot(project.folder);
          if (realRoot) await walkBuildFolders(realRoot, realRoot, project.id, now, found);
        });
      } catch (err) {
        if (err?.status !== 409) warn();
      }
      for (const dest of found) {
        try {
          await fs.promises.rm(dest, { recursive: true, force: true });
        } catch {
          warn();
        }
      }
      if (found.length) {
        counts.folders += found.length;
        counts.projects += 1;
      }
    }
    if (counts.folders > 0) {
      console.log(`Build cleanup removed ${counts.folders} build folders from ${counts.projects} projects.`);
    }
  } catch {
    warn();
  } finally {
    sweeping = false;
  }
  return counts;
}

export function startBuildCleanup() {
  if (!SERVER_MODE) return () => {};
  let timer = null;
  let stopped = false;
  const sweep = async () => {
    try {
      await cleanBuildFolders();
    } catch {
      warn();
    }
    if (!stopped) timer = setTimeout(sweep, SWEEP_EVERY_MS).unref();
  };
  timer = setTimeout(sweep, FIRST_SWEEP_MS).unref();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
