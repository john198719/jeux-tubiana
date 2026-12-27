'use strict';
/* Génère & Joue — service worker PWA prudent.
   Réseau d'abord pour la page du jeu : une nouvelle version n'est jamais bloquée.
   Cache uniquement pour les icônes, le manifest, et une copie de secours de la page
   (utilisée seulement hors-ligne). Les WebSockets ne passent pas par fetch. */
const CACHE = 'genere-et-joue-pwa-v411';
const FAM = /^jeuxtubiana\./.test(self.location.hostname);
const ASSETS = FAM ? ['/manifest.webmanifest?v=29', '/icon-game-192.png', '/icon-game-512.png', '/apple-touch-game.png', '/badge-family.png'] : ['/manifest.webmanifest?v=29', '/icon-public.png', '/badge-public.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.allSettled(ASSETS.map(a => c.add(a)))).then(() => self.skipWaiting()));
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
    icon: (/^jeuxtubiana\./.test(self.location.hostname)?'/icon-game-512.png':'/icon-public.png'),
    badge: (/^jeuxtubiana\./.test(self.location.hostname)?'/badge-family.png':'/badge-public.png'), // badge Android : silhouette monochrome transparente, sinon logo blanc
    tag: 'genere-et-joue', renotify: true, vibrate: [120, 60, 120], data: { url: d.url || '/' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async list => {
    const url = (e.notification.data && e.notification.data.url) || '/';
    for (const c of list) { if ('focus' in c) { if ('navigate' in c) { try { await c.navigate(url); } catch (err) {} } return c.focus(); } }
    return clients.openWindow(url);
  }));
});

/* v338 : si le navigateur renouvelle l'abonnement, se réabonner tout seul
   et renvoyer le nouvel abonnement au serveur (sinon plus rien n'arrive). */
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    try {
      const key = (await (await fetch('/pushkey')).json()).key;
      const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - key.length % 4) % 4)), c => c.charCodeAt(0));
      const sub = e.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
      await fetch('/pushsub', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: '', sub: sub.toJSON() }) });
    } catch (err) {}
  })());
});
