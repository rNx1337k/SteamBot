'use strict';
// Encrypted backups of the configuration: .env, accounts.json, boosting.json, settings and sessions.
// Only Node itself, src/store.js and src/util.js are needed, so tools/backup.js works even without node_modules.
//
// File: one line of JSON (the header) + "\n" + ciphertext + 16 byte tag. The ciphertext is
// AES-256-GCM of a gzipped JSON { files: [{ path, data (base64) }] }; the header is authenticated too.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { writeFileAtomic, fsyncDir } = require('./store');
const { userError } = require('./util');

const scrypt = promisify(crypto.scrypt);    // runs outside the main thread: the bot keeps working
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const FORMAT = 'steambot-backup';
const VERSION = 1;
const KEEP = 5;
const TAG = 16;
const KDF = Object.freeze({ N: 1 << 15, r: 8, p: 1 });     // 32 MB, a few seconds on a Pi Zero
const MAX_N = 1 << 16;                      // a damaged header must not make the Pi run out of memory
const MAX_BACKUP = 8 * 1024 * 1024;
const MAX_CONTENT = 16 * 1024 * 1024;
const MAX_FILES = 500;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const FIRST_CHECK = 10 * 60 * 1000;
const CHECK_EVERY = 6 * 60 * 60 * 1000;

const NAME = /^steambot-\d{8}-\d{6}-[0-9a-f]{4}\.sbk$/;
const TOKEN_PATH = /^data\/tokens\/([a-zA-Z0-9._-]{1,128})\.token$/;
const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const tokenName = username => String(username).replace(/[^a-zA-Z0-9._-]/g, '_');

/** Content of a file, or null when it doesn't exist. Any other problem is an error. */
function readOptional(file) {
    try {
        return fs.readFileSync(file);
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
    }
}

function unlinkIfExists(file) {
    try {
        fs.unlinkSync(file);
        return true;
    } catch (err) {
        if (err.code === 'ENOENT') return false;
        throw err;
    }
}

function parseObject(name, data) {
    let value;
    // the parser's own message is left out: it quotes the file, which holds passwords
    try { value = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, '')); } catch { throw userError(`${name} is not valid JSON`); }
    if (!isObject(value)) throw userError(`${name} does not have the expected content`);
    return value;
}

function parseAccounts(data) {
    const { accounts } = parseObject('accounts.json', data);
    if (!Array.isArray(accounts)) throw userError('accounts.json has no "accounts" list');
    return accounts.filter(a => a && typeof a.username === 'string' && a.username);
}

/** When Steam issued a session token (seconds), 0 when it can't be read. */
function issuedAt(token) {
    try {
        return Number(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).iat) || 0;
    } catch {
        return 0;   // not a readable token: the one in the backup is used
    }
}

/** Everything a restore needs to know about one file, checked before anything is written. */
function checkFile(name, data) {
    if (name === 'accounts.json') parseAccounts(data);
    else if (name === 'boosting.json' || name === 'data/settings.json') parseObject(name, data);
    else if (name === '.env') {
        const text = data.toString('utf8');
        if (!/^\s*(export\s+)?TELEGRAM_TOKEN\s*[=:]/m.test(text) || !/^\s*(export\s+)?AUTHORIZED_USERS\s*[=:]/m.test(text)) {
            throw userError('.env has no TELEGRAM_TOKEN or AUTHORIZED_USERS');
        }
    } else if (TOKEN_PATH.test(name)) {
        if (!JWT.test(data.toString('utf8').trim())) throw userError(`${name} is damaged`);
    } else {
        // the list of allowed names is what stops "../../something" from being written
        throw userError(`unexpected file in the backup: ${JSON.stringify(name).slice(0, 80)}`);
    }
}

function parseContent(json) {
    let content;
    try { content = JSON.parse(json.toString('utf8')); } catch { throw userError('The content of the backup is damaged.'); }
    if (!isObject(content) || !Array.isArray(content.files) || content.files.length > MAX_FILES) {
        throw userError('The content of the backup is damaged.');
    }
    const files = new Map();
    const seen = new Set();
    for (const file of content.files) {
        if (!isObject(file) || typeof file.path !== 'string' || typeof file.data !== 'string') {
            throw userError('The content of the backup is damaged.');
        }
        const key = file.path.toLowerCase();
        if (seen.has(key)) throw userError(`${file.path} is in the backup twice`);
        seen.add(key);
        const data = Buffer.from(file.data, 'base64');
        checkFile(file.path, data);
        files.set(file.path, data);
    }
    if (!files.has('accounts.json')) throw userError('The backup has no accounts.json.');
    return files;
}

