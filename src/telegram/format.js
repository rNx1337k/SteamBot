'use strict';
// Texts, icons and small conversions shared by the commands and the menus. No state, no network.
const crypto = require('crypto');
const { duration, wellFormed } = require('../util');

const MESSAGE_MAX = 4000;       // Telegram's limit is 4096; the rest is a safety margin
const ALERT_MAX = 190;          // answerCallbackQuery accepts 200

const PERSONAS = Object.freeze(['online', 'away', 'busy', 'snooze', 'invisible', 'offline']);
const ALL_WORDS = Object.freeze(['all', 'todas', 'todos']);
const PRIORITIES = Object.freeze(['high', 'normal', 'low']);
const PRIORITY_ICONS = Object.freeze({ high: '⬆️', normal: '🎮', low: '⬇️' });
const LEVEL_ICONS = Object.freeze({ ok: '✅', info: '▫️', warn: '⚠️', error: '❌', bad: '❌' });

const STATES = Object.freeze({
    online: ['🟢', 'online'],
    'playing-elsewhere': ['⏸️', 'playing elsewhere'],
    'waiting-code': ['🔐', 'waiting for code'],
    'waiting-retry': ['⏳', 'waiting to retry'],
    connecting: ['🟡', 'connecting']
});
const stateIcon = s => (STATES[s.state] || STATES.connecting)[0];
const stateText = s => (STATES[s.state] || STATES.connecting).join(' ');

/** Largest cut point <= max that does not split an emoji (surrogate pair, variation selector or joined sequence). */
function safeCut(text, max) {
    if (text.length <= max) return text.length;
    let cut = max;
    const joins = i => /[\uDC00-\uDFFF\uFE0F\u200D]/.test(text[i]) || text[i - 1] === '\u200D';
    while (cut > max - 40 && cut > 1 && joins(cut)) cut--;
    // a run of joined characters longer than that is not a real emoji: only keep the pairs whole
    if (joins(cut)) cut = /[\uDC00-\uDFFF]/.test(text[max]) && /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
    return Math.max(cut, 1);
}

/** Cuts a text to one message (menus can only be a single message). */
function clip(text, max = MESSAGE_MAX) {
    const clean = wellFormed(text);
    return clean.length <= max ? clean : `${clean.slice(0, safeCut(clean, max - 1))}…`;
}

/** Splits by lines; a line longer than a whole message is split too, nothing is dropped. */
function splitMessage(text, max = MESSAGE_MAX) {
    const parts = [];
    let cur = null;
    const flush = () => {
        // Telegram refuses messages with only blank space
        if (cur !== null && cur.trim()) parts.push(cur);
        cur = null;
    };
    for (let line of wellFormed(text).split('\n')) {
        while (line.length > max) {
            flush();
            const cut = safeCut(line, max);
            cur = line.slice(0, cut);
            flush();
            line = line.slice(cut);
        }
        if (cur !== null && cur.length + 1 + line.length > max) flush();
        cur = cur === null ? line : `${cur}\n${line}`;
    }
    flush();
    return parts;
}

/** Short id for callback_data: the same after a restart, whatever the length of the name. */
const shortId = text => crypto.createHash('sha1').update(String(text).toLowerCase()).digest('base64url').slice(0, 8);

