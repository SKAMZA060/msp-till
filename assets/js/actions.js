/*
 * Delegated click handling, without inline JavaScript.
 *
 * The till is served under a CSP that sets script-src-attr 'none', so an onclick attribute is not
 * merely discouraged - the browser refuses it and the button does nothing. Markup therefore
 * carries data-action="Till.something()" and this file performs the call.
 *
 * The expression is PARSED, never evaluated. Only `name(args)` per semicolon-separated step is
 * accepted, and arguments may only be a quoted string, a number, true/false/null, `this` or
 * `event`. Anything else is reported in the console and skipped, so a typo shows up when it is
 * made rather than as a dead button during a sale.
 */
(function (global) {
    'use strict';

    var WARNED = Object.create(null);

    function warn(message, detail) {
        if (WARNED[message]) { return; }
        WARNED[message] = true;
        console.warn('[actions] ' + message, detail || '');
    }

    function splitTopLevel(text, separators) {
        var parts = [];
        var current = '';
        var depth = 0;
        var quote = null;
        for (var i = 0; i < text.length; i++) {
            var ch = text[i];
            if (quote) {
                current += ch;
                if (ch === '\\') { current += text[++i] || ''; }
                else if (ch === quote) { quote = null; }
                continue;
            }
            if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
            if (ch === '(' || ch === '[' || ch === '{') { depth++; }
            else if (ch === ')' || ch === ']' || ch === '}') { depth--; }
            if (depth === 0 && separators.indexOf(ch) !== -1) {
                parts.push(current);
                current = '';
                continue;
            }
            current += ch;
        }
        parts.push(current);
        return parts;
    }

    var INVALID = {};

    function parseArgument(text, element, event) {
        var raw = text.trim();
        if (raw === '') { return undefined; }
        if ((raw[0] === "'" && raw[raw.length - 1] === "'")
            || (raw[0] === '"' && raw[raw.length - 1] === '"')) {
            return raw.slice(1, -1).replace(/\\(.)/g, function (_, c) {
                return c === 'n' ? '\n' : c === 't' ? '\t' : c;
            });
        }
        if (raw === 'this') { return element; }
        if (raw === 'event') { return event; }
        if (raw === 'true') { return true; }
        if (raw === 'false') { return false; }
        if (raw === 'null') { return null; }
        if (/^-?\d+(\.\d+)?$/.test(raw)) { return Number(raw); }
        return INVALID;
    }

    function resolve(name) {
        var parts = name.split('.');
        var scope = global;
        for (var i = 0; i < parts.length && scope != null; i++) {
            scope = scope[parts[i]];
        }
        return scope;
    }

    function runStep(step, element, event, action) {
        if (step === 'event.stopPropagation()') { event.stopPropagation(); return; }
        if (step === 'event.preventDefault()') { event.preventDefault(); return; }

        var match = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\((.*)\)$/.exec(step);
        if (!match) {
            warn('Cannot read action "' + step + '"; write it as fn(args).', action);
            return;
        }
        var fn = resolve(match[1]);
        if (typeof fn !== 'function') {
            warn('No function named "' + match[1] + '" for this action.', action);
            return;
        }

        var rawArgs = match[2].trim();
        var args = [];
        if (rawArgs !== '') {
            var pieces = splitTopLevel(rawArgs, ',');
            for (var i = 0; i < pieces.length; i++) {
                var value = parseArgument(pieces[i], element, event);
                if (value === INVALID) {
                    warn('Unsupported argument "' + pieces[i].trim() + '" in "' + step + '".', action);
                    return;
                }
                args.push(value);
            }
        }
        try {
            fn.apply(element, args);
        } catch (error) {
            // A thrown handler must not stop the next step, and must not look like silence on
            // the console of a shop till.
            console.error('[actions] ' + step + ' threw', error);
        }
    }

    function run(action, element, event) {
        if (!action) { return; }
        var steps = splitTopLevel(action, ';');
        for (var i = 0; i < steps.length; i++) {
            var step = steps[i].trim();
            if (step) { runStep(step, element, event, action); }
        }
    }

    // Capture phase: a handler runs before the element's own listeners, and before a form
    // submits or an anchor navigates.
    document.addEventListener('click', function (event) {
        var element = event.target;
        while (element && element !== document) {
            if (element.hasAttribute && element.hasAttribute('data-action')) {
                run(element.getAttribute('data-action'), element, event);
                return;
            }
            element = element.parentElement;
        }
    }, true);

    ['change', 'submit', 'input', 'keydown'].forEach(function (type) {
        document.addEventListener(type, function (event) {
            var element = event.target;
            if (element && element.hasAttribute
                && element.hasAttribute('data-action-' + type)) {
                run(element.getAttribute('data-action-' + type), element, event);
            }
        }, true);
    });

    global.TillActions = { run: run };
}(window));
