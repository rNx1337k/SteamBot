'use strict';
// Checks an installation without starting the bot and without the internet:
//
//   node tools/doctor.js
//
// Uses nothing but Node.js itself, so it also works when the libraries or the bot's own code are broken.
// The output has no passwords, tokens, IDs or account names: it is safe to share when asking for help.
// Exit code: 0 = fine (maybe with warnings), 1 = something has to be fixed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const MIN_NODE = 18;
const ROOT = path.join(__dirname, '..');
const LINUX = process.platform === 'linux';
const NO_ACCESS = 'no permission to read it';
const AS_USER = 'Run this with the user of the bot, or with sudo.';
const ICONS = { ok: '✅', warn: '⚠️', bad: '❌', skip: '➖' };

let worst = 'ok';
function report(level, name, text, hint) {
    if (level === 'bad' || (level === 'warn' && worst === 'ok')) worst = level;
    console.log(`${ICONS[level]} ${name}: ${text}`);
    if (hint) console.log(`     → ${hint}`);
}

const at = (...parts) => path.join(ROOT, ...parts);

/** { text } or { error } ('missing', 'no permission' or the error code). */
function read(file) {
    try {
        return { text: fs.readFileSync(file, 'utf8') };
    } catch (err) {
        return { error: { ENOENT: 'missing', EACCES: NO_ACCESS, EPERM: NO_ACCESS }[err.code] || err.code || 'unreadable' };
    }
}

/** { data } or { error }. Never uses the message of JSON.parse: it quotes the file, which can hold a password. */
function readJson(file) {
    const { text, error } = read(file);
    if (error) return { error };
    if (!text.trim()) return { error: 'empty' };
    try {
        return { data: JSON.parse(text) };
    } catch (err) {
        const position = /position (\d+)/.exec(err.message);
        return { error: `not valid JSON${position ? ` (line ${text.slice(0, Number(position[1])).split('\n').length})` : ''}` };
    }
}

/** Runs a program without a shell; null when it is not installed. */
function run(command, args, options = {}) {
    const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', timeout: 15000, ...options });
    if (result.error && result.error.code === 'ENOENT') return null;
    return { ok: result.status === 0, out: (result.stdout || '').trim(), timedOut: !!result.error };
}

const git = (...args) => run('git', ['-c', `safe.directory=${ROOT.replace(/\\/g, '/')}`, ...args]);
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function checkNode() {
    const major = Number(process.versions.node.split('.')[0]);
    report(major >= MIN_NODE ? 'ok' : 'bad', 'Node.js', `${process.version} on ${process.platform} ${process.arch}`,
        major >= MIN_NODE ? '' : `Version ${MIN_NODE} or newer is required: update the system and run install.sh again.`);
}

function sourceFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(dir, entry.name);
        return entry.isDirectory() ? sourceFiles(file) : entry.name.endsWith('.js') ? [file] : [];
    });
}

function checkCode() {
    const broken = [];
    let files = [at('bot.js')];
    try { files = files.concat(sourceFiles(at('src'))); } catch { broken.push('src (missing)'); }
    for (const file of files) {
        const { text, error } = read(file);
        try {
            if (error) throw new Error(error);
            // compiles without running; the wrapper is the one Node.js uses for its modules
            new vm.Script(`(function (exports, require, module, __filename, __dirname) {${text.replace(/^#!.*/, '')}\n})`);
        } catch { broken.push(path.relative(ROOT, file)); }
    }
    const { data, error } = readJson(at('package.json'));
    if (error) broken.push(`package.json (${error})`);
    if (broken.length) report('bad', 'Program files', `damaged or missing: ${broken.join(', ')}`, 'Get them back with: git reset --hard (accounts and sessions are not touched)');
    else report('ok', 'Program files', `version ${data.version}, ${plural(files.length, 'file')}`);
}

