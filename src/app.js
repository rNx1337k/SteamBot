'use strict';
// Builds the bot: creates every service around one shared `ctx`, starts and stops them in order.
const fs = require('fs');
const os = require('os');
const { TIMERS, LIMITS, ConfigError, loadConfig } = require('./config');
const { inQuietHours } = require('./settings');
const { dayKey, duration, withTimeout } = require('./util');

const MAX_HELD = 30;                        // alerts kept while the quiet hours last
const RECENT_BOOT = 15 * 60;                // seconds: a start this soon after the boot was a power cut or reboot
const LOGOFF_TIME = 500;                    // lets the last packets (Steam log-off) leave before exiting

/** Changes on every boot of the machine; null where the system has none (Windows, macOS). */
function bootId() {
    try {
        return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch { return null; }
}

function createApp({ rootDir, env, deps, timers, onExit } = {}) {
    const config = loadConfig(rootDir, env);
    const ctx = {
        config,
        timers: { ...TIMERS, ...timers },
        limits: LIMITS,
        deps: {
            SteamUser: (deps && deps.SteamUser) || require('steam-user'),
            SteamTotp: (deps && deps.SteamTotp) || require('steam-totp'),
            TelegramBot: (deps && deps.TelegramBot) || require('node-telegram-bot-api')
        },
        shuttingDown: false,
        discardState: false,                // true after a restore: nothing may be written over the restored files
        failedServices: {}                  // name -> message of the services that could not start
    };
    for (const dir of [config.paths.data, config.paths.tokens, config.paths.inbox]) fs.mkdirSync(dir, { recursive: true });

    ctx.redact = require('./redact').createRedactor();
    ctx.redact.add(config.telegramToken);
    if (config.backupPassword) ctx.redact.add(config.backupPassword);
    ctx.log = require('./log').createLogger(ctx);
    ctx.events = require('./events').createEvents(ctx);
    ctx.settings = require('./settings').createSettings(ctx);
    ctx.library = require('./steam/library').createLibrary(ctx);
    ctx.stats = require('./stats').createStats(ctx);
    ctx.accounts = require('./steam/manager').createAccountManager(ctx);
    ctx.backup = require('./backup').createBackup(ctx);
    ctx.updater = require('./updater').createUpdater(ctx);
    ctx.health = require('./health').createHealth(ctx);
    ctx.telegram = require('./telegram').createTelegram(ctx);
    ctx.chat = require('./chat').createChat(ctx);

    // ---------- Alerts ----------
    // kept across restarts: automatic updates run at night, exactly when alerts are waiting
    const kept = ctx.settings.getInternal('heldAlerts');
    let held = Array.isArray(kept) ? kept : [];
    let heldDropped = 0;
    const isQuiet = () => inQuietHours(ctx.settings.get('quietHours'));

    async function sendToAdmins(text, buttons) {
        const results = await Promise.allSettled(config.admins.map(async id => ctx.telegram.send(id, text, { buttons })));
        for (const r of results) {
            if (r.status === 'rejected') ctx.log.warn(`⚠️ Alert not sent: ${r.reason && r.reason.message}`);
        }
    }

    /**
     * Sends an alert to every admin. Types turned off in the settings are skipped; during the
     * quiet hours alerts wait and arrive together at the end. `guard` always goes out, because
     * an account stays offline until somebody answers it.
     */
    ctx.notify = async (type, text, { force = false, buttons } = {}) => {
        if (!force && type !== 'guard') {
            if (ctx.settings.get(`alerts.${type}`) === false) return;
            if (isQuiet()) {
                held.push(`${new Date().toTimeString().slice(0, 5)} ${text}`);
                if (held.length > MAX_HELD) { held.shift(); heldDropped++; }
                return;
            }
        }
        await sendToAdmins(text, buttons);
    };

    async function releaseHeld() {
        if (!held.length || isQuiet()) return;
        const lines = held;
        const dropped = heldDropped;
        held = [];
        heldDropped = 0;
        if (ctx.settings.getInternal('heldAlerts')) ctx.settings.setInternal('heldAlerts', undefined);
        await sendToAdmins(`🌙 During the quiet hours:\n\n${lines.join('\n\n')}` +
            (dropped ? `\n\n… and ${dropped} older alert(s): see /events` : ''));
    }

    // ---------- Daily report ----------
    async function buildDailyReport() {
        const hours = minutes => (Number.isFinite(minutes) ? `${(minutes / 60).toFixed(1)} h` : 'no data yet');
        const total = await ctx.stats.global();
        const byName = new Map((total.accounts || []).map(a => [a.name, a]));
        const lines = [`📅 Daily report, ${dayKey()}`, '', `⏱️ Today: ${hours(total.today)} | Last 7 days: ${hours(total.last7)}`];
        const accounts = ctx.accounts.list().map(a => a.snapshot());
        if (accounts.length) lines.push('', '👥 Accounts:');
        for (const s of accounts) {
            const stat = byName.get(s.username);
            const state = s.connected ? (s.idling ? '🟢' : '⚪') : '🔴';
            lines.push(`${state} ${s.username}: ${hours(stat && stat.today)}${s.connected ? '' : ' (offline)'}`);
        }
        const report = await ctx.health.report();
        const problems = (report.checks || []).filter(c => c.level !== 'ok');
        lines.push('', problems.length ? '🩺 Needs attention:' : '✅ Everything is working.');
        for (const c of problems.slice(0, 10)) lines.push(`${c.level === 'bad' ? '❌' : '⚠️'} ${c.name}: ${c.text}`);
        lines.push('', `⏳ Bot running for ${duration(process.uptime() * 1000)}`);
        return lines.join('\n');
    }

    async function dailyReport(now = new Date()) {
        if (!ctx.settings.get('alerts.daily') || now.getHours() !== ctx.settings.get('dailyHour')) return;
        const today = dayKey(now);
        if (ctx.settings.getInternal('lastDailyReport') === today) return;
        // saved first: a report that fails must not be tried again every minute
        ctx.settings.setInternal('lastDailyReport', today);
        // the owner chose this hour, so it goes out even inside the quiet hours
        await ctx.notify('daily', await buildDailyReport(), { force: true });
    }

    async function tick() {
        if (ctx.shuttingDown) return;
        try {
            await releaseHeld();
            await dailyReport();
        } catch (err) {
            ctx.log.error(`❌ Scheduled task: ${err.stack || err.message}`);
        }
    }

    // ---------- Start and stop ----------
    let intervals = [];
    let started = false;
    let stopping = null;

    function serviceFailed(name, err) {
        if (ctx.shuttingDown) return;
        ctx.failedServices[name] = err.message;
        ctx.log.error(`❌ ${name} could not start: ${err.stack || err.message}`);
        ctx.events.add('error', `${name} could not start: ${err.message}`, { level: 'error' });
        ctx.notify('system', `❌ ${name} could not start: ${err.message}\nThe rest of the bot keeps running.`)
            .catch(e => ctx.log.warn(`⚠️ Alert not sent: ${e.message}`));
    }

    // Not awaited: a service waiting for the network must not hold the others
    function startService(name, service) {
        if (!service || typeof service.start !== 'function') return;
        try {
            Promise.resolve(service.start()).catch(err => serviceFailed(name, err));
        } catch (err) {
            serviceFailed(name, err);
        }
    }

    /** Throws ConfigError when the accounts file is unusable; any other service may fail on its own. */
    async function start() {
        if (started) return;
        started = true;
        // Fix files left with open permissions by older versions
        for (const file of [config.paths.env, config.paths.accounts, `${config.paths.accounts}.bak`]) {
            try {
                if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
            } catch (err) {
                ctx.log.warn(`⚠️ Could not protect ${file}: ${err.message}`);
            }
        }
        await ctx.accounts.load();
        if (ctx.shuttingDown) return;

        startService('Telegram', ctx.telegram);
        startService('Steam accounts', ctx.accounts);
        startService('Home dashboard', ctx.chat);
        startService('Statistics', ctx.stats);
        startService('Backups', ctx.backup);
        startService('Health', ctx.health);
        startService('Updates', ctx.updater);

        intervals = [
            setInterval(tick, ctx.timers.appTick),
            setInterval(() => ctx.log(`📊 RAM ${Math.round(process.memoryUsage().rss / 1048576)} MB, uptime ${Math.round(process.uptime() / 60)} min`),
                ctx.timers.memoryLog)
        ];
        // the first one is not unref'ed on purpose: with the network down no socket is open, and
        // without a pending timer Node.js would end the process by itself
        intervals[1].unref();

        const count = ctx.accounts.list().length;
        // only the first start after a boot: not after an update, and a crash loop can't flood the chat
        const boot = bootId();
        const firstStart = !boot || ctx.settings.getInternal('bootId') !== boot;
        if (boot && firstStart) ctx.settings.setInternal('bootId', boot);
        if (firstStart && os.uptime() < RECENT_BOOT) {
            ctx.notify('system', `🔌 The Pi restarted. Bot back online (${config.version}) with ${count} account(s).`)
                .catch(err => ctx.log.warn(`⚠️ Alert not sent: ${err.message}`));
        }
        ctx.events.add('system', `Bot started (${config.version}) with ${count} account(s)`);
        ctx.log(`🤖 Bot started (${config.version}) with ${count} account(s).`);
    }

    async function stopStep(name, action) {
        try {
            await action();
        } catch (err) {
            ctx.log.warn(`⚠️ Stopping ${name}: ${err.message}`);
        }
    }

    /**
     * Logs the accounts off, writes what is still in memory and exits. With { discardState: true }
     * accounts, idling state and settings are not written: the files were just restored from a backup.
     */
    function shutdown(reason, { discardState = false, code = 0 } = {}) {
        if (discardState) ctx.discardState = true;      // also when a shutdown is already running
        if (stopping) return stopping;
        ctx.shuttingDown = true;
        ctx.log(`🛑 ${reason} received, shutting down...`);
        for (const timer of intervals) clearInterval(timer);

        const optional = (service, method) => () => service && typeof service[method] === 'function' && service[method]();
        const steps = async () => {
            // synchronous parts first: these write files and must not depend on the network
            ctx.events.add('system', `Bot stopped (${reason})`);
            await stopStep('home dashboard', optional(ctx.chat, 'stop'));
            if (held.length) ctx.settings.setInternal('heldAlerts', held);
            await stopStep('events', optional(ctx.events, 'flush'));
            await Promise.all([
                stopStep('Steam accounts', optional(ctx.accounts, 'shutdown')),
                stopStep('Telegram', optional(ctx.telegram, 'stop')),
                stopStep('statistics', optional(ctx.stats, 'stop')),
                stopStep('backups', optional(ctx.backup, 'stop')),
                stopStep('health', optional(ctx.health, 'stop')),
                stopStep('updates', optional(ctx.updater, 'stop')),
                new Promise(resolve => setTimeout(resolve, Math.min(LOGOFF_TIME, ctx.timers.shutdownGrace)))
            ]);
            await stopStep('events', optional(ctx.events, 'flush'));    // what the services recorded while stopping
        };
        stopping = withTimeout(steps(), ctx.timers.shutdownGrace, 'timeout')
            .catch(err => ctx.log.warn(`⚠️ Shutdown not finished (${err.message}), exiting anyway.`))
            .then(() => ctx.exit(code));
        return stopping;
    }

    ctx.exit = code => (onExit ? onExit(code) : process.exit(code));
    /** Stops cleanly and exits with 0, so that systemd starts the bot again. */
    ctx.restart = (reason, { discardState = false } = {}) => shutdown(reason, { discardState });

    return { ctx, start, shutdown, tick, dailyReport };
}

/**
 * Last line of defence, installed by bot.js. An unhandled rejection is only logged; after an
 * uncaught exception the state may be inconsistent, so the bot stops and systemd restarts it.
 */
function installProcessHandlers(app, proc = process) {
    const { ctx } = app;
    let crashed = false;
    proc.on('unhandledRejection', reason => {
        ctx.log.error(`⚠️ unhandledRejection: ${(reason && reason.stack) || reason}`);
    });
    proc.on('uncaughtException', err => {
        const text = (err && err.stack) || String(err);
        ctx.log.error(`💥 uncaughtException: ${text}`);
        if (crashed) return;
        crashed = true;
        try {
            ctx.events.add('error', `Crash: ${(err && err.message) || err}`, { level: 'error' });
        } catch (e) {
            ctx.log.error(`❌ Crash not recorded: ${e.message}`);
        }
        app.shutdown('uncaughtException', { code: 1 });
    });
    for (const signal of ['SIGTERM', 'SIGINT']) proc.on(signal, () => app.shutdown(signal));
}

module.exports = { createApp, installProcessHandlers, ConfigError };
