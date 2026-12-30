// Use the same optional Chromium installation as the Flow extension test in CI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { removeFolder } from './fixtures/remove-folder.mjs';

test('phone Settings, alert changes and the result of a live chat work together', {
  skip: !process.env.FLOW_CHROMIUM_TEST, timeout: 90000,
}, async t => {
  const { chromium } = createRequire(new URL('../flow-helper/package.json', import.meta.url))('playwright-core');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subcrew-ui-'));
  Object.assign(process.env, {
    RUNNER_SERVER: '', RUNNER_KIMI_QUIET_MS: '300', RUNNER_DATA_DIR: path.join(root, 'data'), RUNNER_PROJECTS_DIR: path.join(root, 'projects'),
    RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.resolve('test/fixtures/fake-kimi.mjs')]), FAKE_KIMI_STATE: root,
    RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.resolve('test/fixtures/fake-codex.mjs')]), FAKE_CODEX_STATE: root,
  });
  const { app } = await import('../src/server.js');
  const { db } = await import('../src/db.js');
  const { setServerPort } = await import('../src/mcpHttp.js');
  const { stopAllRuns } = await import('../src/runner.js');
  const { startAlerts } = await import('../src/alertWatcher.js');
  const { flushAlerts } = await import('../src/alerts.js');
  const stop = startAlerts();
  const server = app.listen(0, '127.0.0.1');
  let browser;
  t.after(async () => {
    stop();
    await browser?.close();
    await stopAllRuns(2000);
    server.closeAllConnections();
    server.close();
    db.close();
    removeFolder(root);
  });
  await once(server, 'listening');
  setServerPort(server.address().port);
  const url = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chromium', headless: true });
  const page = await browser.newPage({ viewport: { width: 320, height: 680 }, colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const fits = selector => page.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth);
  await page.goto(url + '/#/settings', { waitUntil: 'domcontentloaded' });
  await page.locator('a[href="#/settings/alerts"]').press('Enter');
  await page.waitForSelector('#alert-finished:enabled', { state: 'attached' });
  assert.ok(await fits('.settings-page'));

  await t.test('a delayed response cannot reset another switch', async () => {
    const first = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    await page.route('**/api/alerts', async route => {
      const response = await route.fetch();
      if (route.request().postDataJSON().failed === false) {
        first.resolve();
        await delayed.promise;
      }
      await route.fulfill({ response });
    });
    try {
      await page.locator('#alert-failed').press('Space');
      await first.promise;
      await page.locator('#alert-agent').press('Space');
      await page.waitForSelector('#alert-agent:enabled', { state: 'attached' });
      delayed.resolve();
      await page.waitForSelector('#alert-failed:enabled', { state: 'attached' });
      assert.equal(await page.locator('#alert-agent').isChecked(), false);
      assert.equal(await page.locator('#alert-failed').isChecked(), false);
    } finally {
      delayed.resolve();
      await page.unroute('**/api/alerts');
    }
  });

  await t.test('a saved email preference needs working mail before sending a test', async () => {
    // Render the web version with email previously enabled, now unavailable.
    await page.route('**/api/alerts', route => route.fulfill({ json: {
      devices: [], options: { email: true }, canEmail: false, publicKey: 'fixture',
    } }));
    await page.evaluate(async () => {
      const { alertsPage, wireAlerts } = await import('/js/alerts.js');
      const root = document.querySelector('.settings-page');
      root.innerHTML = alertsPage({ serverMode: true, me: { role: 'owner' } });
      wireAlerts(root);
    });
    await page.waitForSelector('#alert-email:checked', { state: 'attached' });
    assert.ok(await page.locator('#alert-email').isEnabled(), 'it is still possible to opt out');
    assert.ok(await page.locator('#setting-test').isDisabled());
    await page.unroute('**/api/alerts');
  });

  db.prepare("INSERT INTO alert_devices(user_id,label,endpoint,keys,added) VALUES (0,'Fake','https://push.example.test/device','{}',?)")
    .run(new Date().toISOString());
  await page.goto(url + '/#/new');
  await page.fill('#new-project-name', 'Garden');
  await page.fill('#new-project-brief', 'Build a sample calendar for the garden.');
  await page.click('[data-agent-card=kimi]');
  await page.locator('.new-project-more > summary').press('Space');
  await page.uncheck('input[name=enabled]');
  await page.waitForFunction(() => document.querySelector('#new-project-folder').value.endsWith('Garden'));
  assert.ok(await fits('#new-form'));
  await page.click('#new-form button[type=submit]');
  await page.fill('#composer-input', '[fake:chatty] sample work');
  await page.click('#composer-send');
  await page.waitForSelector('[data-continue]');
  stop();
  const sent = [];
  await flushAlerts(async (_, payload) => sent.push(payload.href), Date.now() + 15000);
  assert.deepEqual(sent, [new URL(page.url()).hash]);
  await page.locator('.result-more summary').press('Space');
  await page.locator('.result-files summary').press('Enter');
  assert.equal(await page.locator('#turns').innerText().then(s => s.split('Pick the moons').length), 2);
  assert.equal(await page.locator('.result-files .files').innerText(), '+ game.html');
  assert.ok(await fits('.result-card'));

  await t.test('keyboard focus stays in Undo and Escape cancels it', async () => {
    await page.locator('[data-restore]').press('Enter');
    await page.waitForSelector('#confirm-yes');
    assert.ok(await page.locator('[data-close]:focus').count());
    await page.keyboard.press('Tab');
    assert.ok(await page.locator('#confirm-yes:focus').count());
    await page.keyboard.press('Escape');
    await page.waitForSelector('#confirm-yes', { state: 'detached' });
    assert.ok(await page.locator('[data-restore]:focus').count());
    assert.ok(fs.existsSync(path.join(root, 'projects', 'Garden', 'game.html')));
  });

  await t.test('a completion event arriving during chat loading still shows the result', async () => {
    const { emit } = await import('../src/events.js');
    const { id, project_id, conversation_id } = db.prepare('SELECT * FROM runs').get();
    const chat = new URL(page.url()).hash;
    await page.goto(url + '/#/settings');
    await page.waitForSelector('#settings-links');
    const pending = Promise.withResolvers();
    const release = Promise.withResolvers();
    const project = url + '/api/projects/' + project_id;
    await page.route(project + '/conversations/' + conversation_id, async route => {
      const data = await (await route.fetch()).json();
      Object.assign(data.runs[0], { status: 'running', changed_count: null, restore_available: false });
      pending.resolve();
      await release.promise;
      await route.fulfill({ json: data });
    });
    await page.goto(url + '/' + chat);
    await pending.promise;
    // Wait for the project refresh caused by the event, then release the older chat response.
    const refreshed = page.waitForResponse(project);
    emit('run-updated', { projectId: project_id, runId: id, conversationId: conversation_id, status: 'success' });
    await refreshed;
    release.resolve();
    await page.waitForSelector('.result-card [data-continue]', { timeout: 5000 });
    assert.equal(await page.locator('.result-card').count(), 1);
  });
  await t.test('the agents pill follows live work on a phone and opens the working chat', async () => {
    const { startRun, stopRun } = await import('../src/runner.js');
    const { project_id } = db.prepare('SELECT project_id FROM runs').get();
    const run = startRun(project_id, 'chat', { message: '[fake:hang]', newConversation: true });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(url + '/#/');
    const button = page.locator('.crew-toggle');
    await button.waitFor();
    await button.press('Enter');
    await page.waitForSelector('.crew-action .ic-terminal');
    assert.equal(await button.getAttribute('aria-expanded'), 'true');
    assert.ok(await fits('.crew-card'));
    assert.equal(await page.locator('#home-working').count(), 0);
    await page.keyboard.press('Tab');
    assert.ok(await page.locator('.crew-row:focus').count());
    await page.keyboard.press('Escape');
    assert.equal(await button.getAttribute('aria-expanded'), 'false');
    assert.ok(await page.locator('.crew-toggle:focus').count());
    await button.press('Space');
    await page.locator('.crew-row').click();
    await page.waitForURL(url + '/#/project/' + project_id + '/chat/' + run.conversationId);
    assert.ok(stopRun(project_id));
    await page.waitForSelector('.crew-finished');
    await page.waitForSelector('#agents-pill', { state: 'hidden' });
  });
  await t.test('Save tokens persists and Usage links to the same readings on a phone and desktop', async () => {
    await page.goto(url + '/#/settings/limits');
    const toggle = page.locator('#save_tokens');
    assert.ok(await toggle.isChecked());
    const saved = page.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().method() === 'PUT');
    await toggle.press('Space');
    await saved;
    await page.reload();
    assert.equal(await toggle.isChecked(), false);
    assert.ok(await fits('.settings-page'));
    await page.goto(url + '/#/usage');
    const latest = page.locator('.usage-panel').filter({ hasText: 'Latest sessions' });
    await latest.locator('.usage-cards a').first().waitFor();
    assert.match(await latest.innerText(), /Input tokens per step unknown · Cached input unknown · Output tokens unknown/);
    assert.match(await page.locator('body').innerText(), /Tokens per finished session unknown/);
    await page.setViewportSize({ width: 1240, height: 850 });
    assert.match(await latest.innerText(), /Cached input unknown/);
    await latest.locator('table a[href*="/run/"]').first().click();
    assert.match(await page.locator('.run-timing-facts').innerText(), /Output tokens\s+unknown/i);
  });
  assert.deepEqual(errors, []);
});
