'use strict';
// What the bot does when things go wrong: Telegram unreachable, Steam silent, no internet, full SD card.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { createSandbox, waitFor, sleep } = require('./helpers/sandbox');
const { E } = require('./helpers/fake-steam');

const count = (sb, text) => sb.telegram.texts().filter(t => t.includes(text)).length;
const sends = sb => sb.telegram.calls.filter(c => c.method === 'sendMessage').length;

async function open(t, options) {
    const sb = await createSandbox(options);
    t.after(() => sb.close());
    return sb;
}

test('Telegram failures', async t => {
    const sb = await open(t);
    await sb.online('acc1');
    await sb.cmd('/status', { until: 'acc1: 🟢 online' });
    await sleep(300);

    await t.test('a message is sent again after network, server and rate limit errors', async () => {
        sb.telegram.clear();
        sb.telegram.fail('drop', 502, 429);
        await sb.cmd('/status', { until: 'acc1: 🟢 online' });
        await sleep(300);
        assert.strictEqual(sends(sb), 4);
        assert.strictEqual(count(sb, 'acc1: 🟢 online'), 1);
    });
    await t.test('a message is not sent again when the chat blocked the bot', async () => {
        sb.telegram.clear();
        sb.telegram.fail(403);
        assert.strictEqual(await sb.cmd('/status', { silence: 500 }), '');
        assert.strictEqual(sends(sb), 1);
    });
    await t.test('commands work again after Telegram was unreachable', async () => {
        sb.telegram.down = true;
        await sleep(400);
        sb.telegram.down = false;
        await sb.cmd('/status', { until: 'acc1: 🟢 online' });
        const { polling, failures } = sb.ctx.telegram.status();
        assert.strictEqual(polling, true);
        assert.strictEqual(typeof failures, 'number');
    });
    await t.test('polling that stopped is started again by the watchdog', async t2 => {
        const other = await open(t2, { timers: { watchdogInterval: 100 } });
        await other.online('acc1');
        other.telegram.down = true;
        await sleep(500);
        other.telegram.down = false;
        await other.cmd('/status', { until: 'acc1: 🟢 online' });
    });
});

test('long messages are split and reach the owner complete', async t => {
    const sb = await open(t, {
        accounts: Array.from({ length: 6 }, (_, i) => ({ username: `acc${i + 1}`, password: 'pw', games: Array.from({ length: 32 }, (_, n) => 100000 + i * 100 + n) }))
    });
    const names = [1, 2, 3, 4, 5, 6].map(i => `acc${i}`);
    await sb.online(...names);
    await sb.cmd('/fillgames all', { until: 'acc6: ' });
    const out = await sb.cmd('/hours', { quiet: 300 });
    for (let i = 0; i < 6; i++) for (const n of [0, 31]) assert.ok(out.includes(String(100000 + i * 100 + n)), `game ${n} of acc${i + 1} is missing`);
    assert.deepStrictEqual(sb.telegram.problems, []);
});

test('session checks', async t => {
    const sb = await open(t, { timers: { probeInterval: 100, probeTimeout: 100, watchdogInterval: 100 } });
    await sb.online('acc1');
    const proto = sb.steam.SteamUser.prototype;
    const { getPlayerCount, getProductChanges } = proto;
    const silent = () => Promise.reject(new Error('Request timed out'));
    t.after(() => Object.assign(proto, { getPlayerCount, getProductChanges }));

    await t.test('the session is kept while Steam answers one of the two checks', async () => {
        const client = sb.steam.client('acc1');
        proto.getPlayerCount = silent;
        await sleep(900);
        assert.strictEqual(sb.steam.client('acc1'), client);
    });
    await t.test('an error answer from Steam also proves that the session is alive', async () => {
        const client = sb.steam.client('acc1');
        proto.getProductChanges = () => Promise.reject(Object.assign(new Error('Busy'), { eresult: E.Busy }));
        await sleep(900);
        assert.strictEqual(sb.steam.client('acc1'), client);
    });
    await t.test('the session is recreated when Steam answers neither', async () => {
        const client = sb.steam.client('acc1');
        proto.getProductChanges = silent;
        await waitFor(() => sb.steam.client('acc1') !== client, 'the reset');
        Object.assign(proto, { getPlayerCount, getProductChanges });
        await waitFor(() => sb.steam.client('acc1'), 'the new session', 12000);
        await waitFor(() => sb.steam.playing('acc1').includes(730), 'the games in the new session');
        assert.deepStrictEqual(sb.steam.problems, []);
    });
});

