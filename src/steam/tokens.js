'use strict';
// Steam refresh tokens: with one saved, a restart needs neither the password nor a Steam Guard code.
const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('../store');

/**
 * True when steam-user will accept the token for a login. Checked before using it, because the
 * library throws inside a promise on a damaged one and the account would look "connecting" forever.
 * The expiry date is left to Steam: a Raspberry Pi has no clock of its own to judge it with.
 */
function isUsableToken(token) {
    if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return false;
    try {
        const data = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        return data.iss === 'steam' && !!data.sub && (data.aud || []).includes('client');
    } catch {
        return false;   // not a JWT: the file is damaged
    }
}

function createTokenStore(ctx) {
    const known = new Map();    // username -> last token seen, so that status screens don't read the SD card

    const fileOf = username => path.join(ctx.config.paths.tokens, `${username.replace(/[^a-zA-Z0-9._-]/g, '_')}.token`);

    function readFile(file) {
        let token;
        try {
            token = fs.readFileSync(file, 'utf8').trim();
        } catch (err) {
            if (err.code !== 'ENOENT') ctx.log.warn(`⚠️ Session file ${path.basename(file)}: ${err.message}`);
            return null;
        }
        if (isUsableToken(token)) return token;
        ctx.log.warn(`⚠️ Session file ${path.basename(file)} is damaged, ignored.`);
        return null;
    }

    function remember(username, token) {
        if (token && known.get(username) !== token) ctx.redact.add(token);
        known.set(username, token);
    }

    /** From the disk. If the file was damaged (power cut in the middle of a write) the backup is used. */
    function read(username) {
        const file = fileOf(username);
        const token = readFile(file) || readFile(`${file}.bak`);
        remember(username, token);
        return token;
    }

    return {
        fileOf,
        read,
        has: username => !!(known.has(username) ? known.get(username) : read(username)),

        /** Atomic, and the previous token stays in .bak. Returns false when nothing could be saved. */
        save(username, token) {
            if (!isUsableToken(token)) {
                ctx.log.warn(`⚠️ ${username}: Steam sent a session the bot can't use, not saved.`);
                return false;
            }
            if (ctx.discardState) return false;     // a backup was just restored over these files
            const file = fileOf(username);
            const previous = readFile(file);
            if (previous === token) { remember(username, token); return true; }
            try {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                // a damaged file must not replace a good backup
                writeFileAtomic(file, token, { backup: !!previous });
            } catch (err) {
                ctx.log.error(`⚠️ Error saving the session of ${username}: ${err.message}`);
                return false;
            }
            remember(username, token);
            return true;
        },

        remove(username) {
            const file = fileOf(username);
            for (const f of [file, `${file}.bak`, `${file}.tmp`]) {
                try {
                    fs.unlinkSync(f);
                } catch (err) {
                    if (err.code !== 'ENOENT') ctx.log.error(`⚠️ Session file ${path.basename(f)} not deleted: ${err.message}`);
                }
            }
            known.set(username, null);
        }
    };
}

module.exports = { createTokenStore, isUsableToken };
