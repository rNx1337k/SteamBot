'use strict';
// The Telegram service with a fake bot and fake services: every button, every command, every rule.
// Run with: node --test test/unit/telegram.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createTelegram } = require('../../src/telegram');
const f = require('../../src/telegram/format');
const { userError } = require('../../src/util');

const SECRET = Buffer.alloc(20, 1).toString('base64');
const LONG = 'a_very_long_account_name_that_would_never_fit_in_callback_data_0123456789';
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
const httpError = (status, description = 'test', parameters) =>
    Object.assign(new Error(`ETELEGRAM: ${status} ${description}`), { response: { statusCode: status, body: { parameters } } });

function fakeBotClass(net) {
    return class extends EventEmitter {
        constructor(token, options) { super(); this.options = options; this.active = false; net.bots.push(this); }
        async sendMessage(chat, text, options) {
            net.attempts++;
            if (net.fail.length) throw net.fail.shift();
            assert.ok(text.trim() && text.length <= 4096, 'Telegram would refuse this text');
            const m = { id: ++net.lastId, chat, text, markup: options.reply_markup };
            net.sent.push(m);
            return { message_id: m.id };
        }
        async editMessageText(text, options) {
            if (net.editFail.length) throw net.editFail.shift();
            assert.ok(text.trim() && text.length <= 4096, 'Telegram would refuse this text');
            net.edits.push({ id: options.message_id, chat: options.chat_id, text, markup: options.reply_markup });
            return {};
        }
        async answerCallbackQuery(id, options) { net.answers.push({ id, text: options.text || '', alert: !!options.show_alert }); return true; }
        async deleteMessage(chat, id) { if (net.deleteFail) throw httpError(400, "message can't be deleted"); net.deleted.push(id); return true; }
        async setMyCommands(commands, options) { net.commands.push({ commands, options }); return true; }
        async getMe() { return { username: 'My_Bot' }; }
        async getUpdates(form) { net.polls.push(form); if (net.pollFail) throw net.pollFail; return net.updates.splice(0); }
        isPolling() { return this.active; }
        async startPolling() { this.active = true; }
        async stopPolling() { this.active = false; }
    };
}

