// The start page: a message box that starts a new chat, what needs the owner, what works now, and the chats.
import { $, $$, api, esc, state, icon, toast, agentAvatar, agentLabel, timeAgo } from './util.js';
import { AGENTS, AGENT_PROBLEMS, agentProblem } from './agents.js';
import { availabilitySentence, waitsForAgent } from './availability.js';
import { availabilityBanners } from './availabilityUi.js';
import { projectIndicator, projectLists } from './sidebar.js';
import { SETTINGS_PAGES, settingsAvailable } from './settingsCatalog.js';
import { loadDraft, saveDraft } from './chat.js';
import { mountChatList } from './chatList.js';

const NEEDS_SHOWN = 5;
const OLD_FAILURE_MS = 7 * 86_400_000;
const REDRAW_MS = 30_000;
const DRAFT = 'home';
const LAST_PROJECT = 'homeProject';

const chatHref = (project, chat = project.sidebar_conversation_id) => `#/project/${project.id}${chat == null ? '' : `/chat/${chat}`}`;

/** The projects that can take work, the latest activity first. */
export const usableProjects = (projects) => projectLists(projects, []).get(0).filter((p) => !p.run_blocked_reason);

const KEY_MISSING = {
  claude: (settings) => !settings.has_api_key,
  openai: (settings) => !settings.openai_key_masked,
  openrouter: (settings) => !settings.openrouter_key_masked,
};

/**
 * What waits for the owner, as rows { agent, title, text, href }: first the agents that have projects and cannot work
 * (`page`: their Settings page), then the projects with a failed last session or held messages (`at`: when it failed).
 * A message that waits for its agent starts by itself, and the agent has a row already. Takes the page's `state` with
 * fresh `projects` and `agents` (GET /api/agents).
 */
export function needsYou({ projects = [], agents = {}, agentsAvailability, settings, counts = {} }, now = Date.now()) {
  const rows = [];
  const out = availabilityBanners({ agentsAvailability, settings }).agents;
  for (const { id, page, label } of AGENTS) {
    const problem = settings && KEY_MISSING[id]?.(settings) ? 'key' : agentProblem(id, agents[id]);
    if (counts[id] > 0 && ['key', 'install', 'signin'].includes(problem)) {
      rows.push({ agent: id, page, title: label, text: `${AGENT_PROBLEMS[problem]}.`, href: `#/settings/${page}` });
    } else if (out.has(id)) {
      const fact = agentsAvailability[id];
      const sentence = availabilitySentence(id, fact, { autoStandIn: settings?.auto_stand_in !== false, now });
      rows.push({ agent: id, page, title: label, text: sentence.slice(label.length + 1), href: `#/settings/${page}/${fact.reason === 'cap' ? 'monthly-cap' : 'availability'}` });
    }
  }
  for (const p of usableProjects(projects)) {
    const indicator = projectIndicator(p, agents[p.agent], settings, agentsAvailability, now);
    const run = p.last_run;
    const at = run?.ended_at ?? run?.started_at;
    // A session that was stopped by hand waits for nobody, and the app continues an interrupted one by itself. A
    // failure in a chat that was deleted is over too.
    const failed = indicator?.kind === 'failed' && ['failed', 'limit_reached'].includes(run.status) &&
      now - Date.parse(at) < OLD_FAILURE_MS && [null, undefined, p.sidebar_conversation_id].includes(run.conversation_id);
    const held = (p.queued ?? []).filter((m) => m.held_reason && !waitsForAgent(m)).length;
    const text = [
      failed && indicator.label,
      held && (held === 1 ? '1 message waits for you to send it' : `${held} messages wait for you to send them`),
    ].filter(Boolean).join(' · ');
    if (text) rows.push({ agent: p.agent, title: p.name, text, at: failed ? at : null, href: chatHref(p) });
  }
  return rows;
}

/** The projects an agent works on now. `chats`: their chats by project (GET /api/sidebar-conversations). */
export function workingNow(projects, chats = {}) {
  return projects.filter((p) => p.active_run_id).map((p) => ({
    agent: p.agent,
    title: p.name,
    text: chats[p.id]?.find(({ id }) => id === p.active_conversation_id)?.title ?? '',
    at: p.last_run?.started_at,
    href: chatHref(p, p.active_conversation_id),
  }));
}

