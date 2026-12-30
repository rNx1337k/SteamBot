'use strict';
// A local HTTP server that behaves like api.telegram.org, for the REAL node-telegram-bot-api.
//
//   const tg = await createFakeTelegram();
//   createApp({ deps: { TelegramBot: tg.TelegramBot, ... } })
//   tg.message('/status');  tg.click(message, '🔄 Refresh');  tg.fail('drop', 502, 429);
const http = require('http');
const RealTelegramBot = require('node-telegram-bot-api');

async function createFakeTelegram() {
    let updateId = 1;
    let messageId = 1000;
    let updates = [];
    let waiting = null;             // long poll in progress
    const failures = [];
    const tg = {
        messages: [],               // accepted messages: { id, chat, text, buttons, edits, deleted, at }
        calls: [],                  // { method, params, status } for every request except getUpdates
        answers: [],                // answerCallbackQuery
        deleted: [],                // { chat, id }
        commands: null,             // last setMyCommands
        problems: [],               // requests the real Telegram would refuse
        down: false,                // true: every connection is dropped, polling included
        blockedChats: new Set(),    // chats that blocked the bot: 403
        polls: 0
    };

    const flushPoll = () => {
        if (!waiting) return;
        const { answer, timer } = waiting;
        waiting = null;
        clearTimeout(timer);
        answer(200, { ok: true, result: updates.splice(0) });
    };
    const push = update => {
        updates.push({ update_id: updateId++, ...update });
        flushPoll();
    };

    const user = id => ({ id, is_bot: false, first_name: `user${id}` });
    const publicMessage = m => ({
        message_id: m.id, date: Math.floor(m.at / 1000), text: m.text,
        chat: { id: m.chat, type: m.chat < 0 ? 'group' : 'private' }, from: { id: 999, is_bot: true, first_name: 'bot' }
    });

    function parseKeyboard(params) {
        if (!params.reply_markup) return [];
        const rows = JSON.parse(params.reply_markup).inline_keyboard || [];
        for (const b of rows.flat()) {
            if (!b.text) return `button without text: ${JSON.stringify(b)}`;
            if (b.url) continue;
            const size = Buffer.byteLength(b.callback_data || '');
            if (size < 1 || size > 64) return `BUTTON_DATA_INVALID (${size} bytes): ${JSON.stringify(b)}`;
        }
        return rows.map(row => row.map(b => ({ text: b.text, data: b.callback_data })));
    }

    function handle(method, params, answer) {
        const bad = description => {
            tg.problems.push(`${method}: ${description}`);
            answer(400, { ok: false, error_code: 400, description: `Bad Request: ${description}` });
        };
        const checked = () => {
            if (!params.text || !params.text.trim()) { bad('message text is empty'); return null; }
            if (params.text.length > 4096) { bad('message is too long'); return null; }
            const buttons = parseKeyboard(params);
            if (typeof buttons === 'string') { bad(buttons); return null; }
            return buttons;
        };
        const find = () => tg.messages.find(m => m.chat === Number(params.chat_id) && m.id === Number(params.message_id));

        switch (method) {
            case 'sendMessage': {
                const buttons = checked();
                if (!buttons) return undefined;
                const m = { id: messageId++, chat: Number(params.chat_id), text: params.text, buttons, edits: 0, deleted: false, at: Date.now() };
                tg.messages.push(m);
                return answer(200, { ok: true, result: publicMessage(m) });
            }
            case 'editMessageText':
            case 'editMessageReplyMarkup': {
                const m = find();
                if (!m || m.deleted) return bad('message to edit not found');
                if (method === 'editMessageReplyMarkup') params.text = m.text;
                const buttons = checked();
                if (!buttons) return undefined;
                if (m.text === params.text && JSON.stringify(m.buttons) === JSON.stringify(buttons)) {
                    // normal when a "refresh" changes nothing: the bot must expect it
                    return answer(400, { ok: false, error_code: 400, description: 'Bad Request: message is not modified' });
                }
                Object.assign(m, { text: params.text, buttons, at: Date.now() });
                m.edits++;
                return answer(200, { ok: true, result: publicMessage(m) });
            }
            case 'deleteMessage': {
                tg.deleted.push({ chat: Number(params.chat_id), id: Number(params.message_id) });
                const m = find();
                if (m) m.deleted = true;
                return answer(200, { ok: true, result: true });
            }
            case 'answerCallbackQuery':
                tg.answers.push({ id: params.callback_query_id, text: params.text || '', alert: params.show_alert === 'true' });
                return answer(200, { ok: true, result: true });
            case 'setMyCommands':
                tg.commands = JSON.parse(params.commands);
                return answer(200, { ok: true, result: true });
            case 'getMe':
                return answer(200, { ok: true, result: { id: 999, is_bot: true, first_name: 'bot', username: 'test_bot' } });
            default:
                return answer(200, { ok: true, result: true });
        }
    }

    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', d => { body += d; }).on('end', () => {
            const url = new URL(req.url, 'http://localhost');
            const method = url.pathname.split('/').pop();
            const params = Object.fromEntries([...url.searchParams, ...new URLSearchParams(body)]);
            const answer = (status, data) => {
                if (res.writableEnded || res.destroyed) return;
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(data));
            };
            if (tg.down) { req.socket.destroy(); return; }
            if (method === 'getUpdates') {
                tg.polls++;
                flushPoll();
                waiting = { answer, timer: setTimeout(flushPoll, 100) };
                if (updates.length) flushPoll();
                return;
            }
            const call = { method, params, status: 0, at: Date.now() };
            tg.calls.push(call);
            const record = (status, data) => { call.status = status; answer(status, data); };
            const failure = method === 'sendMessage' && failures.length ? failures.shift() : null;
            if (failure === 'drop') { call.status = 'drop'; req.socket.destroy(); return; }
            const status = failure || (tg.blockedChats.has(Number(params.chat_id)) ? 403 : 0);
            if (status) {
                record(status, { ok: false, error_code: status, description: 'test', parameters: status === 429 ? { retry_after: 0 } : undefined });
                return;
            }
            handle(method, params, record);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    tg.url = `http://127.0.0.1:${server.address().port}`;

    /** How the next sendMessage calls fail: an HTTP status or 'drop' (connection closed). */
    tg.fail = (...list) => { failures.push(...list); };

    /** Someone writes to the bot. In a group, give a negative chat id. */
    tg.message = (text, { from = 1, chat = from, id = messageId++ } = {}) => {
        push({ message: { message_id: id, date: Math.floor(Date.now() / 1000), text, chat: { id: chat, type: chat < 0 ? 'group' : 'private' }, from: user(from) } });
        return id;
    };

    /**
     * Someone presses a button, given by its data or its label (or part of it).
     * raw: send the data as it is, even when the message has no such button (a forged request).
     */
    tg.click = (message, button, { from = 1, raw = false } = {}) => {
        const all = message.buttons.flat();
        const match = raw ? null : all.find(b => b.data === button) || all.find(b => b.text === button) || all.find(b => b.text.includes(button));
        const id = `cb${updateId}`;
        push({ callback_query: { id, from: user(from), message: publicMessage(message), chat_instance: '1', data: match ? match.data : button } });
        return id;
    };

    tg.TelegramBot = class extends RealTelegramBot {
        constructor(token, options = {}) {
            const polling = options.polling && typeof options.polling === 'object' ? options.polling : {};
            super(token, {
                ...options,
                polling: options.polling ? { ...polling, interval: 5, params: { ...polling.params, timeout: 0 } } : options.polling,
                baseApiUrl: tg.url
            });
        }
    };
    /** Texts accepted for a chat, oldest first. */
    tg.texts = (chat = 1) => tg.messages.filter(m => m.chat === chat).map(m => m.text);
    tg.last = (chat = 1) => tg.messages.filter(m => m.chat === chat).pop() || null;
    tg.clear = () => { tg.messages.length = 0; tg.calls.length = 0; tg.answers.length = 0; tg.deleted.length = 0; };
    tg.close = () => new Promise(resolve => {
        if (waiting) { clearTimeout(waiting.timer); waiting = null; }
        updates = [];
        server.close(resolve);
        if (server.closeAllConnections) server.closeAllConnections();
    });
    return tg;
}

module.exports = { createFakeTelegram };
