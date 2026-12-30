'use strict';
// Paths, limits, timers and the user's configuration (.env + accounts.json).
const fs = require('fs');
const path = require('path');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** Every interval the bot uses. Tests pass shorter ones to createApp(). */
const TIMERS = Object.freeze({
    loginGap: 15 * 1000,            // between two logins of different accounts
    probeInterval: 3 * MIN,         // active connection check
    probeTimeout: 45 * 1000,
    gamesRefresh: HOUR,             // send the games again so Steam doesn't "forget" them
    watchdogInterval: 5 * MIN,
    loginStuck: 10 * MIN,
    guardTimeout: 15 * MIN,         // unanswered Steam Guard code request expires
    guardRetry: HOUR,
    notifyCooldown: HOUR,           // don't repeat the same error on Telegram
    hoursFirst: 3 * MIN,            // first hours collection, after the logins
    hoursInterval: 30 * MIN,
    sendRetries: Object.freeze([5000, 15000, 45000, 120000]),
    refuseCooldown: HOUR,           // answer each unauthorized chat at most once an hour
    inboxPoll: 2000,
    healthyAfter: 2 * MIN,          // running this long means the installed version works
    shutdownGrace: 3000,
    appTick: MIN,                   // daily report, end of the quiet hours
    memoryLog: HOUR
});

const LIMITS = Object.freeze({
    slots: 32,                      // games Steam accepts at the same time
    gamesPerAccount: 200,           // configured games; the ones over the slots need rotation
    probeFails: 2,
    wrongCodes: 3
});

/** The configuration is unusable: systemd must not restart the bot (exit code 78). */
class ConfigError extends Error {}

function buildPaths(rootDir) {
    const data = path.join(rootDir, 'data');
    return {
        root: rootDir,
        env: path.join(rootDir, '.env'),
        accounts: path.join(rootDir, 'accounts.json'),
        boosting: path.join(rootDir, 'boosting.json'),
        data,
        tokens: path.join(data, 'tokens'),
        inbox: path.join(data, 'inbox'),
        chat: path.join(data, 'chat.json'),
        hours: path.join(data, 'hours.json'),
        stats: path.join(data, 'stats.json'),
        events: path.join(data, 'events.json'),
        settings: path.join(data, 'settings.json'),
        version: path.join(data, 'version'),
        updates: path.join(data, 'updates.json'),
        backups: path.join(data, 'backups')
    };
}

const parseIds = text => (text || '').split(',').map(id => parseInt(id.trim(), 10)).filter(Number.isFinite);

/** Reads .env (without touching process.env when `env` is given). */
function loadConfig(rootDir, env) {
    const paths = buildPaths(rootDir);
    if (!env) {
        require('dotenv').config({ path: paths.env });
        env = process.env;
    }
    const telegramToken = (env.TELEGRAM_TOKEN || '').trim();
    const admins = parseIds(env.AUTHORIZED_USERS);
    if (!telegramToken || !admins.length) {
        throw new ConfigError('TELEGRAM_TOKEN or AUTHORIZED_USERS missing from .env');
    }
    let version = '0.0.0';
    try { version = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version || version; } catch { /* test sandbox */ }
    return {
        paths,
        telegramToken,
        admins,                                                                  // full control; admins[0] is the owner
        viewers: parseIds(env.VIEWER_USERS).filter(id => !admins.includes(id)),  // read-only
        backupPassword: env.BACKUP_PASSWORD || '',
        version: `v${version}`
    };
}

module.exports = { MIN, HOUR, TIMERS, LIMITS, ConfigError, buildPaths, loadConfig };
