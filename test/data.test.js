'use strict';
// Files on disk: formats the home dashboard reads, damaged files, restarts and upgrades from version 1.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { createSandbox, waitFor, sleep, TOKEN } = require('./helpers/sandbox');

const GAMES = [730, 440, 99999];
const digits = text => text.replace(/("(?:updated|t)":)\d{13}/g, '$1N');

async function open(t, options) {
    const sb = await createSandbox(options);
    t.after(() => sb.close());
    return sb;
}

test('files the home dashboard reads', async t => {
    const sb = await open(t, {
        accounts: [{ username: 'acc1', password: 'pw', games: GAMES }, { username: 'acc2', password: 'pw', games: [730] }],
        steam: { acc2: { silent: true } },
        files: { 'data/hours.json': { updated: 1, accounts: { acc2: { updated: 1, games: [{ id: 730, name: 'Counter-Strike 2', minutes: 77 }] } } } }
    });
    await sb.online('acc1');

    await t.test('data/hours.json', async () => {
        await sb.ctx.stats.collect();
        assert.strictEqual(digits(sb.read('data/hours.json')),
            '{"updated":N,"accounts":{"acc1":{"updated":N,"games":[' +
            '{"id":730,"name":"Counter-Strike 2","minutes":120},' +
            '{"id":440,"name":"Team Fortress 2","minutes":0},' +
            '{"id":99999,"name":null,"minutes":null,"notOwned":true}]},' +
            // an offline account keeps its last good value
            '"acc2":{"updated":1,"games":[{"id":730,"name":"Counter-Strike 2","minutes":77}]}}}');
    });
    await t.test('boosting.json', async () => {
        await sb.cmd('/stop acc2');
        assert.strictEqual(sb.read('boosting.json'),
            '{\n  "boosting": true,\n  "antiBanMode": false,\n  "accounts": {\n    "acc1": true,\n    "acc2": false\n  }\n}');
    });
    await t.test('accounts.json', async () => {
        await sb.cmd('/persona acc1 away');
        assert.strictEqual(sb.read('accounts.json'), JSON.stringify({
            accounts: [{ username: 'acc1', password: 'pw', games: GAMES, persona: 'away' }, { username: 'acc2', password: 'pw', games: [730] }]
        }, null, 2));
    });
    await t.test('data/chat.json', async () => {
        await sb.inbox('/persona acc1 online');
        await sleep(700);
        assert.match(digits(sb.read('data/chat.json')),
            /^\{"messages":\[.*\{"t":N,"from":"me","via":"local","text":"\/persona acc1 online"\},\{"t":N,"from":"bot","text":"✅ Status online applied to 1 account\(s\)\."\}\]\}$/);
    });
    await t.test('files with passwords are private', { skip: process.platform === 'win32' }, () => {
        for (const f of ['accounts.json', '.env', 'data/tokens/acc1.token']) assert.strictEqual(fs.statSync(sb.file(f)).mode & 0o077, 0, f);
    });
});

test('data/version holds the installed commit', async t => {
    const sb = await open(t, { start: false, timers: { healthyAfter: 50 } });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: sb.dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    git('init', '-q');
    git('add', 'package.json');
    git('commit', '-q', '-m', 'feat: first version');
    await sb.start();
    const expected = git('log', '-1', '--format=%h %s');
    assert.match(expected, /^[0-9a-f]+ feat: first version$/);
    await waitFor(() => fs.existsSync(sb.file('data/version')) && sb.read('data/version').trim() === expected, 'data/version', 8000);
});

