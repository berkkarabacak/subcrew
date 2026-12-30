import { $, api, agentAvatar, agentLabel, esc, icon, isSubscription } from './util.js';
import { STEP_VERBS } from './activity.js';

const tools = { command: 'terminal', edit: 'edit', read: 'file', search: 'search', web: 'search', memory: 'book', mcp: 'wrench' };

function leadAgent(rows) {
  const sender = rows[0]?.sender;
  if (!sender?.id || !rows.every((r) => r.sender?.id === sender.id)) return null;
  const name = sender.name ?? '';
  if (/\b(chatgpt|codex)\b/i.test(name)) return 'codex';
  return ['claude', 'kimi', 'antigravity', 'openrouter', 'openai'].find((id) => new RegExp(`\\b${id}\\b`, 'i').test(name));
}

// The header covers all active projects, including any behind "+N more".
export function activeCrew(projects) {
  const all = projects.filter((p) => p.live && p.live.id === p.active_run_id).map((p) => ({
    ...p.live, project: p.name, projectId: p.id,
    href: `#/project/${p.id}` + (p.active_conversation_id ? `/chat/${p.active_conversation_id}` : ''),
  })).sort((a, b) => b.started - a.started || b.id - a.id);
  if (!all.length) return null;
  const rows = all.slice(0, 4);
  const sum = (key) => all.reduce((n, r) => n + r[key], 0);
  return { all, rows, lead: leadAgent(all), started: all.at(-1).started, done: sum('done'), total: sum('total') };
}

export function crewCost(all) {
  const paid = all.filter((r) => !isSubscription(r.agent) && Number.isFinite(r.cost));
  if (!paid.length) return '';
  const amount = paid.reduce((n, r) => n + r.cost, 0);
  return (paid.some((r) => r.agent === 'openai') ? '≈' : '') + (amount > 0 && amount < .01 ? '<$0.01' : '$' + amount.toFixed(2));
}

export function squares({ agent, done, total }) {
  if (!total) return '<span class="crew-working">Working</span>';
  const n = Math.min(4, total);
  const full = Math.floor(done * n / total);
  return `<span class="crew-squares ${esc(agent)}" aria-label="${done} of ${total} steps done">${Array.from({ length: n }, (_, i) =>
    `<i class="${i < full ? 'full' : i === full ? 'half' : ''}"></i>`).join('')}</span>`;
}

function toolHtml(row) {
  const tool = row.tools.at(-1);
  const action = tool?.is_test ? 'Running tests' : STEP_VERBS[tool?.kind] ?? 'Working';
  return icon(tools[tool?.kind] ?? 'spark', 14) + `<span>${action} · ${esc(row.project)}</span>`;
}

// One column per five seconds, moving the window only after six minutes. Empty time stays empty.
export function histogram(rows, now) {
  const columns = Array.from({ length: 72 }, () => []);
  const from = Math.max(Math.min(...rows.map((r) => r.started)), Math.floor(now / 5000) * 5000 - 71 * 5000);
  for (const row of rows) {
    for (const [, at] of row.starts) {
      const col = columns[Math.floor((at - from) / 5000)];
      if (col && at <= now) col.push(row.agent);
    }
  }
  return columns;
}

function historyHtml(rows) {
  const paths = new Map();
  histogram(rows, Date.now()).forEach((col, x) => {
    // Scale tall stacks to the six available dots.
    const size = Math.min(6, col.length);
    for (let y = 0; y < size; y++) {
      const agent = col[Math.floor(y * col.length / size)];
      paths.set(agent, (paths.get(agent) ?? '') + `M${x * 7 + 3.5} ${38.5 - y * 7}h.01`);
    }
  });
  return [...paths].map(([agent, d]) => `<path class="${esc(agent)}" d="${d}"/>`).join('');
}

