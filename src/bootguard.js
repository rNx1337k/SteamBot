'use strict';
// Runs before the bot is loaded and brings the previous version back when a new one does not work.
//
// data/version holds the last version that proved to work ("<short hash> <subject>"). While the
// installed commit is another one, every start is counted: after 3 crashes the guard goes back.
// Rules: only Node's own modules, syntax that old Node versions accept, and any problem inside
// the guard itself must let the bot start.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const MAX_SCORE = 6;
const CRASH = 2;                        // 3 crashes
const REBOOT = 1;                       // 6 starts cut by a reboot: normally power cuts, but a version can also freeze the Pi
const MIN_FREE_MB = 50;
const REPAIR_FREE_MB = 200;
const REPAIR_AGAIN = 6 * 60 * 60 * 1000; // a new install that did not help is not repeated on every start
const LOCK_WAIT = 50 * 60;              // seconds; longer than update.sh lets npm run
const NPM_TIMEOUT = 45 * 60 * 1000;
const MAX_HISTORY = 50;
const WINDOWS = process.platform === 'win32';
const NETWORK_ERROR = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENOTCACHED|ERR_SOCKET_TIMEOUT|network/i;
// The machine has a problem, not the version: going back would not help and could make it worse
const MACHINE_ERRORS = ['ENOSPC', 'EDQUOT', 'EROFS', 'EIO', 'EMFILE', 'ENFILE', 'ENOMEM'];

// What begin() found, for the rest of this process
let session = { root: null, commit: null, version: null, pending: false, npmOffline: false };

const log = msg => console.log(`[${new Date().toISOString()}] ${msg}`);

function files(root) {
    const data = path.join(root, 'data');
    return {
        data,
        version: path.join(data, 'version'),
        boot: path.join(data, 'boot.json'),             // starts of a version that is not proven yet
        updates: path.join(data, 'updates.json'),       // history, pending update and bad versions (shared with update.sh)
        installing: path.join(data, 'installing'),      // exists while the libraries are being installed
        installed: path.join(data, 'installed'),        // package-lock.json of the last complete repair
        oldModules: path.join(data, 'node_modules.old'),
        trash: path.join(data, 'node_modules.trash'),
        lock: path.join(data, 'update.lock'),
        modules: path.join(root, 'node_modules'),
        gitLock: path.join(root, '.git', 'index.lock')
    };
}

// ---------- Small helpers ----------
function readText(file) {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch (err) { return null; }
}

function parse(text) {
    try {
        const data = JSON.parse(text);
        return data && typeof data === 'object' ? data : null;
    } catch (err) { return null; }
}

function write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;       // two starts at once must not share it
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
}

function remove(target) {
    // rmSync does not exist before Node 14
    if (fs.rmSync) fs.rmSync(target, { recursive: true, force: true });
    else childProcess.spawnSync('rm', ['-rf', target]);
}

// systemd's PATH does not always include the folder where node and npm are
function environment() {
    const extra = [path.dirname(process.execPath)].concat(WINDOWS ? [] : ['/usr/local/bin', '/usr/bin', '/bin']);
    const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
    const current = process.env[key] || '';
    return Object.assign({}, process.env, {
        [key]: [current].concat(extra).filter(Boolean).join(path.delimiter),
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C'
    });
}

