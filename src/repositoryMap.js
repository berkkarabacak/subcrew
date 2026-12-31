import { execFileSync } from 'node:child_process';
import { db, now, transaction } from './db.js';
import { resolveFolder } from './projects.js';
import { redact } from './redact.js';

export const MAP_PATH = '/memories/shared/map.md';
export const MAP_LIMIT = 6000;

// The path and history ID never choose a repository. Only the project's saved GitHub link does.
const link = db.prepare('SELECT github_repo AS repo, folder FROM projects WHERE id = ? AND github_repo IS NOT NULL');
export const repositoryOf = (pid) => link.get(pid)?.repo;
const latest = db.prepare(`SELECT id, content, checked_commit, changed_at AS updated_at
  FROM repository_maps WHERE repo = ? ORDER BY id DESC LIMIT 1`);
const append = db.prepare(`INSERT INTO repository_maps(repo, previous_id, content, checked_commit, action, changed_at, changed_by)
  VALUES (?, ?, ?, ?, ?, ?, ?)`);

export function repositoryMap(pid) {
  const repo = repositoryOf(pid);
  const row = repo && latest.get(repo);
  if (row?.content == null) return null;
  return { ...row, id: -row.id, path: MAP_PATH, created_at: row.updated_at };
}

function head(folder) {
  try {
    // Stay inside this clone even when a restored project has no files yet.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    return execFileSync('git', ['--git-dir=.git', 'rev-parse', '--verify', 'HEAD'], {
      cwd: resolveFolder(folder), env, windowsHide: true, timeout: 1000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function saveMap(pid, text, action, changedBy, { commit, updatedAt, importing = false } = {}) {
  const { repo, folder } = link.get(pid);
  const content = text == null ? null : redact(text);
  if (content?.length > MAP_LIMIT) throw Object.assign(new Error(`Keep ${MAP_PATH} within ${MAP_LIMIT} characters.`), { status: 400 });
  const hash = content == null ? null : commit === undefined ? head(folder) : commit;
  const checked = typeof hash === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash) ? hash : null;
  transaction(() => {
    const prev = latest.get(repo);
    if (importing && prev) return; // A backup never replaces (or resurrects) a local map.
    if (prev?.content === content && prev.checked_commit === checked) return;
    append.run(repo, prev?.id ?? null, content, checked, action, updatedAt ?? now(), changedBy);
  });
}

// Negative IDs keep shared versions distinct from the ordinary project history in the same API.
const versions = `SELECT -v.id AS id, ? AS path, v.action, v.changed_at, v.changed_by,
  length(old.content) AS size, old.checked_commit, old.content AS previous_content
  FROM repository_maps v LEFT JOIN repository_maps old ON old.id = v.previous_id AND old.repo = v.repo
  WHERE v.repo = ?`;
const history = db.prepare(versions + ' ORDER BY v.id DESC LIMIT 200');
const version = db.prepare(versions + ' AND v.id = ?');
export const mapHistory = (pid) => history.all(MAP_PATH, repositoryOf(pid) ?? null)
  .map(({ previous_content, ...info }) => info);
export const mapVersion = (pid, id) => version.get(MAP_PATH, repositoryOf(pid) ?? null, -id) ?? null;
