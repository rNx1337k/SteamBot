'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');
const TelegramBot = require('node-telegram-bot-api');

const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const BOOSTING_FILE = path.join(__dirname, 'boosting.json');
const DATA_DIR = path.join(__dirname, 'data');
const TOKENS_DIR = path.join(DATA_DIR, 'tokens');
const MAX_GAMES = 32;
const ROTATION_INTERVAL = 2 * 60 * 60 * 1000;
const LOGIN_STAGGER = 15000;
const PROBE_INTERVAL = 3 * 60 * 1000;     // active connection check
const PROBE_TIMEOUT = 45 * 1000;
const PROBE_MAX_FAILS = 2;                // failures in a row before recreating the session
const GAMES_REFRESH = 60 * 60 * 1000;     // resend the games every hour
const NOTIFY_COOLDOWN = 60 * 60 * 1000;   // don't repeat the same error on Telegram
const GUARD_TIMEOUT = 15 * 60 * 1000;     // unanswered Steam Guard code request expires
const GUARD_RETRY = 60 * 60 * 1000;       // retry after a code request expires
const WATCHDOG_INTERVAL = 5 * 60 * 1000;
const OFFLINE_ALERT = 30 * 60 * 1000;     // tell the owner when an account is offline this long
const SEND_RETRIES = [5000, 15000, 45000, 120000]; // waits between attempts to send a Telegram message
const REFUSE_COOLDOWN = 60 * 60 * 1000;   // answer each unauthorized chat at most once an hour
const MAX_WRONG_CODES = 3;                // wrong automatic 2FA codes in a row before giving up
const E = SteamUser.EResult;
const PERSONAS = {
    online: SteamUser.EPersonaState.Online,
    away: SteamUser.EPersonaState.Away,
    busy: SteamUser.EPersonaState.Busy,
    snooze: SteamUser.EPersonaState.Snooze,
    invisible: SteamUser.EPersonaState.Invisible,
    offline: SteamUser.EPersonaState.Offline
};

fs.mkdirSync(TOKENS_DIR, { recursive: true });

function log(msg) {
    console.log(`[${new Date().toISOString()}] ${msg}`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Make sure the rename is persisted on the SD card (not supported on Windows, ignored there)
function fsyncDir(dir) {
    try {
        const fd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch {}
}

// Atomic write (tmp + fsync + rename) so files never get corrupted on the SD card.
// Mode 600: accounts.json holds passwords and must not be readable by other users.
function writeJsonAtomic(file, data) {
    const tmp = file + '.tmp';
    try { fs.unlinkSync(tmp); } catch {}
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
        fs.writeSync(fd, JSON.stringify(data, null, 2));
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    fsyncDir(path.dirname(file));
}

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
        if (fallback !== undefined) return fallback;
        throw err;
    }
}

// ---------- Configuration ----------
const TELEGRAM_TOKEN = (process.env.TELEGRAM_TOKEN || '').trim();
const AUTHORIZED_USERS = (process.env.AUTHORIZED_USERS || '')
    .split(',').map(id => parseInt(id.trim(), 10)).filter(Number.isFinite);

if (!TELEGRAM_TOKEN || !AUTHORIZED_USERS.length) {
    log('❌ TELEGRAM_TOKEN or AUTHORIZED_USERS missing from .env');
    process.exit(78); // systemd does not restart on this code (configuration error)
}

let config;
try {
    config = readJson(ACCOUNTS_FILE);
    if (!Array.isArray(config.accounts)) throw new Error('missing the "accounts" list');
} catch (err) {
    log(`❌ Error reading accounts.json: ${err.message}`);
    process.exit(78);
}
// Fix files left with open permissions by older versions
for (const f of [ACCOUNTS_FILE, path.join(__dirname, '.env')]) {
    try { fs.chmodSync(f, 0o600); } catch {}
}

// Duplicate accounts kept kicking each other out (LogonSessionReplaced)
const duplicateAccounts = [];
{
    const seen = new Set();
    for (const acc of config.accounts) {
        if (!acc || !acc.username) continue;
        const key = acc.username.toLowerCase();
        if (seen.has(key)) duplicateAccounts.push(acc.username);
        seen.add(key);
    }
}

const saved = readJson(BOOSTING_FILE, {});
const state = {
    // anti-ban off by default: Steam doesn't ban for idling, the rotation only wasted minutes
    antiBanMode: saved.antiBanMode === true,
    accounts: {}
};
const seenAccounts = new Set();
for (const acc of config.accounts) {
    if (!acc || !acc.username || seenAccounts.has(acc.username.toLowerCase())) continue;
    seenAccounts.add(acc.username.toLowerCase());
    const perAccount = saved.accounts && saved.accounts[acc.username];
    state.accounts[acc.username] = typeof perAccount === 'boolean' ? perAccount : saved.boosting !== false;
}

function saveState() {
    try {
        writeJsonAtomic(BOOSTING_FILE, {
            boosting: Object.values(state.accounts).some(Boolean),
            antiBanMode: state.antiBanMode,
            accounts: state.accounts
        });
    } catch (err) {
        log(`⚠️ Error saving boosting.json: ${err.message}`);
    }
}

function saveConfig() {
    try {
        writeJsonAtomic(ACCOUNTS_FILE, config);
    } catch (err) {
        log(`⚠️ Error saving accounts.json: ${err.message}`);
        // the reply to the command says it worked: warn that a restart would undo it
        notify(`⚠️ Could not save accounts.json (${err.code || err.message}). The last change will be lost when the bot restarts. Is the SD card full?`);
    }
}

// ---------- Refresh tokens (avoid password logins on every restart) ----------
const tokenFile = username => path.join(TOKENS_DIR, username.replace(/[^a-zA-Z0-9._-]/g, '_') + '.token');

// A refresh token is a JWT (xxx.yyy.zzz); used to detect empty/corrupted files
const isValidToken = t => typeof t === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(t);

function readTokenFile(file) {
    try {
        const t = fs.readFileSync(file, 'utf8').trim();
        return isValidToken(t) ? t : null;
    } catch { return null; }
}

// If the main file gets corrupted (e.g. power loss mid-write), use the backup
function readToken(username) {
    const file = tokenFile(username);
    return readTokenFile(file) || readTokenFile(file + '.bak');
}

// Atomic write + backup: a restart should never require a new Steam Guard code
function saveToken(username, token) {
    if (!isValidToken(token)) return;
    const file = tokenFile(username);
    const tmp = file + '.tmp';
    try {
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
            fs.writeSync(fd, token);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        if (readTokenFile(file)) fs.copyFileSync(file, file + '.bak');
        fs.renameSync(tmp, file);
        fsyncDir(TOKENS_DIR);
    } catch (err) {
        log(`⚠️ Error saving token: ${err.message}`);
    }
}

function deleteToken(username) {
    const file = tokenFile(username);
    for (const f of [file, file + '.bak']) {
        try { fs.unlinkSync(f); } catch {}
    }
}

// ---------- Telegram ----------
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: { interval: 1000, params: { timeout: 50 } } });
let lastPollingErrorLog = 0;

