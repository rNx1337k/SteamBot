'use strict';
// Decides who may do what, and takes every message and button press to its handler.
const crypto = require('crypto');
const { userError } = require('../util');

const CONFIRM_TIMEOUT = 2 * 60 * 1000;
const MAX_CONFIRMATIONS = 50;
const MASK = '••••';
const MAX_REFUSED = 1000;
const SLOW = 1500;              // Telegram shows a spinner on the button until it gets an answer

function createRouter(ctx, { client, actions, menus, commands, questions }) {
    const refused = new Map();          // unauthorized chat -> last time it got an answer
    const confirmations = new Map();    // one-time code -> { chatId, userId, expires, run }
    const running = new Set();          // buttons being handled right now
    const turns = new Map();            // "chat:message" -> number of the last press being handled

    /** The chat or the person has to be in .env. A group in .env gives its role to everybody in it. */
    function roleOf(chatId, userId) {
        const { admins, viewers } = ctx.config;
        if (admins.includes(chatId) || admins.includes(userId)) return 'admin';
        return viewers.includes(chatId) || viewers.includes(userId) ? 'viewer' : null;
    }

    /** True at most once per hour and chat: a stranger flooding the bot must not use up its message limit. */
    function shouldRefuse(chatId, userId) {
        const now = Date.now();
        if (now - (refused.get(chatId) || 0) < ctx.timers.refuseCooldown) return false;
        if (refused.size >= MAX_REFUSED) refused.delete(refused.keys().next().value);
        refused.delete(chatId);
        refused.set(chatId, now);
        ctx.log.warn(`⛔ Telegram user ${userId} (chat ${chatId}) tried to use the bot without permission.`);
        return true;
    }

    function createContext({ chat, from, local = false }, role) {
        const c = {
            chatId: chat.id,
            userId: from ? from.id : chat.id,
            role,
            admin: role === 'admin',
            group: chat.type ? chat.type !== 'private' : chat.id < 0,
            local,
            reply: (text, options) => client.send(chat.id, text, options)
        };
        c.ask = (kind, params) => questions.ask(c, kind, params);
        c.confirm = run => {
            const now = Date.now();
            for (const [code, item] of confirmations) if (now > item.expires) confirmations.delete(code);
            while (confirmations.size >= MAX_CONFIRMATIONS) confirmations.delete(confirmations.keys().next().value);
            const code = crypto.randomBytes(9).toString('base64url');
            confirmations.set(code, { chatId: c.chatId, userId: c.userId, expires: now + (ctx.timers.confirmTimeout || CONFIRM_TIMEOUT), run });
            return code;
        };
        return c;
    }

    // ---------- Messages ----------
    async function deleteSecretMessage(c, msg) {
        // right away, so the password doesn't stay in the chat history
        if (await client.deleteMessage(c.chatId, msg.message_id)) return;
        await c.reply('⚠️ I could not delete your message. Delete it yourself: it contains a password or a secret.');
    }

    async function runCommand(c, msg, name, command, text) {
        // secrets never travel through the home dashboard
        if (command.secret && c.local) {
            await c.reply(`🔒 ${name} only works from Telegram, because it carries a password or a secret.`);
            return;
        }
        // before anything that can fail
        const deleting = command.secret ? deleteSecretMessage(c, msg) : null;
        try {
            if (command.secret && c.group) await c.reply(`🔒 ${name} only works in a private chat with the bot. If you sent a real password here, change it.`);
            else if (command.admin && !c.admin) await c.reply('🔒 You have read-only access. Send /help to see what you can use.');
            else await command.run(c, text.split(/\s+/).slice(1), text);
        } catch (err) {
            await c.reply(`❌ ${actions.errorText(err, name)}`);
        }
        await deleting;
    }

    async function handleAnswer(c, msg, question, text) {
        const deleting = questions.isSecret(question) ? deleteSecretMessage(c, msg) : null;
        try {
            await questions.answer(c, question, text);
        } catch (err) {
            await c.reply(`❌ ${actions.errorText(err, `answer (${question.kind})`)}`);
        }
        await deleting;
    }

    /**
     * What the chat log keeps. Only understood text is kept as it is: "/addacount name password"
     * or a password sent after its question expired must not stay readable in data/chat.json.
     */
    function chatText({ text, first, name, command, question }) {
        if (question) return questions.isPrivate(question) ? MASK : text;
        if (command || name === '/cancel') return text;
        if (!name) return MASK;
        return text === first ? first : `${first} ${MASK}`;
    }

    async function route(msg) {
        if (!msg || typeof msg.text !== 'string' || !msg.chat || !msg.text.trim()) return;
        const text = msg.text.trim();
        const chatId = msg.chat.id;
        const userId = msg.from && msg.from.id;
        const [first] = text.split(/\s+/);
        const [, name, mention] = /^(\/[^@\s]*)(?:@(\w+))?$/.exec(first.toLowerCase()) || [];
        // in a group, "/stop@another_bot" is not for us
        if (mention && client.username() && mention !== client.username().toLowerCase()) return;

        const role = roleOf(chatId, userId);
        const c = createContext(msg, role);
        if (!role) {
            if ((!c.group || name) && shouldRefuse(chatId, userId)) await c.reply('⛔ You are not allowed to control this bot.');
            return;
        }

        const command = name ? commands.get(name) : null;
        const question = questions.pending(c);
        // a password can start with "/": only a real command leaves the question
        const isAnswer = question && !command && name !== '/cancel' && !(name && !questions.isSecret(question));
        if (ctx.chat && (chatId === ctx.config.admins[0] || msg.local)) {
            ctx.chat.log('me', chatText({ text, first, name, command, question: isAnswer ? question : null }), msg.local ? 'local' : 'telegram');
        }
        if (isAnswer) { await handleAnswer(c, msg, question, text); return; }
        if (question) questions.cancel(c);

        if (command) await runCommand(c, msg, name, command, text);
        else if (name === '/cancel') await c.reply(question ? '✅ Cancelled, nothing was changed.' : 'ℹ️ There is nothing to cancel.');
        // people talking in a group are not talking to the bot
        else if (name || !c.group) await c.reply('❓ Unknown command. Send /help to see all commands.');
    }

    /** Never rejects: the error is logged and the user gets a short message. */
    async function handleMessage(msg) {
        try {
            await route(msg);
        } catch (err) {
            ctx.log.error(`❌ Error handling command: ${err.stack || err.message}`);
        }
    }

    // ---------- Buttons ----------
    function takeConfirmation(c, code) {
        const item = confirmations.get(code);
        if (item && (item.chatId !== c.chatId || item.userId !== c.userId)) throw userError('Only the person who asked for this can confirm it.');
        confirmations.delete(code);
        if (!item || Date.now() > item.expires) {
            throw Object.assign(userError('This confirmation expired or was already used. Nothing was done now.'), { back: 'd' });
        }
        return item.run;
    }

    function openRoute(c, data) {
        if (!data.startsWith('y:')) return menus.open(c, data);
        if (!c.admin) throw userError('🔒 You have read-only access.');
        return takeConfirmation(c, data.slice(2))();
    }

    async function press(query, c, data) {
        const messageId = query.message.message_id;
        const place = `${c.chatId}:${messageId}`;
        const id = `${place}:${data}`;
        if (running.has(id)) { await client.answer(query.id, '⏳ Still working on it…'); return; }
        running.add(id);
        const turn = (turns.get(place) || 0) + 1;
        turns.set(place, turn);

        let answered = false;
        const answer = (text, alert) => { answered = true; return client.answer(query.id, text, alert); };
        const slow = setTimeout(() => answer('⏳ Working…'), SLOW);
        // another button of the same message was pressed meanwhile: its screen wins
        const show = async screen => {
            if (screen && screen.text && turns.get(place) === turn) await client.edit(c.chatId, messageId, screen.text, { buttons: screen.buttons });
        };
        try {
            const screen = await openRoute(c, data);
            clearTimeout(slow);
            await Promise.all([answered ? null : answer((screen && screen.toast) || ''), show(screen)]);
        } catch (err) {
            clearTimeout(slow);
            const text = actions.errorText(err, `button ${data.split(':')[0]}`);
            // a query can be answered only once: when "Working…" was shown the error needs a message
            await (answered ? c.reply(`❌ ${text}`) : answer(text, true));
            if (err.back) await show(await menus.open(c, err.back));
        } finally {
            clearTimeout(slow);
            running.delete(id);
            if (turns.get(place) === turn) turns.delete(place);
        }
    }

    /** Never rejects. Every press gets an answer, even the ones that are refused. */
    async function handleCallback(query) {
        try {
            const chat = query.message && query.message.chat;
            const userId = query.from && query.from.id;
            const role = roleOf(chat ? chat.id : userId, userId);
            if (!role) {
                shouldRefuse(chat ? chat.id : userId, userId);
                await client.answer(query.id, '⛔ You are not allowed to control this bot.', true);
                return;
            }
            if (!chat || typeof query.data !== 'string') {
                await client.answer(query.id, 'This button no longer works. Send /dashboard for a new one.', true);
                return;
            }
            await press(query, createContext({ chat, from: query.from }, role), query.data);
        } catch (err) {
            ctx.log.error(`❌ Error handling button: ${err.stack || err.message}`);
        }
    }

    return { handleMessage, handleCallback };
}

module.exports = { createRouter };