function run(command, args, options) {
    const result = childProcess.spawnSync(command, args, Object.assign({ encoding: 'utf8', env: environment(), timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, options));
    return {
        ok: result.status === 0,
        status: result.status,
        out: result.stdout || '',
        missing: !!(result.error && result.error.code === 'ENOENT'),
        err: `${result.stderr || ''}${result.error ? result.error.message : ''}`.trim()
    };
}

const git = (root, args, timeout) => run('git', ['-c', 'core.fsync=all'].concat(args), { cwd: root, timeout: timeout || 30000 });

function freeMB(root) {
    try {
        const s = fs.statfsSync(root);
        return Math.floor(s.bavail * s.bsize / 1048576);
    } catch (err) { return Infinity; }                // Node older than 18.15: unknown
}

function isRunning(pid) {
    if (!pid || pid === process.pid) return false;
    try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

const bootId = () => readText('/proc/sys/kernel/random/boot_id') || '';

// ---------- Versions ----------
/** The installed commit: { commit: full hash, text: "<short hash> <subject>" } or null without git. */
function readVersion(root) {
    if (!fs.existsSync(path.join(root, '.git'))) return null;
    const r = git(root, ['log', '-1', '--format=%H%n%h %s'], 15000);
    const lines = r.out.trim().split('\n');
    return r.ok && lines.length === 2 ? { commit: lines[0], text: lines[1] } : null;
}

function healthyHash(root) {
    const match = /^([0-9a-f]{4,40})(\s|$)/.exec(readText(files(root).version) || '');
    return match ? match[1] : null;
}

function resolveCommit(root, hash) {
    if (!hash) return null;
    const r = git(root, ['rev-parse', '--verify', '--quiet', `${hash}^{commit}`]);
    return r.ok ? r.out.trim() : null;
}

function readUpdates(root) {
    const data = parse(readText(files(root).updates)) || {};
    return Object.assign({}, data, {
        history: Array.isArray(data.history) ? data.history.filter(Boolean) : [],
        bad: Array.isArray(data.bad) ? data.bad.filter(b => b && b.commit) : [],
        pending: data.pending && data.pending.to ? data.pending : null
    });
}

function saveUpdates(root, data) {
    data.history = data.history.slice(-MAX_HISTORY);
    data.bad = data.bad.slice(-MAX_HISTORY);
    write(files(root).updates, JSON.stringify(data, null, 2));
}

/** The commit to go back to: the last one that worked, else the one before the pending update. */
function previousCommit(root, commit) {
    const updates = readUpdates(root);
    const candidates = [healthyHash(root), updates.pending && updates.pending.to === commit ? updates.pending.from : null];
    for (const hash of candidates) {
        const full = resolveCommit(root, hash);
        if (full && full !== commit && !updates.bad.some(b => b.commit === full)) return full;
    }
    return null;
}

// ---------- Libraries ----------
// Without the version number of the bot itself: a release that only changes it needs no npm install
function packageKey(root, commit) {
    const sort = value => (value && typeof value === 'object' && !Array.isArray(value)
        ? Object.keys(value).sort().reduce((o, k) => { o[k] = sort(value[k]); return o; }, {}) : value);
    const pkg = parse(git(root, ['show', `${commit}:package.json`]).out) || {};
    const lock = parse(git(root, ['show', `${commit}:package-lock.json`]).out) || {};
    const packages = Object.assign({}, lock.packages || lock.dependencies);
    delete packages[''];
    return JSON.stringify(sort([pkg.dependencies, pkg.optionalDependencies, pkg.overrides, packages]));
}

const lockHash = root => git(root, ['rev-parse', 'HEAD:package-lock.json']).out.trim();

/**
 * Why the libraries need to be installed again, or null. Only the clear cases, because it takes
 * minutes on a Pi Zero with the bot down; update.sh also compares the versions.
 */
function librariesProblem(root) {
    const f = files(root);
    if (fs.existsSync(f.installing)) return 'the installation of the libraries was interrupted or is damaged';
    if (!fs.existsSync(f.modules)) {
        const pkg = parse(readText(path.join(root, 'package.json')));
        if (pkg && Object.keys(pkg.dependencies || {}).length) return 'the libraries are missing';
    }
    return null;
}

function npmCommand() {
    const env = environment();
    const dirs = (env.PATH || env.Path || '').split(path.delimiter);
    for (const dir of dirs) {
        const file = path.join(dir, WINDOWS ? 'npm.cmd' : 'npm');
        if (dir && fs.existsSync(file)) return { command: file, args: [] };
    }
    for (const file of [
        path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        '/usr/share/nodejs/npm/bin/npm-cli.js'
    ]) {
        if (fs.existsSync(file)) return { command: process.execPath, args: [file] };
    }
    return null;
}

/** npm install for the installed version. Returns { ok, offline, message }. */
function npmInstall(root) {
    const npm = npmCommand();
    if (!npm) return { ok: false, offline: true, message: 'npm was not found' };
    const args = npm.args.concat(['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error', '--prefer-offline']);
    // Windows can only run npm.cmd through its shell
    const r = WINDOWS
        ? run(`"${npm.command}" ${args.join(' ')}`, [], { cwd: root, timeout: NPM_TIMEOUT, shell: true })
        : run(npm.command, args, { cwd: root, timeout: NPM_TIMEOUT });
    git(root, ['checkout', '--quiet', '--', 'package-lock.json']);   // npm sometimes rewrites it
    const text = `${r.err}\n${r.out}`.trim();
    return { ok: r.ok, offline: !r.ok && NETWORK_ERROR.test(text), message: text.split('\n').slice(-3).join(' | ').slice(0, 300) };
}

/**
 * Installs every library from zero. npm trusts a folder that has the right version number, so
 * installing over a half-copied library would not fix it. The old folder comes back if npm fails.
 */
function reinstall(root) {
    const f = files(root);
    if (freeMB(root) < REPAIR_FREE_MB) return { ok: false, offline: true, message: 'not enough free space on the disk' };
    write(f.installing, 'repair');
    remove(f.trash);
    if (fs.existsSync(f.oldModules)) remove(f.modules);     // left by a repair that was cut: the old one is still aside
    else if (fs.existsSync(f.modules)) fs.renameSync(f.modules, f.oldModules);
    const result = npmInstall(root);
    if (result.ok) {
        run('sync', []);
        if (fs.existsSync(f.oldModules)) fs.renameSync(f.oldModules, f.trash);
        write(f.installed, lockHash(root));
        remove(f.installing);
        remove(f.trash);
    } else if (fs.existsSync(f.oldModules)) {
        remove(f.modules);
        fs.renameSync(f.oldModules, f.modules);
    }
    return result;
}

// ---------- Actions (one process at a time, never together with update.sh) ----------
function clearStaleGitLock(root) {
    const file = files(root).gitLock;
    let age;
    try { age = Date.now() - fs.statSync(file).mtimeMs; } catch (err) { return false; }
    const uptime = require('os').uptime() * 1000;
    // a git that is really running holds it for seconds; the clock may go back after a power cut (no battery)
    if (age > 0 && age < Math.min(10 * 60 * 1000, uptime)) return false;
    fs.unlinkSync(file);
    return true;
}

/** Files that a power cut left empty or missing. */
function damagedFiles(root) {
    const r = git(root, ['ls-tree', '-r', '-l', '-z', 'HEAD'], 60000);
    return r.out.split('\0').filter(Boolean).map(line => {
        const tab = line.indexOf('\t');
        return { size: Number(line.slice(0, tab).split(/\s+/)[3]), name: line.slice(tab + 1) };
    }).filter(({ size, name }) => {
        try { return size > 0 && fs.statSync(path.join(root, name)).size === 0; } catch (err) { return err.code === 'ENOENT'; }
    }).map(x => x.name);
}

const actions = {
    repairFiles(root) {
        clearStaleGitLock(root);
        let r = git(root, ['reset', '--hard', '--quiet', 'HEAD'], 5 * 60000);
        if (!r.ok && /index file|index uses|bad index|index\.lock/i.test(r.err) && !fs.existsSync(files(root).gitLock)) {
            remove(path.join(root, '.git', 'index'));       // git makes it again
            r = git(root, ['reset', '--hard', '--quiet', 'HEAD'], 5 * 60000);
        }
        run('sync', []);
        if (!r.ok) throw new Error(`git reset failed: ${r.err}`);
    },

    repairLibraries(root) {
        if (!librariesProblem(root)) return;                // done by somebody else while waiting for the lock
        const r = reinstall(root);
        if (r.ok) return;
        log(`⚠️ Boot guard: ${r.message}`);
        process.exitCode = r.offline ? 3 : 1;
    },

    rollback(root, bad, reason) {
        const f = files(root);
        const now = readVersion(root);
        if (!now || now.commit !== bad) return;             // another start already did it
        const target = previousCommit(root, bad);
        if (!target) throw new Error('there is no previous version to go back to');
        if (freeMB(root) < MIN_FREE_MB) throw new Error('not enough free space on the disk');
        const librariesChanged = packageKey(root, bad) !== packageKey(root, target);
        const short = hash => hash.slice(0, 7);

        // Before the reset: after a power cut in the middle, update.sh must already know it is bad
        const before = readUpdates(root);
        const updates = readUpdates(root);
        updates.bad = updates.bad.filter(b => b.commit !== bad).concat({ commit: bad, at: Date.now(), reason });
        updates.history.push({ at: Date.now(), from: short(bad), to: short(target), status: 'rolled-back', note: `${reason}: ${now.text}`.slice(0, 200) });
        updates.pending = null;
        saveUpdates(root, updates);
        const damaged = fs.existsSync(f.installing);
        if (librariesChanged) write(f.installing, 'rollback');

        // Versions without this guard have an update.sh that would install the bad version again
        const targetHasGuard = git(root, ['cat-file', '-e', `${target}:src/bootguard.js`]).ok;
        const updater = targetHasGuard ? '' : git(root, ['show', `${bad}:update.sh`]).out;

        clearStaleGitLock(root);
        const reset = git(root, ['reset', '--hard', '--quiet', target], 5 * 60000);
        if (!reset.ok) {
            saveUpdates(root, before);
            throw new Error(`git reset failed: ${reset.err}`);
        }
        if (updater.includes('updates.json')) {
            const file = path.join(root, 'update.sh');
            const fresh = path.join(f.data, 'update.sh.tmp');
            write(fresh, updater);
            if (run('bash', ['-n', fresh.replace(/\\/g, '/')]).ok) {
                fs.chmodSync(fresh, 0o755);
                fs.renameSync(fresh, file);
            } else {
                remove(fresh);
            }
        }
        // Old versions announce any change of this file on Telegram: the only way they can tell the owner
        if (!targetHasGuard) write(f.version, `${readVersion(root).text} (rolled back)`);
        remove(f.boot);
        run('sync', []);
        log(`⏪ Boot guard: back to ${readVersion(root).text}`);
        if (librariesChanged || damaged) {
            log('⏪ Boot guard: installing the libraries of that version (can take a while on a Pi Zero)...');
            const r = damaged ? reinstall(root) : npmInstall(root);
            if (r.ok) remove(f.installing);
            else log(`⚠️ Boot guard: npm install failed, it will be tried again: ${r.message}`);
            run('sync', []);
        }
    }
};

/** Runs an action in a child process that holds the lock of update.sh. Returns its exit code. */
function locked(root, action, args) {
    const own = [__filename, action, root].concat(args || []);
    const options = { cwd: root, env: environment(), stdio: ['ignore', 'inherit', 'inherit'] };
    fs.mkdirSync(files(root).data, { recursive: true });
    // -o: programs left behind by git or npm must not keep the lock
    let r = childProcess.spawnSync('flock', ['-o', '-w', String(LOCK_WAIT), files(root).lock, process.execPath].concat(own), options);
    if (r.error && r.error.code === 'ENOENT') r = childProcess.spawnSync(process.execPath, own, options);
    return r.status === null ? 1 : r.status;
}

/** true when update.sh is running (or cannot be known: no flock on this system). */
const updateRunning = root => fs.existsSync(files(root).lock) && run('flock', ['-n', '-E', '75', files(root).lock, 'true']).status === 75;

// ---------- Used by bot.js ----------
function rollBackNow(root, commit, reason) {
    log(`⏪ Boot guard: ${reason}. Going back to the previous version...`);
    if (locked(root, 'rollback', [commit, reason]) === 0) return true;
    log('⚠️ Boot guard: could not go back, starting this version anyway.');
    return false;
}

function check(root) {
    const f = files(root);
    if (!fs.existsSync(path.join(root, '.git'))) return { exit: false };

    // A power cut during git reset: files of two versions mixed
    if (fs.existsSync(f.gitLock) && !updateRunning(root) && clearStaleGitLock(root)) {
        log('🩺 Boot guard: an update was interrupted, restoring the files...');
        if (locked(root, 'repairFiles') === 0) return { exit: true };
    }

    let version = readVersion(root);
    if (!version) return { exit: false };
    const isPending = v => {
        const healthy = healthyHash(root);
        return !!healthy && !v.commit.startsWith(healthy);
    };
    // The bot restarted in the middle of an update: the libraries are being replaced right now
    if ((isPending(version) || fs.existsSync(f.installing)) && updateRunning(root)) {
        log('⏳ Boot guard: an update is being installed, waiting for it to finish...');
        run('flock', ['-w', String(LOCK_WAIT), f.lock, 'true'], { timeout: (LOCK_WAIT + 60) * 1000 });
        version = readVersion(root) || version;
    }
    session.commit = version.commit;
    session.version = version.text;
    session.pending = isPending(version);

    const saved = parse(readText(f.boot));
    const boot = saved && saved.commit === version.commit && Number.isFinite(saved.score) ? saved : { commit: version.commit, score: 0 };
    if (session.pending) {
        const sameBoot = boot.boot === bootId();
        // a start that is still running (somebody started a second bot by hand) did not crash
        if (boot.running && !(sameBoot && isRunning(boot.pid))) boot.score += sameBoot ? CRASH : REBOOT;
        boot.running = false;
        if (boot.score >= MAX_SCORE && previousCommit(root, version.commit)) {
            if (rollBackNow(root, version.commit, 'the new version kept crashing')) return { exit: true };
            boot.score = 0;     // tries again after three more crashes, not on every start
        }
    }

    const problem = librariesProblem(root);
    if (problem && Date.now() - (boot.repairedAt || 0) > REPAIR_AGAIN) {
        log(`🩺 Boot guard: ${problem}. Installing them again (can take a while on a Pi Zero)...`);
        const code = locked(root, 'repairLibraries');
        if (code === 0) boot.repairedAt = Date.now();
        else log('⚠️ Boot guard: the libraries could not be installed, trying to start with what is there.');
        session.npmOffline = code === 3;
    }
    if (session.pending) {
        write(f.boot, JSON.stringify(Object.assign(boot, { running: true, boot: bootId(), pid: process.pid })));
    } else if (boot.repairedAt) {
        write(f.boot, JSON.stringify(Object.assign(boot, { score: 0, running: false })));
    } else if (saved) {
        remove(f.boot);
    }
    return { exit: false };
}

/** First thing at every start. { exit: true } = something was replaced, exit so that systemd starts it. */
function begin(root) {
    session = { root, commit: null, version: null, pending: false, npmOffline: false };
    try {
        return check(root);
    } catch (err) {
        log(`⚠️ Boot guard skipped: ${err.stack || err.message}`);
        return { exit: false };
    }
}

/** This start does not count against the version (normal stop, configuration error, full disk...). */
function forgive() {
    if (!session.pending) return;
    try {
        const f = files(session.root);
        const boot = parse(readText(f.boot));
        if (boot && boot.commit === session.commit) write(f.boot, JSON.stringify(Object.assign(boot, { running: false })));
    } catch (err) {
        log(`⚠️ Boot guard: ${err.message}`);
    }
}

/** The bot crashed: finds out if the version is to blame, or the libraries or files on the disk. */
function crashed(err) {
    if (!err || !session.root) return;
    try {
        const root = session.root;
        if (MACHINE_ERRORS.includes(err.code)) return forgive();
        const text = String(err.stack || err.message || err);
        const loading = ['MODULE_NOT_FOUND', 'ERR_INVALID_PACKAGE_CONFIG'].includes(err.code) || err instanceof SyntaxError;
        if (!loading || !session.commit) return;

        const wanted = (/Cannot find module '([^']+)'/.exec(text) || [])[1];
        const from = String((err.requireStack || [])[0] || text.split('\n')[0]);
        if ((wanted && !/^(\.|\/|[A-Za-z]:)/.test(wanted)) || /[\\/]node_modules[\\/]/.test(from) || /[\\/]node_modules[\\/]/.test(wanted || '')) {
            log('🩺 Boot guard: a library is missing or damaged, the next start will install them again.');
            write(files(root).installing, 'damaged');
            if (session.npmOffline) forgive();      // no internet to repair it: not the version's fault
            return;
        }
        const damaged = damagedFiles(root);
        if (damaged.length && !updateRunning(root)) {
            log(`🩺 Boot guard: damaged files (${damaged.slice(0, 5).join(', ')}), restoring them...`);
            if (locked(root, 'repairFiles') === 0) forgive();
        }
    } catch (e) {
        log(`⚠️ Boot guard: ${e.message}`);
    }
}

/** Node is too old for this version: goes back at once (true) when there is a previous version. */
function unsupportedNode(root, reason) {
    try {
        const version = readVersion(root);
        const healthy = healthyHash(root);
        if (!version || !healthy || version.commit.startsWith(healthy) || !previousCommit(root, version.commit)) return false;
        return rollBackNow(root, version.commit, reason);
    } catch (err) {
        log(`⚠️ Boot guard: ${err.message}`);
        return false;
    }
}

/** The version ran long enough: from now on it is the one to go back to. */
function markHealthy(root, version) {
    const f = files(root);
    if (readText(f.version) !== version.text) write(f.version, version.text);
    if (fs.existsSync(f.boot)) remove(f.boot);
    const updates = readUpdates(root);
    const pending = updates.pending && updates.pending.to === version.commit;
    const bad = updates.bad.some(b => b.commit === version.commit);
    if (!pending && !bad) return;
    if (pending) updates.pending = null;
    updates.bad = updates.bad.filter(b => b.commit !== version.commit);
    saveUpdates(root, updates);
}

/** The version this process is running (HEAD can already be a newer one). */
function runningVersion(root) {
    if (session.root === root && session.commit) return { commit: session.commit, text: session.version };
    return readVersion(root);
}

module.exports = { begin, forgive, crashed, unsupportedNode, markHealthy, runningVersion, readUpdates, saveUpdates, healthyHash, previousCommit, librariesProblem, environment };

// Child process started by locked()
if (require.main === module) {
    const [action, root, ...args] = process.argv.slice(2);
    try {
        actions[action](root, ...args);
    } catch (err) {
        log(`⚠️ Boot guard: ${err.message}`);
        process.exitCode = 1;
    }
}
