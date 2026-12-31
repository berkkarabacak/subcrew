import { spawn } from 'node:child_process';
import os from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { killTree } from './agents/processes.js';
import { shellEnv } from './agents/shellEnv.js';
import { redact } from './redact.js';

const windows = process.platform === 'win32';
const pending = [];
let running = 0;

// The runner holds the project lock while it waits for one of the two app-wide slots.
export function runProjectCheck({ folder, command, timeoutMs, signal, onStart }) {
  return new Promise(resolve => {
    const cancel = () => {
      pending.splice(pending.indexOf(start), 1);
      resolve({ status: 'not_run', detail: 'Checks stopped.' });
    };
    async function start() {
      signal.removeEventListener('abort', cancel);
      running++;
      try {
        signal.throwIfAborted();
        onStart?.();
        resolve(await execute(folder, command, timeoutMs, signal));
      } catch {
        resolve({ status: 'not_run', detail: 'Could not run checks.' });
      } finally {
        running--;
        pending.shift()?.();
      }
    }
    if (running < 2) return start();
    pending.push(start);
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// Keep bounded buffers even for very long lines. Redact before cutting the excerpt to size.
function capture() {
  let failures = '';
  let tail = '';
  const remember = line => {
    if (failures.length < 3000 && /(?:✖|×|\b(?:not ok|fail(?:ed|ure|ures)?|error|assert\w*)\b|\w+Error:)/i.test(line)) {
      failures += line.slice(0, 3000) + '\n';
    }
  };
  return {
    listen(stream) {
      let partial = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        tail = (tail + chunk).slice(-8192);
        if (failures.length >= 3000) return;
        const lines = (partial + chunk).split(/[\r\n]/);
        partial = lines.pop().slice(-8192);
        for (const line of lines) remember(line);
      });
      stream.on('end', () => remember(partial));
    },
    excerpt(code) {
      const clean = text => redact(stripVTControlCharacters(text)).trim();
      const head = 'Exit code ' + code + '\n';
      const end = clean(tail);
      const first = clean(failures).split('\n').filter(line => !end.slice(-1500).includes(line)).join('\n').slice(0, 1450);
      // Leave space for the automatic follow-up instruction within the 3,000-character limit.
      const prefix = head + (first ? first + '\n' : '');
      return (prefix + end.slice(prefix.length - 2900)).trim();
    },
  };
}

function execute(folder, command, timeoutMs, signal) {
  const started = Date.now();
  const output = capture();
  // On Unix a reader in the child's group also kills the group if the app dies without shutdown.
  const supervise = 'exec 3<&0; (read -r line <&3 || kill -KILL -$$) & exec /bin/sh -c "$1" </dev/null 3<&-';
  const child = spawn(windows ? command : 'nice', windows ? [] : ['-n', '10', '/bin/sh', '-c', supervise, 'check', command], {
    cwd: folder, shell: windows, env: shellEnv(), windowsHide: true, detached: !windows,
    stdio: [windows ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (windows && child.pid) {
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* already exited */ }
  }
  output.listen(child.stdout);
  output.listen(child.stderr);
  return new Promise(resolve => {
    let problem;
    const stop = () => killTree(child, { group: !windows });
    const timer = setTimeout(() => {
      problem = 'Checks reached the time limit.';
      stop();
    }, timeoutMs);
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', () => { problem = 'Could not run checks.'; });
    if (!windows) child.once('exit', stop); // include background processes that kept the pipes open
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      const ms = Date.now() - started;
      if (signal.aborted) problem = 'Checks stopped.';
      if (!problem && [null, 126, 127, 9009].includes(code)) problem = 'Could not run checks.';
      if (problem) return resolve({ status: 'not_run', detail: problem, ms });
      if (code === 0) return resolve({ status: 'passed', ms, code });
      const detail = output.excerpt(code);
      if (windows && /not recognized as an internal or external command/i.test(detail)) {
        return resolve({ status: 'not_run', detail: 'Could not run checks.', ms });
      }
      resolve({ status: 'failed', detail, ms, code });
    });
  });
}
