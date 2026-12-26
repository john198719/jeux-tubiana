'use strict';
/* Génère & Joue — service worker PWA prudent.
   Réseau d'abord pour la page du jeu : une nouvelle version n'est jamais bloquée.
   Cache uniquement pour les icônes, le manifest, et une copie de secours de la page
   (utilisée seulement hors-ligne). Les WebSockets ne passent pas par fetch. */
const CACHE = 'genere-et-joue-pwa-v321';
const ASSETS = ['/manifest.webmanifest?v=29', '/icon-game-192.png', '/icon-game-512.png', '/apple-touch-game.png', '/icon-public.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // polices externes : réseau direct

  // Page du jeu : réseau d'abord, copie de secours seulement si hors-ligne.
  if (url.pathname.startsWith('/admin') || url.pathname.startsWith('/auth')) return;
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    e.respondWith(
      fetch(req).then(r => {
        if (r && r.ok) { const cp = r.clone(); caches.open(CACHE).then(c => c.put('/index.html', cp)); }
        return r;
      }).catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Icônes et manifest : cache d'abord, rafraîchi en arrière-plan.
  if (ASSETS.some(a => a.split('?')[0] === url.pathname)) {
    e.respondWith(
      caches.match(url.pathname).then(hit => {
        const net = fetch(req).then(r => {
          if (r && r.ok) { const cp = r.clone(); caches.open(CACHE).then(c => c.put(url.pathname, cp)); }
          return r;
        }).catch(() => hit);
        return hit || net;
      })
    );
    return;
  }
  // Tout le reste (sons, photos, scripts du jeu) : réseau direct, aucun cache,
  // pour ne jamais servir une ancienne version.
});

self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (err) {}
  e.waitUntil(self.registration.showNotification(d.title || (/^jeuxtubiana\./.test(self.location.hostname)?'Tubiana Battle':'Génère & Joue'), {
    body: d.body || 'Quelqu’un vient de se connecter, tu n’es pas seul !',
    icon: (/^jeuxtubiana\./.test(self.location.hostname)?'/icon-game-512.png':'/icon-public.png'), data: { url: d.url || '/' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return clients.openWindow((e.notification.data && e.notification.data.url) || '/');
  }));
});