function checkLibraries() {
    const { data: pkg } = readJson(at('package.json'));
    const { data: lock, error } = readJson(at('package-lock.json'));
    if (!pkg || error) { report('warn', 'Libraries', `cannot be checked (package-lock.json: ${error || 'ok'}, package.json: ${pkg ? 'ok' : 'damaged'})`); return; }
    const fix = 'Run: npm install --omit=dev --no-audit --no-fund';
    if (fs.existsSync(at('data', 'installing'))) {
        report('warn', 'Libraries', 'an installation is running or was interrupted', 'The next update repairs it. To do it now: sudo bash install.sh');
        return;
    }
    const missing = [], different = [];
    for (const [dir, info] of Object.entries(lock.packages || {})) {
        if (!dir || info.dev || info.optional) continue;
        const { data } = readJson(at(dir, 'package.json'));
        const name = dir.replace(/^.*node_modules\//, '');
        if (!data) missing.push(name);
        else if (info.version && data.version !== info.version) different.push(name);
    }
    const some = list => list.slice(0, 5).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '');
    if (missing.length) { report('bad', 'Libraries', `${missing.length} missing: ${some(missing)}`, fix); return; }

    const names = Object.keys(pkg.dependencies || {});
    // in another process: a broken library must not stop this check. Slow on a Pi Zero, hence the long limit
    const load = run(process.execPath, ['-e', 'for (const name of process.argv.slice(1)) { try { require(name); } catch { console.log(name); } }', ...names], { timeout: 180000 });
    if (!load.ok || load.out) report('bad', 'Libraries', `cannot be loaded: ${load.out.split('\n').filter(Boolean).join(', ') || names.join(', ')}`, `Delete the node_modules folder. ${fix}`);
    else if (different.length) report('warn', 'Libraries', `${different.length} with another version than expected: ${some(different)}`, fix);
    else report('ok', 'Libraries', `all installed (${names.length} direct, ${Object.keys(lock.packages).length - 1} in total)`);
}

