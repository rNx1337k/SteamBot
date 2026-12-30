'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { TIMERS, ConfigError, buildPaths, loadConfig } = require('../../src/config');
const { createLogger } = require('../../src/log');
const { createSettings, inQuietHours } = require('../../src/settings');
const { createChat, maskSecrets } = require('../../src/chat');
const { sleep, withTimeout, duration, dayKey } = require('../../src/util');
const { createApp, installProcessHandlers } = require('../../src/app');

const sandboxes = [];
function sandbox() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-core-'));
    sandboxes.push(dir);
    fs.mkdirSync(path.join(dir, 'data', 'inbox'), { recursive: true });
    return dir;
}
test.after(() => { for (const dir of sandboxes) fs.rmSync(dir, { recursive: true, force: true }); });

async function until(check, message, ms = 4000) {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) assert.fail(`timeout: ${message}`);
        await sleep(10);
    }
}

// keeps the bot's own lines out of the test report
const print = console.log;
console.log = (...args) => { if (!/^\[\d{4}-\d\d-\d\dT/.test(String(args[0]))) print(...args); };

const silentLog = () => {
    const lines = [];
    const log = m => lines.push(m);
    return Object.assign(log, { info: log, warn: log, error: log, lines });
};
const smallCtx = dir => ({ config: { paths: buildPaths(dir), admins: [1] }, timers: { ...TIMERS, inboxPoll: 30 }, log: silentLog() });
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// ---------- config, util, log ----------
test('config: reads admins and viewers, refuses a missing token', () => {
    const dir = sandbox();
    const config = loadConfig(dir, { TELEGRAM_TOKEN: ' t ', AUTHORIZED_USERS: '1, 2,x', VIEWER_USERS: '2,3' });
    assert.deepStrictEqual([config.telegramToken, config.admins, config.viewers], ['t', [1, 2], [3]]);
    assert.throws(() => loadConfig(dir, { AUTHORIZED_USERS: '1' }), ConfigError);
    assert.throws(() => loadConfig(dir, { TELEGRAM_TOKEN: 't' }), ConfigError);
});

test('util: durations, days and timeouts', async () => {
    assert.deepStrictEqual([95e3, 7500e3, 200000e3].map(duration), ['1m', '2h 5m', '2d 7h']);
    assert.strictEqual(dayKey(new Date(2024, 0, 5, 23, 59)), '2024-01-05');
    await assert.rejects(withTimeout(sleep(200), 10, 'late'), /late/);
});

test('log: levels, filters, limit and redaction', () => {
    const log = createLogger({ redact: { clean: t => t.replace('hunter22', '***') } });
    log('✅ Logged in: acc1');
    log('⚠️ probe hunter22');
    log('❌ Error (acc2)');
    assert.deepStrictEqual(log.recent(10).map(l => l.level), ['info', 'warn', 'error']);
    assert.deepStrictEqual(log.recent(10, { level: 'warn' }).map(l => l.text), ['⚠️ probe ***', '❌ Error (acc2)']);
    assert.strictEqual(log.recent(10, { match: 'ACC1' }).length, 1);
    for (let i = 0; i < 400; i++) log.info(`line ${i}`);
    assert.strictEqual(log.recent(1000).length, 300);
    assert.strictEqual(log.recent(1)[0].text, 'line 399');
    assert.deepStrictEqual(log.recent(0), []);
});

// ---------- settings ----------
test('settings: defaults, validation and persistence', () => {
    const ctx = smallCtx(sandbox());
    const settings = createSettings(ctx);
    assert.strictEqual(settings.get('alerts.daily'), false);
    assert.strictEqual(settings.get('rotationHours'), 4);
    assert.strictEqual(settings.set('alerts.daily', 'on'), true);
    assert.strictEqual(settings.set('offlineMinutes', '60'), 60);
    assert.strictEqual(settings.set('quietHours', '23 - 08'), '23-8');
    for (const [key, value] of [['offlineMinutes', 17], ['offlineMinutes', ''], ['dailyHour', 24], ['quietHours', '8-8'], ['quietHours', '25-3'], ['autoBackup', 'maybe'], ['nope', 1]]) {
        assert.throws(() => settings.set(key, value), err => err.user === true, `${key}=${value}`);
    }
    settings.setInternal('lastDailyReport', '2024-01-01');
    const again = createSettings(ctx);
    assert.deepStrictEqual(again.all(), settings.all());
    assert.strictEqual(again.getInternal('lastDailyReport'), '2024-01-01');
    assert.ok(!('_internal' in again.all()));
    const described = again.describe();
    assert.strictEqual(described.length, Object.keys(again.all()).length);
    assert.ok(described.every(d => d.label && (d.type === 'bool' || d.choices.length)));
});

test('settings: a damaged file uses the copy, bad values use the default', () => {
    const dir = sandbox();
    const ctx = smallCtx(dir);
    const file = ctx.config.paths.settings;
    fs.writeFileSync(file, '{"dailyHour": 2');
    fs.writeFileSync(`${file}.bak`, '{"dailyHour": 7, "rotationHours": 5}');
    const settings = createSettings(ctx);
    assert.strictEqual(settings.get('dailyHour'), 7);
    assert.strictEqual(settings.get('rotationHours'), 4);
    assert.strictEqual(ctx.log.lines.length, 2);
});

test('settings: nothing is written after a restore', () => {
    const ctx = smallCtx(sandbox());
    const settings = createSettings(ctx);
    ctx.discardState = true;
    settings.set('dailyHour', 3);
    assert.ok(!fs.existsSync(ctx.config.paths.settings));
});

test('quiet hours: normal range, range over midnight, off', () => {
    const at = h => new Date(2024, 0, 5, h, 30);
    assert.deepStrictEqual([22, 23, 0, 7, 8].map(h => inQuietHours('23-8', at(h))), [false, true, true, true, false]);
    assert.deepStrictEqual([0, 1, 8, 9].map(h => inQuietHours('1-9', at(h))), [false, true, true, false]);
    assert.strictEqual(inQuietHours('', at(3)), false);
});

// ---------- chat ----------
test('chat: secrets are masked', () => {
    assert.strictEqual(maskSecrets('/addaccount acc1 pw secret'), '/addaccount acc1 •••• ••••');
    assert.strictEqual(maskSecrets('/addaccount@my_bot acc1 pw'), '/addaccount@my_bot acc1 ••••');
    assert.strictEqual(maskSecrets('/secret acc1 abc'), '/secret acc1 ••••');
    assert.strictEqual(maskSecrets('/secret acc1 off'), '/secret acc1 off');
    assert.strictEqual(maskSecrets('/setpassword acc1 a b'), '/setpassword acc1 •••• ••••');
    assert.strictEqual(maskSecrets('/code acc1 ABC12'), '/code acc1 ••••');
    assert.strictEqual(maskSecrets('/status'), '/status');
});

test('chat: chat.json keeps the v1 format, 40 messages at most', () => {
    const ctx = smallCtx(sandbox());
    const chat = createChat(ctx);
    for (let i = 0; i < 45; i++) chat.log('bot', `m${i}`);
    chat.log('me', '/status', 'local');
    chat.log('bot', 'x'.repeat(1499) + '🎮');
    chat.start();
    chat.stop();
    const data = readJson(ctx.config.paths.chat);
    assert.deepStrictEqual(Object.keys(data), ['messages']);
    assert.strictEqual(data.messages.length, 40);
    assert.deepStrictEqual(Object.keys(data.messages[0]), ['t', 'from', 'text']);
    assert.deepStrictEqual(Object.keys(data.messages[38]), ['t', 'from', 'via', 'text']);
    assert.strictEqual(data.messages[39].text, 'x'.repeat(1499));     // no half emoji
    assert.strictEqual(createChat(ctx) && ctx.log.lines.length, 0);
});

test('chat: inbox commands run once, in order; bad files are dropped', async () => {
    const ctx = smallCtx(sandbox());
    const { inbox } = ctx.config.paths;
    const got = [];
    ctx.telegram = { handleMessage(msg) { got.push(msg); if (msg.text === '/boom') throw new Error('boom'); } };
    const put = (name, content) => fs.writeFileSync(path.join(inbox, name), content);
    put('1.json', '{"text":"/status"}');
    put('2.json', '{"text":"/boom"}');
    put('3.json', '{"text":"hello"}');
    put('4.json', '{"text":"/hours"}');
    put('5.json', '{"text":"/he');         // still being written
    put('6.json', 'garbage');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(inbox, '6.json'), old, old);
    const chat = createChat(ctx);
    chat.start();
    try {
        await until(() => got.length === 3, 'the three commands');
        put('5.json', '{"text":"/help"}');
        await until(() => got.length === 4 && !fs.readdirSync(inbox).length, 'the finished file');
    } finally {
        chat.stop();
    }
    assert.deepStrictEqual(got.map(m => m.text), ['/status', '/boom', '/hours', '/help']);
    assert.deepStrictEqual(got[0], { text: '/status', local: true, chat: { id: 1 }, from: { id: 1 } });
});

