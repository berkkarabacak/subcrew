import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('run.env preserves the agent check opt-out and an environment override wins', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run.env');
  fs.writeFileSync(file, 'SKIP_AGENT_CHECK=1\n');
  const read = override => execFileSync('bash', ['-euc', `
    . deploy/config.sh
    load_config
    save_config
    printf '%s' "$SKIP_AGENT_CHECK"
  `], { encoding: 'utf8', env: { PATH: process.env.PATH, CONFIG_FILE: file, ...override } });
  assert.equal(read(), '1');
  assert.match(fs.readFileSync(file, 'utf8'), /^SKIP_AGENT_CHECK=1$/m);
  assert.equal(read({ SKIP_AGENT_CHECK: '0' }), '0');
});

test('HOST_ALIASES is kept and becomes one Docker option per host name', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-aliases-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run.env');
  const read = value => execFileSync('bash', ['-euc', `
    . deploy/config.sh
    load_config
    read_host_aliases || { echo refused; exit 0; }
    save_config
    printf '%s\\n' "\${host_alias_options[@]}"
  `], { encoding: 'utf8', env: { PATH: process.env.PATH, CONFIG_FILE: file, ...(value && { HOST_ALIASES: value }) } }).trim();
  assert.equal(read(), '');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /HOST_ALIASES/);
  const both = '--add-host\ndocs.example.com:host-gateway\n--add-host\nitems.example.com:host-gateway';
  assert.equal(read('docs.example.com items.example.com'), both);
  assert.match(fs.readFileSync(file, 'utf8'), /^HOST_ALIASES=docs\.example\.com items\.example\.com$/m);
  assert.equal(read(), both, 'the next release reads the saved names');
  for (const bad of ['localhost', 'https://docs.example.com', 'docs.example.com:1.2.3.4', '*', '--privileged', 'docs.example.com\nPORT=1', 'a.example.com;id']) {
    assert.equal(read(bad), 'refused', bad);
  }
  assert.equal(read(), both, 'a refused value is not saved');
});
