'use strict';
// The screens behind the buttons. A route is `key:param:param` inside callback_data (64 bytes at most),
// so accounts and backups travel as a short hash of their name, which still works after a restart.
//
// Handlers get (c, ...params) and return { text, buttons, toast?, alert? }: the screen to show in
// the same message. Without `text` only the toast is shown.
const { duration, userError } = require('../util');
const f = require('./format');

const { button, rowsOf, pager, shortId } = f;
const ACCOUNTS_PER_PAGE = 8;
const GAMES_PER_PAGE = 10;
const EVENTS_PER_PAGE = 10;
const LOGS_PER_PAGE = 12;
const ROTATION_HOURS = [1, 2, 4, 8, 12, 24];
const LINE_MAX = 280;

/** The button points to something that is gone: tell the user and show a screen that works. */
const stale = (message, back) => Object.assign(userError(message), { back });

/** Buttons other services can attach to ctx.notify(). */
const links = {
    dashboard: () => 'd',
    account: name => `a:${shortId(name)}`,
    enterCode: name => `c:${shortId(name)}`,
    health: () => 'h',
    alerts: () => 'n'
};

function createMenus(ctx, actions) {
    const { snapshots, audit } = actions;

    // ---------- Finding things ----------
    function findAccount(id) {
        const acc = ctx.accounts.list().find(a => shortId(a.username) === id);
        if (!acc) throw stale('That account is no longer in the bot.', 'al:0');
        return acc;
    }
    function findBackup(id) {
        const found = ctx.backup.list().find(b => shortId(b.name) === id);
        if (!found) throw stale('That backup no longer exists.', 'b');
        return found;
    }
    const need = (value, allowed) => {
        // callback_data can be forged by a modified client
        if (!allowed.includes(value)) throw userError('This button is not valid. Send /dashboard for a new one.');
        return value;
    };
    const gameId = value => {
        const id = Number(value);
        if (!Number.isInteger(id) || id <= 0) throw userError('This button is not valid. Send /dashboard for a new one.');
        return id;
    };
    const adminRows = (c, rows) => (c.admin ? rows : []);

    /** Yes/no screen. `run` happens at most once, only for the person who asked. */
    function confirmation(c, { text, yes, back, run }) {
        return {
            text,
            buttons: [[button(yes, `y:${c.confirm(run)}`)], [button('✖️ Cancel', back)]]
        };
    }

    // ---------- Dashboard ----------
    async function dashboard(c) {
        const all = snapshots();
        const online = all.filter(s => s.connected).length;
        const idling = all.filter(s => s.connected && s.idling && s.playing.length).length;
        const total = await ctx.stats.global();
        const problems = actions.problemLines(5);
        const text = [
            `🎛️ SteamBot ${ctx.config.version}`, '',
            all.length ? `${online === all.length ? '🟢' : online ? '🟡' : '🔴'} ${online} of ${all.length} accounts online` : '👤 No accounts yet',
            `🎮 ${idling} idling, ${all.reduce((n, s) => n + s.playing.length, 0)} games running`,
            `⏱️ Today ${f.gained(total.today)} · 7 days ${f.gained(total.last7)}`,
            `💾 RAM ${f.megabytes(process.memoryUsage().rss / 1048576)} · up ${duration(process.uptime() * 1000)}`,
            ...(problems.length ? ['', '🩺 Needs attention:', ...problems] : all.length ? ['', '✅ Everything is working'] : []),
            '', `🕒 ${f.clock(Date.now(), true)}`
        ].join('\n');
        return {
            text,
            buttons: [
                [button('👥 Accounts', 'al:0'), button('📊 Statistics', 'S')],
                [button('🩺 Health', 'h'), button('🔔 Alerts', 'n')],
                [button('📜 Events', 'e:0'), ...(c.admin ? [button('🧾 Logs', 'l:0')] : [])],
                [button('⚙️ Settings', 's'), ...(c.admin ? [button('💾 Backups', 'b')] : [])],
                ...adminRows(c, !all.length ? [[button('➕ Add account', 'na')]] : [[button('▶️ Start all', 'sa'), button('⏹️ Stop all', 'so')]]),
                [...(c.admin ? [button('🆕 Update', 'u')] : []), button('❓ Help', '?'), button('🔄 Refresh', 'd')]
            ]
        };
    }

    const help = c => ({ text: f.helpText(c.admin), buttons: [[button('🎛️ Dashboard', 'd')]] });

    async function startAll(c) {
        const list = ctx.accounts.list();
        if (!list.length) return { toast: 'There are no accounts yet.' };
        await ctx.accounts.startIdling(list);
        audit(c, 'Start idling: all accounts');
        return { ...await dashboard(c), toast: `🚀 Idling started on ${list.length} account(s)` };
    }

    const stopAll = c => confirmation(c, {
        text: '⏹️ Stop idling on every account?\n\nThey stay logged in, but no hours are gained until you start them again.',
        yes: '⏹️ Yes, stop all', back: 'd',
        run: async () => {
            await ctx.accounts.stopIdling(ctx.accounts.list());
            audit(c, 'Stop idling: all accounts');
            return { ...await dashboard(c), toast: '🛑 Idling stopped on every account' };
        }
    });

    // ---------- Accounts ----------
    function accounts(c, page) {
        const all = snapshots();
        const view = f.paginate(all, page, ACCOUNTS_PER_PAGE);
        return {
            text: all.length
                ? `👥 Accounts (${all.length})${view.pages > 1 ? ` · page ${view.page + 1} of ${view.pages}` : ''}\n\n${view.items.map(s =>
                    `${f.stateText(s)} · ${s.username}\n    ${s.idling ? `🎮 ${s.playing.length} of ${s.games.length} games` : '⏹️ idling off'}`).join('\n')}`
                : `👥 No accounts yet.${c.admin ? '\n\nAdd the first one with the button below.' : ''}`,
            buttons: [
                ...rowsOf(view.items.map(s => button(`${f.stateIcon(s)} ${f.clip(s.username, 30)}`, `a:${shortId(s.username)}`)), 2),
                ...pager(view, p => `al:${p}`),
                ...adminRows(c, [[button('➕ Add account', 'na'), ...(all.length ? [button('🔁 Restart all', 'ra')] : [])]]),
                [button('⬅️ Dashboard', 'd'), button('🔄 Refresh', `al:${view.page}`)]
            ]
        };
    }

    const restartAll = c => confirmation(c, {
        text: '🔁 Log in again on every account?\n\nThey log in one after the other. Doing this often can make Steam refuse logins for a while.',
        yes: '🔁 Yes, restart all', back: 'al:0',
        run: async () => {
            await ctx.accounts.restart(ctx.accounts.list());
            audit(c, 'New login: all accounts');
            return { ...accounts(c, 0), toast: '🔁 Restarting the logins' };
        }
    });

    async function account(c, id) {
        const acc = findAccount(id);
        const s = acc.snapshot();
        const stats = await ctx.stats.forAccount(s.username) || {};
        const now = Date.now();
        const connection = s.connected
            ? s.connectedSince ? `🔌 Connected for ${duration(now - s.connectedSince)}` : null
            : `🔌 Offline${s.offlineSince ? ` for ${duration(now - s.offlineSince)}` : ''}${s.retryAt > now ? `, next try in ${duration(s.retryAt - now + 59999)}` : ''}`;
        const lines = [
            `👤 ${s.username}`,
            `${f.stateText(s)} · idling ${s.idling ? 'on' : 'off'}`, '',
            `🎮 ${s.playing.length} of ${s.games.length} games running${s.waiting.length ? `, ${s.waiting.length} waiting` : ''}`,
            `🔁 Rotation: ${rotationText(s)}`,
            `⏱️ Total ${f.hours(stats.total)} · today ${f.gained(stats.today)} · 7 days ${f.gained(stats.last7)}`,
            connection,
            `${s.hasSession ? '🔑 Session saved' : '⚠️ No saved session'} · ${s.hasSecret ? '2FA automatic' : '2FA by hand'}${s.hasPassword ? '' : ' · no password saved'}`,
            `🎭 Profile: ${s.persona || 'online'}${s.customTitle ? ` · title "${s.customTitle}"` : ''}`
        ].filter(line => line !== null);
        if (s.lastError) lines.push(`❌ Last error (${f.when(s.lastError.at)}): ${ctx.redact.clean(s.lastError.message)}`);
        for (const p of s.problems || []) lines.push('', `${f.LEVEL_ICONS[p.level] || '⚠️'} ${p.text}`, ...(p.hint ? [`    ↳ ${p.hint}`] : []));
        return {
            text: lines.join('\n'),
            buttons: [
                ...adminRows(c, [
                    ...(s.guard ? [[button('🔐 Enter the Steam Guard code', `c:${id}`)]] : []),
                    [s.idling ? button('⏹️ Stop', `as:${id}:0`) : button('▶️ Start', `as:${id}:1`), button('🔁 Restart', `ar:${id}`)]
                ]),
                [button('🎮 Games', `g:${id}:0`), button('⏱️ Hours', `ah:${id}`)],
                [button('📜 Events', `e:0:${id}`), ...(c.admin ? [button('⚙️ Settings', `st:${id}`)] : [])],
                ...adminRows(c, [[button('🗑️ Remove account', `rm:${id}`)]]),
                [button('⬅️ Accounts', 'al:0'), button('🔄 Refresh', `a:${id}`)]
            ]
        };
    }

    async function setIdling(c, id, on) {
        const acc = findAccount(id);
        need(on, ['0', '1']);
        await (on === '1' ? ctx.accounts.startIdling([acc]) : ctx.accounts.stopIdling([acc]));
        audit(c, on === '1' ? 'Start idling' : 'Stop idling', acc.username);
        return { ...await account(c, id), toast: on === '1' ? '🚀 Idling started' : '🛑 Idling stopped' };
    }

    async function restartAccount(c, id) {
        const acc = findAccount(id);
        await ctx.accounts.restart([acc]);
        audit(c, 'New login', acc.username);
        return { ...await account(c, id), toast: '🔁 Logging in again' };
    }

    function removeAccount(c, id) {
        const { username } = findAccount(id);
        return confirmation(c, {
            text: `🗑️ Remove ${username}?\n\nThis deletes its password, saved session, games and statistics from the bot. ` +
                'The Steam account itself is not touched.\n\nAll older backups are deleted too, because they contain its password; a new one is made without it.',
            yes: '🗑️ Yes, remove it', back: `a:${id}`,
            run: async () => {
                findAccount(id);
                const result = await actions.removeAccount(c, username);
                const screen = accounts(c, 0);
                return { ...screen, text: `${result}\n\n${screen.text}`, toast: '🗑️ Account removed' };
            }
        });
    }

    async function accountHours(c, id) {
        const { username } = findAccount(id);
        const stats = await ctx.stats.forAccount(username) || {};
        const games = stats.games || [];
        const lines = games.slice(0, 32).map(g => `• ${ctx.library.label(g.id)}: ${g.notOwned ? '⚠️ not in library' : f.hours(g.minutes)}${g.today ? ` (today ${f.gained(g.today)})` : ''}`);
        return {
            text: [
                `⏱️ ${username}`, '',
                `Total ${f.hours(stats.total)}`,
                `Today ${f.gained(stats.today)} · 7 days ${f.gained(stats.last7)} · 30 days ${f.gained(stats.last30)}`,
                await chart(username), '',
                ...(lines.length ? lines : ['No hours collected yet. They arrive a few minutes after the login.']),
                ...(games.length > lines.length ? [`… and ${games.length - lines.length} more`] : []),
                ...(stats.updated ? ['', `🕒 Collected ${f.when(stats.updated)}`] : [])
            ].join('\n'),
            buttons: [[button('⬅️ Back', `a:${id}`), button('🔄 Refresh', `ah:${id}`)]]
        };
    }

    async function chart(name) {
        const days = await ctx.stats.series(name, 14) || [];
        return days.some(d => d.minutes) ? `14 days ${f.sparkline(days.map(d => d.minutes))}` : '14 days: no data yet';
    }

    // ---------- Games ----------
    const priorityOf = (s, id) => (s.priorities && s.priorities[id]) || 'normal';

    function games(c, id, page) {
        const s = findAccount(id).snapshot();
        const view = f.paginate(s.games, page, GAMES_PER_PAGE);
        const playing = new Set(s.playing);
        return {
            text: [
                `🎮 ${s.username}: ${s.games.length} games${view.pages > 1 ? ` · page ${view.page + 1} of ${view.pages}` : ''}`,
                `${s.playing.length} running, ${s.maxSlots} at the same time at most`,
                ...(s.waiting.length ? [`⏳ ${s.waiting.length} waiting for a slot${s.rotationHours ? `, they take turns every ${s.rotationHours} h` : ' (rotation is off)'}`] : []),
                '',
                ...(view.items.length
                    ? view.items.map(g => `${playing.has(g) ? '▶️' : '⏳'} ${ctx.library.label(g)}${priorityOf(s, g) === 'normal' ? '' : ` · ${priorityOf(s, g)} priority`}`)
                    : ['No games yet.'])
            ].join('\n'),
            buttons: [
                ...rowsOf(view.items.map(g => button(`${f.PRIORITY_ICONS[priorityOf(s, g)]} ${f.clip(ctx.library.name(g) || String(g), 28)}`, `gd:${id}:${g}`)), 2),
                ...pager(view, p => `g:${id}:${p}`),
                ...adminRows(c, [
                    [button('➕ Add games', `ga:${id}`), button('✨ Fill free slots', `gf:${id}`)],
                    [button('🔁 Rotation', `ro:${id}`)]
                ]),
                [button('⬅️ Account', `a:${id}`), button('🔄 Refresh', `g:${id}:${view.page}`)]
            ]
        };
    }

    async function gameDetail(c, id, game) {
        const s = findAccount(id).snapshot();
        const appId = gameId(game);
        if (!s.games.includes(appId)) throw stale('That game is no longer in the list.', `g:${id}:0`);
        const page = Math.floor(s.games.indexOf(appId) / GAMES_PER_PAGE);
        const stats = ((await ctx.stats.forAccount(s.username) || {}).games || []).find(g => g.id === appId) || {};
        const level = priorityOf(s, appId);
        return {
            text: [
                `🎮 ${ctx.library.label(appId)}`, `👤 ${s.username}`, '',
                s.playing.includes(appId) ? '▶️ Running now' : s.idling ? '⏳ Waiting for a slot' : '⏹️ Idling is off',
                `⏱️ Total ${stats.notOwned ? '⚠️ not in library' : f.hours(stats.minutes)} · today ${f.gained(stats.today)} · 7 days ${f.gained(stats.last7)}`,
                `${f.PRIORITY_ICONS[level]} Priority: ${level}`,
                ...(c.admin ? ['', 'High priority games get a slot first and never rotate out.'] : [])
            ].join('\n'),
            buttons: [
                ...adminRows(c, [
                    f.PRIORITIES.map(p => button(`${p === level ? '✅' : f.PRIORITY_ICONS[p]} ${p[0].toUpperCase()}${p.slice(1)}`, `gp:${id}:${appId}:${p}`)),
                    [button('🗑️ Remove game', `gr:${id}:${appId}`)]
                ]),
                [button('⬅️ Games', `g:${id}:${page}`)]
            ]
        };
    }

    async function setPriority(c, id, game, level) {
        const acc = findAccount(id);
        need(level, f.PRIORITIES);
        const appId = gameId(game);
        if (!acc.snapshot().games.includes(appId)) throw stale('That game is no longer in the list.', `g:${id}:0`);
        await ctx.accounts.setPriority(acc, appId, level);
        audit(c, `Priority ${level}: ${ctx.library.label(appId)}`, acc.username);
        return { ...await gameDetail(c, id, game), toast: `Priority: ${level}` };
    }

    function removeGame(c, id, game) {
        const { username } = findAccount(id);
        const appId = gameId(game);
        return confirmation(c, {
            text: `🗑️ Remove ${ctx.library.label(appId)} from ${username}?\n\nThe hours on Steam are kept. You can add it again later.`,
            yes: '🗑️ Yes, remove it', back: `gd:${id}:${appId}`,
            run: async () => {
                const { done } = await ctx.accounts.removeGames(findAccount(id), [appId]);
                if (done.length) audit(c, `Game removed: ${ctx.library.label(appId)}`, username);
                return { ...games(c, id, 0), toast: done.length ? '🗑️ Game removed' : 'It was already removed' };
            }
        });
    }

    async function fillGames(c, id) {
        const acc = findAccount(id);
        const text = await actions.fillText([acc]);
        audit(c, 'Fill free slots', acc.username);
        return { text: `✨ Fill free slots\n\n${text}`, buttons: [[button('🎮 Games', `g:${id}:0`), button('⬅️ Account', `a:${id}`)]] };
    }

    // ---------- Rotation ----------
    function rotationText(s) {
        if (!s.rotationHours) return 'off';
        return `every ${s.rotationHours} h${s.rotationSource === 'global' ? ' (general setting)' : ''}${s.nextRotationAt ? `, next ${f.when(s.nextRotationAt)}` : ''}`;
    }

    function rotation(c, id) {
        const s = findAccount(id).snapshot();
        const own = s.rotationSource === 'account';
        const mark = (on, text) => `${on ? '✅ ' : ''}${text}`;
        return {
            text: `🔁 Rotation of ${s.username}: ${rotationText(s)}\n\n` +
                `Steam runs ${s.maxSlots} games at the same time. With more games in the list, rotation lets the waiting ones take turns. ` +
                'It does nothing on accounts whose games all fit.',
            buttons: [
                ...rowsOf(ROTATION_HOURS.map(h => button(mark(own && s.rotationHours === h, `${h} h`), `rs:${id}:${h}`)), 3),
                [button(mark(s.rotationSource === 'off', 'Off'), `rs:${id}:0`), button(mark(s.rotationSource === 'global', 'General setting'), `rs:${id}:g`)],
                [button('⬅️ Games', `g:${id}:0`)]
            ]
        };
    }

    async function setRotation(c, id, value) {
        const acc = findAccount(id);
        need(value, ['0', 'g', ...ROTATION_HOURS.map(String)]);
        await ctx.accounts.setRotation([acc], value === 'g' ? null : Number(value));
        audit(c, `Rotation: ${value === 'g' ? 'general setting' : value === '0' ? 'off' : `every ${value} h`}`, acc.username);
        return { ...rotation(c, id), toast: '✅ Rotation saved' };
    }

    // ---------- Account settings ----------
    function accountSettings(c, id) {
        const s = findAccount(id).snapshot();
        return {
            text: [
                `⚙️ Settings of ${s.username}`, '',
                `🎭 Profile status: ${s.persona || 'online'}`,
                `🏷️ Title: ${s.customTitle || 'none'}`,
                `👢 Kick other sessions: ${s.kick ? 'on' : 'off'}`,
                `🔁 Rotation: ${rotationText(s)}`,
                `🔢 Steam Guard codes: ${s.hasSecret ? 'automatic' : 'by hand'}`
            ].join('\n'),
            buttons: [
                [button('🎭 Profile status', `ap:${id}`), button('🔁 Rotation', `ro:${id}`)],
                [button('🏷️ Set title', `ti:${id}`), ...(s.customTitle ? [button('🏷️ Remove title', `tx:${id}`)] : [])],
                [button(`👢 Kick others: turn ${s.kick ? 'off' : 'on'}`, `ak:${id}:${s.kick ? 0 : 1}`)],
                [button('🔑 Change password', `pw:${id}`), button('🔢 Shared secret', `sc:${id}`)],
                ...(s.hasSecret ? [[button('🔢 Remove shared secret', `sx:${id}`)]] : []),
                [button('⬅️ Account', `a:${id}`)]
            ]
        };
    }

    function persona(c, id) {
        const s = findAccount(id).snapshot();
        const current = s.persona || 'online';
        return {
            text: `🎭 Profile status of ${s.username}: ${current}\n\n"invisible" and "offline" hide the account from friends; the hours still count.`,
            buttons: [
                ...rowsOf(f.PERSONAS.map(p => button(`${p === current ? '✅ ' : ''}${p}`, `ps:${id}:${p}`)), 3),
                [button('⬅️ Back', `st:${id}`)]
            ]
        };
    }

    async function setPersona(c, id, value) {
        const acc = findAccount(id);
        await ctx.accounts.setPersona([acc], need(value, f.PERSONAS));
        audit(c, `Profile status: ${value}`, acc.username);
        return { ...persona(c, id), toast: `✅ ${value}` };
    }

    async function setKick(c, id, on) {
        const acc = findAccount(id);
        await ctx.accounts.setKick([acc], need(on, ['0', '1']) === '1');
        audit(c, `Kick other sessions: ${on === '1' ? 'on' : 'off'}`, acc.username);
        return { ...accountSettings(c, id), toast: on === '1' ? '👢 The bot takes the session back when you play elsewhere' : '✅ The bot waits while you play' };
    }

    async function removeTitle(c, id) {
        const acc = findAccount(id);
        await ctx.accounts.setTitle([acc], null);
        audit(c, 'Title removed', acc.username);
        return { ...accountSettings(c, id), toast: '✅ Title removed' };
    }

    function removeSecret(c, id) {
        const { username } = findAccount(id);
        return confirmation(c, {
            text: `🔢 Remove the shared secret of ${username}?\n\nThe bot will ask you for the Steam Guard code when Steam wants one.`,
            yes: '🔢 Yes, remove it', back: `st:${id}`,
            run: async () => {
                await ctx.accounts.setSecret(findAccount(id).username, null);
                audit(c, 'Shared secret removed', username);
                return { ...accountSettings(c, id), toast: '✅ Shared secret removed' };
            }
        });
    }

    // ---------- Questions (the answer arrives as a normal message, see questions.js) ----------
    const ask = kind => async (c, id) => {
        const username = id === undefined ? undefined : findAccount(id).username;
        await c.ask(kind, { username });
        return { toast: '✍️ Write the answer below' };
    };

    // ---------- Statistics ----------
    async function statistics() {
        const g = await ctx.stats.global();
        const list = [...(g.accounts || [])].sort((a, b) => (b.last7 || 0) - (a.last7 || 0));
        const medal = i => ['🥇', '🥈', '🥉'][i] || '•';
        return {
            text: [
                '📊 Statistics', '',
                `Total ${f.hours(g.total)}`,
                `Today ${f.gained(g.today)} · 7 days ${f.gained(g.last7)} · 30 days ${f.gained(g.last30)}`,
                await chart(null),
                ...(list.length ? ['', '👥 Accounts (7 days)', ...list.slice(0, 15).map(a => `• ${a.name}: ${f.gained(a.last7)} (total ${f.hours(a.total)})`)] : []),
                ...(list.length > 15 ? [`… and ${list.length - 15} more`] : []),
                ...((g.topGames || []).length ? ['', '🎮 Most played', ...g.topGames.slice(0, 10).map((x, i) => `${medal(i)} ${x.name || ctx.library.label(x.id)}: ${f.hours(x.minutes)}`)] : [])
            ].join('\n'),
            buttons: [
                ...rowsOf(list.slice(0, 8).map(a => button(`👤 ${f.clip(a.name, 28)}`, `ah:${shortId(a.name)}`)), 2),
                [button('⬅️ Dashboard', 'd'), button('🔄 Refresh', 'S')]
            ]
        };
    }

    // ---------- Health, logs, events ----------
    async function health(c) {
        const r = await ctx.health.report();
        const s = r.system || {};
        const checks = r.checks || [];
        const good = checks.filter(x => x.level === 'ok');
        const known = [
            Number.isFinite(s.rssMB) ? `RAM ${f.megabytes(s.rssMB)}` : null,
            Number.isFinite(s.cpuPercent) ? `CPU ${Math.round(s.cpuPercent)}%` : null,
            Number.isFinite(s.tempC) ? `${Math.round(s.tempC)} °C` : null,
            Number.isFinite(s.diskFreeMB) ? `disk ${f.megabytes(s.diskFreeMB)} free` : null
        ].filter(Boolean);
        return {
            text: [
                `🩺 Health: ${{ ok: '✅ everything is working', warn: '⚠️ needs attention', bad: '❌ there are problems' }[r.level]}`, '',
                ...checks.filter(x => x.level !== 'ok').flatMap(x => [`${f.LEVEL_ICONS[x.level]} ${x.name}: ${x.text}`, ...(x.hint ? [`    ↳ ${x.hint}`] : [])]),
                ...good.map(x => `✅ ${x.name}: ${x.text}`), '',
                `💻 ${known.join(' · ')}`,
                `⏳ Bot up ${duration(s.uptimeMs || 0)} · system up ${duration(s.hostUptimeMs || 0)}`,
                `🕒 ${f.clock(Date.now(), true)}`
            ].join('\n'),
            buttons: [
                ...(c.admin ? [[button('🧾 Error log', 'l:0:err'), button('📜 Events', 'e:0')]] : [[button('📜 Events', 'e:0')]]),
                [button('⬅️ Dashboard', 'd'), button('🔄 Refresh', 'h')]
            ]
        };
    }

    function logs(c, page, scope = 'all') {
        const username = ['all', 'err'].includes(scope) ? null : findAccount(scope).username;
        const lines = ctx.log.recent(300, scope === 'err' ? { level: 'warn' } : username ? { match: username } : {}).reverse();
        const view = f.paginate(lines, page, LOGS_PER_PAGE);
        const title = { all: '🧾 Log', err: '🧾 Warnings and errors' }[scope] || `🧾 Log of ${username}`;
        return {
            text: [
                `${title}${view.pages > 1 ? ` · page ${view.page + 1} of ${view.pages}` : ''}`, '',
                // the newest page first, but each page reads from top to bottom like a normal log
                ...(view.items.length ? view.items.reverse().map(l => `${f.when(l.t)} ${f.clip(ctx.redact.clean(l.text), LINE_MAX)}`) : ['Nothing here.'])
            ].join('\n'),
            buttons: [
                [button(`${scope === 'all' ? '✅ ' : ''}All`, 'l:0:all'), button(`${scope === 'err' ? '✅ ' : ''}Errors`, 'l:0:err')],
                ...pager(view, p => `l:${p}:${scope}`),
                [button('⬅️ Dashboard', 'd'), button('🔄 Refresh', `l:${view.page}:${scope}`)]
            ]
        };
    }

    function events(c, page, scope = 'all') {
        const username = ['all', 'err'].includes(scope) ? null : findAccount(scope).username;
        const filter = username ? { account: username } : scope === 'err' ? { level: 'error' } : {};
        const wanted = Math.max(0, Math.floor(Number(page)) || 0);
        let current = wanted;
        let found = ctx.events.list({ ...filter, limit: EVENTS_PER_PAGE, offset: current * EVENTS_PER_PAGE });
        const pages = Math.max(1, Math.ceil(found.total / EVENTS_PER_PAGE));
        if (current >= pages) {
            current = pages - 1;
            found = ctx.events.list({ ...filter, limit: EVENTS_PER_PAGE, offset: current * EVENTS_PER_PAGE });
        }
        const icon = e => (e.level === 'info' ? { login: '✅', session: '🔑', disconnect: '🔌', guard: '🔐', update: '🆕', backup: '💾', config: '⚙️', command: '👉', idle: '🎮', system: '🤖' }[e.type] || '▫️' : f.LEVEL_ICONS[e.level]);
        return {
            text: [
                `📜 Events${username ? ` of ${username}` : scope === 'err' ? ': errors' : ''}${pages > 1 ? ` · page ${current + 1} of ${pages}` : ''}`, '',
                ...(found.items.length ? found.items.map(e => `${icon(e)} ${f.when(e.t)} ${e.account && !username ? `${e.account}: ` : ''}${f.clip(e.text, LINE_MAX)}`) : ['Nothing here yet.'])
            ].join('\n'),
            buttons: [
                ...(username ? [] : [[button(`${scope === 'all' ? '✅ ' : ''}All`, 'e:0:all'), button(`${scope === 'err' ? '✅ ' : ''}Errors`, 'e:0:err')]]),
                ...pager({ page: current, pages }, p => `e:${p}:${scope}`),
                [username ? button('⬅️ Account', `a:${scope}`) : button('⬅️ Dashboard', 'd'), button('🔄 Refresh', `e:${current}:${scope}`)]
            ]
        };
    }

    // ---------- Alerts and settings ----------
    const isAlertKey = key => key.startsWith('alerts.') || ['offlineMinutes', 'dailyHour', 'quietHours'].includes(key);
    function valueText(key, value) {
        if (value === true) return 'on';
        if (value === false) return 'off';
        if (value === '') return 'off';
        if (key === 'offlineMinutes') return `${value} min`;
        if (key === 'rotationHours') return `${value} h`;
        if (key === 'dailyHour') return `${String(value).padStart(2, '0')}:00`;
        if (key === 'quietHours') return String(value).split('-').map(h => `${h.padStart(2, '0')}:00`).join(' to ');
        return String(value);
    }
    const settingLines = list => list.map(s => `${s.type === 'bool' ? (s.value ? '🔔' : '🔕') : '▫️'} ${s.label}: ${valueText(s.key, s.value)}`);
    const settingButtons = list => list.map(s => (s.type === 'bool'
        ? [button(`${s.value ? '✅' : '⬜'} ${s.label}`, `sv:${s.key}:${s.value ? 0 : 1}`)]
        : [button(`${s.label}: ${valueText(s.key, s.value)}`, `sl:${s.key}`)]));

    async function alerts(c) {
        const report = await ctx.health.report();
        const problems = (report.checks || []).filter(x => x.level !== 'ok');
        const list = ctx.settings.describe().filter(s => isAlertKey(s.key))
            .map(s => ({ ...s, label: s.label.replace(/^Alert: (.)/, (_, first) => first.toUpperCase()) }));
        return {
            text: [
                '🔔 Alerts', '',
                ...(problems.length ? ['Right now:', ...problems.slice(0, 12).map(x => `${f.LEVEL_ICONS[x.level]} ${x.name}: ${f.clip(x.text, 120)}`)] : ['✅ No problems right now']), '',
                'What the bot tells you:', ...settingLines(list), '',
                'Steam Guard requests always arrive.'
            ].join('\n'),
            buttons: [...adminRows(c, settingButtons(list)), [button('⬅️ Dashboard', 'd'), button('🔄 Refresh', 'n')]]
        };
    }

    function settings(c) {
        const list = ctx.settings.describe().filter(s => !isAlertKey(s.key));
        const on = ctx.accounts.rotationEnabled();
        return {
            text: [
                '⚙️ Settings', '',
                `🔁 Game rotation: ${on ? 'on' : 'off'}`,
                ...list.map(s => `▫️ ${s.label}: ${valueText(s.key, s.value)}`), '',
                'Rotation is for accounts with more games than slots: the waiting games take turns.'
            ].join('\n'),
            buttons: [
                ...adminRows(c, [[button(`${on ? '✅' : '⬜'} Game rotation`, `sr:${on ? 0 : 1}`)], ...settingButtons(list)]),
                [button('🔔 Alerts', 'n'), button('⬅️ Dashboard', 'd')]
            ]
        };
    }

    const findSetting = key => {
        const def = ctx.settings.describe().find(s => s.key === key);
        if (!def) throw stale('That setting no longer exists.', 's');
        return def;
    };

    function settingChoices(c, key) {
        const def = findSetting(key);
        if (def.type !== 'choice') throw stale('That setting has no list of values.', 's');
        return {
            text: `⚙️ ${def.label}: ${valueText(key, def.value)}${key === 'quietHours' ? '\n\nDuring these hours alerts wait and arrive together at the end. Any other range: /settings quietHours 21-6' : ''}`,
            buttons: [
                ...rowsOf(def.choices.map((v, i) => button(`${v === def.value ? '✅ ' : ''}${valueText(key, v)}`, `sv:${key}:${i}`)), def.choices.length > 12 ? 4 : key === 'quietHours' ? 2 : 3),
                [button('⬅️ Back', isAlertKey(key) ? 'n' : 's')]
            ]
        };
    }

    async function setSetting(c, key, value) {
        const def = findSetting(key);
        let next;
        if (def.type === 'bool') next = need(value, ['0', '1']) === '1';
        else {
            need(value, def.choices.map((_, i) => String(i)));
            next = def.choices[Number(value)];
        }
        await ctx.settings.set(key, next);
        audit(c, `Setting "${def.label}": ${valueText(key, next)}`);
        const screen = def.type === 'choice' ? settingChoices(c, key) : isAlertKey(key) ? await alerts(c) : settings(c);
        return { ...screen, toast: `✅ ${valueText(key, next)}` };
    }

    async function setGlobalRotation(c, on) {
        await ctx.accounts.setGlobalRotation(need(on, ['0', '1']) === '1');
        audit(c, `Game rotation: ${on === '1' ? 'on' : 'off'}`);
        return { ...settings(c), toast: `🔁 Rotation ${on === '1' ? 'on' : 'off'}` };
    }

    // ---------- Backups ----------
    const backupLine = b => `${f.when(b.createdAt)} · ${f.size(b.size)}${b.reason ? ` · ${b.reason}` : ''}${b.damaged ? ' · ⚠️ damaged' : ''}`;

    function backups() {
        const list = ctx.backup.list();
        return {
            text: [
                '💾 Backups', '',
                ...(list.length ? list.map((b, i) => `${i + 1}. ${backupLine(b)}`) : ['There are no backups yet.']), '',
                'Accounts, games, settings and sessions, encrypted on the Pi. They are never sent through Telegram.'
            ].join('\n'),
            buttons: [
                [button('➕ Create backup', 'bc')],
                ...list.slice(0, 10).map(b => [button(`💾 ${f.when(b.createdAt)}${b.reason ? ` · ${f.clip(b.reason, 24)}` : ''}`, `bd:${shortId(b.name)}`)]),
                ...(list.length ? [[button('🗑️ Delete all backups', 'bx')]] : []),
                [button('⬅️ Dashboard', 'd'), button('🔄 Refresh', 'b')]
            ]
        };
    }

    async function createBackup(c) {
        await ctx.backup.create('manual');
        audit(c, 'Backup requested');
        return { ...backups(), toast: '✅ Backup created' };
    }

    const backupDetail = (c, id, extra) => {
        const b = findBackup(id);
        return {
            text: `💾 ${b.name}\n\n${backupLine(b)}${extra ? `\n\n${extra}` : ''}`,
            buttons: [
                [button('🔍 Verify', `bv:${id}`), button('♻️ Restore', `br:${id}`)],
                [button('⬅️ Backups', 'b')]
            ]
        };
    };

    async function verifyBackup(c, id) {
        return backupDetail(c, id, await verifyText(findBackup(id).name));
    }
    async function verifyText(name) {
        const r = await ctx.backup.verify(name);
        return `✅ The backup is complete and can be restored: ${r.accounts} account(s), ${r.sessions} session(s).`;
    }

    function restoreBackup(c, id) {
        const b = findBackup(id);
        return confirmation(c, {
            text: `♻️ Restore the backup of ${f.when(b.createdAt)}?\n\nAccounts, games and settings go back to how they were then, and the bot restarts. ` +
                'What you have now is saved in a new backup first.',
            yes: '♻️ Yes, restore it', back: `bd:${id}`,
            run: async () => {
                await actions.restore(c, findBackup(id).name);
                return { text: `♻️ Backup of ${f.when(b.createdAt)} restored, the bot is restarting.`, buttons: [[button('🎛️ Dashboard', 'd')]] };
            }
        });
    }

    const deleteBackups = c => confirmation(c, {
        text: `🗑️ Delete all ${ctx.backup.list().length} backups?\n\nThis cannot be undone.`,
        yes: '🗑️ Yes, delete them', back: 'b',
        run: async () => {
            await ctx.backup.removeAll();
            audit(c, 'All backups deleted');
            return { ...backups(), toast: '🗑️ Backups deleted' };
        }
    });

    // ---------- Update ----------
    async function updates() {
        const info = await ctx.updater.info() || {};
        const icon = { installed: '✅', 'rolled-back': '↩️', failed: '❌' };
        const history = [...(info.history || [])].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 5);
        return {
            text: [
                '🆕 Updates', '',
                `Version ${info.version || ctx.config.version}${info.commit ? ` (${info.commit})` : ''}`,
                ...(info.subject ? [ctx.redact.clean(info.subject)] : []),
                ...(ctx.updater.running ? ['', '⏳ An update is running'] : []),
                ...(history.length ? ['', 'Latest:', ...history.map(h => `${icon[h.status] || '▫️'} ${f.when(h.at)} ${h.from ? `${h.from} → ` : ''}${h.to || ''} ${h.status}${h.note ? ` (${f.clip(ctx.redact.clean(h.note), 120)})` : ''}`)] : [])
            ].join('\n'),
            buttons: [[button('🆕 Check and install', 'uc')], [button('⬅️ Dashboard', 'd'), button('🔄 Refresh', 'u')]]
        };
    }

    const confirmUpdate = c => confirmation(c, {
        text: '🆕 Look for a new version and install it?\n\nWhen there is one, the bot restarts (about 30 seconds). If it does not work, the previous version comes back by itself.',
        yes: '🆕 Yes, update', back: 'u',
        run: async () => {
            // takes minutes on a Pi Zero: the progress arrives as messages
            actions.update(c).catch(err => c.reply(`❌ ${actions.errorText(err, 'update')}`));
            return { text: '⏳ Updating. The result arrives in a new message.', buttons: [[button('🎛️ Dashboard', 'd')]] };
        }
    });

    // ---------- Routes ----------
    const viewer = handler => ({ handler, admin: false });
    const admin = handler => ({ handler, admin: true });
    const routes = {
        d: viewer(dashboard), '?': viewer(help), al: viewer(accounts), a: viewer(account), ah: viewer(accountHours),
        g: viewer(games), gd: viewer(gameDetail), S: viewer(statistics), h: viewer(health), e: viewer(events), n: viewer(alerts), s: viewer(settings),
        sa: admin(startAll), so: admin(stopAll), ra: admin(restartAll), as: admin(setIdling), ar: admin(restartAccount), rm: admin(removeAccount),
        ga: admin(ask('games')), gf: admin(fillGames), gp: admin(setPriority), gr: admin(removeGame), ro: admin(rotation), rs: admin(setRotation),
        st: admin(accountSettings), ap: admin(persona), ps: admin(setPersona), ak: admin(setKick), ti: admin(ask('title')), tx: admin(removeTitle),
        pw: admin(ask('password')), sc: admin(ask('secret')), sx: admin(removeSecret), c: admin(ask('code')), na: admin(ask('newAccount')),
        l: admin(logs), sl: admin(settingChoices), sv: admin(setSetting), sr: admin(setGlobalRotation),
        b: admin(backups), bc: admin(createBackup), bd: admin((c, id) => backupDetail(c, id)), bv: admin(verifyBackup), br: admin(restoreBackup), bx: admin(deleteBackups),
        u: admin(updates), uc: admin(confirmUpdate)
    };

    /** Runs the route in `data`. Throws user errors; err.back is the screen to show instead. */
    async function open(c, data) {
        const [key, ...params] = String(data).split(':');
        const route = Object.hasOwn(routes, key) ? routes[key] : null;
        if (!route) throw userError('This button is from another version of the bot. Send /dashboard for a new one.');
        if (route.admin && !c.admin) throw userError('🔒 You have read-only access.');
        return route.handler(c, ...params);
    }

    return { open, routes, verifyText, valueText };
}

module.exports = { createMenus, links };
