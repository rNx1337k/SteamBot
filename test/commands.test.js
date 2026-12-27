'use strict';
// Runs bot.js against a fake Steam and a fake Telegram and checks every command.
// No network, no real accounts. Run with: npm test
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
const RealSteamUser = require(path.join(REPO, 'node_modules', 'steam-user'));

// ---------- fakes ----------
const sent = [];
class FakeSteamUser extends EventEmitter {
    constructor(options) {
        super();
        this.options = options || {};
        this.games = null;
    }
    logOn(details) {
        // the 'guard' account asks for an email Steam Guard code first
        if (details && details.accountName === 'guard') {
            setImmediate(() => this.emit('steamGuard', 'example.com', code => {
                this.guardCode = code;
                this.steamID = '76500000000000002';
                this.emit('refreshToken', 'dddd.eeee.ffff');
                this.emit('loggedOn');
            }, false));
            return;
        }
        setImmediate(() => {
            this.steamID = '76500000000000001';
            this.emit('refreshToken', 'aaaa.bbbb.cccc');
            this.emit('loggedOn');
        });
    }
    gamesPlayed(games) { this.games = games; }
    setPersona(state) { this.persona = state; }
    logOff() {}
    getUserOwnedApps() {
        // like Steam: unplayed free-to-play games are left out
        return Promise.resolve({ apps: [{ appid: 730, name: 'Counter-Strike 2', playtime_forever: 120 }, { appid: 4000, name: 'Garry\'s Mod', playtime_forever: 60 }] });
    }
    requestFreeLicense(ids) {
        // Steam grants only the free ones: here the first 3, once
        const granted = this.licences ? [] : ids.slice(0, 3);
        this.licences = (this.licences || []).concat(granted);
        return Promise.resolve({ grantedPackageIds: [], grantedAppIds: granted });
    }
    getPlayerCount() { return Promise.resolve(1); }
    getProductChanges() { return Promise.resolve({ currentChangeNumber: 1 }); }
    _resetExponentialBackoff() {}
    _disconnect() {}
}
FakeSteamUser.EResult = RealSteamUser.EResult;
FakeSteamUser.EPersonaState = RealSteamUser.EPersonaState;

class FakeTelegramBot extends EventEmitter {
    constructor() { super(); FakeTelegramBot.instance = this; }
    sendMessage(chatId, text) { sent.push({ chatId, text }); return Promise.resolve(); }
    deleteMessage() { return Promise.resolve(); }
    setMyCommands() { return Promise.resolve(); }
    isPolling() { return true; }
    startPolling() { return Promise.resolve(); }
    stopPolling() { return Promise.resolve(); }
}

const realLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === 'steam-user') return FakeSteamUser;
    if (request === 'node-telegram-bot-api') return FakeTelegramBot;
    return realLoad.call(this, request, ...rest);
};

// ---------- sandbox folder with its own config ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-test-'));
fs.copyFileSync(path.join(REPO, 'bot.js'), path.join(dir, 'bot.js'));
fs.writeFileSync(path.join(dir, '.env'), 'TELEGRAM_TOKEN=123456:TEST\nAUTHORIZED_USERS=1\n');
fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({
    accounts: [{ username: 'acc1', password: 'pw', games: [730] }]
}));
process.env.NODE_PATH = path.join(REPO, 'node_modules');
Module._initPaths();

const errors = [];
process.on('uncaughtException', e => errors.push(e));
process.on('unhandledRejection', e => errors.push(e));

const sleep = ms => new Promise(r => setTimeout(r, ms));
os.uptime = () => 60; // pretend the Pi has just booted
require(path.join(dir, 'bot.js'));

// the handler bot.js registered for incoming Telegram messages
const bot = { send: msg => FakeTelegramBot.instance.listeners('message')[0](msg) };

let msgId = 1;
async function cmd(text, from = 1) {
    sent.length = 0;
    bot.send({ message_id: msgId++, text, chat: { id: from }, from: { id: from } });
    await sleep(150);
    return sent.map(s => s.text).join('\n');
}

