'use strict';
// History of what happened (logins, disconnections, updates...), kept in data/events.json.
const { readJson, writeJson } = require('./store');

const MAX_EVENTS = 500;
const MAX_TEXT = 500;
const WRITE_EVERY = 60 * 1000;      // the SD card wears out: many events, one write
const LEVELS = ['info', 'warn', 'error'];

const isEvent = e => e && Number.isFinite(e.t) && typeof e.type === 'string' && typeof e.text === 'string';

function createEvents(ctx) {
    const file = ctx.config.paths.events;
    const writeEvery = (ctx.timers && ctx.timers.eventsWrite) || WRITE_EVERY;
    const saved = readJson(file, {});
    let events = (saved && Array.isArray(saved.events) ? saved.events : []).filter(isEvent).slice(-MAX_EVENTS);
    let dirty = false;
    let timer = null;
    let failing = false;

    function flush() {
        clearTimeout(timer);
        timer = null;
        if (!dirty) return;
        try {
            writeJson(file, { events }, { compact: true });
            dirty = false;
            failing = false;
        } catch (err) {
            // still in memory: the next event tries again. Logged once, not every minute.
            if (!failing) ctx.log.warn(`⚠️ Error saving events.json: ${err.message}`);
            failing = true;
        }
    }

    function add(type, text, { account = null, level = 'info' } = {}) {
        let clean = String(text);
        if (ctx.redact) clean = ctx.redact.clean(clean);
        const event = { t: Date.now(), type: String(type), account, level: LEVELS.includes(level) ? level : 'info', text: clean.slice(0, MAX_TEXT) };
        events.push(event);
        if (events.length > MAX_EVENTS) events.shift();
        dirty = true;
        if (!timer) {
            timer = setTimeout(flush, writeEvery);
            timer.unref();
        }
        return event;
    }

    const filter = ({ account, type, level }) => {
        const name = account ? String(account).toLowerCase() : null;
        return e => (!name || (e.account && e.account.toLowerCase() === name)) && (!type || e.type === type) && (!level || e.level === level);
    };

    /** Newest first. `total` counts every match, for the page buttons. */
    function list({ account, type, level, limit = 20, offset = 0 } = {}) {
        const matching = events.filter(filter({ account, type, level })).reverse();
        return { items: matching.slice(offset, offset + limit), total: matching.length };
    }

    /** Events in the last `sinceMs` milliseconds (all of them without it). */
    function count({ account, type, sinceMs } = {}) {
        const from = sinceMs ? Date.now() - sinceMs : 0;
        const match = filter({ account, type });
        return events.reduce((n, e) => n + (e.t >= from && match(e) ? 1 : 0), 0);
    }

    return { add, list, count, flush };
}

module.exports = { createEvents };
