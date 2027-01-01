// Pure helpers for Master in the browser (sidebar entry, start page picker and setup, chat reports and team bar).
// Kept free of DOM access at call time beyond strings so UI tests can import them like sidebar.js and chat.js.
import { esc, icon } from './util.js';

export const teamBarText = (summary = {}) => `${Number(summary?.working) || 0} working · ${Number(summary?.finished) || 0} finished`;

export function teamBarHtml(summary = {}) {
  return `<div class="team-bar" id="team-bar">
    <span class="team-counts" id="team-counts" role="status" aria-live="polite">${esc(teamBarText(summary))}</span>
    <button type="button" class="small" id="team-stop-all" title="Stop Master and all working team agents">Stop all</button>
  </div>`;
}

/** Master first, otherwise in the order given (Array.prototype.sort is stable). */
export function masterFirst(projects) {
  return [...projects].sort((a, b) => Number(Boolean(b.is_master)) - Number(Boolean(a.is_master)));
}

export function masterSidebarHtml(project, { current = false, dot = '' } = {}) {
  if (!project?.is_master) return '';
  const chat = project.sidebar_conversation_id ?? project.conversation_id;
  const href = `#/project/${Number(project.id)}${chat == null ? '' : `/chat/${Number(chat)}`}`;
  return `<div class="side-master${current ? ' here' : ''}" data-master="${Number(project.id)}">
    <a class="side-project-name side-master-link" href="${href}" title="Master"${current ? ' aria-current="page"' : ''}>
      <span class="side-master-icon" aria-hidden="true">${icon('master', 17)}</span>
      <span class="side-project-label">Master</span>
    </a>${dot}
  </div>`;
}

export const masterSetupHtml = () => `
  <p class="muted small">Master is one chat that gives separate jobs to your subscription agents and tells you what came out; it never writes code itself.</p>
  <button type="button" class="btn small" id="setup-master">Set up Master</button>`;

export function teamNeedsRows(team) {
  if (!team || !team.masterId) return [];
  const href = `#/project/${Number(team.masterId)}`;
  const rows = [];
  if (team.runawayStopped) {
    rows.push({ icon: 'master', title: 'Master', text: 'Team reports are held after 20 wake-ups without a message from you. Write to Master to receive them.', href });
  }
  if (team.heldReports > 0) {
    const n = Number(team.heldReports);
    rows.push({
      icon: 'master', title: 'Master',
      text: n === 1 ? '1 report from a team agent still waits after a failure. Send it or write to Master.' : `${n} reports from team agents still wait after failures. Send them or write to Master.`,
      href,
    });
  }
  return rows;
}

/** Reads TEAM-REPORT metadata lines out of a report batch message. */
export function parseTeamReports(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith('TEAM-REPORT ')) continue;
    try {
      const meta = JSON.parse(line.slice('TEAM-REPORT '.length));
      const projectId = Number(meta?.projectId);
      if (!Number.isInteger(projectId) || projectId <= 0 || typeof meta.title !== 'string') continue;
      const chat = meta.chat != null && Number.isInteger(Number(meta.chat)) && Number(meta.chat) > 0 ? Number(meta.chat) : null;
      out.push({ projectId, chat, title: meta.title, summary: String(meta.summary ?? meta.outcome ?? 'finished') });
    } catch { /* not one of ours */ }
  }
  return out;
}

/** Collapsed report links for a user log entry: only actual report batches in the Master's chat, never ordinary messages. */
export function teamReportLinksHtml(project, content) {
  if (!project?.is_master || !String(content ?? '').trimStart().startsWith('<team-reports>')) return '';
  return teamReportsHtml(content);
}

/** One collapsed line per report ("Report from <title>: …") that opens that agent's chat. */
export function teamReportsHtml(textOrList) {
  const list = Array.isArray(textOrList) ? textOrList : parseTeamReports(textOrList);
  if (!list.length) return '';
  const links = list.map((r) => {
    const href = r.chat ? `#/project/${r.projectId}/chat/${r.chat}` : `#/project/${r.projectId}`;
    const label = `Report from ${r.title}: ${r.summary}`;
    return `<a class="team-report-line" href="${esc(href)}" title="${esc(label)}" aria-label="${esc(label)}">${icon('chat', 15)}<span class="team-report-text">Report from ${esc(r.title)}: ${esc(r.summary)}</span></a>`;
  }).join('');
  return `<div class="team-reports" aria-label="Reports from team agents">${links}</div>`;
}
