'use strict';
// Health of the bot and of the Pi. Cheap on purpose: a few small files (/proc, /sys, package.json)
// and calls inside the process, never another program. What can't be read is null, not an error.
const fs = require('fs');
const os = require('os');
const path = require('path');
const v8 = require('v8');
const { MIN, HOUR } = require('./config');
const { duration } = require('./util');

const MB = 1024 * 1024;
const RANK = { ok: 0, warn: 1, bad: 2 };
const ALERT_EVERY = 10 * MIN;        // how often the Pi itself is checked for alerts
const ALERT_AGAIN = 12 * HOUR;       // don't repeat an alert for a problem that comes and goes
const CPU_WINDOW = 1000;             // shorter samples say nothing
const STARTING = 5 * MIN;            // logins and the first Telegram answer take a while after a start

/** `root` and `platform` are only given by the tests, to read a fake /proc and /sys. */
function createHealth(ctx, { root = '/', platform = process.platform } = {}) {
    const { paths } = ctx.config;
    const onWindows = platform === 'win32';

    // ---------- Readings ----------
    const readText = (...parts) => {
        try {
            return fs.readFileSync(path.join(root, ...parts), 'utf8').trim();
        } catch {
            return null;             // not a Pi, or not available on this model
        }
    };

    function memory() {
        const info = readText('proc', 'meminfo');
        const field = name => {
            const m = info && new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(info);
            return m ? Number(m[1]) * 1024 : null;
        };
        // MemFree alone looks alarming: Linux uses spare memory as a disk cache and gives it back
        const free = field('MemAvailable');
        const total = field('MemTotal');
        return { free: free === null ? os.freemem() : free, total: total === null ? os.totalmem() : total };
    }

    function temperature() {
        const value = Number(readText('sys', 'class', 'thermal', 'thermal_zone0', 'temp') || NaN);
        return Number.isFinite(value) ? Math.round(value / 100) / 10 : null;
    }

    /** Bits reported by the Pi's firmware: 0 = undervoltage now, 16 = since the boot. */
    function throttled() {
        const text = readText('sys', 'devices', 'platform', 'soc', 'soc:firmware', 'get_throttled');
        if (!text || !/^(0x)?[0-9a-f]+$/i.test(text)) return null;
        const bits = parseInt(text, 16);
        return { now: (bits & 0x1) !== 0, before: (bits & 0x10000) !== 0 };
    }

    function diskFree() {
        try {
            const s = fs.statfsSync(paths.root);     // needs Node 18.15
            return Math.round(s.bavail * s.bsize / MB);
        } catch {
            return null;
        }
    }

    let cpuMark = { at: performance.now() - process.uptime() * 1000, used: 0 };
    let cpuPercent = null;
    function cpu() {
        const at = performance.now();
        if (cpuPercent !== null && at - cpuMark.at < CPU_WINDOW) return cpuPercent;
        const { user, system: sys } = process.cpuUsage();
        const used = (user + sys) / 1000;
        cpuPercent = Math.max(0, Math.round((used - cpuMark.used) / Math.max(1, at - cpuMark.at) * 1000) / 10);
        cpuMark = { at, used };
        return cpuPercent;
    }

    function system() {
        const usage = process.memoryUsage();
        const mem = memory();
        const power = throttled();
        return {
            uptimeMs: Math.round(process.uptime() * 1000),
            hostUptimeMs: Math.round(os.uptime() * 1000),
            rssMB: Math.round(usage.rss / MB),
            heapMB: Math.round(usage.heapUsed / MB),
            cpuPercent: cpu(),
            load1: onWindows ? null : Math.round(os.loadavg()[0] * 100) / 100,
            tempC: temperature(),
            diskFreeMB: diskFree(),
            memFreeMB: Math.round(mem.free / MB),
            memTotalMB: Math.round(mem.total / MB),
            undervoltage: power === null ? null : power.now || power.before,
            node: process.version,
            platform: `${platform} ${process.arch}`
        };
    }

    // ---------- Checks ----------
    const result = (level, text, hint) => (hint ? { level, text, hint } : { level, text });

    function checkTelegram() {
        const s = ctx.telegram.status();
        const last = s.lastError && (s.lastError.message || s.lastError);
        const error = last ? ` Last error: ${last}` : '';
        const okAt = s.lastOkAt ? Number(new Date(s.lastOkAt)) : 0;
        const quietFor = okAt ? Date.now() - okAt : null;
        if (!s.polling) return result('bad', `Not receiving messages.${error}`, 'It is started again automatically within a few minutes. If it stays like this: sudo systemctl restart steambot');
        if (quietFor === null && process.uptime() * 1000 < STARTING) return result('ok', 'Connecting');
        if (quietFor === null || quietFor > STARTING) {
            return result('bad', `${quietFor === null ? 'No answer from Telegram yet' : `No answer from Telegram for ${duration(quietFor)}`}.${error}`,
                'Check the internet connection of the Pi. An "Unauthorized" error means that TELEGRAM_TOKEN in .env is wrong; "Conflict" means that another copy of the bot is running.');
        }
        if (s.failures >= 3) return result('warn', `Unstable: ${s.failures} failures in a row.${error}`, 'Usually weak Wi-Fi: move the Pi closer to the router.');
        return result('ok', 'Connected');
    }

    function checkSteam(accounts) {
        if (!accounts.length) return result('warn', 'No accounts', 'Add one with /addaccount <username> <password>');
        const online = accounts.filter(a => a.connected).length;
        const text = `${online} of ${accounts.length} account(s) online`;
        // just started or a short reconnection: not a problem yet
        const down = accounts.filter(a => !a.connected && a.offlineSince && Date.now() - a.offlineSince > STARTING);
        if (!down.length) return result('ok', text);
        const all = down.length === accounts.length;
        const hint = all && accounts.length > 1
            ? 'All of them at once is normally the internet connection or Steam maintenance (Tuesday night). The bot keeps trying.'
            : `Offline: ${down.map(a => a.username).join(', ')}. See the reason with /account <name>, or try /restart <name>.`;
        return result(all ? 'bad' : 'warn', text, hint);
    }

    const size = mb => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

    function checkMemory(s) {
        const limit = Math.round(v8.getHeapStatistics().heap_size_limit / MB);
        const text = `Bot ${s.rssMB} MB, heap ${s.heapMB} of ${limit} MB, ${size(s.memFreeMB)} of ${size(s.memTotalMB)} free on the system`;
        if (s.heapMB > limit * 0.9) return result('bad', text, 'The bot is about to run out of memory and restart. Send /logs errors to see why, and run fewer accounts on this Pi if it happens again.');
        if (s.memFreeMB < 25) return result('bad', text, 'The system may stop programs to get memory back. Close other programs on the Pi (a desktop or a browser), or restart it.');
        if (s.heapMB > limit * 0.75 || s.memFreeMB < 60) return result('warn', text, 'See what else is using memory on the Pi with: ps aux --sort=-rss | head');
        return result('ok', text);
    }

    function checkTemperature(s) {
        if (s.tempC === null) return null;
        const text = `${s.tempC} °C`;
        if (s.tempC >= 80) return result('bad', text, 'The Pi slows itself down at this temperature. Take it out of the case or away from the heat, or add a heatsink.');
        if (s.tempC >= 70) return result('warn', text, 'Give the Pi more air: open the case or move it away from other warm devices.');
        return result('ok', text);
    }

    function checkPower() {
        const power = throttled();
        if (power === null) return null;
        const hint = 'Use the official power supply and a short, thick cable, and unplug USB devices. Low voltage damages SD cards.';
        if (power.now) return result('bad', 'The voltage is too low right now', hint);
        if (power.before) return result('warn', 'The voltage was too low since the Pi started', hint);
        return result('ok', 'Voltage is good');
    }

    function checkDisk(s) {
        if (s.diskFreeMB === null) return null;
        const text = `${size(s.diskFreeMB)} free`;
        const hint = 'Free some space on the Pi: sudo journalctl --vacuum-size=50M && sudo apt clean';
        if (s.diskFreeMB < 50) return result('bad', text, `${hint}. When the disk is full, changes to accounts and games can't be saved.`);
        if (s.diskFreeMB < 300) return result('warn', text, hint);
        return result('ok', text);
    }

    function checkClock() {
        const now = Date.now();
        const hint = 'The Pi has no clock battery and gets the time from the internet. Check it with: timedatectl  (turn it on with: sudo timedatectl set-ntp true). Automatic Steam Guard codes need the right time.';
        if (now < Date.UTC(2024, 0, 1)) return result('bad', `The date is wrong (${new Date(now).toISOString().slice(0, 10)})`, hint);
        try {
            // the bot wrote this file: it can't be from the future
            if (fs.statSync(paths.hours).mtimeMs > now + 10 * MIN) return result('bad', 'The clock went back in time', hint);
        } catch { /* no hours yet */ }
        // systemd creates this folder when it takes care of the clock, and the file once it is right
        const sync = path.join(root, 'run', 'systemd', 'timesync');
        if (fs.existsSync(sync) && !fs.existsSync(path.join(sync, 'synchronized'))) return result('warn', 'The clock was not set from the internet yet', hint);
        return result('ok', 'Correct');
    }

    function checkConfig() {
        const problems = [];
        let open = false;
        let level = 'ok';
        const files = [[paths.env, true], [paths.accounts, true], [paths.boosting, false], [paths.settings, false]];
        for (const [file, required] of files) {
            const name = path.relative(paths.root, file).replace(/\\/g, '/');
            let mode;
            try {
                mode = fs.statSync(file).mode;
                const content = fs.readFileSync(file, 'utf8');
                if (file.endsWith('.json')) JSON.parse(content);
            } catch (err) {
                if (err.code === 'ENOENT' && !required) continue;
                // the parser's own message quotes the file, and accounts.json holds passwords
                problems.push(`${name} ${err.code === 'ENOENT' ? 'is missing' : err.code ? `can't be read (${err.code})` : 'is not valid JSON'}`);
                level = 'bad';
                continue;
            }
            if (!onWindows && required && (mode & 0o077)) {
                problems.push(`${name} can be read by other users`);
                open = true;
                if (level === 'ok') level = 'warn';
            }
        }
        if (!problems.length) return result('ok', 'Files are valid');
        return result(level, problems.join('; '), level === 'bad'
            ? 'Don\'t restart the bot before this is fixed: it still has the accounts in memory. Restore a copy with: node tools/backup.js restore <name>'
            : open ? 'Run in the SteamBot folder: chmod 600 .env accounts.json' : undefined);
    }

    function checkData() {
        try {
            // also fails when Linux turned the SD card read-only after an error
            fs.accessSync(paths.data, fs.constants.W_OK);
            return result('ok', 'Writable');
        } catch (err) {
            return result('bad', `The data folder can't be written (${err.code})`, err.code === 'EROFS'
                ? 'The SD card became read-only, which usually means that it is failing. Restart the Pi, make a copy of the SteamBot folder and replace the card.'
                : 'Give the folder back to the bot\'s user: sudo chown -R pi:pi ~/SteamBot');
        }
    }

    function checkInstallation() {
        const problems = [];
        let deps = {};
        try {
            deps = JSON.parse(fs.readFileSync(path.join(paths.root, 'package.json'), 'utf8')).dependencies || {};
        } catch (err) {
            problems.push(`package.json can't be read (${err.code || 'invalid'})`);
        }
        const wrong = Object.entries(deps).filter(([name, wanted]) => {
            try {
                const { version } = JSON.parse(fs.readFileSync(path.join(paths.root, 'node_modules', name, 'package.json'), 'utf8'));
                return /^\d/.test(wanted) && version !== wanted;     // only exact versions can be compared
            } catch {
                return true;         // missing or damaged: the same advice applies
            }
        }).map(([name]) => name);
        if (wrong.length) problems.push(`libraries missing or outdated: ${wrong.join(', ')}`);
        if (problems.length) return result('bad', problems.join('; '), 'Run in the SteamBot folder: npm install --omit=dev');

        const git = onWindows ? 'git.exe' : 'git';
        const hasGit = (process.env.PATH || '').split(path.delimiter).some(dir => dir && fs.existsSync(path.join(dir, git)));
        if (!hasGit) return result('warn', 'git is not installed, so the bot can\'t update itself', 'sudo apt install git');
        if (!fs.existsSync(path.join(paths.root, '.git'))) return result('warn', 'Not installed with git, so the bot can\'t update itself', 'Install it with git clone, as the README explains.');
        return result('ok', 'Complete');
    }

    function checkUpdate() {
        const info = ctx.updater.info() || {};
        const last = [...(info.history || [])].sort((a, b) => new Date(b.at) - new Date(a.at))[0];
        const text = `${info.version || ctx.config.version}${info.commit ? ` (${info.commit})` : ''}`;
        const note = last && last.note ? `: ${last.note}` : '';
        if (last && last.status === 'rolled-back') return result('warn', `${text}. The last update did not work and was undone${note}`, 'Nothing to do: that version is skipped and the next one is installed when it comes out.');
        if (last && last.status === 'failed') return result('warn', `${text}. The last update failed${note}`, 'The bot stays on this version. Try again with /update');
        return result('ok', text);
    }

    const clean = text => (text && ctx.redact ? ctx.redact.clean(text) : text);

    /** Runs one check. A check that breaks is a warning in the report, never a broken report. */
    function run(name, check) {
        let found;
        try {
            found = check();
        } catch (err) {
            ctx.log.warn(`⚠️ Health check "${name}": ${err.message}`);
            found = result('warn', 'Could not be checked', 'See /logs errors');
        }
        if (!found) return [];       // not available on this computer
        const { level, text, hint } = found;
        return [{ name, level, text: clean(text), ...(hint ? { hint } : {}) }];
    }

    function hostChecks(s) {
        return [
            ...run('Memory', () => checkMemory(s)),
            ...run('Temperature', () => checkTemperature(s)),
            ...run('Power', checkPower),
            ...run('Disk', () => checkDisk(s)),
            ...run('Clock', checkClock),
            ...run('Data folder', checkData)
        ];
    }

    function report() {
        const s = system();
        let accounts = [];
        const checks = [
            ...run('Telegram', checkTelegram),
            ...run('Steam', () => {
                accounts = ctx.accounts.list().map(a => a.snapshot());
                return checkSteam(accounts);
            })
        ];
        for (const a of accounts) {
            for (const p of a.problems || []) checks.push(...run(a.username, () => result(p.level, p.text, p.hint)));
        }
        for (const [name, message] of Object.entries(ctx.failedServices || {})) {
            checks.push(...run(name, () => result('bad', `Could not start: ${message}`, 'Restart the bot: sudo systemctl restart steambot. If it happens again, see /logs errors.')));
        }
        checks.push(...hostChecks(s), ...run('Config files', checkConfig), ...run('Installation', checkInstallation), ...run('Last update', checkUpdate));
        const level = checks.reduce((worst, c) => (RANK[c.level] > RANK[worst] ? c.level : worst), 'ok');
        return { level, checks, system: s };
    }

    // ---------- Alerts ----------
    // Problems of the Pi that end in a dead bot are told to the owner without being asked
    let timer = null;
    const alerted = new Map();       // check -> when the owner was told

    async function checkAlerts() {
        const now = performance.now();
        const fresh = hostChecks(system()).filter(c => (c.level === 'bad' || (c.name === 'Power' && c.level === 'warn')) &&
            !(alerted.has(c.name) && now - alerted.get(c.name) < ALERT_AGAIN));
        for (const c of fresh) {
            alerted.set(c.name, now);
            ctx.events.add('system', `${c.name}: ${c.text}`, { level: c.level === 'bad' ? 'error' : 'warn' });
            await ctx.notify('system', `${c.level === 'bad' ? '❌' : '⚠️'} ${c.name}: ${c.text}\n💡 ${c.hint}`);
        }
    }

    function start() {
        if (timer) return;
        timer = setInterval(() => checkAlerts().catch(err => ctx.log.warn(`⚠️ Health alert: ${err.message}`)), ctx.timers.healthInterval || ALERT_EVERY);
        timer.unref();
    }

    function stop() {
        clearInterval(timer);
        timer = null;
    }

    return { system, report, start, stop, checkAlerts };
}

module.exports = { createHealth };