function parseHeader(line) {
    let header;
    try { header = JSON.parse(line); } catch { header = null; }
    if (!isObject(header) || header.format !== FORMAT) throw userError('This is not a SteamBot backup, or it is damaged.');
    if (header.version !== VERSION) {
        throw userError(`This backup uses format ${String(header.version).slice(0, 10)}, which this version of the bot does not know. Update the bot first.`);
    }
    const { N, r, p } = isObject(header.kdf) ? header.kdf : {};
    const salt = Buffer.from(String(header.salt), 'base64');
    const iv = Buffer.from(String(header.iv), 'base64');
    const goodKdf = Number.isInteger(N) && N >= 1024 && N <= MAX_N && (N & (N - 1)) === 0 && r === 8 && p === 1;
    if (!goodKdf || salt.length !== 16 || iv.length !== 12 || !['password', 'file'].includes(header.key)) {
        throw userError('The header of the backup is damaged.');
    }
    return { ...header, kdf: { N, r, p }, salt, iv };
}

function splitBackup(raw) {
    const end = raw.subarray(0, 1024).indexOf(10);
    if (end === -1 || raw.length < end + 1 + TAG) throw userError('This is not a SteamBot backup, or it is damaged.');
    return {
        header: parseHeader(raw.toString('utf8', 0, end)),
        aad: raw.subarray(0, end + 1),
        body: raw.subarray(end + 1, raw.length - TAG),
        tag: raw.subarray(raw.length - TAG)
    };
}

const deriveKey = (secret, salt, { N, r, p }) => scrypt(secret, salt, 32, { N, r, p, maxmem: 128 * N * r + 1024 * 1024 });

/**
 * Backups of one installation, without the rest of the bot.
 * `kdf` is only for the tests: the default cost is what protects a copied backup.
 */
