'use strict';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Rejects with `message` when the promise takes longer than `ms`. Always clears its timer. */
function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Local calendar day, YYYY-MM-DD. */
function dayKey(date = new Date()) {
    const d = new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 95 s -> "1m", 7500 s -> "2h 5m", 200000 s -> "2d 7h" */
function duration(ms) {
    const m = Math.max(0, Math.floor(ms / 60000));
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
    return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}

/** An error whose message can be shown to the user as it is. */
const userError = message => Object.assign(new Error(message), { user: true });

/** Cutting a long text can split an emoji in half: drops the half left over. */
const wellFormed = text => String(text)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');

module.exports = { sleep, withTimeout, dayKey, duration, userError, wellFormed };
