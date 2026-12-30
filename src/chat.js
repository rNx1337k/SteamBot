'use strict';
// The last messages with the owner (data/chat.json) and the commands a dashboard on the
// home network drops in data/inbox. Home Assistant depends on both formats: don't change them.
const fs = require('fs');
const path = require('path');
const { writeJson } = require('./store');
const { wellFormed } = require('./util');

const CHAT_MAX = 40;
const TEXT_MAX = 1500;
const SAVE_DELAY = 500;
const HALF_WRITTEN = 10 * 1000;     // an unreadable command file younger than this may still be being written

/** Hides passwords, secrets and codes typed in commands. */
function maskSecrets(text) {
    const parts = String(text).trim().split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase().replace(/@\w+$/, '');
    if (['/addaccount', '/setpassword', '/code'].includes(cmd) && parts.length > 2) {
        return [parts[0], parts[1], ...parts.slice(2).map(() => '••••')].join(' ');
    }
    if (cmd === '/secret' && parts.length > 2 && parts[2].toLowerCase() !== 'off') return [parts[0], parts[1], '••••'].join(' ');
    return String(text);
}

function createChat(ctx) {
    const { chat: file, inbox } = ctx.config.paths;
    let messages = [];
    let saveTimer = null;
    let readTimer = null;
    let poll = null;
    let watcher = null;

    try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8')).messages;
        if (Array.isArray(saved)) {
            messages = saved.filter(m => m && typeof m.text === 'string')
                .map(m => ({ ...m, text: wellFormed(m.text) })).slice(-CHAT_MAX);
        }
    } catch (err) {
        if (err.code !== 'ENOENT') ctx.log.warn(`⚠️ chat file unreadable, starting a new one: ${err.message}`);
    }

    function save() {
        clearTimeout(saveTimer);
        saveTimer = null;
        try {
            // no fsync: losing the last messages in a power cut is fine, wearing out the SD card isn't
            writeJson(file, { messages }, { compact: true, fsync: false });
        } catch (err) {
            ctx.log.warn(`⚠️ chat file: ${err.message}`);
        }
    }

    function log(from, text, via) {
        let clean = maskSecrets(text);
        if (ctx.redact) clean = ctx.redact.clean(clean);
        messages.push({ t: Date.now(), from, via, text: wellFormed(clean.slice(0, TEXT_MAX)) });
        if (messages.length > CHAT_MAX) messages = messages.slice(-CHAT_MAX);
        if (!saveTimer) saveTimer = setTimeout(save, SAVE_DELAY).unref();
    }

    /** The command in the file, '' when there is none, or null when the file should be read again later. */
    function readCommand(full) {
        try {
            const data = JSON.parse(fs.readFileSync(full, 'utf8'));
            return String((data && data.text) || '');
        } catch (err) {
            let age = Infinity;
            // gone or not accessible: treated as old, so it is dropped below
            try { age = Date.now() - fs.statSync(full).mtimeMs; } catch { /* see above */ }
            if (age >= 0 && age < HALF_WRITTEN) return null;
            ctx.log.warn(`⚠️ Unreadable command dropped from the inbox: ${err.message}`);
            return '';
        }
    }

    function readInbox() {
        if (ctx.shuttingDown) return;
        let files;
        try {
            files = fs.readdirSync(inbox).filter(f => f.endsWith('.json')).sort();
        } catch (err) {
            if (err.code !== 'ENOENT') ctx.log.warn(`⚠️ inbox: ${err.message}`);
            return;
        }
        for (const f of files.slice(0, 5)) {
            const full = path.join(inbox, f);
            const text = readCommand(full);
            if (text === null) continue;
            try {
                fs.unlinkSync(full);
            } catch (err) {
                // running it anyway would repeat the command every 2 seconds
                if (err.code !== 'ENOENT') { ctx.log.warn(`⚠️ inbox: cannot delete ${f}: ${err.message}`); continue; }
            }
            if (!/^\/[a-z]/i.test(text) || text.length > 300) continue;
            const id = ctx.config.admins[0];
            const failed = err => ctx.log.error(`❌ Error handling local command: ${err.stack || err.message}`);
            try {
                Promise.resolve(ctx.telegram.handleMessage({ text, local: true, chat: { id }, from: { id } })).catch(failed);
            } catch (err) {
                failed(err);
            }
        }
    }

    function start() {
        fs.mkdirSync(inbox, { recursive: true });
        // answered as soon as the file lands; the timer is a fallback if the watch stops
        poll = setInterval(readInbox, ctx.timers.inboxPoll);
        poll.unref();
        try {
            watcher = fs.watch(inbox, () => {
                if (!readTimer) readTimer = setTimeout(() => { readTimer = null; readInbox(); }, 50).unref();
            });
            watcher.on('error', err => ctx.log.warn(`⚠️ inbox watch: ${err.message}`));
            watcher.unref();
        } catch (err) {
            ctx.log.warn(`⚠️ inbox watch: ${err.message}`);
        }
    }

    function stop() {
        clearInterval(poll);
        clearTimeout(readTimer);
        if (watcher) watcher.close();
        poll = readTimer = watcher = null;
        if (saveTimer) save();
    }

    return { log, start, stop, readInbox };
}

module.exports = { createChat, maskSecrets };
