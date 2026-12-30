'use strict';
// Keeps passwords, tokens and codes out of the log, the events and the dashboard chat.
// Two layers: the exact secrets the bot knows, plus patterns for the ones it doesn't.

const MASK = '••••';
const MIN_LENGTH = 4;       // hiding shorter values would damage normal text
const MAX_RETIRED = 50;
const SHORT = 8;            // below this, only whole words: "game" as a password must not break "/listgames"

const SECRET_COMMANDS = 'addaccount|secret|setpassword|code';
// a whole message that is a command: everything after the account name is hidden
const COMMAND_MESSAGE = new RegExp(`^(\\s*/(${SECRET_COMMANDS})(?:@\\w+)?\\s+)(\\S+)(\\s+)([\\s\\S]+)$`, 'i');
// a command quoted inside a line. Help texts ("/code <username> <code>") stay readable.
const COMMAND_INSIDE = new RegExp(`(/(${SECRET_COMMANDS})(?:@\\w+)?[ \\t]+[\\w.-]+[ \\t]+)([^\\s<\\[(]\\S*)((?:[ \\t]+[^\\s<\\[(]\\S*)?)`, 'gi');

const PATTERNS = [
    /(?<!\d)\d{6,12}:[\w-]{30,}/g,                              // Telegram bot token, also inside api.telegram.org/bot... URLs
    /(?<![\w-])eyJ[\w-]{10,}(?:\.[\w-]*){0,2}/g,                // JWT: Steam refresh and access tokens, even cut short
    /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{27}=(?![A-Za-z0-9+/=])/g  // Steam shared/identity secret: 20 bytes in base64
];

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The ways a secret can show up in a text: as it is, in a URL and in JSON. */
function variants(secret) {
    const list = [secret, JSON.stringify(secret).slice(1, -1)];
    try { list.push(encodeURIComponent(secret)); } catch { /* half an emoji: it can't be in a URL either */ }
    return [...new Set(list)];
}

function maskCommands(text) {
    const whole = COMMAND_MESSAGE.exec(text);
    if (whole) {
        const [, start, command, account, space, rest] = whole;
        const name = command.toLowerCase();
        if (/^[<[(-]/.test(account)) return text;                                   // help text, not a real command
        if (name === 'secret' && rest.trim().toLowerCase() === 'off') return text;
        const hidden = name === 'addaccount' ? rest.trim().split(/\s+/).map(() => MASK).join(' ') : MASK;
        return start + account + space + hidden;
    }
    return text.replace(COMMAND_INSIDE, (match, start, command, first, second) => {
        if (/^off\b/i.test(first) && command.toLowerCase() === 'secret') return match;
        return start + MASK + (command.toLowerCase() === 'addaccount' && second ? ` ${MASK}` : second);
    });
}

function createRedactor() {
    const known = new Map();    // secret -> times added: two accounts can share a password
    // Not in use any more, but still hidden until the next start: a late error can carry the
    // password that was just changed, and an old password is still worth hiding
    const retired = new Set();
    let matcher = null;         // one expression for all of them, rebuilt after a change

    function build() {
        const parts = [];
        for (const secret of new Set([...known.keys(), ...retired])) {
            for (const text of variants(secret)) {
                const escaped = escapeRegExp(text);
                parts.push([text.length, secret.length < SHORT ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])` : escaped]);
            }
        }
        // longest first: a password contained in another one must not leave half of it visible
        parts.sort((a, b) => b[0] - a[0]);
        return parts.length ? new RegExp(parts.map(p => p[1]).join('|'), 'g') : null;
    }

    const usable = secret => typeof secret === 'string' && secret.length >= MIN_LENGTH;

    return {
        add(secret) {
            if (!usable(secret)) return;
            known.set(secret, (known.get(secret) || 0) + 1);
            matcher = undefined;
        },
        remove(secret) {
            if (!known.has(secret)) return;
            const times = known.get(secret) - 1;
            if (times > 0) { known.set(secret, times); return; }
            known.delete(secret);
            retired.delete(secret);     // to the end of the list
            retired.add(secret);
            if (retired.size > MAX_RETIRED) retired.delete(retired.values().next().value);
            matcher = undefined;
        },
        clean(value) {
            let text = String(value);
            if (matcher === undefined) matcher = build();
            if (matcher) text = text.replace(matcher, MASK);
            for (const pattern of PATTERNS) text = text.replace(pattern, MASK);
            return text.includes('/') ? maskCommands(text) : text;
        }
    };
}

module.exports = { createRedactor, MASK };