export function crewRows({ rows, all }) {
  const speaker = rows.filter((r) => r.message).sort((a, b) => Date.parse(b.message.ts) - Date.parse(a.message.ts))[0];
  let y = 32;
  const links = rows.map((r, i) => {
    const name = esc(agentLabel(r.agent));
    const speaking = speaker === r;
    // Match the fixed row and bubble heights in agents-pill.css. Text truncates to one line.
    const x = 40 + (rows.length - 1) * 2 - i * 4;
    const line = `M${x} -20 V${y - 20} Q${x} ${y} ${x + 20} ${y} H76`;
    y += 68 + (speaking ? 64 : 0);
    return `<a href="${esc(r.href)}" data-session="${r.id}" class="crew-row ${esc(r.agent)}${speaking ? ' speaking' : ''}">
      <svg class="crew-branch" aria-hidden="true"><path d="${line}"/></svg>
      ${agentAvatar(r.agent, 21)}
      <span class="crew-copy"><b>${name}</b><span class="crew-action">${toolHtml(r)}</span></span>
      ${squares(r)}
      ${speaking ? `<span class="crew-message"><b>${name}</b><span>${esc(r.message.content.trim().slice(0, 180))}</span></span>` : ''}
    </a>`;
  });
  return links.join('') + (all.length > rows.length ? `<span class="crew-more">+${all.length - rows.length} more</span>` : '');
}

// Keep unchanged digits still, including when a counter gains a place.
function roll(el, value) {
  const before = el.textContent;
  if (before === value) return;
  el.innerHTML = [...value].map((c, i) => {
    const old = before.at(i - value.length);
    return old && old !== c && /\d/.test(c) ? `<span class="crew-roll" data-old="${esc(old)}">${c}</span>` : esc(c);
  }).join('');
}