bot.on('polling_error', err => {
    if (Date.now() - lastPollingErrorLog > 60000) {
        lastPollingErrorLog = Date.now();
        log(`⚠️ Telegram polling: ${err.code || ''} ${err.message}`);
    }
});
bot.on('error', err => log(`⚠️ Telegram: ${err.message}`));

// Telegram allows at most 4096 characters per message: split by lines
function splitMessage(text, max = 4000) {
    const parts = [];
    let cur = '';
    for (const line of text.split('\n')) {
        const l = line.length > max ? line.slice(0, max) : line;
        if (cur && cur.length + 1 + l.length > max) { parts.push(cur); cur = l; }
        else cur = cur ? `${cur}\n${l}` : l;
    }
    if (cur) parts.push(cur);
    return parts;
}

// ---------- Local chat (home dashboard) ----------
// The last messages with the owner, so a dashboard on the home network can show
// the conversation. Secrets typed in commands are masked before they are kept.
const CHAT_FILE = path.join(DATA_DIR, 'chat.json');
const CHAT_MAX = 40;
let chatTimer = null;
// cutting a long message can split an emoji in half: drop the half left over
const wellFormed = t => String(t).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
let chatLog = [];
try { chatLog = JSON.parse(fs.readFileSync(CHAT_FILE, 'utf8')).messages || []; } catch {}
if (chatLog.some(m => m && typeof m.text === 'string' && wellFormed(m.text) !== m.text)) {
    chatLog = chatLog.map(m => ({ ...m, text: wellFormed(m.text || '') }));
    try { fs.writeFileSync(CHAT_FILE, JSON.stringify({ messages: chatLog })); } catch {}
}

function maskSecrets(text) {
    const parts = String(text).trim().split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase().replace(/@\w+$/, '');
    if (cmd === '/addaccount' && parts.length > 2) return [parts[0], parts[1], ...parts.slice(2).map(() => '••••')].join(' ');
    if (cmd === '/secret' && parts.length > 2 && parts[2].toLowerCase() !== 'off') return [parts[0], parts[1], '••••'].join(' ');
    return String(text);
}

function logChat(from, text, via) {
    chatLog.push({ t: Date.now(), from, via, text: wellFormed(String(text).slice(0, 1500)) });
    if (chatLog.length > CHAT_MAX) chatLog = chatLog.slice(-CHAT_MAX);
    if (chatTimer) return;
    chatTimer = setTimeout(() => {
        chatTimer = null;
        try {
            const tmp = CHAT_FILE + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({ messages: chatLog }));
            fs.renameSync(tmp, CHAT_FILE);
        } catch (err) {
            log(`⚠️ chat file: ${err.message}`);
        }
    }, 500);
    chatTimer.unref();
}

// How long to wait before sending again, or null when trying again can't help (blocked chat, bad request)
function sendRetryDelay(err, attempt) {
    if (shuttingDown || attempt >= SEND_RETRIES.length) return null;
    const status = err.response && err.response.statusCode;
    if (status === 429) {
        const body = err.response.body;
        const wait = Number(body && body.parameters && body.parameters.retry_after) || 0;
        return Math.min(Math.max(wait * 1000, SEND_RETRIES[attempt]), 5 * 60 * 1000);
    }
    return !status || status >= 500 ? SEND_RETRIES[attempt] : null;
}

// Tries again when the network or Telegram fails: right after a reboot the Wi-Fi is often
// not up yet, and the message would be lost
async function send(chatId, text) {
    if (chatId === AUTHORIZED_USERS[0]) logChat('bot', text);
    for (const part of splitMessage(String(text))) {
        for (let attempt = 0; ; attempt++) {
            try {
                await bot.sendMessage(chatId, part);
                break;
            } catch (err) {
                const delay = sendRetryDelay(err, attempt);
                if (delay === null) {
                    log(`⚠️ Failed to send Telegram message: ${err.message}`);
                    return;
                }
                await sleep(delay);
            }
        }
    }
}

function notify(text) {
    for (const id of AUTHORIZED_USERS) send(id, text);
}

// ---------- Steam ----------
const entries = new Map(); // username -> entry
let shuttingDown = false;

function getTimeOffset() {
    return Promise.race([
        new Promise(resolve => SteamTotp.getTimeOffset((err, offset) => resolve(err ? 0 : offset))),
        sleep(10000).then(() => 0)
    ]);
}

function sanitizeGames(games) {
    return [...new Set((games || []).map(Number).filter(id => Number.isInteger(id) && id > 0))].slice(0, MAX_GAMES);
}

// Game names (filled in from each account's library)
const gameNames = new Map();

function gameLabel(id) {
    const name = gameNames.get(Number(id));
    return name ? `${name} (${id})` : String(id);
}

function fmtGames(ids) {
    return ids.map(id => (typeof id === 'number' ? gameLabel(id) : `"${id}"`)).join(', ');
}

// Ask Steam for the account's games: returns the name and minutes played of each
async function fetchOwned(entry) {
    const games = sanitizeGames(entry.account.games);
    if (!entry.connected || !entry.client.steamID || !games.length) return null;
    const res = await Promise.race([
        entry.client.getUserOwnedApps(entry.client.steamID, {
            filterAppids: games, includePlayedFreeGames: true, includeFreeSub: true, includeAppInfo: true
        }),
        sleep(20000).then(() => { throw new Error('no response from Steam'); })
    ]);
    const owned = new Map();
    for (const app of (res && res.apps) || []) {
        if (app.name) gameNames.set(app.appid, app.name);
        owned.set(app.appid, app);
    }
    return { games, owned };
}

// Custom title ("non-Steam" game) + games, 32 at most in total
function gamesList(account) {
    const games = sanitizeGames(account.games);
    const title = typeof account.customTitle === 'string' ? account.customTitle.trim() : '';
    return (title ? [title, ...games] : games).slice(0, MAX_GAMES);
}

function safeGamesPlayed(entry, games) {
    try {
        entry.client.gamesPlayed(games, !!entry.account.kickOtherSessions && games.length > 0);
        entry.lastGamesSent = Date.now();
    } catch (err) {
        log(`⚠️ gamesPlayed (${entry.account.username}): ${err.message}`);
    }
}

function stopRotation(entry) {
    clearTimeout(entry.rotationTimer);
    entry.rotationTimer = null;
}

function applyGames(entry, announce = false) {
    stopRotation(entry);
    entry.paused = false;
    if (!entry.connected) return;

    const { username } = entry.account;
    const games = gamesList(entry.account);
    if (!state.accounts[username] || !games.length) {
        safeGamesPlayed(entry, []);
        return;
    }

    safeGamesPlayed(entry, games);
    log(`🎮 ${username} idling: ${fmtGames(games)}`);
    if (announce || !entry.announced) {
        entry.announced = true;
        notify(`🎮 ${username} is idling: ${fmtGames(games)}`);
    }

    if (state.antiBanMode) scheduleRotation(entry);
}

