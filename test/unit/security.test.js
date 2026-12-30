'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync, spawnSync } = require('child_process');
const { createRedactor } = require('../../src/redact');
const { createBackup, openBackups } = require('../../src/backup');
const { buildPaths } = require('../../src/config');
const { passwordFromEnvFile } = require('../../tools/backup');

const REPO = path.join(__dirname, '..', '..');
const KDF = { N: 1024, r: 8, p: 1 };    // cheap: the real cost is measured in its own test
const PASSWORD = 'a long backup password';
const BOT_TOKEN = `123456789:${'Ab-_1'.repeat(7)}`;
const SECRET = Buffer.alloc(20, 7).toString('base64');

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (iat, sub = 'x') => `${b64({ alg: 'none' })}.${b64({ iat, sub })}.c2ln`;

function sandbox(t, { env = true } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-sec-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const put = (name, text) => {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
    };
    const get = name => fs.readFileSync(path.join(root, name), 'utf8');
    const has = name => fs.existsSync(path.join(root, name));
    if (env) put('.env', `TELEGRAM_TOKEN=${BOT_TOKEN}\nAUTHORIZED_USERS=1\n`);
    put('accounts.json', { accounts: [
        { username: 'acc1', password: 'fake-pass-one', games: [730] },
        { username: 'acc2', password: 'fake-pass-two', games: [440], sharedSecret: SECRET }
    ] });
    put('boosting.json', { boosting: true, antiBanMode: false, accounts: { acc1: true, acc2: false } });
    put('data/settings.json', { offlineMinutes: 60 });
    put('data/tokens/acc1.token', jwt(100));
    put('data/tokens/acc2.token', jwt(100));
    put('data/tokens/acc2.token.bak', jwt(50));
    put('data/tokens/gone.token', jwt(100, 'orphan'));
    const warnings = [];
    const open = (options = {}) => openBackups({ rootDir: root, password: PASSWORD, kdf: KDF, warn: w => warnings.push(w), ...options });
    return { root, put, get, has, open, warnings };
}

/** A correctly encrypted backup with any content: what somebody who knows the password could make. */
function forge(root, content, { header = {}, password = PASSWORD, raw } = {}) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const head = Buffer.from(`${JSON.stringify({
        format: 'steambot-backup', version: 1, createdAt: 1, reason: 'x', key: 'password', kdf: KDF,
        salt: salt.toString('base64'), iv: iv.toString('base64'), ...header
    })}\n`);
    const cipher = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(password, salt, 32, KDF), iv);
    cipher.setAAD(head);
    const body = Buffer.concat([cipher.update(raw || zlib.gzipSync(JSON.stringify(content))), cipher.final(), cipher.getAuthTag()]);
    const name = 'steambot-20200101-000000-abcd.sbk';
    fs.mkdirSync(path.join(root, 'data', 'backups'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'backups', name), Buffer.concat([head, body]));
    return name;
}

function snapshot(root) {
    const out = {};
    const walk = dir => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const file = path.join(dir, e.name);
            if (e.isDirectory()) walk(file); else out[path.relative(root, file)] = fs.readFileSync(file, 'hex');
        }
    };
    walk(root);
    return out;
}

// ---------- Redaction ----------
test('redactor hides registered secrets in every form', () => {
    const r = createRedactor();
    r.add('p$ss"w/rd 1');
    assert.equal(r.clean('login p$ss"w/rd 1 failed'), 'login •••• failed');
    assert.ok(!r.clean(JSON.stringify({ p: 'p$ss"w/rd 1' })).includes('w/rd'));
    assert.ok(!r.clean(encodeURIComponent('p$ss"w/rd 1')).includes('rd'));
    r.remove('p$ss"w/rd 1');
    assert.equal(r.clean('p$ss"w/rd 1'), '••••', 'an old password stays hidden');
    for (let i = 0; i < 50; i++) { r.add(`other secret ${i}`); r.remove(`other secret ${i}`); }
    assert.equal(r.clean('p$ss"w/rd 1'), 'p$ss"w/rd 1', 'but the list does not grow forever');
});

test('redactor: overlapping, shared, short and unusable secrets', () => {
    const r = createRedactor();
    for (const s of ['abcdefgh', 'abcdefghijkl', 'game', 'abc', '', undefined, null]) r.add(s);
    assert.equal(r.clean('x abcdefghijkl y'), 'x •••• y');
    assert.equal(r.clean('/listgames and game abc'), '/listgames and •••• abc');
    r.add('abcdefgh');
    r.remove('abcdefgh');
    assert.equal(r.clean('abcdefgh'), '••••', 'another account still uses it');
    r.remove('never added');
});

