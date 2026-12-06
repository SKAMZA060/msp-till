/*
 * The till's memory when the network is gone.
 *
 * A shop loses its line several times a day, and a cashier must not be told "come back when it is
 * up" with a customer holding bread. So the till keeps two things on the device:
 *
 *   catalogue - what the shop sells, so a barcode still resolves and a search still finds
 *   outbox    - sales that could not reach the Hub yet, keyed by the request id they were built
 *               with
 *
 * The request id is the whole trick. The Hub already treats it as an idempotency key, so
 * replaying a queued sale is safe even when the first attempt actually succeeded and only the
 * response was lost - the till gets the original sale back instead of charging twice. That is why
 * the id is minted once, when the sale is rung up, and never regenerated on a retry.
 */
(function (global) {
    'use strict';

    var DB_NAME = 'msp-till';
    var DB_VERSION = 1;
    var STORE_META = 'meta';
    var STORE_OUTBOX = 'outbox';
    var CATALOGUE_KEY = 'catalogue';

    var dbPromise = null;

    function open() {
        if (dbPromise) { return dbPromise; }
        dbPromise = new Promise(function (resolve, reject) {
            if (!global.indexedDB) {
                reject(new Error('This browser cannot store sales offline.'));
                return;
            }
            var request = global.indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = function () {
                var db = request.result;
                if (!db.objectStoreNames.contains(STORE_META)) {
                    db.createObjectStore(STORE_META);
                }
                if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
                    // Keyed by request id, so re-queueing the same sale overwrites rather than
                    // duplicates it.
                    db.createObjectStore(STORE_OUTBOX, { keyPath: 'requestId' });
                }
            };
            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () { reject(request.error); };
        }).catch(function (error) {
            // A private window refuses IndexedDB. The till still works, it just cannot survive a
            // dropped line, and saying so once is better than throwing on every scan.
            dbPromise = null;
            throw error;
        });
        return dbPromise;
    }

    /**
     * Runs one operation and answers with its value once the transaction has committed.
     *
     * The value lives in the request's `result`. Reading `value` here looks plausible and returns
     * undefined for every call, which produces an outbox that accepts a sale, reports success, and
     * then finds nothing to replay - a sale that silently disappears.
     */
    function tx(store, mode, work) {
        return open().then(function (db) {
            return new Promise(function (resolve, reject) {
                var transaction = db.transaction(store, mode);
                var request = work(transaction.objectStore(store));
                // Commit, not request success: resolving earlier would report a sale stored
                // before the transaction had actually been written.
                transaction.oncomplete = function () {
                    resolve(request ? request.result : undefined);
                };
                transaction.onerror = function () { reject(transaction.error); };
                transaction.onabort = function () { reject(transaction.error); };
            });
        });
    }

    /**
     * A UUID, without assuming a secure context.
     *
     * crypto.randomUUID only exists on HTTPS and localhost. A shop till behind its own router may
     * still be on plain HTTP, so the fallback is a normal path there, not an edge case.
     */
    function newRequestId() {
        if (global.crypto && typeof global.crypto.randomUUID === 'function') {
            try { return global.crypto.randomUUID(); } catch (ignored) { /* fall through */ }
        }
        var bytes = new Uint8Array(16);
        if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
            global.crypto.getRandomValues(bytes);
        } else {
            for (var i = 0; i < bytes.length; i++) {
                bytes[i] = Math.floor(Math.random() * 256);
            }
        }
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        var hex = [];
        for (var j = 0; j < bytes.length; j++) {
            hex.push((bytes[j] + 0x100).toString(16).slice(1));
        }
        return hex.slice(0, 4).join('') + '-' + hex.slice(4, 6).join('') + '-'
            + hex.slice(6, 8).join('') + '-' + hex.slice(8, 10).join('') + '-'
            + hex.slice(10, 16).join('');
    }

    function update(requestId, change) {
        return open().then(function (db) {
            return new Promise(function (resolve) {
                var transaction = db.transaction(STORE_OUTBOX, 'readwrite');
                var store = transaction.objectStore(STORE_OUTBOX);
                var get = store.get(requestId);
                get.onsuccess = function () {
                    var row = get.result;
                    if (row) { change(row); store.put(row); }
                };
                transaction.oncomplete = resolve;
                transaction.onerror = resolve;
            });
        }).catch(function () { /* bookkeeping must never fail a sale */ });
    }

    global.TillStore = {
        newRequestId: newRequestId,

        getCatalogue: function () {
            return tx(STORE_META, 'readonly', function (store) {
                return store.get(CATALOGUE_KEY);
            }).then(function (row) {
                return row && row.products ? row : { products: [], savedAt: null };
            }).catch(function () {
                return { products: [], savedAt: null };
            });
        },

        /** Replaces the cache wholesale, so a product deleted in the Hub vanishes here too. */
        saveCatalogue: function (products) {
            return tx(STORE_META, 'readwrite', function (store) {
                store.put({ products: products, savedAt: new Date().toISOString() }, CATALOGUE_KEY);
            }).catch(function (error) {
                if (global.console) { console.warn('Could not cache the catalogue', error); }
            });
        },

        /**
         * Holds a sale until the Hub has it.
         *
         * @param sale the exact request body sent to the API, including its requestId - replaying
         *             it unchanged is what makes the retry idempotent
         */
        queueSale: function (sale) {
            return tx(STORE_OUTBOX, 'readwrite', function (store) {
                store.put({
                    requestId: sale.requestId,
                    sale: sale,
                    queuedAt: new Date().toISOString(),
                    attempts: 0,
                    lastError: null
                });
            });
        },

        pendingSales: function () {
            return tx(STORE_OUTBOX, 'readonly', function (store) {
                return store.getAll();
            }).then(function (rows) {
                return (rows || []).sort(function (a, b) {
                    return String(a.queuedAt).localeCompare(String(b.queuedAt));
                });
            }).catch(function () {
                return [];
            });
        },

        countPending: function () {
            return tx(STORE_OUTBOX, 'readonly', function (store) {
                return store.count();
            }).catch(function () {
                return 0;
            });
        },

        noteAttempt: function (requestId, message) {
            return update(requestId, function (row) {
                row.attempts = (row.attempts || 0) + 1;
                row.lastError = message || null;
            });
        },

        /**
         * Stops retrying a sale the Hub will never accept.
         *
         * A queued sale can be refused on its merits - the stock went to someone else while the
         * line was down - and replaying it forever is a till that never settles. The row stays,
         * flagged, so nothing is silently dropped and the shopkeeper can see what did not go
         * through. No money changed hands: the Hub never recorded it.
         */
        block: function (requestId, message) {
            return update(requestId, function (row) {
                row.blocked = true;
                row.blockedReason = message || null;
            });
        },

        /** Removes a sale only once the Hub has confirmed it. */
        remove: function (requestId) {
            return tx(STORE_OUTBOX, 'readwrite', function (store) {
                store.delete(requestId);
            }).catch(function () { /* retried on the next pass */ });
        }
    };
}(window));
