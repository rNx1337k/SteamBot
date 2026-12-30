'use strict';
// Text commands. The replies of the v1 commands keep their wording: the home dashboard shows them.
const { userError } = require('../util');
const f = require('./format');
const { INVALID_SECRET } = require('./actions');

const CONFIRM = ['confirm', 'confirmar'];

function createCommands(ctx, actions, menus) {
    const { audit } = actions;

    /** Accounts for "all" or a name, or null. */
    const targets = arg => {
        const list = arg ? ctx.accounts.resolve(arg) : null;
        return list && (list.length || f.ALL_WORDS.includes(arg.toLowerCase())) ? list : null;
    };
    const single = list => (list.length === 1 ? actions.nameOf(list[0]) : undefined);
    const idOf = acc => f.shortId(acc.username);

    async function show(c, route) {
        const { text, buttons } = await menus.open(c, route);
        await c.reply(text, { buttons });
    }

    /** Menu of one account: `/account name`. Without a name it opens `fallback`. */
    const accountMenu = (route, fallback) => async (c, [name]) => {
        if (!name) return show(c, fallback());
        const acc = actions.find(name);
        return acc ? show(c, route(idOf(acc))) : c.reply('❌ Account not found.');
    };

    async function idle(c, args, on) {
        const list = targets(args[0]);
        if (!list) return c.reply('❌ Account not found.');
        await (on ? ctx.accounts.startIdling(list) : ctx.accounts.stopIdling(list));
        audit(c, on ? 'Start idling' : 'Stop idling', single(list));
        return c.reply(on ? `🚀 Idling started for ${args[0]}.` : `🛑 Idling stopped for ${args[0]}.`);
    }

    async function changeGames(c, cmd, [username, ...rest]) {
        const ids = actions.parseGameIds(rest.join(' '));
        if (!username || !ids) return c.reply(`❌ Invalid command. Use: ${cmd} <username> <game_id> [game_id...]`);
        const acc = actions.find(username);
        if (!acc) return c.reply('❌ Account not found.');
        if (cmd === '/addgame') return c.reply(await actions.addGames(c, acc, ids));
        const result = await ctx.accounts.removeGames(acc, ids);
        if (result.done.length) audit(c, `Games removed: ${result.done.join(', ')}`, acc.username);
        return c.reply(actions.gamesChangedText(result, 'removed from', acc.username));
    }

    async function toggleRotation(c) {
        const on = !ctx.accounts.rotationEnabled();
        await ctx.accounts.setGlobalRotation(on);
        audit(c, `Game rotation: ${on ? 'on' : 'off'}`);
        return c.reply(`🔄 Anti-ban mode ${on ? 'enabled' : 'disabled'}.\n` +
            'It only rotates games: on accounts with more games than slots, the waiting ones take turns. ' +
            'Steam does not ban for idling, so there is nothing to hide.');
    }

    async function rotation(c, [target, value]) {
        const usage = `❌ Use: /rotation <on|off> for every account, or /rotation <username|all> <hours|off|global>\nNow: ${ctx.accounts.rotationEnabled() ? 'on' : 'off'}`;
        const word = (target || '').toLowerCase();
        if (!value && ['on', 'off'].includes(word)) {
            await ctx.accounts.setGlobalRotation(word === 'on');
            audit(c, `Game rotation: ${word}`);
            return c.reply(`🔁 Game rotation ${word}.`);
        }
        const list = targets(target);
        const wanted = (value || '').toLowerCase();
        const hours = wanted === 'global' ? null : wanted === 'off' ? 0 : /^\d{1,3}h?$/.test(wanted) ? parseInt(wanted, 10) : undefined;
        if (!list || hours === undefined) return c.reply(usage);
        await ctx.accounts.setRotation(list, hours);
        const text = hours === null ? 'general setting' : hours ? `every ${hours} h` : 'off';
        audit(c, `Rotation: ${text}`, single(list));
        return c.reply(`🔁 Rotation of ${list.length} account(s): ${text}.`);
    }

    async function priority(c, [username, id, level]) {
        const acc = actions.find(username);
        const ids = actions.parseGameIds(id || '');
        const wanted = (level || '').toLowerCase();
        if (!acc || !ids || ids.length !== 1 || !f.PRIORITIES.includes(wanted)) return c.reply('❌ Use: /priority <username> <game_id> <high|normal|low>');
        if (!acc.snapshot().games.includes(ids[0])) return c.reply(`❌ ${ids[0]} is not in the list of ${acc.username}.`);
        await ctx.accounts.setPriority(acc, ids[0], wanted);
        audit(c, `Priority ${wanted}: ${ids[0]}`, acc.username);
        return c.reply(`✅ ${ctx.library.label(ids[0])} on ${acc.username}: ${wanted} priority.`);
    }

    async function settings(c, [key, ...rest]) {
        if (!key) return show(c, 's');
        if (!c.admin) throw userError('You have read-only access.');
        const wanted = key.toLowerCase();
        const def = ctx.settings.describe().find(s => [s.key, s.key.replace(/^alerts\./, '')].some(k => k.toLowerCase() === wanted));
        if (!def) return c.reply(`❌ Unknown setting. Available: ${ctx.settings.describe().map(s => s.key).join(', ')}`);
        if (!rest.length) return c.reply(`⚙️ ${def.label}: ${menus.valueText(def.key, def.value)}`);
        await ctx.settings.set(def.key, rest.join(' '));
        const text = menus.valueText(def.key, ctx.settings.get(def.key));
        audit(c, `Setting "${def.label}": ${text}`);
        return c.reply(`✅ ${def.label}: ${text}`);
    }

    function pickBackup(which) {
        const list = ctx.backup.list();
        return list.find(b => b.name === which) || (/^\d+$/.test(which || '') ? list[Number(which) - 1] : null) || null;
    }

    async function backup(c, [action = 'list', ...rest]) {
        const confirmed = CONFIRM.includes((rest[rest.length - 1] || '').toLowerCase());
        const usage = '❌ Use: /backup [create | list | verify <number> | restore <number> | delete]\nThe number is the position in /backup list.';
        switch (action.toLowerCase()) {
            case 'list':
                return show(c, 'b');
            case 'create': {
                const made = await ctx.backup.create('manual');
                audit(c, 'Backup requested');
                return c.reply(`✅ Backup created: ${made.name} (${f.size(made.size)})`);
            }
            case 'verify': {
                const found = pickBackup(rest[0] || '1');
                return c.reply(found ? `${await menus.verifyText(found.name)}\n${found.name}` : usage);
            }
            case 'restore': {
                const found = pickBackup(rest[0]);
                if (!found) return c.reply(usage);
                if (confirmed) return actions.restore(c, found.name);
                const { text, buttons } = await menus.open(c, `br:${f.shortId(found.name)}`);
                // the name, not the number: a new backup would move the numbers
                return c.reply(`${text}\n\nTo confirm: /backup restore ${found.name} confirm`, { buttons });
            }
            case 'delete': {
                if (!confirmed) {
                    const { text, buttons } = await menus.open(c, 'bx');
                    return c.reply(`${text}\n\nTo confirm: /backup delete confirm`, { buttons });
                }
                await ctx.backup.removeAll();
                audit(c, 'All backups deleted');
                return c.reply('🗑️ All backups deleted.');
            }
            default:
                return c.reply(usage);
        }
    }

    async function removeAccount(c, [username, confirm]) {
        const acc = actions.find(username);
        if (!acc) return c.reply('❌ Use: /removeaccount <username> confirm');
        const name = acc.username;
        if (!CONFIRM.includes((confirm || '').toLowerCase())) {
            const { buttons } = await menus.open(c, `rm:${idOf(acc)}`);
            return c.reply(`⚠️ This removes ${name} from the bot and deletes its saved session.\n` +
                'All older backups are deleted too, because they contain its password; a new one is made without it.\n' +
                `To confirm: /removeaccount ${name} confirm`, { buttons });
        }
        return c.reply(await actions.removeAccount(c, name));
    }

    const read = run => ({ run, admin: false });
    const admin = run => ({ run, admin: true });
    // carries a password or a secret: the message is deleted, and it only works in a private chat
    const secret = run => ({ run, admin: true, secret: true });

    const table = {
        '/dashboard': read(c => show(c, 'd')),
        '/help': read(c => c.reply(f.helpText(c.admin))),
        '/status': read(c => c.reply(actions.statusText())),
        '/listgames': read(c => c.reply(actions.listGamesText())),
        '/hours': read(async (c, args) => {
            const list = args[0] ? targets(args[0]) : ctx.accounts.list();
            return c.reply(list ? await actions.hoursText(list) : '❌ Use: /hours [username|all]');
        }),
        '/accounts': read(c => show(c, 'al:0')),
        '/account': read(accountMenu(id => `a:${id}`, () => 'al:0')),
        '/games': read(accountMenu(id => `g:${id}:0`, () => {
            const list = ctx.accounts.list();
            return list.length === 1 ? `g:${idOf(list[0])}:0` : 'al:0';
        })),
        '/statistics': read(accountMenu(id => `ah:${id}`, () => 'S')),
        '/health': read(c => show(c, 'h')),
        '/events': read(async (c, args) => (/^errors?$/i.test(args[0] || '') ? show(c, 'e:0:err') : accountMenu(id => `e:0:${id}`, () => 'e:0')(c, args))),
        '/alerts': read(c => show(c, 'n')),
        '/settings': read(settings),
        '/logs': admin(async (c, args) => (/^errors?$/i.test(args[0] || '') ? show(c, 'l:0:err') : accountMenu(id => `l:0:${id}`, () => 'l:0')(c, args))),
        // without an account v1 showed the help; now it opens the control panel (Telegram's "Start" button)
        '/start': { admin: false, run: (c, args) => {
            if (!args[0]) return show(c, 'd');
            if (!c.admin) throw userError('You have read-only access.');
            return idle(c, args, true);
        } },
        '/stop': admin((c, args) => (args[0] ? idle(c, args, false) : c.reply(f.helpText(true)))),
        '/restart': admin(async (c, args) => {
            const list = targets(args[0]);
            if (!list) return c.reply('❌ Use: /restart <username|all>');
            await ctx.accounts.restart(list);
            audit(c, 'New login', single(list));
            return c.reply(`🔁 Restarting login for ${list.length} account(s).`);
        }),
        '/antiban': admin(toggleRotation),
        // the old name, kept so existing habits still work
        '/mod': admin((c, args) => ((args[0] || '').toLowerCase() === 'antiban' ? toggleRotation(c) : c.reply('❌ Use: /antiban'))),
        '/rotation': admin(rotation),
        '/priority': admin(priority),
        '/addaccount': secret((c, [username, password, sharedSecret]) => {
            if (!username || !password) return c.reply('❌ Use: /addaccount <username> <password> [shared_secret]');
            const problem = actions.nameProblem(username);
            if (problem) return c.reply(`❌ ${problem}`);
            if (sharedSecret && !actions.isValidSecret(sharedSecret)) return c.reply(`❌ ${INVALID_SECRET} You can leave it out.`);
            return actions.addAccount(c, username, password, sharedSecret).then(text => c.reply(text));
        }),
        '/setpassword': secret(async (c, [username], text) => {
            // everything after the name: a Steam password can have spaces
            const password = (/^\S+\s+\S+\s+([\s\S]+)$/.exec(text) || [])[1];
            const acc = actions.find(username);
            if (!acc || !password) return c.reply('❌ Use: /setpassword <username> <password>');
            return c.reply(await actions.setPassword(c, acc.username, password));
        }),
        '/secret': secret(async (c, [username, value]) => {
            const acc = actions.find(username);
            if (!acc) return c.reply('❌ Use: /secret <username> <shared_secret>  (or "off" to remove it)');
            const off = (value || '').toLowerCase() === 'off';
            if (!off && !actions.isValidSecret(value)) return c.reply(`❌ ${INVALID_SECRET}`);
            return c.reply(await actions.setSecret(c, acc.username, off ? null : value));
        }),
        '/removeaccount': admin(removeAccount),
        '/addgame': admin((c, args) => changeGames(c, '/addgame', args)),
        '/removegame': admin((c, args) => changeGames(c, '/removegame', args)),
        '/fillgames': admin(async (c, args) => {
            const list = targets(args[0]);
            if (!list) return c.reply('❌ Use: /fillgames <username|all>');
            const first = c.reply(`⏳ Filling the game slots of ${single(list) || `${list.length} accounts`}...`);
            const text = await actions.fillText(list);
            audit(c, 'Fill free slots', single(list));
            await first;
            return c.reply(text || 'No accounts');
        }),
        '/code': admin(async (c, [username, code]) => {
            const acc = actions.find(username);
            return c.reply(acc ? await actions.submitCode(acc, code) : '❌ Use: /code <username> <code>');
        }),
        '/persona': admin(async (c, args) => {
            const list = targets(args[0]);
            const persona = (args[1] || '').toLowerCase();
            if (!list || !f.PERSONAS.includes(persona)) return c.reply(`❌ Use: /persona <username|all> <${f.PERSONAS.join('|')}>`);
            await ctx.accounts.setPersona(list, persona);
            audit(c, `Profile status: ${persona}`, single(list));
            return c.reply(`✅ Status ${persona} applied to ${list.length} account(s).`);
        }),
        '/title': admin(async (c, args) => {
            const list = targets(args[0]);
            const title = f.clip(args.slice(1).join(' '), 64);
            if (!list || !title) return c.reply('❌ Use: /title <username|all> <text|off>');
            return c.reply(await actions.setTitle(c, list, title.toLowerCase() === 'off' ? null : title));
        }),
        '/kick': admin(async (c, args) => {
            const list = targets(args[0]);
            if (!list) return c.reply('❌ Use: /kick <username|all>');
            await ctx.accounts.setKick(list);
            audit(c, 'Kick other sessions changed', single(list));
            return c.reply(list.map(a => `${a.username}: kick other sessions ${a.snapshot().kick ? 'ON' : 'OFF'}`).join('\n') || 'No accounts');
        }),
        '/backup': admin(backup),
        '/update': admin(c => actions.update(c))
    };
    table['/kickothers'] = table['/kick'];

    return { get: name => (Object.hasOwn(table, name) ? table[name] : null), names: () => Object.keys(table) };
}

module.exports = { createCommands };
