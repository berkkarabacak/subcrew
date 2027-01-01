// Settings → Nodera in the browser: what it says about the connection, and what its buttons send.
import test from 'node:test';
import assert from 'node:assert/strict';
import { noderaPage, noderaWords, wireNoderaSettings } from '../public/js/noderaSettings.js';

const none = { address: '', key_saved: false, paid_agents: false, asked_at: null, problem: null, open: 0 };
const connected = { ...none, address: 'https://nodera.example.test', key_saved: true, asked_at: '2027-01-01T12:00:00.000Z' };

test('it says in a sentence how the connection is', () => {
  const ago = () => 'just now';
  assert.equal(noderaWords(none, ago), 'No Nodera is connected.');
  assert.match(noderaWords({ ...connected, asked_at: null }, ago), /^Connecting with nodera\.example\.test…$/);
  assert.match(noderaWords(connected, ago), /nodera\.example\.test<\/a>\. Subcrew asked for work just now\. There is nothing to do now\.$/);
  assert.match(noderaWords({ ...connected, open: 1 }, ago), / 1 message is being worked on\.$/);
  assert.match(noderaWords({ ...connected, open: 3 }, ago), / 3 messages are being worked on\.$/);
  assert.match(noderaWords({ ...connected, problem: 'Nodera does not answer. <b>' }, ago), /Nodera does not answer\. &lt;b&gt;/);
});

test('the page has a hidden key field and names no real address', () => {
  const html = noderaPage();
  assert.match(html, /<input id="nodera-key"[^>]*type="password"[^>]*autocomplete="off"/);
  assert.match(html, /connect-nodera https:\/\/nodera\.example\.com/);
});

/** The page's parts, as far as the script touches them, and a server that answers with `info`. */
function view(t, info, { refuse } = {}) {
  const part = (more = {}) => ({ hidden: false, innerHTML: '', textContent: '', className: '', focused: 0, focus() { this.focused += 1; }, ...more });
  const parts = { state: part(), actions: part(), fields: part({ hidden: true }), message: part(), paid: part({ disabled: true }), cancel: part({ hidden: true }) };
  const submit = part();
  const form = part({ elements: { address: part({ value: '' }), key: part({ value: '' }) }, querySelector: () => submit });
  const page = { isConnected: true, querySelector: (selector) => (selector === '#nodera-connect' ? form : parts[selector.replace('#nodera-', '')]) };
  const calls = [];
  const { fetch, document } = globalThis;
  globalThis.document = { createElement: () => ({ remove() {} }), querySelector: () => ({ append() {} }) };
  globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
    assert.equal(url, '/api/settings/nodera');
    if (method !== 'GET') calls.push([method, body && JSON.parse(body)]);
    if (refuse && method === 'PUT') return Response.json({ error: refuse }, { status: 400 });
    if (method === 'PUT') info = { ...info, ...(calls.at(-1)[1].address && { ...connected, asked_at: null }), ...('paid_agents' in calls.at(-1)[1] && { paid_agents: calls.at(-1)[1].paid_agents }) };
    return Response.json(info);
  };
  t.after(() => {
    page.isConnected = false;
    Object.assign(globalThis, { fetch, document });
  });
  const root = { querySelector: () => page };
  return {
    parts, form, calls, submit, load: () => wireNoderaSettings(root),
    press: (data) => parts.actions.onclick({ target: { closest: (selector) => (selector === `[data-${data}]` ? {} : null) } }),
    send: () => form.onsubmit({ preventDefault() {} }),
  };
}

test('without a Nodera it asks for the address and the key, and forgets the key once it is sent', async (t) => {
  const { parts, form, calls, load, send, submit } = view(t, none);
  await load();
  assert.equal(parts.state.innerHTML, 'No Nodera is connected.');
  assert.equal(parts.fields.hidden, false);
  assert.equal(parts.cancel.hidden, true);
  assert.equal(parts.actions.innerHTML, '');
  form.elements.address.value = 'https://nodera.example.test';
  form.elements.key.value = 'ncrew_made_up_key_for_this_test';
  await send();
  assert.deepEqual(calls, [['PUT', { address: 'https://nodera.example.test', key: 'ncrew_made_up_key_for_this_test' }]]);
  assert.equal(form.elements.key.value, '');
  assert.equal(parts.fields.hidden, true);
  assert.match(parts.state.innerHTML, /^Connecting with nodera\.example\.test…$/);
  assert.match(parts.actions.innerHTML, /data-replace.*data-disconnect/);
  assert.equal(submit.disabled, false);
});

test('a refused key stays in the field, with the reason', async (t) => {
  const { parts, form, load, send } = view(t, none, { refuse: 'This is not a key for Subcrew.' });
  await load();
  form.elements.address.value = 'https://nodera.example.test';
  form.elements.key.value = 'something else';
  await send();
  assert.equal(parts.message.textContent, 'This is not a key for Subcrew.');
  assert.match(parts.message.className, /bad/);
  assert.equal(form.elements.key.value, 'something else');
  assert.equal(parts.fields.hidden, false);
});

test('a connected one can get a new key, and the paid agents are a switch of their own', async (t) => {
  const { parts, form, calls, load, press } = view(t, connected);
  await load();
  assert.equal(parts.fields.hidden, true);
  assert.equal(parts.paid.checked, false);
  assert.equal(parts.paid.disabled, false);
  await press('replace');
  assert.equal(parts.fields.hidden, false);
  assert.equal(parts.cancel.hidden, false);
  assert.equal(form.elements.address.value, connected.address);
  assert.equal(form.elements.key.focused, 1);
  parts.cancel.onclick();
  assert.equal(parts.fields.hidden, true);
  parts.paid.checked = true;
  await parts.paid.onchange();
  assert.deepEqual(calls, [['PUT', { paid_agents: true }]]);
  assert.equal(parts.paid.checked, true);
});
