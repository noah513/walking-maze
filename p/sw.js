/* wm-sw */self.__WM_BUILD={"ver":"46a1236e7848","t":1798622139090,"files":[{"u":"a-LXJ3LQIF.css","h":"3deb27086bd047a958d4dd1dc9f0f346b30219770f8f1af40f2d0b8085b3860a"},{"u":"a-U36VPC5T.js","h":"453f34711717b856d593b4afc3c2c0e8418d43afc1ecb87283a42c5b7f83483e"},{"u":"icon-192.png","h":"b043c806c14bf0ae0f503d4ca80bbab07204aa909a0979f140b5433d25b5cf94"},{"u":"icon-512.png","h":"4d8350889af61e847dcef4e60532a074a5a081a2a7dea2f0b898721de99f29de"},{"u":"icon-maskable-512.png","h":"ac060e4f8a2108848d804505090b9ecd32c9504ea004f08c971e96598675edee"},{"u":"icon.svg","h":"5499fcbcde1c8ac823a0e81c10a75e3b266ffc53013664b78962e8d2519c88f6"},{"u":"index.html","h":"4239b028ab08cd75f426ae175d6ddbe5417943a6df91b0e99df116786e52f9cf"},{"u":"manifest.webmanifest","h":"e0275d3c5a169d6024605f5756afe519233ce78a93eb04c50fc44b5752af6129"},{"u":"r-2aa5441269.js","h":"2aa544126946378f2bbff731934a05fa6a47aed9c1d4b75faa735bf52c0a803d"}]};
/* wm-sw 1: service worker of the engine shell. No story content is ever named here.
 *
 * tools/build.mjs prepends `self.__WM_BUILD = { ver, t, files:[{u, h}] }` and writes the result to <site>/sw.js
 * (it has to sit at the site root so that its scope is the deployment folder, e.g. /walking-maze/).
 *
 * Policy
 *  - shell (engine bundle, css, manifest, icons): precached, cache first.
 *  - index.html and packs/<id>/pack.json: network first (4 s), then cache.
 *  - packs/<id>/<name>.bin: the engine stores these in Cache Storage 'wm-packs' by itself.
 *    This worker only looks there when such a request comes by. It never writes that cache.
 *  - other pages under the same scope (for example check/) are left to the browser.
 *  - a new version installs next to the old one and waits. It never reloads a running page.
 *    The page turns it on at the next launch (pwa/register.js), or the browser does once no page is open.
 *
 * Timers in this file are real time on purpose: a worker runs outside the engine and its virtual clock.
 */
'use strict';

/** @type {{ver:string, t:number, files:{u:string, h:string|null}[]}} */
const BUILD = self.__WM_BUILD || { ver: 'dev', t: 0, files: [] };
const BASE = new URL('./', self.location.href).href;          // site root, with trailing slash
const BASE_PATH = new URL(BASE).pathname;                     // '/walking-maze/' when deployed
// Every project site of one github.io account is the same origin and shares Cache Storage (research/platform.md 8, 9).
// The folder is part of the names so that two deployments never delete or serve each other's shell.
const SHELL_PREFIX = 'wm-shell:' + BASE_PATH + ':';
const SHELL = SHELL_PREFIX + BUILD.ver;
const META = 'wm-meta:' + BASE_PATH;      // last good copy of pack.json
const PACKS = 'wm-packs';                 // owned by the engine (core/pack.js), keyed by full URL
const MARK = BASE + '__wm_shell_ok';                           // written last: this shell is complete
const INDEX = BASE + 'index.html';
const NET_TIMEOUT = 4000;
const FILES = new Set(BUILD.files.map(f => f.u));

const timed = (p, ms) => Promise.race([p, new Promise(res => setTimeout(() => res(null), ms))]);
const isShell = name => name.startsWith(SHELL_PREFIX);

async function sha256hex(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let s = ''; for (const b of d) s += b.toString(16).padStart(2, '0'); return s;
}
/** a response that followed a redirect cannot answer a navigation: rebuild it */
async function plain(res) {
  if (!res.redirected) return res;
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}
async function isComplete(name) { return !!(await caches.match(MARK, { cacheName: name })); }
/**
 * Media elements ask for byte ranges, Cache Storage only keeps whole bodies (platform.md 9):
 * cut the stored response down to the range that was asked for.
 */
async function ranged(req, res) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (!m || (m[1] === '' && m[2] === '') || res.status !== 200) return res;
  const blob = await res.blob(), size = blob.size;
  const start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  const end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
  const h = new Headers(res.headers);
  h.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size); h.set('Content-Length', String(end - start + 1)); h.set('Accept-Ranges', 'bytes');
  return new Response(blob.slice(start, end + 1), { status: 206, headers: h });
}
async function tell(msg) {
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const c of list) c.postMessage(Object.assign({ type: 'wm:sw', ver: BUILD.ver }, msg));
}

