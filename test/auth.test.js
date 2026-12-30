'use strict';
// Login and Steam Guard: codes by hand and automatic, sessions saved, rejected and renewed.
const test = require('node:test');
const assert = require('node:assert');
const { createSandbox, waitFor, sleep } = require('./helpers/sandbox');
const { E } = require('./helpers/fake-steam');

const SECRET = Buffer.alloc(20, 7).toString('base64');
const WRONG_SECRET = Buffer.alloc(20, 9).toString('base64');
const account = extra => [{ username: 'acc1', password: 'pw-acc1', games: [730], ...extra }];
const tokenLogins = sb => sb.steam.logins.map(l => l.token);
const texts = sb => sb.telegram.texts().join('\n');

async function open(t, options) {
    const sb = await createSandbox({ accounts: account(), ...options });
    t.after(() => sb.close());
    return sb;
}

test('mobile code by hand, wrong first and then right', async t => {
    const sb = await open(t, { steam: { acc1: { guard: 'mobile', code: 'GOOD1' } } });
    await waitFor(() => /🔐 Steam Guard code \(mobile app\) needed for acc1/.test(texts(sb)), 'the request');
    await sb.cmd('/code acc1 WRONG', { until: /previous code was wrong/ });
    assert.strictEqual(sb.steam.client('acc1'), null);
    await sb.cmd('/code acc1 good1');
    await sb.online('acc1');
    assert.match(sb.read('data/tokens/acc1.token').trim(), /^[\w-]+\.[\w-]+\.[\w-]+$/);
});

test('a wrong email code is asked again', async t => {
    const sb = await open(t, { steam: { acc1: { guard: 'email', code: 'GOOD1' } } });
    const asked = () => sb.telegram.texts().filter(x => /Steam Guard code \(email example\.com\) needed for acc1/.test(x)).length;
    await waitFor(() => asked() === 1, 'the request');
    await sb.cmd('/code acc1 WRONG');
    await waitFor(() => asked() === 2, 'the second request');
    await sb.cmd('/code acc1 GOOD1');
    await sb.online('acc1');
});

test('automatic codes never ask the owner', async t => {
    const sb = await open(t, { accounts: account({ sharedSecret: SECRET }), steam: { acc1: { guard: 'mobile', code: null, secret: SECRET } } });
    await sb.online('acc1');
    assert.doesNotMatch(texts(sb), /Steam Guard code/);
});