function openBackups({ rootDir, password = '', warn = () => {}, kdf = KDF, keep = KEEP }) {
    const dataDir = path.join(rootDir, 'data');
    const tokensDir = path.join(dataDir, 'tokens');
    const dir = path.join(dataDir, 'backups');
    const keyFile = path.join(dataDir, 'backup.key');
    const full = name => path.join(rootDir, ...name.split('/'));

    // One operation at a time: /backup and the weekly backup must not run over each other
    let last = Promise.resolve();
    function exclusive(work) {
        const run = last.then(work);
        last = run.catch(() => { /* reported to the caller of that operation */ });
        return run;
    }

    // `sudo node tools/backup.js` would leave files of root that the bot can't read
    function giveToOwner(file) {
        if (!process.getuid || process.getuid() !== 0) return;
        const { uid, gid } = fs.statSync(rootDir);
        fs.lchownSync(file, uid, gid);
    }

    function makeDir(directory, mode) {
        const isNew = !fs.existsSync(directory);
        fs.mkdirSync(directory, { recursive: true, mode });
        if (isNew) giveToOwner(directory);
    }

    function write(file, content) {
        writeFileAtomic(file, content);
        giveToOwner(file);
    }

    function readKeyFile() {
        const raw = readOptional(keyFile);
        if (!raw) return null;
        const text = raw.toString('utf8').trim();
        if (Buffer.from(text, 'base64').length !== 32) {
            throw userError('data/backup.key is damaged. Backups made with it can no longer be opened; delete it and a new key is made.');
        }
        return text;
    }

    function secretToEncrypt() {
        if (password) return { key: 'password', secret: password };
        let secret = readKeyFile();
        if (!secret) {
            secret = crypto.randomBytes(32).toString('base64');
            makeDir(dataDir, 0o700);
            write(keyFile, `${secret}\n`);
        }
        return { key: 'file', secret };
    }

    function secretToDecrypt(header) {
        if (header.key === 'password') {
            if (!password) throw userError('This backup needs its password: set BACKUP_PASSWORD.');
            return password;
        }
        const secret = readKeyFile();
        if (!secret) throw userError('This backup needs the key it was made with (data/backup.key), which is missing.');
        return secret;
    }

    // ---------- Reading ----------
    async function readBackup(file) {
        let stat;
        try { stat = fs.statSync(file); } catch (err) {
            if (err.code === 'ENOENT') throw userError('Backup not found.');
            throw err;
        }
        if (!stat.isFile() || stat.size > MAX_BACKUP) throw userError('This is not a SteamBot backup, or it is damaged.');
        const { header, aad, body, tag } = splitBackup(fs.readFileSync(file));
        const key = await deriveKey(secretToDecrypt(header), header.salt, header.kdf);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.iv, { authTagLength: TAG });
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        let packed;
        try {
            packed = Buffer.concat([decipher.update(body), decipher.final()]);
        } catch {
            throw userError(`Could not open the backup: wrong ${header.key === 'password' ? 'password' : 'key'}, or the file is damaged.`);
        }
        let json;
        try {
            json = await gunzip(packed, { maxOutputLength: MAX_CONTENT });
        } catch {
            throw userError('The content of the backup is damaged.');
        }
        return { header, files: parseContent(json) };
    }

    /** Path of a backup of this installation. Only names made by create() are accepted. */
    function pathOf(name) {
        if (typeof name !== 'string' || !NAME.test(name)) throw userError('Backup not found.');
        return path.join(dir, name);
    }

    function describe(name) {
        const file = path.join(dir, name);
        const { size, mtimeMs } = fs.statSync(file);
        const info = { file, name, size, createdAt: mtimeMs, reason: '', key: null };
        const fd = fs.openSync(file, 'r');
        try {
            const head = Buffer.alloc(1024);
            const length = fs.readSync(fd, head, 0, head.length, 0);
            const header = parseHeader(head.toString('utf8', 0, Math.max(0, head.subarray(0, length).indexOf(10))));
            info.createdAt = Number(header.createdAt) || mtimeMs;
            info.reason = String(header.reason || '');
            info.key = header.key;
        } catch (err) {
            info.damaged = err.message;
        } finally {
            fs.closeSync(fd);
        }
        return info;
    }

    /** Newest first. */
    function list() {
        let names;
        try {
            names = fs.readdirSync(dir);
        } catch (err) {
            if (err.code === 'ENOENT') return [];
            throw err;
        }
        return names.filter(name => NAME.test(name)).map(describe)
            .sort((a, b) => b.createdAt - a.createdAt || (a.name < b.name ? 1 : -1));
    }

    // ---------- Creating ----------
    /** `asIs` also accepts damaged files: used to keep the current ones before a restore. */
    function collect(asIs) {
        const files = [];
        for (const name of ['.env', 'accounts.json', 'boosting.json', 'data/settings.json']) {
            const data = readOptional(full(name));
            if (!data) continue;
            try {
                checkFile(name, data);
            } catch (err) {
                // a backup of a damaged accounts.json would push the good ones out
                if (!asIs && name === 'accounts.json') throw userError(`No backup made: ${err.message}.`);
                warn(`⚠️ backup: ${err.message}`);
                if (!asIs) continue;
            }
            files.push({ name, data });
        }
        const accounts = files.find(f => f.name === 'accounts.json');
        if (!accounts && !asIs) throw userError('No backup made: accounts.json is missing.');

        // only the sessions of current accounts: a removed one must not live on in the backups
        let wanted = null;
        try {
            wanted = accounts && new Set(parseAccounts(accounts.data).map(a => tokenName(a.username).toLowerCase()));
        } catch (err) {
            warn(`⚠️ backup: ${err.message}, keeping every session`);   // only reached with asIs
        }
        let names = [];
        try { names = fs.readdirSync(tokensDir); } catch (err) { if (err.code !== 'ENOENT') throw err; }
        for (const file of names) {
            const match = TOKEN_PATH.exec(`data/tokens/${file}`);
            if (!match || (wanted && !wanted.has(match[1].toLowerCase()))) continue;
            const data = readOptional(path.join(tokensDir, file));
            if (data && JWT.test(data.toString('utf8').trim())) files.push({ name: `data/tokens/${file}`, data });
        }
        return files;
    }

    function prune(protect) {
        const extra = list().filter(b => !protect.includes(b.name)).slice(Math.max(0, keep - protect.length));
        for (const { file } of extra) unlinkIfExists(file);
    }

    async function writeBackup(reason, files, protect = []) {
        const { key, secret } = secretToEncrypt();
        const now = new Date();
        const salt = crypto.randomBytes(16);
        const iv = crypto.randomBytes(12);
        const header = Buffer.from(`${JSON.stringify({
            format: FORMAT, version: VERSION, createdAt: now.getTime(), reason: String(reason).slice(0, 60), key,
            kdf: { name: 'scrypt', ...kdf }, salt: salt.toString('base64'), iv: iv.toString('base64')
        })}\n`);
        const packed = await gzip(JSON.stringify({ files: files.map(f => ({ path: f.name, data: f.data.toString('base64') })) }));
        const cipher = crypto.createCipheriv('aes-256-gcm', await deriveKey(secret, salt, kdf), iv, { authTagLength: TAG });
        cipher.setAAD(header);
        const raw = Buffer.concat([header, cipher.update(packed), cipher.final(), cipher.getAuthTag()]);

        const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
        const name = `steambot-${stamp}-${crypto.randomBytes(2).toString('hex')}.sbk`;
        const file = path.join(dir, name);
        makeDir(dataDir, 0o700);
        makeDir(dir, 0o700);
        write(file, raw);
        // read it back before older ones are deleted: a full SD card can cut a file short
        if (!fs.readFileSync(file).equals(raw)) {
            unlinkIfExists(file);
            throw userError('The backup could not be written correctly. Is the SD card full or failing?');
        }
        prune([name, ...protect]);
        return { file, name, size: raw.length, createdAt: now.getTime() };
    }

    // ---------- Restoring ----------
    /** All files are staged first, then renamed. If a rename fails, the previous files come back. */
    function replaceFiles(files) {
        const staged = [];
        const done = [];
        try {
            for (const [name, data] of files) {
                const target = full(name);
                makeDir(path.dirname(target), 0o700);
                const tmp = `${target}.restore.tmp`;
                staged.push({ target, tmp, before: readOptional(target) });
                write(tmp, data);
            }
            for (const item of staged) {
                fs.renameSync(item.tmp, item.target);
                done.push(item);
            }
        } catch (err) {
            for (const { target, before } of done.reverse()) {
                try {
                    if (before) write(target, before); else unlinkIfExists(target);
                } catch (undo) {
                    warn(`❌ restore: could not put ${path.basename(target)} back: ${undo.message}`);
                }
            }
            throw err;
        } finally {
            for (const { tmp } of staged) {
                try { unlinkIfExists(tmp); } catch (err) { warn(`⚠️ restore: ${err.message}`); }
            }
        }
        for (const directory of new Set(staged.map(item => path.dirname(item.target)))) fsyncDir(directory);
    }

    async function restoreFrom(file) {
        const { header, files } = await readBackup(file);

        // Steam may have renewed a session since the backup: going back to the older one could
        // end in a new Steam Guard code
        const keptSessions = [];
        for (const [name, data] of files) {
            if (!TOKEN_PATH.test(name)) continue;
            const current = readOptional(full(name));
            const text = current ? current.toString('utf8').trim() : '';
            if (JWT.test(text) && issuedAt(text) > issuedAt(data.toString('utf8').trim())) {
                files.delete(name);
                keptSessions.push(TOKEN_PATH.exec(name)[1]);
            }
        }

        const current = collect(true);
        const inside = path.dirname(path.resolve(file)) === path.resolve(dir) ? [path.basename(file)] : [];
        const before = current.length ? await writeBackup('before restore', current, inside) : null;

        replaceFiles(files);
        // the bot repairs a damaged accounts.json from its .bak: it must match what was restored
        if (fs.existsSync(full('accounts.json.bak'))) write(full('accounts.json.bak'), files.get('accounts.json'));
        return {
            files: [...files.keys()],
            accounts: parseAccounts(files.get('accounts.json')).length,
            createdAt: Number(header.createdAt) || null,
            keptSessions,
            previous: before && before.name
        };
    }

    async function verifyFile(file) {
        const { header, files } = await readBackup(file);
        return {
            ok: true,
            createdAt: Number(header.createdAt) || null,
            reason: String(header.reason || ''),
            files: [...files.keys()],
            accounts: parseAccounts(files.get('accounts.json')).length,
            sessions: [...files.keys()].filter(name => TOKEN_PATH.test(name)).length
        };
    }

    function removeAllNow(except) {
        let removed = 0;
        for (const { file, name } of list()) if (name !== except && unlinkIfExists(file)) removed++;
        return removed;
    }

    /**
     * Deletes what is left of an account after accounts.json was saved without it: its session files,
     * accounts.json.bak and every backup that may contain it. A fresh backup replaces the old ones.
     */
    async function forgetAccountNow(username) {
        const raw = readOptional(full('accounts.json'));
        const accounts = raw ? parseAccounts(raw) : [];
        const wanted = String(username).toLowerCase();
        if (accounts.some(a => a.username.toLowerCase() === wanted)) {
            throw userError(`${username} is still in accounts.json, so its data was not deleted.`);
        }
        if (raw && fs.existsSync(full('accounts.json.bak'))) write(full('accounts.json.bak'), raw);

        // leftovers of a power cut, and the copy the bot keeps of a file it had to repair
        for (const end of ['.tmp', '.restore.tmp', '.damaged']) unlinkIfExists(full(`accounts.json${end}`));

        // "a b" and "a_b" share a file name: never delete the session of an account that stays
        const base = tokenName(username);
        if (!accounts.some(a => tokenName(a.username).toLowerCase() === base.toLowerCase())) {
            for (const end of ['.token', '.token.bak', '.token.tmp']) unlinkIfExists(path.join(tokensDir, base + end));
        }
        // written by steam-user: lets this account skip the e-mail code. Its name is used without changes.
        if (!/[/\\]/.test(username)) unlinkIfExists(path.join(dataDir, `machineAuthToken.${username}.txt`));

        if (!list().length) return { backup: null, removed: 0 };
        let fresh = null;
        let error = null;
        try {
            fresh = await writeBackup('account removed', collect(false));
        } catch (err) {
            error = err.message;    // the old backups go anyway: they hold the password of the removed account
            warn(`⚠️ backup: ${error}`);
        }
        return { backup: fresh, removed: removeAllNow(fresh && fresh.name), ...(error && { error }) };
    }

    return {
        dir,
        list,
        create: (reason = 'manual') => exclusive(() => writeBackup(reason, collect(false))),
        verify: name => exclusive(() => verifyFile(pathOf(name))),
        restore: name => exclusive(() => restoreFrom(pathOf(name))),
        // any path: only for the command line tool, never with a name that comes from Telegram
        verifyFile: file => exclusive(() => verifyFile(file)),
        restoreFile: file => exclusive(() => restoreFrom(file)),
        removeAll: () => exclusive(() => removeAllNow()),
        forgetAccount: username => exclusive(() => forgetAccountNow(username))
    };
}