// Anti-ban: every ~2h pause for 1-3 min and resume with the games in a different order
function scheduleRotation(entry) {
    const jitter = Math.floor(Math.random() * 20 * 60 * 1000);
    entry.rotationTimer = setTimeout(() => {
        if (!entry.connected || !state.antiBanMode || !state.accounts[entry.account.username]) return;
        entry.paused = true;
        safeGamesPlayed(entry, []);
        const pause = 60000 + Math.floor(Math.random() * 120000);
        entry.rotationTimer = setTimeout(() => {
            const games = sanitizeGames(entry.account.games);
            if (games.length > 1) {
                const shift = Math.floor(Math.random() * games.length);
                entry.account.games = games.slice(shift).concat(games.slice(0, shift));
            }
            applyGames(entry);
        }, pause);
    }, ROTATION_INTERVAL + jitter);
}

function setPersona(entry) {
    const persona = PERSONAS[String(entry.account.persona || 'online').toLowerCase()];
    try {
        entry.client.setPersona(persona === undefined ? PERSONAS.online : persona);
    } catch (err) {
        log(`⚠️ setPersona (${entry.account.username}): ${err.message}`);
    }
}

// Notify on Telegram, but don't repeat the same error for the same account within 1h
function notifyError(entry, text) {
    const now = Date.now();
    if (entry.lastNotifyText === text && now - entry.lastNotifyAt < NOTIFY_COOLDOWN) return;
    entry.lastNotifyText = text;
    entry.lastNotifyAt = now;
    entry.offlineAlerted = true; // the owner already knows about this outage
    notify(text);
}

function scheduleRetry(entry, delay) {
    if (shuttingDown) return;
    clearTimeout(entry.retryTimer);
    log(`⏳ ${entry.account.username}: retrying in ${Math.round(delay / 1000)}s`);
    entry.retryTimer = setTimeout(() => {
        entry.retryTimer = null;
        doLogOn(entry);
    }, delay);
}

function doLogOn(entry) {
    if (shuttingDown || entry.connected || entry.loggingIn) return;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;

    const { username, password } = entry.account;
    const token = readToken(username);
    entry.usingToken = !!token;
    entry.loggingIn = true;
    entry.loginStartedAt = Date.now();
    log(`🔄 Logging in ${username}${token ? ' (refresh token)' : ''}...`);

    try {
        entry.client.logOn(token ? { refreshToken: token } : { accountName: username, password });
    } catch (err) {
        entry.loggingIn = false;
        log(`⚠️ logOn (${username}): ${err.message}`);
        scheduleRetry(entry, 60000);
    }
}

const TOKEN_REJECTED = new Set([E.InvalidPassword, E.AccessDenied, E.Expired, E.Revoked, E.InvalidSignature].filter(v => v !== undefined));

function createClient(entry) {
    const { account } = entry;
    const { username } = account;
    const client = new SteamUser({ dataDirectory: DATA_DIR, autoRelogin: true, renewRefreshTokens: true });
    entry.client = client;

    client.on('refreshToken', token => {
        const hadToken = !!readToken(username);
        saveToken(username, token);
        log(`🔑 Session saved: ${username}`);
        if (!hadToken) notify(`🔑 Session for ${username} saved. Restarts will no longer ask for Steam Guard.`);
    });

    client.on('steamGuard', async (domain, callback, lastCodeWrong) => {
        try {
            if (entry.usingToken) log(`⚠️ ${username}: Steam asked for a code even with a saved session.`);
            if (!domain && account.sharedSecret) {
                if (lastCodeWrong) {
                    // a wrong shared secret generated a new code every 30s, forever, until Steam locked the account
                    if (++entry.wrongCodes >= MAX_WRONG_CODES) {
                        log(`🩺 ${username}: ${entry.wrongCodes} wrong 2FA codes in a row, stopping.`);
                        notify(`❌ ${username}: Steam rejected ${entry.wrongCodes} automatic codes in a row. ` +
                            `The shared secret is probably wrong — fix it with /secret ${username} <shared_secret>. ` +
                            `Retrying in ${GUARD_RETRY / 60000} min.`);
                        entry.wrongCodes = 0;
                        entry.offlineAlerted = true;
                        resetClient(entry, GUARD_RETRY);
                        return;
                    }
                    await sleep(30000);
                    if (entry.client !== client) return;
                }
                const offset = await getTimeOffset();
                callback(SteamTotp.generateAuthCode(account.sharedSecret, offset));
                return;
            }
            entry.pendingGuard = callback;
            entry.pendingGuardMobile = !domain;
            entry.pendingGuardAt = Date.now();
            notify(`🔐 Steam Guard code ${domain ? `(email ${domain})` : '(mobile app)'} needed for ${username}` +
                `${lastCodeWrong ? ' — the previous code was wrong' : ''}.\nReply with: /code ${username} <code>`);
        } catch (err) {
            log(`⚠️ steamGuard (${username}): ${err.message}`);
        }
    });

    client.on('loggedOn', () => {
        entry.loggingIn = false;
        entry.connected = true;
        entry.attempts = 0;
        entry.wrongCodes = 0;
        entry.probeFails = 0;
        entry.lastAlive = Date.now();
        entry.lastNotifyText = null;
        entry.pendingGuard = null;
        entry.blocked = false;
        const offlineFor = entry.offlineSince ? Date.now() - entry.offlineSince : 0;
        if (entry.offlineAlerted && offlineFor >= OFFLINE_ALERT) {
            notify(`✅ ${username} is back online (it was offline for ${Math.round(offlineFor / 60000)} min).`);
        }
        entry.offlineSince = 0;
        entry.offlineAlerted = false;
        log(`✅ Logged in: ${username}`);
        setPersona(entry);
        // fetch the game names before announcing (max. 20s; on failure, show only the IDs)
        fetchOwned(entry)
            .catch(err => log(`⚠️ Game names (${username}): ${err.message}`))
            .finally(() => { if (entry.client === client) applyGames(entry); });
    });

    client.on('disconnected', (eresult, msg) => {
        entry.connected = false;
        entry.offlineSince = entry.offlineSince || Date.now();
        stopRotation(entry);
        if (shuttingDown) return;
        // steam-user's autoRelogin handles reconnecting; the watchdog covers getting stuck
        entry.loggingIn = true;
        entry.loginStartedAt = Date.now();
        log(`🔌 ${username} disconnected (${msg || eresult}). Reconnecting automatically...`);
    });

    client.on('error', err => {
        entry.loggingIn = false;
        entry.connected = false;
        entry.offlineSince = entry.offlineSince || Date.now();
        stopRotation(entry);
        if (shuttingDown) return;

        const r = err.eresult;
        let delay;
        if (entry.usingToken && TOKEN_REJECTED.has(r)) {
            deleteToken(username);
            delay = 5000;
        } else if (r === E.InvalidPassword) {
            delay = 6 * 60 * 60 * 1000;
        } else if (r === E.LoggedInElsewhere) {
            // the owner is playing on another PC; resume as soon as they stop
            delay = account.kickOtherSessions ? 60 * 1000 : 5 * 60 * 1000;
        } else if (r === E.LogonSessionReplaced) {
            // someone (or another instance of this bot) logged in with the same account
            delay = 2 * 60 * 1000;
        } else if (r === E.RateLimitExceeded || r === E.AccountLoginDeniedThrottle) {
            delay = 45 * 60 * 1000;
        } else if (r === E.AccountDisabled || r === E.AccountLockedDown) {
            delay = 12 * 60 * 60 * 1000;
        } else {
            // network errors / Steam maintenance: 30s, 1m, 2m, 4m, 8m, max. 10m
            delay = Math.min(30000 * 2 ** entry.attempts, 10 * 60 * 1000);
            entry.attempts++;
        }

        log(`❌ Error (${username}): ${err.message}`);
        notifyError(entry, `❌ Error (${username}): ${err.message}\nRetrying in ${Math.round(delay / 60000) || 1} min.`);
        scheduleRetry(entry, delay);
    });

    client.on('playingState', blocked => {
        if (blocked && !entry.blocked) {
            entry.blocked = true;
            log(`⏸️ ${username} is playing on another device.`);
        } else if (!blocked && entry.blocked) {
            entry.blocked = false;
            log(`▶️ ${username} is free again, resuming.`);
            setTimeout(() => applyGames(entry), 5000);
        }
    });

    return client;
}

