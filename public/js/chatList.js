// The list of all chats on the start page: search, choose one, many or all, and delete them. The page it is on asks
// first, deletes and offers Undo (onDelete). Everything comes from GET /api/chats (src/conversations.js).
import { $, $$, api, attempt, esc, state, icon, agentAvatar, timeAgo } from './util.js';
import { foldSearchText } from './foldText.js';
import { menuOpen } from './menu.js';
import { failedSessions } from './sidebar.js';

const FIRST = 30;
const MORE = 100;

/** The chats whose title and project name have every word of `query` in them. */
export function findChats(chats, query) {
  const words = foldSearchText(query).split(/\s+/).filter(Boolean);
  if (!words.length) return chats;
  return chats.filter((c) => {
    const text = foldSearchText(`${c.title} ${c.project}`);
    return words.every((word) => text.includes(word));
  });
}

/** [[heading, chats], ...] without the empty ones, each in the order of `chats`. Days are the calendar's, not 24 hours. */
export function groupChats(chats, now = new Date()) {
  const start = (daysAgo) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
  const days = [['Today', start(0)], ['Yesterday', start(1)], ['Last 7 days', start(7)], ['Older', -Infinity]];
  const groups = new Map([['Pinned', []], ...days.map(([name]) => [name, []])]);
  for (const c of chats) {
    const at = Date.parse(c.last_active) || 0;
    groups.get(c.pinned ? 'Pinned' : days.find(([, from]) => at >= from)[0]).push(c);
  }
  return [...groups].filter(([, list]) => list.length);
}

/** Shift+click: every id from one to the other, whichever comes first. None when one of them is not in `ids`. */
export function idsBetween(ids, one, other) {
  const [a, b] = [ids.indexOf(one), ids.indexOf(other)];
  return a < 0 || b < 0 ? [] : ids.slice(Math.min(a, b), Math.max(a, b) + 1);
}

const sign = (kind, label) => `<span class="side-dot ${kind}" role="img" aria-label="${label}" title="${label}"></span>`;

function rowHtml(c, selecting) {
  const row = `${agentAvatar(c.agent, 16)}
    <span class="chats-text"><b>${esc(c.title)}</b><small>${esc(c.project)}</small></span>
    ${c.running ? sign('working', 'Working now') : Object.hasOwn(failedSessions, c.last_status) ? sign('failed', failedSessions[c.last_status]) : ''}
    ${c.pinned ? `<span class="chats-pin" role="img" aria-label="Pinned" title="Pinned">${icon('pin', 13)}</span>` : ''}
    <time datetime="${esc(c.last_active)}">${esc(timeAgo(c.last_active))}</time>`;
  return selecting
    ? `<li><label class="chats-row"><input type="checkbox" data-chat="${c.id}" />${row}</label></li>`
    : `<li><a class="chats-row" href="#/project/${c.project_id}/chat/${c.id}" data-chat="${c.id}">${row}</a></li>`;
}

const frameHtml = (canDelete) => `
  <section class="chats" aria-labelledby="chats-title">
    <header><h2 id="chats-title">Your chats</h2><span class="muted" id="chats-count" role="status"></span></header>
    <div class="chats-bar" id="chats-bar">
      <b id="chats-selected" role="status" hidden></b>
      <input type="search" id="chats-search" placeholder="Search chats" aria-label="Search your chats by title or project" autocomplete="off" spellcheck="false" />
      ${canDelete ? `
        <div class="chats-actions" id="chats-actions">
          <button type="button" class="small" data-chats="select">Select</button>
          <button type="button" class="small danger" data-chats="delete-all"></button>
        </div>
        <div class="chats-actions" id="chats-selecting" role="group" aria-label="Selected chats" hidden>
          <button type="button" class="small" data-chats="all">Select all</button>
          <button type="button" class="small" data-chats="none">Deselect all</button>
          <button type="button" class="small danger" data-chats="delete">Delete</button>
          <button type="button" class="small" data-chats="cancel">Cancel</button>
        </div>` : ''}
    </div>
    <div id="chats-rows"></div>
    <button type="button" class="small chats-more" data-chats="more" hidden></button>
  </section>`;

/**
 * The owner's chats of all projects, newest first, in `el`. onDelete(chats) gets [{ projectId, id, title, pinned }],
 * asks, deletes and offers Undo; it resolves when done.
 */