function setup({ names = ['acc1', LONG], viewers = [2], admins = [1], timers = {}, games = 40 } = {}) {
    const net = { bots: [], sent: [], edits: [], answers: [], deleted: [], commands: [], polls: [], updates: [], fail: [], editFail: [], attempts: 0, lastId: 100, deleteFail: false, pollFail: null };
    const calls = [];
    const did = (name, ...args) => calls.push([name, ...args]);
    const logged = [], events = [], chat = [];
    let rotation = false;

    const make = username => ({
        username,
        s: {
            username, state: 'online', connected: true, blocked: false, idling: true,
            games: Array.from({ length: games }, (_, i) => 1000 + i), customTitle: 'Hi', persona: 'online', kick: false,
            hasSession: true, hasSecret: true, hasPassword: true, rotationHours: 4, rotationSource: 'global', nextRotationAt: Date.now() + 3600000,
            priorities: { 1000: 'high' }, connectedSince: Date.now() - 5e6, offlineSince: null, lastAlive: Date.now(),
            lastError: { at: Date.now(), message: 'NoConnection' }, retryAt: null, guard: { domain: null, at: Date.now() }, reconnects24h: 1,
            problems: [{ level: 'warn', text: 'a problem', hint: 'a hint' }], maxSlots: 32
        },
        snapshot() { return { ...this.s, games: [...this.s.games], playing: this.s.idling ? this.s.games.slice(0, 32) : [], waiting: this.s.games.slice(32) }; }
    });
    let list = names.map(make);
    const each = (accounts, change) => accounts.forEach(a => change(a.s));
    const get = name => list.find(a => a.username.toLowerCase() === String(name).toLowerCase()) || null;

    const values = { 'alerts.errors': true, 'alerts.daily': false, offlineMinutes: 30, quietHours: '', dailyHour: 21, rotationHours: 4, autoBackup: true };
    const choices = { offlineMinutes: [15, 30, 60, 120], quietHours: ['', '23-8'], dailyHour: [...Array(24).keys()], rotationHours: [1, 2, 4, 8, 12, 24] };
    let backups = [1, 2].map(n => ({ file: `/x/${n}`, name: `steambot-2025010${n}-101010-abc${n}.sbk`, size: 2048, createdAt: Date.now() - n * 86400000, reason: 'weekly' }));

    const ctx = {
        config: { version: 'v2.0.0', telegramToken: '1:TEST', admins, viewers },
        timers: { sendRetries: [5, 5, 5], refuseCooldown: 3600000, watchdogInterval: 60000, ...timers },
        limits: { slots: 32 }, shuttingDown: false, calls, net, logged, eventList: events, chatLog: chat,
        deps: { TelegramBot: fakeBotClass(net) },
        redact: { clean: t => String(t).replaceAll('hunter2', '••••') },
        log: Object.assign(m => logged.push(m), {
            info: m => logged.push(m), warn: m => logged.push(m), error: m => logged.push(m),
            recent: (n, { match } = {}) => Array.from({ length: 30 }, (_, i) => ({ t: Date.now(), level: 'info', text: `line ${i} ${match || ''}` }))
        }),
        chat: { log: (from, text, via) => chat.push({ from, text, via }) },
        events: {
            add: (type, text, o) => events.push({ t: Date.now(), type, text, level: 'info', account: null, ...o }),
            list: ({ limit = 20, offset = 0 }) => {
                const all = [...events, ...Array.from({ length: 25 }, (_, i) => ({ t: Date.now(), type: 'login', account: 'acc1', level: 'error', text: `event ${i}` }))];
                return { items: all.slice(offset, offset + limit), total: all.length };
            }
        },
        settings: {
            get: k => values[k],
            set(k, v) { did('setting', k, v); if (choices[k] && v !== '23-7' && !choices[k].map(String).includes(String(v))) throw userError('bad value'); values[k] = v; },
            describe: () => Object.keys(values).map(key => ({ key, label: `Label ${key}`, type: choices[key] ? 'choice' : 'bool', choices: choices[key], value: values[key] }))
        },
        library: {
            label: id => (id === 1000 ? `Counter-Strike (${id})` : String(id)), name: id => (id === 1000 ? 'Counter-Strike' : null), isFree: id => id === 1002,
            fetchOwned: async acc => ({ games: acc.s.games.slice(0, 4), owned: new Map([[1000, { playtime_forever: 120 }], [1001, { playtime_forever: 90 }]]) })
        },
        stats: {
            collect: async () => did('collect'),
            forAccount: () => ({ updated: Date.now(), total: 600, today: 60, last7: 300, last30: 600, games: [{ id: 1000, name: 'x', minutes: 120, today: 10, last7: 20, last30: 30 }] }),
            global: () => ({ total: 1200, today: null, last7: 10, last30: 20, accounts: list.map(a => ({ name: a.username, total: 600, last7: 5 })), topGames: [{ id: 1000, name: 'Counter-Strike', minutes: 120 }] }),
            series: (name, days) => Array.from({ length: days }, (_, i) => ({ day: `d${i}`, minutes: i * 10 }))
        },
        accounts: {
            list: () => [...list], get,
            resolve: arg => (['all', 'todas', 'todos'].includes(arg.toLowerCase()) ? [...list] : get(arg) ? [get(arg)] : null),
            add(a) { did('add', a); list.push(make(a.username)); },
            remove(name) { did('remove', name); list = list.filter(a => a.username !== name); },
            setPassword: (n, p) => did('password', n, p), setSecret: (n, s) => { did('secret', n, s); get(n).s.hasSecret = !!s; },
            startIdling: l => { did('start', l.length); each(l, s => { s.idling = true; }); }, stopIdling: l => { did('stop', l.length); each(l, s => { s.idling = false; }); },
            restart: l => did('restart', l.length),
            setPersona: (l, p) => { did('persona', p); each(l, s => { s.persona = p; }); }, setTitle: (l, t) => { did('title', t); each(l, s => { s.customTitle = t; }); },
            setKick: (l, v) => { did('kick', v); each(l, s => { s.kick = v === undefined ? !s.kick : v; }); },
            addGames(a, ids) { did('addGames', ids); const done = ids.filter(i => !a.s.games.includes(i)); a.s.games.push(...done); return { done, skipped: ids.filter(i => !done.includes(i)).map(id => ({ id, reason: 'already added' })) }; },
            removeGames(a, ids) { did('removeGames', ids); const done = ids.filter(i => a.s.games.includes(i)); a.s.games = a.s.games.filter(i => !ids.includes(i)); return { done, skipped: ids.filter(i => !done.includes(i)).map(id => ({ id, reason: 'not in list' })) }; },
            setPriority: (a, id, p) => { did('priority', id, p); a.s.priorities = { ...a.s.priorities, [id]: p }; },
            setRotation: (l, h) => { did('rotation', h); each(l, s => { s.rotationSource = h === null ? 'global' : h ? 'account' : 'off'; s.rotationHours = h || 0; }); },
            setGlobalRotation: v => { did('globalRotation', v); rotation = v; }, rotationEnabled: () => rotation,
            fillGames: async () => { did('fill'); return { added: [1000], claimed: [], maxGames: 32 }; },
            submitCode: (a, code) => { did('code', code); a.s.guard = null; return true; }
        },
        backup: {
            list: () => backups, create: async r => { did('backup', r); return backups[0]; }, verify: async n => { did('verify', n); return { ok: true, accounts: 2, sessions: 1 }; },
            restore: async n => did('restore', n), forgetAccount: async n => { did('forget', n); return { backup: backups[0], removed: 2 }; }, removeAll: async () => { did('removeBackups'); backups = []; }
        },
        updater: { running: false, result: { code: 10, out: 'Already up to date.' }, run: async () => { did('update'); return ctx.updater.result; }, info: () => ({ version: 'v2.0.0', commit: 'abc1234', subject: 'x', history: [{ at: Date.now(), from: 'a', to: 'b', status: 'installed' }] }) },
        health: { report: () => ({ level: 'warn', checks: [{ name: 'Disk', level: 'warn', text: '10 MB free', hint: 'free some' }, { name: 'Clock', level: 'ok', text: 'Correct' }], system: { rssMB: 60, cpuPercent: 3, tempC: null, diskFreeMB: 9000, uptimeMs: 5e6, hostUptimeMs: 9e6 } }) },
        restart: async (reason, options) => did('exit', reason, options)
    };
    const tg = ctx.telegram = createTelegram(ctx);
    let id = 0;
    const press = (data, { from = 1, chat: c = from, message = 50 } = {}) => {
        const mark = [net.answers.length, net.edits.length, net.sent.length];
        return tg.handleCallback({ id: `q${++id}`, from: { id: from }, data, message: { message_id: message, chat: { id: c, type: c < 0 ? 'group' : 'private' } } })
            .then(() => ({ answers: net.answers.slice(mark[0]), edits: net.edits.slice(mark[1]), sent: net.sent.slice(mark[2]) }));
    };
    const say = async (text, { from = 1, chat: c = from, ...extra } = {}) => {
        const mark = net.sent.length;
        await tg.handleMessage({ message_id: ++id, text, from: { id: from }, chat: { id: c, type: c < 0 ? 'group' : 'private' }, ...extra });
        return net.sent.slice(mark).map(m => m.text).join('\n');
    };
    const names_ = () => calls.map(c => c[0]);
    return { ctx, net, tg, press, say, calls, did: names_ };
}

