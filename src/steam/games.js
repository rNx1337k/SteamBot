'use strict';
// Which games run in the slots Steam offers. Pure functions: no timers, no files, no Steam.
//
// Steam accepts 32 games at once. With more games than slots the high priority ones always run;
// the others wait, or share the remaining slots in turns when rotation is on. A turn goes to the
// games that have run the least, and a normal game counts as due twice as often as a low one.

const LEVELS = Object.freeze(['high', 'normal', 'low']);
const MAX_APPID = 0xFFFFFFFF;       // larger IDs mean "non-Steam game" to Steam
const MAX_TITLE = 64;
const TURN_COST = { normal: 1, low: 2 };

const isAppId = id => Number.isInteger(id) && id > 0 && id <= MAX_APPID;

function sanitizeGames(games, limit = 200) {
    if (!Array.isArray(games)) return [];
    return [...new Set(games.map(Number).filter(isAppId))].slice(0, limit);
}

/** Text of the custom "non-Steam game", '' when there is none. */
function sanitizeTitle(title) {
    return typeof title === 'string' ? title.trim() : '';
}

/** The custom title takes one of the slots. */
function gameSlots(title, slots = 32) {
    return slots - (sanitizeTitle(title) ? 1 : 0);
}

function priorityOf(priorities, id) {
    const level = priorities && typeof priorities === 'object' && Object.hasOwn(priorities, id) ? priorities[id] : 'normal';
    return LEVELS.includes(level) ? level : 'normal';
}

// How much of its share each game already had. A game without a record starts level with the one
// that had the least: starting from zero it would keep its slot until it caught up with the rest.
function shares(games, priorities, turns) {
    const known = games.filter(id => turns.has(id)).map(id => turns.get(id) * TURN_COST[priorityOf(priorities, id)]);
    const base = known.length ? Math.min(...known) : 0;
    return new Map(games.map(id => [id, turns.has(id) ? turns.get(id) * TURN_COST[priorityOf(priorities, id)] : base]));
}

/**
 * Divides the games into the ones that run and the ones that wait, both in the configured order.
 * rotating: take turns. keep: games of the current turn, they stay while they are still configured.
 * turns: Map id -> turns already finished (see countTurn).
 */
function pickGames({ games, priorities = {}, slots, rotating = false, keep = [], turns = new Map() }) {
    const level = new Map(games.map(id => [id, priorityOf(priorities, id)]));
    const share = shares(games.filter(id => level.get(id) !== 'high'), priorities, turns);
    const kept = new Set(keep);
    const order = new Map(games.map((id, i) => [id, i]));
    const rank = id => LEVELS.indexOf(level.get(id));
    const sorted = [...games].sort((a, b) => {
        const high = (level.get(b) === 'high') - (level.get(a) === 'high');
        if (high) return high;
        if (rotating && level.get(a) !== 'high') {
            const turn = (kept.has(b) - kept.has(a)) || (share.get(a) - share.get(b));
            if (turn) return turn;
        }
        return (rank(a) - rank(b)) || (order.get(a) - order.get(b));
    });
    const chosen = new Set(sorted.slice(0, Math.max(0, slots)));
    return { playing: games.filter(id => chosen.has(id)), waiting: games.filter(id => !chosen.has(id)) };
}

/** The record after `played` finished their turn. Games no longer configured are forgotten. */
function countTurn({ games, priorities = {}, turns = new Map(), played }) {
    const pool = games.filter(id => priorityOf(priorities, id) !== 'high');
    const share = shares(pool, priorities, turns);
    const done = new Set(played);
    return new Map(pool.map(id => [id, share.get(id) / TURN_COST[priorityOf(priorities, id)] + (done.has(id) ? 1 : 0)]));
}

const isRotationHours = h => typeof h === 'number' && Number.isFinite(h) && h >= 0 && h <= 168;

/** Rotation in force: the account's own setting wins over the global one. hours 0 = off. */
function rotationOf(own, globalOn, globalHours) {
    if (isRotationHours(own)) return { hours: own, source: 'account' };
    return globalOn ? { hours: globalHours, source: 'global' } : { hours: 0, source: 'off' };
}

module.exports = {
    LEVELS, MAX_TITLE, isAppId, sanitizeGames, sanitizeTitle, gameSlots, priorityOf, pickGames, countTurn, isRotationHours, rotationOf
};