test('redactor hides secrets it was never told about', () => {
    const r = createRedactor();
    assert.equal(r.clean(`GET https://api.telegram.org/bot${BOT_TOKEN}/getMe`), 'GET https://api.telegram.org/bot••••/getMe');
    assert.equal(r.clean(`token ${jwt(1)}.`), 'token ••••.');
    assert.ok(!r.clean(`token ${jwt(1).slice(0, 30)}`).includes('eyJ'));
    assert.equal(r.clean(`/secrt acc1 ${SECRET}`), '/secrt acc1 ••••');
});

test('redactor hides command arguments but not the help texts', () => {
    const r = createRedactor();
    assert.equal(r.clean('/addaccount acc1 pw sec'), '/addaccount acc1 •••• ••••');
    assert.equal(r.clean('/setpassword@my_bot acc1 two words'), '/setpassword@my_bot acc1 ••••');
    assert.equal(r.clean('/code acc1 AB12C'), '/code acc1 ••••');
    assert.equal(r.clean('/secret acc1 off'), '/secret acc1 off');
    assert.equal(r.clean('error in /code acc1 AB12C now'), 'error in /code acc1 •••• now');
    assert.equal(r.clean('error in /addaccount acc1 pw sec'), 'error in /addaccount acc1 •••• ••••');
    for (const text of ['/code <username> <code> - Send a Steam Guard code.', 'Reply with: /code acc1 <code>',
        '/addaccount <username> <password> [shared_secret] - Add an account.', 'reply with /code.\nThen /addgame acc1 730',
        '/secret <username> <shared_secret|off> - x', '/status', 'acc1: online | 730', '12:30 1700000000']) {
        assert.equal(r.clean(text), text);
    }
    assert.equal(r.clean(undefined), 'undefined');
});

// ---------- Backups ----------
test('backup and restore bring every file back', async t => {
    const s = sandbox(t);
    const b = s.open();
    const files = ['.env', 'accounts.json', 'boosting.json', 'data/settings.json', 'data/tokens/acc1.token'];
    const before = files.map(s.get);
    const made = await b.create('test');
    assert.equal(b.list()[0].name, made.name);
    assert.equal(b.list()[0].reason, 'test');

    const info = await b.verify(made.name);
    assert.equal(info.accounts, 2);
    assert.equal(info.sessions, 2, 'the session of a removed account is left out');

    const raw = fs.readFileSync(made.file, 'latin1');
    for (const secret of ['fake-pass-one', SECRET, BOT_TOKEN, 'acc1', PASSWORD]) assert.ok(!raw.includes(secret));

    s.put('accounts.json', { accounts: [] });
    s.put('accounts.json.bak', { accounts: [] });
    for (const f of ['.env', 'boosting.json', 'data/settings.json', 'data/tokens/acc1.token']) fs.unlinkSync(path.join(s.root, f));
    const result = await b.restore(made.name);
    assert.deepEqual(files.map(s.get), before);
    assert.equal(s.get('accounts.json.bak'), s.get('accounts.json'));
    assert.equal(result.accounts, 2);
    // the files from before the restore are in a backup of their own
    assert.equal((await b.verify(result.previous)).accounts, 0);
    assert.ok(!Object.keys(snapshot(s.root)).some(f => f.endsWith('.tmp')));
});

test('a restore keeps a session that is newer than the one in the backup', async t => {
    const s = sandbox(t);
    const b = s.open();
    const made = await b.create();
    s.put('data/tokens/acc1.token', jwt(200));
    s.put('data/tokens/acc2.token', 'damaged');
    const result = await b.restore(made.name);
    assert.deepEqual(result.keptSessions, ['acc1']);
    assert.equal(s.get('data/tokens/acc1.token'), jwt(200));
    assert.equal(s.get('data/tokens/acc2.token'), jwt(100));
});