const buttonsOf = m => ((m && m.markup && m.markup.inline_keyboard) || []).flat();
const yes = r => buttonsOf(r.edits[0]).find(b => b.callback_data.startsWith('y:')).callback_data;

// ---------- Every button ----------
/** Opens every screen that can be reached from the dashboard, pressing each different button once. */
async function crawl(s, from) {
    const seen = new Set();
    const confirmations = [];
    const queue = ['d'];
    while (queue.length) {
        const data = queue.shift();
        if (seen.has(data)) continue;
        seen.add(data);
        const r = await s.press(data, { from });
        assert.strictEqual(r.answers.length, 1, `${data}: answered exactly once`);
        assert.ok(!r.answers[0].alert, `${data}: ${r.answers[0].text}`);
        assert.ok(r.edits.length === 1 || r.sent.length === 1, `${data}: does something`);
        for (const b of buttonsOf(r.edits[0])) {
            assert.ok(b.text.trim(), `${data}: button without text`);
            assert.ok(Buffer.byteLength(b.callback_data) <= 64, `${b.callback_data} is too long`);
            if (b.callback_data.startsWith('y:')) confirmations.push(data);
            else queue.push(b.callback_data);
        }
        assert.ok(seen.size < 2000, 'the crawl does not end');
    }
    return { seen, confirmations };
}

