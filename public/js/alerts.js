import { $, $$, api, esc, fmtTime, toast } from './util.js';
import { SETTINGS_PAGES, settingsAvailable } from './settingsCatalog.js';
import { pageRow, settingRow, settingsSection, switchControl } from './settingsUi.js';

const base = '/api/alerts';

export function alertsPage(context) {
  const toggle = id => pageRow('alerts', id, {
    labelFor: 'alert-' + id,
    control: switchControl('disabled data-alert="' + id + '" id="alert-' + id + '"', false),
    detail: id === 'email' ? '<p class="settings-note" id="alert-mail-note"></p>' : '',
  });
  const kinds = SETTINGS_PAGES.alerts.rows.filter(row =>
    !['devices', 'email', 'test'].includes(row.id) && settingsAvailable(row, context));
  const member = context.me?.role === 'member';
  return settingsSection('Where to send alerts', pageRow('alerts', 'devices', {
    control: '<button type="button" disabled id="alert-enable">Turn on for this device</button>',
    detail: '<p class="settings-note" role="status" id="alert-status">Loading…</p>',
  }) + '<div id="alert-list"></div>' + (context.serverMode ? toggle('email') : '')) +
    settingsSection('When to alert me', kinds.map(row => toggle(row.id)).join(''),
      member ? 'Only for sessions you start.' : 'For all projects. Alerts show the project name and a short update.') +
    '<button type="button" id="setting-test" disabled>Send a test alert</button>';
}

async function register(publicKey) {
  if (await Notification.requestPermission() !== 'granted') throw new Error('Allow notifications in your browser settings first.');
  await navigator.serviceWorker.register('/alerts-sw.js');
  const { pushManager } = await navigator.serviceWorker.ready;
  const bytes = atob(publicKey.replaceAll('-', '+').replaceAll('_', '/'));
  const applicationServerKey = Uint8Array.from(bytes, c => c.charCodeAt(0));
  let subscription = await pushManager.getSubscription();
  const old = subscription?.options.applicationServerKey;
  if (old && new Uint8Array(old).some((n, i) => n !== applicationServerKey[i])) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  return api('POST', base + '/devices', subscription.toJSON());
}

export function wireAlerts(root) {
  const enable = $('#alert-enable', root);
  const list = $('#alert-list', root);
  const test = $('#setting-test', root);
  const status = $('#alert-status', root);
  const supported = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let key;
  function show(data) {
    key = data.publicKey;
    enable.disabled = !supported;
    status.textContent = !supported ? 'Open the app over HTTPS in a browser that supports notifications.'
      : data.devices.length ? 'Devices receiving alerts' : 'No devices yet.';
    list.innerHTML = data.devices.map(d => settingRow({
      name: d.label, description: 'Added ' + fmtTime(d.added),
      control: '<button type="button" data-remove="' + d.id + '" aria-label="Remove ' + esc(d.label) + '">Remove</button>',
    })).join('');
    for (const input of $$('[data-alert]', root)) {
      const option = input.dataset.alert;
      input.checked = data.options[option];
      input.disabled = option === 'email' && !data.canEmail && !input.checked;
    }
    const note = $('#alert-mail-note', root);
    if (note) note.textContent = data.canEmail ? '' : 'Requires an account address and email turned on under Sign-in and email.';
    test.disabled = !(data.devices.length || (data.options.email && data.canEmail));
  }

  api('GET', base).then(show).catch(error => { status.textContent = error.message; });
  enable.onclick = async () => {
    enable.disabled = true;
    try {
      show(await register(key));
      toast('This device is on.');
    } catch (error) {
      status.textContent = error.status ? error.message : 'Could not turn on alerts. Check notification permission in your browser.';
    } finally { enable.disabled = false; }
  };
  list.onclick = async event => {
    const id = event.target.dataset.remove;
    if (!id) return;
    try {
      show(await api('DELETE', base + '/devices/' + id));
      enable.focus();
      toast('Device removed.');
    } catch (error) { toast(error.message, 'error'); }
  };
  for (const input of $$('[data-alert]', root)) {
    input.onchange = async () => {
      input.disabled = true;
      try {
        show(await api('PUT', base, { [input.dataset.alert]: input.checked }));
      } catch (error) {
        input.checked = !input.checked;
        input.disabled = false;
        toast(error.message, 'error');
      }
      input.focus();
    };
  }
  test.onclick = async () => {
    test.disabled = true;
    try {
      const { sent, total } = await api('POST', base + '/test');
      toast(sent === total ? 'Test alert sent.' : 'Test alert sent to ' + sent + ' of ' + total + ' destinations.');
    } catch (error) { toast(error.message, 'error'); }
    finally {
      test.disabled = false;
      api('GET', base).then(show).catch(() => {});
    }
  };
}