const isNumber = n => typeof n === 'number' && Number.isFinite(n);
const hours = minutes => (isNumber(minutes) ? `${(minutes / 60).toFixed(1)} h` : '—');
const gained = minutes => (isNumber(minutes) ? `+${(minutes / 60).toFixed(1)} h` : '—');
const pad = n => String(n).padStart(2, '0');
const clock = (t, seconds = false) => {
    const d = new Date(t);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}`;
};
/** "14:05" today, "03/11 14:05" on another day */
function when(t) {
    const d = new Date(t);
    const today = new Date().toDateString() === d.toDateString();
    return `${today ? '' : `${pad(d.getDate())}/${pad(d.getMonth() + 1)} `}${clock(t)}`;
}
const size = bytes => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** 850.4 -> "850 MB", 30548 -> "29.8 GB" */
const megabytes = mb => (Math.round(mb) >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/** ▁▂▃▄▅▆▇█ one bar per value */
function sparkline(values) {
    const top = Math.max(...values.map(v => v || 0), 0);
    return values.map(v => '▁▂▃▄▅▆▇█'[top ? Math.round(((v || 0) / top) * 7) : 0]).join('');
}

/** One page of a list, with the page number corrected when the list got shorter. */
function paginate(items, page, perPage) {
    const pages = Math.max(1, Math.ceil(items.length / perPage));
    const current = Math.min(Math.max(0, Math.floor(Number(page)) || 0), pages - 1);
    return { page: current, pages, items: items.slice(current * perPage, (current + 1) * perPage) };
}

const button = (text, data) => ({ text, data });
const rowsOf = (buttons, perRow) => {
    const rows = [];
    for (let i = 0; i < buttons.length; i += perRow) rows.push(buttons.slice(i, i + perRow));
    return rows;
};
/** ◀️ ▶️ buttons, only the ones that lead somewhere. `route(page)` returns the callback data. */
function pager({ page, pages }, route) {
    const row = [];
    if (page > 0) row.push(button('◀️ Previous', route(page - 1)));
    if (page < pages - 1) row.push(button('Next ▶️', route(page + 1)));
    return row.length ? [row] : [];
}

const HELP_LINES = [
    // [command, admin only, text]. The v1 texts are kept: the home dashboard shows them.
    ['/dashboard', false, '/dashboard - Control panel with buttons.'],
    ['/antiban', true, '/antiban - Toggle game rotation (accounts with more games than slots take turns).'],
    ['/start', true, '/start <username|all> - Start idling.'],
    ['/stop', true, '/stop <username|all> - Stop idling.'],
    ['/restart', true, '/restart <username|all> - Force a new login.'],
    ['/accounts', false, '/accounts - List of accounts with buttons.'],
    ['/account', false, '/account <username> - Everything about one account.'],
    ['/addaccount', true, '/addaccount <username> <password> [shared_secret] - Add an account.'],
    ['/removeaccount', true, '/removeaccount <username> confirm - Remove an account.'],
    ['/setpassword', true, '/setpassword <username> <password> - Change the saved password.'],
    ['/games', false, '/games [username] - Games of an account, with buttons.'],
    ['/addgame', true, '/addgame <username> <game_id> [game_id...] - Add games.'],
    ['/removegame', true, '/removegame <username> <game_id> [game_id...] - Remove games.'],
    ['/fillgames', true, '/fillgames <username|all> - Fill every free slot (up to 32 games) with owned and free-to-play games.'],
    ['/priority', true, '/priority <username> <game_id> <high|normal|low> - Which games get a slot first.'],
    ['/rotation', true, '/rotation <on|off> or <username|all> <hours|off|global> - Games take turns.'],
    ['/listgames', false, '/listgames - List the games on every account.'],
    ['/hours', false, '/hours [username|all] - Total hours on each game.'],
    ['/statistics', false, '/statistics [username] - Hours today, this week and this month.'],
    ['/status', false, '/status - Bot and account status.'],
    ['/health', false, '/health - Check of the bot, the accounts and the Pi.'],
    ['/logs', true, '/logs [errors|username] - Latest log lines.'],
    ['/events', false, '/events [username] - What happened lately.'],
    ['/alerts', false, '/alerts - Problems right now and which alerts are on.'],
    ['/settings', false, '/settings [key value] - Options of the bot.'],
    ['/backup', true, '/backup [create|list|verify|restore|delete] - Encrypted backups.'],
    ['/code', true, '/code <username> <code> - Send a Steam Guard code.'],
    ['/secret', true, '/secret <username> <shared_secret|off> - Automatic Steam Guard codes.'],
    ['/persona', true, '/persona <username|all> <online|away|busy|snooze|invisible|offline> - Profile status.'],
    ['/title', true, '/title <username|all> <text|off> - Custom "playing: text" title.'],
    ['/kick', true, '/kick <username|all> - Toggle kicking other game sessions.'],
    ['/update', true, '/update - Update the bot from GitHub.'],
    ['/help', false, '/help - Show this list.']
];
const helpText = admin => `💡 Available commands:\n${HELP_LINES.filter(l => admin || !l[1]).map(l => l[2]).join('\n')}`;

// Menu Telegram shows when typing "/": [command, admin only, description]
const BOT_COMMANDS = [
    ['dashboard', false, 'Control panel with buttons'],
    ['status', false, 'Bot and account status'],
    ['accounts', false, 'Accounts: start, stop, games, settings'],
    ['hours', false, 'Total hours on each game'],
    ['statistics', false, 'Hours today, this week and this month'],
    ['listgames', false, 'List the games on every account'],
    ['start', true, 'Start idling: /start <account|all>'],
    ['stop', true, 'Stop idling: /stop <account|all>'],
    ['restart', true, 'Force a new login: /restart <account|all>'],
    ['addaccount', true, 'Add an account: /addaccount <account> <password> [secret]'],
    ['addgame', true, 'Add games: /addgame <account> <id...>'],
    ['fillgames', true, 'Fill all 32 game slots: /fillgames <account|all>'],
    ['code', true, 'Steam Guard code: /code <account> <code>'],
    ['health', false, 'Check of the bot, the accounts and the Pi'],
    ['alerts', false, 'Problems right now and alert options'],
    ['logs', true, 'Latest log lines: /logs [errors|account]'],
    ['settings', false, 'Options of the bot'],
    ['backup', true, 'Encrypted backups'],
    ['update', true, 'Update the bot from GitHub'],
    ['help', false, 'List all commands']
];
const botCommands = admin => BOT_COMMANDS.filter(c => admin || !c[1]).map(([command, , description]) => ({ command, description }));

module.exports = {
    ALERT_MAX, PERSONAS, ALL_WORDS, PRIORITIES, PRIORITY_ICONS, LEVEL_ICONS,
    stateIcon, stateText, clip, splitMessage, shortId, hours, gained, clock, when, size, megabytes, sparkline,
    paginate, button, rowsOf, pager, helpText, botCommands
};
