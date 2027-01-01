// Settings → Nodera: the address of a Nodera and the key that it made for this app, so that its items can be given to
// the agents here (src/nodera.js). A page never gets the key back.
import { requireBrowser, requireOwner } from './auth.js';
import { getSetting, setSetting } from './settings.js';
import { normalizeWebAddress } from './webAddress.js';
import { noderaChanged, noderaHealth } from './nodera.js';

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const KEY = /^ncrew_[A-Za-z0-9_-]{20,200}$/;

function cleanAddress(value) {
  const address = normalizeWebAddress(value);
  if (!address) throw badRequest('Enter the address of your Nodera, such as https://nodera.example.com.');
  return address;
}

/** The key as Nodera shows it, without the spaces that came along when it was copied. */
export function cleanKey(value) {
  const key = String(value ?? '').trim();
  if (!KEY.test(key)) throw badRequest('This is not a key for Subcrew. In Nodera, the owner makes one under Agents. It starts with ncrew_.');
  return key;
}

const view = () => ({
  address: getSetting('nodera_url'), key_saved: Boolean(getSetting('nodera_key')), paid_agents: getSetting('nodera_paid_agents'), ...noderaHealth(),
});

/** Saves the address and the key. */
export function connectNodera(address, key) {
  const [url, secret] = [cleanAddress(address), cleanKey(key)];
  setSetting('nodera_key', secret);
  setSetting('nodera_url', url);
}

const route = (fn) => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json(await fn(req.body ?? {}));
  } catch (err) {
    if (!err.status) console.error('The settings for Nodera failed:', err.message);
    res.status(err.status ?? 500).json({ error: err.status ? err.message : 'Something went wrong. Please try again.' });
  }
};

export function mountNoderaSettings(app) {
  const owner = [requireBrowser, requireOwner];
  app.get('/api/settings/nodera', ...owner, route(view));

  app.put('/api/settings/nodera', ...owner, route(async (body) => {
    if (Object.hasOwn(body, 'paid_agents')) {
      if (typeof body.paid_agents !== 'boolean') throw badRequest('Choose on or off.');
      setSetting('nodera_paid_agents', body.paid_agents);
    }
    // The saved key goes to the address that it was made for and to no other one, so both are always given together.
    if (Object.hasOwn(body, 'address') || Object.hasOwn(body, 'key')) {
      connectNodera(body.address, body.key);
      await noderaChanged();
    }
    return view();
  }));

  app.delete('/api/settings/nodera', ...owner, route(async () => {
    setSetting('nodera_url', '');
    setSetting('nodera_key', '');
    await noderaChanged();
    return view();
  }));
}