/** The backup service of the bot. */
function createBackup(ctx) {
    const { config } = ctx;
    const timers = ctx.timers || {};
    let timer = null;
    let failing = false;
    const store = openBackups({
        rootDir: config.paths.root, password: config.backupPassword, warn: text => ctx.log.warn(text), kdf: ctx.backupKdf
    });

    const event = (text, level) => { if (ctx.events) ctx.events.add('backup', text, level ? { level } : undefined); };

    async function create(reason = 'manual') {
        try {
            const made = await store.create(reason);
            ctx.log(`💾 Backup made: ${made.name} (${reason})`);
            event(`Backup made (${reason})`);
            failing = false;
            return made;
        } catch (err) {
            ctx.log.warn(`⚠️ Backup failed: ${err.message}`);
            event(`Backup failed: ${err.message}`, 'error');
            throw err;
        }
    }

    async function restore(name) {
        try {
            const result = await store.restore(name);
            // from here until the restart, nothing in memory may be written over the restored files
            ctx.discardState = true;
            ctx.log(`💾 Backup restored: ${name}`);
            event(`Backup restored: ${name}`, 'warn');
            return result;
        } catch (err) {
            ctx.log.warn(`⚠️ Restore failed: ${err.message}`);
            event(`Restore failed: ${err.message}`, 'error');
            throw err;
        }
    }

    async function removeAll() {
        const removed = await store.removeAll();
        ctx.log(`🗑️ Backups deleted: ${removed}`);
        event(`All backups deleted (${removed})`, 'warn');
        return removed;
    }

    async function forgetAccount(username) {
        const result = await store.forgetAccount(username);
        if (result.removed) event(`Old backups deleted (${result.removed}) because an account was removed`);
        return result;
    }

    /** Makes a backup when none is less than a week old. */
    async function weekly() {
        if (ctx.shuttingDown || (ctx.settings && !ctx.settings.get('autoBackup'))) return null;
        // both directions: a Pi without internet can start with the clock in the past
        if (store.list().some(b => !b.damaged && Math.abs(Date.now() - b.createdAt) < WEEK)) return null;
        try {
            return await create('weekly');
        } catch (err) {
            if (!failing && ctx.notify) ctx.notify('system', `⚠️ The weekly backup failed: ${err.message}`);
            failing = true;     // tried again every few hours: say it once
            return null;
        }
    }

    let stopped = true;

    function start() {
        stopped = false;
        // the next check waits for this one: a backup is slow on a Pi Zero and must not start twice
        const check = async () => {
            try {
                await weekly();
            } catch (err) {
                ctx.log.warn(`⚠️ backup: ${err.message}`);
            }
            if (!stopped) timer = setTimeout(check, timers.backupCheck || CHECK_EVERY).unref();
        };
        timer = setTimeout(check, timers.backupFirst || FIRST_CHECK).unref();
    }

    function stop() {
        stopped = true;
        clearTimeout(timer);
        timer = null;
    }

    return { create, list: store.list, verify: store.verify, restore, removeAll, forgetAccount, weekly, start, stop };
}

module.exports = { createBackup, openBackups };