test('without a password a key file is made and needed', async t => {
    const s = sandbox(t);
    const made = await s.open({ password: '' }).create();
    const key = path.join(s.root, 'data', 'backup.key');
    assert.equal(Buffer.from(fs.readFileSync(key, 'utf8'), 'base64').length, 32);
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(key).mode & 0o777, 0o600);
        assert.equal(fs.statSync(made.file).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(made.file)).mode & 0o777, 0o700);
    }
    // setting a password later must not lock out the older backups
    assert.equal((await s.open().verify(made.name)).accounts, 2);
    fs.writeFileSync(key, 'short');
    await assert.rejects(s.open({ password: '' }).create(), /backup\.key is damaged/);
    assert.equal(fs.readFileSync(key, 'utf8'), 'short', 'never replaced silently');
    fs.unlinkSync(key);
    await assert.rejects(s.open({ password: '' }).verify(made.name), /missing/);
});

test('wrong password and any changed byte are refused, and nothing is written', async t => {
    const s = sandbox(t);
    const made = await s.open().create();
    const good = fs.readFileSync(made.file);
    const before = snapshot(s.root);
    await assert.rejects(s.open({ password: 'other password' }).restore(made.name), err => err.user && /wrong password/.test(err.message));
    await assert.rejects(s.open({ password: '' }).restore(made.name), /BACKUP_PASSWORD/);
    assert.deepEqual(snapshot(s.root), before);
    const end = good.indexOf(10);
    for (const at of [2, good.indexOf('createdAt') + 12, end + 1, Math.floor((end + good.length) / 2), good.length - 1]) {
        const bad = Buffer.from(good);
        bad[at] ^= 1;
        fs.writeFileSync(made.file, bad);
        await assert.rejects(s.open().restore(made.name), err => err.user === true, `byte ${at}`);
    }
    for (const cut of [0, 10, end + 5, good.length - 1]) {
        fs.writeFileSync(made.file, good.subarray(0, cut));
        await assert.rejects(s.open().restore(made.name), err => err.user === true, `cut at ${cut}`);
    }
    fs.writeFileSync(made.file, good);
    assert.deepEqual(snapshot(s.root), before);
});

test('hostile content never leaves the folder or gets written in part', async t => {
    const s = sandbox(t);
    const file = (name, text) => ({ path: name, data: Buffer.from(text).toString('base64') });
    const accounts = file('accounts.json', '{"accounts":[]}');
    const bad = [
        [accounts, file('../evil.txt', 'x')],
        [accounts, file('data/tokens/../../evil.token', jwt(1))],
        [accounts, file('data\\tokens\\x.token', jwt(1))],
        [accounts, file('/etc/evil', 'x')],
        [accounts, file('bot.js', 'x')],
        [accounts, file('data/version', 'x')],
        [accounts, file('data/tokens/a.token\0.js', jwt(1))],
        [accounts, file('data/tokens/acc1.token', 'not a token')],
        [accounts, file('.env', 'NOTHING=1')],
        [accounts, file('data/settings.json', '[]')],
        [accounts, accounts],
        [file('accounts.json', '{"accounts":{}}')],
        [file('accounts.json', '{"accounts":[')],
        [file('boosting.json', '{}')],
        [accounts, null],
        Array(501).fill(accounts)
    ];
    for (const files of bad) {
        const name = forge(s.root, { files });
        const before = snapshot(s.root);
        await assert.rejects(s.open().restore(name), err => err.user === true, JSON.stringify(files).slice(0, 90));
        assert.deepEqual(snapshot(s.root), before);
    }
    const bomb = forge(s.root, null, { raw: zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024)) });
    await assert.rejects(s.open().verify(bomb), /damaged/);
    for (const header of [{ version: 2 }, { kdf: { N: 2 ** 30, r: 8, p: 1 } }, { kdf: { N: 1000, r: 8, p: 1 } }, { kdf: null }, { iv: '' }, { key: 'none' }]) {
        await assert.rejects(s.open().verify(forge(s.root, { files: [accounts] }, { header })), err => err.user === true);
    }
    // the same forged file with good content does work, so the refusals above are real
    assert.equal((await s.open().restore(forge(s.root, { files: [accounts] }))).accounts, 0);
});

test('only names made by create() are accepted', async t => {
    const s = sandbox(t);
    const b = s.open();
    const made = await b.create();
    for (const name of ['../../accounts.json', `../backups/${made.name}`, made.file, `${made.name}\n`, '', undefined, 'x.sbk']) {
        await assert.rejects(b.restore(name), /Backup not found/);
        await assert.rejects(b.verify(name), /Backup not found/);
    }
});