// ---------- the whole app, with fake Steam and Telegram ----------
class FakeSteam extends EventEmitter {
    constructor(options) { super(); this.options = options || {}; this.steamID = null; FakeSteam.all.push(this); }
    logOn() {
        setImmediate(() => {
            this.steamID = { getSteamID64: () => '1' };
            this.emit('loggedOn', {});
        });
    }
    logOff() { this.loggedOff = true; this.steamID = null; }
    gamesPlayed(games) { this.games = games; }
    setPersona() {}
    async getUserOwnedApps() { return { apps: [{ appid: 730, name: 'Counter-Strike 2', playtime_forever: 60 }] }; }
    async getPlayerCount() { return { playerCount: 1 }; }
    async getProductChanges() { return {}; }
    async requestFreeLicense() { return { grantedAppIds: [] }; }
}
FakeSteam.all = [];
FakeSteam.EResult = { InvalidPassword: 5, LoggedInElsewhere: 6, AccessDenied: 15, Expired: 27, LogonSessionReplaced: 34, Revoked: 26, AccountDisabled: 43, AccountLockedDown: 73, RateLimitExceeded: 84, AccountLoginDeniedThrottle: 87 };
FakeSteam.EPersonaState = { Offline: 0, Online: 1, Busy: 2, Away: 3, Snooze: 4, Invisible: 7 };

