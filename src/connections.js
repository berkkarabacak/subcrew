import { db } from './db.js';
import { getSetting } from './settings.js';
import { agentSignedIn } from './availability.js';
import { connectionChange } from '../public/js/connections.js';

// A sign-in check may be unavailable just after restart or during an outage. A project
// with a saved session on an existing account also tells us that subscription was set up.
const savedSession = db.prepare(`SELECT 1 FROM projects p JOIN agent_accounts a ON a.id = p.session_account_id
  WHERE a.agent = ? LIMIT 1`);
const subscription = (agent) => agentSignedIn(agent) ?? Boolean(savedSession.get(agent));

// Never start a CLI or use a configured API URL here.
const providers = [
  ['ChatGPT', 'chatgpt.com', () => subscription('codex')],
  ['Kimi', 'api.kimi.com', () => subscription('kimi')],
  ['Antigravity', 'antigravity.google', () => subscription('antigravity')],
  ['Claude', 'api.anthropic.com', () => getSetting('api_key')],
  ['OpenAI API', 'api.openai.com', () => getSetting('openai_key')],
  ['OpenRouter', 'openrouter.ai', () => getSetting('openrouter_key')],
  ['GitHub', 'api.github.com', () => true],
];

export function checkConnections() {
  const signal = AbortSignal.timeout(5000);
  return Promise.all(providers.filter(([, , configured]) => configured()).map(async ([name, host]) => {
    try {
      // Even a redirect or an HTTP error proves the host answered.
      await fetch(`https://${host}/`, { method: 'HEAD', credentials: 'omit', redirect: 'manual', signal });
      return { name, reachable: true };
    } catch {
      return { name, reachable: false };
    }
  }));
}

const recentLogs = db.prepare(`SELECT type, CASE WHEN type IN ('warning', 'result') THEN content END AS content
  FROM run_logs WHERE run_id = ? ORDER BY seq DESC`);

// Only the session's own error or a sustained reconnect warning, never chat or tool output.
export function lostConnection(run) {
  if (run.status === 'failed' && (!run.end_reason || run.end_reason === 'error')) {
    const error = run.error ?? '';
    return /\b(ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|network is unreachable|no route to host)\b/i.test(error) ||
      /temporary failure in name resolution|could not resolve host|failed to lookup address|fetch failed|error sending request for url/i.test(error) ||
      /GitHub could not be reached\.|Could not reach api\.anthropic\.com\.|The connection to OpenRouter was interrupted\.|^Connection error\.?$/i.test(error);
  }
  const stuck = run.status === 'limit_reached' && ['stuck', 'time_limit'].includes(run.end_reason);
  if (!stuck && run.status !== 'running') return false;
  for (const entry of recentLogs.iterate(run.id)) {
    if (stuck && entry.type === 'warning' && entry.content.startsWith('API error (connection), retrying in ')) return true;
    const lost = connectionChange(entry);
    if (lost !== null) return lost;
  }
  return false;
}
