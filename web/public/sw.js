// Exists only so Chrome/Android treat this as an installable PWA. This is a live dashboard
// (API + WebSocket), so it deliberately does no caching: every request goes to the network.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