class FakeTelegram extends EventEmitter {
    constructor() { super(); this.sent = []; this.polling = true; FakeTelegram.last = this; }
    async sendMessage(chatId, text) { this.sent.push({ chatId, text }); return { message_id: this.sent.length }; }
    async editMessageText() { return true; }
    async answerCallbackQuery() { return true; }
    async deleteMessage() { return true; }
    async setMyCommands() { return true; }
    async deleteWebHook() { return true; }
    async getMe() { return { id: 9, username: 'test_bot' }; }
    isPolling() { return this.polling; }
    async startPolling() { this.polling = true; }
    async stopPolling() { this.polling = false; }
}

function build({ accounts = '{"accounts":[{"username":"acc1","password":"pw-acc1","games":[730]}]}' } = {}) {
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"9.9.9"}');
    if (accounts !== null) fs.writeFileSync(path.join(dir, 'accounts.json'), accounts);
    const exits = [];
    const app = createApp({
        rootDir: dir,
        env: { TELEGRAM_TOKEN: '123456:TEST-token-for-unit-tests-only-000', AUTHORIZED_USERS: '1,2' },
        deps: { SteamUser: FakeSteam, SteamTotp: { getTimeOffset: cb => cb(null, 0), generateAuthCode: () => 'AAAAA' }, TelegramBot: FakeTelegram },
        timers: { loginGap: 10, shutdownGrace: 800, inboxPoll: 50, sendRetries: [10] },
        onExit: code => exits.push(code)
    });
    const sent = [];
    app.ctx.telegram.send = async (id, text) => { sent.push([id, text]); };
    return { dir, app, ctx: app.ctx, exits, sent };
}

test('app: starts, logs the account in, answers and stops cleanly', async () => {
    const { app, ctx, exits } = build();
    await app.start();
    await until(() => ctx.accounts.list()[0].snapshot().connected, 'account online');
    assert.deepStrictEqual(ctx.failedServices, {});
    const client = FakeSteam.all[FakeSteam.all.length - 1];
    await until(() => (client.games || []).includes(730), 'game idling');
    await Promise.all([app.shutdown('test'), app.shutdown('again')]);
    assert.deepStrictEqual(exits, [0]);
    assert.ok(client.loggedOff);
    assert.ok(ctx.events.list({ type: 'system' }).items.some(e => /stopped \(test\)/.test(e.text)));
});

test('app: a timer keeps the process alive without any connection, until the shutdown', async () => {
    const { app, ctx } = build();
    const real = global.setInterval;
    const made = [];
    global.setInterval = (fn, ms, ...rest) => { const t = real(fn, ms, ...rest); made.push({ t, ms }); return t; };
    try { await app.start(); } finally { global.setInterval = real; }
    const tick = made.find(x => x.ms === ctx.timers.appTick && x.t.hasRef());
    assert.ok(tick);
    await app.shutdown('test');
    assert.ok(tick.t._destroyed);
});

test('app: a service that cannot start does not stop the others', async () => {
    const { app, ctx, sent } = build();
    ctx.stats.start = () => { throw new Error('no space'); };
    ctx.backup.start = async () => { throw new Error('no key'); };
    await app.start();
    await until(() => ctx.accounts.list()[0].snapshot().connected, 'account online');
    assert.deepStrictEqual(ctx.failedServices, { Statistics: 'no space', Backups: 'no key' });
    assert.ok(sent.some(([, text]) => /Statistics could not start: no space/.test(text)));
    await app.shutdown('test');
});

test('app: unusable accounts file is a configuration error', async () => {
    const { app } = build({ accounts: '{"accounts":' });
    await assert.rejects(app.start(), ConfigError);
    await app.shutdown('test');
});

