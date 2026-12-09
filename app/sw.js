/* Lock service worker. Serves the site from encrypted blobs: a request for ./v/<path> is looked up
   in the encrypted manifest, the blob is fetched (or taken from the offline cache), decrypted with
   the key saved on this phone at unlock, and returned as the real file. */
const BASE = new URL('./', self.location).pathname;
const BLOBS = 'blobs-' + BASE;
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json',
  webmanifest: 'application/manifest+json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', eml: 'message/rfc822',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };

function idb() {
  return new Promise((ok, no) => { const r = indexedDB.open('lock' + BASE, 1); r.onupgradeneeded = () => r.result.createObjectStore('k'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
}
async function getKey() {
  const db = await idb();
  return new Promise(ok => { const r = db.transaction('k').objectStore('k').get('key'); r.onsuccess = () => ok(r.result || null); r.onerror = () => ok(null); });
}
async function open(key, buf) {
  const b = new Uint8Array(buf);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, key, b.slice(12));
}

let M = null, MK = null;
async function manifest(key, fresh) {
  if (M && MK === key && !fresh) return M;
  let buf;
  try { const r = await fetch(BASE + 'x/m', { cache: 'no-store' }); if (!r.ok) throw 0; buf = await r.arrayBuffer(); (await caches.open(BLOBS)).put(BASE + 'x/m', new Response(buf.slice(0))); }
  catch (e) { const c = await caches.match(BASE + 'x/m'); if (!c) throw e; buf = await c.arrayBuffer(); }
  M = JSON.parse(new TextDecoder().decode(await open(key, buf))); MK = key;
  // drop cached blobs from older builds
  const keep = new Set(Object.values(M.files).map(id => BASE + 'x/' + id).concat([BASE + 'x/m']));
  const c = await caches.open(BLOBS);
  for (const req of await c.keys()) if (!keep.has(new URL(req.url).pathname)) c.delete(req);
  return M;
}
async function blob(id) {
  const url = BASE + 'x/' + id, c = await caches.open(BLOBS);
  const hit = await c.match(url);
  if (hit) return hit.arrayBuffer();
  const r = await fetch(url);
  if (!r.ok) throw new Error('missing');
  const buf = await r.arrayBuffer();
  c.put(url, new Response(buf.slice(0)));
  return buf;
}

async function serve(req) {
  const u = new URL(req.url);
  let rel = decodeURIComponent(u.pathname.slice((BASE + 'v/').length));
  const key = await getKey();
  if (!key) return Response.redirect(BASE + '?next=' + encodeURIComponent(rel + u.hash), 302);
  let m;
  try { m = await manifest(key); } catch (e) { return Response.redirect(BASE + '?locked=1', 302); }
  if (!rel || rel.endsWith('/')) rel += (rel ? 'index.html' : m.start);
  const id = m.files[rel];
  if (!id) return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  try {
    const plain = await open(key, await blob(id));
    const ext = rel.split('.').pop().toLowerCase();
    const name = rel.split('/').pop();
    return new Response(plain, { headers: { 'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Content-Disposition': 'inline; filename*=UTF-8\'\'' + encodeURIComponent(name), 'Cache-Control': 'no-store' } });
  } catch (e) {
    return new Response('<!DOCTYPE html><meta name=viewport content="width=device-width"><body style="font:17px -apple-system,sans-serif;padding:24px">This file is not saved on this phone yet. Connect to the internet and try again.</body>', { status: 503, headers: { 'Content-Type': 'text/html' } });
  }
}

self.addEventListener('install', e => e.waitUntil(caches.open('shell-' + BASE).then(c => c.addAll([BASE, BASE + 'index.html', BASE + 'meta.json', BASE + 'icon-180.png', BASE + 'icon-192.png', BASE + 'icon-512.png', BASE + 'manifest.webmanifest'])).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || !u.pathname.startsWith(BASE)) return;
  if (u.pathname.startsWith(BASE + 'v/')) return e.respondWith(serve(e.request));
  if (u.pathname.startsWith(BASE + 'x/')) return; // lock page reads blobs directly
  e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open('shell-' + BASE).then(x => x.put(e.request, c)); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match(BASE + 'index.html'))));
});
self.addEventListener('message', e => {
  const port = e.ports[0];
  if (e.data === 'precache') e.waitUntil((async () => {
    const key = await getKey(); if (!key) return;
    const m = await manifest(key, true);
    const ids = m.core.map(p => m.files[p]).filter(Boolean);
    let n = 0;
    for (const id of ids) { try { await blob(id); } catch (x) { } n++; if (port && (n % 10 === 0 || n === ids.length)) port.postMessage({ n, of: ids.length }); }
  })());
  if (e.data === 'all') e.waitUntil((async () => {
    const key = await getKey(); if (!key) return;
    const m = await manifest(key, true), ids = Object.values(m.files); let n = 0;
    for (const id of ids) { try { await blob(id); } catch (x) { } n++; if (port && (n % 20 === 0 || n === ids.length)) port.postMessage({ n, of: ids.length }); }
  })());
});
