import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import yauzl from 'yauzl';
import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-map-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
const { db } = await import('../src/db.js');
const { createProject, getProject, deleteProject } = await import('../src/projects.js');
const { getEntry, memoryStore, listEntries, entryHistory, historyVersion } = await import('../src/memory.js');
const { MAP_PATH: map, saveMap } = await import('../src/repositoryMap.js');
const { repositorySnapshot } = await import('../src/prompt.js');
const { makeBackup, restoreBackup } = await import('../src/backup.js');
after(() => {
  db.close();
  removeFolder(tmp);
});

const project = (name, github_repo, agent = 'kimi') => createProject({
  name, folder: path.join(tmp, name), agent, github_repo, github_base: github_repo && 'release',
});

test('memory tools, listings, search and history share only the map of the linked repository', async () => {
  const a = project('A', 'Org/Repo');
  const b = project('B', 'org/repo', 'codex');
  const c = project('C', 'other/repo');
  const local = project('D');
  const writer = memoryStore(a.id);
  const reader = memoryStore(b.id);
  assert.match(await repositorySnapshot(b), /Correct errors.*shared\/map.md.*6000/);
  writer.save('/memories/notes/local.md', 'Private');
  writer.create(map, 'First edition');
  reader.strReplace(map, 'First', 'Second');
  writer.insert(map, 1, 'Waterfall');
  assert.match(reader.view('/memories'), /shared\/map.md/);
  assert.match(reader.view('/memories/shared'), /shared\/map.md/);
  assert.equal(getEntry(b.id, '/memories/notes/local.md'), null);
  assert.equal(reader.search('Waterfall')[0].path, map);
  assert.match((await repositorySnapshot(b)), /Second edition/);
  assert.equal(listEntries(b.id).filter((e) => e.path === map).length, 1);
  assert.equal(writer.execute({ command: 'create', path: map, file_text: 'x'.repeat(6001) }).isError, true);
  assert.throws(() => reader.rename(map, '/memories/other'));
  assert.throws(() => reader.rename('/memories/shared', '/memories/moved'));
  assert.throws(() => reader.remove('/memories/shared'));
  const [last] = entryHistory(a.id, map);
  assert.equal(historyVersion(b.id, last.id).previous_content, 'Second edition');
  for (const p of [c, local]) {
    const store = memoryStore(p.id);
    assert.equal(getEntry(p.id, map), null);
    assert.equal(historyVersion(p.id, last.id), null);
    assert.deepEqual(entryHistory(p.id, map), []);
    assert.deepEqual(store.search('Waterfall'), []);
    assert.throws(() => store.restoreVersion(last.id));
    assert.throws(() => store.view(map));
    assert.doesNotMatch(await repositorySnapshot(p), /Waterfall/);
    store.save(map, p.name);
  }
  assert.equal(await repositorySnapshot(local), '');
  assert.match(reader.view(map), /Waterfall/);
  reader.restoreVersion(last.id);
  assert.equal(getEntry(a.id, map).content, 'Second edition');
  deleteProject(a.id);
  reader.remove(map);
  assert.equal(getEntry(b.id, map), null);
  reader.restoreVersion(entryHistory(b.id, map)[0].id);
  assert.equal(getEntry(b.id, map).content, 'Second edition');
  assert.equal(getEntry(c.id, map).content, 'C');
  assert.equal(getEntry(local.id, map).content, 'D');
});

test('a portable backup includes one copy per repository and preserves local changes on restore', async () => {
  const a = project('New A', 'Example/One');
  const b = project('New B', 'example/one');
  const c = project('New C', 'example/two');
  const commit = 'a'.repeat(40);
  saveMap(a.id, 'Portable map', 'create', 'owner', { commit });
  memoryStore(c.id).save(map, 'Old map');
  const file = path.join(tmp, 'portable.zip');
  const bytes = await buffer(makeBackup().outputStream);
  fs.writeFileSync(file, bytes);
  const zip = await yauzl.fromBufferPromise(bytes);
  const lists = [];
  for await (const entry of zip.eachEntry()) lists.push(String(await buffer(await zip.openReadStreamPromise(entry))));
  assert.equal(lists.join('').split('Portable map').length, 2);
  for (const p of [a, b, c]) deleteProject(p.id);
  db.exec("DELETE FROM repository_maps WHERE repo = 'example/one'");
  memoryStore(project('Local', 'EXAMPLE/two').id).save(map, 'Keep this map');
  const result = await restoreBackup(file, { folderFor: async () => fs.mkdtempSync(path.join(tmp, 'restored-')) });
  assert.equal(result.imported.length, 3, JSON.stringify(result.skipped));
  const restored = (p) => getProject(result.imported.find((r) => r.old_id === p.id).id);
  assert.equal(restored(a).github_base, 'release');
  assert.equal(getEntry(restored(a).id, map).checked_commit, commit);
  assert.match(await repositorySnapshot(restored(a)), /comparison unavailable/);
  assert.equal(getEntry(restored(b).id, map).content, 'Portable map');
  assert.equal(entryHistory(restored(b).id, map).length, 1);
  assert.equal(getEntry(restored(c).id, map).content, 'Keep this map');
});