// Shut down the current client for good (used when recreating the client or removing the account)
function disposeClient(entry) {
    const old = entry.client;
    old.removeAllListeners();
    old.on('error', () => {});
    // Make sure the old client never reconnects on its own (otherwise both sessions
    // kick each other out with LogonSessionReplaced)
    old.options.autoRelogin = false;
    old.logOn = () => {};
    old.on('loggedOn', () => { try { old.logOff(); } catch {} });
    try { old._resetExponentialBackoff('logOn'); } catch {}
    try { old.logOff(); } catch {}
    setTimeout(() => { try { old._disconnect(true); } catch {} }, 5000);
    stopRotation(entry);
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    entry.connected = false;
    entry.offlineSince = entry.offlineSince || Date.now();
    entry.loggingIn = false;
    entry.pendingGuard = null;
}

// Drop the current client and create a new one (recovery from stuck states)
function resetClient(entry, delay = 5000) {
    disposeClient(entry);
    createClient(entry);
    scheduleRetry(entry, delay);
}

function addEntry(account, loginDelay) {
    const entry = {
        account, client: null, connected: false, loggingIn: false, loginStartedAt: 0,
        retryTimer: null, rotationTimer: null, attempts: 0, wrongCodes: 0, blocked: false,
        pendingGuard: null, pendingGuardMobile: false, pendingGuardAt: 0,
        usingToken: false, announced: false, paused: false,
        probing: false, probeFails: 0, lastAlive: 0, lastGamesSent: 0,
        lastNotifyText: null, lastNotifyAt: 0, offlineSince: Date.now(), offlineAlerted: false
    };
    createClient(entry);
    entries.set(account.username, entry);
    setTimeout(() => doLogOn(entry), loginDelay);
    return entry;
}

// ---------- Updates (git) ----------
const VERSION_FILE = path.join(DATA_DIR, 'version');
const VERSION = `v${readJson(path.join(__dirname, 'package.json'), {}).version || '0.0.0'}`;

