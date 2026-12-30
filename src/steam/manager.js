'use strict';
// All the accounts: accounts.json, boosting.json, the login queue, the periodic checks and
// everything the commands can do to an account.
const fs = require('fs');
const { ConfigError, MIN } = require('../config');
const { writeJson } = require('../store');
const { userError, withTimeout } = require('../util');
const games = require('./games');
const { Account, PERSONAS } = require('./account');
const { createTokenStore } = require('./tokens');
const { LoginQueue } = require('./queue');

const RESERVED = ['all', 'todas', 'todos'];
const MAX_PROBE_GAP = 5000;
const CLAIM_BATCH = 5;
const CLAIM_TIME = 30000;

const isValidSecret = s => typeof s === 'string' && /^[A-Za-z0-9+/]{27}=?$/.test(s) && Buffer.from(s, 'base64').length === 20;
const BAD_SECRET = 'Invalid shared secret (it is the "shared_secret" field of the .maFile, 28 characters ending in "=").';

/**
 * JSON.parse quotes the text around the mistake in its message, and next to a mistake in
 * accounts.json there can be a password: only the position is passed on.
 */
function parseFile(file) {
    // Notepad on Windows puts a BOM at the start of the file, which JSON.parse refuses
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    try {
        return JSON.parse(text);
    } catch (err) {
        const position = /at position (\d+)/.exec(err.message);
        if (!position) throw new Error('not valid JSON');
        const before = text.slice(0, Number(position[1])).split('\n');
        throw new Error(`not valid JSON, line ${before.length} column ${before.at(-1).length + 1}`);
    }
}

