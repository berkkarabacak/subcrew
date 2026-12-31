import fs from 'node:fs';
import path from 'node:path';
import { accountsFor, extraAccountHome } from './accounts.js';
import { antigravityHome } from './agents/antigravityInfo.js';
import { codexHome } from './agents/codexInfo.js';
import { kimiHomeDir } from './agents/kimiRecord.js';
import { agentSignedIn } from './availability.js';
import { endReasonOf } from './dailyStats.js';
import { db } from './db.js';
import { getSetting } from './settings.js';
import { connectionChange } from '../public/js/connectivity.js';

// Never start a CLI or refresh a login for diagnostics. On a cold cache, check
// for the local sign-in files without opening them, including extra accounts.
function subscriptionSetUp(agent) {
  return agentSignedIn(agent) ?? accountsFor(agent).some(account => {
    const home = extraAccountHome(account);
    if (agent === 'codex') return fs.existsSync(path.join(home ?? codexHome(), 'auth.json'));
    if (agent === 'antigravity') {
      const token = path.join(home ?? antigravityHome(), 'antigravity-cli', 'antigravity-oauth-token');
      return fs.existsSync(token) || fs.existsSync(token + '.runner-backup');
    }
    // Kimi names its login file after the provider. Ignore the separate MCP subfolder.
    try {
      return fs.readdirSync(path.join(kimiHomeDir(home), 'credentials')).some(name => name.endsWith('.json'));
    } catch {
      return false;
    }
  });
}

// Only these hosts, even if an agent or GitHub uses a custom base URL.
export async function checkConnectivity() {
  const targets = [
    ['ChatGPT', 'chatgpt.com', subscriptionSetUp('codex')],
    ['Kimi', 'api.kimi.com', subscriptionSetUp('kimi')],
    ['Antigravity', 'cloudcode-pa.googleapis.com', subscriptionSetUp('antigravity')],
    ['Claude', 'api.anthropic.com', Boolean(getSetting('api_key'))],
    ['OpenAI API', 'api.openai.com', Boolean(getSetting('openai_key'))],
    ['OpenRouter', 'openrouter.ai', Boolean(getSetting('openrouter_key'))],
    ['GitHub', 'api.github.com', true],
  ];
  const signal = AbortSignal.timeout(5000);
  return Promise.all(targets.filter(([, , enabled]) => enabled).map(async ([name, host]) => {
    try {
      // Even a redirect, authentication challenge or server error is an answer.
      await fetch(`https://${host}/`, { method: 'HEAD', credentials: 'omit', redirect: 'manual', signal });
      return { name, reachable: true };
    } catch {
      return { name, reachable: false };
    }
  }));
}

// A sign-in failure, a provider's HTTP error or a quiet agent alone says
// nothing about the server's internet access. Never search chat or tool text.
function transportError(error) {
  if (!error || /\b(?:HTTP|status(?: code)?)\s*:?\s*[45]\d\d\b/i.test(error)) return false;
  return /\b(?:ENETUNREACH|EHOSTUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b/i.test(error) ||
    /\b(?:network (?:is )?(?:unreachable|down)|network error|no internet connection|fetch failed|unable to connect to (?:the )?API)\b/i.test(error) ||
    /\b(?:DNS error|no such host|could not resolve host|temporary failure in name resolution|failed to lookup address information)\b/i.test(error) ||
    /\b(?:error sending request for url|stream disconnected before completion|could not reach api\.anthropic\.com|GitHub could not be reached|connection to OpenRouter was interrupted)\b/i.test(error);
}

const recentLogs = db.prepare(`SELECT type, CASE WHEN type IN ('warning','result') THEN content END AS content
  FROM run_logs WHERE run_id = ? ORDER BY seq DESC`);

export function sessionLostConnection(run) {
  const reason = endReasonOf(run);
  if (reason === 'error') return transportError(run.error);
  if (run.status !== 'running' && reason !== 'stuck' && reason !== 'time_limit') return false;
  if (run.agent !== 'codex' && run.agent !== 'openai') return false;
  for (const log of recentLogs.iterate(run.id)) {
    const change = connectionChange(log);
    if (change !== null) return change;
  }
  return false;
}
