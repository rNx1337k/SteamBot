'use strict';
// Runs the real application in a temporary folder against the fake Steam and the fake Telegram.
//
//   const sb = await createSandbox({ accounts: [{ username: 'acc1', password: 'pw', games: [730] }] });
//   await sb.online('acc1');
//   const reply = await sb.cmd('/status');
//   await sb.close();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFakeSteam } = require('./fake-steam');
const { createFakeTelegram } = require('./fake-telegram');

const REPO = path.join(__dirname, '..', '..');
const TOKEN = '123456789:AAtest-fake-telegram-token_0123456789';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Everything short, except the periodic jobs a test has to ask for
const FAST_TIMERS = {
    loginGap: 10, probeInterval: 60000, probeTimeout: 150, gamesRefresh: 3600000,
    watchdogInterval: 60000, loginStuck: 600000, guardTimeout: 900000, guardRetry: 3600000,
    notifyCooldown: 3600000, hoursFirst: 60000, hoursInterval: 60000,
    sendRetries: [50, 50, 50], refuseCooldown: 3600000, inboxPoll: 100, healthyAfter: 60000, shutdownGrace: 50
};

// The bot's log lines go to stdout: keep them for the checks instead of mixing them with the results
const logLines = [];
for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => {
        if (typeof chunk === 'string' && /^\[\d{4}-\d\d-\d\dT/.test(chunk)) {
            logLines.push(chunk);
            if (!process.env.SHOW_LOG) {
                const done = rest.find(a => typeof a === 'function');
                if (done) done();
                return true;
            }
        }
        return write(chunk, ...rest);
    };
}

/** Resolves with the first truthy value of fn(); fails with `what` when it takes too long. */
async function waitFor(fn, what = 'condition', timeout = 5000) {
    const end = Date.now() + timeout;
    for (;;) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
        await sleep(10);
    }
}

/**
 * accounts   content of accounts.json; a string is written as it is, null leaves the file out
 * steam      options per account for the fake Steam, e.g. { acc1: { guard: 'email' } }
 * files      other files to create first: { 'data/hours.json': '...' } (objects become JSON)
 * env        added to TELEGRAM_TOKEN and AUTHORIZED_USERS=1
 * start      false: create the folder only; call sb.start() later
 */
async function createSandbox({ accounts = [{ username: 'acc1', password: 'pw-acc1', games: [730] }], steam = {}, files = {}, env = {}, timers = {}, start = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-test-'));
    const file = name => path.join(dir, name);
    const write = (name, content) => {
        fs.mkdirSync(path.dirname(file(name)), { recursive: true });
        fs.writeFileSync(file(name), typeof content === 'string' ? content : JSON.stringify(content));
    };
    const fullEnv = { TELEGRAM_TOKEN: TOKEN, AUTHORIZED_USERS: '1', ...env };
    fs.copyFileSync(path.join(REPO, 'package.json'), file('package.json'));
    write('.env', Object.entries(fullEnv).map(([k, v]) => `${k}=${v}\n`).join(''));
    if (accounts !== null) write('accounts.json', typeof accounts === 'string' ? accounts : { accounts });

    const fakeSteam = createFakeSteam(steam);
    const telegram = await createFakeTelegram();
    const resolved = typeof files === 'function' ? files(fakeSteam) : files;
    for (const [name, content] of Object.entries(resolved)) write(name, content);

    const sb = {
        dir, file, write, steam: fakeSteam, telegram, app: null, ctx: null,
        exits: [],                 // codes the application asked to exit with
        env: fullEnv,
        timers: { ...FAST_TIMERS, ...timers },
        read: name => fs.readFileSync(file(name), 'utf8'),
        json: name => JSON.parse(fs.readFileSync(file(name), 'utf8')),
        accounts: () => JSON.parse(fs.readFileSync(file('accounts.json'), 'utf8')).accounts,
        logFrom: logLines.length,
        logs: () => logLines.slice(sb.logFrom).join('')
    };

    sb.start = async () => {
        const { createApp } = require(path.join(REPO, 'src', 'app.js'));
        sb.app = createApp({
            rootDir: dir, env: { ...fullEnv }, timers: sb.timers,
            deps: { SteamUser: fakeSteam.SteamUser, SteamTotp: fakeSteam.SteamTotp, TelegramBot: telegram.TelegramBot },
            onExit: code => sb.exits.push(code)
        });
        sb.ctx = sb.app.ctx;
        await sb.app.start();
        return sb;
    };
    sb.stop = async (reason = 'test') => {
        const app = sb.app;
        sb.app = null;
        if (app) await app.shutdown(reason);
        fakeSteam.close();
    };
    sb.restart = async () => { await sb.stop(); return sb.start(); };

    /** Waits until every named account is logged in. */
    sb.online = (...names) => waitFor(() => names.every(n => fakeSteam.client(n)), () => `login of ${names.filter(n => !fakeSteam.client(n)).join(', ')}`);

    const since = (chat, mark) => telegram.messages.filter(m => m.chat === chat && (m.id >= mark.id || m.at > mark.at || m.edits > (mark.edits.get(m.id) || 0)));
    const mark = () => ({ id: (telegram.messages.length ? Math.max(...telegram.messages.map(m => m.id)) + 1 : 0), at: Infinity, edits: new Map(telegram.messages.map(m => [m.id, m.edits])) });

    async function collect(chat, m, { until, quiet = 60, timeout = 3000, silence = 5000 }) {
        const text = () => since(chat, m).map(x => x.text).join('\n');
        const started = Date.now();
        let last = '', changed = Date.now();
        for (;;) {
            const now = text();
            if (now !== last) { last = now; changed = Date.now(); }
            if (until) {
                if (until instanceof RegExp ? until.test(now) : now.includes(until)) return now;
                if (Date.now() - started > timeout) throw new Error(`no reply matching ${until}; got: ${JSON.stringify(now)}`);
            } else if (now ? Date.now() - changed >= quiet : Date.now() - started >= silence) return now;
            await sleep(10);
        }
    }

    /**
     * Sends a command and returns everything the chat received because of it.
     * until: wait for this text/regexp; otherwise it returns when the bot goes quiet.
     * silence: how long to wait for a first answer; make it short where no answer is expected.
     */
    sb.cmd = async (text, { from = 1, chat = from, ...options } = {}) => {
        const m = mark();
        sb.lastCommandId = telegram.message(text, { from, chat });
        return collect(chat, m, options);
    };
    /** Presses a button and returns the text of the messages it sent or edited. */
    sb.click = async (message, button, { from = 1, ...options } = {}) => {
        const m = mark();
        sb.lastClickId = telegram.click(message, button, { from });
        return collect(message.chat, m, options);
    };
    let inboxSerial = 0;
    /** A command from the home dashboard (a file in data/inbox). */
    sb.inbox = async (text, options = {}) => {
        const m = mark();
        fs.mkdirSync(file('data/inbox'), { recursive: true });
        const name = file(`data/inbox/${Date.now()}-${++inboxSerial}.json`);
        fs.writeFileSync(name + '.part', JSON.stringify({ text }));
        fs.renameSync(name + '.part', name);
        return collect(1, m, options);
    };
    sb.close = async () => {
        try { await sb.stop(); } finally {
            await telegram.close();
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
    };

    if (start) {
        try { await sb.start(); } catch (err) { await sb.close(); throw err; }
    }
    return sb;
}

module.exports = { createSandbox, waitFor, sleep, FAST_TIMERS, TOKEN, REPO };
