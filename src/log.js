'use strict';
// Log lines on stdout (journald keeps them) plus the last ones in memory for /logs.
const RING = 300;
const MAX_TEXT = 2000;      // a long stack trace must not fill the memory ring
const RANK = { info: 0, warn: 1, error: 2 };

// Plain log(msg) calls carry their level in the emoji they start with
function levelOf(text) {
    if (/^(❌|💥)/u.test(text)) return 'error';
    if (/^(⚠️|⚠|🩺)/u.test(text)) return 'warn';
    return 'info';
}

function createLogger(ctx) {
    const ring = [];

    function write(level, msg) {
        let text = msg instanceof Error ? (msg.stack || msg.message) : String(msg);
        if (ctx.redact) text = ctx.redact.clean(text);
        const t = Date.now();
        ring.push({ t, level: level || levelOf(text), text: text.slice(0, MAX_TEXT) });
        if (ring.length > RING) ring.shift();
        console.log(`[${new Date(t).toISOString()}] ${text}`);
    }

    const log = msg => write(null, msg);
    log.info = msg => write('info', msg);
    log.warn = msg => write('warn', msg);
    log.error = msg => write('error', msg);

    /** Last `n` lines, oldest first. `level` is the minimum level; `match` is a text (any case) or a RegExp. */
    log.recent = (n = 20, { level, match } = {}) => {
        const min = RANK[level] || 0;
        const hit = !match ? () => true
            : match instanceof RegExp ? line => line.text.search(match) !== -1
            : line => line.text.toLowerCase().includes(String(match).toLowerCase());
        const count = Math.max(0, Math.floor(n));
        return count ? ring.filter(line => RANK[line.level] >= min && hit(line)).slice(-count) : [];
    };
    return log;
}

module.exports = { createLogger };
