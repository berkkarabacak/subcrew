import { $, esc } from './util.js';
import { AGENTS, moreAgentIds } from './agents.js';
import { agentIcon } from './agentIcons.js';
import { settingsIcon } from './icons.js';
import { searchSettings, settingsAvailable, SETTINGS_GROUPS, SETTINGS_PAGES } from './settingsCatalog.js';
// feat/agent-stand-in: the dot rests while the agent is out of usage, credit or its monthly cap.
import { restingLabel } from './availability.js';
// feat/agent-credits: what the agent has left, under its name (the owner only gets credits).
import { fuelLine, fuelShort } from './credits.js';

/**
 * The dot next to an agent's Settings page: [style, words]. feat/agent-stand-in: 'resting' while it takes no new work
 * ("Out of usage until Wed 10 Dec, 09:00", "Monthly cap reached until 1 Jan", "Out of credit"); `availability` is
 * /api/state agents_availability by agent.
 */
export function agentReadiness(agent, settings, agents, availability) {
  const status = agents?.[agent];
  const resting = availability ? restingLabel(availability[agent])
    : status?.paused_by_cap ? 'Monthly cap reached' : status?.outOfUsage ? 'Out of usage' : null;
  if (status?.error) return ['needed', 'Could not check this agent'];
  const keySetting = AGENTS.find(({ id }) => id === agent)?.keySetting;
  if (keySetting) {
    if (!settings?.[keySetting]) return ['needed', 'API key needed'];
    return resting ? ['resting', resting] : ['ready', 'Ready'];
  }
  if (!status) return resting ? ['resting', resting] : ['unknown', 'Status not checked'];
  if (!status.installed) return ['missing', 'Not installed'];
  if (!status.loggedIn) return ['needed', 'Sign-in needed'];
  return resting ? ['resting', resting] : ['ready', 'Ready'];
}

const MORE_KEY = 'runner.settings.more';
const everyday = new Set(['general', 'limits', 'task-levels', 'account', 'alerts']);

function groupedLinks(item, { flags, agents, settings }, errors) {
  const otherAgents = moreAgentIds(settings, agents, flags.recentAgents);
  const sections = { app: '', agents: '', otherAgents: '', more: '' };
  function section(page) {
    const { agent } = SETTINGS_PAGES[page];
    if (!agent) return everyday.has(page) || errors.has(page) ? 'app' : 'more';
    const status = agents?.[agent];
    const fact = flags.agentsAvailability?.[agent];
    // Missing setup needs attention when a project depends on it. Always surface sign-outs and outages.
    if (errors.has(page) || status?.error || (status?.installed && status.loggedIn === false) ||
        status?.outOfUsage || status?.paused_by_cap || fact?.available === false ||
        flags.counts?.[agent] || fact?.projects) return 'agents';
    return otherAgents.has(agent) ? 'otherAgents' : 'agents';
  }
  for (const { title, pages } of SETTINGS_GROUPS) {
    const visible = pages.filter((page) => settingsAvailable(SETTINGS_PAGES[page], flags));
    for (const [part, group] of Object.entries(Object.groupBy(visible, section))) {
      sections[part] += `<div class="settings-group"><h3>${esc(title)}</h3>${group.map((page) => item(page)).join('')}</div>`;
    }
  }
  const fold = (id, label, body) => body
    ? `<details class="settings-fold" id="${id}"><summary id="${id}-toggle">${label}</summary>${body}</details>` : '';
  return sections.app + sections.agents + fold('settings-agents', 'More agents', sections.otherAgents) +
    fold('settings-more', 'More', sections.more);
}

