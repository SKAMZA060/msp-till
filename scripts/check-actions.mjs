/*
 * Keeps index.html and till.js agreeing.
 *
 * Every button on the page is wired with data-action="Till.something()", and that name is resolved
 * at click time. A name with no function behind it therefore fails in a shop rather than at build
 * time, and the failure mode is a button that does nothing while a customer waits. This is a cheap
 * way to catch that before it ships.
 *
 * Run with: node scripts/check-actions.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const script = readFileSync(join(root, 'assets/js/till.js'), 'utf8');

const pattern = /data-action(?:-change|-submit|-keydown)?="Till\.([A-Za-z0-9_]+)\(/g;
const used = new Set();
for (const match of html.matchAll(pattern)) {
    used.add(match[1]);
}

if (used.size === 0) {
    console.error('FAIL no data-action="Till.*()" attributes found in index.html');
    process.exit(1);
}

const missing = [...used].filter((name) => !new RegExp(`\\b${name}:\\s*${name}\\b`).test(script));

if (missing.length) {
    console.error('FAIL till.js does not export: ' + missing.join(', '));
    process.exit(1);
}

// The reverse is a warning, not a failure: an exported helper may exist for a future control.
const exported = [...script.matchAll(/^\s{8}([A-Za-z0-9_]+):\s*\1,/gm)].map((m) => m[1]);
const unused = exported.filter((name) => !used.has(name));
if (unused.length) {
    console.warn('note exports not used by the page: ' + unused.join(', '));
}

console.log(`OK ${used.size} actions wired: ${[...used].join(', ')}`);