/** Same reading rules as the bot: the last value wins, quotes are dropped. */
function parseEnv(text) {
    const values = {};
    for (const line of text.split(/\r?\n/)) {
        const match = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line);
        if (match) values[match[1]] = match[2].replace(/^(['"`])(.*)\1$/, '$2').trim();
    }
    return values;
}

function checkEnv() {
    const { text, error } = read(at('.env'));
    if (error) {
        report('bad', '.env', error, error === 'missing' ? 'Run: sudo bash install.sh (it asks for the Telegram token and your ID)' : AS_USER);
        return;
    }
    const env = parseEnv(text);
    const problems = [];
    if (!env.TELEGRAM_TOKEN) problems.push('TELEGRAM_TOKEN is missing');
    else if (!/^\d+:[\w-]{30,}$/.test(env.TELEGRAM_TOKEN)) problems.push('TELEGRAM_TOKEN does not look like a bot token');
    for (const [key, required] of [['AUTHORIZED_USERS', true], ['VIEWER_USERS', false]]) {
        const ids = (env[key] || '').split(',').map(id => id.trim()).filter(Boolean);
        if (required && !ids.length) problems.push(`${key} is missing`);
        if (ids.some(id => !/^-?\d+$/.test(id))) problems.push(`${key} has something that is not a numeric ID`);
    }
    if (problems.length) report('bad', '.env', problems.join('; '), 'Fix the file and restart: sudo systemctl restart steambot');
    else report('ok', '.env', 'Telegram token and users are set');
}

const isToken = text => /^[\w-]+\.[\w-]+\.[\w-]+$/.test((text || '').trim());
const tokenFile = username => at('data', 'tokens', `${username.replace(/[^a-zA-Z0-9._-]/g, '_')}.token`);

function checkAccounts() {
    const { data, error } = readJson(at('accounts.json'));
    if (error === NO_ACCESS) { report('bad', 'accounts.json', error, AS_USER); return; }
    if (error || !isObject(data) || !Array.isArray(data.accounts)) {
        const { data: backup } = readJson(at('accounts.json.bak'));
        const usable = isObject(backup) && Array.isArray(backup.accounts);
        report(usable ? 'warn' : 'bad', 'accounts.json', error || 'the "accounts" list is missing', usable
            ? 'There is a good copy (accounts.json.bak): the bot repairs the file when it starts.'
            : 'Fix the file, restore a backup (node tools/backup.js list), or delete it and run: sudo bash install.sh');
        return;
    }
    const problems = [], notes = [], seen = new Set();
    let sessions = 0;
    data.accounts.forEach((account, i) => {
        const who = `account #${i + 1}`; // no names, so the output can be shared
        if (!isObject(account) || typeof account.username !== 'string' || !account.username) { problems.push(`${who} has no username`); return; }
        const key = account.username.toLowerCase();
        if (seen.has(key)) problems.push(`${who} is repeated`);
        seen.add(key);
        const file = tokenFile(account.username);
        const session = isToken(read(file).text) || isToken(read(`${file}.bak`).text);
        if (session) sessions++;
        else if (!account.password) problems.push(`${who} has neither a password nor a saved session`);
        else notes.push(`${who} has no saved session (Steam may ask for a code)`);
        if (account.games !== undefined && !Array.isArray(account.games)) problems.push(`${who}: "games" is not a list`);
        else if (!(account.games || []).length) notes.push(`${who} has no games`);
        if (account.sharedSecret && Buffer.from(String(account.sharedSecret), 'base64').length !== 20) problems.push(`${who} has an invalid shared secret`);
    });
    if (!data.accounts.length) notes.push('add one from Telegram with /addaccount');
    report(problems.length || notes.length ? 'warn' : 'ok', 'accounts.json',
        `${plural(data.accounts.length, 'account')}, ${plural(sessions, 'saved session')}`, [...problems, ...notes].join('; '));
}

function checkData() {
    const bad = [];
    const files = ['boosting.json', ...['settings', 'stats', 'hours', 'events', 'updates', 'chat'].map(name => path.join('data', `${name}.json`))];
    for (const file of files) {
        const { error } = readJson(at(file));
        if (error && error !== 'missing') bad.push(`${file} (${error})`);
    }
    if (bad.length) report('warn', 'Saved data', `damaged: ${bad.join(', ')}`, 'The bot starts without them and writes new ones. Accounts and sessions are not in these files.');
    else report('ok', 'Saved data', 'all files are readable');

    const probe = at('data', `.doctor-${process.pid}.tmp`);
    try {
        fs.writeFileSync(probe, 'test');
        fs.unlinkSync(probe);
        report('ok', 'Data folder', 'writable');
    } catch (err) {
        if (err.code === 'ENOENT') report('warn', 'Data folder', 'missing', 'The bot creates it when it starts.');
        else report('bad', 'Data folder', `cannot be written (${err.code})`, err.code === 'ENOSPC' ? 'The disk is full.' : 'Run: sudo bash install.sh (it fixes the permissions)');
    }
}

function checkPermissions(serviceUser) {
    if (!LINUX) { report('skip', 'Permissions', 'only checked on Linux'); return; }
    let owner = null;
    if (serviceUser) {
        const id = run('id', ['-u', serviceUser]);
        if (id && id.ok) owner = Number(id.out);
    }
    const open = [], foreign = [];
    const tokens = (() => { try { return fs.readdirSync(at('data', 'tokens')).map(name => path.join('data', 'tokens', name)); } catch { return []; } })();
    for (const file of ['.', '.env', 'accounts.json', 'accounts.json.bak', 'accounts.json.damaged', 'boosting.json', 'data', 'node_modules', '.git', path.join('data', 'backup.key'), ...tokens]) {
        let stat;
        try { stat = fs.statSync(at(file)); } catch { continue; /* missing files are reported by the other checks */ }
        // the names of the token files have the account in them
        const name = tokens.includes(file) ? 'a session in data/tokens' : file;
        if (stat.isFile() && file !== 'boosting.json' && (stat.mode & 0o077)) open.push(name);
        if (owner !== null && stat.uid !== owner) foreign.push(name);
    }
    if (foreign.length) report('bad', 'Permissions', `not owned by the user of the bot: ${[...new Set(foreign)].join(', ')}`, 'Run: sudo bash install.sh');
    if (open.length) report('warn', 'Permissions', `other users can read: ${[...new Set(open)].join(', ')}`, 'Run: chmod 600 on each one, or sudo bash install.sh');
    if (!foreign.length && !open.length) report('ok', 'Permissions', 'files with passwords are private');
}

function checkGit() {
    if (!fs.existsSync(at('.git'))) { report('warn', 'Updates', 'this is not a git folder: the bot cannot update itself', 'Install it with git clone to get updates.'); return; }
    const head = git('log', '-1', '--format=%h (%cs)');
    if (!head) { report('bad', 'Updates', 'git is not installed', 'Run: sudo apt install git'); return; }
    if (!head.ok) { report('bad', 'Updates', 'the git folder is damaged', 'Clone the project again and copy .env, accounts.json, boosting.json and data/ to it.'); return; }
    if (fs.existsSync(at('.git', 'index.lock'))) {
        report('bad', 'Updates', 'git was interrupted (.git/index.lock exists), so updates fail', 'If no update is running: rm .git/index.lock');
        return;
    }
    const origin = git('remote', 'get-url', 'origin'); // never printed: it can have a password in it
    if (!origin.ok) { report('bad', 'Updates', 'git has no "origin", so there is nowhere to update from'); return; }
    const changes = git('status', '--porcelain', '--untracked-files=no');
    const changed = changes.ok && changes.out ? changes.out.split('\n').length : 0;
    if (changed) report('warn', 'Updates', `commit ${head.out}, ${plural(changed, 'program file')} changed by hand`, 'The next update undoes those changes.');
    else report('ok', 'Updates', `commit ${head.out}, no local changes`);
}

function checkSystem() {
    if (new Date().getFullYear() < 2025) report('bad', 'Clock', 'the date is wrong, so secure connections fail', 'Check the internet connection: the clock is set from there.');
    const memory = Math.round(os.totalmem() / 1048576);
    try {
        const disk = fs.statfsSync(ROOT);
        const free = Math.round(disk.bavail * disk.bsize / 1048576);
        report(free < 50 ? 'bad' : free < 300 ? 'warn' : 'ok', 'System', `${free} MB free on the disk, ${memory} MB of memory`,
            free < 300 ? 'Free some space, for example with: sudo apt clean' : '');
    } catch { report('skip', 'System', `${memory} MB of memory (this Node.js version cannot read the disk space)`); }
}

/** Properties of a systemd unit, or null without systemd. */
function unit(name, properties) {
    const result = LINUX ? run('systemctl', ['show', name, ...properties.map(p => `--property=${p}`)]) : null;
    if (!result || !result.ok) return null;
    return Object.fromEntries(result.out.split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

function checkService(service) {
    if (!service) { report('skip', 'Service', 'systemd is not available here'); return; }
    if (service.LoadState !== 'loaded') { report('bad', 'Service', 'not installed', 'Run: sudo bash install.sh'); return; }
    const logs = 'See why: journalctl -u steambot -n 50';
    if (service.WorkingDirectory !== path.resolve(ROOT)) report('warn', 'Service', 'it runs a copy of the bot in another folder', 'To use this one: sudo bash install.sh');
    if (service.ActiveState === 'active') {
        const restarts = Number(service.NRestarts) || 0;
        report(restarts > 3 ? 'warn' : 'ok', 'Service', `running${restarts ? `, restarted by itself ${plural(restarts, 'time')}` : ''}`, restarts > 3 ? logs : '');
    } else if (service.ExecMainStatus === '78') {
        report('bad', 'Service', 'stopped because of a mistake in .env or accounts.json', 'Fix it and run: sudo systemctl restart steambot');
    } else if (service.SubState === 'auto-restart') {
        report('bad', 'Service', `it keeps stopping (exit code ${service.ExecMainStatus})`, logs);
    } else {
        report('bad', 'Service', `not running (${service.ActiveState})`, 'Start it: sudo systemctl start steambot');
    }
    if (service.UnitFileState !== 'enabled') report('warn', 'Service', 'does not start with the system', 'Run: sudo systemctl enable steambot');
    const timer = unit('steambot-update.timer', ['ActiveState']);
    if (fs.existsSync(at('.git')) && timer && timer.ActiveState !== 'active') {
        report('warn', 'Automatic updates', 'off', 'Turn them on: sudo systemctl enable --now steambot-update.timer');
    }
}

function main() {
    console.log('🩺 SteamBot doctor\n');
    const service = unit('steambot.service', ['LoadState', 'ActiveState', 'SubState', 'ExecMainStatus', 'NRestarts', 'UnitFileState', 'WorkingDirectory', 'User']);
    checkNode();
    checkCode();
    checkLibraries();
    checkEnv();
    checkAccounts();
    checkData();
    checkPermissions(service && service.LoadState === 'loaded' ? service.User : '');
    checkGit();
    checkSystem();
    checkService(service);
    console.log({
        ok: '\nEverything looks fine.',
        warn: '\nNothing serious. The lines with ⚠️ are worth a look.',
        bad: '\nFix the lines with ❌. If you ask for help, you can share this output: it has no passwords or tokens.'
    }[worst]);
    process.exitCode = worst === 'bad' ? 1 : 0;
}

main();
