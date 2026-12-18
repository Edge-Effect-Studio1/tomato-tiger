'use strict';
// Adams Grower Survey service worker. Its one job: let the survey OPEN with no signal. The form, the
// walk-the-field GPS mode and the on-device draft already work offline once the page is loaded; Submit
// needs a connection and says so.
//
// Rules this file keeps:
//  - It never touches /api/*, /admin*, or any non-GET request. Submissions and the admin page always go
//    straight to the network.
//  - The page and its scripts are NETWORK-FIRST (6 s), so a new deploy wins when the device is online. They
//    are fetched and stored as ONE SET, and the stored page asks for its scripts by that set's number
//    (?set=...), so a page never runs with another set's scripts. The stored set is what an offline or
//    very slow device falls back to.
//  - Map tiles, the geocoder and everything else cross-origin are never cached (storage, and licensing).
//
// KILL SWITCH: to retire the worker everywhere, deploy this file with VERSION = 'off'. Every device that
// still has it will fetch the new file, clear all its caches, unregister itself and reload the page.
const VERSION = 'v2';
const CACHE = 'adams-survey-' + VERSION;        // icons and map library
const SET_PREFIX = CACHE + '-app-';             // one cache per complete copy of the app
const APP = ['/', '/pwa.js', '/js/survey-1.js', '/js/survey-2.js', '/js/survey-3.js'];
const SHELL = ['/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/favicon-64.png'];
const LIBS = ['https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css', 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js'];

if (VERSION === 'off') {
  self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', event => event.waitUntil((async () => {
    for (const k of await caches.keys()) await caches.delete(k);
    await self.registration.unregister();
    for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url);
  })()));
} else {
  const COMPLETE = '/__complete';
  // the newest copy of the app that was stored in full
  const currentSet = async () => {
    const names = (await caches.keys()).filter(k => k.startsWith(SET_PREFIX)).sort().reverse();
    for (const name of names) {
      const cache = await caches.open(name);
      if (await cache.match(COMPLETE)) return cache;
    }
    return null;
  };
  // Fetch every app file, then store them together. Throws, leaving the old set alone, if any file fails.
  let lastStamp = 0;
  const fetchSet = async () => {
    const responses = await Promise.all(APP.map(async u => {
      const res = await fetch(new Request(u, { cache: 'no-cache' }));
      if (!res.ok || res.type !== 'basic' || res.redirected) throw new Error('could not fetch ' + u);
      return res;
    }));
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    const name = SET_PREFIX + lastStamp;
    const stamp = name.slice(SET_PREFIX.length);
    const plain = responses[0].clone(); // unpinned: its scripts come from the network
    let html = await responses[0].text();
    for (const u of APP.slice(1)) html = html.split('src="' + u + '"').join('src="' + u + '?set=' + stamp + '"');
    const headers = new Headers(plain.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    const pinned = new Response(html, { status: 200, headers });
    try {
      const cache = await caches.open(name);
      await Promise.all(APP.map((u, i) => cache.put(u, i ? responses[i] : pinned.clone())));
      await cache.put(COMPLETE, new Response('ok'));
    } catch {
      // storage is full: drop only the partial copy. The earlier complete one stays for use with no signal.
      await caches.delete(name);
      return plain;
    }
    // keep the two sets before this one: a page opened from one of them may still be asking for its scripts
    const older = (await caches.keys()).filter(k => k.startsWith(SET_PREFIX) && k < name).sort();
    for (const k of older.slice(0, -2)) await caches.delete(k);
    return pinned;
  };

  self.addEventListener('install', event => event.waitUntil((async () => {
    await fetchSet(); // no complete app, no install: the browser tries again on the next visit
    const cache = await caches.open(CACHE);
    await Promise.allSettled([
      ...SHELL.map(u => cache.add(new Request(u, { cache: 'reload' }))),
      ...LIBS.map(u => cache.add(new Request(u, { mode: 'cors' }))),
    ]);
    await self.skipWaiting();
  })()));

  self.addEventListener('activate', event => event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('adams-survey-') && k !== CACHE && !k.startsWith(SET_PREFIX)) await caches.delete(k);
    await self.clients.claim();
  })()));

  const offline = () => new Response('Offline. Open this page again when you have signal.\nSin conexión. Vuelva a abrir esta página cuando tenga señal.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const openPage = async event => {
    const fresh = fetchSet();
    event.waitUntil(fresh.catch(() => {})); // a slow download still finishes and is used next time
    const set = await currentSet();
    const old = set && await set.match('/');
    if (!old) return fresh.catch(() => fetch(event.request).catch(offline));
    let timer;
    const slow = new Promise(resolve => { timer = setTimeout(resolve, 6000, null); });
    const res = await Promise.race([fresh.catch(() => null), slow]);
    clearTimeout(timer);
    return res || old;
  };
  // A stored page names its set, so its scripts come from that set. A page straight from the network names
  // none: its scripts come from the network too, with the newest stored copy only if that fails.
  const appFile = async req => {
    const url = new URL(req.url);
    const stamp = url.searchParams.get('set');
    if (stamp) return (await caches.match(url.pathname, { cacheName: SET_PREFIX + stamp })) || fetch(req);
    try {
      return await fetch(req);
    } catch (err) {
      const set = await currentSet();
      const hit = set && await set.match(url.pathname);
      if (hit) return hit;
      throw err;
    }
  };
  const cacheFirst = async req => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  };

  self.addEventListener('fetch', event => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin === self.location.origin) {
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin') || url.pathname === '/sw.js') return;
      if (url.pathname === '/' || url.pathname === '/index.html') { event.respondWith(openPage(event)); return; }
      if (APP.includes(url.pathname)) { event.respondWith(appFile(req)); return; }
      if (url.pathname.startsWith('/icons/') || url.pathname === '/manifest.webmanifest') { event.respondWith(cacheFirst(req)); return; }
      return;
    }
    if (LIBS.includes(req.url)) event.respondWith(cacheFirst(req));
  });
}
