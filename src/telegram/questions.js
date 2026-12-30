'use strict';
// Guided input: the bot asks something and the next message from the same person is the answer.
const { userError } = require('../util');
const f = require('./format');
const { INVALID_SECRET } = require('./actions');

const TIMEOUT = 5 * 60 * 1000;
const MAX_OPEN = 50;

function createQuestions(ctx, actions) {
    const open = new Map();     // "chat:user" -> { kind, username, expires }
    const keyOf = c => `${c.chatId}:${c.userId}`;

    const account = username => {
        const acc = actions.find(username);
        if (!acc) throw userError('That account is no longer in the bot.');
        return acc;
    };
    const backTo = (route, text) => ({ buttons: [[f.button(text, route)], [f.button('🎛️ Dashboard', 'd')]] });
    const accountButton = username => backTo(`a:${f.shortId(username)}`, `👤 ${f.clip(username, 40)}`);
    const again = (kind, q, text) => ({ text, ask: [kind, q] });

    // secret: the answer is deleted from the chat, and never asked for in a group
    const KINDS = {
        games: {
            text: q => `➕ Which games for ${q.username}?\n\nSend one or more game IDs or store links:\n730 440\nhttps://store.steampowered.com/app/570`,
            async answer(c, q, text) {
                const ids = actions.parseGameIds(text);
                if (!ids) return again('games', q, '❌ I did not understand that. Send only game IDs (numbers) or store links.');
                return { text: await actions.addGames(c, account(q.username), ids), ...backTo(`g:${f.shortId(q.username)}:0`, '🎮 Games') };
            }
        },
        title: {
            text: q => `🏷️ Which title should ${q.username} show as the game being played? (64 characters at most)`,
            async answer(c, q, text) {
                const title = f.clip(text.replace(/\s+/g, ' '), 64);
                return { text: await actions.setTitle(c, [account(q.username)], title.toLowerCase() === 'off' ? null : title), ...accountButton(q.username) };
            }
        },
        code: {
            private: true,
            text: q => `🔐 Send the Steam Guard code of ${q.username}.`,
            async answer(c, q, text) {
                const reply = await actions.submitCode(account(q.username), text);
                return reply.startsWith('❌') ? again('code', q, reply) : { text: reply, ...accountButton(q.username) };
            }
        },
        password: {
            private: true, secret: true,
            text: q => `🔑 Send the new Steam password of ${q.username}.\n\nYour message is deleted right away.`,
            async answer(c, q, text) {
                return { text: await actions.setPassword(c, account(q.username).username, text), ...accountButton(q.username) };
            }
        },
        secret: {
            private: true, secret: true,
            text: q => `🔢 Send the shared secret of ${q.username} (the "shared_secret" field of the .maFile).\n\nYour message is deleted right away.`,
            async answer(c, q, text) {
                if (!actions.isValidSecret(text)) return again('secret', q, `❌ ${INVALID_SECRET}`);
                return { text: await actions.setSecret(c, account(q.username).username, text), ...accountButton(q.username) };
            }
        },
        newAccount: {
            secretNext: true,
            text: () => '➕ Send the Steam username of the new account (the login name, not the profile name).',
            async answer(c, q, text) {
                const problem = /\s/.test(text) ? 'A username has no spaces.' : actions.nameProblem(text);
                if (problem) return again('newAccount', q, `❌ ${problem}`);
                return again('newPassword', { username: text });
            }
        },
        newPassword: {
            private: true, secret: true,
            text: q => `🔑 Send the Steam password of ${q.username}.\n\nYour message is deleted right away.`,
            async answer(c, q, text) {
                const problem = actions.nameProblem(q.username);
                if (problem) throw userError(problem);
                return { text: await actions.addAccount(c, q.username, text), ...accountButton(q.username) };
            }
        }
    };

    function purge() {
        const now = Date.now();
        for (const [key, q] of open) if (now - q.expires > TIMEOUT) open.delete(key);
        while (open.size >= MAX_OPEN) open.delete(open.keys().next().value);
    }

    async function ask(c, kind, q, before = '') {
        const def = KINDS[kind];
        if (c.group && (def.secret || def.secretNext)) throw userError('🔒 Passwords and secrets only work in a private chat with the bot.');
        purge();
        open.set(keyOf(c), { ...q, kind, expires: Date.now() + (ctx.timers.questionTimeout || TIMEOUT) });
        await c.reply(`${before ? `${before}\n\n` : ''}${def.text(q)}\n\n/cancel to leave it as it is.`, { forceReply: true });
    }

    /** The question waiting for this person's next message, or null. */
    const pending = c => open.get(keyOf(c)) || null;
    const isPrivate = q => !!KINDS[q.kind].private;
    const isSecret = q => !!KINDS[q.kind].secret;
    const cancel = c => open.delete(keyOf(c));

    async function answer(c, q, text) {
        open.delete(keyOf(c));
        if (Date.now() > q.expires) {
            await c.reply('⌛ That question expired and nothing was changed. Press the button again.');
            return;
        }
        const { kind, expires, ...params } = q;
        const result = await KINDS[kind].answer(c, params, text.trim());
        if (result.ask) await ask(c, result.ask[0], result.ask[1], result.text);
        else await c.reply(result.text, { buttons: result.buttons });
    }

    return { ask, pending, isPrivate, isSecret, cancel, answer };
}

module.exports = { createQuestions };