function gitVersion() {
    try {
        return execFileSync('git', ['log', '-1', '--format=%h %s'], { cwd: __dirname, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch { return null; }
}

let updating = false;
function runUpdate(chatId) {
    if (updating) { send(chatId, 'ℹ️ An update is already running.'); return; }
    updating = true;
    send(chatId, '🔄 Checking for updates...');
    execFile('bash', [path.join(__dirname, 'update.sh')], { cwd: __dirname, timeout: 20 * 60 * 1000 }, (err, stdout, stderr) => {
        updating = false;
        const out = `${stdout}${stderr}`.trim().split('\n').slice(-8).join('\n');
        const code = err ? err.code : 0;
        if (code === 10) { send(chatId, out); return; }
        if (code !== 0) { send(chatId, `❌ Update failed (the bot stays on the current version):\n${out}`); return; }
        log(`🆕 ${out}`);
        send(chatId, `🆕 ${out}\n♻️ Restarting the bot (back in ~30 s)...`)
            .finally(() => shutdown('update'));
    });
}

const isValidSecret = s =>typeof s === 'string' && Buffer.from(s, 'base64').length === 20;

// ---------- Telegram commands ----------
function findEntry(username) {
    if (!username) return null;
    const u = username.toLowerCase();
    for (const [name, entry] of entries) if (name.toLowerCase() === u) return entry;
    return null;
}

function targets(arg) {
    if (!arg) return null;
    if (['all', 'todas', 'todos'].includes(arg.toLowerCase())) return [...entries.values()];
    const e = findEntry(arg);
    return e ? [e] : null;
}

// Free-to-play games the bot can add to a library on its own (a free Steam licence)
const FREE_NAMES = new Map([
    [440, "Team Fortress 2"],
    [570, "Dota 2"],
    [730, "Counter-Strike 2"],
    [1172470, "Apex Legends"],
    [230410, "Warframe"],
    [236390, "War Thunder"],
    [444090, "Paladins"],
    [386360, "SMITE"],
    [578080, "PUBG: BATTLEGROUNDS"],
    [1085660, "Destiny 2"],
    [238960, "Path of Exile"],
    [291550, "Brawlhalla"],
    [552990, "World of Warships"],
    [1599340, "Lost Ark"],
    [2357570, "Overwatch 2"],
    [1203220, "NARAKA: BLADEPOINT"],
    [1665460, "eFootball"],
    [304050, "Trove"],
    [1240440, "Halo Infinite"],
    [2073850, "THE FINALS"],
    [1938090, "Call of Duty"],
    [1407200, "World of Tanks"],
    [2139460, "Once Human"],
    [1286830, "STAR WARS: The Old Republic"],
    [813820, "Realm Royale Reforged"],
    [1449850, "Yu-Gi-Oh! Master Duel"],
    [1097150, "Fall Guys"],
    [2507950, "Delta Force"],
    [438100, "VRChat"],
    [1222670, "The Sims 4"]
]);
const FREE_GAMES = [...FREE_NAMES.keys()];
FREE_NAMES.forEach((n, id) => { if (!gameNames.has(id)) gameNames.set(id, n); });

async function ownedApps(entry) {
    const res = await Promise.race([
        entry.client.getUserOwnedApps(entry.client.steamID, { includePlayedFreeGames: true, includeFreeSub: true, includeAppInfo: true }),
        sleep(30000).then(() => { throw new Error('no response from Steam'); })
    ]);
    return (res && res.apps) || [];
}

// Fills the free game slots of an account: first games it already owns (most played first),
// then free-to-play games it gets a free licence for. Never removes a game.
async function fillGames(entry) {
    if (!entry.connected || !entry.client.steamID) throw new Error('offline');
    const acc = entry.account;
    acc.games = sanitizeGames(acc.games);
    const hasTitle = typeof acc.customTitle === 'string' && acc.customTitle.trim() !== '';
    const maxGames = MAX_GAMES - (hasTitle ? 1 : 0);
    if (acc.games.length >= maxGames) return { added: [], claimed: [], maxGames };
    const owned = await ownedApps(entry);
    const ownedIds = new Set(owned.map(a => a.appid));
    const missing = acc.games.length + owned.filter(a => !acc.games.includes(a.appid)).length;
    // Steam leaves unplayed free-to-play games out of the owned list, so the
    // free games it accepts are added by ID, even when they were claimed before
    let claimed = [], free = [];
    const toClaim = FREE_GAMES.filter(id => !ownedIds.has(id) && !acc.games.includes(id));
    if (missing < maxGames && toClaim.length) {
        try {
            const r = await Promise.race([entry.client.requestFreeLicense(toClaim), sleep(30000).then(() => { throw new Error('no response from Steam'); })]);
            claimed = ((r && r.grantedAppIds) || []).filter(id => toClaim.includes(id));
            // nothing new granted: the account already holds these licences
            free = claimed.length ? claimed : toClaim;
        } catch (err) {
            log(`⚠️ free licences (${acc.username}): ${err.message}`);
        }
    }
    const added = [];
    const candidates = owned.filter(a => !acc.games.includes(a.appid))
        .sort((x, y) => (y.playtime_forever || 0) - (x.playtime_forever || 0))
        .concat(free.filter(id => !ownedIds.has(id)).map(id => ({ appid: id })));
    for (const app of candidates) {
        if (acc.games.length >= maxGames) break;
        if (acc.games.includes(app.appid)) continue;
        acc.games.push(app.appid);
        added.push(app.appid);
        if (app.name) gameNames.set(app.appid, app.name);
    }
    if (added.length) {
        saveConfig();
        applyGames(entry);
    }
    return { added, claimed, maxGames };
}

const HELP = `💡 Available commands:
/antiban - Toggle pauses and game rotation every ~2h.
/start <username|all> - Start idling.
/stop <username|all> - Stop idling.
/restart <username|all> - Force a new login.
/addaccount <username> <password> [shared_secret] - Add an account.
/removeaccount <username> confirm - Remove an account.
/addgame <username> <game_id> [game_id...] - Add games.
/removegame <username> <game_id> [game_id...] - Remove games.
/fillgames <username|all> - Fill every free slot (up to 32 games) with owned and free-to-play games.
/listgames - List the games on every account.
/hours [username|all] - Total hours on each game.
/status - Bot and account status.
/code <username> <code> - Send a Steam Guard code.
/secret <username> <shared_secret|off> - Automatic Steam Guard codes.
/persona <username|all> <online|away|busy|snooze|invisible|offline> - Profile status.
/title <username|all> <text|off> - Custom "playing: text" title.
/kick <username|all> - Toggle kicking other game sessions.
/update - Update the bot from GitHub.
/help - Show this list.`;

// Menu Telegram shows when typing "/"
const BOT_COMMANDS = [
    ['status', 'Bot and account status'],
    ['hours', 'Total hours on each game'],
    ['listgames', 'List the games on every account'],
    ['start', 'Start idling: /start <account|all>'],
    ['stop', 'Stop idling: /stop <account|all>'],
    ['restart', 'Force a new login: /restart <account|all>'],
    ['addaccount', 'Add an account: /addaccount <account> <password> [secret]'],
    ['removeaccount', 'Remove an account: /removeaccount <account> confirm'],
    ['addgame', 'Add games: /addgame <account> <id...>'],
    ['removegame', 'Remove games: /removegame <account> <id...>'],
    ['fillgames', 'Fill all 32 game slots: /fillgames <account|all>'],
    ['code', 'Steam Guard code: /code <account> <code>'],
    ['persona', 'Profile status: /persona <account|all> <state>'],
    ['title', 'Custom title: /title <account|all> <text|off>'],
    ['kick', 'Kick other sessions: /kick <account|all>'],
    ['secret', 'Shared secret: /secret <account> <secret|off>'],
    ['antiban', 'Toggle anti-ban mode (pauses and rotation)'],
    ['update', 'Update the bot from GitHub'],
    ['help', 'List all commands']
].map(([command, description]) => ({ command, description }));

async function sendHours(chatId, list) {
    const blocks = [];
    for (const e of list) {
        const name = e.account.username;
        if (!sanitizeGames(e.account.games).length) { blocks.push(`👤 ${name}: no games`); continue; }
        if (!e.connected) { blocks.push(`👤 ${name}: offline`); continue; }
        try {
            const res = await fetchOwned(e);
            if (!res) { blocks.push(`👤 ${name}: still connecting, try again shortly`); continue; }
            const { games, owned } = res;
            const lines = games.map(id => {
                const app = owned.get(id);
                // Steam leaves unplayed free-to-play games out of the list: they are 0 h, not missing
                if (!app && FREE_NAMES.has(id)) return `• ${gameLabel(id)}: 0.0 h`;
                if (!app) return `• ${gameLabel(id)}: ⚠️ not in library (hours don't count)`;
                return `• ${gameLabel(id)}: ${(app.playtime_forever / 60).toFixed(1)} h`;
            });
            blocks.push(`👤 ${name}:\n${lines.join('\n')}`);
        } catch (err) {
            blocks.push(`👤 ${name}: ❌ ${err.message}`);
        }
    }
    send(chatId, `⏱️ Hours:\n\n${blocks.join('\n\n')}`);
}

const refused = new Map(); // unauthorized chat -> last time it got an answer

function handleMessage(msg) {
    if (!msg || typeof msg.text !== 'string' || !msg.chat) return;
    const chatId = msg.chat.id;
    const fromId = msg.from && msg.from.id;

    if (!AUTHORIZED_USERS.includes(chatId) && !AUTHORIZED_USERS.includes(fromId)) {
        // the bot is public on Telegram: a stranger flooding it must not use up its message limit
        const now = Date.now();
        if (now - (refused.get(chatId) || 0) < REFUSE_COOLDOWN) return;
        if (refused.size >= 1000) refused.clear();
        refused.set(chatId, now);
        send(chatId, '⛔ You are not allowed to control this bot.');
        return;
    }

    const parts = msg.text.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase().replace(/@\w+$/, '');
    const args = parts.slice(1);
    if (chatId === AUTHORIZED_USERS[0] || msg.local) logChat('me', maskSecrets(msg.text), msg.local ? 'local' : 'telegram');
    // secrets never travel through the home dashboard
    if (msg.local && ['/addaccount', '/secret'].includes(cmd)) {
        send(chatId, `🔒 ${cmd} only works from Telegram, because it carries a password or a secret.`);
        return;
    }

    switch (cmd) {
        case '/antiban':
        case '/mod': {
            // /mod antiban is the old name, kept so existing habits still work
            const mode = cmd === '/antiban' ? 'antiban' : (args[0] || '').toLowerCase();
            if (mode === 'antiban') {
                state.antiBanMode = !state.antiBanMode;
                for (const e of entries.values()) applyGames(e);
                send(chatId, `🔄 Anti-ban mode ${state.antiBanMode ? 'enabled' : 'disabled'}.`);
            } else {
                send(chatId, '❌ Use: /antiban');
                return;
            }
            saveState();
            break;
        }
        case '/start':
        case '/stop': {
            if (!args[0]) { send(chatId, HELP); return; }
            const list = targets(args[0]);
            if (!list) { send(chatId, '❌ Account not found.'); return; }
            const on = cmd === '/start';
            for (const e of list) {
                state.accounts[e.account.username] = on;
                applyGames(e, on);
            }
            saveState();
            send(chatId, on ? `🚀 Idling started for ${args[0]}.` : `🛑 Idling stopped for ${args[0]}.`);
            break;
        }
        case '/restart': {
            const list = targets(args[0]);
            if (!list) { send(chatId, '❌ Use: /restart <username|all>'); return; }
            // only restart if the account still exists (it may have been removed in the meantime)
            list.forEach((e, i) => setTimeout(() => {
                if (entries.get(e.account.username) === e) resetClient(e);
            }, i * LOGIN_STAGGER));
            send(chatId, `🔁 Restarting login for ${list.length} account(s).`);
            break;
        }
        case '/addaccount': {
            // Delete the message right away so the password doesn't stay in the chat history
            bot.deleteMessage(chatId, msg.message_id).catch(() => {});
            const [username, password, secret] = args;
            if (!username || !password) {
                send(chatId, '❌ Use: /addaccount <username> <password> [shared_secret]');
                return;
            }
            if (findEntry(username)) { send(chatId, `❌ Account ${username} already exists.`); return; }
            if (['all', 'todas', 'todos'].includes(username.toLowerCase())) {
                send(chatId, '❌ That name is reserved for commands (/start all, ...).');
                return;
            }
            if (secret && !isValidSecret(secret)) {
                send(chatId, '❌ Invalid shared secret (it is the "shared_secret" field of the .maFile, 28 characters ending in "="). You can leave it out.');
                return;
            }
            const account = { username, password, games: [] };
            if (secret) account.sharedSecret = secret;
            config.accounts.push(account);
            saveConfig();
            state.accounts[username] = true;
            saveState();
            addEntry(account, 1000);
            send(chatId, `✅ Account ${username} added, logging in...\n` +
                `${secret ? '' : 'If Steam asks for a code, reply with /code.\n'}` +
                `Then add games with: /addgame ${username} <game_id>`);
            break;
        }
        case '/update':
            runUpdate(chatId);
            break;
        case '/removeaccount': {
            const [username, confirm] = args;
            const entry = findEntry(username);
            if (!entry) { send(chatId, '❌ Use: /removeaccount <username> confirm'); return; }
            const name = entry.account.username;
            if (!['confirm', 'confirmar'].includes((confirm || '').toLowerCase())) {
                send(chatId, `⚠️ This removes ${name} from the bot and deletes its saved session.\nTo confirm: /removeaccount ${name} confirm`);
                return;
            }
            disposeClient(entry);
            entries.delete(name);
            deleteToken(name);
            config.accounts = config.accounts.filter(a => !a || !a.username || a.username.toLowerCase() !== name.toLowerCase());
            saveConfig();
            delete state.accounts[name];
            saveState();
            log(`🗑️ Account removed: ${name}`);
            send(chatId, `🗑️ Account ${name} removed.`);
            break;
        }
        case '/addgame':
        case '/removegame': {
            const [username, ...rawIds] = args;
            // accepts "730 440" and also "730,440"
            const ids = rawIds.join(',').split(',').filter(Boolean).map(Number);
            if (!username || !ids.length || ids.some(id => !Number.isInteger(id) || id <= 0)) {
                send(chatId, `❌ Invalid command. Use: ${cmd} <username> <game_id> [game_id...]`);
                return;
            }
            const entry = findEntry(username);
            if (!entry) { send(chatId, '❌ Account not found.'); return; }
            const acc = entry.account;
            acc.games = sanitizeGames(acc.games);
            // the custom title takes one of the 32 slots; without this the last game was silently dropped
            const hasTitle = typeof acc.customTitle === 'string' && acc.customTitle.trim() !== '';
            const maxGames = MAX_GAMES - (hasTitle ? 1 : 0);
            const done = [], skipped = [];
            for (const id of [...new Set(ids)]) {
                if (cmd === '/addgame') {
                    if (acc.games.includes(id)) skipped.push(`${id} (already added)`);
                    else if (acc.games.length >= maxGames) skipped.push(`${id} (max. ${maxGames} games)`);
                    else { acc.games.push(id); done.push(id); }
                } else if (acc.games.includes(id)) {
                    acc.games = acc.games.filter(g => g !== id);
                    done.push(id);
                } else {
                    skipped.push(`${id} (not in list)`);
                }
            }
            if (done.length) {
                saveConfig();
                applyGames(entry);
                // refresh the names in the background
                if (cmd === '/addgame') fetchOwned(entry).catch(() => {});
            }
            const verb = cmd === '/addgame' ? 'added to' : 'removed from';
            send(chatId, [
                done.length ? `✅ ${done.join(', ')} ${verb} ${acc.username}.` : '',
                skipped.length ? `⚠️ Skipped: ${skipped.join(', ')}` : ''
            ].filter(Boolean).join('\n'));
            break;
        }
        case '/fillgames': {
            const list = targets(args[0]);
            if (!list) { send(chatId, '❌ Use: /fillgames <username|all>'); return; }
            send(chatId, `⏳ Filling the game slots of ${list.length === 1 ? list[0].account.username : list.length + ' accounts'}...`);
            (async () => {
                const blocks = [];
                for (const e of list) {
                    try {
                        const { added, claimed, maxGames } = await fillGames(e);
                        const n = sanitizeGames(e.account.games).length;
                        blocks.push(`👤 ${e.account.username}: ${added.length ? `✅ +${added.length} games` : 'no new games'} (${n}/${maxGames})` +
                            (claimed.length ? `\n🎁 Free games added to the library: ${claimed.length}` : '') +
                            (added.length ? `\n${fmtGames(added)}` : ''));
                    } catch (err) {
                        blocks.push(`👤 ${e.account.username}: ❌ ${err.message}`);
                    }
                }
                send(chatId, blocks.join('\n\n'));
                saveHoursSafe();
            })().catch(err => send(chatId, `❌ ${err.message}`));
            break;
        }
        case '/listgames': {
            const list = [...entries.values()].map(({ account: a }) => {
                const games = sanitizeGames(a.games);
                return `👤 ${a.username}:\n${games.length ? games.map(id => `🎮 ${gameLabel(id)}`).join('\n') : 'No games'}`;
            }).join('\n\n');
            send(chatId, `📋 Games:\n${list}`);
            break;
        }
        case '/hours': {
            const list = args[0] ? targets(args[0]) : [...entries.values()];
            if (!list) { send(chatId, '❌ Use: /hours [username|all]'); return; }
            sendHours(chatId, list).catch(err => send(chatId, `❌ ${err.message}`));
            break;
        }
        case '/status': {
            const lines = [...entries.values()].map(e => {
                const s = e.connected ? (e.blocked ? '⏸️ playing elsewhere' : '🟢 online')
                    : e.pendingGuard ? '🔐 waiting for code'
                    : e.retryTimer ? '⏳ waiting to retry' : '🟡 connecting';
                const alive = e.connected && e.lastAlive ? ` | ✔ ${Math.round((Date.now() - e.lastAlive) / 60000)} min ago` : '';
                const guard = readToken(e.account.username) ? '🔑' : '⚠️ no session';
                const auto = e.account.sharedSecret ? ' | 2FA auto' : '';
                return `${e.account.username}: ${s} | idling ${state.accounts[e.account.username] ? 'on' : 'off'}${alive} | ${guard}${auto}`;
            });
            const mem = Math.round(process.memoryUsage().rss / 1048576);
            const up = Math.round(process.uptime() / 3600 * 10) / 10;
            send(chatId, `🚀 Status (${VERSION}):\nAnti-ban: ${state.antiBanMode ? 'on' : 'off'}\nRAM: ${mem} MB | Uptime: ${up} h\n\n👥 Accounts:\n${lines.join('\n')}`);
            break;
        }
        case '/code': {
            const [username, code] = args;
            const entry = findEntry(username);
            if (!entry) { send(chatId, '❌ Use: /code <username> <code>'); return; }
            if (!entry.pendingGuard) { send(chatId, `ℹ️ No pending code for ${entry.account.username}.`); return; }
            if (!/^[a-zA-Z0-9]{5,7}$/.test(code || '')) { send(chatId, '❌ Invalid code. Letters and numbers only, 5 to 7 characters.'); return; }
            const cb = entry.pendingGuard;
            entry.pendingGuard = null;
            entry.loginStartedAt = Date.now(); // the watchdog must not count the time spent waiting for the code
            cb(code.toUpperCase());
            send(chatId, `✅ Code sent for account ${entry.account.username}.`);
            break;
        }
        case '/secret': {
            // Delete the message right away so the secret doesn't stay in the chat history
            bot.deleteMessage(chatId, msg.message_id).catch(() => {});
            const [username, secret] = args;
            const entry = findEntry(username);
            if (!entry) { send(chatId, '❌ Use: /secret <username> <shared_secret>  (or "off" to remove it)'); return; }
            if ((secret || '').toLowerCase() === 'off') {
                delete entry.account.sharedSecret;
                saveConfig();
                send(chatId, `✅ Shared secret removed from ${entry.account.username}.`);
                return;
            }
            let valid = false;
            try { valid = Buffer.from(secret || '', 'base64').length === 20; } catch {}
            if (!valid) { send(chatId, '❌ Invalid shared secret (it is the "shared_secret" field of the .maFile, 28 characters ending in "=").'); return; }
            entry.account.sharedSecret = secret;
            entry.wrongCodes = 0;
            saveConfig();
            send(chatId, `✅ Shared secret saved for ${entry.account.username}. Steam Guard codes are now automatic.`);
            if (entry.pendingGuard && entry.pendingGuardMobile) {
                const cb = entry.pendingGuard;
                entry.pendingGuard = null;
                entry.loginStartedAt = Date.now();
                getTimeOffset().then(offset => cb(SteamTotp.generateAuthCode(secret, offset)));
            }
            break;
        }
        case '/persona': {
            const list = targets(args[0]);
            const persona = (args[1] || '').toLowerCase();
            if (!list || !(persona in PERSONAS)) {
                send(chatId, `❌ Use: /persona <username|all> <${Object.keys(PERSONAS).join('|')}>`);
                return;
            }
            for (const e of list) {
                e.account.persona = persona;
                if (e.connected) setPersona(e);
            }
            saveConfig();
            send(chatId, `✅ Status ${persona} applied to ${list.length} account(s).`);
            break;
        }
        case '/title': {
            const list = targets(args[0]);
            const title = args.slice(1).join(' ').slice(0, 64);
            if (!list || !title) { send(chatId, '❌ Use: /title <username|all> <text|off>'); return; }
            for (const e of list) {
                if (title.toLowerCase() === 'off') delete e.account.customTitle;
                else e.account.customTitle = title;
                applyGames(e);
            }
            saveConfig();
            // the title takes one of the 32 slots: warn when that pushes a game out
            const full = title.toLowerCase() === 'off' ? [] : list.filter(e => sanitizeGames(e.account.games).length >= MAX_GAMES);
            send(chatId, (title.toLowerCase() === 'off' ? '✅ Title removed.' : `✅ Title "${title}" applied.`) +
                (full.length ? `\n⚠️ ${full.map(e => e.account.username).join(', ')} already had ${MAX_GAMES} games: the last one stops idling while the title is on.` : ''));
            break;
        }
        case '/kick':
        case '/kickothers': {
            const list = targets(args[0]);
            if (!list) { send(chatId, '❌ Use: /kick <username|all>'); return; }
            for (const e of list) {
                e.account.kickOtherSessions = !e.account.kickOtherSessions;
                applyGames(e);
            }
            saveConfig();
            send(chatId, list.map(e => `${e.account.username}: kick other sessions ${e.account.kickOtherSessions ? 'ON' : 'OFF'}`).join('\n'));
            break;
        }
        case '/help':
            send(chatId, HELP);
            break;
        default:
            send(chatId, '❓ Unknown command. Send /help to see all commands.');
    }
}

// Commands from the home dashboard: the Pi's status script drops a small file in
// data/inbox (same user as the bot). Replies go to the owner's Telegram chat as usual.
const INBOX_DIR = path.join(DATA_DIR, 'inbox');
try { fs.mkdirSync(INBOX_DIR, { recursive: true }); } catch {}
function readInbox() {
    if (shuttingDown || !AUTHORIZED_USERS.length) return;
    let files = [];
    try { files = fs.readdirSync(INBOX_DIR).filter(f => f.endsWith('.json')).sort(); } catch { return; }
    for (const f of files.slice(0, 5)) {
        const file = path.join(INBOX_DIR, f);
        let text = '';
        try { text = String(JSON.parse(fs.readFileSync(file, 'utf8')).text || ''); } catch {}
        try { fs.unlinkSync(file); } catch {}
        if (!/^\/[a-z]/i.test(text) || text.length > 300) continue;
        const id = AUTHORIZED_USERS[0];
        try {
            handleMessage({ text, local: true, chat: { id }, from: { id } });
        } catch (err) {
            log(`⚠️ Error handling local command: ${err.stack || err.message}`);
        }
    }
}
// answered as soon as the file lands; the timer is a fallback if the watch stops
let inboxTimer = null;
try {
    fs.watch(INBOX_DIR, () => { if (!inboxTimer) inboxTimer = setTimeout(() => { inboxTimer = null; readInbox(); }, 50); }).unref();
} catch (err) {
    log(`⚠️ inbox watch: ${err.message}`);
}
setInterval(readInbox, 2000).unref();

bot.on('message', msg => {
    try {
        handleMessage(msg);
    } catch (err) {
        log(`⚠️ Error handling command: ${err.stack || err.message}`);
    }
});

// ---------- Active session check ----------
// steam-user doesn't detect a "half-dead" TCP connection (e.g. the Pi's Wi-Fi silently drops).
// We make two light requests to Steam; any answer to either (even an error) proves the session
// is alive. Two, so that Steam dropping one of them doesn't make healthy sessions reconnect.
async function probe(entry) {
    if (!entry.connected || entry.probing || shuttingDown) return;
    entry.probing = true;
    const client = entry.client;
    try {
        const alive = await Promise.race([
            Promise.any([client.getPlayerCount(730), client.getProductChanges(0)].map(request =>
                request.then(() => true, err => { if (err && err.eresult !== undefined) return true; throw err; })
            )).catch(() => false),
            sleep(PROBE_TIMEOUT).then(() => false)
        ]);
        if (client !== entry.client || !entry.connected) return;

        if (alive) {
            entry.probeFails = 0;
            entry.lastAlive = Date.now();
            // resend the games periodically so Steam doesn't "forget" the state
            if (!entry.paused && !entry.blocked && Date.now() - entry.lastGamesSent > GAMES_REFRESH) {
                const games = state.accounts[entry.account.username] ? gamesList(entry.account) : [];
                if (games.length) safeGamesPlayed(entry, games);
            }
        } else if (++entry.probeFails >= PROBE_MAX_FAILS) {
            log(`🩺 ${entry.account.username}: session not responding, reconnecting.`);
            resetClient(entry);
        } else {
            log(`🩺 ${entry.account.username}: no response from Steam (${entry.probeFails}/${PROBE_MAX_FAILS}).`);
        }
    } finally {
        entry.probing = false;
    }
}

setInterval(() => {
    [...entries.values()].forEach((entry, i) => {
        // spread the checks out so the Pi isn't overloaded
        setTimeout(() => probe(entry).catch(err => log(`⚠️ probe: ${err.message}`)), i * 5000);
    });
}, PROBE_INTERVAL);

// ---------- Watchdog ----------
setInterval(() => {
    if (shuttingDown) return;
    for (const entry of entries.values()) {
        // unanswered code request: without this the account would be stuck forever
        if (entry.pendingGuard && Date.now() - entry.pendingGuardAt > GUARD_TIMEOUT) {
            log(`🩺 ${entry.account.username}: Steam Guard code not received, will retry later.`);
            notify(`⌛ The Steam Guard code request for ${entry.account.username} expired. ` +
                `Retrying in ${GUARD_RETRY / 60000} min (or use /restart ${entry.account.username}).`);
            entry.offlineAlerted = true;
            resetClient(entry, GUARD_RETRY);
            continue;
        }
        if (entry.connected || entry.pendingGuard || entry.retryTimer) continue;
        if (!entry.loggingIn) {
            doLogOn(entry);
        } else if (Date.now() - entry.loginStartedAt > 10 * 60 * 1000) {
            log(`🩺 ${entry.account.username} stuck connecting for >10 min, recreating client.`);
            resetClient(entry);
        }
    }
    // reconnecting is silent, so without this an account could be offline for hours unnoticed
    const offline = [...entries.values()].filter(e => !e.connected && !e.pendingGuard && !e.offlineAlerted &&
        e.offlineSince && Date.now() - e.offlineSince >= OFFLINE_ALERT);
    if (offline.length) {
        for (const e of offline) e.offlineAlerted = true;
        notify(`⚠️ Offline for more than ${Math.round(OFFLINE_ALERT / 60000)} min: ${offline.map(e => e.account.username).join(', ')}.\n` +
            'The bot keeps trying to reconnect and will tell you when it is back.');
    }
    if (!bot.isPolling()) {
        log('🩺 Telegram polling stopped, restarting it.');
        bot.startPolling().catch(err => log(`⚠️ startPolling: ${err.message}`));
    }
}, WATCHDOG_INTERVAL);

setInterval(() => {
    log(`📊 RAM ${Math.round(process.memoryUsage().rss / 1048576)} MB, uptime ${Math.round(process.uptime() / 60)} min`);
}, 60 * 60 * 1000);

// ---------- Hours file ----------
// data/hours.json keeps the total hours of every game, so other tools (a home dashboard,
// for example) can show them without logging in to Steam. Only usernames, game IDs and minutes.
const HOURS_FILE = path.join(DATA_DIR, 'hours.json');
const HOURS_INTERVAL = 30 * 60 * 1000;

async function saveHours() {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(HOURS_FILE, 'utf8')).accounts || {}; } catch {}
    const accounts = {};
    for (const entry of entries.values()) {
        const name = entry.account.username;
        try {
            const res = await fetchOwned(entry);
            if (!res) { if (saved[name]) accounts[name] = saved[name]; continue; }
            accounts[name] = {
                updated: Date.now(),
                games: res.games.map(id => {
                    const app = res.owned.get(id);
                    if (app) return { id, name: app.name || FREE_NAMES.get(id) || null, minutes: app.playtime_forever || 0 };
                    // Steam leaves unplayed free-to-play games out of the list: they are 0 h, not missing
                    if (FREE_NAMES.has(id)) return { id, name: FREE_NAMES.get(id), minutes: 0 };
                    return { id, name: null, minutes: null, notOwned: true };
                })
            };
        } catch {
            if (saved[name]) accounts[name] = saved[name];  // keep the last good value
        }
    }
    const tmp = HOURS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ updated: Date.now(), accounts }));
    fs.renameSync(tmp, HOURS_FILE);
}