test('damaged accounts.json', async t => {
    const good = JSON.stringify({ accounts: [{ username: 'acc1', password: 'pw', games: [730] }] });
    for (const [name, broken] of [['cut in half', good.slice(0, 40)], ['empty', ''], ['zeros', '\0'.repeat(200)], ['another structure', '{"x":1}']]) {
        await t.test(`${name}: repaired from the copy`, async t2 => {
            const sb = await open(t2, { accounts: broken, files: { 'accounts.json.bak': good } });
            await sb.online('acc1');
            assert.strictEqual(sb.accounts()[0].username, 'acc1');
            const { items } = sb.ctx.events.list({ limit: 50 });
            assert.ok(items.some(e => /accounts\.json/.test(e.text)), 'no event about the repair');
        });
        await t.test(`${name}: without a copy the bot refuses to start and leaves the file alone`, async t2 => {
            const sb = await open(t2, { accounts: broken, start: false });
            await assert.rejects(sb.start(), err => err.constructor.name === 'ConfigError');
            assert.strictEqual(sb.read('accounts.json'), broken);
        });
    }
    await t.test('missing', async t2 => {
        const sb = await open(t2, { accounts: null, start: false });
        await assert.rejects(sb.start(), err => err.constructor.name === 'ConfigError');
    });
    await t.test('strange entries are ignored, and duplicates are reported', async t2 => {
        const sb = await open(t2, {
            accounts: [null, { password: 'x' }, { username: 'acc1', password: 'pw', games: ['730', 730, 'x', -1, 1.5, 440] }, { username: 'ACC1', password: 'other', games: [1] }, { username: 'acc2', password: 'pw' }]
        });
        await sb.online('acc1', 'acc2');
        assert.strictEqual(sb.ctx.accounts.list().length, 2);
        await waitFor(() => sb.steam.playing('acc1').length === 2, 'the valid games');
        assert.deepStrictEqual(sb.steam.playing('acc1'), [730, 440]);
        await waitFor(() => sb.telegram.texts().some(x => /[Dd]uplicate accounts.*ACC1/.test(x)), 'the warning');
    });
});

test('other damaged files do not stop the bot', async t => {
    for (const [name, content] of [['cut in half', '{"boosting": tr'], ['empty', ''], ['null', 'null'], ['a list', '[]'], ['wrong types', '{"accounts":5,"messages":5,"events":5}']]) {
        await t.test(name, async t2 => {
            const sb = await open(t2, {
                files: Object.fromEntries(['boosting.json', 'data/settings.json', 'data/hours.json', 'data/stats.json', 'data/events.json', 'data/chat.json', 'data/updates.json'].map(f => [f, content]))
            });
            await sb.online('acc1');
            await waitFor(() => sb.steam.playing('acc1').includes(730), 'the games');
            await sb.ctx.stats.collect();
            assert.strictEqual(sb.json('data/hours.json').accounts.acc1.games[0].minutes, 120);
            assert.match(await sb.cmd('/status', { until: 'acc1:' }), /acc1: 🟢 online \| idling on/);
            await sb.ctx.events.flush();
            await sb.stop();
            JSON.parse(sb.read('boosting.json'));
        });
    }
});

test('everything survives a restart', async t => {
    const sb = await open(t, { accounts: [{ username: 'acc1', password: 'pw', games: [730] }, { username: 'acc2', password: 'pw', games: [440] }] });
    await sb.online('acc1', 'acc2');
    await sb.cmd('/stop acc2');
    await sb.cmd('/addgame acc1 4000');
    await sb.cmd('/title acc1 Hello');
    await sb.cmd('/antiban');
    sb.ctx.settings.set('offlineMinutes', 60);
    sb.ctx.events.add('system', 'marker-event');
    sb.steam.logins.length = 0;
    await sb.restart();
    await sb.online('acc1', 'acc2');
    assert.ok(sb.steam.logins.every(l => l.token), 'a password login after a restart');
    await waitFor(() => sb.steam.playing('acc1').length === 3, 'the games');
    assert.deepStrictEqual(sb.steam.playing('acc1'), ['Hello', 730, 4000]);
    await sleep(100);
    assert.deepStrictEqual(sb.steam.playing('acc2'), []);
    assert.strictEqual(sb.ctx.accounts.rotationEnabled(), true);
    assert.strictEqual(sb.ctx.settings.get('offlineMinutes'), 60);
    assert.ok(sb.ctx.events.list({ limit: 100 }).items.some(e => e.text.includes('marker-event')));
});

