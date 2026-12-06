/*
 * The till.
 *
 * This is the counter that used to be a desktop application, and it keeps the three habits that
 * mattered there: a scanner is a keyboard and must never need a mouse, the total is the Hub's
 * answer and not ours, and a lost connection must not lose a sale.
 *
 * The file is ordered the way a transaction happens: sign in, load, scan, cart, pay, sync.
 *
 * Two rules are load-bearing and easy to break by accident:
 *
 *   1. The price shown is the price the Hub charges. The till never sends a price and expects it
 *      to be used - the Hub re-resolves every line. A divergence is possible and is shown on the
 *      receipt rather than hidden.
 *   2. The request id is minted when the sale is rung up and reused on every retry, including a
 *      replay an hour later. Regenerating it turns one sale into two.
 */
(function (global) {
    'use strict';

    var config = global.TILL_CONFIG || {};
    var api = global.TillApi;

    var state = {
        cart: [],
        catalogue: [],
        bootstrap: null,
        lastStockProductId: null,
        busy: false,
        syncing: false,
        discount: 0,
        discountReason: '',
        pendingCount: 0,
        blockedCount: 0,
        signedOut: false
    };

    var el = {};

    // ------------------------------------------------------------------ helpers

    function money(value) {
        return 'R' + Number(value || 0).toFixed(2);
    }

    function qty(value) {
        var n = Number(value || 0);
        return Number.isInteger(n) ? String(n) : n.toFixed(2);
    }

    function escapeHtml(value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function toast(message, kind) {
        if (!el.toast) { return; }
        el.toast.textContent = message;
        el.toast.className = 'toast show ' + (kind || 'info');
        global.clearTimeout(toast.timer);
        toast.timer = global.setTimeout(function () {
            el.toast.className = 'toast';
        }, kind === 'bad' ? 6000 : 3200);
    }

    // ------------------------------------------------------------------ terminal identity

    /**
     * A stable id for this installation, so the Hub's terminal list shows one row per till
     * rather than a new row every time a browser is reopened.
     *
     * Kept in localStorage rather than a cookie: it is not a credential, it is a name, and it
     * should survive a cookie clear so a till does not appear to be replaced after a tidy-up.
     */
    function terminalId() {
        var KEY = 'till.terminalId';
        var existing = null;
        try { existing = global.localStorage.getItem(KEY); } catch (ignored) { /* private mode */ }
        if (existing) { return existing; }

        var minted = global.TillStore ? global.TillStore.newRequestId() : String(Date.now());
        try { global.localStorage.setItem(KEY, minted); } catch (ignored) { /* in-memory only */ }
        return minted;
    }

    /**
     * Tells the Hub this till is alive.
     *
     * This is the only reason an operator can see the till at all: /admin/terminals is built from
     * these check-ins, and a till that never checks in is invisible until a shop phones. Channel
     * WEB is what lets the Hub tell a browser till from the old jar client.
     *
     * Failure is deliberately silent. A heartbeat that could interrupt trading would be a
     * heartbeat that costs a sale.
     */
    function heartbeat(offlineSeconds) {
        if (!api || state.signedOut) { return Promise.resolve(); }
        return api.post('/api/desktop/heartbeat', {
            terminalId: terminalId(),
            channel: 'WEB',
            appVersion: config.appVersion || 'till-web',
            pendingQueue: state.pendingCount,
            offlineSeconds: (offlineSeconds === undefined || offlineSeconds === null)
                ? null : offlineSeconds
        }).then(function (result) {
            if (!result.ok) {
                // Not fatal to trading, but never silent: a beat that stops landing is how a till
                // disappears from the operator's screen without anyone noticing.
                if (global.console) {
                    console.warn('Check-in was refused (' + result.status + ')', result.body);
                }
                return;
            }
            renderQuota(result.body && result.body.counterTills);
        }).catch(function () {
            // Offline, or the session went away. The next beat reports the gap.
        });
    }

    /**
     * Tells the cashier, once, that this till is beyond what the plan pays for.
     *
     * The Hub counts tills on a check-in and reports the number rather than refusing the check-in,
     * so an extra till keeps working and stays visible while the shop is told to upgrade.
     */
    function renderQuota(quota) {
        var banner = document.getElementById('quotaBanner');
        var message = document.getElementById('quotaMessage');
        if (!banner || !message) { return; }
        if (quota && quota.overQuota) {
            banner.hidden = false;
            message.textContent = quota.message
                || 'This shop is running more tills than its plan allows.';
        } else {
            banner.hidden = true;
            message.textContent = '';
        }
    }

    // ------------------------------------------------------------------ startup

    function init() {
        el.body = document.body;
        el.scan = document.getElementById('scanInput');
        el.qty = document.getElementById('scanQty');
        el.results = document.getElementById('searchResults');
        el.stockPanel = document.getElementById('stockPanel');
        el.cartBody = document.getElementById('cartBody');
        el.gross = document.getElementById('grossTotal');
        el.discountDisplay = document.getElementById('discountDisplay');
        el.discountRow = document.getElementById('discountRow');
        el.total = document.getElementById('cartTotal');
        el.discountInput = document.getElementById('discountAmount');
        el.discountReason = document.getElementById('discountReason');
        el.payment = document.getElementById('paymentMethod');
        el.cashBlock = document.getElementById('cashBlock');
        el.cashInput = document.getElementById('cashTendered');
        el.changeDisplay = document.getElementById('changeDue');
        el.checkout = document.getElementById('checkoutButton');
        el.msg = document.getElementById('tillMsg');
        el.toast = document.getElementById('tillToast');
        el.pending = document.getElementById('pendingBadge');
        el.receiptOverlay = document.getElementById('receiptOverlay');
        el.receiptBody = document.getElementById('receiptBody');
        el.offlineBanner = document.getElementById('offlineBanner');
        el.entitlementBanner = document.getElementById('entitlementBanner');
        el.signInOverlay = document.getElementById('signInOverlay');

        if (!el.scan) { return; }

        el.scan.addEventListener('keydown', onScanKey);
        el.scan.addEventListener('input', onScanInput);
        if (el.cashInput) { el.cashInput.addEventListener('input', renderTotals); }

        global.addEventListener('online', function () {
            setOfflineBanner(false);
            heartbeat(offlineSince);
            offlineSince = null;
            toast('Back online - sending queued sales.', 'ok');
            syncOutbox();
        });
        global.addEventListener('offline', function () {
            if (offlineSince === null) { offlineSince = Math.floor(Date.now() / 1000); }
            setOfflineBanner(true);
        });
        setOfflineBanner(!global.navigator.onLine);
        if (!global.navigator.onLine) { offlineSince = Math.floor(Date.now() / 1000); }

        // A till is left open all day; coming back to the tab must land in the scan field.
        global.addEventListener('focus', function () {
            if (!state.signedOut && document.activeElement
                && document.activeElement.tagName === 'BODY') {
                el.scan.focus();
            }
        });

        registerServiceWorker();
        start();
    }

    var offlineSince = null;

    function start() {
        return loadBootstrap().then(function (ok) {
            if (!ok) { return; }
            loadCatalogue();
            refreshPending().then(function () {
                // Report the queue size on the first beat, so an operator watching the terminal
                // list sees a shop that is holding sales before the shop phones in.
                heartbeat();
                if (state.pendingCount > 0 && global.navigator.onLine) { syncOutbox(); }
            });
        });
    }

    /** Shown instead of the counter when the Hub says the session is gone. */
    function showSignIn() {
        state.signedOut = true;
        if (el.signInOverlay) { el.signInOverlay.hidden = false; }
        var link = document.getElementById('signInLink');
        if (link && config.loginUrl) { link.href = config.loginUrl; }
    }

    function setOfflineBanner(offline) {
        if (el.offlineBanner) { el.offlineBanner.hidden = !offline; }
        // Card and EFT need a live gateway. Offering them while offline would take a payment the
        // till cannot confirm, so they are withdrawn rather than failing at the end.
        if (el.payment) {
            ['CARD', 'EFT'].forEach(function (value) {
                var option = el.payment.querySelector('option[value="' + value + '"]');
                if (option) { option.disabled = offline; }
            });
            if (offline && (el.payment.value === 'CARD' || el.payment.value === 'EFT')) {
                el.payment.value = 'CASH';
            }
        }
        renderTotals();
    }

    function registerServiceWorker() {
        if (!('serviceWorker' in global.navigator)) { return; }
        global.navigator.serviceWorker.register('/sw.js').catch(function (error) {
            // Not fatal: the till works, it just cannot be reloaded while offline.
            if (global.console) { console.warn('Offline shell unavailable', error); }
        });
    }

    /** Answers false when the till should stop and show the sign-in screen. */
    function loadBootstrap() {
        return api.get('/api/till/bootstrap').then(function (result) {
            if (!result.ok) {
                toast((result.body && result.body.error) || 'The Hub refused to open the till.', 'bad');
                return false;
            }
            state.bootstrap = result.body;

            if (el.entitlementBanner) {
                el.entitlementBanner.hidden = !!result.body.tillEntitled;
            }
            var shopName = document.getElementById('shopName');
            if (shopName && result.body.shopName) { shopName.textContent = result.body.shopName; }
            var cashier = document.getElementById('cashierName');
            if (cashier && result.body.cashierName) { cashier.textContent = result.body.cashierName; }
            var discountBox = document.getElementById('discountBox');
            if (discountBox) { discountBox.hidden = !result.body.canDiscount; }

            el.scan.focus();
            return true;
        }).catch(function (error) {
            if (error && error.name === 'NotSignedIn') {
                showSignIn();
                return false;
            }
            // Offline at startup is a normal morning: the cached catalogue still sells.
            toast('Cannot reach the Hub. Working from the catalogue on this device.', 'warn');
            el.scan.focus();
            return true;
        });
    }

    /**
     * The catalogue, from cache immediately and from the Hub in the background.
     *
     * Cache-first is deliberate: a till that opens to an empty product list while a request is in
     * flight looks broken, and the first customer arrives before the network does.
     */
    function loadCatalogue() {
        var cached = global.TillStore
            ? global.TillStore.getCatalogue()
            : Promise.resolve({ products: [], savedAt: null });

        return cached.then(function (row) {
            state.catalogue = row.products || [];
            renderCatalogueMeta(row.savedAt);
            return refreshCatalogue();
        });
    }

    function refreshCatalogue() {
        return api.get('/api/desktop/products').then(function (result) {
            if (!result.ok) { return; }
            var products = flattenProducts(result.body);
            state.catalogue = products;
            if (global.TillStore) {
                global.TillStore.saveCatalogue(products).then(function () {
                    renderCatalogueMeta(new Date().toISOString());
                });
            }
        }).catch(function () { /* keep the cache */ });
    }

    /** Accepts a bare list and a paged envelope, so a shape change does not empty the till. */
    function flattenProducts(body) {
        if (Array.isArray(body)) { return body; }
        if (body && Array.isArray(body.content)) { return body.content; }
        if (body && Array.isArray(body.products)) { return body.products; }
        return [];
    }

    function renderCatalogueMeta(savedAt) {
        var node = document.getElementById('catalogueMeta');
        if (!node) { return; }
        if (!state.catalogue.length) {
            node.textContent = 'No products loaded yet.';
            return;
        }
        var when = savedAt ? new Date(savedAt).toLocaleString() : 'unknown time';
        node.textContent = state.catalogue.length + ' products \u00b7 updated ' + when;
    }

    // ------------------------------------------------------------------ scanning

    function onScanKey(event) {
        if (event.key === 'Enter') {
            event.preventDefault();
            var text = (el.scan.value || '').trim();
            if (text) { lookupAndAdd(text); }
        } else if (event.key === 'Escape') {
            el.scan.value = '';
            hideResults();
        }
    }

    function onScanInput() {
        var text = (el.scan.value || '').trim();
        if (text.length < 2) { hideResults(); return; }
        var matches = searchCatalogue(text).slice(0, 8);
        if (!matches.length) { hideResults(); return; }
        showResults(matches);
    }

    function searchCatalogue(text) {
        var needle = text.toLowerCase();
        var exact = [];
        var partial = [];
        for (var i = 0; i < state.catalogue.length; i++) {
            var product = state.catalogue[i];
            var barcode = String(product.barcode || '');
            var sku = String(product.sku || '');
            var name = String(product.productName || '');
            if (barcode === text || sku === text) {
                exact.push(product);
            } else if (name.toLowerCase().indexOf(needle) !== -1
                || barcode.indexOf(text) !== -1
                || sku.toLowerCase().indexOf(needle) !== -1) {
                partial.push(product);
            }
        }
        return exact.concat(partial);
    }

    function showResults(products) {
        if (!el.results) { return; }
        el.results.innerHTML = products.map(function (product) {
            return '<button type="button" class="result-row" data-action="Till.pick('
                + product.id + ')">'
                + '<span class="result-name">' + escapeHtml(product.productName) + '</span>'
                + '<span class="result-meta">' + escapeHtml(product.barcode || product.sku || '')
                + ' \u00b7 ' + money(product.unitPrice)
                + ' \u00b7 ' + qty(product.quantity) + ' on hand</span>'
                + '</button>';
        }).join('');
        el.results.hidden = false;
    }

    function hideResults() {
        if (el.results) {
            el.results.hidden = true;
            el.results.innerHTML = '';
        }
    }

    /**
     * Finds one product and adds it.
     *
     * The local catalogue answers first because it is instant and works offline. Only a miss goes
     * to the Hub, which is what lets a till pick up a product added in the dashboard while the
     * till was already open.
     */
    function lookupAndAdd(text) {
        var local = searchCatalogue(text);
        if (local.length && (String(local[0].barcode || '') === text
            || String(local[0].sku || '') === text)) {
            addToCart(local[0]);
            return;
        }
        if (local.length === 1) {
            addToCart(local[0]);
            return;
        }
        if (local.length > 1) {
            showResults(local.slice(0, 8));
            return;
        }

        api.get('/api/desktop/products/barcode/' + encodeURIComponent(text)).then(function (result) {
            if (result.ok && result.body) { addToCart(result.body); return; }
            if (result.status === 404) {
                toast('Nothing in this shop has that barcode.', 'bad');
                return;
            }
            toast((result.body && result.body.error) || 'The Hub refused that lookup.', 'bad');
        }).catch(function (error) {
            if (error && error.name === 'NotSignedIn') { showSignIn(); return; }
            // Offline and not in the cache: say so plainly rather than pretending no match.
            toast('Not in the offline catalogue, and the line is down.', 'bad');
        });
    }

    // ------------------------------------------------------------------ cart

    function addToCart(product) {
        var quantity = Math.max(1, Number(el.qty && el.qty.value) || 1);
        addProduct(product, quantity);
        if (el.scan) { el.scan.value = ''; el.scan.focus(); }
        if (el.qty) { el.qty.value = '1'; }
        hideResults();
    }

    function addProduct(product, quantity) {
        var index = i0(product.id);
        if (index !== -1) {
            // The same product scanned twice is one line with a bigger quantity, never two lines
            // the customer can be charged for separately.
            state.cart[index].qty += quantity;
        } else {
            state.cart.push({
                productId: product.id,
                name: product.productName,
                barcode: product.barcode,
                sku: product.sku,
                unitPrice: Number(product.unitPrice || 0),
                onHand: Number(product.quantity || 0),
                qty: quantity
            });
        }
        renderCart();
        showStock(product.id);
    }

    /** Index of a cart line by product id, or -1. */
    function i0(productId) {
        for (var i = 0; i < state.cart.length; i++) {
            if (state.cart[i].productId === productId) { return i; }
        }
        return -1;
    }

    function changeQty(productId, delta) {
        var index = i0(productId);
        if (index === -1) { return; }
        var next = state.cart[index].qty + delta;
        if (next <= 0) { state.cart.splice(index, 1); }
        else { state.cart[index].qty = next; }
        renderCart();
    }

    function setQty(productId, value) {
        var index = i0(productId);
        if (index === -1) { return; }
        var next = Number(value);
        if (!isFinite(next) || next <= 0) { state.cart.splice(index, 1); }
        else { state.cart[index].qty = Math.floor(next); }
        renderCart();
    }

    /** A quantity typed into a basket row, replacing the value rather than stepping it. */
    function setQtyFromInput(productId, input) {
        setQty(productId, input && input.value !== undefined ? input.value : input);
    }

    function removeLine(productId) {
        var index = i0(productId);
        if (index !== -1) { state.cart.splice(index, 1); }
        renderCart();
    }

    function clearCart() {
        if (!state.cart.length) { return; }
        state.cart = [];
        state.discount = 0;
        state.discountReason = '';
        if (el.discountInput) { el.discountInput.value = ''; }
        if (el.discountReason) { el.discountReason.value = ''; }
        if (el.cashInput) { el.cashInput.value = ''; }
        renderCart();
        hideStock();
        if (el.scan) { el.scan.focus(); }
    }

    function grossTotal() {
        return state.cart.reduce(function (sum, line) {
            return sum + line.unitPrice * line.qty;
        }, 0);
    }

    function netTotal() {
        return Math.max(0, grossTotal() - state.discount);
    }

    function renderCart() {
        if (!el.cartBody) { return; }
        if (!state.cart.length) {
            el.cartBody.innerHTML = '<tr class="empty-row"><td colspan="5">'
                + 'Nothing scanned yet. Scan a barcode or type a name.</td></tr>';
            renderTotals();
            return;
        }
        el.cartBody.innerHTML = state.cart.map(function (line) {
            return '<tr>'
                + '<td>' + escapeHtml(line.name)
                + (line.barcode ? '<div class="line-meta">' + escapeHtml(line.barcode) + '</div>' : '')
                + '</td>'
                + '<td class="num">' + money(line.unitPrice) + '</td>'
                + '<td class="qty-cell">'
                + '<button type="button" class="qty-btn" data-action="Till.changeQty('
                + line.productId + ',-1)" aria-label="One less">&minus;</button>'
                + '<input class="qty-input" type="number" min="1" step="1" value="' + line.qty
                + '" data-action-change="Till.setQtyFromInput(' + line.productId + ',this)" '
                + 'aria-label="Quantity for ' + escapeHtml(line.name) + '">'
                + '<button type="button" class="qty-btn" data-action="Till.changeQty('
                + line.productId + ',1)" aria-label="One more">+</button>'
                + '</td>'
                + '<td class="num">' + money(line.unitPrice * line.qty) + '</td>'
                + '<td class="num"><button type="button" class="link-btn" data-action="Till.removeLine('
                + line.productId + ')">Remove</button></td>'
                + '</tr>';
        }).join('');
        renderTotals();
    }

    function renderTotals() {
        if (!el.total) { return; }
        var gross = grossTotal();
        el.total.textContent = money(netTotal());
        if (el.gross) { el.gross.textContent = money(gross); }

        if (el.discountRow && el.discountDisplay) {
            if (state.discount > 0) {
                el.discountRow.hidden = false;
                el.discountDisplay.textContent = '-' + money(state.discount);
            } else {
                el.discountRow.hidden = true;
            }
        }

        var isCash = el.payment && el.payment.value === 'CASH';
        if (el.cashBlock) { el.cashBlock.hidden = !isCash; }
        if (isCash && el.cashInput && el.changeDisplay) {
            var tendered = Number(el.cashInput.value);
            if (el.cashInput.value === '' || !isFinite(tendered)) {
                el.changeDisplay.textContent = '\u2014';
                el.changeDisplay.className = 'change-value';
            } else {
                var change = tendered - netTotal();
                if (change < 0) {
                    el.changeDisplay.textContent = money(-change) + ' short';
                    el.changeDisplay.className = 'change-value short';
                } else {
                    el.changeDisplay.textContent = money(change);
                    el.changeDisplay.className = 'change-value ok';
                }
            }
        }

        if (el.checkout) {
            el.checkout.disabled = state.busy || !state.cart.length || state.signedOut;
        }
    }

    /**
     * Where the stock actually is, in bins.
     *
     * This is the thing the old desktop till could not do: it knew one shelf quantity. The ledger
     * knows the split, so a cashier asked "is there more in the back?" can answer without leaving
     * the counter. Read only - the bins are shown, never adjusted from here.
     */
    function showStock(productId) {
        if (!el.stockPanel) { return; }
        state.lastStockProductId = productId;
        el.stockPanel.hidden = false;
        el.stockPanel.innerHTML = '<div class="stock-loading">Checking the bins\u2026</div>';

        api.get('/api/till/stock/' + productId).then(function (result) {
            if (state.lastStockProductId !== productId) { return; }   // a newer scan won
            if (!result.ok) {
                renderStockFromCatalogue(productId, result.body && result.body.error);
                return;
            }
            var body = result.body;
            var rows = (body.bins || []).map(function (bin) {
                var sellable = bin.status === 'AVAILABLE';
                return '<div class="bin-row' + (sellable ? '' : ' bin-reserved') + '">'
                    + '<span class="bin-code">' + escapeHtml(bin.code || 'unassigned') + '</span>'
                    + '<span class="bin-qty">' + qty(bin.quantity) + '</span>'
                    + (sellable ? '' : '<span class="bin-tag">' + escapeHtml(bin.status) + '</span>')
                    + '</div>';
            }).join('');
            el.stockPanel.innerHTML = '<div class="stock-head">'
                + '<strong>' + qty(body.available) + ' sellable</strong>'
                + (Number(body.notAvailable) > 0
                    ? '<span class="stock-muted">' + qty(body.notAvailable)
                        + ' reserved or damaged</span>'
                    : '')
                + '</div><div class="bin-list">' + rows + '</div>';
        }).catch(function () {
            renderStockFromCatalogue(productId, 'The bins could not be checked offline.');
        });
    }

    /** The honest fallback: what the cached product row knows, and that it is all we know. */
    function renderStockFromCatalogue(productId, reason) {
        var line = state.cart[i0(productId)];
        el.stockPanel.innerHTML = '<div class="stock-head">'
            + '<strong>' + (line ? qty(line.onHand) : '?') + ' on hand</strong>'
            + '<span class="stock-muted">last known figure</span></div>'
            + (reason ? '<div class="stock-note">' + escapeHtml(reason) + '</div>' : '');
    }

    function hideStock() {
        if (el.stockPanel) {
            el.stockPanel.hidden = true;
            el.stockPanel.innerHTML = '';
        }
        state.lastStockProductId = null;
    }

    // ------------------------------------------------------------------ payment

    function applyDiscount(value, reason) {
        var amount = Number(value) || 0;
        if (amount < 0) { amount = 0; }
        var gross = grossTotal();
        if (amount > gross) {
            toast('A discount cannot be more than the sale.', 'bad');
            amount = gross;
        }
        state.discount = amount;
        state.discountReason = (reason || '').trim();
        renderTotals();
    }

    /**
     * Reads the two discount fields.
     *
     * The action parser accepts `this`, not `this.value`, so a field handler receives the element
     * and reads it here - one place, rather than a template that has to know.
     */
    function discountChanged() {
        applyDiscount(el.discountInput ? el.discountInput.value : 0,
            el.discountReason ? el.discountReason.value : '');
    }

    function paymentChanged() {
        renderTotals();
    }

    /**
     * Rings the sale up.
     *
     * The body is built once and handed to both the send path and the outbox, so what is queued
     * offline is byte-for-byte what would have been sent - including the request id.
     */
    function checkout() {
        if (state.busy || state.signedOut) { return; }
        if (!state.cart.length) {
            toast('Nothing to charge.', 'bad');
            return;
        }

        var paymentMethod = el.payment ? el.payment.value : 'CASH';
        var discount = state.discount;

        if (discount > 0.0001) {
            if (!state.discountReason) {
                toast('A discount must record why it was given.', 'bad');
                if (el.discountReason) { el.discountReason.focus(); }
                return;
            }
            if (state.bootstrap && !state.bootstrap.canDiscount) {
                toast('Only the shop owner can give a discount.', 'bad');
                return;
            }
        }

        if (paymentMethod === 'CASH' && el.cashInput && el.cashInput.value !== '') {
            var tendered = Number(el.cashInput.value);
            if (isFinite(tendered) && tendered + 0.0001 < netTotal()) {
                toast('The cash tendered is less than the total.', 'bad');
                return;
            }
        }
        if (!global.navigator.onLine && (paymentMethod === 'CARD' || paymentMethod === 'EFT')) {
            toast('Card and EFT need the line. Take cash, or reconnect.', 'bad');
            return;
        }

        var body = {
            requestId: global.TillStore ? global.TillStore.newRequestId() : String(Date.now()),
            paymentMethod: paymentMethod,
            totalAmount: Number(netTotal().toFixed(2)),
            items: state.cart.map(function (line) {
                return {
                    productId: line.productId,
                    productName: line.name,
                    barcode: line.barcode,
                    quantity: line.qty,
                    price: Number(line.unitPrice.toFixed(2))
                };
            })
        };
        if (discount > 0.0001) {
            body.discountAmount = Number(discount.toFixed(2));
            body.discountReason = state.discountReason;
        }

        var cashTendered = paymentMethod === 'CASH' && el.cashInput && el.cashInput.value !== ''
            ? Number(el.cashInput.value) : null;

        setBusy(true);
        return sendSale(body).then(function (outcome) {
            setBusy(false);
            if (outcome.queued) {
                toast('No line - the sale is saved and will be sent automatically.', 'warn');
                clearCart();
                refreshPending();
                return;
            }
            if (!outcome.ok) {
                showMessage(outcome.message || 'The sale was refused.', 'bad');
                toast(outcome.message || 'The sale was refused.', 'bad');
                return;
            }
            showReceipt(outcome.sale, body, cashTendered);
            clearCart();
            refreshPending();
        });
    }

    /** One attempt, with the offline decision made in exactly one place. */
    function sendSale(body) {
        return api.post('/api/desktop/sales', body).then(function (result) {
            if (result.ok) { return { ok: true, sale: result.body }; }
            // 4xx are the Hub's answer on the merits, and replaying them forever would be a till
            // that never settles. 5xx and auth failures are not the sale's fault.
            return {
                ok: false,
                status: result.status,
                retryable: result.status >= 500,
                message: (result.body && (result.body.error || result.body.message))
                    || 'The sale was refused (' + result.status + ').'
            };
        }).catch(function (error) {
            if (error && error.name === 'NotSignedIn') {
                showSignIn();
                return { ok: false, message: 'The Hub session ended. Sign in again.' };
            }
            // The request never completed. This is the only case that is a lost sale.
            if (global.TillStore) {
                return global.TillStore.queueSale(body).then(function () {
                    return { queued: true };
                }).catch(function () {
                    return {
                        ok: false,
                        message: 'The line is down and this browser cannot store the sale. '
                            + 'Do not let the customer leave without a written slip.'
                    };
                });
            }
            return { ok: false, message: 'No connection to the Hub.' };
        });
    }

    function setBusy(busy) {
        state.busy = busy;
        if (el.checkout) {
            el.checkout.disabled = busy || !state.cart.length;
            el.checkout.textContent = busy ? 'Charging\u2026' : 'Complete sale';
        }
    }

    function showMessage(text, kind) {
        if (!el.msg) { return; }
        if (!text) {
            el.msg.hidden = true;
            el.msg.textContent = '';
            return;
        }
        el.msg.hidden = false;
        el.msg.textContent = text;
        el.msg.className = 'till-msg ' + (kind || 'info');
    }

    // ------------------------------------------------------------------ receipt

    function showReceipt(sale, body, cashTendered) {
        if (!el.receiptOverlay || !el.receiptBody) { return; }

        var lines = (body.items || []).map(function (item) {
            var line = state.cart[i0(item.productId)];
            var price = line ? line.unitPrice : Number(item.price || 0);
            return '<tr><td>' + escapeHtml(item.productName || (line && line.name) || '')
                + '</td><td class="num">' + item.quantity + '</td>'
                + '<td class="num">' + money(price * item.quantity) + '</td></tr>';
        }).join('');

        var serverTotal = sale && sale.totalAmount !== undefined && sale.totalAmount !== null
            ? Number(sale.totalAmount) : netTotal();
        var clientTotal = netTotal();
        var differs = Math.abs(serverTotal - clientTotal) > 0.005;

        var change = '';
        if (cashTendered !== null && isFinite(cashTendered)) {
            change = '<div class="receipt-row"><span>Cash</span><span>'
                + money(cashTendered) + '</span></div>'
                + '<div class="receipt-row"><span>Change</span><span>'
                + money(Math.max(0, cashTendered - serverTotal)) + '</span></div>';
        }

        el.receiptBody.innerHTML = '<div class="receipt-head">'
            + '<div class="receipt-shop">' + escapeHtml(
                (state.bootstrap && state.bootstrap.shopName) || 'MySpazaPOS') + '</div>'
            + '<div class="receipt-meta">Order ' + escapeHtml(String(sale.id)) + ' \u00b7 '
            + new Date(sale.timestamp || Date.now()).toLocaleString() + '</div>'
            + '</div>'
            + '<table class="receipt-table"><thead><tr><th>Item</th>'
            + '<th class="num">Qty</th><th class="num">Amount</th></tr></thead><tbody>'
            + lines + '</tbody></table>'
            + (body.discountAmount
                ? '<div class="receipt-row"><span>Discount</span><span>-'
                    + money(body.discountAmount) + '</span></div>' : '')
            + '<div class="receipt-row total"><span>Total</span><span>'
            + money(serverTotal) + '</span></div>'
            + change
            + '<div class="receipt-row"><span>Paid by</span><span>'
            + escapeHtml(body.paymentMethod) + '</span></div>'
            + (differs
                ? '<p class="receipt-warning">The till showed ' + money(clientTotal)
                    + ' but the Hub charged ' + money(serverTotal)
                    + '. The Hub figure is the one recorded.</p>'
                : '');
        el.receiptOverlay.hidden = false;
    }

    function closeReceipt() {
        if (el.receiptOverlay) { el.receiptOverlay.hidden = true; }
        if (el.scan) { el.scan.focus(); }
    }

    function printReceipt() {
        global.print();
    }

    // ------------------------------------------------------------------ outbox

    function refreshPending() {
        if (!global.TillStore || !el.pending) { return Promise.resolve(); }
        return global.TillStore.pendingSales().then(function (rows) {
            var open = rows.filter(function (row) { return !row.blocked; });
            var blocked = rows.filter(function (row) { return row.blocked; });
            state.pendingCount = open.length;
            state.blockedCount = blocked.length;

            if (!rows.length) {
                el.pending.hidden = true;
                el.pending.textContent = '';
                renderBlockedNotice([]);
                return;
            }
            el.pending.hidden = false;
            el.pending.textContent = open.length
                ? open.length + ' sale' + (open.length === 1 ? '' : 's') + ' waiting to send'
                : blocked.length + ' sale' + (blocked.length === 1 ? '' : 's') + ' need attention';
            el.pending.className = 'pending-badge ' + (open.length ? 'waiting' : 'blocked');
            renderBlockedNotice(blocked);
        });
    }

    function renderBlockedNotice(blocked) {
        var box = document.getElementById('blockedList');
        if (!box) { return; }
        if (!blocked.length) {
            box.hidden = true;
            box.innerHTML = '';
            return;
        }
        box.hidden = false;
        box.innerHTML = '<strong>' + blocked.length + ' queued sale'
            + (blocked.length === 1 ? '' : 's') + ' could not be recorded</strong>'
            + '<p>They are kept so nothing is lost. Ring them again when the stock is back.</p>'
            + '<ul>' + blocked.map(function (row) {
                return '<li>' + escapeHtml(row.queuedAt) + ' \u00b7 '
                    + money(row.sale && row.sale.totalAmount) + ' \u00b7 '
                    + escapeHtml(row.blockedReason || 'refused') + '</li>';
            }).join('') + '</ul>';
    }

    /**
     * Replays queued sales, oldest first, one at a time.
     *
     * Sequential on purpose: two sales of the last case replayed in parallel can both pass an
     * availability check on the Hub and oversell it.
     */
    function syncOutbox() {
        if (!global.TillStore || state.syncing) { return Promise.resolve(); }
        state.syncing = true;
        return global.TillStore.pendingSales().then(function (rows) {
            var queue = rows.filter(function (row) { return !row.blocked; });
            var chain = Promise.resolve();
            queue.forEach(function (row) {
                chain = chain.then(function () {
                    return api.post('/api/desktop/sales', row.sale).then(function (result) {
                        if (result.ok) { return global.TillStore.remove(row.requestId); }
                        if (result.status >= 500 || result.status === 401 || result.status === 403) {
                            // Not the sale's fault: keep it for the next pass.
                            return global.TillStore.noteAttempt(row.requestId,
                                'Hub answered ' + result.status);
                        }
                        return global.TillStore.block(row.requestId,
                            (result.body && (result.body.error || result.body.message))
                            || 'Refused (' + result.status + ')');
                    }).catch(function (error) {
                        if (error && error.name === 'NotSignedIn') { showSignIn(); }
                        return global.TillStore.noteAttempt(row.requestId, 'Still no connection');
                    });
                });
            });
            return chain;
        }).then(function () {
            state.syncing = false;
            return refreshPending().then(function () { return heartbeat(); });
        }).catch(function () {
            state.syncing = false;
        });
    }

    // ------------------------------------------------------------------ export

    global.Till = {
        pick: function (productId) {
            for (var i = 0; i < state.catalogue.length; i++) {
                if (state.catalogue[i].id === productId) { addToCart(state.catalogue[i]); return; }
            }
        },
        changeQty: changeQty,
        setQty: setQty,
        setQtyFromInput: setQtyFromInput,
        removeLine: removeLine,
        clearCart: clearCart,
        applyDiscount: applyDiscount,
        discountChanged: discountChanged,
        paymentChanged: paymentChanged,
        checkout: checkout,
        closeReceipt: closeReceipt,
        printReceipt: printReceipt,
        syncOutbox: syncOutbox,
        refreshPending: refreshPending,
        refreshCatalogue: refreshCatalogue,
        retry: function () {
            window.location.reload();
        },
        terminalId: terminalId,
        state: state
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
}(window));
