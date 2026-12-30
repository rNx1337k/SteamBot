'use strict';
// Runs update.sh, tells the owner about installed and undone updates, and confirms that the
// running version works. Undoing a broken version is the job of src/bootguard.js.
const path = require('path');
const { spawn } = require('child_process');
const guard = require('./bootguard');

const UPDATE_TIMEOUT = 60 * 60 * 1000;      // npm install takes several minutes on a Pi Zero
const MAX_OUTPUT = 20000;
const NETWORK_ERROR = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|EFATAL|network|time(d )?out/i;

function createUpdater(ctx) {
    const root = ctx.config.paths.root;
    const current = guard.runningVersion(root);     // null without a git folder
    let healthyTimer = null;
    let running = null;

    function execute() {
        return new Promise(resolve => {
            let out = '';
            const child = spawn('bash', [path.join(root, 'update.sh').replace(/\\/g, '/')], {
                cwd: root,
                env: guard.environment(),
                stdio: ['ignore', 'pipe', 'pipe'],
                // own process group, so that a timeout also stops npm (update.sh then undoes the update)
                detached: process.platform !== 'win32'
            });
            const timeout = setTimeout(() => {
                out += '\nThe update took too long and was stopped.';
                try {
                    if (process.platform === 'win32') child.kill();
                    else process.kill(-child.pid, 'SIGTERM');
                } catch (err) {
                    ctx.log.warn(`⚠️ Update: ${err.message}`);
                }
            }, (ctx.timers && ctx.timers.updateTimeout) || UPDATE_TIMEOUT);
            const collect = data => { out = (out + data).slice(-MAX_OUTPUT); };
            child.stdout.setEncoding('utf8').on('data', collect);
            child.stderr.setEncoding('utf8').on('data', collect);
            const finish = code => {
                clearTimeout(timeout);
                resolve({ code, out: out.trim().split('\n').slice(-8).join('\n') });
            };
            child.on('error', err => { out += `\n${err.message}`; finish(1); });
            child.on('close', code => finish(code === null ? 1 : code));
        });
    }

    /** { code, out }: 0 = installed, the caller must restart the bot; 10 = nothing to install; else it failed. */
    function run() {
        if (running) return Promise.resolve({ code: 1, out: 'An update is already running.' });
        running = execute().then(result => {
            if (result.code === 0) ctx.log(`🆕 ${result.out}`);
            else if (result.code !== 10) ctx.log.warn(`⚠️ Update failed: ${result.out}`);
            if (result.code !== 10) {
                ctx.events.add('update', result.code === 0 ? result.out : `Update failed: ${result.out}`, { level: result.code === 0 ? 'info' : 'error' });
            }
            return result;
        }).finally(() => { running = null; });
        return running;
    }

    function info() {
        const updates = guard.readUpdates(root);
        const text = current ? current.text : '';
        const space = text.indexOf(' ');
        return {
            version: ctx.config.version,
            commit: space > 0 ? text.slice(0, space) : text,
            subject: space > 0 ? text.slice(space + 1) : '',
            history: updates.history.map(({ at, from, to, status, note }) => ({ at, from, to, status, note })),
            pending: updates.pending || null
        };
    }

    function tell(text) {
        Promise.resolve(ctx.notify('updates', text)).catch(err => ctx.log.warn(`⚠️ Alert not sent: ${err.message}`));
    }

    // Each update and each rollback is told once, also when the bot restarts several times
    function announce() {
        const updates = guard.readUpdates(root);
        const rollback = updates.history.filter(h => h.status === 'rolled-back').pop();
        const healthy = guard.healthyHash(root);
        const isNew = !!healthy && !current.commit.startsWith(healthy) && updates.announced !== current.commit;
        const undone = rollback && !rollback.told;
        if (!isNew && !undone) return;
        if (undone) rollback.told = true;
        const isBack = undone && current.commit.startsWith(rollback.to);    // else a newer version was installed since
        if (isNew) {
            updates.announced = current.commit;
            const last = updates.history[updates.history.length - 1];
            // v1's update.sh leaves no record
            if (!last || last.status !== 'installed' || !current.commit.startsWith(last.to)) {
                updates.history.push({ at: Date.now(), from: healthy.slice(0, 7), to: current.commit.slice(0, 7), status: 'installed', note: current.text.slice(0, 200) });
            }
        }
        guard.saveUpdates(root, updates);   // before the message: a crash must not repeat it forever
        if (isBack) {
            tell(`⏪ An update did not work on this Pi, so the previous version is back.\n${rollback.note}\nIt will be skipped until there is a newer one.`);
            ctx.events.add('update', `Rolled back ${rollback.from} to ${rollback.to}: ${rollback.note}`, { level: 'error' });
        }
        if (isNew) {
            tell(`🆕 Bot updated to ${ctx.config.version}: ${current.text}`);
            ctx.events.add('update', `Updated to ${ctx.config.version}: ${current.text}`);
        }
    }

    function confirmHealthy() {
        const healthy = guard.healthyHash(root);
        const isNew = !!healthy && !current.commit.startsWith(healthy);
        // The process runs, but is the bot any use? A new version without Telegram could never be fixed from Telegram.
        const broken = ['Telegram', 'Steam accounts'].filter(name => ctx.failedServices && ctx.failedServices[name] && !NETWORK_ERROR.test(ctx.failedServices[name]));
        if (isNew && broken.length && guard.previousCommit(root, current.commit)) {
            ctx.log.error(`❌ The new version runs without ${broken.join(' and ')}, restarting.`);
            ctx.events.flush();
            ctx.exit(1);        // counted by the boot guard
            return;
        }
        guard.markHealthy(root, current);
        if (isNew) ctx.log(`✅ Version confirmed: ${current.text}`);
    }

    function start() {
        if (!current) return;
        try {
            announce();
        } catch (err) {
            ctx.log.warn(`⚠️ Update history: ${err.message}`);
        }
        healthyTimer = setTimeout(() => {
            try {
                confirmHealthy();
            } catch (err) {
                ctx.log.warn(`⚠️ Could not confirm the version: ${err.message}`);
            }
        }, ctx.timers.healthyAfter);
        healthyTimer.unref();
    }

    function stop() {
        clearTimeout(healthyTimer);
    }

    return { run, info, start, stop, get running() { return !!running; } };
}

module.exports = { createUpdater };