let failed = 0;
const FREE_IDS = '1172470 230410 236390 444090 386360 578080 1085660 238960 291550 552990 1599340 2357570 1203220 1665460 304050 1240440 2073850 1938090 1407200 2139460 1286830 813820 1449850 1097150 2507950 438100 1222670';
async function check(name, text, expected, from) {
    const out = await cmd(text, from);
    const ok = expected instanceof RegExp ? expected.test(out) : out.includes(expected);
    console.log(`${ok ? '✓' : '✗'} ${name}`);
    if (!ok) { failed++; console.log(`   sent: ${JSON.stringify(text)}\n   got:  ${JSON.stringify(out)}`); }
}

(async () => {
    await sleep(500); // let the account log in
    const bootMsg = sent.some(s => s.chatId === 1 && s.text.includes('The Pi restarted'));
    console.log(`${bootMsg ? '✓' : '✗'} owner is told when the Pi has just booted`);
    if (!bootMsg) failed++;

    const accounts = () => JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')).accounts;

    await check('unauthorized user is refused', '/status', 'not allowed', 2);
    await check('unauthorized user is not answered again right away', '/status', /^$/, 2);
    await check('/status shows the account online with a session', '/status', /acc1: 🟢 online \| idling on .*🔑/);
    await check('/status shows the version', '/status', /Status \(v\d+\.\d+\.\d+\)/);
    await check('/help lists commands', '/help', 'Available commands');
    await check('/listgames shows game names', '/listgames', 'Counter-Strike 2 (730)');
    await check('/addgame adds', '/addgame acc1 440', '440 added to acc1');
    assert.deepStrictEqual(accounts()[0].games, [730, 440]);
    await check('/addgame duplicate is skipped', '/addgame acc1 440', 'already added');
    await check('/addgame with a bad id is refused', '/addgame acc1 abc', 'Invalid command');
    await check('/removegame removes', '/removegame acc1 440', '440 removed from acc1');
    await check('/removegame unknown id is skipped', '/removegame acc1 999', 'not in list');
    await check('/hours shows hours', '/hours', 'Counter-Strike 2 (730): 2.0 h');
    await check('/fillgames needs an account', '/fillgames', 'Use: /fillgames');
    await check('/fillgames fills owned and free games', '/fillgames acc1', /acc1: ✅ \+4 games \(5\/32\)[\s\S]*Free games added to the library: 3/);
    await check('/fillgames adds free games the account already holds', '/fillgames acc1', '+26 games (31/32)');
    await check('/fillgames again adds nothing', '/fillgames acc1', 'no new games');
    await cmd('/removegame acc1 4000');
    await check('/fillgames after removing adds it back', '/fillgames acc1', '+1 games');
    await check('/hours shows unplayed free games as 0 h', '/hours acc1', 'Team Fortress 2 (440): 0.0 h');
    await check('/hours does not call free games missing', '/hours acc1', /^(?![\s\S]*Team Fortress 2 \(440\): ⚠️)/);
    await cmd('/removegame acc1 4000 440 570 ' + FREE_IDS);
    await check('/stop', '/stop acc1', 'Idling stopped');
    await check('/start all', '/start all', 'Idling started');
    await check('/title sets a title', '/title acc1 Hello world', 'Title "Hello world" applied');
    await check('/title off', '/title acc1 off', 'Title removed');
    await cmd('/addgame acc1 ' + Array.from({ length: 31 }, (_, i) => 1000 + i).join(' '));
    await check('/title warns when 32 games are set', '/title acc1 Hi', 'already had 32 games');
    await cmd('/title acc1 off');
    await cmd('/removegame acc1 ' + Array.from({ length: 31 }, (_, i) => 1000 + i).join(' '));
    await check('/persona valid', '/persona acc1 away', 'Status away applied');
    await check('/persona invalid', '/persona acc1 bogus', 'Use: /persona');
    await check('/kick toggles', '/kick acc1', 'kick other sessions ON');
    await check('/kick toggles back', '/kick acc1', 'kick other sessions OFF');
    await check('/code without a pending request', '/code acc1 ABCDE', 'No pending code');
    await check('/secret invalid', '/secret acc1 nope', 'Invalid shared secret');
    await check('/secret valid', '/secret acc1 ' + Buffer.alloc(20, 1).toString('base64'), 'Shared secret saved');
    await check('/secret off', '/secret acc1 off', 'Shared secret removed');
    await check('/mod antiban on', '/mod antiban', 'Anti-ban mode enabled');
    await check('/mod antiban off', '/mod antiban', 'Anti-ban mode disabled');
    await check('/antiban on', '/antiban', 'Anti-ban mode enabled');
    await check('/antiban off', '/antiban', 'Anti-ban mode disabled');
    await check('/kickothers alias', '/kickothers acc1', 'kick other sessions ON');
    await check('/kickothers alias back', '/kickothers acc1', 'kick other sessions OFF');
    await check('/addaccount', '/addaccount acc2 pw2', 'Account acc2 added');
    await sleep(1500);
    await check('new account logs in', '/status', /acc2: 🟢 online/);
    await check('/addaccount duplicate', '/addaccount ACC2 x', 'already exists');
    await check('/addaccount reserved name', '/addaccount all x', 'reserved');
    await check('/removeaccount asks to confirm', '/removeaccount acc2', 'To confirm');
    await check('/removeaccount confirm', '/removeaccount acc2 confirm', 'Account acc2 removed');
    assert.deepStrictEqual(accounts().map(a => a.username), ['acc1']);
    await check('/restart', '/restart acc1', 'Restarting login for 1 account');
    await check('Steam Guard request reaches Telegram', '/addaccount guard pw', /Account guard added/);
    await sleep(1500);
    await check('/status shows the pending code', '/status', /guard: 🔐 waiting for code/);
    await check('/code with a bad code is refused', '/code guard !!', 'Invalid code');
    await check('/code sends the code', '/code guard ab12c', 'Code sent for account guard');
    await sleep(300);
    await check('guarded account logs in after /code', '/status', /guard: 🟢 online .*🔑/);
    await check('/removeaccount guard', '/removeaccount guard confirm', 'Account guard removed');
    await check('unknown command', '/bogus', 'Unknown command');
    await check('unknown account', '/stop nobody', 'Account not found');
    // commands from the home dashboard (data/inbox) and the local chat log
    async function local(text) {
        sent.length = 0;
        fs.writeFileSync(path.join(dir, 'data', 'inbox', `${Date.now()}.json`), JSON.stringify({ text }));
        await sleep(2600);
        return sent.map(s => s.text).join('\n');
    }
    let out = await local('/listgames');
    console.log(`${out.includes('Counter-Strike 2 (730)') ? '✓' : '✗'} local command is answered`);
    if (!out.includes('Counter-Strike 2 (730)')) failed++;
    out = await local('/addaccount x secretpw');
    console.log(`${out.includes('only works from Telegram') ? '✓' : '✗'} local command with a password is refused`);
    if (!out.includes('only works from Telegram')) failed++;
    await cmd('/secret acc1 ' + Buffer.alloc(20, 1).toString('base64'));
    await cmd('/secret acc1 off');
    await sleep(700);
    const chat = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'chat.json'), 'utf8')).messages;
    const raw = JSON.stringify(chat);
    const okChat = chat.some(m => m.from === 'me' && m.via === 'local' && m.text === '/listgames') &&
        chat.some(m => m.from === 'bot' && m.text.includes('Counter-Strike 2 (730)')) &&
        !raw.includes('secretpw') && !raw.includes(Buffer.alloc(20, 1).toString('base64')) && chat.length <= 40;
    console.log(`${okChat ? '✓' : '✗'} chat log keeps the conversation without secrets`);
    if (!okChat) { failed++; console.log('   ' + raw.slice(-600)); }

    // a long reply cut in the middle of an emoji must still be valid text
    await cmd('/addgame acc1 ' + Array.from({ length: 30 }, (_, i) => 2000 + i).join(' '));
    for (let i = 0; i < 12; i++) await local('/listgames');
    await sleep(700);
    const kept = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'chat.json'), 'utf8')).messages;
    const broken = kept.some(m => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(m.text));
    console.log(`${!broken ? '✓' : '✗'} chat log never keeps half an emoji`);
    if (broken) failed++;
    await cmd('/removegame acc1 ' + Array.from({ length: 30 }, (_, i) => 2000 + i).join(' '));

    await sleep(6000); // let /restart finish
    await check('account is back after /restart', '/status', /acc1: 🟢 online/);

    if (errors.length) { failed++; console.log('✗ uncaught errors:\n' + errors.map(e => e.stack || e).join('\n')); }
    console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