const rowHtml = ({ agent, page, title, text, href }, time) => `<li${page ? ` data-page="${page}"` : ''}><a href="${esc(href)}">
    ${agentAvatar(agent, 14)}<span class="home-row-text"><b>${esc(title)}</b> ${esc(text)}</span>${time ? `<time>${esc(time)}</time>` : ''}</a></li>`;

const partHtml = (id, title) => `<section class="home-part" id="${id}" aria-labelledby="${id}-title" hidden>
    <h2 id="${id}-title">${title}</h2><div class="home-rows"></div></section>`;

const boxHtml = () => `
  <form class="composer" id="home-form">
    <textarea id="home-message" rows="2" aria-label="Your message"></textarea>
    <div class="composer-bar">
      <div class="composer-info">
        <span class="composer-choice home-project"><select id="home-project" aria-label="Project"></select>${icon('chevron', 12)}</span>
        <span class="home-agent" id="home-agent" title="The agent that will do it"></span>
      </div>
      <div class="composer-actions">
        <button type="submit" class="send-btn" id="home-send" title="Send (Enter)" aria-label="Send" disabled>${icon('send', 18)}</button>
      </div>
    </div>
  </form>
  <p class="field-msg bad" id="home-error" role="alert"></p>
  <a class="btn primary big" id="home-new" href="#/new" hidden>${icon('plus')} New project</a>`;

function lastProject() {
  try {
    return Number(localStorage.getItem(LAST_PROJECT));
  } catch {
    return 0;
  }
}

