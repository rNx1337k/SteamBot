'use strict';
// Steam engine: slots and rotation, sessions, login queue and recovery, against a fake Steam.
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TIMERS, LIMITS, ConfigError, buildPaths } = require('../../src/config');
const { createRedactor } = require('../../src/redact');
const { createLibrary } = require('../../src/steam/library');
const { createAccountManager } = require('../../src/steam/manager');
const { isUsableToken } = require('../../src/steam/tokens');
const { LoginQueue } = require('../../src/steam/queue');
const { retryPlan } = require('../../src/steam/retry');
const G = require('../../src/steam/games');
const { createFakeSteam, E } = require('../helpers/fake-steam');

const MIN = 60000;
const HOUR = 60 * MIN;
const SECRET = Buffer.alloc(20, 7).toString('base64');
const OTHER_SECRET = Buffer.alloc(20, 9).toString('base64');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);

async function waitFor(fn, what, timeout = 4000) {
    const end = Date.now() + timeout;
    while (!fn()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what || fn}`);
        await sleep(5);
    }
}

const open = [];
afterEach(async () => {
    for (const bot of open.splice(0)) await bot.close();
});

/** accounts: list for accounts.json, a string written as it is, or null for no file. */
function setup({ accounts = [{ username: 'acc1', password: 'pw-acc1', games: [730] }], steam = {}, timers = {}, settings = {}, files = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-unit-'));
    const paths = buildPaths(dir);
    fs.mkdirSync(paths.tokens, { recursive: true });
    if (accounts !== null) fs.writeFileSync(paths.accounts, typeof accounts === 'string' ? accounts : JSON.stringify({ accounts }));
    const fake = createFakeSteam(steam);
    for (const [name, content] of Object.entries(typeof files === 'function' ? files(fake) : files)) fs.writeFileSync(path.join(dir, name), content);
    const values = { 'alerts.errors': true, offlineMinutes: 30, rotationHours: 4, ...settings };
    const bot = { dir, paths, steam: fake, values, notices: [], events: [], lines: [] };
    const log = text => bot.lines.push(text);
    log.info = log.warn = log.error = log;
    const redact = createRedactor();
    const ctx = bot.ctx = {
        config: { paths }, limits: LIMITS, shuttingDown: false, log, redact,
        timers: {
            ...TIMERS, loginGap: 5, probeInterval: HOUR, probeTimeout: 60, watchdogInterval: HOUR, shutdownGrace: 100,
            resetDelay: 10, resumeDelay: 10, tokenRetry: 10, wrongCodeWait: 5, ...timers
        },
        deps: { SteamUser: fake.SteamUser, SteamTotp: fake.SteamTotp },
        settings: { get: key => values[key] },
        events: { add: (type, text, options) => bot.events.push({ type, text, ...options }) },
        notify: (type, text, options) => { bot.notices.push({ type, text, ...options }); }
    };
    ctx.library = createLibrary(ctx);
    ctx.accounts = createAccountManager(ctx);
    bot.start = () => { ctx.accounts.load(); ctx.accounts.start(); return bot; };
    bot.acc = name => ctx.accounts.get(name);
    bot.file = () => JSON.parse(fs.readFileSync(paths.accounts, 'utf8')).accounts;
    bot.told = text => bot.notices.filter(n => n.text.includes(text)).length;
    bot.online = (...names) => waitFor(() => names.every(n => bot.steam.client(n) && bot.steam.client(n).gamesLog.length), `login of ${names}`);
    bot.close = async () => {
        ctx.shuttingDown = true;
        await ctx.accounts.shutdown();
        fake.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    };
    open.push(bot);
    return bot;
}

describe('slots, priority and rotation', () => {
    const pick = options => G.pickGames({ slots: 3, ...options });

    test('sanitizes what is written by hand', () => {
        assert.deepEqual(G.sanitizeGames(['730', 730, -1, 0, 1.5, 'x', null, 2 ** 32, 440]), [730, 440]);
        assert.deepEqual(G.sanitizeGames(undefined), []);
        assert.deepEqual(G.sanitizeGames('730'), []);
        assert.equal(G.sanitizeGames(range(1, 300), 200).length, 200);
        assert.equal(G.gameSlots('  '), 32);
        assert.equal(G.gameSlots('hello'), 31);
        assert.equal(G.priorityOf({ 1: 'constructor' }, 1), 'normal');
        assert.equal(G.priorityOf(null, 1), 'normal');
    });

    test('without rotation: priority first, then the configured order', () => {
        assert.deepEqual(pick({ games: [1, 2] }), { playing: [1, 2], waiting: [] });
        assert.deepEqual(pick({ games: [1, 2, 3, 4, 5] }), { playing: [1, 2, 3], waiting: [4, 5] });
        assert.deepEqual(pick({ games: [1, 2, 3, 4, 5], priorities: { 5: 'high', 1: 'low' } }), { playing: [2, 3, 5], waiting: [1, 4] });
        assert.deepEqual(pick({ games: [1, 2, 3, 4], priorities: { 1: 'high', 2: 'high', 3: 'high', 4: 'high' } }).waiting, [4]);
        assert.deepEqual(pick({ games: [], slots: 32 }), { playing: [], waiting: [] });
        assert.deepEqual(pick({ games: [1], slots: 0 }), { playing: [], waiting: [1] });
    });

    // Runs `rounds` turns and returns how many each game got
    function simulate({ games, priorities, slots, rounds }) {
        const count = new Map(games.map(id => [id, 0]));
        let turns = new Map();
        for (let i = 0; i < rounds; i++) {
            const { playing, waiting } = G.pickGames({ games, priorities, slots, rotating: true, turns });
            assert.equal(playing.length, Math.min(slots, games.length));
            assert.equal(playing.length + waiting.length, games.length);
            for (const id of playing) count.set(id, count.get(id) + 1);
            turns = G.countTurn({ games, priorities, turns, played: playing });
        }
        return count;
    }

    test('rotation gives every game the same time', () => {
        const count = simulate({ games: range(1, 40), slots: 32, rounds: 40 });
        assert.deepEqual(new Set(count.values()), new Set([32]));
    });

    test('high priority never rotates out and low gets half the turns', () => {
        const count = simulate({ games: [1, 2, 3, 4], priorities: { 1: 'high', 4: 'low' }, slots: 2, rounds: 100 });
        assert.equal(count.get(1), 100);
        assert.equal(count.get(2), 40);
        assert.equal(count.get(3), 40);
        assert.equal(count.get(4), 20);
    });

    test('a change in the middle of a turn does not move the games that are running', () => {
        const turns = new Map([[1, 1], [2, 1], [3, 0], [4, 0]]);
        assert.deepEqual(G.pickGames({ games: [1, 2, 3, 4, 5], slots: 2, rotating: true, keep: [3, 4], turns }).playing, [3, 4]);
        assert.deepEqual(G.pickGames({ games: [1, 2, 3, 4], priorities: { 1: 'high' }, slots: 2, rotating: true, keep: [3, 4], turns }).playing, [1, 3]);
        assert.deepEqual(G.pickGames({ games: [1, 2, 4], slots: 2, rotating: true, keep: [3, 4], turns }).playing, [1, 4]);
    });

    test('a new game does not take over the slots until it catches up', () => {
        const games = [1, 2, 3];
        const turns = G.countTurn({ games, turns: new Map([[1, 50], [2, 50]]), played: [3] });
        assert.deepEqual([...turns], [[1, 50], [2, 50], [3, 51]]);
        assert.deepEqual([...G.countTurn({ games: [1], turns, played: [1] })], [[1, 51]]);
    });

    test('the inputs are never changed', () => {
        const games = Object.freeze([1, 2, 3, 4]);
        const turns = new Map();
        G.pickGames({ games, slots: 2, rotating: true, keep: Object.freeze([2]), turns, priorities: Object.freeze({ 3: 'high' }) });
        G.countTurn({ games, turns, played: Object.freeze([1]) });
        assert.equal(turns.size, 0);
    });

    test('the rotation of an account wins over the global one', () => {
        assert.deepEqual(G.rotationOf(undefined, false, 4), { hours: 0, source: 'off' });
        assert.deepEqual(G.rotationOf(undefined, true, 4), { hours: 4, source: 'global' });
        assert.deepEqual(G.rotationOf(8, false, 4), { hours: 8, source: 'account' });
        assert.deepEqual(G.rotationOf(0, true, 4), { hours: 0, source: 'account' });
        assert.deepEqual(G.rotationOf('8', true, 4), { hours: 4, source: 'global' });
    });
});

describe('small parts', () => {
    test('retry delays', () => {
        const delay = (name, options) => retryPlan(E, E[name], options).delay;
        assert.equal(delay('InvalidPassword'), 6 * HOUR);
        assert.equal(delay('LoggedInElsewhere'), 5 * MIN);
        assert.equal(delay('LoggedInElsewhere', { kick: true }), MIN);
        assert.equal(delay('LogonSessionReplaced'), 2 * MIN);
        assert.equal(delay('RateLimitExceeded'), 45 * MIN);
        assert.equal(delay('AccountLoginDeniedThrottle'), 45 * MIN);
        assert.equal(delay('AccountDisabled'), 12 * HOUR);
        assert.deepEqual([0, 1, 2, 3, 4, 5, 5000].map(attempts => retryPlan(E, undefined, { attempts }).delay),
            [30000, 60000, 120000, 240000, 480000, 600000, 600000]);
        assert.ok(retryPlan(E, undefined).backoff);
    });

    test('only tokens the library accepts are used', () => {
        const jwt = data => `aaaa.${Buffer.from(JSON.stringify(data)).toString('base64url')}.cccc`;
        assert.ok(isUsableToken(jwt({ iss: 'steam', sub: '1', aud: ['client'] })));
        for (const bad of ['', null, 'aaaa', 'aaaa.bbbb.cccc', jwt(null), jwt({ iss: 'other', sub: '1', aud: ['client'] }), jwt({ iss: 'steam', sub: '1', aud: ['web'] }), '\0\0\0']) {
            assert.equal(isUsableToken(bad), false, String(bad));
        }
    });

    test('login queue: one at a time, no duplicates, the ones that do not start cost nothing', async () => {
        const started = [];
        const queue = new LoginQueue(40, name => { started.push([name, performance.now()]); return name !== 'skip'; });
        for (const name of ['a', 'skip', 'b', 'a', 'gone', 'c']) queue.add(name);
        queue.remove('gone');
        await waitFor(() => started.length === 4);
        assert.deepEqual(started.map(s => s[0]), ['a', 'skip', 'b', 'c']);
        assert.ok(started[2][1] - started[0][1] >= 38);
        assert.ok(started[3][1] - started[2][1] >= 38);
        queue.add('d');
        queue.stop();
        await sleep(60);
        assert.equal(started.length, 4);
    });
});

describe('files', () => {
    test('a damaged accounts.json is repaired from its copy and the damaged one is kept', async () => {
        const copy = JSON.stringify({ accounts: [{ username: 'acc1', password: 'pw-acc1', games: [730], extra: 1 }] });
        const bot = setup({ accounts: '{"accounts": [', files: { 'accounts.json.bak': copy } }).start();
        await bot.online('acc1');
        assert.equal(bot.file()[0].extra, 1);
        assert.equal(fs.readFileSync(`${bot.paths.accounts}.damaged`, 'utf8'), '{"accounts": [');
        assert.equal(bot.told('accounts.json was damaged'), 1);
        assert.ok(bot.events.some(e => e.type === 'config'));
    });

    test('without a usable copy the bot refuses to start', () => {
        for (const options of [{ accounts: null }, { accounts: '' }, { accounts: '{}', files: { 'accounts.json.bak': 'x' } }]) {
            assert.throws(() => setup(options).ctx.accounts.load(), ConfigError);
        }
    });

    test('a damaged file never puts a password in the log, the events or the error', () => {
        const copy = JSON.stringify({ accounts: [{ username: 'acc1', password: 'pw-acc1' }] });
        const damaged = [
            '{"accounts":[{"username":"acc1","password":"FAKEpass1" "games":[]}]}',
            '{"accounts":[{"username":"acc1","password":FAKEpass1}]}',
            '{"accounts":[{"username":"acc1","password":"FAKEpass1',
            'FAKEpass1',
            '{"accounts":[\n{"password":"FAKEpass1",}]}'
        ];
        for (const text of damaged) {
            assert.throws(() => setup({ accounts: text }).ctx.accounts.load(), err => {
                assert.ok(err instanceof ConfigError);
                assert.match(err.message, /not valid JSON/);
                assert.doesNotMatch(`${err.stack} ${err.cause}`, /FAKE|pass1/);
                return true;
            });
            const bot = setup({ accounts: text, files: { 'accounts.json.bak': copy, 'boosting.json': text } }).start();
            assert.ok(bot.events.some(e => e.text.includes('accounts.json was damaged')));
            assert.doesNotMatch(JSON.stringify([bot.lines, bot.events, bot.notices]), /FAKE|pass1/);
        }
    });

    test('odd entries do not stop the others', async () => {
        const bot = setup({
            accounts: '\uFEFF' + JSON.stringify({ accounts: [null, {}, { username: 'acc1', password: 'pw', games: 'x' }, { username: 'ACC1', password: 'pw' }, { username: 12345, password: 678 }] }),
            files: { 'boosting.json': 'damaged' }
        }).start();
        await bot.online('acc1', '12345');
        assert.deepEqual(bot.ctx.accounts.list().map(a => a.username), ['acc1', '12345']);
        assert.equal(bot.told('Duplicate accounts'), 1);
        assert.deepEqual(JSON.parse(fs.readFileSync(bot.paths.boosting, 'utf8')), { boosting: true, antiBanMode: false, accounts: { acc1: true, 12345: true } });
    });

    test('the state of version 1 is kept', () => {
        const bot = setup({
            accounts: [{ username: 'acc1', password: 'p' }, { username: 'acc2', password: 'p' }],
            files: { 'boosting.json': JSON.stringify({ boosting: false, antiBanMode: true, accounts: { acc1: true } }) }
        });
        bot.ctx.accounts.load();
        assert.equal(bot.acc('acc1').idling, true);
        assert.equal(bot.acc('acc2').idling, false);
        assert.equal(bot.ctx.accounts.rotationEnabled(), true);
    });

    test('a change that cannot be saved is reported', async () => {
        const bot = setup().start();
        fs.rmSync(bot.paths.accounts);
        fs.mkdirSync(bot.paths.accounts);
        bot.ctx.accounts.setPersona(bot.ctx.accounts.list(), 'away');
        assert.equal(bot.told('Could not save accounts.json'), 1);
    });

    test('nothing is written over restored files', () => {
        const bot = setup().start();
        const before = fs.readFileSync(bot.paths.accounts, 'utf8');
        bot.ctx.discardState = true;
        bot.ctx.accounts.setTitle(bot.ctx.accounts.list(), 'x');
        assert.equal(fs.readFileSync(bot.paths.accounts, 'utf8'), before);
    });
});

describe('sessions', () => {
    test('the token of the first login is used after a restart, also from the .bak', async () => {
        const bot = setup().start();
        await bot.online('acc1');
        assert.equal(bot.told('Session for acc1 saved'), 1);
        assert.equal(bot.acc('acc1').snapshot().hasSession, true);
        const file = path.join(bot.paths.tokens, 'acc1.token');
        fs.copyFileSync(file, `${file}.bak`);
        fs.writeFileSync(file, '\0\0\0\0');     // power cut in the middle of a write
        bot.ctx.accounts.restart(bot.ctx.accounts.list());
        await waitFor(() => bot.steam.logins.length === 2);
        await bot.online('acc1');
        assert.deepEqual(bot.steam.logins.map(l => l.token), [false, true]);
        assert.deepEqual(bot.steam.problems, []);
    });

    test('a damaged session falls back to the password', async () => {
        const bot = setup({ files: { 'data/tokens/acc1.token': 'aaaa.bbbb.cccc' } }).start();
        await bot.online('acc1');
        assert.deepEqual(bot.steam.logins.map(l => l.token), [false]);
    });

    test('a rejected session is deleted and the password is used right away', async () => {
        const bot = setup({ steam: { acc1: { rejectToken: true } }, files: fake => ({ 'data/tokens/acc1.token': fake.tokenFor('acc1') }) }).start();
        await bot.online('acc1');
        assert.deepEqual(bot.steam.logins.map(l => l.token), [true, false]);
        assert.ok(bot.events.some(e => e.type === 'session' && e.level === 'warn'));
    });

    test('a session revoked while running does not wait 6 hours', async () => {
        const bot = setup().start();
        await bot.online('acc1');       // password login: the token came from Steam in this same run
        bot.steam.drop('acc1', E.InvalidPassword);
        await waitFor(() => bot.steam.logins.length === 2);
        await bot.online('acc1');
        assert.equal(bot.steam.logins[1].token, false);
    });

    test('no password and no session: no login is tried', async () => {
        const bot = setup({ accounts: [{ username: 'acc1', games: [730] }] }).start();
        await waitFor(() => bot.told('No password saved') === 1);
        assert.equal(bot.steam.logins.length, 0);
        assert.equal(bot.acc('acc1').snapshot().problems[0].level, 'bad');
        bot.ctx.accounts.setPassword('acc1', 'new-pw');
        await bot.online('acc1');
    });

    test('Steam Guard: wrong email code, then the right one', async () => {
        const bot = setup({ steam: { acc1: { guard: 'email' } } }).start();
        const { accounts } = bot.ctx;
        await waitFor(() => bot.told('Steam Guard code (email example.com) needed for acc1') === 1);
        assert.equal(bot.acc('acc1').snapshot().state, 'waiting-code');
        assert.throws(() => accounts.submitCode(bot.acc('acc1'), '!'), err => err.user === true);
        assert.equal(accounts.submitCode(bot.acc('acc1'), 'zzzzz'), true);
        await waitFor(() => bot.told('the previous code was wrong') === 1);
        accounts.submitCode(bot.acc('acc1'), 'abc12');
        await bot.online('acc1');
        assert.equal(accounts.submitCode(bot.acc('acc1'), 'abc12'), false);
    });

    test('the code request has a button once Telegram is ready', async () => {
        const bot = setup({ steam: { acc1: { guard: 'email' } } });
        bot.start();
        await waitFor(() => bot.told('needed for acc1') === 1);
        assert.equal(bot.notices[0].buttons, undefined);
        bot.ctx.telegram = { links: { enterCode: name => `c:${name}` } };
        bot.ctx.accounts.submitCode(bot.acc('acc1'), 'zzzzz');
        await waitFor(() => bot.told('needed for acc1') === 2);
        assert.deepEqual(bot.notices.at(-1).buttons, [[{ text: '🔐 Enter code', data: 'c:acc1' }]]);
    });

    test('passwords can contain spaces, but not line breaks', async () => {
        const bot = setup({ steam: { acc1: { password: 'my new pass' }, acc2: { password: 'two words' } } }).start();
        const { accounts } = bot.ctx;
        for (const bad of ['', '   ', 'a\nb', 'a\r', null, undefined]) {
            assert.throws(() => accounts.setPassword('acc1', bad), err => err.user === true);
            assert.throws(() => accounts.add({ username: 'acc2', password: bad }), err => err.user === true);
        }
        accounts.setPassword('acc1', 'my new pass');
        accounts.add({ username: 'acc2', password: 'two words' });
        await bot.online('acc1', 'acc2');
        assert.deepEqual(bot.file().map(a => a.password), ['my new pass', 'two words']);
    });

    test('Steam Guard: automatic codes, and a wrong shared secret stops', async () => {
        const bot = setup({
            accounts: [{ username: 'good', password: 'p', sharedSecret: SECRET, games: [730] }, { username: 'bad', password: 'p', sharedSecret: OTHER_SECRET, games: [730] }],
            steam: { good: { guard: 'mobile', secret: SECRET, code: 'NEVER' }, bad: { guard: 'mobile', secret: SECRET, code: 'NEVER' } }
        }).start();
        await bot.online('good');
        await waitFor(() => bot.told('bad: Steam rejected 3 automatic codes in a row') === 1);
        const tries = bot.steam.logins.filter(l => l.name === 'bad').length;
        assert.equal(bot.acc('bad').snapshot().state, 'waiting-retry');
        await sleep(100);
        assert.equal(bot.steam.logins.filter(l => l.name === 'bad').length, tries);
        bot.ctx.accounts.setSecret('bad', SECRET);
        bot.ctx.accounts.restart([bot.acc('bad')]);
        await bot.online('bad');
    });

    test('a shared secret answers the request that was waiting', async () => {
        const bot = setup({ steam: { acc1: { guard: 'mobile', secret: SECRET, code: 'NEVER' } } }).start();
        await waitFor(() => bot.told('(mobile app) needed') === 1);
        assert.throws(() => bot.ctx.accounts.setSecret('acc1', 'nope'), err => err.user === true);
        bot.ctx.accounts.setSecret('acc1', SECRET);
        await bot.online('acc1');
    });

    test('an unanswered code request expires', async () => {
        const bot = setup({ steam: { acc1: { guard: 'email' } }, timers: { watchdogInterval: 20, guardTimeout: 50 } }).start();
        await waitFor(() => bot.told('code request for acc1 expired') === 1);
        assert.equal(bot.acc('acc1').snapshot().guard, null);
        assert.equal(bot.acc('acc1').snapshot().state, 'waiting-retry');
    });
});

describe('recovery', () => {
    test('a wrong password waits, is reported once and /setpassword fixes it', async () => {
        const bot = setup({ steam: { acc1: { password: 'right' } } }).start();
        await waitFor(() => bot.told('InvalidPassword') === 1);
        const s = bot.acc('acc1').snapshot();
        assert.equal(s.state, 'waiting-retry');
        assert.ok(s.retryAt - Date.now() > 5 * HOUR);
        assert.match(s.problems[0].hint, /setpassword/);
        bot.ctx.accounts.setPassword('acc1', 'right');
        await bot.online('acc1');
    });

    test('the same error is not repeated, whatever the wait', async () => {
        const bot = setup().start();
        await bot.online('acc1');
        const acc = bot.acc('acc1');
        for (let i = 0; i < 4; i++) acc.client.emit('error', new Error('No Steam servers available'));
        assert.equal(bot.told('No Steam servers available'), 1);
        assert.equal(acc.attempts, 4);
    });

    test('steam-user reconnects by itself after a network error', async () => {
        const bot = setup().start();
        await bot.online('acc1');
        const clients = bot.steam.clients.length;
        bot.steam.drop('acc1');
        assert.equal(bot.acc('acc1').snapshot().state, 'connecting');
        await waitFor(() => bot.acc('acc1').connected);
        assert.equal(bot.steam.clients.length, clients);
        assert.equal(bot.acc('acc1').snapshot().reconnects24h, 1);
        assert.equal(bot.notices.filter(n => n.type === 'offline' || n.type === 'errors').length, 0);
    });

    test('a session is kept while Steam answers one of the two checks, even with an error', async () => {
        const bot = setup().start();
        await bot.online('acc1');
        const acc = bot.acc('acc1');
        const { client } = acc;
        const refuse = () => Promise.reject(Object.assign(new Error('Fail'), { eresult: 2 }));
        const silent = () => new Promise(() => {});
        client.getPlayerCount = silent;
        client.getProductChanges = refuse;
        for (let i = 0; i < 3; i++) await acc.probe();
        assert.equal(acc.client, client);
        client.getProductChanges = silent;
        await acc.probe();
        assert.equal(acc.client, client);
        await acc.probe();
        assert.notEqual(acc.client, client);
        await bot.online('acc1');
        assert.deepEqual(bot.steam.problems, []);
    });

    test('a closed client never comes back', async () => {
        const bot = setup().start();
        await bot.online('acc1');
        const old = bot.acc('acc1').client;
        bot.ctx.accounts.restart([bot.acc('acc1')]);
        old.logOn(true);
        old.emit('disconnected', 0, 'late');
        old.emit('error', new Error('late'));
        await waitFor(() => bot.acc('acc1').connected);
        assert.equal(old.options.autoRelogin, false);
        assert.notEqual(bot.acc('acc1').client, old);
        assert.equal(bot.told('late'), 0);
        assert.deepEqual(bot.steam.problems, []);
    });

    test('a library without the private methods still works', async () => {
        const bot = setup().start();
        await bot.online('acc1');
        bot.acc('acc1').client._resetExponentialBackoff = undefined;
        bot.ctx.accounts.restart([bot.acc('acc1')]);
        await waitFor(() => bot.steam.logins.length === 2);
        assert.ok(bot.lines.some(l => l.includes('_resetExponentialBackoff')));
    });

    test('a login that never gets an answer is started again, with a limit', async () => {
        const bot = setup({ steam: { acc1: { silent: true } }, timers: { watchdogInterval: 5, loginStuck: 5 } }).start();
        await waitFor(() => bot.told('the session broke 6 times') === 1);
        const count = bot.steam.clients.length;
        assert.equal(count, 6);
        await sleep(100);
        assert.equal(bot.steam.clients.length, count);
        assert.ok(bot.acc('acc1').snapshot().retryAt - Date.now() > 50 * MIN);
        bot.steam.account('acc1').silent = false;
        bot.ctx.accounts.restart([bot.acc('acc1')]);      // the owner does not have to wait
        await bot.online('acc1');
    });

    test('the pause after too many resets is announced once', async () => {
        const bot = setup({ steam: { acc1: { silent: true } }, timers: { watchdogInterval: 5, loginStuck: 5, breakerWait: 20 } }).start();
        await waitFor(() => bot.lines.filter(l => l.includes('the session broke 6 times')).length >= 2);
        assert.equal(bot.told('the session broke 6 times'), 1);
    });

    test('offline alert once, then back online', async () => {
        const bot = setup({ timers: { watchdogInterval: 15, offlineAlert: 60 } }).start();
        await bot.online('acc1');
        bot.steam.setOnline(false);
        await sleep(20);
        assert.equal(bot.told('Offline for more than'), 0);
        await waitFor(() => bot.told('Offline for more than') === 1);
        await sleep(60);
        assert.equal(bot.told('Offline for more than'), 1);
        bot.steam.setOnline(true);
        await waitFor(() => bot.told('acc1 is back online') === 1);
    });

    test('the offline alert still comes when error alerts are off', async () => {
        const bot = setup({ steam: { acc1: { error: E.RateLimitExceeded } }, settings: { 'alerts.errors': false }, timers: { watchdogInterval: 15, offlineAlert: 40 } }).start();
        await waitFor(() => bot.told('Offline for more than') === 1);
    });

    test('a removed account never comes back', async () => {
        const bot = setup({ steam: { acc1: { delay: 30 } } }).start();
        const { accounts } = bot.ctx;
        await waitFor(() => bot.steam.logins.length === 1);
        const acc = bot.acc('acc1');
        accounts.remove('ACC1');            // in the middle of the login
        accounts.restart([acc]);
        acc.watchdog();
        await sleep(120);
        assert.equal(bot.steam.client('acc1'), null);
        assert.equal(bot.steam.logins.length, 1);
        assert.deepEqual(bot.file(), []);
        assert.deepEqual(fs.readdirSync(bot.paths.tokens), []);
        assert.ok(!fs.readFileSync(`${bot.paths.accounts}.bak`, 'utf8').includes('acc1'));
        assert.equal(accounts.get('acc1'), null);
    });
});

describe('games', () => {
    const many = range(1001, 40);

    test('more games than slots: the first run, the rest wait; the title takes a slot', async () => {
        const bot = setup({ accounts: [{ username: 'acc1', password: 'p', games: many }] }).start();
        const { accounts } = bot.ctx;
        await bot.online('acc1');
        const acc = bot.acc('acc1');
        assert.deepEqual(bot.steam.playing('acc1'), many.slice(0, 32));
        assert.deepEqual(acc.snapshot().waiting, many.slice(32));
        assert.equal(acc.snapshot().nextRotationAt, null);
        accounts.setTitle([acc], 'hello');
        assert.deepEqual(bot.steam.playing('acc1'), ['hello', ...many.slice(0, 31)]);
        accounts.setPriority(acc, 1040, 'high');
        assert.ok(bot.steam.playing('acc1').includes(1040));
        assert.deepEqual(bot.file()[0].priorities, { 1040: 'high' });
        accounts.setPriority(acc, 1040, 'normal');
        assert.equal('priorities' in bot.file()[0], false);
        assert.throws(() => accounts.setPriority(acc, 5, 'high'), err => err.user === true);
        assert.deepEqual(bot.steam.problems, []);
    });

    test('rotation shares the slots and never changes accounts.json', async () => {
        const bot = setup({ accounts: [{ username: 'acc1', password: 'p', games: many, priorities: { 1001: 'high' } }], timers: { rotationHour: 10 } }).start();
        await bot.online('acc1');
        bot.ctx.accounts.setGlobalRotation(true);
        const before = fs.readFileSync(bot.paths.accounts, 'utf8');
        const s = bot.acc('acc1').snapshot();
        assert.equal(s.rotationSource, 'global');
        assert.ok(s.nextRotationAt > 0);
        const log = bot.steam.client('acc1').gamesLog;
        const seen = new Set();
        await waitFor(() => { for (const id of bot.steam.playing('acc1')) seen.add(id); return seen.size === 40 && log.length > 6; });
        assert.ok(log.every(entry => entry.games.includes(1001) && entry.games.length === 32));   // never paused
        assert.equal(fs.readFileSync(bot.paths.accounts, 'utf8'), before);
        bot.ctx.accounts.setRotation([bot.acc('acc1')], 0);
        assert.deepEqual(bot.steam.playing('acc1'), many.slice(0, 32));
        assert.equal(bot.acc('acc1').snapshot().rotationSource, 'account');
        assert.throws(() => bot.ctx.accounts.setRotation([bot.acc('acc1')], 'x'), err => err.user === true);
    });

    test('reconnections do not restart the turn', async () => {
        const bot = setup({ accounts: [{ username: 'acc1', password: 'p', games: many, rotationHours: 8 }], timers: { rotationHour: 40 } }).start();
        await bot.online('acc1');
        for (let i = 0; i < 12 && !bot.steam.playing('acc1').includes(1040); i++) {
            await sleep(60);
            bot.steam.drop('acc1');
            await waitFor(() => bot.steam.playing('acc1').length);
        }
        assert.ok(bot.steam.playing('acc1').includes(1040));
    });

    test('the owner playing elsewhere is not disturbed', async () => {
        const bot = setup().start();
        await bot.online('acc1');
        const acc = bot.acc('acc1');
        const log = bot.steam.client('acc1').gamesLog;
        bot.steam.playElsewhere('acc1', true);
        const sent = log.length;
        assert.equal(acc.snapshot().state, 'playing-elsewhere');
        bot.ctx.accounts.addGames(acc, [440]);
        assert.equal(log.length, sent);
        assert.deepEqual(acc.snapshot().playing, []);
        bot.steam.playElsewhere('acc1', false);
        await waitFor(() => bot.steam.playing('acc1').includes(440));
        bot.steam.playElsewhere('acc1', true);
        bot.ctx.accounts.setKick([acc]);
        assert.equal(log.at(-1).force, true);
    });

    test('add, remove, stop and start', async () => {
        const bot = setup().start();
        const { accounts } = bot.ctx;
        await bot.online('acc1');
        const acc = bot.acc('acc1');
        assert.deepEqual(accounts.addGames(acc, [440, 730, 440]), { done: [440], skipped: [{ id: 730, reason: 'already added' }] });
        assert.deepEqual(accounts.addGames(acc, range(1, 200)).skipped.map(s => s.reason), ['max. 200 games', 'max. 200 games']);
        assert.throws(() => accounts.addGames(acc, ['x']), err => err.user === true);
        assert.deepEqual(accounts.removeGames(acc, range(1, 198).concat(999)), { done: range(1, 198), skipped: [{ id: 999, reason: 'not in list' }] });
        accounts.stopIdling([acc]);
        assert.deepEqual(bot.steam.playing('acc1'), []);
        assert.equal(JSON.parse(fs.readFileSync(bot.paths.boosting, 'utf8')).accounts.acc1, false);
        accounts.startIdling(accounts.resolve('all'));
        assert.deepEqual(bot.steam.playing('acc1'), [730, 440]);
        assert.equal(accounts.resolve('nobody'), null);
        assert.throws(() => accounts.setPersona([acc], 'constructor'), err => err.user === true);
    });

    test('games missing from the library are reported', async () => {
        const bot = setup({ accounts: [{ username: 'acc1', password: 'p', games: [730, 440, 99] }] }).start();
        await bot.online('acc1');
        const problem = bot.acc('acc1').snapshot().problems.find(p => p.text.includes('Not in the library'));
        assert.ok(problem.text.endsWith(': 99'));       // 440 is free: Steam hides it until it is played
    });

    test('fillgames only adds free games Steam confirmed', async () => {
        const bot = setup({ steam: { acc1: { free: [] } } }).start();
        await bot.online('acc1');
        const r = await bot.ctx.accounts.fillGames(bot.acc('acc1'));
        assert.deepEqual(r.added, [4000]);              // owned
        assert.deepEqual(r.claimed, []);
        assert.equal(r.unconfirmed.length, 29);         // version 1 added all of these
        assert.deepEqual(bot.file()[0].games, [730, 4000]);
    });

    test('fillgames finds the free licences the account already holds', async () => {
        const bot = setup({ steam: { acc1: { free: [570] } } }).start();
        await bot.online('acc1');
        const { client } = bot.acc('acc1');
        const asked = [];
        client.licenses = [{ package_id: 1, flags: 0 }, { package_id: 2, flags: 8 }, ...range(10, 300).map(id => ({ package_id: id, flags: 0 }))];
        client.getProductInfo = (apps, packages) => {
            asked.push(...packages);
            return Promise.resolve({ packages: Object.fromEntries(packages.map(id => [id, { packageinfo: id === 1 ? { appids: [440, 5] } : id === 309 ? { appids: [230410] } : null }])) });
        };
        client.requestFreeLicense = (request => ids => { assert.ok(!ids.includes(440)); return request.call(client, ids); })(client.requestFreeLicense);
        const r = await bot.ctx.accounts.fillGames(bot.acc('acc1'));
        assert.deepEqual(r.added, [4000, 440, 230410, 570]);
        assert.deepEqual(r.claimed, [570]);
        assert.ok(!asked.includes(2), 'an expired licence does not count');
    });

    test('fillgames leaves a full account alone and an offline one says so', async () => {
        const bot = setup({ accounts: [{ username: 'acc1', password: 'p', games: many }, { username: 'acc2', password: 'p' }], steam: { acc2: { silent: true } } }).start();
        await bot.online('acc1');
        assert.deepEqual((await bot.ctx.accounts.fillGames(bot.acc('acc1'))).added, []);
        await assert.rejects(bot.ctx.accounts.fillGames(bot.acc('acc2')), /offline/);
    });
});

describe('many accounts', () => {
    test('twenty accounts, one broken: the others log in on time and stay up', async () => {
        const names = range(1, 20).map(i => `acc${i}`);
        const bot = setup({
            accounts: names.map(username => ({ username, password: `pw-${username}`, games: range(1, 35) })),
            steam: { acc3: { silent: true } },
            timers: { loginGap: 20, watchdogInterval: 20, loginStuck: 30, probeInterval: 100 }
        }).start();
        const healthy = names.filter(n => n !== 'acc3');
        await bot.online(...healthy);
        await waitFor(() => bot.told('acc3: the session broke') === 1);

        const first = new Map();
        for (const l of bot.steam.logins) if (!first.has(l.name)) first.set(l.name, l.at);
        assert.deepEqual([...first.keys()], names);
        const times = [...first.values()];
        for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 15, `gap ${times[i] - times[i - 1]}`);

        await Promise.all(healthy.map(n => bot.acc(n).probe()));
        for (const n of healthy) {
            assert.equal(bot.acc(n).snapshot().state, 'online');
            assert.equal(bot.steam.playing(n).length, 32);
        }
        assert.equal(bot.steam.logins.filter(l => l.name !== 'acc3').length, 19);
        assert.equal(bot.notices.filter(n => n.type === 'errors').length, 1);
        assert.deepEqual(bot.steam.problems, []);
    });

    test('snapshots, logs, events and alerts carry no secrets', async () => {
        const bot = setup({ accounts: [{ username: 'acc1', password: 'pw-secret-1', sharedSecret: SECRET, games: [730] }] }).start();
        await bot.online('acc1');
        const token = fs.readFileSync(path.join(bot.paths.tokens, 'acc1.token'), 'utf8');
        const all = JSON.stringify([bot.acc('acc1').snapshot(), bot.lines, bot.events, bot.notices]);
        for (const secret of ['pw-secret-1', SECRET, token]) assert.ok(!all.includes(secret));
        assert.equal(bot.ctx.redact.clean('x pw-secret-1 x').includes('pw-secret-1'), false);
    });
});
