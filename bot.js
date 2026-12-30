'use strict';
/* eslint-disable no-var */
// Starts the bot: checks the last update first (src/bootguard.js), then loads src/app.js.
// This file only uses old syntax, so that an unsupported Node.js can print a clear message.
var MIN_NODE = 18;
var EXIT_CONFIG = 78;       // systemd does not restart the bot on this code
var guard = null;
var ready = true;

function log(msg) {
    console.log('[' + new Date().toISOString() + '] ' + msg);
}

function describe(err) {
    return (err && (err.stack || err.message)) || String(err);
}

function isConfigError(err) {
    return !!(err && err.constructor && err.constructor.name === 'ConfigError');
}

function fail(err) {
    if (isConfigError(err)) {
        log('❌ ' + err.message);
        if (guard) guard.forgive();
        process.exit(EXIT_CONFIG);
    }
    log('💥 The bot could not start: ' + describe(err));
    if (guard) guard.crashed(err);
    process.exit(1);
}

try {
    guard = require('./src/bootguard');
} catch (err) {
    log('⚠️ Boot guard not available: ' + describe(err));
}

if (parseInt(process.versions.node, 10) < MIN_NODE) {
    ready = false;
    log('❌ Node.js ' + process.version + ' is too old: SteamBot needs version ' + MIN_NODE + ' or newer.');
    process.exitCode = guard && guard.unsupportedNode(__dirname, 'it needs a newer Node.js') ? 1 : EXIT_CONFIG;
} else if (guard && guard.begin(__dirname).exit) {
    ready = false;
    log('♻️ Restarting...');
    process.exitCode = 1;
}

if (ready) {
    try {
        var appModule = require('./src/app');
        var app = appModule.createApp({
            rootDir: __dirname,
            // every planned stop goes through here; a crash does not, or uses another code
            onExit: function (code) {
                if (guard && (code === 0 || code === EXIT_CONFIG)) guard.forgive();
                process.exit(code);
            }
        });
        // a full disk or a damaged library is not the fault of the version
        process.on('uncaughtException', function (err) { if (guard) guard.crashed(err); });
        appModule.installProcessHandlers(app);
        app.start().catch(fail);
    } catch (err) {
        fail(err);
    }
}