export function mountAgentsPill(root, refresh) {
  root.innerHTML = `<div class="crew-card">
    <button class="crew-toggle" type="button" aria-expanded="false" aria-controls="crew-details">
      <span class="crew-summary"></span>
      <span class="crew-heading" id="crew-heading"><span class="crew-lead"></span><span class="crew-copy"><b></b>
        <span class="crew-meta"><span class="crew-time"></span><span class="crew-cost"></span></span></span></span>
      <span class="crew-count"><b></b><span></span></span>${icon('chevron', 19)}
    </button>
    <div id="crew-details" inert><div class="crew-clip"><div class="crew-scroll">
      <div class="crew-tree"></div>
      <svg class="crew-history" viewBox="0 0 504 42" preserveAspectRatio="none" role="img" aria-label="Recent tool starts, in five-second intervals">
        <defs><pattern id="crew-dots" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="3.5" cy="3.5" r="1.85"/></pattern></defs>
        <rect width="100%" height="100%" fill="url(#crew-dots)"/><g></g>
      </svg>
    </div></div></div>
  </div><span class="crew-finished" role="status"></span>`;
  const get = (s) => $(s, root);
  const toggle = get('.crew-toggle');
  const tree = get('.crew-tree');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let crew, tick, hide, lastColumn, pending;
  let missed = false;
  let open = false;

  function clock() {
    clearTimeout(tick);
    if (!open || document.hidden) return;
    const seconds = Math.max(0, Math.floor((Date.now() - crew.started) / 1000));
    roll(get('.crew-time'), `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
    if (seconds >= 355 && lastColumn !== Math.floor(Date.now() / 5000)) history();
    tick = setTimeout(clock, 1000 - (Date.now() - crew.started) % 1000);
  }

  function history() {
    lastColumn = Math.floor(Date.now() / 5000);
    get('.crew-history g').innerHTML = historyHtml(crew.rows);
  }

  function showRows(travel) {
    const focus = document.activeElement?.dataset.session;
    tree.innerHTML = crewRows(crew);
    if (focus) (get(`[data-session="${focus}"]`) ?? toggle).focus({ preventScroll: true });
    const path = get('.speaking path');
    if (travel && path && !reduced.matches) {
      const dot = document.createElementNS(path.namespaceURI, 'circle');
      dot.setAttribute('r', '3.5');
      path.after(dot);
      dot.style.offsetPath = `path("${path.getAttribute('d')}")`;
      dot.animate({ offsetDistance: ['0%', '100%'] }, { duration: 540, easing: 'ease-in-out' }).finished.then(() => dot.remove());
    }
  }

  function details() {
    const { lead, rows, all } = crew;
    get('.crew-lead').innerHTML = lead ? agentAvatar(lead, 24) : '<img src="/icon.png" alt="Subcrew" width="40" height="40">';
    get('.crew-heading b').textContent = rows[0].title;
    roll(get('.crew-cost'), crewCost(all));
    showRows(false);
    history();
    clock();
  }

  function expand(value) {
    if (open === value || !crew) return;
    open = value;
    toggle.setAttribute('aria-expanded', String(open));
    get('#crew-details').inert = !open;
    root.classList.toggle('expanded', open);
    if (open) {
      get('.crew-scroll').scrollTop = 0;
      toggle.setAttribute('aria-describedby', 'crew-heading');
      details();
    } else {
      toggle.removeAttribute('aria-describedby');
      clearTimeout(tick);
    }
  }

  toggle.addEventListener('click', () => expand(!open));
  tree.addEventListener('click', (e) => {
    if (e.target.closest('a')) expand(false);
  });
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !open) return;
    e.preventDefault();
    expand(false);
    toggle.focus();
  });
  window.addEventListener('hashchange', () => expand(false));
  document.addEventListener('visibilitychange', () => {
    clearTimeout(tick);
    if (!document.hidden && (crew || missed)) refresh();
  });

  function update(projects) {
    if (document.hidden) return;
    const next = activeCrew(projects);
    const finished = get('.crew-finished');
    if (!next) {
      if (!crew) return;
      expand(false);
      crew = null;
      get('.crew-card').hidden = true;
      finished.textContent = 'Work ended';
      hide = setTimeout(() => { root.hidden = true; }, 2400);
      return;
    }
    clearTimeout(hide);
    crew = next;
    const { rows, all, done, total } = crew;
    root.hidden = false;
    finished.textContent = '';
    get('.crew-card').hidden = false;
    root.dataset.size = rows.length;
    const more = all.length > 4 ? `<small>+${all.length - 4}</small>` : '';
    get('.crew-summary').innerHTML = `<span class="crew-faces">${rows.map((r) => agentAvatar(r.agent, 21)).join('')}${more}</span>
      ${total ? rows.map(squares).join('') : '<span>Working</span>'}`;
    get('.crew-count').hidden = !total;
    roll(get('.crew-count b'), String(done));
    roll(get('.crew-count > span'), '/' + total);
    toggle.setAttribute('aria-label', `${all.length} active session${all.length === 1 ? '' : 's'}${total ? `, ${done} of ${total} steps done` : ''}`);
    if (open) details();
  }

  // A step can start or end while the sidebar request is in flight. Replay those events
  // on the latest snapshot. Step ids and message sequence numbers prevent duplicates.
  async function loadProjects() {
    if (document.hidden) {
      missed = true;
      return api('GET', '/api/projects');
    }
    const events = pending = [];
    try {
      const projects = await api('GET', '/api/projects?live=1');
      if (pending === events) {
        missed = document.hidden;
        update(projects);
        for (const ev of events) apply(ev);
      }
      return projects;
    } finally {
      if (pending === events) pending = null;
    }
  }

  function event(ev) {
    if (document.hidden) return;
    if (ev.type === 'memory-changed') {
      if (pending || crew?.all.some((r) => r.projectId === ev.data.projectId)) refresh();
      return;
    }
    pending?.push(ev);
    apply(ev);
  }

  function apply({ type, data }) {
    if (!crew || document.hidden) return;
    const row = crew.all.find((r) => r.id === data.runId && r.projectId === data.projectId);
    if (!row) return;
    if (type === 'log') {
      if (data.type !== 'assistant' || !data.content.trim() || data.seq <= row.message?.seq) return;
      row.message = { seq: data.seq, ts: data.ts, content: data.content.trim().slice(0, 180) };
      if (open && crew.rows.includes(row)) showRows(true);
    } else if (data.cost != null) {
      row.cost = data.cost;
      if (open) roll(get('.crew-cost'), crewCost(crew.all));
    } else {
      if (data.tool) {
        if (row.starts.some(([id]) => id === data.tool.id)) return;
        row.tools.push(data.tool);
        row.starts.push([data.tool.id, data.started]);
        if (row.starts.length > 240) row.starts.shift();
      } else row.tools = row.tools.filter((t) => t.id !== data.ended);
      if (!open || !crew.rows.includes(row)) return;
      get(`[data-session="${row.id}"] .crew-action`).innerHTML = toolHtml(row);
      if (data.tool) history();
    }
  }
  return { loadProjects, event };
}