test('offline alerts', async t => {
    const sb = await open(t, { timers: { watchdogInterval: 50, offlineAlert: 700 } });
    await sb.online('acc1');
    await sleep(200);
    const acc = sb.steam.account('acc1');

    await t.test('a short disconnection is silent', async () => {
        sb.telegram.clear();
        sb.steam.drop('acc1');
        await sb.online('acc1');
        await sleep(200);
        assert.deepStrictEqual(sb.telegram.texts(), []);
    });
    await t.test('the clock jumping forward is not an outage', async () => {
        // a Pi has no clock battery: it boots with an old date and corrects it when the internet is up
        const realNow = Date.now;
        try {
            acc.silent = true;
            sb.steam.drop('acc1');
            Date.now = () => realNow() + 24 * 60 * 60 * 1000;
            await sleep(200);
            assert.strictEqual(count(sb, 'Offline for more than'), 0);
        } finally {
            Date.now = realNow;
            acc.silent = false;
        }
        await sb.online('acc1');
        await sleep(200);
        assert.deepStrictEqual(sb.telegram.texts(), []);
    });
    await t.test('a long one is reported once, and so is the return', async () => {
        acc.silent = true;
        sb.steam.drop('acc1');
        await sleep(300);
        assert.strictEqual(count(sb, 'Offline for more than'), 0, 'reported too soon');
        await waitFor(() => count(sb, 'Offline for more than') === 1, 'offline alert');
        assert.strictEqual(count(sb, 'acc1'), 1);
        await sleep(300);
        assert.strictEqual(count(sb, 'Offline for more than'), 1);
        acc.silent = false;
        await waitFor(() => count(sb, '✅ acc1 is back online') === 1, 'back online message', 15000);
    });
});

test('network loss and recovery', async t => {
    const names = ['acc1', 'acc2', 'acc3'];
    const sb = await open(t, { accounts: names.map(username => ({ username, password: 'pw', games: [730] })) });
    await sb.online(...names);
    sb.steam.setOnline(false);
    sb.telegram.down = true;
    assert.ok(names.every(n => !sb.steam.client(n)));
    await sleep(500);
    sb.steam.setOnline(true);
    sb.telegram.down = false;
    await sb.online(...names);
    await waitFor(() => names.every(n => sb.steam.playing(n).includes(730)), 'the games of every account');
    const out = await sb.cmd('/status', { until: '👥 Accounts' });
    for (const n of names) assert.match(out, new RegExp(`${n}: 🟢 online`));
    assert.deepStrictEqual(sb.steam.problems, [], 'an account logged in twice');
});

test('playing on another device', async t => {
    const sb = await open(t);
    await sb.online('acc1');
    await waitFor(() => sb.steam.playing('acc1').includes(730), 'the games');
    sb.steam.playElsewhere('acc1', true);
    assert.match(await sb.cmd('/status'), /acc1: ⏸️ playing elsewhere/);
    const sent = sb.steam.client('acc1').gamesLog.length;
    sb.steam.playElsewhere('acc1', false);
    assert.match(await sb.cmd('/status'), /acc1: 🟢 online/);
    await waitFor(() => sb.steam.client('acc1').gamesLog.slice(sent).some(g => g.games.includes(730)), 'the games to be sent again', 8000);
});

test('files that cannot be written', async t => {
    const sb = await open(t);
    await sb.online('acc1');
    await sleep(200);
    // renaming a file over a folder fails, for root too
    const block = name => { fs.rmSync(sb.file(name), { recursive: true, force: true }); fs.mkdirSync(sb.file(name)); fs.writeFileSync(sb.file(`${name}/x`), ''); };

    await t.test('the owner is warned when an account change is not saved', async () => {
        block('accounts.json');
        const out = await sb.cmd('/persona acc1 away', { quiet: 200 });
        assert.match(out, /Could not save accounts\.json/);
    });
    await t.test('other files failing neither stop the bot nor go unnoticed', async () => {
        const from = sb.logs().length;
        block('boosting.json');
        block('data/chat.json');
        await sb.cmd('/stop acc1');
        await sleep(700);
        assert.match(await sb.cmd('/status'), /acc1: 🟢 online \| idling off/);
        const log = sb.logs().slice(from);
        assert.match(log, /boosting\.json/);
        assert.match(log, /chat/);
    });
});
