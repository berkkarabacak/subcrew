import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The SDK and child test servers must never send a fixture key to Anthropic.
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1';

// No test may reach a real Subcrew's data, also when an agent runs the tests inside Subcrew: whatever a test file forgets
// to set, or sets too late, ends up in a folder of this process. Test files still choose their own folders after this.
for (const name of Object.keys(process.env)) if (/^RUNNER_/i.test(name)) delete process.env[name];
const root = path.join(os.tmpdir(), `subcrew-test-${process.pid}-${Date.now()}`);
Object.assign(process.env, {
  RUNNER_DATA_DIR: path.join(root, 'data'),
  RUNNER_PROJECTS_DIR: path.join(root, 'projects'),
  KIMI_CODE_HOME: path.join(root, 'kimi'),
  CODEX_HOME: path.join(root, 'codex'),
});
process.on('exit', () => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* still open on Windows: the system clears its temp folder */ }
});
