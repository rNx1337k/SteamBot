'use strict';
// Runs tools/doctor.js on throwaway installations.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..', '..');
const TOKEN = `123456789:${'A'.repeat(35)}`;
const SECRETS = [TOKEN, 'hunter2pass', 'acc1', '987654321'];

/** A folder that looks like an installation, with one tiny library. */
function install(t, files = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const all = {
        'bot.js': '\'use strict\';\n',
        'src/app.js': 'return;\n',
        'package.json': JSON.stringify({ version: '2.0.0', dependencies: { lib: '1.0.0' } }),
        'package-lock.json': JSON.stringify({ packages: { '': {}, 'node_modules/lib': { version: '1.0.0' } } }),
        'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0' }),
        'node_modules/lib/index.js': '',
        '.env': `TELEGRAM_TOKEN=${TOKEN}\nAUTHORIZED_USERS=987654321\n`,
        'accounts.json': JSON.stringify({ accounts: [{ username: 'acc1', password: 'hunter2pass', games: [730] }] }),
        'data/tokens/acc1.token': 'aaa.bbb.ccc',
        ...files
    };
    for (const [name, content] of Object.entries(all)) {
        if (content === null) continue;
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), content, { mode: 0o600 });
    }
    fs.mkdirSync(path.join(dir, 'tools'));
    fs.copyFileSync(path.join(REPO, 'tools', 'doctor.js'), path.join(dir, 'tools', 'doctor.js'));
    // an empty PATH hides systemctl and git: the result must not depend on this machine
    const result = spawnSync(process.execPath, [path.join(dir, 'tools', 'doctor.js')], { encoding: 'utf8', env: { ...process.env, PATH: '', Path: '' } });
    for (const secret of SECRETS) assert.ok(!(result.stdout + result.stderr).includes(secret), `the output has "${secret}"`);
    assert.strictEqual(result.stderr, '');
    return { code: result.status, out: result.stdout };
}

test('a good installation passes', t => {
    const { code, out } = install(t);
    assert.ok(!out.includes('❌'), out);
    assert.strictEqual(code, 0);
    assert.match(out, /1 account, 1 saved session/);
});

test('works without node_modules and says what is missing', t => {
    const { code, out } = install(t, { 'node_modules/lib/package.json': null, 'node_modules/lib/index.js': null });
    assert.strictEqual(code, 1);
    assert.match(out, /❌ Libraries: 1 missing: lib/);
});

test('a library that is installed but does not load', t => {
    const { code, out } = install(t, { 'node_modules/lib/index.js': 'require("./gone");' });
    assert.strictEqual(code, 1);
    assert.match(out, /❌ Libraries: cannot be loaded: lib/);
});

test('damaged accounts.json: gives the line, never the content', t => {
    const { code, out } = install(t, { 'accounts.json': '{"accounts":[\n{"username":"acc1","password":hunter2pass}]}' });
    assert.strictEqual(code, 1);
    assert.match(out, /❌ accounts\.json: not valid JSON/);
});

test('damaged accounts.json with a good .bak is only a warning', t => {
    const { code, out } = install(t, { 'accounts.json': '', 'accounts.json.bak': '{"accounts":[]}' });
    assert.strictEqual(code, 0);
    assert.match(out, /⚠️ accounts\.json: empty/);
});

test('missing or wrong .env values', t => {
    const { code, out } = install(t, { '.env': 'TELEGRAM_TOKEN=nope\n' });
    assert.strictEqual(code, 1);
    assert.match(out, /does not look like a bot token; AUTHORIZED_USERS is missing/);
});

test('a source file with a syntax error', t => {
    const { code, out } = install(t, { 'src/app.js': 'const = 1;' });
    assert.strictEqual(code, 1);
    assert.match(out, /damaged or missing: src.app\.js/);
});

test('account problems are described without names', t => {
    const { out } = install(t, {
        'accounts.json': JSON.stringify({ accounts: [{ username: 'acc1', password: 'x', games: [] }, { username: 'ACC1', games: [1], sharedSecret: 'bad' }, null] })
    });
    assert.match(out, /account #2 is repeated/);
    assert.match(out, /account #2 has an invalid shared secret/);
    assert.match(out, /account #3 has no username/);
    assert.match(out, /account #1 has no games/);
});

test('files with passwords that others can read', { skip: process.platform !== 'linux' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'tools'));
    fs.copyFileSync(path.join(REPO, 'tools', 'doctor.js'), path.join(dir, 'tools', 'doctor.js'));
    fs.writeFileSync(path.join(dir, '.env'), '');
    fs.chmodSync(path.join(dir, '.env'), 0o644);
    const { stdout } = spawnSync(process.execPath, [path.join(dir, 'tools', 'doctor.js')], { encoding: 'utf8', env: { PATH: '' } });
    assert.match(stdout, /other users can read: \.env/);
});