// ---- install: fetch the whole shell past the HTTP cache and check every file against this build ----
async function install() {
  for (const name of await caches.keys()) {                    // debris of an install that did not finish
    if (isShell(name) && name !== SHELL && !(await isComplete(name))) await caches.delete(name);
  }
  const cache = await caches.open(SHELL);
  await Promise.all(BUILD.files.map(async f => {
    const res = await fetch(BASE + f.u, { cache: 'reload', credentials: 'same-origin' });
    if (!res.ok) throw new Error('precache ' + f.u + ' -> ' + res.status);
    const copy = await plain(res.clone());
    // A CDN edge can still hand out a file of the previous deployment. Mixing two builds in one shell
    // would break the offline start, so a mismatch fails this install. The browser retries later.
    if (f.h && (await sha256hex(await res.arrayBuffer())) !== f.h) throw new Error('precache ' + f.u + ' is not from this build');
    await cache.put(BASE + f.u, copy);
  }));
  await cache.put(MARK, new Response(JSON.stringify({ ver: BUILD.ver, t: BUILD.t }), { headers: { 'content-type': 'application/json' } }));
  await tell({ state: 'installed' });
}

// ---- activate: only now are the older shells dropped. Nothing is reloaded. ----
async function activate() {
  for (const name of await caches.keys()) {
    if (isShell(name) && name !== SHELL && (await isComplete(name))) await caches.delete(name);
  }
  await self.clients.claim();
  await tell({ state: 'activated' });
}

/** index.html of the newest complete shell in Cache Storage (this one, or a newer one that is waiting) */
async function newestShell(url) {
  let best = null, bestT = -1;
  for (const name of await caches.keys()) {
    if (!isShell(name)) continue;
    const mark = await caches.match(MARK, { cacheName: name });
    if (!mark) continue;
    let t = 0; try { t = (await mark.json()).t || 0; } catch (e) { /* unreadable mark counts as oldest */ }
    const res = await caches.match(url, { cacheName: name });
    if (res && t > bestT) { best = res; bestT = t; }
  }
  return best;
}

function offlinePage() {
  const html = '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>걷는 미궁</title><body style="margin:0;height:100vh;display:grid;place-items:center;background:#000;color:#e8e4da;font:18px system-ui,sans-serif">'
    + '<p style="margin:24px;line-height:1.6">연결이 없습니다.<br>연결되는 곳에서 한 번 열어 두면 다음부터는 연결 없이도 열립니다.</p></body></html>';
  return new Response(html, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

// ---- the page itself: network first, so a new deployment shows up at the next launch ----
async function page(event) {
  const net = fetch(INDEX, { cache: 'no-cache', credentials: 'same-origin' }).then(plain).catch(() => null);
  event.waitUntil(net);
  const quick = await timed(net, NET_TIMEOUT);
  if (quick && quick.ok) return quick;
  const cached = await newestShell(INDEX);
  if (cached) return cached;
  const late = quick || await net;                             // nothing cached yet: wait for the network
  return late || offlinePage();
}

// ---- pack.json: network first, last good copy when the network is away ----
async function meta(event, url) {
  const key = url.origin + url.pathname;
  const net = fetch(key, { cache: 'no-cache', credentials: 'same-origin' }).then(async res => {
    if (res.ok) { const c = await caches.open(META); await c.put(key, res.clone()); }
    return res;
  }).catch(() => null);
  event.waitUntil(net);
  const quick = await timed(net, NET_TIMEOUT);
  if (quick && quick.ok) return quick;
  const cached = await caches.match(key, { cacheName: META });
  if (cached) return cached;
  const late = quick || await net;
  return late || new Response('', { status: 504, statusText: 'offline' });
}

// ---- chapter files: read 'wm-packs' if the engine has put the file there, else plain network ----
async function packFile(req) {
  const hit = await caches.match(req.url, { cacheName: PACKS, ignoreSearch: true, ignoreVary: true });
  return hit ? ranged(req, hit) : fetch(req);
}

// ---- shell files: cache first. A file of another build (newer page, older worker) is found in that build's shell. ----
async function shell(req, url) {
  const key = url.origin + url.pathname;
  const own = await caches.match(key, { cacheName: SHELL });
  if (own) return ranged(req, own);
  for (const name of await caches.keys()) {
    if (!isShell(name) || name === SHELL) continue;
    const res = await caches.match(key, { cacheName: name });
    if (res) return ranged(req, res);
  }
  return fetch(req);
}

self.addEventListener('install', e => e.waitUntil(install()));
self.addEventListener('activate', e => e.waitUntil(activate()));

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE_PATH)) return;
  const path = url.pathname.slice(BASE_PATH.length);
  if (path === '' || path === 'index.html') { event.respondWith(page(event)); return; }
  if (path.startsWith('packs/')) {
    if (path.endsWith('/pack.json')) event.respondWith(meta(event, url));
    else if (path.endsWith('.bin')) event.respondWith(packFile(req));
    return;
  }
  if (FILES.has(path) || !path.includes('/')) event.respondWith(shell(req, url));
  // anything else under this scope (other pages, other folders) goes to the network untouched
});

self.addEventListener('message', event => {
  const d = event.data || {};
  if (d.type === 'wm:skip') self.skipWaiting();                // sent by pwa/register.js at launch, never mid-walk
  else if (d.type === 'wm:ver' && event.ports[0]) event.ports[0].postMessage({ ver: BUILD.ver, t: BUILD.t });
});