test('notify: types turned off, quiet hours, guard and force', async () => {
    const { app, ctx, sent } = build();
    await ctx.notify('errors', 'a');
    assert.deepStrictEqual(sent, [[1, 'a'], [2, 'a']]);
    ctx.settings.set('alerts.errors', false);
    await ctx.notify('errors', 'b');
    await ctx.notify('errors', 'c', { force: true });
    assert.strictEqual(sent.length, 4);

    const h = new Date().getHours();
    ctx.settings.set('quietHours', `${h}-${(h + 2) % 24}`);
    await ctx.notify('offline', 'held');
    await app.tick();
    assert.strictEqual(sent.length, 4);
    await ctx.notify('guard', 'code?');
    assert.strictEqual(sent.length, 6);
    ctx.settings.set('quietHours', 'off');
    await app.tick();
    await app.tick();
    assert.strictEqual(sent.length, 8);
    assert.match(sent[7][1], /quiet hours:[^]*held/);

    ctx.settings.set('quietHours', `${h}-${(h + 2) % 24}`);
    await ctx.notify('offline', 'over the restart');
    await app.shutdown('test');
    assert.match(JSON.stringify(readJson(ctx.config.paths.settings)), /over the restart/);
});

test('notify: one admin failing does not stop the other, and nothing is thrown', async () => {
    const { app, ctx } = build();
    const got = [];
    ctx.telegram.send = async id => { if (id === 1) throw new Error('blocked'); got.push(id); };
    await ctx.notify('system', 'x');
    assert.deepStrictEqual(got, [2]);
    await app.shutdown('test');
});

test('daily report: once a day, at the chosen hour, only when enabled', async () => {
    const { app, ctx, sent } = build();
    await ctx.accounts.load();
    const at = (h, day = 5) => new Date(2024, 0, day, h, 10);
    await app.dailyReport(at(21));
    assert.strictEqual(sent.length, 0);
    ctx.settings.set('alerts.daily', true);
    await app.dailyReport(at(20));
    assert.strictEqual(sent.length, 0);
    await app.dailyReport(at(21));
    await app.dailyReport(at(21));
    assert.strictEqual(sent.length, 2);
    assert.match(sent[0][1], /Daily report[^]*acc1/);
    await app.dailyReport(at(21, 6));
    assert.strictEqual(sent.length, 4);
    await app.shutdown('test');
});

test('restart after a restore does not write over the restored files', async () => {
    const { dir, app, ctx, exits } = build();
    await app.start();
    await until(() => ctx.accounts.list()[0].snapshot().connected, 'account online');
    const restored = {
        'accounts.json': '{"accounts":[{"username":"acc9","password":"pw-acc9","games":[]}]}',
        'boosting.json': '{"boosting":false,"antiBanMode":false,"accounts":{"acc9":false}}',
        'data/settings.json': '{"dailyHour":5}'
    };
    for (const [name, content] of Object.entries(restored)) fs.writeFileSync(path.join(dir, name), content);
    const restarted = ctx.restart('restore', { discardState: true });
    ctx.accounts.setKick(ctx.accounts.list(), true);
    ctx.accounts.stopIdling(ctx.accounts.list());
    ctx.settings.set('dailyHour', 9);
    await restarted;
    assert.deepStrictEqual(exits, [0]);
    for (const [name, content] of Object.entries(restored)) assert.strictEqual(fs.readFileSync(path.join(dir, name), 'utf8'), content, name);
});

test('shutdown never waits longer than the grace period', async () => {
    const { app, ctx, exits } = build();
    ctx.telegram.stop = () => new Promise(() => {});
    const t = Date.now();
    await app.shutdown('test');
    assert.ok(Date.now() - t < 2500);
    assert.deepStrictEqual(exits, [0]);
});

test('process handlers: a crash exits with 1, a rejection is only logged, signals exit with 0', async () => {
    const crash = build();
    const proc = new EventEmitter();
    installProcessHandlers(crash.app, proc);
    proc.emit('unhandledRejection', new Error('later'));
    assert.ok(!crash.ctx.shuttingDown);
    proc.emit('uncaughtException', new Error('kaboom'));
    proc.emit('uncaughtException', new Error('second'));
    await until(() => crash.exits.length, 'exit');
    assert.deepStrictEqual(crash.exits, [1]);
    assert.ok(crash.ctx.log.recent(50, { level: 'error' }).some(l => /kaboom/.test(l.text)));

    const signal = build();
    const proc2 = new EventEmitter();
    installProcessHandlers(signal.app, proc2);
    proc2.emit('SIGTERM');
    await until(() => signal.exits.length, 'exit');
    assert.deepStrictEqual(signal.exits, [0]);
});
