'use strict';
// The connection to Telegram: polling, sending and editing, with retries. Knows nothing about commands.
const { sleep, withTimeout, wellFormed } = require('../util');
const { splitMessage, clip, ALERT_MAX, botCommands } = require('./format');

const POLL_SECONDS = 50;                    // long poll: Telegram answers at once when something arrives
const REQUEST_TIMEOUT = 75 * 1000;          // silence on the socket; must be longer than the long poll
const POLL_INTERVAL = 1000;
const POLL_INTERVAL_MAX = 30 * 1000;        // without network, trying every second only burns CPU
const POLL_STUCK = 4 * 60 * 1000;
const EDIT_RETRIES = 2;
const CONFIRM_TIMEOUT = 1500;

const statusOf = err => (err && err.response && err.response.statusCode) || 0;

function createClient(ctx, { onMessage, onCallback }) {
    const polling = {
        interval: POLL_INTERVAL,
        autoStart: false,
        params: { timeout: POLL_SECONDS, allowed_updates: JSON.stringify(['message', 'callback_query']) }
    };
    const state = { startedAt: 0, lastOkAt: 0, lastErrorAt: 0, lastError: null, failures: 0 };
    let bot = null;
    let username = null;
    let watchdog = null;
    let lastErrorLog = 0;
    let lastUpdate = 0;         // newest update received
    let confirmed = 0;          // newest update Telegram knows we received

    const message = err => ctx.redact.clean((err && err.message) || err);

    function pollFailed(err) {
        state.failures++;
        state.lastErrorAt = Date.now();
        state.lastError = message(err);
        const options = bot && bot.options && bot.options.polling;
        if (options && typeof options === 'object') options.interval = Math.min(options.interval * 2, Math.max(options.interval, POLL_INTERVAL_MAX));
        if (Date.now() - lastErrorLog < 60000) return;
        lastErrorLog = Date.now();
        const hint = { 401: ' — the token in .env is wrong or was revoked', 409: ' — is another copy of the bot running with the same token?' }[statusOf(err)] || '';
        ctx.log.warn(`⚠️ Telegram polling: ${(err && err.code) || ''} ${state.lastError}${hint}`);
    }

    function createBot() {
        const created = new ctx.deps.TelegramBot(ctx.config.telegramToken, {
            polling: { ...polling, params: { ...polling.params, offset: lastUpdate ? lastUpdate + 1 : 0 } },
            // without it a connection that dies silently (Wi-Fi drop) leaves the bot deaf until a restart
            request: { timeout: REQUEST_TIMEOUT }
        });
        const interval = (created.options && created.options.polling && created.options.polling.interval) || POLL_INTERVAL;
        if (typeof created.getUpdates === 'function') {
            // the library does not tell when a poll without messages worked
            const getUpdates = created.getUpdates.bind(created);
            created.getUpdates = (form = {}) => getUpdates(form).then(updates => {
                state.lastOkAt = Date.now();
                if (state.failures) ctx.log(`✅ Telegram is reachable again after ${state.failures} failed attempt(s).`);
                state.failures = 0;
                if (created.options && created.options.polling) created.options.polling.interval = interval;
                if (form.offset) confirmed = Math.max(confirmed, form.offset - 1);
                for (const u of updates || []) lastUpdate = Math.max(lastUpdate, u.update_id);
                return updates;
            });
        }
        created.on('message', onMessage);
        created.on('callback_query', onCallback);
        created.on('polling_error', pollFailed);
        created.on('error', err => ctx.log.warn(`⚠️ Telegram: ${message(err)}`));
        return created;
    }

    // Also before start(): the other services may have something to tell while loading
    function getBot() {
        if (!bot) bot = createBot();
        return bot;
    }

    function startPolling() {
        Promise.resolve(getBot().startPolling()).catch(err => ctx.log.warn(`⚠️ startPolling: ${message(err)}`));
    }

    function check() {
        if (ctx.shuttingDown) return;
        const isPolling = getBot().isPolling();
        const lastSign = Math.max(state.startedAt, state.lastOkAt, state.lastErrorAt);
        if (isPolling && Date.now() - lastSign < POLL_STUCK) return;
        ctx.log.warn(`🩺 Telegram polling ${isPolling ? 'is stuck' : 'stopped'}, restarting it.`);
        // a new object: restarting the old one leaves two polls running at the same time
        const old = bot;
        old.removeAllListeners();
        old.on('polling_error', () => {});  // the abandoned request may still fail; the new one reports
        old.on('error', () => {});
        Promise.resolve(old.stopPolling()).catch(() => {}); // same: it was already given up
        state.startedAt = Date.now();
        bot = createBot();
        startPolling();
    }

    /** How long to wait before sending again, or null when trying again can't help (blocked chat, bad request). */
    function retryDelay(err, attempt, waits = ctx.timers.sendRetries) {
        if (ctx.shuttingDown || attempt >= waits.length) return null;
        const status = statusOf(err);
        if (status === 429) {
            const body = err.response.body;
            const wait = Number(body && body.parameters && body.parameters.retry_after) || 0;
            return Math.min(Math.max(wait * 1000, waits[attempt]), 5 * 60 * 1000);
        }
        return !status || status >= 500 ? waits[attempt] : null;
    }

    async function withRetries(action, waits) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await action();
            } catch (err) {
                const delay = retryDelay(err, attempt, waits);
                if (delay === null) throw err;
                await sleep(delay);
            }
        }
    }

    const keyboard = buttons => ({
        inline_keyboard: buttons.map(row => row.map(b => ({ text: wellFormed(b.text), callback_data: b.data })))
    });

    /**
     * Tries again when the network or Telegram fails: right after a reboot the Wi-Fi is often
     * not up yet, and the message would be lost. Resolves with the last message sent, or null.
     */
    async function send(chatId, text, { buttons, forceReply = false } = {}) {
        if (chatId === ctx.config.admins[0] && ctx.chat) ctx.chat.log('bot', text);
        const parts = splitMessage(String(text));
        let sent = null;
        for (let i = 0; i < parts.length; i++) {
            const markup = i < parts.length - 1 ? null
                : buttons && buttons.length ? keyboard(buttons)
                : forceReply ? { force_reply: true } : null;
            try {
                // the library writes into the options object: a new one for every attempt
                sent = await withRetries(() => getBot().sendMessage(chatId, parts[i], markup ? { reply_markup: markup } : {})) || null;
            } catch (err) {
                ctx.log.warn(`⚠️ Failed to send Telegram message: ${message(err)}`);
                return null;
            }
        }
        return sent;
    }

    /** Replaces a menu in place. When Telegram no longer allows it, the menu is sent as a new message. */
    async function edit(chatId, messageId, text, { buttons = [] } = {}) {
        try {
            return await withRetries(() => getBot().editMessageText(clip(text), {
                chat_id: chatId, message_id: messageId, reply_markup: keyboard(buttons)
            }), ctx.timers.sendRetries.slice(0, EDIT_RETRIES));
        } catch (err) {
            // the screen already shows exactly this: nothing to do
            if (/message is not modified/i.test(err.message)) return null;
            if (statusOf(err) === 400) return send(chatId, text, { buttons });
            ctx.log.warn(`⚠️ Failed to edit Telegram message: ${message(err)}`);
            return null;
        }
    }

    async function answer(queryId, text = '', alert = false) {
        try {
            await getBot().answerCallbackQuery(queryId, text ? { text: clip(text, ALERT_MAX), show_alert: alert } : {});
        } catch (err) {
            // 400: the button was pressed too long ago (bot offline). The action itself still runs.
            if (statusOf(err) !== 400) ctx.log.warn(`⚠️ Telegram button answer: ${message(err)}`);
        }
    }

    async function deleteMessage(chatId, messageId) {
        try {
            await withRetries(() => getBot().deleteMessage(chatId, messageId), ctx.timers.sendRetries.slice(0, EDIT_RETRIES));
            return true;
        } catch (err) {
            ctx.log.warn(`⚠️ Could not delete a Telegram message: ${message(err)}`);
            return false;
        }
    }

    /** The menu Telegram shows when typing "/". Retried, because at boot the network may not be up yet. */
    async function publishCommands() {
        const set = (commands, options) => withRetries(() => getBot().setMyCommands(commands, options ? { ...options } : {}))
            .catch(err => ctx.log.warn(`⚠️ setMyCommands: ${message(err)}`));
        await set(botCommands(true));
        for (const id of ctx.config.viewers) await set(botCommands(false), { scope: { type: 'chat', chat_id: id } });
    }

    async function learnUsername() {
        if (typeof getBot().getMe !== 'function') return;
        try {
            const me = await withRetries(() => getBot().getMe());
            username = (me && me.username) || null;
        } catch (err) {
            // only used to ignore commands meant for other bots in a group
            ctx.log.warn(`⚠️ Telegram getMe: ${message(err)}`);
        }
    }

    function start() {
        state.startedAt = Date.now();
        startPolling();
        watchdog = setInterval(check, ctx.timers.watchdogInterval);
        watchdog.unref();
        publishCommands().then(learnUsername).catch(err => ctx.log.warn(`⚠️ Telegram start: ${message(err)}`));
    }

    async function stop() {
        clearInterval(watchdog);
        if (!bot) return;
        // not awaited: the long poll in progress can take 50 s to end
        Promise.resolve(bot.stopPolling()).catch(err => ctx.log.warn(`⚠️ stopPolling: ${message(err)}`));
        if (lastUpdate <= confirmed || typeof bot.getUpdates !== 'function') return;
        try {
            // otherwise Telegram delivers the last command again after the restart
            await withTimeout(bot.getUpdates({ offset: lastUpdate + 1, limit: 1, timeout: 0 }), CONFIRM_TIMEOUT, 'no answer');
        } catch (err) {
            ctx.log.warn(`⚠️ Last Telegram command not confirmed: ${message(err)}`);
        }
    }

    const status = () => ({
        polling: !!bot && bot.isPolling(),
        lastOkAt: state.lastOkAt || null,
        lastError: state.lastError,
        lastErrorAt: state.lastErrorAt || null,
        failures: state.failures
    });

    return { start, stop, send, edit, answer, deleteMessage, status, check, username: () => username };
}

module.exports = { createClient };
