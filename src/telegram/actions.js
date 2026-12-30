'use strict';
// What the text commands and the buttons have in common: finding accounts, reports and long tasks.
const { withTimeout } = require('../util');
const f = require('./format');

const INVALID_SECRET = 'Invalid shared secret (it is the "shared_secret" field of the .maFile, 28 characters ending in "=").';
const NO_ANSWER = 'no response from Steam';
const SHORT_LINE = 120;
const LAST_MESSAGE_TIME = 15 * 1000;    // a restart does not wait longer than this for Telegram

function createActions(ctx) {
    const snapshots = () => ctx.accounts.list().map(a => a.snapshot());
    const nameOf = acc => acc.username;

    /** Text for the user: only messages written for them. Anything unexpected goes to the log. */
    function errorText(err, where) {
        const text = String((err && err.message) || err);
        if (err && (err.user || text === NO_ANSWER || text === 'offline')) return ctx.redact.clean(text);
        ctx.log.error(`❌ Telegram, ${where}: ${(err && err.stack) || text}`);
        // Steam's own answers (EResult names such as "ServiceUnavailable") are short and safe
        if (err && err.eresult !== undefined) return `Steam answered: ${ctx.redact.clean(text).slice(0, 80)}`;
        return 'Something went wrong. The details are in /logs errors';
    }

    /** Who did what, in /events. Never call it with anything secret. */
    function audit(c, text, account) {
        ctx.events.add('command', `${text} (${c.local ? 'home dashboard' : `Telegram user ${c.userId}`})`, account ? { account } : {});
    }

    function statusText() {
        const lines = snapshots().map(s => {
            const alive = s.connected && s.lastAlive ? ` | ✔ ${Math.round((Date.now() - s.lastAlive) / 60000)} min ago` : '';
            return `${s.username}: ${f.stateText(s)} | idling ${s.idling ? 'on' : 'off'}${alive} | ` +
                `${s.hasSession ? '🔑' : '⚠️ no session'}${s.hasSecret ? ' | 2FA auto' : ''}`;
        });
        const mem = Math.round(process.memoryUsage().rss / 1048576);
        const up = Math.round(process.uptime() / 3600 * 10) / 10;
        const problems = problemLines(5);
        return `🚀 Status (${ctx.config.version}):\nAnti-ban: ${ctx.accounts.rotationEnabled() ? 'on' : 'off'}\nRAM: ${mem} MB | Uptime: ${up} h` +
            `\n\n👥 Accounts:\n${lines.join('\n') || 'No accounts'}` +
            (problems.length ? `\n\n🩺 Needs attention:\n${problems.join('\n')}` : '');
    }

    /** One short line per problem. The complete text is on the screen of the account and in /health. */
    function problemLines(max) {
        const all = snapshots().flatMap(s => (s.problems || []).map(p =>
            `${f.LEVEL_ICONS[p.level] || '⚠️'} ${s.username}: ${f.clip(p.text, SHORT_LINE)}`));
        return all.length > max ? [...all.slice(0, max), `… and ${all.length - max} more`] : all;
    }

    const listGamesText = () => `📋 Games:\n${snapshots().map(s =>
        `👤 ${s.username}:\n${s.games.length ? s.games.map(id => `🎮 ${ctx.library.label(id)}`).join('\n') : 'No games'}`).join('\n\n')}`;

    /** Asks Steam for the hours right now, one account at a time (as light as possible for the Pi). */
    async function hoursText(list) {
        const blocks = [];
        for (const acc of list) {
            const s = acc.snapshot();
            const name = s.username;
            if (!s.games.length) { blocks.push(`👤 ${name}: no games`); continue; }
            if (!s.connected) {
                const known = await ctx.stats.forAccount(name);
                const total = known && known.total;
                blocks.push(`👤 ${name}: offline${Number.isFinite(total) ? ` (last known total: ${f.hours(total)})` : ''}`);
                continue;
            }
            try {
                const res = await ctx.library.fetchOwned(acc);
                if (!res) { blocks.push(`👤 ${name}: still connecting, try again shortly`); continue; }
                const lines = res.games.map(id => {
                    const app = res.owned.get(id);
                    // Steam leaves unplayed free-to-play games out of the list: they are 0 h, not missing
                    if (!app && ctx.library.isFree(id)) return `• ${ctx.library.label(id)}: 0.0 h`;
                    if (!app) return `• ${ctx.library.label(id)}: ⚠️ not in library (hours don't count)`;
                    return `• ${ctx.library.label(id)}: ${((app.playtime_forever || 0) / 60).toFixed(1)} h`;
                });
                blocks.push(`👤 ${name}:\n${lines.join('\n')}`);
            } catch (err) {
                blocks.push(`👤 ${name}: ❌ ${errorText(err, `hours of ${name}`)}`);
            }
        }
        return `⏱️ Hours:\n\n${blocks.join('\n\n') || 'No accounts'}`;
    }

    async function fillText(list) {
        const blocks = [];
        for (const acc of list) {
            const name = nameOf(acc);
            try {
                const { added, claimed, maxGames, unconfirmed = [] } = await ctx.accounts.fillGames(acc);
                const n = acc.snapshot().games.length;
                blocks.push(`👤 ${name}: ${added.length ? `✅ +${added.length} games` : 'no new games'} (${n}/${maxGames})` +
                    (claimed.length ? `\n🎁 Free games added to the library: ${claimed.length}` : '') +
                    (added.length ? `\n${added.map(id => ctx.library.label(id)).join(', ')}` : '') +
                    (unconfirmed.length ? `\nℹ️ ${unconfirmed.length} free games left out: Steam did not confirm a licence for them.` : ''));
            } catch (err) {
                blocks.push(`👤 ${name}: ❌ ${errorText(err, `fill ${name}`)}`);
            }
        }
        // the new games should show up on the home dashboard without waiting for the next collection
        Promise.resolve().then(() => ctx.stats.collect()).catch(err => ctx.log.warn(`⚠️ hours file: ${err.message}`));
        return blocks.join('\n\n');
    }

    /** Text after adding or removing games, as in v1. */
    function gamesChangedText({ done, skipped }, verb, name) {
        return [
            done.length ? `✅ ${done.join(', ')} ${verb} ${name}.` : '',
            skipped.length ? `⚠️ Skipped: ${skipped.map(x => `${x.id} (${x.reason})`).join(', ')}` : ''
        ].filter(Boolean).join('\n') || '⚠️ Nothing changed.';
    }

    /** "730 440", "730,440" and store links. Returns null when something is not a game ID. */
    function parseGameIds(text) {
        const ids = String(text).split(/[\s,;]+/).filter(Boolean).map(word => {
            const link = /\/app\/(\d+)/.exec(word);
            return /^\d+$/.test(link ? link[1] : word) ? Number(link ? link[1] : word) : NaN;
        });
        return ids.length && ids.every(id => Number.isInteger(id) && id > 0 && id <= 0xFFFFFFFF) ? [...new Set(ids)] : null;
    }

    const isValidSecret = secret => typeof secret === 'string' && Buffer.from(secret, 'base64').length === 20;

    /** Account by name, or null. */
    const find = name => (name ? ctx.accounts.get(name) || null : null);

    /** Why a new account can't have this name, or null. */
    function nameProblem(username) {
        if (find(username)) return `Account ${username} already exists.`;
        if (f.ALL_WORDS.includes(username.toLowerCase())) return 'That name is reserved for commands (/start all, ...).';
        return null;
    }

    async function addAccount(c, username, password, sharedSecret) {
        await ctx.accounts.add({ username, password, ...(sharedSecret && { sharedSecret }) });
        audit(c, 'Account added', username);
        return `✅ Account ${username} added, logging in...\n` +
            `${sharedSecret ? '' : 'If Steam asks for a code, reply with /code.\n'}` +
            `Then add games with: /addgame ${username} <game_id>`;
    }

    /** Removes the account, then the older backups: they still hold its password and session. */
    async function removeAccount(c, name) {
        await ctx.accounts.remove(name);
        audit(c, `Account removed: ${name}`);
        const text = `🗑️ Account ${name} removed.`;
        try {
            const { backup, removed, error } = await ctx.backup.forgetAccount(name);
            if (error) return `${text}\n⚠️ The old backups were deleted, but the new one failed: ${ctx.redact.clean(error)}`;
            return removed ? `${text}\n💾 ${removed} old backup(s) deleted${backup ? ' and a new one made without this account' : ''}.` : text;
        } catch (err) {
            return `${text}\n⚠️ Old backups remain, and they still contain its password and session: ${errorText(err, 'old backups')}\n` +
                'To delete them: /backup delete';
        }
    }

    async function setSecret(c, username, secret) {
        await ctx.accounts.setSecret(username, secret);
        audit(c, secret ? 'Shared secret saved' : 'Shared secret removed', username);
        return secret ? `✅ Shared secret saved for ${username}. Steam Guard codes are now automatic.`
            : `✅ Shared secret removed from ${username}.`;
    }

    async function setPassword(c, username, password) {
        await ctx.accounts.setPassword(username, password);
        audit(c, 'Password changed', username);
        return `✅ Password of ${username} saved.`;
    }

    async function setTitle(c, list, title) {
        await ctx.accounts.setTitle(list, title);
        audit(c, title ? 'Title changed' : 'Title removed', list.length === 1 ? nameOf(list[0]) : undefined);
        // the title takes one of the 32 slots: warn when that pushes a game out
        const { slots } = ctx.limits;
        const full = title ? list.map(a => a.snapshot()).filter(s => s.games.length >= slots) : [];
        return (title ? `✅ Title "${title}" applied.` : '✅ Title removed.') +
            (full.length ? `\n⚠️ ${full.map(s => s.username).join(', ')} already had ${slots} games or more: one game less runs while the title is on.` : '');
    }

    async function addGames(c, acc, ids) {
        const result = await ctx.accounts.addGames(acc, ids);
        if (result.done.length) audit(c, `Games added: ${result.done.join(', ')}`, nameOf(acc));
        return gamesChangedText(result, 'added to', nameOf(acc));
    }

    async function submitCode(acc, code) {
        const name = nameOf(acc);
        if (!acc.snapshot().guard) return `ℹ️ No pending code for ${name}.`;
        if (!/^[a-zA-Z0-9]{5,7}$/.test(code || '')) return '❌ Invalid code. Letters and numbers only, 5 to 7 characters.';
        // the request can end between the two checks (timeout, new login)
        return await ctx.accounts.submitCode(acc, code.toUpperCase()) ? `✅ Code sent for account ${name}.` : `ℹ️ No pending code for ${name}.`;
    }

    async function restartAfter(message, reason, options) {
        // v1 rule: the owner gets the result before the bot goes away, but a dead network can't block it
        await withTimeout(Promise.resolve(message), LAST_MESSAGE_TIME, 'Telegram did not answer in time')
            .catch(err => ctx.log.warn(`⚠️ ${err.message}`));
        await ctx.restart(reason, options);
    }

    async function update(c) {
        if (ctx.updater.running) { await c.reply('ℹ️ An update is already running.'); return; }
        audit(c, 'Update requested');
        const first = c.reply('🔄 Checking for updates...');
        const { code, out } = await ctx.updater.run();
        await first;
        const text = ctx.redact.clean(out || '').trim();
        if (code === 10) { await c.reply(text || '✅ Already up to date.'); return; }
        if (code !== 0) { await c.reply(`❌ Update failed (the bot stays on the current version):\n${text}`); return; }
        ctx.log(`🆕 ${text}`);
        await restartAfter(c.reply(`🆕 ${text}\n♻️ Restarting the bot (back in ~30 s)...`), 'update');
    }

    async function restore(c, name) {
        await ctx.backup.restore(name);
        audit(c, `Backup restored: ${name}`);
        // discardState: what is in memory must not be written over the restored files
        await restartAfter(c.reply(`✅ Backup ${name} restored.\n♻️ Restarting the bot (back in ~30 s)...`), 'backup restored', { discardState: true });
    }

    return {
        snapshots, nameOf, errorText, audit, statusText, problemLines, listGamesText, hoursText, fillText,
        gamesChangedText, parseGameIds, update, restore,
        isValidSecret, find, nameProblem, addAccount, removeAccount, setSecret, setPassword, setTitle, addGames, submitCode
    };
}

module.exports = { createActions, INVALID_SECRET };
