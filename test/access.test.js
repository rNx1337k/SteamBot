'use strict';
// Who may do what (admins, viewers, strangers, groups; commands and buttons) and where secrets may appear.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createSandbox, waitFor, sleep, TOKEN } = require('./helpers/sandbox');

const ADMIN = 1, VIEWER = 2, ADMIN2 = 3, STRANGER = 9, GROUP = -100;
const env = { AUTHORIZED_USERS: `${ADMIN},${ADMIN2}`, VIEWER_USERS: String(VIEWER) };
const SECRET = Buffer.alloc(20, 5).toString('base64');

const WRITES = [
    '/start acc1', '/stop acc1', '/restart acc1', '/addaccount evil pw-evil', '/removeaccount acc1 confirm', '/addgame acc1 440', '/removegame acc1 730',
    '/fillgames acc1', '/code acc1 ABC12', `/secret acc1 ${SECRET}`, '/setpassword acc1 pw-evil', '/persona acc1 away', '/title acc1 evil', '/kick acc1', '/kickothers acc1',
    '/antiban', '/mod antiban', '/update', '/priority acc1 730 high', '/rotation acc1 4', '/settings rotationHours 8', '/alerts errors off', '/backup'
];
const READS = ['/status', '/hours', '/listgames', '/help', '/accounts', '/account acc1', '/games', '/games acc1', '/statistics', '/statistics acc1', '/health', '/events'];

/** Everything a command could change, as text. */
function snapshot(sb) {
    const s = sb.ctx.accounts.get('acc1').snapshot();
    const read = f => (fs.existsSync(sb.file(f)) ? sb.read(f) : null);
    return JSON.stringify({
        accounts: read('accounts.json'), boosting: read('boosting.json'), settings: sb.ctx.settings.all(),
        backups: fs.existsSync(sb.file('data/backups')) ? fs.readdirSync(sb.file('data/backups')) : [],
        idling: s.idling, connected: s.connected, games: s.games, rotation: sb.ctx.accounts.rotationEnabled(), exits: sb.exits, running: !!sb.ctx.updater.running
    });
}

async function open(t, options = {}) {
    const sb = await createSandbox({ env, ...options });
    t.after(() => sb.close());
    await sb.online(...(options.wait || ['acc1']));
    await sleep(200);
    return sb;
}

test('strangers', async t => {
    const sb = await open(t);
    const before = snapshot(sb);
    await t.test('are refused once and then ignored', async () => {
        assert.strictEqual(await sb.cmd('/status', { from: STRANGER }), '⛔ You are not allowed to control this bot.');
        for (const text of ['/status', ...WRITES]) sb.telegram.message(text, { from: STRANGER });
        await sleep(500);
        assert.strictEqual(sb.telegram.texts(STRANGER).length, 1);
        assert.strictEqual(snapshot(sb), before);
    });
    await t.test('do not appear in the chat of the owner', async () => {
        await sleep(600);
        assert.ok(!fs.existsSync(sb.file('data/chat.json')) || !sb.read('data/chat.json').includes('evil'));
    });
});

test('viewers', async t => {
    const sb = await open(t);
    await t.test('can read', async () => {
        for (const text of READS) {
            const out = await sb.cmd(text, { from: VIEWER, until: /[\s\S]+/ });
            assert.doesNotMatch(out, /⛔|🔒|Unknown command/, text);
        }
    });
    await t.test('cannot change anything', async () => {
        const before = snapshot(sb);
        const clients = sb.steam.clients.length;
        for (const text of WRITES) {
            const out = await sb.cmd(text, { from: VIEWER, until: /[\s\S]+/ });
            assert.doesNotMatch(out, /✅|🚀 Idling|🛑|🔁|🗑️/u, `${text}: ${out}`);
            assert.strictEqual(snapshot(sb), before, text);
        }
        assert.strictEqual(sb.steam.clients.length, clients);
    });
    await t.test('do not get the alerts', async () => {
        sb.telegram.clear();
        await sb.ctx.notify('system', 'alert-text', { force: true });
        assert.deepStrictEqual([ADMIN, ADMIN2, VIEWER].map(id => sb.telegram.texts(id).filter(x => x.includes('alert-text')).length), [1, 1, 0]);
    });
});

