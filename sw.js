/*
 * Offline shell for the till, and nothing else.
 *
 * A service worker at the root controls every page on the origin, which is far more power than a
 * shelf of cached files is worth. So this one does the narrowest useful thing: it caches the
 * handful of files the till needs to reload with no network, and for every other request it does
 * not call respondWith at all. No interception means the browser behaves exactly as it would with
 * no service worker installed.
 *
 * Cache-first for the shell, network-only for everything else. A stale API response is never
 * served: a till showing yesterday's stock is worse than one showing an error, because the error
 * at least tells the cashier to look up.
 */
'use strict';

var CACHE = 'till-shell-v1';

var SHELL = [
    '/',
    '/index.html',
    '/assets/css/till.css',
    '/assets/js/config.js',
    '/assets/js/actions.js',
    '/assets/js/api.js',
    '/assets/js/store.js',
    '/assets/js/till.js'
];

self.addEventListener('install', function (event) {
    event.waitUntil(
        caches.open(CACHE).then(function (cache) {
            // Individually, so one missing file does not fail the whole install.
            return Promise.all(SHELL.map(function (path) {
                return cache.add(new Request(path, { credentials: 'same-origin' }))
                    .catch(function () { /* the rest still install */ });
            }));
        }).then(function () { return self.skipWaiting(); })
    );
});

self.addEventListener('activate', function (event) {
    event.waitUntil(
        caches.keys().then(function (keys) {
            return Promise.all(keys.map(function (key) {
                return key === CACHE ? null : caches.delete(key);
            }));
        }).then(function () { return self.clients.claim(); })
    );
});

self.addEventListener('fetch', function (event) {
    var request = event.request;
    if (request.method !== 'GET') { return; }

    var url = new URL(request.url);
    if (url.origin !== self.location.origin) { return; }   // the Hub and the CDNs are not ours

    // '/?anything' is still the app shell, but a query string means the page was opened with
    // parameters - do not let that create a second cache entry per variation.
    var path = url.pathname;
    var isShell = SHELL.indexOf(path) !== -1 || (path === '/' && url.search === '');
    if (!isShell) { return; }   // <- every other request is left completely alone

    event.respondWith(
        caches.match(request).then(function (cached) {
            var network = fetch(request).then(function (response) {
                if (response && response.ok) {
                    var copy = response.clone();
                    caches.open(CACHE).then(function (cache) { cache.put(request, copy); });
                }
                return response;
            }).catch(function () {
                return cached || Response.error();
            });
            // Cache-first: a till on a slow line opens instantly from disk.
            return cached || network;
        })
    );
});