test('a restore that fails halfway puts the previous files back', async t => {
    const s = sandbox(t);
    const b = s.open();
    const made = await b.create();
    s.put('accounts.json', { accounts: [{ username: 'acc9', password: 'fake-pass-nine', games: [] }] });
    s.put('.env', 'TELEGRAM_TOKEN=changed\nAUTHORIZED_USERS=2\n');
    const before = snapshot(s.root);
    const rename = fs.renameSync;
    t.after(() => { fs.renameSync = rename; });
    fs.renameSync = (from, to) => {
        if (from.endsWith('boosting.json.restore.tmp')) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        return rename(from, to);
    };
    await assert.rejects(b.restore(made.name), /no space/);
    fs.renameSync = rename;
    const after = snapshot(s.root);
    for (const name of Object.keys(before)) assert.equal(after[name], before[name], name);
    assert.ok(!Object.keys(after).some(f => f.endsWith('.tmp')));
});

test('a damaged accounts.json is not backed up, but can be repaired by a restore', async t => {
    const s = sandbox(t);
    const b = s.open();
    const made = await b.create();
    s.put('accounts.json', '{"accounts": [');
    await assert.rejects(b.create(), /accounts\.json is not valid JSON/);
    assert.equal(b.list().length, 1);
    const result = await b.restore(made.name);
    assert.equal(JSON.parse(s.get('accounts.json')).accounts.length, 2);
    assert.ok(result.previous);
    fs.unlinkSync(path.join(s.root, 'accounts.json'));
    await assert.rejects(b.create(), /missing/);
    s.put('accounts.json', '\uFEFF{"accounts":[]}');
    await b.create();   // saved with a Windows editor: the bot accepts it too
});

test('five backups are kept, and the one being restored is never deleted', async t => {
    const s = sandbox(t);
    const b = s.open();
    const oldest = forge(s.root, { files: [{ path: 'accounts.json', data: Buffer.from('{"accounts":[]}').toString('base64') }] });
    for (let i = 0; i < 4; i++) await b.create();
    assert.equal(b.list().length, 5);
    await b.restore(oldest);
    assert.equal(b.list().length, 5);
    assert.ok(b.list().some(x => x.name === oldest));
    s.put('data/backups/notes.txt', 'mine');
    await Promise.all([b.create(), b.create()]);
    assert.equal(b.list().length, 5);
    assert.equal(await b.removeAll(), 5);
    assert.ok(s.has('data/backups/notes.txt'), 'other files are left alone');
});

test('forgetAccount leaves no copy of the credentials', async t => {
    const s = sandbox(t);
    const b = s.open();
    const old = await b.create();
    s.put('accounts.json.bak', s.get('accounts.json'));
    s.put('accounts.json.damaged', 'password: fake-pass-two');
    s.put('data/machineAuthToken.acc2.txt', 'x');
    s.put('data/machineAuthToken.acc1.txt', 'x');
    await assert.rejects(b.forgetAccount('ACC2'), /still in accounts\.json/);
    assert.ok(s.has('data/tokens/acc2.token'));

    s.put('accounts.json', { accounts: [JSON.parse(s.get('accounts.json')).accounts[0]] });
    const result = await b.forgetAccount('acc2');
    assert.equal(result.removed, 1);
    assert.ok(!fs.existsSync(old.file));
    assert.equal((await b.verify(result.backup.name)).accounts, 1);
    assert.ok(!s.get('accounts.json.bak').includes('fake-pass-two'));
    for (const f of ['accounts.json.damaged', 'data/tokens/acc2.token', 'data/tokens/acc2.token.bak', 'data/machineAuthToken.acc2.txt']) assert.ok(!s.has(f), f);
    for (const f of ['data/tokens/acc1.token', 'data/machineAuthToken.acc1.txt']) assert.ok(s.has(f), f);

    await b.removeAll();
    assert.deepEqual(await b.forgetAccount('acc2'), { backup: null, removed: 0 });
});

test('the real cost stays below 64 MB and does not block the bot', async t => {
    const s = sandbox(t);
    const b = openBackups({ rootDir: s.root, password: PASSWORD });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const made = await b.create();
    clearInterval(timer);
    const header = JSON.parse(fs.readFileSync(made.file, 'utf8').split('\n')[0]);
    assert.ok(128 * header.kdf.N * header.kdf.r < 64 * 1024 * 1024);
    assert.ok(header.kdf.N >= 1 << 15);
    assert.ok(ticks > 2, `only ${ticks} ticks`);
});