function saveHoursSafe() {
    if (shuttingDown) return;
    saveHours().catch(err => log(`⚠️ hours file: ${err.message}`));
}
setTimeout(saveHoursSafe, 3 * 60 * 1000).unref();  // after the accounts have logged in
setInterval(saveHoursSafe, HOURS_INTERVAL).unref();

// ---------- Process ----------
process.on('unhandledRejection', reason => log(`⚠️ unhandledRejection: ${(reason && reason.stack) || reason}`));
process.on('uncaughtException', err => {
    log(`💥 uncaughtException: ${err.stack || err.message}`);
    // state may be inconsistent: exit and let systemd restart us
    setTimeout(() => process.exit(1), 1000);
});

function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`🛑 ${signal} received, shutting down...`);
    for (const entry of entries.values()) {
        stopRotation(entry);
        clearTimeout(entry.retryTimer);
        try { entry.client.logOff(); } catch {}
    }
    bot.stopPolling().catch(() => {});
    setTimeout(() => process.exit(0), 3000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ---------- Startup ----------
for (const account of config.accounts) {
    if (!account || !account.username || findEntry(account.username)) continue;
    addEntry(account, entries.size * LOGIN_STAGGER);
}
saveState();
bot.setMyCommands(BOT_COMMANDS).catch(err => log(`⚠️ setMyCommands: ${err.message}`));
if (duplicateAccounts.length) {
    log(`⚠️ Duplicate accounts in accounts.json (ignored): ${duplicateAccounts.join(', ')}`);
    notify(`⚠️ Duplicate accounts in accounts.json were ignored: ${duplicateAccounts.join(', ')}`);
}
// Announce when starting on a new version (via /update or an automatic update)
let updated = false;
{
    const version = gitVersion();
    if (version) {
        let previous = null;
        try { previous = fs.readFileSync(VERSION_FILE, 'utf8').trim(); } catch {}
        if (version !== previous) {
            if (previous) { notify(`🆕 Bot updated to ${VERSION}: ${version}`); updated = true; }
            try { fs.writeFileSync(VERSION_FILE, version); } catch {}
        }
    }
}
// Let the owner know the bot is back after a power cut or reboot (only right after
// the system boots, so a crash loop can't flood the chat)
if (!updated && os.uptime() < 15 * 60) notify(`🔌 The Pi restarted. Bot back online (${VERSION}) with ${entries.size} account(s).`);
log(`🤖 Bot started (${VERSION}) with ${entries.size} account(s).`);
