'use strict';
// Checks what the bot does when things go wrong: Telegram unreachable, Steam silent, accounts offline.
// Uses the real Telegram library against a local fake server, and a fake Steam. Run with: npm test
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const Module = require('module');
const { EventEmitter } = require('events');

const REPO = path.join(__dirname, '..');
const RealSteamUser = require(path.join(REPO, 'node_modules', 'steam-user'));
const RealTelegramBot = require(path.join(REPO, 'node_modules', 'node-telegram-bot-api'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- fake Telegram server ----------
const delivered = [];    // texts Telegram accepted
const failures = [];     // what to answer to the next messages: an HTTP status, or 'drop'
let attempts = 0;
const updates = [];
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; }).on('end', () => {
        const method = req.url.split('/').pop().split('?')[0];
        const answer = (status, data) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(data));
        };
        if (method === 'getUpdates') return setTimeout(() => answer(200, { ok: true, result: updates.splice(0) }), 20);
        if (method === 'sendMessage') {
            attempts++;
            const failure = failures.shift();
            if (failure === 'drop') return req.socket.destroy();
            if (failure) return answer(failure, { ok: false, error_code: failure, description: 'test', parameters: { retry_after: 0 } });
            delivered.push(new URLSearchParams(body).get('text'));
        }
        answer(200, { ok: true, result: true });
    });
});

// ---------- fake Steam ----------
let steam;
class FakeSteamUser extends EventEmitter {
    constructor(options) { super(); this.options = options; this.created = FakeSteamUser.count++; steam = this; }
    logOn() {
        setImmediate(() => { this.steamID = '76500000000000001'; this.emit('refreshToken', 'aaaa.bbbb.cccc'); this.emit('loggedOn'); });
    }
    gamesPlayed() {}
    setPersona() {}
    logOff() {}
    getUserOwnedApps() { return Promise.resolve({ apps: [] }); }
    getPlayerCount() { return FakeSteamUser.players(); }
    getProductChanges() { return FakeSteamUser.changes(); }
    _resetExponentialBackoff() {}
    _disconnect() {}
}
FakeSteamUser.count = 0;
FakeSteamUser.EResult = RealSteamUser.EResult;
FakeSteamUser.EPersonaState = RealSteamUser.EPersonaState;
const ok = () => Promise.resolve({});
const silent = () => Promise.reject(new Error('Request timed out'));
FakeSteamUser.players = ok;
FakeSteamUser.changes = ok;

const realLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === 'steam-user') return FakeSteamUser;
    if (request === 'node-telegram-bot-api') {
        return class extends RealTelegramBot {
            constructor(token, options) {
                super(token, { ...options, polling: { interval: 50, params: { timeout: 0 } }, baseApiUrl: `http://127.0.0.1:${server.address().port}` });
            }
        };
    }
    return realLoad.call(this, request, ...rest);
};

// ---------- sandbox: the same bot.js with short timers ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-test-'));
let source = fs.readFileSync(path.join(REPO, 'bot.js'), 'utf8');
for (const [name, value] of [
    ['PROBE_INTERVAL', '200'], ['WATCHDOG_INTERVAL', '200'], ['OFFLINE_ALERT', '1000'], ['SEND_RETRIES', '[100, 100, 100]']
]) {
    const line = new RegExp(`^const ${name} = [^;]+;`, 'm');
    if (!line.test(source)) throw new Error(`${name} not found in bot.js`);
    source = source.replace(line, `const ${name} = ${value};`);
}
fs.writeFileSync(path.join(dir, 'bot.js'), source);
fs.writeFileSync(path.join(dir, '.env'), 'TELEGRAM_TOKEN=123456:TEST\nAUTHORIZED_USERS=1\n');
fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ accounts: [{ username: 'acc1', password: 'pw', games: [730] }] }));
process.env.NODE_PATH = path.join(REPO, 'node_modules');
Module._initPaths();

let failed = 0;
function check(name, condition) {
    console.log(`${condition ? '✓' : '✗'} ${name}`);
    if (!condition) { failed++; console.log(`   delivered: ${JSON.stringify(delivered)}, attempts: ${attempts}`); }
}
const errors = [];
process.on('uncaughtException', e => errors.push(e));
process.on('unhandledRejection', e => errors.push(e));

let updateId = 1;
async function cmd(text, wait = 600) {
    delivered.length = 0;
    attempts = 0;
    updates.push({ update_id: updateId, message: { message_id: updateId++, text, chat: { id: 1 }, from: { id: 1 } } });
    await sleep(wait);
}
const got = text => delivered.filter(t => t.includes(text)).length;

server.listen(0, '127.0.0.1', async () => {
    require(path.join(dir, 'bot.js'));
    await sleep(1000);

    await cmd('/status');
    check('commands work through the real Telegram library', got('acc1: 🟢 online') === 1);
    failures.push('drop', 502, 429);
    await cmd('/status', 1200);
    check('a message is sent again after network, server and rate limit errors', got('acc1: 🟢 online') === 1 && attempts === 4);
    failures.push(403);
    await cmd('/status', 800);
    check('a message is not sent again when the chat blocked the bot', attempts === 1);

    let clients = FakeSteamUser.count;
    FakeSteamUser.players = silent;
    await sleep(1200);
    check('the session is kept while Steam answers one of the two checks', FakeSteamUser.count === clients);
    FakeSteamUser.changes = silent;
    await sleep(1200);
    check('the session is recreated when Steam answers neither', FakeSteamUser.count > clients);
    FakeSteamUser.players = FakeSteamUser.changes = ok;
    await cmd('/restart acc1', 800);

    // wait for the login that follows a reset (5 s)
    await sleep(5500);
    delivered.length = 0;
    steam.emit('disconnected', 0, 'test');
    await sleep(600);
    check('a short disconnection is not reported', got('Offline') === 0);
    await sleep(1400);
    check('a long one is reported once', got('Offline for more than') === 1 && got('acc1') === 1);
    steam.emit('loggedOn');
    await sleep(400);
    check('the owner is told when the account is back', got('acc1 is back online') === 1);
    delivered.length = 0;
    steam.emit('disconnected', 0, 'test');
    steam.emit('loggedOn');
    await sleep(400);
    check('a quick reconnection stays silent', got('back online') === 0);

    fs.rmSync(path.join(dir, 'accounts.json'));
    fs.mkdirSync(path.join(dir, 'accounts.json')); // saving over a folder fails
    await cmd('/persona acc1 away');
    check('the owner is warned when a change cannot be saved', got('Could not save accounts.json') === 1);

    if (errors.length) { failed++; console.log('✗ uncaught errors:\n' + errors.map(e => e.stack || e).join('\n')); }
    console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
});
