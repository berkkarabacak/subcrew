// Notifications only. Never cache or intercept requests to the signed-in app.
self.addEventListener('push', event => {
  const { title, body, href } = event.data.json();
  event.waitUntil(self.registration.showNotification(title, { body, data: href }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const href = String(event.notification.data);
  const target = new URL(href.startsWith('#/') ? '/' + href : '/', self.location.origin);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find(client => client.url === target.href);
    if (open) return open.focus();
    return self.clients.openWindow(target.href);
  })());
});
