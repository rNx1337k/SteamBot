'use strict';
// Hours: data/hours.json (last known totals, read by other tools) and data/stats.json (daily history).
//
// Steam only reports the total minutes of each game, so the history is the difference between two
// readings. The difference is spread over the time between them: a reading right after midnight or
// after a power cut still lands on the right days.
const { readJson, writeFileAtomic } = require('./store');

const DAY = 24 * 60 * 60 * 1000;
const GAME_DAYS = 35;
const ACCOUNT_DAYS = 400;
const MAX_GAP = 60 * DAY;            // after this long without readings nobody can tell when the hours were made
const SAVE_EVERY = 2 * 60 * 60 * 1000; // the history is written this often at most, to spare the SD card
const CLOCK_VALID = Date.UTC(2024, 0, 1); // the Pi has no clock battery: earlier than this means "not set yet"
const MAX_GAMES = 400;               // configured + recently removed games kept per account

/** Number of the local calendar day, so days can be compared and stored in little space. */
function dayNumber(ms) {
    const d = new Date(ms);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
}
const dayName = n => new Date(n * DAY).toISOString().slice(0, 10);
const nextMidnight = ms => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); };

/** Splits `minutes` over the days between two moments, in proportion to the time in each. */
function spread(minutes, from, to) {
    if (!(to > from)) return [[dayNumber(to), minutes]];
    const parts = [];
    let given = 0;
    for (let at = from; at < to;) {
        const end = Math.min(nextMidnight(at), to);
        const upTo = Math.round(minutes * (end - from) / (to - from));
        if (upTo > given) parts.push([dayNumber(at), upTo - given]);
        given = upTo;
        at = end;
    }
    return parts;
}

const isCount = n => Number.isFinite(n) && n >= 0;
const isObject = o => !!o && typeof o === 'object' && !Array.isArray(o);