test('every button reachable by an admin works, and every route can be reached', async () => {
    const s = setup();
    const { seen, confirmations } = await crawl(s, 1);
    const keys = new Set([...seen].map(d => d.split(':')[0]));
    const { createMenus } = require('../../src/telegram/menus');
    const { routes } = createMenus(s.ctx, require('../../src/telegram/actions').createActions(s.ctx));
    assert.deepStrictEqual(Object.keys(routes).filter(k => !keys.has(k)), [], 'routes without any button');
    assert.deepStrictEqual([...new Set(confirmations.map(d => d.split(':')[0]))].sort(), ['br', 'bx', 'gr', 'ra', 'rm', 'so', 'sx', 'uc']);
    // nothing dangerous happened without the confirmation
    for (const name of ['remove', 'removeGames', 'removeBackups', 'restore', 'update', 'exit', 'stopAll']) assert.ok(!s.did().includes(name), name);
    assert.ok(!s.calls.some(c => c[0] === 'stop' && c[1] > 1));
    assert.deepStrictEqual(s.ctx.logged.filter(l => /❌|undefined/.test(l)), []);
    for (const m of [...s.net.edits, ...s.net.sent]) assert.ok(!/undefined|NaN|\[object|null/.test(m.text), m.text);
});

test('a viewer only finds buttons that work and none that change anything', async () => {
    const s = setup();
    const { seen } = await crawl(s, 2);
    assert.ok(seen.size > 20);
    assert.deepStrictEqual(s.calls, []);
});

test('menus work without accounts, backups or games', async () => {
    const s = setup({ names: [] });
    s.ctx.backup.list = () => [];
    await crawl(s, 1);
    const empty = setup({ games: 0 });
    await crawl(empty, 1);
});

test('dangerous buttons run once, only after the confirmation', async () => {
    const s = setup();
    const id = f.shortId('acc1');
    for (const [route, name] of [['so', 'stop'], ['ra', 'restart'], [`gr:${id}:1000`, 'removeGames'], [`sx:${id}`, 'secret'], ['uc', 'update'],
        [`br:${f.shortId(s.ctx.backup.list()[0].name)}`, 'restore'], ['bx', 'removeBackups'], [`rm:${id}`, 'remove']]) {
        const first = await s.press(route);
        assert.ok(!s.did().includes(name), `${name} waits for the confirmation`);
        const code = yes(first);
        await s.press(code);
        assert.strictEqual(s.did().filter(n => n === name).length, 1, name);
        const again = await s.press(code);
        assert.strictEqual(s.did().filter(n => n === name).length, 1, `${name} only once`);
        assert.match(again.answers[0].text, /expired or was already used/);
    }
    assert.deepStrictEqual(s.calls.find(c => c[0] === 'exit'), ['exit', 'backup restored', { discardState: true }]);
});

test('a confirmation pressed twice at the same time runs once', async () => {
    const s = setup();
    const code = yes(await s.press('so'));
    await Promise.all([s.press(code), s.press(code)]);
    assert.strictEqual(s.did().filter(n => n === 'stop').length, 1);
    assert.strictEqual(s.net.answers.length, 3);
});

test('a confirmation expires, and belongs to who asked', async () => {
    const s = setup({ admins: [1, 3], timers: { confirmTimeout: 20 } });
    const code = yes(await s.press('so', { chat: -5 }));
    assert.match((await s.press(code, { from: 3, chat: -5 })).answers[0].text, /Only the person who asked/);
    await tick(40);
    const late = await s.press(code, { chat: -5 });
    assert.match(late.answers[0].text, /expired/);
    assert.match(late.edits[0].text, /SteamBot v2/, 'the dead buttons are replaced');
    assert.deepStrictEqual(s.calls, []);
});

test('buttons keep working after a restart; the ones of a removed account say so', async () => {
    const before = setup();
    const data = buttonsOf((await before.press('al:0')).edits[0]).find(b => b.text.includes('acc1')).callback_data;
    const after = setup();
    assert.match((await after.press(data)).edits[0].text, /^👤 acc1/);
    await after.say('/removeaccount acc1 confirm');
    const gone = await after.press(data);
    assert.ok(gone.answers[0].alert);
    assert.match(gone.answers[0].text, /no longer in the bot/);
    assert.match(gone.edits[0].text, /Accounts \(1\)/);
    assert.match((await after.press('y:oldcode')).answers[0].text, /expired/);
    assert.match((await after.press('whatever:1')).answers[0].text, /another version/);
    assert.match((await after.press('constructor')).answers[0].text, /another version/);
});

test('forged button data is refused', async () => {
    const s = setup();
    const id = f.shortId('acc1');
    for (const data of [`as:${id}:7`, `gp:${id}:1000:best`, `gp:${id}:-1:high`, `rs:${id}:3`, `ps:${id}:x`, 'sv:rotationHours:99', 'sv:nothing:1', `gd:${id}:5`, 'sr:', '']) {
        const r = await s.press(data);
        assert.ok(r.answers[0].alert, data);
    }
    assert.deepStrictEqual(s.calls, []);
});

// ---------- Who may do what ----------
test('strangers are refused on every path, and not answered again right away', async () => {
    const s = setup();
    assert.match(await s.say('/status', { from: 9 }), /not allowed/);
    assert.strictEqual(await s.say('/status', { from: 9 }), '');
    for (const data of ['d', 'so', 'y:x']) {
        const r = await s.press(data, { from: 9 });
        assert.ok(r.answers[0].alert && /not allowed/.test(r.answers[0].text));
        assert.strictEqual(r.edits.length, 0);
    }
    // the person counts, not the chat where the button is
    assert.match((await s.press('d', { from: 9, chat: -5 })).answers[0].text, /not allowed/);
    assert.ok(s.ctx.logged.some(l => l.includes('user 9')));
});

test('viewers can read but not change anything', async () => {
    const s = setup();
    for (const cmd of ['/status', '/hours', '/listgames', '/dashboard', '/accounts', '/account acc1', '/games acc1', '/statistics', '/health', '/events', '/alerts', '/settings', '/help', '/start']) {
        assert.doesNotMatch(await s.say(cmd, { from: 2 }), /read-only/, cmd);
    }
    const commands = require('../../src/telegram/commands').createCommands(s.ctx, require('../../src/telegram/actions').createActions(s.ctx), {});
    for (const cmd of commands.names().filter(n => commands.get(n).admin)) assert.match(await s.say(`${cmd} acc1 x`, { from: 2 }), /read-only/, cmd);
    for (const cmd of ['/start acc1', '/settings autoBackup off']) assert.match(await s.say(cmd, { from: 2 }), /read-only/);
    assert.deepStrictEqual(s.calls, []);
    assert.doesNotMatch(await s.say('/help', { from: 2 }), /\/removeaccount|\/update/);
    const id = f.shortId('acc1');
    for (const data of ['sa', 'so', `rm:${id}`, 'l:0', 'b', 'uc', 'sv:autoBackup:0']) assert.match((await s.press(data, { from: 2 })).answers[0].text, /read-only/, data);
    assert.deepStrictEqual(s.calls, []);
});

test('secrets: deleted, refused in groups and from the home dashboard', async () => {
    const s = setup();
    for (const cmd of ['/addaccount new hunter2', '/setpassword acc1 hunter2', `/secret acc1 ${SECRET}`]) {
        const deleted = s.net.deleted.length;
        assert.match(await s.say(cmd, { chat: -5 }), /private chat/);
        assert.strictEqual(s.net.deleted.length, deleted + 1);
        assert.match(await s.say(cmd, { local: true }), /only works from Telegram/);
        assert.strictEqual(s.net.deleted.length, deleted + 1);
    }
    assert.deepStrictEqual(s.calls, []);
    await s.say('/setpassword acc1 hunter2 with spaces');
    assert.deepStrictEqual(s.calls, [['password', 'acc1', 'hunter2 with spaces']]);
    s.net.deleteFail = true;
    assert.match(await s.say('/addaccount new hunter2'), /Delete it yourself/);
    assert.ok(!JSON.stringify(s.ctx.eventList).includes('hunter2'));
});

test('groups: other bots and normal conversation are ignored', async () => {
    const s = setup();
    s.tg.start();
    await tick(20);
    assert.strictEqual(await s.say('/stop@other_bot all', { chat: -5 }), '');
    assert.strictEqual(await s.say('good morning', { chat: -5 }), '');
    assert.strictEqual(await s.say('hello', { from: 9, chat: -6 }), '');
    assert.match(await s.say('/stop@my_bot all', { chat: -5 }), /Idling stopped/);
    await s.tg.stop();
});

// ---------- Commands ----------
test('v1 commands keep their replies', async () => {
    const s = setup({ names: ['acc1'], games: 3 });
    const expected = [
        ['/status', /^🚀 Status \(v2\.0\.0\):\nAnti-ban: off\nRAM: \d+ MB \| Uptime: [\d.]+ h\n\n👥 Accounts:\nacc1: 🟢 online \| idling on \| ✔ 0 min ago \| 🔑 \| 2FA auto/],
        ['/hours', /^⏱️ Hours:\n\n👤 acc1:\n• Counter-Strike \(1000\): 2\.0 h\n• 1001: 1\.5 h\n• 1002: 0\.0 h$/],
        ['/listgames', /^📋 Games:\n👤 acc1:\n🎮 Counter-Strike \(1000\)\n🎮 1001/],
        ['/antiban', /^🔄 Anti-ban mode enabled\./], ['/mod antiban', /Anti-ban mode disabled\./], ['/mod', /Use: \/antiban/],
        ['/start acc1', '🚀 Idling started for acc1.'], ['/stop ALL', '🛑 Idling stopped for ALL.'], ['/stop nobody', '❌ Account not found.'], ['/stop', /Available commands/],
        ['/restart acc1', '🔁 Restarting login for 1 account(s).'], ['/restart', '❌ Use: /restart <username|all>'],
        ['/addgame acc1 440,570 1000', '✅ 440, 570 added to acc1.\n⚠️ Skipped: 1000 (already added)'], ['/addgame acc1 abc', /Invalid command\. Use: \/addgame/],
        ['/removegame acc1 440', '✅ 440 removed from acc1.'], ['/removegame acc1 999', '⚠️ Skipped: 999 (not in list)'],
        ['/fillgames', '❌ Use: /fillgames <username|all>'], ['/fillgames acc1', /Filling the game slots of acc1[\s\S]*👤 acc1: ✅ \+1 games \(4\/32\)/],
        ['/code acc1 !!', /Invalid code/], ['/code acc1 ab12c', '✅ Code sent for account acc1.'], ['/code acc1 ab12c', 'ℹ️ No pending code for acc1.'],
        ['/secret acc1 nope', /Invalid shared secret/], [`/secret acc1 ${SECRET}`, /Shared secret saved for acc1/], ['/secret acc1 off', '✅ Shared secret removed from acc1.'],
        ['/persona acc1 away', '✅ Status away applied to 1 account(s).'], ['/persona acc1 bogus', /Use: \/persona <username\|all> <online\|away/],
        ['/title acc1 Hello  world', '✅ Title "Hello world" applied.'], ['/title acc1 off', '✅ Title removed.'],
        ['/kick acc1', 'acc1: kick other sessions ON'], ['/kickothers acc1', 'acc1: kick other sessions OFF'],
        ['/addaccount acc1 x', '❌ Account acc1 already exists.'], ['/addaccount all x', /reserved/], ['/addaccount acc2 pw', /Account acc2 added, logging in/],
        ['/removeaccount acc2', /To confirm: \/removeaccount acc2 confirm/], ['/removeaccount acc2 confirm', /^🗑️ Account acc2 removed\.\n💾 2 old backup/],
        ['/update', '🔄 Checking for updates...\nAlready up to date.'], ['/help', /Available commands/], ['/bogus', /Unknown command/], ['hello', /Unknown command/]
    ];
    for (const [text, reply] of expected) {
        const got = await s.say(text);
        if (reply instanceof RegExp) assert.match(got, reply, text); else assert.strictEqual(got, reply, text);
    }
});

test('new commands', async () => {
    const s = setup();
    for (const [text, reply] of [
        ['/start', /SteamBot v2/], ['/dashboard', /SteamBot v2/], ['/accounts', /Accounts \(2\)/], ['/account ACC1', /^👤 acc1/], ['/account nobody', /not found/],
        ['/games', /Accounts/], ['/games acc1', /40 games/], ['/statistics', /Statistics/], ['/statistics acc1', /^⏱️ acc1/], ['/health', /Health/],
        ['/logs', /Log/], ['/logs errors', /Warnings and errors/], ['/logs acc1', /Log of acc1/], ['/events acc1', /Events of acc1/], ['/events errors', /errors/], ['/alerts', /Alerts/],
        ['/settings', /Settings/], ['/settings autobackup off', /✅ Label autoBackup: off/], ['/settings rotationHours 7', /❌ bad value/], ['/settings nope 1', /Unknown setting/],
        ['/settings QuietHours 23-7', /23:00 to 07:00/],
        ['/priority acc1 1001 high', /high priority/], ['/priority acc1 5 high', /not in the list/], ['/priority acc1 1001 max', /Use: \/priority/],
        ['/rotation on', /rotation on/], ['/rotation acc1 8', /every 8 h/], ['/rotation all off', /: off/], ['/rotation acc1 global', /general setting/], ['/rotation', /Use: \/rotation/],
        ['/backup', /Backups/], ['/backup create', /Backup created/], ['/backup verify 1', /can be restored/], ['/backup verify 9', /Use: \/backup/], ['/backup nope', /Use: \/backup/],
        ['/backup restore 2', /To confirm: \/backup restore steambot-20250102-101010-abc2\.sbk confirm/],
        ['/backup restore steambot-20250102-101010-abc2.sbk confirm', /restored/], ['/backup delete', /To confirm/], ['/backup delete confirm', /deleted/]
    ]) assert.match(await s.say(text), reply, text);
    assert.deepStrictEqual(s.calls.filter(c => c[0] === 'rotation').map(c => c[1]), [8, 0, null]);
    assert.deepStrictEqual(s.calls.find(c => c[0] === 'restore'), ['restore', 'steambot-20250102-101010-abc2.sbk']);
});

test('/update: result first, then the restart; failures do not restart', async () => {
    const s = setup();
    s.ctx.updater.result = { code: 0, out: 'v2.0.1' };
    assert.match(await s.say('/update'), /🆕 v2\.0\.1\n♻️ Restarting/);
    assert.deepStrictEqual(s.calls.pop(), ['exit', 'update', undefined]);
    s.ctx.updater.result = { code: 1, out: 'npm failed' };
    assert.match(await s.say('/update'), /Update failed[\s\S]*npm failed/);
    assert.strictEqual(s.calls.pop()[0], 'update');
    s.ctx.updater.running = true;
    assert.match(await s.say('/update'), /already running/);
});

test('unexpected errors are logged, and the user only sees a short message', async () => {
    const s = setup();
    const broken = () => { throw new Error('EACCES /home/pi/secret/path hunter2'); };
    s.ctx.accounts.restart = broken;
    s.ctx.health.report = broken;
    assert.strictEqual(await s.say('/restart acc1'), '❌ Something went wrong. The details are in /logs errors');
    const r = await s.press('h');
    assert.ok(r.answers[0].alert && !r.answers[0].text.includes('EACCES'));
    assert.strictEqual(s.ctx.logged.filter(l => l.includes('EACCES')).length, 2);
    s.ctx.library.fetchOwned = async () => { throw new Error('no response from Steam'); };
    assert.match(await s.say('/hours acc1'), /acc1: ❌ no response from Steam/);
});

// ---------- Questions ----------
test('guided input: games, new account, cancel and timeout', async () => {
    const s = setup({ names: ['acc1'], timers: { questionTimeout: 60 } });
    const id = f.shortId('acc1');
    await s.press(`ga:${id}`);
    assert.ok(s.net.sent.at(-1).markup.force_reply);
    assert.match(await s.say('what'), /only game IDs/);
    assert.match(await s.say('440 https://store.steampowered.com/app/570/Dota_2/'), /440, 570 added to acc1/);
    assert.match(await s.say('440'), /Unknown command/, 'the question is answered only once');

    await s.press('na');
    assert.match(await s.say('acc1'), /already exists/);
    assert.match(await s.say('newacc'), /password of newacc/);
    assert.match(await s.say('/hunter2 x'), /Account newacc added/, 'a password can start with a slash');
    assert.deepStrictEqual(s.calls.find(c => c[0] === 'add')[1], { username: 'newacc', password: '/hunter2 x' });
    assert.strictEqual(s.net.deleted.length, 1);
    assert.ok(!JSON.stringify(s.ctx.chatLog).includes('hunter2'), 'the password is not kept in the chat log');

    await s.press(`pw:${id}`);
    assert.match(await s.say('/cancel'), /Cancelled/);
    await s.press(`pw:${id}`);
    assert.match(await s.say('/status'), /Status/, 'a command leaves the question');
    assert.match(await s.say('hunter2'), /Unknown command/);
    await s.press(`pw:${id}`);
    await tick(80);
    assert.match(await s.say('hunter2'), /expired/);
    assert.ok(!s.did().includes('password'));
    assert.match((await s.press(`pw:${id}`, { chat: -5 })).answers[0].text, /private chat/);
    assert.match((await s.press('na', { chat: -5 })).answers[0].text, /private chat/);
});

test('a question only takes the answer of the person who was asked', async () => {
    const s = setup({ admins: [1, 3] });
    await s.press(`ti:${f.shortId('acc1')}`, { chat: -5 });
    assert.strictEqual(await s.say('not mine', { from: 3, chat: -5 }), '');
    assert.match(await s.say('My title', { chat: -5 }), /My title/);
});

test('the chat log hides what the bot did not understand', async () => {
    const s = setup({ timers: { questionTimeout: 10 } });
    await s.say('/addacount acc2 hunter2');
    await s.say('hunter2');
    await s.press(`pw:${f.shortId('acc1')}`);
    await tick(30);
    await s.say('hunter2');
    await s.say('hunter2');
    await s.say('/bogus');
    await s.say('/stop acc1');
    assert.deepStrictEqual(s.ctx.chatLog.filter(m => m.from === 'me').map(m => m.text), ['/addacount ••••', '••••', '••••', '••••', '/bogus', '/stop acc1']);
});

test('removing an account also removes the backups that contain it, and says so', async () => {
    const s = setup({ names: ['acc1', 'acc2', 'acc3', 'acc4'] });
    assert.match(await s.say('/removeaccount acc1'), /^⚠️ This removes acc1 from the bot and deletes its saved session\.\nAll older backups are deleted too/);
    assert.match(await s.say('/removeaccount acc1 confirm'), /^🗑️ Account acc1 removed\./);
    const asked = await s.press(`rm:${f.shortId('acc2')}`);
    assert.match(asked.edits[0].text, /All older backups are deleted too/);
    assert.match((await s.press(yes(asked))).edits[0].text, /Account acc2 removed[\s\S]*2 old backup/);
    assert.deepStrictEqual(s.calls.map(c => c.join(' ')), ['remove acc1', 'forget acc1', 'remove acc2', 'forget acc2']);

    s.ctx.backup.forgetAccount = async () => { throw new Error('EROFS'); };
    assert.match(await s.say('/removeaccount acc3 confirm'), /^🗑️ Account acc3 removed\.\n⚠️ Old backups remain/);
    const failed = await s.press(yes(await s.press(`rm:${f.shortId('acc4')}`)));
    assert.match(failed.edits[0].text, /Account acc4 removed[\s\S]*Old backups remain/);
});

// ---------- Delivery ----------
test('send: retries as v1, gives up when it can not help', async () => {
    const s = setup();
    s.net.fail.push(new Error('EFATAL: ECONNRESET'), httpError(502), httpError(429, 'slow down', { retry_after: 0 }));
    assert.ok(await s.tg.send(1, 'hello'));
    assert.strictEqual(s.net.attempts, 4);
    for (const status of [400, 403]) {
        s.net.attempts = 0;
        s.net.fail.push(httpError(status));
        assert.strictEqual(await s.tg.send(1, 'hello'), null);
        assert.strictEqual(s.net.attempts, 1);
    }
    s.net.attempts = 0;
    s.net.fail.push(...Array.from({ length: 9 }, () => new Error('down')));
    assert.strictEqual(await s.tg.send(1, 'hello'), null);
    assert.strictEqual(s.net.attempts, 4, 'one attempt plus one for each wait');
});

test('edit: "not modified" is fine, a lost message is sent again', async () => {
    const s = setup();
    s.net.editFail.push(httpError(400, 'Bad Request: message is not modified'));
    let r = await s.press('d');
    assert.strictEqual(r.sent.length, 0);
    s.net.editFail.push(httpError(400, 'Bad Request: message to edit not found'));
    r = await s.press('d');
    assert.strictEqual(r.sent.length, 1);
    assert.ok(buttonsOf(r.sent[0]).length);
    assert.strictEqual(s.ctx.logged.length, 0);
});

test('sizes: whole MB, and GB with one decimal from 1024 MB', async () => {
    assert.deepStrictEqual([0.4, 850.4, 1023.4, 1023.6, 1024, 30548].map(f.megabytes), ['0 MB', '850 MB', '1023 MB', '1.0 GB', '1.0 GB', '29.8 GB']);
    const s = setup();
    s.ctx.health.report = () => ({ level: 'ok', checks: [], system: { rssMB: 60, diskFreeMB: 30548, uptimeMs: 0, hostUptimeMs: 0 } });
    assert.match(await s.say('/health'), /RAM 60 MB · disk 29\.8 GB free/);
});

test('long texts are split without losing or breaking anything', () => {
    const emoji = '👨‍👩‍👧😀';
    for (const text of [emoji.repeat(3000), `${'x'.repeat(3999)}😀${'y'.repeat(5000)}`, Array.from({ length: 900 }, (_, i) => `🎮 line ${i}`).join('\n'), '\u200D'.repeat(9000)]) {
        const parts = f.splitMessage(text);
        assert.ok(parts.length > 1);
        for (const p of parts) assert.ok(p.length <= 4096 && p.trim() && p.isWellFormed?.() !== false);
        assert.strictEqual(parts.join('').replaceAll('\n', ''), text.replaceAll('\n', ''));
    }
    for (const p of f.splitMessage(emoji.repeat(3000)).slice(1)) assert.ok(!/^[\u200D\uFE0F]/.test(p));
    assert.deepStrictEqual(f.splitMessage('\n \n'), []);
    const cut = f.clip('😀'.repeat(3000), 101);
    assert.ok(cut.length <= 101 && cut.endsWith('😀…'));
});

test('a slow button is answered in time and only once', async () => {
    const s = setup();
    s.ctx.accounts.fillGames = () => new Promise(resolve => setTimeout(resolve, 1700, { added: [], claimed: [], maxGames: 32 }));
    const data = `gf:${f.shortId('acc1')}`;
    const [slow, repeated] = await Promise.all([s.press(data), tick(50).then(() => s.press(data))]);
    assert.match(repeated.answers[0].text, /Still working/);
    assert.deepStrictEqual(slow.answers.map(a => a.text), ['⏳ Still working on it…', '⏳ Working…']);
    assert.strictEqual(slow.edits.length, 1);
});

test('a slow screen does not replace the one opened after it', async () => {
    const s = setup();
    const report = s.ctx.health.report();
    s.ctx.health.report = () => new Promise(resolve => setTimeout(resolve, 60, report));
    await Promise.all([s.press('h'), tick(10).then(() => s.press('al:0'))]);
    assert.deepStrictEqual(s.net.edits.map(e => e.text.split(' (')[0]), ['👥 Accounts']);
});

// ---------- Connection ----------
test('polling: status, slower when offline, replaced when stuck', async () => {
    const s = setup({ timers: { watchdogInterval: 1000000 } });
    s.tg.start();
    await tick(20);
    const [bot] = s.net.bots;
    assert.ok(bot.options.request.timeout > bot.options.polling.params.timeout * 1000, 'a dead connection is noticed');
    assert.deepStrictEqual(s.net.commands.map(c => c.commands.length > 20), [false, false]);
    assert.deepStrictEqual(s.net.commands[1].options.scope, { type: 'chat', chat_id: 2 });

    s.net.updates = [{ update_id: 7 }];
    await bot.getUpdates({ offset: 0 });
    assert.ok(s.tg.status().lastOkAt);
    for (let i = 0; i < 9; i++) bot.emit('polling_error', new Error('EFATAL: hunter2'));
    assert.strictEqual(s.tg.status().failures, 9);
    assert.strictEqual(s.tg.status().lastError, 'EFATAL: ••••');
    assert.strictEqual(bot.options.polling.interval, 30000);
    await bot.getUpdates({ offset: 8 });
    assert.strictEqual(bot.options.polling.interval, 1000);
    assert.strictEqual(s.tg.status().failures, 0);
    await s.tg.stop();
    assert.strictEqual(s.net.polls.length, 2, 'already confirmed: no extra request');
});

test('the watchdog replaces a stopped connection and keeps its place', async () => {
    const s = setup({ timers: { watchdogInterval: 20 } });
    s.tg.start();
    s.net.updates = [{ update_id: 7 }];
    await s.net.bots[0].getUpdates({ offset: 0 });
    await tick(30);
    assert.strictEqual(s.net.bots.length, 1, 'a healthy one stays');
    s.net.bots[0].active = false;
    await tick(40);
    assert.strictEqual(s.net.bots.length, 2);
    assert.strictEqual(s.net.bots[1].options.polling.params.offset, 8);
    assert.strictEqual(s.net.bots[0].listenerCount('message'), 0);
    assert.ok(s.tg.status().polling);
    // the last command is confirmed, or Telegram would send it again after a restart
    await s.tg.stop();
    assert.deepStrictEqual(s.net.polls.at(-1), { offset: 8, limit: 1, timeout: 0 });
});

test('the menu shown by Telegram only has real commands', () => {
    const s = setup();
    const actions = require('../../src/telegram/actions').createActions(s.ctx);
    const commands = require('../../src/telegram/commands').createCommands(s.ctx, actions, {});
    const listed = f.botCommands(true);
    assert.ok(listed.length <= 20);
    for (const { command, description } of listed) {
        assert.ok(commands.get(`/${command}`), command);
        assert.ok(description.length <= 256);
    }
    for (const { command } of f.botCommands(false)) assert.ok(!commands.get(`/${command}`).admin, command);
    const help = f.helpText(true);
    for (const name of commands.names()) if (!['/mod', '/kickothers'].includes(name)) assert.ok(help.includes(`\n${name}`), name);
});
