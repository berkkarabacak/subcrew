import { db } from './db.js';
import { bus } from './events.js';
import { agentAvailability, agentSignedIn, refreshStaleStatuses } from './availability.js';
import { getSetting } from './settings.js';
import { flushAlerts, noteDiskOutage, noteOutage, queueRun, subscribers } from './alerts.js';
import { SERVER_MODE } from './serverMode.js';
import { freeDiskBytes } from './system.js';

const GB = 1024 ** 3;

function checkAgents() {
  if (!subscribers().some(p => p.owner && p.options.agent)) return;
  // Share the availability watcher's ten-minute cache, even when no page is open.
  refreshStaleStatuses();
  const used = db.prepare('SELECT agent FROM projects UNION SELECT home_agent FROM projects WHERE home_agent IS NOT NULL').all();
  for (const { agent } of used) {
    const status = agentAvailability(agent);
    const key = { claude: 'api_key', openai: 'openai_key', openrouter: 'openrouter_key' }[agent];
    if (status.reason) noteOutage(agent, 'usage');
    else if (key && !getSetting(key)) noteOutage(agent, 'auth');
    else {
      const signedIn = agentSignedIn(agent);
      if (signedIn != null) noteOutage(agent, signedIn ? undefined : 'auth');
    }
  }
}

export function checkDisk() {
  if (!SERVER_MODE) return;
  const free = freeDiskBytes();
  if (free == null) return;
  if (free > 12 * GB) noteDiskOutage(false);
  else if (free < 10 * GB) noteDiskOutage(true);
}

function warning() {
  console.warn('Subcrew could not check for alerts.');
}

export function startAlerts() {
  const onRun = ({ type, data }) => {
    if (type !== 'run-updated' || !['failed', 'limit_reached', 'success'].includes(data.status)) return;
    try { queueRun(data.runId); } catch { warning(); }
  };
  bus.on('event', onRun);
  const outbox = setInterval(() => flushAlerts().catch(warning), 3000).unref();
  const agents = setInterval(() => {
    try { checkAgents(); } catch { warning(); }
    try { checkDisk(); } catch { warning(); }
  }, 60000).unref();
  return () => {
    bus.off('event', onRun);
    clearInterval(outbox);
    clearInterval(agents);
  };
}