export function mountHome(view, { loadAgents, onDelete }) {
  let closed = false;
  let projects = state.projects.length ? state.projects : null; // null: not loaded yet
  let chats = {};
  let agents = {};
  let chosen = lastProject();
  let allNeeds = false;
  let request = 0;
  const drawn = new Map();

  view.innerHTML = `<div class="home">
    <div class="home-start">
      <h1>${state.guest ? 'Welcome to Subcrew' : 'What should we work on?'}</h1>
      ${state.guest ? '' : boxHtml()}
    </div>
    ${partHtml('home-needs', 'Needs you')}
    ${partHtml('home-working', 'Working now')}
    <div id="home-chats"></div>
  </div>`;
  if (!state.guest) wireBox();
  $('#home-needs', view).addEventListener('click', (e) => {
    if (e.target.id !== 'home-all-needs') return;
    allNeeds = !allNeeds;
    draw();
  });
  const list = mountChatList($('#home-chats', view), { onDelete });
  // Only the times change by themselves ("5 min ago"); everything else comes with an event of the app (app.js).
  const timer = setInterval(draw, REDRAW_MS);
  draw();

  /** Draws `html` in `el` when it changed. The keyboard stays on the same link or button. */
  function put(el, html) {
    if (drawn.get(el) === html) return;
    drawn.set(el, html);
    const nameOf = (item) => item.getAttribute('href') ?? item.id;
    const focused = el.contains(document.activeElement) ? nameOf(document.activeElement) : null;
    el.innerHTML = html;
    if (focused) $$('a, button', el).find((item) => nameOf(item) === focused)?.focus({ preventScroll: true });
  }

  function wireBox() {
    const input = $('#home-message', view);
    const send = $('#home-send', view);
    const error = $('#home-error', view);
    const picker = $('#home-project', view);
    const ready = () => { send.disabled = input.readOnly || !input.value.trim(); };
    const choose = (id) => {
      chosen = id;
      try {
        localStorage.setItem(LAST_PROJECT, id);
      } catch {
        /* storage blocked: the project with the latest activity is offered next time */
      }
    };
    input.value = loadDraft(DRAFT);
    ready();
    input.addEventListener('input', () => {
      saveDraft(DRAFT, input.value);
      error.textContent = '';
      ready();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      $('#home-form', view).requestSubmit();
    });
    picker.addEventListener('change', () => {
      if (picker.value === 'new') {
        location.hash = '#/new';
        return;
      }
      choose(Number(picker.value));
      error.textContent = '';
      draw();
    });
    $('#home-form', view).addEventListener('submit', async (e) => {
      e.preventDefault();
      const message = input.value.trim();
      const project = projects?.find((p) => p.id === chosen);
      if (!message || !project || input.readOnly) return;
      choose(project.id);
      error.textContent = '';
      input.readOnly = true; // what is typed now would be lost when the chat opens
      ready();
      try {
        const r = await api('POST', `/api/projects/${project.id}/chat`, { message, new_conversation: true });
        saveDraft(DRAFT, '');
        // Without a chat yet the message waits in the queue: the new chat page shows it there and opens its chat once
        // the agent starts on it (chatOnQueue in chat.js).
        if (!closed) location.hash = `#/project/${project.id}/chat/${r.conversationId ?? 'new'}`;
      } catch (err) {
        if (closed) toast(err.message, 'error');
        else error.textContent = err.message;
      } finally {
        input.readOnly = false;
        ready();
      }
    });
    // Not on a phone, where it would open the keyboard, and not under a dialog.
    if (matchMedia('(pointer: fine)').matches && !$('#modal-root').children.length) input.focus({ preventScroll: true });
  }

  function drawBox() {
    const usable = usableProjects(projects ?? []);
    const none = projects ? !usable.length : state.counts?.all === 0;
    $('#home-form', view).hidden = none;
    $('#home-new', view).hidden = !none;
    if (!usable.length) return;
    // Kept from here on, so that new activity elsewhere does not change it under a message being written.
    const project = usable.find((p) => p.id === chosen) ?? usable[0];
    chosen = project.id;
    const picker = $('#home-project', view);
    if (picker !== document.activeElement) {
      put(picker, `<optgroup label="Projects">${usable.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</optgroup><option value="new">New project…</option>`);
    }
    picker.value = String(project.id);
    // While the agent is out of usage or credit, the one that takes its new work does it.
    const fact = state.agentsAvailability?.[project.agent];
    const agent = (fact && !fact.available && fact.takes_new_work_instead) || project.agent;
    const label = agentLabel(agent);
    put($('#home-agent', view), `<span class="composer-agent">${agentAvatar(agent, 16)}</span><span>${esc(label)}</span>`);
    $('#home-message', view).placeholder = project.active_run_id ? `${label} is working there. Your message waits for its turn…` : `Tell ${label} what to do…`;
  }

  function drawPart(id, rows, time, more = '') {
    const part = $(`#${id}`, view);
    part.hidden = !rows.length;
    put($('.home-rows', part), `<ul>${rows.map((row) => rowHtml(row, row.at && time(row.at))).join('')}</ul>${more}`);
  }

  function draw() {
    if (!state.guest) {
      drawBox();
      // A Member cannot open the owner's Settings pages: for them the banner above the page tells about an agent.
      const needs = needsYou({ ...state, projects: projects ?? [], agents }).filter(({ page }) => !page || settingsAvailable(SETTINGS_PAGES[page], state));
      const more = needs.length > NEEDS_SHOWN
        ? `<button type="button" class="linklike" id="home-all-needs">${allNeeds ? 'Show fewer' : `Show all ${needs.length}`}</button>` : '';
      drawPart('home-needs', allNeeds ? needs : needs.slice(0, NEEDS_SHOWN), timeAgo, more);
    }
    drawPart('home-working', workingNow(projects ?? [], chats), (at) => `Started ${timeAgo(at)}`);
  }

  async function loadProjects() {
    const mine = ++request;
    const loaded = await api('GET', '/api/projects');
    const busy = loaded.filter((p) => p.active_run_id).map((p) => p.id);
    const titles = busy.length ? await api('GET', `/api/sidebar-conversations?projects=${busy.join(',')}`).catch(() => ({})) : {};
    if (closed || mine !== request) return;
    projects = loaded;
    chats = titles;
    draw();
    // Asking the agents can take a while: the rest of the page does not wait for it.
    if (!state.guest) loadAgents().then((info) => {
      if (closed || !info) return;
      agents = info;
      draw();
    });
  }

  return {
    refresh: () => Promise.all([list.refresh(), loadProjects()]),
    close() {
      closed = true;
      clearInterval(timer);
      list.close();
    },
  };
}
