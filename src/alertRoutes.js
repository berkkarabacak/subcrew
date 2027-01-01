import { db, now } from './db.js';
import { SERVER_MODE } from './serverMode.js';
import { requireBrowser } from './auth.js';
import { browserLabel } from './attribution.js';
import { checkSubscription, pushPublicKey } from './push.js';
import { defaults, deliver, recipient } from './alerts.js';

const reject = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

function view(id) {
  const { options, email, devices, owner } = recipient(id);
  return {
    options, owner, canEmail: Boolean(email), publicKey: pushPublicKey(),
    devices: devices.map(({ id, label, added }) => ({ id, label, added })),
  };
}

export function mountAlerts(app, wrap) {
  app.use('/api/alerts', requireBrowser, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.session.role === 'guest' || (SERVER_MODE && !req.session.user_id)) {
      return res.status(403).json({ error: 'Sign in with your own account to use alerts.' });
    }
    req.alertUser = SERVER_MODE ? req.session.user_id : 0;
    next();
  });
  app.get('/api/alerts', wrap(req => view(req.alertUser)));
  app.put('/api/alerts', wrap(req => {
    const { options, email, owner } = recipient(req.alertUser);
    for (const [key, value] of Object.entries(req.body ?? {})) {
      if (!Object.hasOwn(defaults, key) || typeof value !== 'boolean' ||
          (!owner && ['release', 'update', 'automatic', 'disk'].includes(key))) reject('Unknown alert option.');
      if (key === 'email' && value && !email) reject('Set up email and confirm your account address first.');
      options[key] = value;
    }
    db.prepare(`INSERT INTO alert_preferences VALUES (?, ?)
      ON CONFLICT(user_id) DO UPDATE SET options = excluded.options`).run(req.alertUser, JSON.stringify(options));
    return view(req.alertUser);
  }));
  app.post('/api/alerts/devices', wrap(async req => {
    const { endpoint, keys } = await checkSubscription(req.body).catch(() => reject('This device could not be registered.'));
    const id = req.alertUser;
    const person = recipient(id);
    if (!person) reject('Sign in again.', 403);
    if (person.devices.length >= 20 && !person.devices.some(d => d.endpoint === endpoint)) reject('Remove a device first.');
    const session = SERVER_MODE ? req.session.token_hash : null;
    db.prepare('INSERT OR IGNORE INTO alert_preferences(user_id) VALUES (?)').run(id);
    // A browser subscription can belong to just one signed-in person at a time.
    db.prepare(`INSERT OR REPLACE INTO alert_devices(user_id, session, label, endpoint, keys, added)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, session, browserLabel(req.get('user-agent')), endpoint, JSON.stringify(keys), now());
    return view(id);
  }));
  app.delete('/api/alerts/devices/:id', wrap(req => {
    db.prepare('DELETE FROM alert_devices WHERE user_id = ? AND id = ?').run(req.alertUser, req.params.id);
    return view(req.alertUser);
  }));
  const lastTest = new Map();
  app.post('/api/alerts/test', wrap(async req => {
    const person = recipient(req.alertUser);
    if (!person.devices.length && !(person.email && person.options.email)) reject('Turn on a device or email first.');
    if (Date.now() - lastTest.get(person.id) < 15000) reject('Wait 15 seconds before another test.', 429);
    lastTest.set(person.id, Date.now());
    const sent = await deliver(person, { title: 'Subcrew', body: 'This is a test alert.', href: '#/settings/alerts' });
    if (!sent) reject('No test alert went through. Check email or turn on this device again.', 502);
    return { sent, total: person.devices.length + Number(Boolean(person.options.email && person.email)) };
  }));
}