// A folder exactly as version 1.2.1 leaves it
const V1_ACCOUNTS = [
    { username: 'acc1', password: 'pw1', games: [730, 440], persona: 'away', kickOtherSessions: true, customTitle: 'Hi there', note: 'kept' },
    { username: 'acc2', password: 'pw2', games: [570], sharedSecret: Buffer.alloc(20, 3).toString('base64') }
];
const v1Files = steam => ({
    'boosting.json': '{\n  "boosting": true,\n  "antiBanMode": false,\n  "accounts": {\n    "acc1": true,\n    "acc2": false\n  }\n}',
    'data/version': 'bc6d2d0 fix: install on the Raspberry Pi\'s npm again',
    'data/hours.json': '{"updated":1760000000000,"accounts":{"acc1":{"updated":1760000000000,"games":[{"id":730,"name":"Counter-Strike 2","minutes":100}]}}}',
    'data/chat.json': '{"messages":[{"t":1760000000000,"from":"me","via":"telegram","text":"/status"},{"t":1760000000001,"from":"bot","text":"old reply"}]}',
    'data/tokens/acc1.token': steam.tokenFor('acc1'),
    'data/tokens/acc2.token': steam.tokenFor('acc2')
});

test('upgrade from version 1.2.1', async t => {
    const sb = await open(t, { accounts: V1_ACCOUNTS, files: v1Files, steam: { acc1: { guard: 'email' }, acc2: { guard: 'mobile' } } });
    await sb.online('acc1', 'acc2');
    await t.test('the sessions are kept: no password, no code', () => {
        assert.ok(sb.steam.logins.every(l => l.token));
        assert.ok(!sb.telegram.texts().some(x => /Steam Guard code/.test(x)));
    });
    await t.test('games, title, profile status and stopped accounts are kept', async () => {
        await waitFor(() => sb.steam.playing('acc1').length === 3, 'the games');
        assert.deepStrictEqual(sb.steam.playing('acc1'), ['Hi there', 730, 440]);
        assert.strictEqual(sb.steam.client('acc1').persona, sb.steam.SteamUser.EPersonaState.Away);
        assert.strictEqual(sb.steam.client('acc1').gamesLog.filter(g => g.games.length).pop().force, true);
        assert.deepStrictEqual(sb.steam.playing('acc2'), []);
    });
    await t.test('saving changes only what changed', async () => {
        await sb.cmd('/addgame acc2 730');
        assert.deepStrictEqual(sb.accounts(), [V1_ACCOUNTS[0], { ...V1_ACCOUNTS[1], games: [570, 730] }]);
    });
    await t.test('the conversation continues', async () => {
        await sleep(700);
        assert.strictEqual(sb.json('data/chat.json').messages[1].text, 'old reply');
    });
});

test('boosting.json of the first versions (one switch for every account)', async t => {
    const sb = await open(t, { files: { 'boosting.json': { boosting: false } } });
    await sb.online('acc1');
    await sleep(100);
    assert.deepStrictEqual(sb.steam.playing('acc1'), []);
});

test('version 1.2.1 can read the folder after a rollback', async t => {
    const sb = await open(t, { accounts: V1_ACCOUNTS, files: v1Files });
    await sb.online('acc1', 'acc2');
    const acc = sb.ctx.accounts.get('acc1');
    sb.ctx.accounts.setPriority(acc, 730, 'high');
    sb.ctx.accounts.setRotation([acc], 4);
    sb.ctx.accounts.addGames(acc, [4000]);
    await sb.cmd('/start all');
    await sb.stop();
    // the same reading rules as version 1
    const { accounts } = sb.json('accounts.json');
    assert.ok(Array.isArray(accounts));
    for (const a of accounts) {
        assert.strictEqual(typeof a.username, 'string');
        assert.strictEqual(typeof a.password, 'string');
        assert.ok(a.games.every(id => Number.isInteger(id) && id > 0));
        if ('customTitle' in a) assert.strictEqual(typeof a.customTitle, 'string');
        assert.match(sb.read(`data/tokens/${a.username}.token`).trim(), /^[\w-]+\.[\w-]+\.[\w-]+$/);
    }
    assert.deepStrictEqual(accounts[0].games, [730, 440, 4000]);
    assert.strictEqual(accounts[1].sharedSecret, V1_ACCOUNTS[1].sharedSecret);
    assert.deepStrictEqual(sb.json('boosting.json'), { boosting: true, antiBanMode: false, accounts: { acc1: true, acc2: true } });
    assert.ok(Array.isArray(sb.json('data/chat.json').messages));
    assert.match(sb.read('.env'), new RegExp(`^TELEGRAM_TOKEN=${TOKEN}$`, 'm'));
});
