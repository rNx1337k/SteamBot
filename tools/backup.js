#!/usr/bin/env node
'use strict';
// Encrypted backups from the command line. Works without the bot running and without node_modules.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { openBackups } = require('../src/backup');

const ROOT = path.join(__dirname, '..');
const HELP = `Usage: node tools/backup.js <command>

  create [reason]            make a backup in data/backups
  list                       show the backups
  verify [name|file]         open a backup and check everything in it (default: the newest)
  restore <name|file>        put the files of a backup back (stop the bot first)

  --root <folder>            another SteamBot folder
  --force                    restore even if the bot is running

The password is BACKUP_PASSWORD, from the environment or from .env. Without one, the
key in data/backup.key is used. "restore" keeps the current files in a new backup.`;

/** BACKUP_PASSWORD from .env, read with the same rules as dotenv (which may not be installed). */
function passwordFromEnvFile(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
    } catch (err) {
        if (err.code === 'ENOENT') return '';
        throw err;
    }
    const line = /^\s*(?:export\s+)?BACKUP_PASSWORD(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\n]+)?/gm;
    let password = '';
    for (const match of text.matchAll(line)) {
        const value = (match[1] || '').trim();
        const quoted = /^(['"`])([\s\S]*)\1$/.exec(value);
        password = quoted ? quoted[2] : value;
        if (value[0] === '"') password = password.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
    }
    return password;
}

/** Asks for the password without showing it. */
function askPassword() {
    return new Promise((resolve, reject) => {
        const { stdin, stderr } = process;
        let text = '';
        stderr.write('Password of the backup: ');
        stdin.setRawMode(true);
        stdin.setEncoding('utf8');
        stdin.resume();
        const finish = err => {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.removeListener('data', onData);
            stderr.write('\n');
            if (err) reject(err); else resolve(text);
        };
        function onData(chunk) {
            for (const c of chunk) {
                if (c === '\r' || c === '\n') return finish();
                if (c === '\u0003' || c === '\u0004') return finish(new Error('Cancelled.'));
                if (c === '\u007f' || c === '\b') text = [...text].slice(0, -1).join('');
                else if (c >= ' ') text += c;
            }
        }
        stdin.on('data', onData);
    });
}

/** True when systemd is running the bot from this folder. */
function botIsRunning(root) {
    try {
        const out = execFileSync('systemctl', ['show', 'steambot', '-p', 'ActiveState', '-p', 'WorkingDirectory'],
            { timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
        const folder = (/^WorkingDirectory=(.*)$/m.exec(out) || [])[1];
        return /^ActiveState=(active|activating|reloading)$/m.test(out) && !!folder && path.resolve(folder) === path.resolve(root);
    } catch {
        return false;   // no systemd here, so no service either
    }
}

const kb = size => `${(size / 1024).toFixed(1)} KB`;
const date = ms => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'unknown date');

async function main(argv) {
    let root = ROOT;
    let force = false;
    const args = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--root') {
            if (!argv[i + 1]) throw new Error('--root needs a folder.');
            root = path.resolve(argv[++i]);
        } else if (argv[i] === '--force') force = true;
        else args.push(argv[i]);
    }
    const [command, target] = args;
    const password = process.env.BACKUP_PASSWORD || passwordFromEnvFile(path.join(root, '.env'));
    const open = secret => openBackups({ rootDir: root, password: secret, warn: text => console.error(text) });
    const backups = open(password);

    /** Runs verify or restore, asking for the password when the one we have doesn't open the backup. */
    async function use(method, chosen) {
        const isPath = path.isAbsolute(chosen) || fs.existsSync(path.resolve(chosen));
        const run = store => (isPath ? store[`${method}File`](path.resolve(chosen)) : store[method](chosen));
        try {
            return await run(backups);
        } catch (err) {
            if (!err.user || !/password/.test(err.message) || !process.stdin.isTTY) throw err;
            console.error(password ? 'The password in .env does not open this backup.' : err.message);
            return run(open(await askPassword()));
        }
    }

    switch (command) {
        case 'create': {
            const made = await backups.create(args.slice(1).join(' ') || 'manual');
            console.log(`✅ ${made.name} (${kb(made.size)})`);
            if (!password) console.log('ℹ️ It opens only with data/backup.key. Copy that file too, or set BACKUP_PASSWORD in .env.');
            return;
        }
        case 'list': {
            const list = backups.list();
            if (!list.length) console.log('No backups yet.');
            for (const b of list) {
                console.log(`${b.name}  ${date(b.createdAt)}  ${kb(b.size)}  ${b.damaged ? `❌ ${b.damaged}` : `${b.key === 'password' ? 'password' : 'key file'}  ${b.reason}`}`);
            }
            return;
        }
        case 'verify': {
            const newest = target || (backups.list()[0] || {}).name;
            if (!newest) throw new Error('No backups yet.');
            const result = await use('verify', newest);
            console.log(`✅ ${path.basename(newest)} is good: ${date(result.createdAt)}, ${result.accounts} account(s), ${result.sessions} session(s)\n   ${result.files.filter(f => !f.startsWith('data/tokens/')).join(', ')}`);
            return;
        }
        case 'restore': {
            if (!target) throw new Error('Which backup? See: node tools/backup.js list');
            if (!force && botIsRunning(root)) {
                throw new Error('The bot is running and would overwrite the restored files. Stop it first: sudo systemctl stop steambot');
            }
            const result = await use('restore', target);
            console.log(`✅ Restored: ${result.accounts} account(s), ${result.files.length} file(s).`);
            if (result.keptSessions.length) console.log(`   Kept the newer session of: ${result.keptSessions.join(', ')}`);
            if (result.previous) console.log(`   The files from before are in ${result.previous}`);
            console.log('   Start the bot: sudo systemctl start steambot');
            return;
        }
        case 'help': case '--help': case '-h':
            console.log(HELP);
            return;
        default:
            console.error(HELP);
            process.exitCode = 2;
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).catch(err => {
        console.error(`❌ ${err.user || !err.code ? err.message : `${err.message} (${err.code})`}`);
        process.exitCode = 1;
    });
}

module.exports = { passwordFromEnvFile };
