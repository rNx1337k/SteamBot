'use strict';
// Telegram service: puts the pieces together. The rest of the bot only uses what is returned here.
const { createClient } = require('./client');
const { createActions } = require('./actions');
const { createMenus, links } = require('./menus');
const { createCommands } = require('./commands');
const { createQuestions } = require('./questions');
const { createRouter } = require('./router');

function createTelegram(ctx) {
    let router = null;
    const client = createClient(ctx, {
        onMessage: msg => router.handleMessage(msg),
        onCallback: query => router.handleCallback(query)
    });
    const actions = createActions(ctx);
    const menus = createMenus(ctx, actions);
    const commands = createCommands(ctx, actions, menus);
    const questions = createQuestions(ctx, actions);
    router = createRouter(ctx, { client, actions, menus, commands, questions });

    return {
        start: client.start,
        stop: client.stop,
        send: client.send,          // (chatId, text, { buttons: [[{ text, data }]] })
        edit: client.edit,
        status: client.status,
        handleMessage: router.handleMessage,
        handleCallback: router.handleCallback,
        links                       // callback data for the buttons of an alert, e.g. links.account('acc1')
    };
}

module.exports = { createTelegram };