test('service: weekly backup, settings, events and one alert', async t => {
    const s = sandbox(t);
    const events = [];
    const notes = [];
    let auto = false;
    const log = () => {};
    log.warn = () => {};
    const b = createBackup({
        config: { paths: buildPaths(s.root), backupPassword: PASSWORD }, timers: { backupFirst: 5, backupCheck: 5 }, log,
        backupKdf: KDF, settings: { get: () => auto }, events: { add: (type, text) => events.push(`${type}: ${text}`) },
        notify: (type, text) => notes.push(`${type}: ${text}`)
    });
    assert.equal(await b.weekly(), null);
    auto = true;
    const accounts = s.get('accounts.json');
    s.put('accounts.json', 'broken');
    await b.weekly();
    await b.weekly();
    assert.equal(notes.length, 1);
    s.put('accounts.json', accounts);
    b.start();
    t.after(b.stop);
    for (let i = 0; i < 100 && !b.list().length; i++) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 60));
    b.stop();
    assert.equal(b.list().length, 1, 'one is enough for a week');
    assert.ok(events.includes('backup: Backup made (weekly)'));
    assert.ok(!events.join().includes('fake-pass'));
});

// ---------- Command line ----------
test('command line: create, list, verify, restore without node_modules', t => {
    const s = sandbox(t);
    // a copy of only the files it needs
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-cli-'));
    t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
    for (const f of ['src/backup.js', 'src/store.js', 'src/util.js', 'tools/backup.js']) {
        fs.mkdirSync(path.dirname(path.join(copy, f)), { recursive: true });
        fs.copyFileSync(path.join(REPO, f), path.join(copy, f));
    }
    const env = { ...process.env };
    delete env.BACKUP_PASSWORD;
    const run = (...args) => execFileSync(process.execPath, [path.join(copy, 'tools', 'backup.js'), ...args, '--root', s.root], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    s.put('.env', `${s.get('.env')}BACKUP_PASSWORD="from the env file"\n`);
    assert.match(run('create'), /✅ steambot-/);
    assert.match(run('list'), /password {2}manual/);
    const out = run('verify');
    assert.match(out, /2 account\(s\), 2 session\(s\)/);
    assert.ok(!/fake-pass|from the env/.test(out));
    const name = fs.readdirSync(path.join(s.root, 'data', 'backups'))[0];

    // a new SD card: only the backup file and the password are left
    const fresh = sandbox(t, { env: false });
    fs.rmSync(fresh.root, { recursive: true });
    fs.mkdirSync(fresh.root);
    const file = path.join(s.root, 'data', 'backups', name);
    const cli = (args, extra) => spawnSync(process.execPath, [path.join(copy, 'tools', 'backup.js'), ...args, '--root', fresh.root], { env: { ...env, ...extra }, input: '' });
    const failed = cli(['restore', file]);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr.toString(), /BACKUP_PASSWORD/);
    assert.deepEqual(fs.readdirSync(fresh.root), []);
    const ok = cli(['restore', file], { BACKUP_PASSWORD: 'from the env file' });
    assert.equal(ok.status, 0, ok.stderr.toString());
    assert.equal(fresh.get('accounts.json'), s.get('accounts.json'));
    assert.equal(fresh.get('.env'), s.get('.env'));
    assert.equal(cli(['nonsense']).status, 2);
});

test('the .env password is read exactly like the bot reads it', t => {
    const { parse } = require('dotenv');
    const s = sandbox(t);
    for (const line of ['BACKUP_PASSWORD=plain', 'BACKUP_PASSWORD = spaces around ', 'BACKUP_PASSWORD="a # b"', "BACKUP_PASSWORD='x y' # note",
        'BACKUP_PASSWORD=cut#here', 'export BACKUP_PASSWORD=exp', 'BACKUP_PASSWORD=', 'BACKUP_PASSWORD="n\\nl"', '#BACKUP_PASSWORD=no',
        'BACKUP_PASSWORD=one\r\nBACKUP_PASSWORD=two', 'OTHER=1', 'BACKUP_PASSWORD="open', 'BACKUP_PASSWORD: yaml', 'XBACKUP_PASSWORD=no']) {
        s.put('.env', `A=1\n${line}\nB=2\n`);
        assert.equal(passwordFromEnvFile(path.join(s.root, '.env')), parse(s.get('.env')).BACKUP_PASSWORD || '', line);
    }
    assert.equal(passwordFromEnvFile(path.join(s.root, 'missing')), '');
});
