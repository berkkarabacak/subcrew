// Settings → Nodera: connects a Nodera, so that its items can be given to the agents here (src/noderaSettings.js).
import { $, api, attempt, confirmModal, esc, timeAgo } from './util.js';
import { commandBox, pageRow, settingsSection, switchControl } from './settingsUi.js';

const URL = '/api/settings/nodera';

export const noderaPage = () => `<div id="nodera-settings">${settingsSection('Connection', `<form id="nodera-connect">
  ${pageRow('nodera', 'connection', {
    control: '<div class="setting-actions" id="nodera-actions"></div>',
    detail: '<p id="nodera-state" role="status">Loading…</p>',
  })}
  <div id="nodera-fields" hidden>
    ${pageRow('nodera', 'address', {
      labelFor: 'nodera-address',
      control: '<input id="nodera-address" name="address" type="url" autocomplete="off" spellcheck="false" placeholder="https://nodera.example.com" aria-describedby="setting-address-description" required>',
    })}
    ${pageRow('nodera', 'key', {
      labelFor: 'nodera-key',
      control: '<input id="nodera-key" name="key" type="password" autocomplete="off" placeholder="ncrew_…" aria-describedby="setting-key-description" required>',
    })}
    <div class="setting-actions"><button type="submit" class="primary">Connect</button><button type="button" id="nodera-cancel" hidden>Cancel</button></div>
  </div>
  <div class="field-msg" id="nodera-message" role="alert"></div>
</form>`)}
${settingsSection('Agents', pageRow('nodera', 'paid-agents', {
    labelFor: 'nodera-paid', control: switchControl('id="nodera-paid" aria-describedby="setting-paid-agents-description" disabled', false),
    detail: '<p>Nodera’s work goes to your subscriptions: ChatGPT, Kimi and Antigravity. When one has no usage left, another one takes over, or the work waits.</p>',
  }))}
${settingsSection('On the server', pageRow('nodera', 'command', {
    detail: `<p>Somebody who looks after the server can do the same there. The command reads the key from its input.</p>${commandBox('node src/cli.js connect-nodera https://nodera.example.com')}`,
  }))}</div>`;

/** How the connection is, in a sentence. */
export function noderaWords({ address, asked_at, problem, open }, ago = timeAgo) {
  if (!address) return 'No Nodera is connected.';
  const where = esc(address.replace(/^https?:\/\//, ''));
  if (problem) return `<span class="field-msg bad">${esc(problem)}</span>`;
  if (!asked_at) return `Connecting with ${where}…`;
  return `Connected with <a href="${esc(address)}" target="_blank" rel="noopener">${where}</a>. Subcrew asked for work ${esc(ago(asked_at))}. ${
    open ? `${open} ${open === 1 ? 'message is' : 'messages are'} being worked on.` : 'There is nothing to do now.'}`;
}

export function wireNoderaSettings(root) {
  const page = $('#nodera-settings', root);
  const form = $('#nodera-connect', page);
  const [state, actions, fields, message, paid, cancel] = ['state', 'actions', 'fields', 'message', 'paid', 'cancel'].map((id) => $(`#nodera-${id}`, page));
  let info = null;
  let timer;

  const showFields = (open) => {
    fields.hidden = !open;
    for (const input of [form.elements.address, form.elements.key]) input.disabled = !open;
    cancel.hidden = !info?.address;
  };
  const draw = () => {
    state.innerHTML = noderaWords(info);
    actions.innerHTML = info.address && fields.hidden
      ? '<button type="button" data-replace>New key</button><button type="button" class="danger" data-disconnect>Disconnect</button>' : '';
    paid.checked = info.paid_agents;
    paid.disabled = false;
  };
  const load = async () => {
    clearTimeout(timer);
    try {
      info = await api('GET', URL);
      if (!info.address) showFields(true);
      draw();
    } catch (error) {
      state.textContent = error.message;
    }
    // The page can stay open while work comes in. It asks no more once another page took its place.
    timer = setTimeout(() => page.isConnected && load(), 5000);
    timer.unref?.();
  };

  form.onsubmit = async (event) => {
    event.preventDefault();
    const button = $('button[type=submit]', form);
    button.disabled = true;
    message.className = 'field-msg';
    message.textContent = 'Connecting…';
    try {
      info = await api('PUT', URL, { address: form.elements.address.value, key: form.elements.key.value });
      form.elements.key.value = '';
      message.textContent = '';
      showFields(false);
      draw();
    } catch (error) {
      message.className = 'field-msg bad';
      message.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
  cancel.onclick = () => {
    message.textContent = '';
    showFields(false);
    draw();
  };
  actions.onclick = async (event) => {
    if (event.target.closest('[data-replace]')) {
      form.elements.address.value = info.address;
      showFields(true);
      draw();
      form.elements.key.focus();
    }
    if (event.target.closest('[data-disconnect]') &&
        await confirmModal('Disconnect Nodera?', 'Its items can’t be given to your agents any more. Work that an agent has now goes on here, and Nodera does not hear how it ends.', 'Disconnect')) {
      if (await attempt(() => api('DELETE', URL), 'Nodera is disconnected.')) await load();
    }
  };
  paid.onchange = async () => {
    const saved = await attempt(() => api('PUT', URL, { paid_agents: paid.checked }));
    if (saved) info = saved;
    else paid.checked = info.paid_agents;
  };
  showFields(false);
  return load();
}