function createStats(ctx) {
    const { paths } = ctx.config;
    // now(): wall clock. mono(): never jumps, used to notice that the wall clock was changed
    const clock = ctx.clock || { now: () => Date.now(), mono: () => performance.now() };

    // name -> { updated, games: [{ id, name, minutes, notOwned? }] }, exactly what hours.json holds
    let hours = new Map();
    // Days with readings, oldest first. Every series below is aligned to the END of this list, so
    // one list of dates serves all of them; days before the start of a series count as 0.
    let days = [];
    // name -> { at, days: [minutes], games: Map(id -> { last, days: [minutes] }) }
    let history = new Map();

    let running = null;
    let queued = null;
    let firstTimer = null;
    let interval = null;
    let lastSave = null;             // mono() of the last write of stats.json
    let savedDay = null;
    let dirty = false;
    const readAt = new Map();        // name -> mono() of the last reading in this process

    load();

    // ---------- Files ----------
    function load() {
        const saved = readJson(paths.hours, null);
        if (isObject(saved) && isObject(saved.accounts)) {
            for (const [name, a] of Object.entries(saved.accounts)) {
                if (isObject(a) && Array.isArray(a.games)) hours.set(name, a);
            }
        }
        let stored = null;
        try {
            stored = readJson(paths.stats);
        } catch (err) {
            if (err.code !== 'ENOENT') ctx.log.warn(`⚠️ stats.json could not be read (${err.code || 'damaged'}): the daily history starts again.`);
        }
        if (isObject(stored) && Array.isArray(stored.days) && isObject(stored.accounts)) {
            const sorted = stored.days.every((d, i) => Number.isInteger(d) && (!i || d > stored.days[i - 1]));
            if (sorted) {
                days = stored.days.slice(-ACCOUNT_DAYS);
                const series = (list, max) => (Array.isArray(list) ? list : []).slice(-Math.min(max, days.length)).map(n => (isCount(n) ? n : 0));
                for (const [name, a] of Object.entries(stored.accounts)) {
                    if (!isObject(a)) continue;
                    const games = new Map();
                    for (const [id, g] of Object.entries(isObject(a.games) ? a.games : {})) {
                        if (isObject(g)) games.set(Number(id), { last: isCount(g.last) ? g.last : null, days: series(g.days, GAME_DAYS) });
                    }
                    history.set(name, { at: isCount(a.at) ? a.at : 0, days: series(a.days, ACCOUNT_DAYS), games });
                }
            } else {
                ctx.log.warn('⚠️ stats.json is damaged: the daily history starts again.');
            }
        }
        // first start after v1: its hours.json is the reading to compare with
        for (const [name, a] of hours) {
            if (history.has(name)) continue;
            const games = new Map();
            for (const g of a.games) if (g && isCount(g.minutes)) games.set(Number(g.id), { last: g.minutes, days: [] });
            history.set(name, { at: isCount(a.updated) ? a.updated : 0, days: [], games });
        }
    }

    function saveHours() {
        // same content as v1; no fsync, because the next reading writes all of it again
        writeFileAtomic(paths.hours, JSON.stringify({ updated: clock.now(), accounts: Object.fromEntries(hours) }), { fsync: false });
    }

    function saveHistory() {
        const accounts = {};
        for (const [name, a] of history) {
            accounts[name] = { at: a.at, days: a.days, games: Object.fromEntries(a.games) };
        }
        writeFileAtomic(paths.stats, JSON.stringify({ version: 1, days, accounts }));
        lastSave = clock.mono();
        savedDay = days[days.length - 1];
        dirty = false;
    }

    function write(what, fn) {
        try {
            fn();
            return true;
        } catch (err) {
            ctx.log.warn(`⚠️ ${what}: ${err.message}`);
            return false;
        }
    }

    // ---------- History ----------
    /** Index of a day counted from the end of `days`; inserts the day when it is new. */
    function fromEnd(day) {
        let i = days.length;
        while (i > 0 && days[i - 1] > day) i--;
        const after = days.length - i;
        if (i > 0 && days[i - 1] === day) return after;
        days.splice(i, 0, day);
        const insert = list => { if (list.length > after) list.splice(list.length - after, 0, 0); };
        for (const a of history.values()) {
            insert(a.days);
            for (const g of a.games.values()) insert(g.days);
        }
        // Limited by number of days, never by comparing with today: a wrong clock must not wipe the history
        if (days.length > ACCOUNT_DAYS) days.shift();
        for (const a of history.values()) {
            if (a.days.length > ACCOUNT_DAYS) a.days.shift();
            for (const g of a.games.values()) if (g.days.length > GAME_DAYS) g.days.shift();
        }
        return after;
    }

    function addTo(list, position, minutes, max) {
        if (position >= max) return;
        while (list.length <= position) list.unshift(0);
        list[list.length - 1 - position] += minutes;
    }

    /** `readings`: Map id -> minutes, or undefined when Steam left the game out of its answer. */
    function record(name, readings) {
        const now = clock.now();
        if (now < CLOCK_VALID) return;   // nothing is lost: the next reading includes these minutes
        let account = history.get(name);
        if (!account) history.set(name, account = { at: 0, days: [], games: new Map() });

        // Since the last reading of this process the elapsed time is exact, even if the clock was changed
        const mono = clock.mono();
        const from = readAt.has(name) ? now - (mono - readAt.get(name)) : Math.min(account.at, now);
        const usable = now - from <= MAX_GAP;
        readAt.set(name, mono);
        fromEnd(dayNumber(now));

        for (const [id, minutes] of readings) {
            let game = account.games.get(id);
            if (!game) account.games.set(id, game = { last: null, days: [] });
            if (minutes === undefined) {
                // unplayed free game, or Steam's answer was incomplete: never lower a known total
                if (game.last === null) game.last = 0;
                continue;
            }
            let gained = game.last === null || !usable ? 0 : Math.max(0, minutes - game.last);
            // "0" may have been a guess (see above): hours that don't fit in the time passed are not new
            if (game.last === 0 && gained > (now - from) / 60000 + 120) gained = 0;
            game.last = minutes;
            if (!gained) continue;
            for (const [day, part] of spread(gained, from, now)) {
                const position = fromEnd(day);
                addTo(game.days, position, part, GAME_DAYS);
                addTo(account.days, position, part, ACCOUNT_DAYS);
            }
        }
        // removed games: keep their recent days, but added again later they start from a new reading
        for (const [id, game] of account.games) {
            if (readings.has(id)) continue;
            game.last = null;
            if (account.games.size > MAX_GAMES || !sumSince(game.days, dayNumber(now) - GAME_DAYS + 1, Infinity)) account.games.delete(id);
        }
        account.at = now;
        dirty = true;
    }

    /** Sum of a series between two day numbers, both included. */
    function sumSince(list, first, last) {
        let sum = 0;
        for (let k = 0; k < list.length; k++) {
            const day = days[days.length - 1 - k];
            if (day < first) break;
            if (day <= last) sum += list[list.length - 1 - k];
        }
        return sum;
    }

    function periods(list) {
        const today = dayNumber(clock.now());
        return {
            today: sumSince(list, today, today),
            last7: sumSince(list, today - 6, today),
            last30: sumSince(list, today - 29, today)
        };
    }
    const UNKNOWN = { today: null, last7: null, last30: null };

    // ---------- Reading from Steam ----------
    async function readAll() {
        for (const acc of ctx.accounts.list()) {
            if (ctx.shuttingDown) return;
            const name = acc.username;
            if (!acc.games.length) {
                hours.delete(name);      // the last game was removed: don't show its hours forever
                continue;
            }
            let res = null;
            try {
                // one account at a time: 20 answers at once are a memory peak on a small Pi
                res = await ctx.library.fetchOwned(acc);
            } catch (err) {
                ctx.log.warn(`⚠️ hours (${name}): ${err.message}`);   // the last good value stays
            }
            // the account may have been removed while Steam was answering
            if (!res || !ctx.accounts.list().includes(acc)) continue;
            const readings = new Map();
            const games = res.games.map(id => {
                const app = res.owned.get(id);
                if (app) {
                    readings.set(id, app.playtime_forever || 0);
                    return { id, name: app.name || (ctx.library.isFree(id) ? ctx.library.name(id) : null) || null, minutes: app.playtime_forever || 0 };
                }
                readings.set(id, undefined);
                // Steam leaves unplayed free-to-play games out of the list: they are 0 h, not missing
                if (ctx.library.isFree(id)) return { id, name: ctx.library.name(id) || null, minutes: 0 };
                return { id, name: null, minutes: null, notOwned: true };
            });
            hours.set(name, { updated: clock.now(), games });
            record(name, readings);
        }
        if (ctx.shuttingDown) return;

        // like v1, accounts that are gone leave hours.json
        // and the others follow the order of accounts.json, whichever was read first
        const names = ctx.accounts.list().map(a => a.username);
        hours = new Map(names.filter(name => hours.has(name)).map(name => [name, hours.get(name)]));
        write('hours file', saveHours);
        const newDay = days[days.length - 1] !== savedDay;
        if (dirty && (lastSave === null || newDay || clock.mono() - lastSave >= SAVE_EVERY)) write('stats file', saveHistory);
    }

    /** Reads the hours of every account. A call during a reading gets one more reading after it. */
    function collect() {
        if (running) {
            if (!queued) queued = running.then(() => { queued = null; return collect(); });
            return queued;
        }
        running = readAll()
            .catch(err => ctx.log.warn(`⚠️ hours: ${err.message}`))
            .finally(() => { running = null; });
        return running;
    }

    function start() {
        if (interval) return;
        firstTimer = setTimeout(collect, ctx.timers.hoursFirst);   // after the accounts have logged in
        firstTimer.unref();
        interval = setInterval(collect, ctx.timers.hoursInterval);
        interval.unref();
    }

    /** Writes what is still only in memory. */
    function flush() {
        if (dirty) write('stats file', saveHistory);
    }

    function stop() {
        clearTimeout(firstTimer);
        clearInterval(interval);
        firstTimer = interval = null;
        flush();
    }

    // ---------- Queries ----------
    const findName = name => {
        if (hours.has(name) || history.has(name)) return name;
        const wanted = String(name).toLowerCase();
        return [...hours.keys(), ...history.keys()].find(n => n.toLowerCase() === wanted);
    };

    function forAccount(name) {
        const key = findName(name);
        const known = hours.get(key);
        const past = history.get(key);
        const games = ((known && known.games) || []).map(g => {
            const own = past && past.games.get(g.id);
            return {
                id: g.id, name: g.name || ctx.library.name(g.id) || null, minutes: isCount(g.minutes) ? g.minutes : null,
                ...(own ? periods(own.days) : UNKNOWN), notOwned: g.notOwned === true
            };
        }).sort((a, b) => (b.minutes === null ? -1 : b.minutes) - (a.minutes === null ? -1 : a.minutes));
        return {
            updated: known ? known.updated || null : null,
            total: known ? games.reduce((sum, g) => sum + (g.minutes || 0), 0) : null,
            ...(past ? periods(past.days) : UNKNOWN),
            games
        };
    }

    function global() {
        const byGame = new Map();
        const accounts = ctx.accounts.list().map(acc => {
            const { games, ...totals } = forAccount(acc.username);
            for (const g of games) {
                if (!g.minutes) continue;
                const sum = byGame.get(g.id) || { id: g.id, name: g.name, minutes: 0 };
                sum.minutes += g.minutes;
                sum.name = sum.name || g.name;
                byGame.set(g.id, sum);
            }
            return { name: acc.username, ...totals };
        });
        const sum = key => accounts.reduce((total, a) => (a[key] === null ? total : (total || 0) + a[key]), null);
        return {
            total: sum('total'), today: sum('today'), last7: sum('last7'), last30: sum('last30'),
            accounts,
            topGames: [...byGame.values()].sort((a, b) => b.minutes - a.minutes).slice(0, 10)
        };
    }

    /** Minutes per day, oldest first, ending today. `name` null = all the accounts together. */
    function series(name, count) {
        const last = dayNumber(clock.now());
        const first = last - Math.min(Math.max(1, Math.floor(count) || 1), ACCOUNT_DAYS) + 1;
        const result = [];
        for (let d = first; d <= last; d++) result.push({ day: dayName(d), minutes: 0 });
        const names = name === null || name === undefined ? ctx.accounts.list().map(a => a.username) : [findName(name)];
        for (const n of names) {
            const list = history.has(n) ? history.get(n).days : [];
            for (let k = 0; k < list.length; k++) {
                const day = days[days.length - 1 - k];
                if (day >= first && day <= last) result[day - first].minutes += list[list.length - 1 - k];
            }
        }
        return result;
    }

    function rename(from, to) {
        for (const map of [hours, history, readAt]) {
            if (!map.has(from) || from === to) continue;
            map.set(to, map.get(from));
            map.delete(from);
        }
        dirty = true;
        write('hours file', saveHours);
        flush();
    }

    /** Forgets everything about a removed account. */
    function forget(name) {
        const key = findName(name);
        if (key === undefined) return;
        for (const map of [hours, history, readAt]) map.delete(key);
        dirty = true;
        write('hours file', saveHours);
        flush();
    }

    return { collect, start, stop, flush, forAccount, global, series, rename, forget };
}

module.exports = { createStats, spread, dayNumber };
