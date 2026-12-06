/*
 * Talking to the Hub from a different origin.
 *
 * Three things differ from the same-origin code this was extracted from, and each of them breaks
 * the till silently if it is missed:
 *
 *   1. credentials:'include'. A cross-origin fetch drops cookies unless asked, and a fetch that
 *      drops the session cookie is answered with a login redirect - by a JSON endpoint, so the
 *      till sees a 200 with an HTML body and reports "unexpected token <".
 *
 *   2. An absolute URL. '/api/desktop/sales' resolves against the TILL's host, which serves
 *      static files and knows nothing about sales.
 *
 *   3. The CSRF token is read from a cookie the Hub set on the parent domain, and sent as a
 *      header the Hub's CORS policy has to allow by name.
 */
(function (global) {
    'use strict';

    var config = global.TILL_CONFIG || {};
    var API_BASE = String(config.apiBase || '').replace(/\/+$/, '');
    var CSRF_COOKIE = 'XSRF-TOKEN';
    var CSRF_HEADER = 'X-CSRF-TOKEN';
    var SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

    /** Raised when the Hub says the session is gone, so callers can show the sign-in link. */
    function NotSignedIn() {
        this.name = 'NotSignedIn';
        this.message = 'The Hub session has ended.';
    }
    NotSignedIn.prototype = Object.create(Error.prototype);

    function readCookie(name) {
        var prefix = name + '=';
        var parts = document.cookie ? document.cookie.split('; ') : [];
        for (var i = 0; i < parts.length; i++) {
            if (parts[i].indexOf(prefix) === 0) {
                return decodeURIComponent(parts[i].slice(prefix.length));
            }
        }
        return '';
    }

    function url(path) {
        return API_BASE + path;
    }

    /**
     * One request, answering with status and parsed body rather than throwing on 4xx.
     *
     * A refused sale is a business answer the cashier must read ("not enough stock"), not an
     * exception - so only a request that never completed rejects, because that is the one case
     * that means "the sale was not recorded".
     */
    function request(path, options) {
        var settings = Object.assign({ method: 'GET', credentials: 'include' }, options || {});

        if (settings.body && typeof settings.body !== 'string') {
            settings.body = JSON.stringify(settings.body);
            settings.headers = Object.assign({ 'Content-Type': 'application/json' },
                settings.headers || {});
        }
        if (SAFE_METHODS.indexOf(String(settings.method).toUpperCase()) === -1) {
            var token = readCookie(CSRF_COOKIE);
            if (token) {
                settings.headers = Object.assign({}, settings.headers || {});
                settings.headers[CSRF_HEADER] = token;
            }
        }

        return fetch(url(path), settings).then(function (response) {
            // The Hub answers an unauthenticated API call with a redirect to /login. Followed
            // silently, that would parse a login page as JSON and surface as a confusing syntax
            // error; caught here, it becomes the one thing the till can act on.
            if (response.redirected && /\/login(\?|$)/.test(response.url)) {
                throw new NotSignedIn();
            }
            return response.text().then(function (text) {
                var body = null;
                try {
                    body = text ? JSON.parse(text) : null;
                } catch (ignored) {
                    body = { error: text };
                }
                if (response.status === 401) {
                    throw new NotSignedIn();
                }
                return { ok: response.ok, status: response.status, body: body };
            });
        });
    }

    global.TillApi = {
        base: API_BASE,
        request: request,
        get: function (path) { return request(path, { method: 'GET' }); },
        post: function (path, body) { return request(path, { method: 'POST', body: body }); },
        readCookie: readCookie,
        NotSignedIn: NotSignedIn
    };
}(window));
