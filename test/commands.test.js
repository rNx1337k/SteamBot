'use strict';
// Every command of version 1 still works and answers the same way, also through the home dashboard.
// The real application against a fake Steam and a fake Telegram: no network, no real accounts.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const { createSandbox, waitFor, sleep } = require('./helpers/sandbox');

const SECRET = Buffer.alloc(20, 1).toString('base64');
const range = (from, n) => Array.from({ length: n }, (_, i) => from + i).join(' ');
const FREE_IDS = '1172470 230410 236390 444090 386360 578080 1085660 238960 291550 552990 1599340 2357570 1203220 1665460 304050 1240440 2073850 1938090 1407200 2139460 1286830 813820 1449850 1097150 2507950 438100 1222670';

test('commands', async t => {
    os.uptime = () => 60; // pretend the Pi has just booted
    const sb = await createSandbox({ steam: { guard: { guard: 'email', code: 'AB12C' }, phone: { guard: 'mobile', secret: SECRET } } });
    t.after(() => sb.close());
    const { telegram: tg, steam } = sb;

    /** Sends a command and checks the reply: text it must contain, or a regular expression. */
    const check = (name, text, expected, options = {}) => t.test(name, async () => {
        const out = await sb.cmd(text, options);
        if (expected instanceof RegExp) assert.match(out, expected);
        else assert.ok(out.includes(expected), `sent ${JSON.stringify(text)}, expected ${JSON.stringify(expected)}, got ${JSON.stringify(out)}`);
    });

    await t.test('the owner is told when the Pi has just booted and what is idling', async () => {
        await waitFor(() => tg.texts().some(x => /^🔌 The Pi restarted\. Bot back online \(v\d+\.\d+\.\d+\) with 1 account\(s\)\./.test(x)), 'boot message');
        await waitFor(() => tg.texts().some(x => x === '🔑 Session for acc1 saved. Restarts will no longer ask for Steam Guard.'), 'session message');
        await waitFor(() => tg.texts().some(x => x === '🎮 acc1 is idling: Counter-Strike 2 (730)'), 'idling message');
        assert.deepStrictEqual(steam.playing('acc1'), [730]);
    });
    await t.test('the command menu is valid', async () => {
        const menu = await waitFor(() => tg.commands, 'setMyCommands');
        assert.ok(menu.length > 5 && menu.length <= 20, `${menu.length} entries`);
        for (const c of menu) {
            assert.match(c.command, /^[a-z0-9_]{1,32}$/);
            assert.ok(c.description.length >= 1 && c.description.length <= 256, c.command);
        }
    });

    await check('/status keeps the layout of version 1', '/status',
        /^🚀 Status \(v\d+\.\d+\.\d+\):\nAnti-ban: off\nRAM: \d+ MB \| Uptime: [\d.]+ h\n\n👥 Accounts:\nacc1: 🟢 online \| idling on \| ✔ 0 min ago \| 🔑(\n|$)/);
    await check('commands may carry the name of the bot', '/status@test_bot', 'acc1: 🟢 online');
    await check('commands work in capitals', '/STATUS', 'acc1: 🟢 online');
    await t.test('/help lists every command', async () => {
        const out = await sb.cmd('/help');
        for (const c of ['start', 'stop', 'restart', 'addaccount', 'removeaccount', 'addgame', 'removegame', 'fillgames', 'listgames', 'hours', 'status',
            'code', 'secret', 'persona', 'title', 'kick', 'antiban', 'update', 'help']) assert.ok(out.includes(`/${c}`), `/${c} is missing from /help`);
        assert.ok(out.includes('vailable commands'));
    });
    await check('/listgames shows game names', '/listgames', /^📋 Games:\n👤 acc1:\n🎮 Counter-Strike 2 \(730\)(\n|$)/);
    await check('/addgame adds', '/addgame acc1 440', '✅ 440 added to acc1.');
    await t.test('/addgame saves the games and sends them to Steam', async () => {
        assert.deepStrictEqual(sb.accounts()[0].games, [730, 440]);
        await waitFor(() => steam.playing('acc1').includes(440), 'the new game on Steam');
    });
    await check('/addgame accepts commas and any capitals', '/addgame ACC1 4000,570', /✅ 4000, 570 added to acc1\./);
    await check('/removegame accepts commas', '/removegame acc1 4000,570', /✅ 4000, 570 removed from acc1\./);
    await check('/addgame duplicate is skipped', '/addgame acc1 440', '440 (already added)');
    await check('/addgame with a bad id is refused', '/addgame acc1 abc', 'Invalid command. Use: /addgame <username> <game_id> [game_id...]');
    await check('/addgame with a negative id is refused', '/addgame acc1 -5', 'Invalid command');
    await check('/addgame unknown account', '/addgame nobody 730', 'Account not found');
    await check('/removegame removes', '/removegame acc1 440', '✅ 440 removed from acc1.');
    await check('/removegame unknown id is skipped', '/removegame acc1 999', '999 (not in list)');
    await check('/hours shows hours', '/hours', /^⏱️ Hours:\n\n👤 acc1:\n• Counter-Strike 2 \(730\): 2\.0 h(\n|$)/);
    await check('/hours all', '/hours all', '• Counter-Strike 2 (730): 2.0 h');
    await check('/hours unknown account', '/hours nobody', '❌ Use: /hours [username|all]');
    await t.test('/hours marks games that are not in the library', async () => {
        await sb.cmd('/addgame acc1 99999');
        assert.match(await sb.cmd('/hours acc1'), /• 99999: ⚠️ not in library \(hours don't count\)/);
        await sb.cmd('/removegame acc1 99999');
    });
    await check('/fillgames needs an account', '/fillgames', '❌ Use: /fillgames <username|all>');
    await check('/fillgames fills owned and free games', '/fillgames acc1', /👤 acc1: ✅ \+4 games \(5\/32\)[\s\S]*🎁 Free games added to the library: 3/, { until: '👤' });
    await check('/fillgames leaves out free games without a licence', '/fillgames acc1', 'acc1: no new games (5/32)', { until: '👤' });
    await t.test('/fillgames adds free games the account already holds', async () => {
        steam.account('acc1').held = `440 570 ${FREE_IDS}`.split(' ').map(Number);
        steam.client('acc1')._sendLicences();
        const out = await sb.cmd('/fillgames acc1', { until: '👤' });
        assert.ok(out.includes('+26 games (31/32)'), out);
    });
    await check('/fillgames again adds nothing', '/fillgames acc1', 'no new games', { until: '👤' });
    await t.test('/fillgames after removing adds the game back', async () => {
        await sb.cmd('/removegame acc1 4000');
        assert.match(await sb.cmd('/fillgames acc1', { until: '👤' }), /\+1 games/);
    });
    await check('/hours shows unplayed free games as 0 h', '/hours acc1', /Team Fortress 2 \(440\): 0\.0 h/);
    await t.test('removing many games at once', async () => {
        await sb.cmd(`/removegame acc1 4000 440 570 ${FREE_IDS}`);
        assert.deepStrictEqual(sb.accounts()[0].games, [730]);
    });

    await t.test('/stop stops the games on Steam and is remembered', async () => {
        assert.match(await sb.cmd('/stop acc1'), /🛑 Idling stopped for acc1\./);
        await waitFor(() => steam.playing('acc1').length === 0, 'no games on Steam');
        assert.strictEqual(sb.json('boosting.json').accounts.acc1, false);
        assert.match(await sb.cmd('/status'), /acc1: 🟢 online \| idling off/);
    });
    await t.test('/start starts them again', async () => {
        assert.match(await sb.cmd('/start all'), /🚀 Idling started for all\./);
        await waitFor(() => steam.playing('acc1').includes(730), 'the game on Steam');
        assert.strictEqual(sb.json('boosting.json').accounts.acc1, true);
    });
    await check('/start with the Portuguese word for all', '/start todas', 'Idling started');
    await t.test('/title sets a title, first in the list', async () => {
        assert.match(await sb.cmd('/title acc1 Hello world'), /✅ Title "Hello world" applied\./);
        await waitFor(() => steam.playing('acc1')[0] === 'Hello world', 'the title on Steam');
        assert.strictEqual(sb.accounts()[0].customTitle, 'Hello world');
    });
    await t.test('/title off removes it', async () => {
        assert.match(await sb.cmd('/title acc1 off'), /✅ Title removed\./);
        assert.ok(!('customTitle' in sb.accounts()[0]));
    });
    await check('/title without a text', '/title acc1', '❌ Use: /title <username|all> <text|off>');
    await t.test('/title warns when all 32 slots are in use, and Steam never gets more than 32', async () => {
        await sb.cmd(`/addgame acc1 ${range(1000, 31)}`);
        const out = await sb.cmd('/title acc1 Hi');
        assert.match(out, /32/);
        assert.match(out, /⚠️/);
        assert.ok(steam.playing('acc1').length <= 32);
        await sb.cmd('/title acc1 off');
        await sb.cmd(`/removegame acc1 ${range(1000, 31)}`);
        assert.deepStrictEqual(sb.accounts()[0].games, [730]);
    });
    await t.test('/persona', async () => {
        assert.match(await sb.cmd('/persona acc1 away'), /✅ Status away applied to 1 account\(s\)\./);
        assert.strictEqual(steam.client('acc1').persona, steam.SteamUser.EPersonaState.Away);
        assert.strictEqual(sb.accounts()[0].persona, 'away');
    });
    await check('/persona invalid', '/persona acc1 bogus', '❌ Use: /persona <username|all> <online|away|busy|snooze|invisible|offline>');
    await check('/kick toggles', '/kick acc1', 'acc1: kick other sessions ON');
    await check('/kick toggles back', '/kick acc1', 'acc1: kick other sessions OFF');
    await check('/kickothers alias', '/kickothers acc1', 'kick other sessions ON');
    await check('/kickothers alias back', '/kickothers acc1', 'kick other sessions OFF');
    await check('/code without a pending request', '/code acc1 ABCDE', 'No pending code for acc1');
    await check('/code unknown account', '/code nobody ABCDE', '❌ Use: /code <username> <code>');
    await check('/secret invalid', '/secret acc1 nope', 'Invalid shared secret');
    await t.test('/secret saves and /secret off removes', async () => {
        assert.match(await sb.cmd(`/secret acc1 ${SECRET}`), /✅ Shared secret saved for acc1\. Steam Guard codes are now automatic\./);
        assert.ok(tg.deleted.some(d => d.id === sb.lastCommandId), 'the message with the secret was not deleted');
        assert.strictEqual(sb.accounts()[0].sharedSecret, SECRET);
        assert.match(await sb.cmd('/status'), /acc1: .*🔑 \| 2FA auto/);
        assert.match(await sb.cmd('/secret acc1 off'), /✅ Shared secret removed from acc1\./);
        assert.ok(!('sharedSecret' in sb.accounts()[0]));
    });
    await t.test('/antiban and /mod antiban toggle the rotation', async () => {
        for (const text of ['/mod antiban', '/antiban']) {
            assert.match(await sb.cmd(text), /Anti-ban mode enabled/);
            assert.strictEqual(sb.json('boosting.json').antiBanMode, true);
            assert.match(await sb.cmd('/status'), /\nAnti-ban: on\n/);
            assert.match(await sb.cmd(text), /Anti-ban mode disabled/);
            assert.strictEqual(sb.json('boosting.json').antiBanMode, false);
        }
    });
    await check('/mod without antiban', '/mod', '❌ Use: /antiban');

    await t.test('/addaccount deletes the message and logs in', async () => {
        assert.match(await sb.cmd('/addaccount acc2 pw-acc2'), /✅ Account acc2 added, logging in\.\.\./);
        assert.ok(tg.deleted.some(d => d.id === sb.lastCommandId), 'the message with the password was not deleted');
        await sb.online('acc2');
        assert.match(await sb.cmd('/status'), /acc2: 🟢 online/);
        assert.deepStrictEqual(sb.accounts()[1], { username: 'acc2', password: 'pw-acc2', games: [] });
    });
    await check('/listgames with an empty account', '/listgames', /👤 acc2:\nNo games/);
    await check('/hours with an empty account', '/hours acc2', '👤 acc2: no games');
    await check('/addaccount without a password', '/addaccount acc3', '❌ Use: /addaccount <username> <password> [shared_secret]');
    await check('/addaccount duplicate', '/addaccount ACC2 x', 'already exists');
    await check('/addaccount reserved name', '/addaccount all x', 'reserved');
    await check('/addaccount with a bad secret', '/addaccount acc3 x badsecret', 'Invalid shared secret');
    await check('/removeaccount asks to confirm', '/removeaccount acc2', 'To confirm: /removeaccount acc2 confirm');
    await t.test('/removeaccount confirm removes everything', async () => {
        assert.match(await sb.cmd('/removeaccount acc2 confirm'), /🗑️ Account acc2 removed\./);
        assert.deepStrictEqual(sb.accounts().map(a => a.username), ['acc1']);
        assert.ok(!('acc2' in sb.json('boosting.json').accounts));
        assert.throws(() => sb.read('data/tokens/acc2.token'));
        assert.strictEqual(steam.client('acc2'), null);
    });
    await check('/removeaccount unknown', '/removeaccount nobody confirm', '❌ Use: /removeaccount <username> confirm');

    await t.test('an email code can be given with /code', async () => {
        const asked = await sb.cmd('/addaccount guard pw', { until: 'Steam Guard code' });
        assert.match(asked, /🔐 Steam Guard code \(email example\.com\) needed for guard/);
        assert.match(asked, /\/code guard <code>/);
        assert.match(await sb.cmd('/status'), /guard: 🔐 waiting for code/);
        assert.match(await sb.cmd('/code guard !!'), /❌ Invalid code\. Letters and numbers only, 5 to 7 characters\./);
        assert.match(await sb.cmd('/code guard ab12c'), /✅ Code sent for account guard\./);
        await sb.online('guard');
        assert.match(await sb.cmd('/status'), /guard: 🟢 online .*🔑/);
        await sb.cmd('/removeaccount guard confirm');
    });
    await t.test('/secret answers a pending mobile code', async () => {
        await sb.cmd('/addaccount phone pw', { until: 'Steam Guard code (mobile app) needed for phone' });
        assert.match(await sb.cmd(`/secret phone ${SECRET}`), /Shared secret saved/);
        await sb.online('phone');
        await sb.cmd('/removeaccount phone confirm');
    });

    await check('unknown command', '/bogus', '❓ Unknown command. Send /help to see all commands.');
    await check('unknown account', '/stop nobody', '❌ Account not found.');
    await check('/restart needs an account', '/restart', '❌ Use: /restart <username|all>');
    await t.test('/restart makes a new login', async () => {
        const old = steam.client('acc1');
        assert.match(await sb.cmd('/restart acc1'), /🔁 Restarting login for 1 account\(s\)\./);
        await waitFor(() => steam.client('acc1') && steam.client('acc1') !== old, 'the new session', 12000);
        await waitFor(() => steam.playing('acc1').includes(730), 'the games after the restart');
        assert.match(await sb.cmd('/status'), /acc1: 🟢 online/);
    });

    // ---------- home dashboard ----------
    await t.test('the buttons of the home dashboard are answered on Telegram in plain text', async () => {
        for (const [text, expected] of [
            ['/status', /^🚀 Status \(v[\d.]+\):\nAnti-ban: off\n/], ['/hours', /^⏱️ Hours:\n\n👤 acc1:\n• /], ['/listgames', /^📋 Games:\n👤 acc1:\n🎮 /],
            ['/antiban', /Anti-ban mode enabled/], ['/antiban', /Anti-ban mode disabled/], ['/help', /\/status/]
        ]) assert.match(await sb.inbox(text, { until: expected }), expected);
        // no git repository here: what matters is that the button gets an answer
        assert.match(await sb.inbox('/update', { until: /[\s\S]+/ }), /update/i);
    });
    await t.test('commands with secrets are refused from the home dashboard', async () => {
        for (const text of ['/addaccount x secretpw1', `/secret acc1 ${SECRET}`, '/setpassword acc1 secretpw2']) {
            assert.match(await sb.inbox(text), /🔒 .* only works from Telegram/);
        }
        assert.strictEqual(sb.accounts().length, 1);
        assert.strictEqual(sb.accounts()[0].password, 'pw-acc1');
    });
    await t.test('the chat log keeps the conversation without secrets, in the same format', async () => {
        await sb.cmd(`/secret acc1 ${SECRET}`);
        await sb.cmd('/secret acc1 off');
        await sb.inbox('/listgames');
        await sleep(700);
        const chat = sb.json('data/chat.json');
        assert.deepStrictEqual(Object.keys(chat), ['messages']);
        assert.ok(chat.messages.length <= 40);
        for (const m of chat.messages) {
            assert.strictEqual(typeof m.t, 'number');
            assert.ok(['me', 'bot'].includes(m.from));
            assert.strictEqual(typeof m.text, 'string');
            if (m.from === 'me') assert.ok(['telegram', 'local'].includes(m.via), JSON.stringify(m));
            assert.ok(Object.keys(m).every(k => ['t', 'from', 'via', 'text'].includes(k)), JSON.stringify(m));
        }
        assert.ok(chat.messages.some(m => m.from === 'me' && m.via === 'local' && m.text === '/listgames'));
        assert.ok(chat.messages.some(m => m.from === 'bot' && m.text.includes('Counter-Strike 2 (730)')));
        const raw = JSON.stringify(chat);
        for (const secret of ['secretpw1', 'secretpw2', SECRET]) assert.ok(!raw.includes(secret));
    });
    await t.test('the chat log never keeps half an emoji', async () => {
        await sb.cmd(`/addgame acc1 ${range(2000, 30)}`);
        for (let i = 0; i < 12; i++) await sb.cmd('/listgames');
        await sleep(700);
        const broken = sb.json('data/chat.json').messages.filter(m => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(m.text));
        assert.deepStrictEqual(broken, []);
    });

    await t.test('nothing the real Telegram or Steam would refuse was sent', () => {
        assert.deepStrictEqual(tg.problems, []);
        assert.deepStrictEqual(steam.problems, []);
    });
});
