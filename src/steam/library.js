'use strict';
// Game names and what each account owns.
const { sanitizeGames } = require('./games');
const { withTimeout, sleep } = require('../util');

const NO_ANSWER = 'no response from Steam';
const PACKAGES_PER_REQUEST = 250;
const EXPIRED = 8;                          // ELicenseFlags.Expired
const LICENCE_CHECK_TIME = 45 * 1000;

// Free-to-play games the bot can add to a library on its own (a free Steam licence)
const FREE_NAMES = new Map([
    [440, 'Team Fortress 2'],
    [570, 'Dota 2'],
    [730, 'Counter-Strike 2'],
    [1172470, 'Apex Legends'],
    [230410, 'Warframe'],
    [236390, 'War Thunder'],
    [444090, 'Paladins'],
    [386360, 'SMITE'],
    [578080, 'PUBG: BATTLEGROUNDS'],
    [1085660, 'Destiny 2'],
    [238960, 'Path of Exile'],
    [291550, 'Brawlhalla'],
    [552990, 'World of Warships'],
    [1599340, 'Lost Ark'],
    [2357570, 'Overwatch 2'],
    [1203220, 'NARAKA: BLADEPOINT'],
    [1665460, 'eFootball'],
    [304050, 'Trove'],
    [1240440, 'Halo Infinite'],
    [2073850, 'THE FINALS'],
    [1938090, 'Call of Duty'],
    [1407200, 'World of Tanks'],
    [2139460, 'Once Human'],
    [1286830, 'STAR WARS: The Old Republic'],
    [813820, 'Realm Royale Reforged'],
    [1449850, 'Yu-Gi-Oh! Master Duel'],
    [1097150, 'Fall Guys'],
    [2507950, 'Delta Force'],
    [438100, 'VRChat'],
    [1222670, 'The Sims 4']
]);

function createLibrary(ctx) {
    const names = new Map(FREE_NAMES);
    const requestTime = ctx.timers.libraryTimeout || 20000;

    const name = id => names.get(Number(id)) || null;
    const isFree = id => FREE_NAMES.has(Number(id));
    const setName = (id, text) => { if (text) names.set(Number(id), text); };

    /**
     * Name and minutes played of the account's configured games: { games:[ids], owned:Map id -> app },
     * or null when it is offline or has no games.
     */
    async function fetchOwned(acc) {
        const games = sanitizeGames(acc.games, ctx.limits.gamesPerAccount);
        const client = acc.client;
        if (!acc.connected || !client || !client.steamID || !games.length) return null;
        const res = await withTimeout(client.getUserOwnedApps(client.steamID, {
            filterAppids: games, includePlayedFreeGames: true, includeFreeSub: true, includeAppInfo: true
        }), requestTime, NO_ANSWER);
        const owned = new Map();
        for (const app of (res && res.apps) || []) {
            setName(app.appid, app.name);
            owned.set(app.appid, app);
        }
        // Steam leaves unplayed free-to-play games out of the list: they are not missing
        acc.notOwned = new Set(games.filter(id => !owned.has(id) && !isFree(id)));
        return { games, owned };
    }

    /** Every game of the account. */
    async function ownedApps(acc) {
        const client = acc.client;
        if (!acc.connected || !client || !client.steamID) throw new Error('offline');
        const res = await withTimeout(client.getUserOwnedApps(client.steamID, {
            includePlayedFreeGames: true, includeFreeSub: true, includeAppInfo: true
        }), requestTime * 1.5, NO_ANSWER);
        return (res && res.apps) || [];
    }

    /**
     * Which of `ids` are inside a licence the account holds. Steam sends the licence list at every
     * login; asking what each package contains is the only way to see free games never played.
     * complete = false when the answer is partial, so a missing ID proves nothing.
     */
    async function licensedApps(acc, ids) {
        const held = new Set();
        const client = acc.client;
        const wanted = new Set(ids);
        if (!client || !Array.isArray(client.licenses) || typeof client.getProductInfo !== 'function') return { held, complete: false };
        const packages = [...new Set(client.licenses.filter(l => !(l.flags & EXPIRED)).map(l => l.package_id))];
        const deadline = Date.now() + LICENCE_CHECK_TIME;
        for (let i = 0; i < packages.length && held.size < wanted.size; i += PACKAGES_PER_REQUEST) {
            const time = deadline - Date.now();
            if (time <= 0) return { held, complete: false };
            const res = await withTimeout(client.getProductInfo([], packages.slice(i, i + PACKAGES_PER_REQUEST), true), Math.min(time, requestTime), NO_ANSWER);
            for (const { packageinfo } of Object.values(res.packages || {})) {
                for (const id of Object.values((packageinfo && packageinfo.appids) || {})) if (wanted.has(id)) held.add(id);
            }
            await sleep(0);     // parsing blocks the only core of a small Pi: let the rest of the bot breathe
        }
        return { held, complete: true };
    }

    return {
        FREE_NAMES,
        isFree,
        name,
        setName,
        label: id => (name(id) ? `${name(id)} (${id})` : String(id)),
        fetchOwned,
        ownedApps,
        licensedApps
    };
}

module.exports = { createLibrary, FREE_NAMES };