test('groups', async t => {
    const sb = await open(t);
    await t.test('a stranger in a group is refused', async () => {
        const before = snapshot(sb);
        await sb.cmd('/stop acc1', { from: STRANGER, chat: GROUP });
        assert.strictEqual(snapshot(sb), before);
    });
    await t.test('commands with secrets are refused there, and the message is deleted', async () => {
        const before = snapshot(sb);
        for (const text of ['/addaccount acc5 pw-evil', `/secret acc1 ${SECRET}`, '/setpassword acc1 pw-evil']) {
            await sb.cmd(text, { from: ADMIN, chat: GROUP, until: /[\s\S]+/ });
            assert.ok(sb.telegram.deleted.some(d => d.chat === GROUP && d.id === sb.lastCommandId), `${text} was not deleted`);
        }
        assert.strictEqual(snapshot(sb), before);
    });
});

test('buttons', { timeout: 110000 }, async t => {
    const sb = await open(t, {
        accounts: [{ username: 'acc1', password: 'pw-acc1', games: [730, 440] }, { username: 'acc2', password: 'pw-acc2', games: [730] }], wait: ['acc1', 'acc2']
    });
    const { telegram: tg } = sb;
    const seen = new Map();     // data -> label

    /** Presses a button and returns { answer, text }. */
    async function press(message, data, from) {
        const state = () => tg.messages.map(m => `${m.id}:${m.edits}`).join();
        const before = state();
        const id = tg.click(message, data, { from, raw: true });
        const answer = await waitFor(() => tg.answers.find(a => a.id === id), `an answer to the button ${data}`, 5000).catch(err => ({ error: err.message }));
        // the menu may be redrawn after the answer
        await waitFor(() => state() !== before, 'a change', 60).catch(() => {});
        await sleep(20);
        return answer;
    }

    await t.test('the owner reaches every menu and no button is dead', async () => {
        await sb.cmd('/dashboard', { until: /[\s\S]+/ });
        const home = tg.last();
        assert.ok(home.buttons.length, 'the dashboard has no buttons');
        const queue = home.buttons.flat();
        while (queue.length && seen.size < 250) {
            const { text, data } = queue.shift();
            if (seen.has(data) || /^sv:dailyHour:[3-9]|^sv:dailyHour:\d\d/.test(data)) continue;   // 24 equal buttons
            seen.set(data, text);
            // things that end the test: pressed below by people who may not
            if (/restore|removeaccount|remove account|update now/i.test(`${data} ${text}`)) continue;
            const marks = new Map(tg.messages.map(m => [m.id, m.edits]));
            const answer = await press(home, data, ADMIN);
            assert.ok(!answer.error, `"${text}" (${data}): ${answer.error}`);
            assert.doesNotMatch(answer.text, /unknown|expired|not allowed/i, `"${text}" (${data})`);
            for (const m of tg.messages) if (m.chat === ADMIN && (!marks.has(m.id) || m.edits > marks.get(m.id))) queue.push(...m.buttons.flat());
        }
        assert.ok(seen.size > 100, `only ${seen.size} buttons`);
        for (const label of ['Statistics', 'Health', 'Logs', 'Settings', 'Backups', 'Daily report', 'Change password']) {
            assert.ok([...seen.values()].some(text => text.includes(label)), `no button "${label}"`);
        }
        assert.deepStrictEqual(tg.problems, []);
    });
    await t.test('the same buttons do nothing for strangers, and change nothing for viewers', async () => {
        await sleep(500);
        // the owner pressed Restart above: a login that ends during the test is not a change made by a viewer
        await waitFor(() => sb.ctx.accounts.list().every(x => x.connected), 'the accounts to be back', 15000);
        for (const from of [STRANGER, VIEWER]) {
            const before = snapshot(sb);
            const clients = sb.steam.clients.length;
            await sb.cmd('/dashboard', { until: /[\s\S]+/ });
            const message = { ...tg.last(), chat: from };
            const shown = tg.texts(STRANGER).length;
            for (const data of [...seen.keys(), 'bogus', 'x'.repeat(64), '']) {
                tg.click(message, data, { from, raw: true });
                await sleep(3);
            }
            await sleep(500);
            assert.strictEqual(snapshot(sb), before, `user ${from} changed something`);
            assert.strictEqual(sb.steam.clients.length, clients, `user ${from} restarted a login`);
            if (from === STRANGER) assert.ok(tg.texts(STRANGER).length - shown <= 1, 'a stranger got information');
        }
    });
    await t.test('only an administrator can press a confirmation that is still open', async () => {
        await sb.cmd('/start all', { until: 'Idling started' });
        await sb.cmd('/dashboard', { until: /[\s\S]+/ });
        await press(tg.last(), 'so', ADMIN);
        const ask = tg.last();
        const yes = ask.buttons.flat().find(b => /Yes/.test(b.text));
        assert.ok(yes, JSON.stringify(ask.buttons));
        const before = snapshot(sb);
        for (const from of [STRANGER, VIEWER]) {
            tg.click({ ...ask, chat: from }, yes.data, { from, raw: true });
            tg.click(ask, yes.data, { from, raw: true });       // the message of the owner, forwarded or forged
            await sleep(150);
            assert.strictEqual(snapshot(sb), before, `user ${from}`);
        }
        await press(ask, yes.data, ADMIN);
        await waitFor(() => !sb.ctx.accounts.get('acc1').snapshot().idling, 'the accounts to stop');
    });
    await t.test('buttons of accounts that no longer exist are harmless', async () => {
        await sb.cmd('/removeaccount acc2 confirm', { until: 'removed' });
        await sb.cmd('/dashboard', { until: /[\s\S]+/ });
        const from = sb.logs().length;
        const id = [...seen].find(([data, text]) => data.startsWith('a:') && text.includes('acc2'))[0].slice(2);
        const old = [...seen.keys()].filter(data => data.includes(id));
        assert.ok(old.length > 10);
        const ids = old.map(data => tg.click(tg.last(), data, { from: ADMIN, raw: true }));
        await waitFor(() => ids.every(x => tg.answers.some(a => a.id === x)), 'an answer to every button');
        assert.doesNotMatch(sb.logs().slice(from), /TypeError|ReferenceError/);
        assert.deepStrictEqual(sb.accounts().map(a => a.username), ['acc1']);
    });
});