function createAccountManager(ctx) {
    const { paths } = ctx.config;
    const tokens = createTokenStore(ctx);
    const accounts = new Map();         // lower case username -> Account
    let data = { accounts: [] };        // accounts.json as it is, with any field this version doesn't know
    let globalRotation = false;
    const idling = new Map();           // username -> bool
    let intervals = [];
    const probeTimers = new Set();
    const startupNotices = [];
    let started = false;

    const keyOf = name => String(name).toLowerCase();
    const list = () => [...accounts.values()];
    const get = name => (typeof name === 'string' && accounts.get(keyOf(name))) || null;
    const queue = new LoginQueue(ctx.timers.loginGap, account => {
        try {
            return account.login();
        } catch (err) {
            ctx.log.error(`❌ Login of ${account.username}: ${err.stack || err.message}`);
            account.retryIn(10 * MIN);
            return true;
        }
    });

    const manager = {
        tokens,
        isIdling: name => idling.get(name) === true,
        rotationEnabled: () => globalRotation,
        offlineAlertAfter: () => ctx.timers.offlineAlert || (Number(ctx.settings.get('offlineMinutes')) || 30) * MIN,
        queueLogin: account => queue.add(account),
        unqueue: account => queue.remove(account)
    };

    // ---------- Files ----------

    function saveState() {
        if (ctx.discardState) return;   // a backup was just restored: the files on disk are the good ones
        try {
            // Object.fromEntries keeps a name such as "__proto__" as a normal key
            writeJson(paths.boosting, { boosting: [...idling.values()].some(Boolean), antiBanMode: globalRotation, accounts: Object.fromEntries(idling) });
        } catch (err) {
            ctx.log.error(`⚠️ Error saving boosting.json: ${err.message}`);
        }
    }

    // The .bak is a second copy of the current content, not of the previous one: a repair must
    // not bring back an account that was removed or an old password
    function saveConfig() {
        if (ctx.discardState) return;
        try {
            writeJson(paths.accounts, data);
            writeJson(`${paths.accounts}.bak`, data);
        } catch (err) {
            ctx.log.error(`⚠️ Error saving accounts.json: ${err.message}`);
            // the reply to the command says it worked: warn that a restart would undo it
            ctx.notify('system', `⚠️ Could not save accounts.json (${err.code || err.message}). The last change will be lost when the bot restarts. Is the SD card full?`, { force: true });
        }
    }

    function readAccounts(file) {
        const parsed = parseFile(file);
        if (!parsed || !Array.isArray(parsed.accounts)) throw new Error('missing the "accounts" list');
        return parsed;
    }

    function readConfig() {
        const backup = `${paths.accounts}.bak`;
        try {
            const good = readAccounts(paths.accounts);
            let copy = null;
            try { copy = readAccounts(backup); } catch { /* no usable copy yet: made below */ }
            // also picks up what the owner edited by hand
            if (JSON.stringify(copy) !== JSON.stringify(good)) {
                try { writeJson(backup, good); } catch (err) { ctx.log.warn(`⚠️ Copy of accounts.json not saved: ${err.message}`); }
            }
            return good;
        } catch (err) {
            let repaired;
            try { repaired = readAccounts(backup); } catch { throw new ConfigError(`Error reading accounts.json: ${err.message}`); }
            ctx.log.error(`⚠️ accounts.json can't be read (${err.message}), using its last good copy.`);
            try {
                // most damaged files are a typo made by hand: keep them, the edit is still in there
                if (fs.existsSync(paths.accounts)) {
                    fs.copyFileSync(paths.accounts, `${paths.accounts}.damaged`);
                    fs.chmodSync(`${paths.accounts}.damaged`, 0o600);
                }
                writeJson(paths.accounts, repaired);
            } catch (e) {
                ctx.log.error(`⚠️ accounts.json could not be repaired on disk: ${e.message}`);
            }
            ctx.events.add('config', `accounts.json was damaged (${err.message}) and was restored from its last good copy`, { level: 'error' });
            startupNotices.push(`🛠️ accounts.json was damaged and was restored from its last good copy (${repaired.accounts.length} account(s)). ` +
                'If you edited it by hand, your version is in accounts.json.damaged.');
            return repaired;
        }
    }

    function load() {
        data = readConfig();
        let saved = {};
        if (fs.existsSync(paths.boosting)) {
            try {
                saved = parseFile(paths.boosting) || {};
            } catch (err) {
                ctx.log.warn(`⚠️ boosting.json can't be read (${err.message}): idling is on for every account.`);
                ctx.events.add('config', 'boosting.json was damaged: idling is on for every account', { level: 'warn' });
            }
        }
        // rotation off by default: with 32 games or less there is nothing to take turns for
        globalRotation = saved.antiBanMode === true;
        accounts.clear();
        idling.clear();
        const duplicates = [];
        for (const raw of data.accounts) {
            if (!raw || typeof raw !== 'object' || !raw.username) {
                ctx.log.warn('⚠️ An entry of accounts.json has no username, ignored.');
                continue;
            }
            raw.username = String(raw.username);    // written by hand without quotes
            if (typeof raw.password === 'number') raw.password = String(raw.password);
            // twice the same account: both sessions kept kicking each other out (LogonSessionReplaced)
            if (accounts.has(keyOf(raw.username))) { duplicates.push(raw.username); continue; }
            const own = saved.accounts && Object.hasOwn(saved.accounts, raw.username) ? saved.accounts[raw.username] : undefined;
            idling.set(raw.username, typeof own === 'boolean' ? own : saved.boosting !== false);
            register(raw);
        }
        if (duplicates.length) {
            const text = `Duplicate accounts in accounts.json were ignored: ${duplicates.join(', ')}`;
            ctx.log.warn(`⚠️ ${text}`);
            startupNotices.push(`⚠️ ${text}`);
        }
    }

    function register(raw) {
        ctx.redact.add(raw.password);
        ctx.redact.add(raw.sharedSecret);
        const account = new Account(ctx, manager, raw);
        accounts.set(keyOf(raw.username), account);
        return account;
    }

    // ---------- Periodic checks ----------

    function probeAll() {
        const all = list();
        // spread the checks out so the Pi isn't overloaded
        const gap = Math.min(MAX_PROBE_GAP, ctx.timers.probeInterval / (all.length + 1));
        all.forEach((account, i) => {
            const timer = setTimeout(() => {
                probeTimers.delete(timer);
                account.probe().catch(err => ctx.log.error(`⚠️ probe (${account.username}): ${err.message}`));
            }, i * gap);
            timer.unref();
            probeTimers.add(timer);
        });
    }

    function watchdog() {
        if (ctx.shuttingDown) return;
        for (const account of list()) {
            try {
                account.watchdog();
            } catch (err) {
                ctx.log.error(`❌ Watchdog (${account.username}): ${err.stack || err.message}`);
            }
        }
        // reconnecting is silent, so without this an account could be offline for hours unnoticed
        const offline = list().filter(a => a.needsOfflineAlert());
        if (!offline.length) return;
        for (const a of offline) {
            a.offlineAlerted = true;
            ctx.events.add('disconnect', 'Offline for too long, still trying to reconnect', { account: a.username, level: 'error' });
        }
        ctx.notify('offline', `⚠️ Offline for more than ${Math.round(manager.offlineAlertAfter() / MIN)} min: ${offline.map(a => a.username).join(', ')}.\n` +
            'The bot keeps trying to reconnect and will tell you when it is back.');
    }

    function start() {
        if (started) return;
        started = true;
        saveState();
        for (const account of list()) queue.add(account);
        intervals = [setInterval(probeAll, ctx.timers.probeInterval), setInterval(watchdog, ctx.timers.watchdogInterval)];
        for (const timer of intervals) timer.unref();
        for (const text of startupNotices.splice(0)) ctx.notify('system', text);
    }

    async function shutdown() {
        queue.stop();
        for (const timer of intervals) clearInterval(timer);
        for (const timer of probeTimers) clearTimeout(timer);
        const wait = Math.min(1500, ctx.timers.shutdownGrace / 2);
        await Promise.all(list().map(a => a.shutdown(wait)));
    }

    // ---------- Changes made by the owner ----------

    function need(target) {
        const account = typeof target === 'string' ? get(target) : target;
        if (!account || account.removed) throw userError('Account not found.');
        return account;
    }

    function resolve(arg) {
        if (typeof arg !== 'string' || !arg) return null;
        if (RESERVED.includes(arg.toLowerCase())) return list();
        const account = get(arg);
        return account ? [account] : null;
    }

    // Steam allows spaces inside a password; a line break only comes from a bad paste
    function checkPassword(password) {
        if (typeof password !== 'string' || !password.trim() || /[\r\n]/.test(password)) throw userError('The password can\'t be empty or contain line breaks.');
    }

    function add({ username, password, sharedSecret } = {}) {
        if (!username || !password) throw userError('A username and a password are needed.');
        checkPassword(password);
        if (typeof username !== 'string' || /[\s\x00-\x1f/\\]/.test(username) || username.length > 64) throw userError('That is not a valid Steam username.');
        if (get(username)) throw userError(`Account ${username} already exists.`);
        if (RESERVED.includes(username.toLowerCase())) throw userError('That name is reserved for commands (/start all, ...).');
        // the session files would be shared and each account would log in as the other
        if (list().some(a => tokens.fileOf(a.username).toLowerCase() === tokens.fileOf(username).toLowerCase())) throw userError(`The name ${username} is too similar to another account.`);
        if (sharedSecret && !isValidSecret(sharedSecret)) throw userError(`${BAD_SECRET} You can leave it out.`);
        const raw = { username, password, games: [] };
        if (sharedSecret) raw.sharedSecret = sharedSecret;
        data.accounts.push(raw);
        idling.set(username, true);
        const account = register(raw);
        saveConfig();
        saveState();
        ctx.log(`➕ Account added: ${username}`);
        ctx.events.add('config', 'Account added', { account: username });
        if (started) queue.add(account);
        return account;
    }

    function remove(name) {
        const account = need(name);
        const { username } = account;
        account.remove();
        accounts.delete(keyOf(username));
        tokens.remove(username);
        ctx.redact.remove(account.raw.password);
        ctx.redact.remove(account.raw.sharedSecret);
        // duplicates included: one left in the file would come back to life on the next start
        data.accounts = data.accounts.filter(a => !a || !a.username || keyOf(a.username) !== keyOf(username));
        idling.delete(username);
        saveConfig();
        saveState();
        ctx.log(`🗑️ Account removed: ${username}`);
        ctx.events.add('config', 'Account removed', { account: username });
        try {
            if (ctx.stats && ctx.stats.forget) ctx.stats.forget(username);
        } catch (err) {
            ctx.log.warn(`⚠️ Statistics of ${username} not deleted: ${err.message}`);
        }
    }

    function setPassword(name, password) {
        const account = need(name);
        checkPassword(password);
        ctx.redact.add(password);
        ctx.redact.remove(account.raw.password);
        account.raw.password = password;
        saveConfig();
        ctx.events.add('config', 'Password changed', { account: account.username });
        // it may be resting for hours because of the old password
        if (!account.connected && started) account.restart();
    }

    function setSecret(name, secret) {
        const account = need(name);
        if (secret !== null && !isValidSecret(secret)) throw userError(BAD_SECRET);
        if (secret) ctx.redact.add(secret);
        ctx.redact.remove(account.raw.sharedSecret);
        if (secret) account.raw.sharedSecret = secret; else delete account.raw.sharedSecret;
        saveConfig();
        ctx.events.add('config', secret ? 'Shared secret saved' : 'Shared secret removed', { account: account.username });
        account.secretChanged();
    }

    function setIdling(targets, on) {
        for (const account of targets) {
            idling.set(need(account).username, on);
            account.apply(on);
            ctx.events.add('idle', on ? 'Idling started' : 'Idling stopped', { account: account.username });
        }
        saveState();
    }

    /** One at a time, so that the others keep idling until it is their turn. */
    function restart(targets) {
        targets.forEach((account, i) => {
            clearTimeout(account.restartTimer);
            const go = () => { if (!ctx.shuttingDown && get(account.username) === account) account.restart(); };
            if (i === 0) go(); else account.restartTimer = setTimeout(go, i * ctx.timers.loginGap);
        });
    }

    function setPersona(targets, persona) {
        const wanted = String(persona).toLowerCase();
        if (!Object.hasOwn(PERSONAS, wanted)) throw userError(`Use one of: ${Object.keys(PERSONAS).join(', ')}.`);
        for (const account of targets) {
            need(account).raw.persona = wanted;
            account.sendPersona();
        }
        saveConfig();
    }

    function setTitle(targets, text) {
        const title = text === null || text === undefined ? '' : [...games.sanitizeTitle(String(text))].slice(0, games.MAX_TITLE).join('');
        for (const account of targets) {
            if (title) need(account).raw.customTitle = title; else delete need(account).raw.customTitle;
            account.apply();
        }
        saveConfig();
    }

    function setKick(targets, value) {
        for (const account of targets) {
            need(account).raw.kickOtherSessions = value === undefined ? !account.raw.kickOtherSessions : !!value;
            account.apply();
        }
        saveConfig();
    }

    function checkIds(ids) {
        const unique = [...new Set([].concat(ids).map(Number))];
        if (!unique.length || !unique.every(games.isAppId)) throw userError('A game ID is a number, like 730. It is in the address of the game on the Steam store.');
        return unique;
    }

    function addGames(target, ids) {
        const account = need(target);
        const max = ctx.limits.gamesPerAccount;
        const current = account.games;
        const done = [], skipped = [];
        for (const id of checkIds(ids)) {
            if (current.includes(id)) skipped.push({ id, reason: 'already added' });
            else if (current.length >= max) skipped.push({ id, reason: `max. ${max} games` });
            else { current.push(id); done.push(id); }
        }
        if (done.length) {
            account.raw.games = current;
            saveConfig();
            account.apply();
            // the names and what is missing from the library, in the background
            ctx.library.fetchOwned(account).catch(err => ctx.log.warn(`⚠️ Game names (${account.username}): ${err.message}`));
        }
        return { done, skipped };
    }

    function removeGames(target, ids) {
        const account = need(target);
        const current = account.games;
        const done = [], skipped = [];
        for (const id of checkIds(ids)) (current.includes(id) ? done : skipped).push(id);
        if (done.length) {
            account.raw.games = current.filter(id => !done.includes(id));
            for (const id of done) writePriority(account, id, 'normal');
            saveConfig();
            account.apply();
        }
        return { done, skipped: skipped.map(id => ({ id, reason: 'not in list' })) };
    }

    // "normal" is not written, so accounts.json only grows with what the owner changed
    function writePriority(account, id, level) {
        const saved = account.raw.priorities;
        const priorities = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : {};
        if (level === 'normal') delete priorities[id]; else priorities[id] = level;
        if (Object.keys(priorities).length) account.raw.priorities = priorities; else delete account.raw.priorities;
    }

    function setPriority(target, gameId, level) {
        const account = need(target);
        const [id] = checkIds(gameId);
        const wanted = String(level).toLowerCase();
        if (!games.LEVELS.includes(wanted)) throw userError(`Use one of: ${games.LEVELS.join(', ')}.`);
        if (!account.games.includes(id)) throw userError(`${ctx.library.label(id)} is not in the list of ${account.username}.`);
        writePriority(account, id, wanted);
        saveConfig();
        account.apply();
    }

    function setRotation(targets, hours) {
        const value = hours === null ? null : Number(hours);
        if (value !== null && (!games.isRotationHours(value) || (value > 0 && value < 1))) throw userError('Use a number of hours from 1 to 168, or 0 to turn the rotation off.');
        for (const account of targets) {
            if (value === null) delete need(account).raw.rotationHours; else need(account).raw.rotationHours = value;
            account.apply();
        }
        saveConfig();
    }

    function setGlobalRotation(on) {
        globalRotation = !!on;
        saveState();
        ctx.events.add('config', `Game rotation ${globalRotation ? 'on' : 'off'}`);
        for (const account of list()) account.apply();
    }

    async function claim(account, ids) {
        const { client } = account;
        if (!account.connected || !client) throw new Error('offline');
        const answer = await withTimeout(client.requestFreeLicense(ids), CLAIM_TIME, 'no response from Steam');
        return ((answer && answer.grantedAppIds) || []).filter(id => ids.includes(id));
    }

    /**
     * Fills the free game slots of an account: first games it already owns (most played first),
     * then free-to-play games. Never removes a game, and only adds free games Steam confirmed:
     * hours don't count in a game without a licence.
     * unconfirmed: free games left out because Steam neither granted them nor showed a licence.
     */
    async function fillGames(target) {
        const account = need(target);
        const result = { added: [], claimed: [], unconfirmed: [], maxGames: account.maxSlots };
        if (!account.connected || !account.client || !account.client.steamID) throw userError('offline');
        if (account.games.length >= result.maxGames) return result;

        const owned = await ctx.library.ownedApps(account);
        const ownedIds = new Set(owned.map(a => a.appid));
        const candidates = owned.filter(a => !account.games.includes(a.appid))
            .sort((x, y) => (y.playtime_forever || 0) - (x.playtime_forever || 0)).map(a => a.appid);
        // only the names that can be used: a big library would stay in memory
        const names = new Map(owned.map(a => [a.appid, a.name]));
        for (const id of candidates.slice(0, result.maxGames)) ctx.library.setName(id, names.get(id));

        const room = () => result.maxGames - account.games.length - candidates.length;
        let missing = [...ctx.library.FREE_NAMES.keys()].filter(id => !ownedIds.has(id) && !account.games.includes(id));
        if (room() > 0 && missing.length) {
            // Steam leaves unplayed free games out of the owned list: look for them in the licences first
            try {
                const { held } = await ctx.library.licensedApps(account, missing);
                candidates.push(...missing.filter(id => held.has(id)));
                missing = missing.filter(id => !held.has(id));
            } catch (err) {
                ctx.log.warn(`⚠️ licence list (${account.username}): ${err.message}`);
            }
            // only as many as there is room for: the owner's library shouldn't fill up with games nobody asked for
            let left = missing;
            while (room() > 0 && left.length) {
                const batch = left.slice(0, Math.max(room(), CLAIM_BATCH));
                left = left.slice(batch.length);
                try {
                    const answer = await claim(account, batch);
                    result.claimed.push(...answer);
                    candidates.push(...answer);
                } catch (err) {
                    ctx.log.warn(`⚠️ free licences (${account.username}): ${err.message}`);
                    break;
                }
            }
            if (room() > 0) result.unconfirmed = missing.filter(id => !result.claimed.includes(id));
        }

        need(account);      // it may have been removed while Steam answered
        const current = account.games;      // read again: the owner may have changed it meanwhile
        for (const id of candidates) {
            if (current.length >= account.maxSlots) break;
            if (current.includes(id)) continue;
            current.push(id);
            result.added.push(id);
        }
        if (result.added.length) {
            account.raw.games = current;
            saveConfig();
            account.apply();
        }
        return result;
    }

    Object.assign(manager, {
        load, start, shutdown, list, get, resolve, add, remove, setPassword, setSecret,
        startIdling: targets => setIdling(targets, true),
        stopIdling: targets => setIdling(targets, false),
        restart, setPersona, setTitle, setKick, addGames, removeGames, setPriority, setRotation, setGlobalRotation, fillGames,
        submitCode: (target, code) => need(target).submitCode(code)
    });
    return manager;
}

module.exports = { createAccountManager, isValidSecret };