export function settingsNavigation(sidebar, { back, getContext, onCurrentRow }) {
  const list = () => $('#settings-links', sidebar);
  const input = () => $('#settings-search', sidebar);
  const open = { 'settings-more': false, 'settings-agents': false };
  const closedOn = {};
  try { open['settings-more'] = localStorage.getItem(MORE_KEY) === '1'; } catch {}
  const errors = new Set();
  let observer;
  let lastMarkup;
  function draw() {
    if (!list() || sidebar.hidden) return;
    const { route, flags, agents, settings } = getContext();
    const item = (page, row, title) => {
      const entry = SETTINGS_PAGES[page];
      const active = page === route.page && !row;
      const [color, status] = entry.agent ? agentReadiness(entry.agent, settings, agents, flags?.agentsAvailability) : [];
      const icon = entry.agent ? agentIcon(entry.agent, { size: 18, label: false }) : settingsIcon(entry.icon);
      const credit = entry.agent && !row ? flags?.credits?.[entry.agent] : null;
      const fuel = fuelShort(credit);
      return `<a class="settings-link${active ? ' active' : ''}" href="#/settings/${page}${row ? `/${row}` : ''}"${active ? ' aria-current="page"' : ''}>
        ${icon}<span class="settings-link-label">${esc(title || entry.title)}${row ? `<small>${esc(entry.title)}</small>` : ''}${fuel ? `<small class="fuel-line" title="${esc(fuelLine(credit))}">${esc(fuel)}</small>` : ''}</span>
        ${status && !row ? `<span class="settings-dot ${color}" role="img" aria-label="${esc(status)}" title="${esc(status)}"></span>` : ''}
      </a>`;
    };

    const query = input().value.trim();
    let markup;
    if (query) {
      const results = searchSettings(query, flags);
      markup = results.length ? results.map((result) => item(result.page, result.row, result.title)).join('')
        : '<p class="settings-no-match" role="status">No settings match</p>';
    } else {
      markup = groupedLinks(item, { flags, agents, settings }, errors);
    }
    if (lastMarkup !== markup) {
      const links = list();
      const focused = links.contains(document.activeElement) ? document.activeElement : null;
      const selector = focused && (focused.id ? `#${focused.id}` : `a[href="${focused.getAttribute('href')}"]`);
      links.innerHTML = markup;
      lastMarkup = markup;
      for (const id of Object.keys(open)) {
        const fold = $(`#${id}`, sidebar);
        if (!fold) continue;
        // Deep links reveal their group without changing the saved preference.
        const target = selector && $(selector, fold);
        fold.open = open[id] || (closedOn[id] !== route && Boolean($('[aria-current]', fold))) ||
          Boolean(target && target.tagName === 'A');
        let opened = fold.open;
        fold.addEventListener('toggle', () => {
          if (fold.open === opened || !fold.isConnected) return;
          opened = open[id] = fold.open;
          closedOn[id] = opened ? null : route;
          if (id === 'settings-more') {
            try { localStorage.setItem(MORE_KEY, opened ? '1' : '0'); } catch {}
          }
        });
      }
      if (selector) $(selector, links)?.focus({ preventScroll: true });
    }
  }

  return {
    mount() {
      if (!list()) {
        sidebar.innerHTML = `<a class="settings-back btn ghost" href="${esc(back)}">${settingsIcon('back')} Back</a>
          <h2 id="settings-heading" tabindex="-1">Settings</h2>
          <div class="side-search settings-search">${settingsIcon('search')}
            <input id="settings-search" type="search" aria-label="Search settings" placeholder="Search settings" autocomplete="off" spellcheck="false">
          </div>
          <nav id="settings-links" aria-label="Settings pages"></nav>`;
        input().addEventListener('input', draw);
        list().addEventListener('click', (event) => {
          const link = event.target.closest('a');
          const hash = link?.getAttribute('href');
          const row = hash?.split('/')[3];
          if (hash === location.hash && row && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
            event.preventDefault();
            onCurrentRow(row);
          }
        });
        input().addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && input().value.trim()) {
            event.preventDefault();
            $('a', list())?.click();
          } else if (event.key === 'Escape' && input().value) {
            input().value = '';
            draw();
          }
        });
      }
      draw();
    },
    draw,
    watchErrors(root, page) {
      observer?.disconnect();
      const check = () => {
        const bad = Boolean($('.field-msg.bad:not(:empty), [aria-invalid="true"]', root));
        if (bad === errors.has(page)) return;
        if (bad) errors.add(page);
        else errors.delete(page);
        draw();
      };
      observer = new MutationObserver(check);
      observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-invalid'] });
      check();
    },
    unmount() { observer?.disconnect(); sidebar.replaceChildren(); },
  };
}

export function revealSetting(root, id) {
  const row = $(`#setting-${id}`, root);
  if (!row) return false;
  row.classList.add('setting-highlight');
  row.scrollIntoView({ block: 'center', behavior: 'instant' });
  row.focus({ preventScroll: true });
  setTimeout(() => row.classList.remove('setting-highlight'), 2200);
  return true;
}
