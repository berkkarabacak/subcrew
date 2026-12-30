import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const script = path.resolve('scripts/windows-tests.ps1');
const source = fs.readFileSync(script, 'utf8');
const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const powerShell = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { encoding: 'utf8' });
const hasPowerShell = powerShell.status === 0;

test('the Windows test runner stays ASCII and uses PowerShell 5.1 task settings', () => {
  assert.doesNotMatch(source, /[^\x00-\x7F]/, 'the script must contain ASCII only');
  assert.match(source, /\[ValidateSet\('run', 'install', 'uninstall', 'status'\)\]/);
  assert.match(source, /New-ScheduledTaskSettingsSet[^\n]*-MultipleInstances IgnoreNew/);
  assert.doesNotMatch(source, /AllowStartIfOnBatteries/); // Not starting on battery is Windows' own default.
  assert.match(source, /-WindowStyle Hidden/);
  assert.match(source, /-test-concurrency=1/);
  assert.match(source, /taskkill\.exe/);
  assert.doesNotMatch(source, /\?\?|ForEach-Object\s+-Parallel/);
});

test('selection accepts only owner pull requests whose head is in the same repository', {
  skip: hasPowerShell ? false : 'PowerShell is not installed on this computer',
}, () => {
  const valid = (number, sha) => ({
    number,
    headRefOid: sha,
    isCrossRepository: false,
    author: { login: 'berkkarabacak' },
    headRepository: { name: 'subcrew' },
    headRepositoryOwner: { login: 'berkkarabacak' },
  });
  const pullRequests = [
    valid(7, 'a'.repeat(40)),
    { ...valid(8, 'b'.repeat(40)), author: { login: 'someone-else' } },
    { ...valid(9, 'c'.repeat(40)), isCrossRepository: true },
    { ...valid(10, 'd'.repeat(40)), headRepositoryOwner: { login: 'a-fork' } },
    { ...valid(11, 'e'.repeat(40)), headRepository: { name: 'another-repository' } },
    { ...valid(12, 'f'.repeat(40)), headRepository: null },
    valid(13, 'not-a-commit'),
    { ...valid(14, '1'.repeat(40)), author: { login: 'BERKKARABACAK' } },
  ];
  const expression = [
    '. $env:SUBCREW_WINDOWS_TEST_SCRIPT',
    '$items = $env:SUBCREW_WINDOWS_TEST_PRS | ConvertFrom-Json',
    "$chosen = @(Select-OwnerPullRequests -PullRequests $items -Owner 'berkkarabacak' -Name 'subcrew')",
    '[Console]::Out.Write((ConvertTo-Json -InputObject $chosen -Compress))',
  ].join('; ');
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', expression], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SUBCREW_WINDOWS_TEST_SCRIPT: script,
      SUBCREW_WINDOWS_TEST_PRS: JSON.stringify(pullRequests),
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map(pr => ({ number: pr.Number, sha: pr.Sha })), [
    { number: 7, sha: 'a'.repeat(40) },
    { number: 14, sha: '1'.repeat(40) },
  ]);
});