test('a code request nobody answers expires', async t => {
    const sb = await open(t, { steam: { acc1: { guard: 'email' } }, timers: { guardTimeout: 150, watchdogInterval: 50 } });
    await waitFor(() => /⌛ The Steam Guard code request for acc1 expired/.test(texts(sb)), 'the expiry');
    await sleep(200);
    assert.strictEqual(sb.telegram.texts().filter(x => x.includes('⌛')).length, 1);
    assert.match(await sb.cmd('/code acc1 ABC12'), /No pending code/);
    // and /restart asks for a new one before the hour is over
    await sb.cmd('/restart acc1', { until: /Steam Guard code \(email/, timeout: 12000 });
    await sb.cmd('/code acc1 ABC12');
    await sb.online('acc1');
});

test('a saved session is used after a restart, without the password or a code', async t => {
    const sb = await open(t, { steam: { acc1: { guard: 'email' } } });
    await waitFor(() => /needed for acc1/.test(texts(sb)), 'the request');
    await sb.cmd('/code acc1 ABC12');
    await sb.online('acc1');
    sb.steam.logins.length = 0;
    sb.telegram.clear();
    await sb.restart();
    await sb.online('acc1');
    assert.deepStrictEqual(tokenLogins(sb), [true]);
    assert.doesNotMatch(texts(sb), /Steam Guard/);
});

test('a rejected session falls back to the password', async t => {
    const sb = await open(t, { files: steam => ({ 'data/tokens/acc1.token': steam.tokenFor('acc1') }), steam: { acc1: { rejectToken: true } } });
    await waitFor(() => sb.steam.logins.length === 2, 'the second login', 12000);
    assert.deepStrictEqual(tokenLogins(sb), [true, false]);
    await sb.online('acc1');
});

test('a damaged session file uses the copy, and without one the password', async t => {
    await t.test('copy', async t2 => {
        const sb = await open(t2, { files: steam => ({ 'data/tokens/acc1.token': '', 'data/tokens/acc1.token.bak': steam.tokenFor('acc1') }) });
        await sb.online('acc1');
        assert.deepStrictEqual(tokenLogins(sb), [true]);
    });
    await t.test('no copy', async t2 => {
        const sb = await open(t2, { files: { 'data/tokens/acc1.token': '\0\0\0\0\0\0' } });
        await sb.online('acc1');
        assert.deepStrictEqual(tokenLogins(sb), [false]);
    });
    await t.test('looks like a session but is not one', async t2 => {
        // steam-user throws on it outside of any callback: the account must not hang
        const stray = [];
        const onStray = err => stray.push(err);
        process.on('unhandledRejection', onStray);
        t2.after(() => process.off('unhandledRejection', onStray));
        const sb = await open(t2, { files: { 'data/tokens/acc1.token': 'aaaa.bbbb.cccc' } });
        await sb.online('acc1');
        assert.deepStrictEqual(stray, []);
    });
});

test('a renewed session replaces the old one and keeps a copy', async t => {
    let old;
    const sb = await open(t, { files: steam => ({ 'data/tokens/acc1.token': (old = steam.tokenFor('acc1')) }), steam: { acc1: { renewToken: true } } });
    await sb.online('acc1');
    await waitFor(() => sb.read('data/tokens/acc1.token').trim() !== old, 'the new session');
    assert.strictEqual(sb.read('data/tokens/acc1.token.bak').trim(), old);
    assert.doesNotMatch(texts(sb), /Session for acc1 saved/);
});

test('login errors', async t => {
    for (const [name, error, minutes] of [
        ['InvalidPassword', E.InvalidPassword, 360], ['RateLimitExceeded', E.RateLimitExceeded, 45], ['AccountLoginDeniedThrottle', E.AccountLoginDeniedThrottle, 45],
        ['AccountDisabled', E.AccountDisabled, 720], ['LoggedInElsewhere', E.LoggedInElsewhere, 5], ['LogonSessionReplaced', E.LogonSessionReplaced, 2]
    ]) {
        await t.test(`${name} waits ${minutes} min`, async t2 => {
            const sb = await open(t2, { steam: { acc1: { error } } });
            await waitFor(() => texts(sb).includes('❌ Error (acc1)'), 'the alert');
            const { retryAt, state } = sb.ctx.accounts.get('acc1').snapshot();
            assert.strictEqual(state, 'waiting-retry');
            const wait = (retryAt - Date.now()) / 60000;
            assert.ok(wait > minutes * 0.95 && wait < minutes * 1.05, `waits ${wait.toFixed(1)} min`);
            assert.strictEqual(sb.steam.logins.length, 1);
        });
    }
});

test('/setpassword replaces a wrong password', async t => {
    const sb = await open(t, { steam: { acc1: { password: 'new-password' } } });
    await waitFor(() => texts(sb).includes('❌ Error (acc1): InvalidPassword'), 'the alert');
    await sb.cmd('/setpassword acc1 new-password');
    assert.ok(sb.telegram.deleted.some(d => d.id === sb.lastCommandId), 'the message with the password was not deleted');
    assert.strictEqual(sb.accounts()[0].password, 'new-password');
    if (!sb.steam.client('acc1')) await sb.cmd('/restart acc1');
    await waitFor(() => sb.steam.client('acc1'), 'the login', 12000);
});

test('a wrong shared secret stops after three codes', { timeout: 110000 }, async t => {
    // the bot waits for the next 30 s code: shrink only those waits
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 30000 ? 10 : ms, ...args);
    t.after(() => { global.setTimeout = realSetTimeout; });
    const sb = await open(t, { accounts: account({ sharedSecret: WRONG_SECRET }), steam: { acc1: { guard: 'mobile', code: null, secret: SECRET } } });
    await waitFor(() => /Steam rejected 3 automatic codes in a row/.test(texts(sb)), 'the alert', 90000);
    const logins = sb.steam.logins.length;
    await sleep(300);
    assert.strictEqual(sb.steam.logins.length, logins, 'still trying');
});