export function mountChatList(el, { onDelete }) {
  const canDelete = !state.guest; // a demo guest only looks
  el.innerHTML = frameHtml(canDelete);
  const root = $('.chats', el);
  const search = $('#chats-search', root);
  const button = (name) => $(`[data-chats="${name}"]`, root);
  let chats = [];
  let found = []; // the chats that match the search, in the order the groups show them
  let shown = FIRST;
  let selecting = false;
  const ticked = new Set();
  let anchor = null; // the last chat clicked: Shift+click goes from there
  let drawn = '';
  let request = 0;
  let closed = false;

  function draw() {
    const groups = groupChats(findChats(chats, search.value));
    found = groups.flatMap(([, list]) => list);
    let room = shown;
    const html = groups.map(([name, list]) => {
      const rows = list.slice(0, room);
      room -= rows.length;
      return rows.length ? `<h3>${name}</h3><ul>${rows.map((c) => rowHtml(c, selecting)).join('')}</ul>` : '';
    }).join('') || `<p class="muted">${chats.length ? 'No chat has these words in its title or project.' : 'Your chats show up here.'}</p>`;
    if (html !== drawn) {
      const focused = document.activeElement?.closest('#chats-rows [data-chat]')?.dataset.chat;
      drawn = html;
      $('#chats-rows', root).innerHTML = html;
      if (focused) $(`[data-chat="${focused}"]`, root)?.focus({ preventScroll: true });
    }
    button('more').hidden = found.length <= shown;
    button('more').textContent = `Show more (${found.length - shown})`;
    drawBar();
  }

  function drawBar() {
    const searched = Boolean(search.value.trim());
    say($('#chats-count', root), searched ? `${found.length} of ${chats.length}` : String(chats.length || ''));
    $('#chats-bar', root).hidden = !chats.length;
    if (!canDelete) return;
    $('#chats-actions', root).hidden = selecting;
    $('#chats-selecting', root).hidden = !selecting;
    $('#chats-selected', root).hidden = !selecting;
    button('delete-all').textContent = searched ? `Delete ${found.length} found…` : 'Delete all…';
    button('delete-all').disabled = !found.length;
    const unseen = ticked.size - found.filter((c) => ticked.has(c.id)).length;
    say($('#chats-selected', root), `${ticked.size} selected${unseen ? ` (${unseen} not in this search)` : ''}`);
    button('delete').disabled = !ticked.size;
    for (const box of $$('input[data-chat]', root)) box.checked = ticked.has(Number(box.dataset.chat));
  }

  /** Written only when it changed: a screen reader reads it out each time. */
  function say(status, text) {
    if (status.textContent !== text) status.textContent = text;
  }

  function setSelecting(on) {
    selecting = on;
    ticked.clear();
    anchor = null;
    draw();
    button(on ? 'all' : 'select').focus({ preventScroll: true });
  }

  function toggle(id, range) {
    const on = !ticked.has(id);
    const between = range ? idsBetween(found.map((c) => c.id), anchor, id) : [];
    for (const one of between.length ? between : [id]) {
      if (on) ticked.add(one);
      else ticked.delete(one);
    }
    anchor = id;
    drawBar();
  }

  async function remove(list) {
    await onDelete(list.map((c) => ({ projectId: c.project_id, id: c.id, title: c.title, pinned: c.pinned })));
    await attempt(refresh); // at once: the page's own refresh comes a moment later
  }

  const actions = {
    select: () => setSelecting(true),
    cancel: () => setSelecting(false),
    all() {
      for (const c of found) ticked.add(c.id);
      drawBar();
    },
    none() {
      ticked.clear();
      drawBar();
    },
    delete: () => remove(chats.filter((c) => ticked.has(c.id))),
    'delete-all': () => remove(found),
    more() {
      const next = found[shown];
      shown += MORE;
      draw();
      $(`[data-chat="${next.id}"]`, root).focus({ preventScroll: true });
    },
  };

  search.addEventListener('input', () => {
    shown = FIRST;
    draw();
  });
  root.addEventListener('click', (e) => {
    const action = e.target.closest('[data-chats]');
    if (action) {
      actions[action.dataset.chats]();
      return;
    }
    const box = e.target.closest('label.chats-row')?.control;
    if (!box) return;
    // Beside its box, the browser would click the box as well, and with Shift not every browser does.
    if (e.target !== box) e.preventDefault();
    toggle(Number(box.dataset.chat), e.shiftKey);
  });
  const onKey = (e) => {
    if (e.key !== 'Escape' || !selecting || e.isComposing || e.defaultPrevented) return;
    // Something on top of the list takes it: a menu, a question, the search, the sidebar on a phone.
    if (menuOpen() || $('#modal-root').children.length || $('dialog[open]') || root.closest('[inert]')) return;
    e.preventDefault();
    e.stopPropagation();
    setSelecting(false);
  };
  document.addEventListener('keydown', onKey);

  async function refresh() {
    const mine = ++request;
    const next = await api('GET', '/api/chats');
    if (closed || mine !== request) return;
    chats = next.chats;
    const here = new Set(chats.map((c) => c.id));
    const before = ticked.size;
    for (const id of ticked) if (!here.has(id)) ticked.delete(id);
    // Every ticked chat was deleted: done choosing.
    const done = before > 0 && !ticked.size;
    const focused = $('#chats-bar', root).contains(document.activeElement);
    if (done) selecting = false;
    draw();
    if (done && focused) button('select').focus({ preventScroll: true });
  }

  return {
    refresh,
    close() {
      closed = true;
      document.removeEventListener('keydown', onKey);
    },
  };
}
