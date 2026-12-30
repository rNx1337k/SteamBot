'use strict';
// Twenty accounts at once, some of them broken, and commands that arrive at the same time.
const test = require('node:test');
const assert = require('node:assert');
const { createSandbox, waitFor, sleep } = require('./helpers/sandbox');
const { E } = require('./helpers/fake-steam');

const GAP = 40;
const names = Array.from({ length: 20 }, (_, i) => `acc${i + 1}`);
const BROKEN = {
    acc3: { password: 'other' },                 // wrong password
    acc5: { silent: true },                      // Steam never answers
    acc7: { guard: 'email' },                    // waits for a code
    acc9: { error: E.RateLimitExceeded },
    acc11: { delay: 600 },                       // slow, but works
    acc13: { error: E.AccountDisabled }
};
const good = names.filter(n => !BROKEN[n] || n === 'acc11');
const healthy = good.filter(n => n !== 'acc11');

test('twenty accounts, some of them broken', async t => {
    const sb = await createSandbox({
        accounts: names.map((username, i) => ({ username, password: `pw-${username}`, games: [730, 1000 + i] })),
        steam: BROKEN, timers: { loginGap: GAP }
    });
    t.after(() => sb.close());
    const { steam, telegram: tg } = sb;

    await t.test('every healthy account gets online and idles its own games', async () => {
        await waitFor(() => good.every(n => steam.client(n)), () => `login of ${good.filter(n => !steam.client(n))}`, 20000);
        await waitFor(() => good.every(n => steam.playing(n).length === 2), 'the games');
        for (const n of good) assert.deepStrictEqual(steam.playing(n), [730, 1000 + names.indexOf(n)]);
    });
    await t.test('logins are spread out', () => {
        const first = names.map(n => steam.logins.find(l => l.name === n)).filter(Boolean).map(l => l.at).sort((a, b) => a - b);
        assert.strictEqual(first.length, 20);
        for (let i = 1; i < first.length; i++) assert.ok(first[i] - first[i - 1] >= GAP * 0.6, `only ${first[i] - first[i - 1]} ms between two logins`);
    });
    await t.test('broken accounts are not hammered', () => {
        for (const n of ['acc3', 'acc9', 'acc13']) assert.strictEqual(steam.logins.filter(l => l.name === n).length, 1, n);
    });
    await t.test('/status describes each one', async () => {
        const out = await sb.cmd('/status', { until: /acc20: .*/, quiet: 200 });
        for (const n of healthy) assert.match(out, new RegExp(`^${n}: 🟢 online \\| idling on`, 'm'));
        assert.match(out, /^acc3: ⏳ waiting to retry/m);
        assert.match(out, /^acc5: 🟡 connecting/m);
        assert.match(out, /^acc7: 🔐 waiting for code/m);
        assert.match(out, /^acc9: ⏳ waiting to retry/m);
        assert.match(out, /^acc13: ⏳ waiting to retry/m);
    });
    await t.test('the owner heard about each broken account once', () => {
        for (const n of ['acc3', 'acc9', 'acc13']) assert.strictEqual(tg.texts().filter(x => x.includes(`❌ Error (${n})`)).length, 1, n);
        assert.strictEqual(tg.texts().filter(x => x.includes('needed for acc7')).length, 1);
    });
    await t.test('one account dropping does not touch the others', async () => {
        const before = healthy.map(n => steam.client(n));
        steam.drop('acc1', E.LoggedInElsewhere);
        await sleep(200);
        assert.strictEqual(steam.client('acc1'), null);
        healthy.slice(1).forEach((n, i) => assert.strictEqual(steam.client(n), before[i + 1], n));
    });
    await t.test('/stop all and /start all reach everybody', async () => {
        await sb.cmd('/stop all', { until: 'Idling stopped for all' });
        await waitFor(() => names.every(n => steam.playing(n).length === 0), 'everything stopped');
        assert.deepStrictEqual(new Set(Object.values(sb.json('boosting.json').accounts)), new Set([false]));
        await sb.cmd('/start all', { until: 'Idling started for all' });
        await waitFor(() => healthy.slice(1).every(n => steam.playing(n).length === 2), 'everything started');
    });
    await t.test('commands at the same time are all answered and nothing is lost', async () => {
        const ids = Array.from({ length: 15 }, (_, i) => 5000 + i);
        const from = tg.messages.length;
        for (const id of ids) tg.message(`/addgame acc2 ${id}`);
        for (const n of ['acc4', 'acc6', 'acc8']) { tg.message(`/persona ${n} away`); tg.message(`/title ${n} T-${n}`); }
        tg.message('/hours all');
        tg.message('/status');
        tg.message('/listgames');
        const replies = () => tg.messages.slice(from).map(m => m.text).join('\n');
        await waitFor(() => ids.every(id => replies().includes(`${id} added to acc2`)) && /⏱️ Hours/.test(replies()) && /🚀 Status/.test(replies()) && /📋 Games/.test(replies()), 'every reply');
        const accounts = new Map(sb.accounts().map(a => [a.username, a]));
        assert.deepStrictEqual([...accounts.get('acc2').games].sort((a, b) => a - b), [730, 1001, ...ids]);
        for (const n of ['acc4', 'acc6', 'acc8']) {
            assert.strictEqual(accounts.get(n).persona, 'away');
            assert.strictEqual(accounts.get(n).customTitle, `T-${n}`);
        }
        assert.strictEqual(accounts.size, 20);
    });
    await t.test('adding and removing accounts at the same time', async () => {
        for (let i = 0; i < 4; i++) tg.message(`/addaccount new${i} pw`);
        tg.message('/removeaccount acc20 confirm');
        await waitFor(() => { const list = sb.accounts().map(a => a.username); return list.includes('new3') && !list.includes('acc20'); }, 'the accounts file');
        await waitFor(() => [0, 1, 2, 3].every(i => steam.client(`new${i}`)), 'the new logins', 10000);
        assert.strictEqual(sb.accounts().length, 23);
        assert.strictEqual(steam.client('acc20'), null);
    });
    await t.test('/restart all recreates the sessions without two at the same time', async () => {
        const old = healthy.slice(1, 5).map(n => steam.client(n));
        await sb.cmd('/restart all', { until: 'Restarting login for 23 account(s)' });
        await waitFor(() => healthy.slice(1, 5).every((n, i) => steam.client(n) && steam.client(n) !== old[i]), 'the new sessions', 20000);
        assert.deepStrictEqual(steam.problems, []);
    });
    await t.test('nothing the real Telegram would refuse was sent', () => assert.deepStrictEqual(tg.problems, []));
});