test('secrets never leave their files', async t => {
    const secrets = {
        password: 'Pw-Very$ecret1', added: 'Pw-Added#2', changed: 'Pw-Changed%3', secret: SECRET, second: Buffer.alloc(20, 6).toString('base64'), telegram: TOKEN, backup: 'Backup-Pass-4'
    };
    const sb = await open(t, {
        env: { ...env, BACKUP_PASSWORD: secrets.backup },
        accounts: [{ username: 'acc1', password: secrets.password, sharedSecret: secrets.second, games: [730] }]
    });
    await sb.cmd(`/addaccount acc2 ${secrets.added}`);
    await sb.online('acc2');
    await sb.cmd(`/setpassword acc2 ${secrets.changed}`);
    await sb.cmd(`/setpassword nobody ${secrets.changed}`);
    await sb.cmd(`/addaccount acc2 ${secrets.added}`);          // already exists
    await sb.cmd(`/ADDACCOUNT@test_bot acc3 ${secrets.added} badsecret`);
    await sb.cmd(`/secret acc2 ${secrets.secret}`);
    await sb.cmd('/code acc1 QWERT');
    await sb.inbox(`/addaccount acc4 ${secrets.added}`);
    // errors that carry secrets
    const url = `https://api.telegram.org/bot${TOKEN}/getUpdates`;
    sb.ctx.log.error(`request failed: ${url} password=${secrets.password}`);
    sb.ctx.events.add('error', `failed: ${url} ${secrets.added}`, { level: 'error' });
    sb.telegram.fail('drop');
    sb.telegram.down = true;
    await sleep(300);
    sb.telegram.down = false;
    await sb.ctx.backup.create('test');
    for (const text of ['/logs', '/logs errors', '/logs acc1', '/events', '/account acc1', '/account acc2', '/health', '/status', '/accounts', '/settings', '/backup']) await sb.cmd(text, { until: /[\s\S]+/, timeout: 5000 });
    const tokens = fs.readdirSync(sb.file('data/tokens')).map(f => sb.read(`data/tokens/${f}`).trim()).filter(Boolean);
    assert.ok(tokens.length >= 2);
    await sleep(700);
    await sb.stop();

    const places = { log: sb.logs(), messages: sb.telegram.messages.map(m => m.text + JSON.stringify(m.buttons)).join('\n') };
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    for (const f of walk(sb.file('data'))) if (!f.includes(`${path.sep}tokens${path.sep}`)) places[path.relative(sb.dir, f)] = fs.readFileSync(f, 'latin1');
    assert.ok(Object.keys(places).length > 4, Object.keys(places).join());
    for (const [place, content] of Object.entries(places)) {
        for (const [name, value] of Object.entries(secrets)) assert.ok(!content.includes(value), `${name} found in ${place}`);
        for (const token of tokens) assert.ok(!content.includes(token), `a Steam session found in ${place}`);
        assert.ok(!content.includes('QWERT'), `a Steam Guard code found in ${place}`);
    }
});
