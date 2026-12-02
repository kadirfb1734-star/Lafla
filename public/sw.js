'use strict';
/* Service worker: uygulama kapalıyken ya da arka plandayken bildirim gösterir. */

function idbGet(key) {
  return new Promise(function (resolve) {
    try {
      var open = indexedDB.open('sohbet', 1);
      open.onupgradeneeded = function () { open.result.createObjectStore('kv'); };
      open.onerror = function () { resolve(null); };
      open.onsuccess = function () {
        try {
          var get = open.result.transaction('kv', 'readonly').objectStore('kv').get(key);
          get.onsuccess = function () { resolve(get.result || null); };
          get.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      };
    } catch (e) { resolve(null); }
  });
}

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', function (e) { e.waitUntil(onPush()); });

async function onPush() {
  var wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  // Sayfa açık ve görünürse zaten uygulama içinde bildirim veriyor
  if (wins.some(function (c) { return c.visibilityState === 'visible'; })) return;

  var info = null;
  try {
    var token = await idbGet('token');
    if (token) {
      var res = await fetch('/api/peek', { headers: { Authorization: 'Bearer ' + token } });
      if (res.ok) info = await res.json();
    }
  } catch (err) { /* ağ yok */ }

  if (info && info.call) {
    await self.registration.showNotification(info.call.name, {
      body: info.call.type === 'video' ? '🎥 Görüntülü arıyor...' : '📞 Sesli arıyor...',
      tag: 'call',
      renotify: true,
      requireInteraction: true,
      icon: '/icon.svg',
      data: { user: info.call.from }
    });
    return;
  }
  if (info && info.items && info.items.length) {
    for (var i = 0; i < info.items.length; i++) {
      var it = info.items[i];
      await self.registration.showNotification(it.name, {
        body: (it.count > 1 ? it.count + ' yeni mesaj: ' : '') + it.text,
        tag: 'chat-' + it.user,
        renotify: true,
        icon: '/icon.svg',
        data: { user: it.user }
      });
    }
    return;
  }
  // Tarayıcılar her push için bir bildirim göstermeyi bekler
  await self.registration.showNotification('Sohbet', { body: 'Yeni bir şey var', tag: 'generic', icon: '/icon.svg' });
}

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var user = e.notification.data && e.notification.data.user;
  e.waitUntil((async function () {
    var list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if ('focus' in c) {
        await c.focus();
        if (user) c.postMessage({ type: 'open', user: user });
        return;
      }
    }
    await self.clients.openWindow(user ? '/?open=' + encodeURIComponent(user) : '/');
  })());
});

/* Hazır duvar kağıtları: bir kez inince cihazda kalıcı saklanır (süre sınırı yok), internet olmasa da açılır.
   Görseller değişirse BG_CACHE adındaki sürüm numarasını artır. */
var BG_CACHE = 'sohbet-bg-v1';
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var u = new URL(req.url);
  if (u.origin !== self.location.origin || u.pathname.indexOf('/bg/') !== 0) return;
  e.respondWith(caches.open(BG_CACHE).then(function (c) {
    return c.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && res.ok) c.put(req, res.clone());
        return res;
      });
    });
  }));
});
