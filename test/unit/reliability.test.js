'use strict';
// store.js, events.js and updater.js. The boot guard and update.sh are tested with real git
// repositories in test/update.test.sh.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const store = require('../../src/store');
const guard = require('../../src/bootguard');
const { createEvents } = require('../../src/events');
const { createUpdater } = require('../../src/updater');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const HOUR = 60 * 60 * 1000;

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-unit-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
}

// ---------- store ----------
test('store: writes, reads back and leaves no temporary file', t => {
    const file = path.join(tempDir(t), 'a.json');
    store.writeJson(file, { a: 'é🎮' });
    assert.deepStrictEqual(store.readJson(file), { a: 'é🎮' });
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['a.json']);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
});

test('store: a damaged file never replaces a good backup', t => {
    const file = path.join(tempDir(t), 'a.json');
    store.writeJson(file, { n: 1 }, { backup: true });
    assert.ok(!fs.existsSync(`${file}.bak`));
    store.writeJson(file, { n: 2 }, { backup: true });
    assert.deepStrictEqual(store.readJson(`${file}.bak`), { n: 1 });
    for (const damaged of ['', '{"n":']) {
        fs.writeFileSync(file, damaged);
        store.writeJson(file, { n: 3 }, { backup: true });
        assert.deepStrictEqual(store.readJson(`${file}.bak`), { n: 1 });
    }
});

test('store: a failed write keeps the old file and removes the partial copy', t => {
    const file = path.join(tempDir(t), 'a.json');
    store.writeJson(file, { n: 1 });
    const real = fs.fsyncSync;
    fs.fsyncSync = () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
    try {
        assert.throws(() => store.writeJson(file, { n: 2 }), /no space/);
    } finally {
        fs.fsyncSync = real;
    }
    assert.deepStrictEqual(store.readJson(file), { n: 1 });
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['a.json']);
});

test('store: fallback for missing and damaged files, BOM accepted', t => {
    const file = path.join(tempDir(t), 'a.json');
    assert.strictEqual(store.readJson(file, null), null);
    assert.throws(() => store.readJson(file));
    fs.writeFileSync(file, '{');
    assert.deepStrictEqual(store.readJson(file, {}), {});
    fs.writeFileSync(file, '\uFEFF{"a":1}');
    assert.deepStrictEqual(store.readJson(file), { a: 1 });
});

// ---------- events ----------
function eventsCtx(dir, extra) {
    const warnings = [];
    const log = Object.assign(() => {}, { warn: m => warnings.push(m), error() {} });
    return { warnings, log, config: { paths: { events: path.join(dir, 'events.json') } }, redact: { clean: s => s.replace('hunter2', '•••') }, ...extra };
}

test('events: newest first, filters, pages and redaction', t => {
    const events = createEvents(eventsCtx(tempDir(t)));
    events.add('login', 'one', { account: 'acc1' });
    events.add('error', 'password hunter2', { account: 'Acc1', level: 'error' });
    events.add('system', 'three');
    assert.deepStrictEqual(events.list().items.map(e => e.text), ['three', 'password •••', 'one']);
    assert.strictEqual(events.list({ account: 'ACC1' }).total, 2);
    assert.strictEqual(events.list({ level: 'error' }).items[0].type, 'error');
    const page = events.list({ limit: 1, offset: 1 });
    assert.deepStrictEqual([page.total, page.items[0].text], [3, 'password •••']);
    assert.strictEqual(events.count({ account: 'acc1', type: 'login', sinceMs: HOUR }), 1);
});

test('events: one write for many events, kept after a restart, 500 at most', async t => {
    const dir = tempDir(t);
    const file = path.join(dir, 'events.json');
    const events = createEvents(eventsCtx(dir, { timers: { eventsWrite: 50 } }));
    for (let i = 0; i < 600; i++) events.add('system', `n${i}`);
    assert.ok(!fs.existsSync(file));
    await sleep(200);
    const again = createEvents(eventsCtx(dir));
    assert.strictEqual(again.list().total, 500);
    assert.strictEqual(again.list().items[0].text, 'n599');
    const before = fs.statSync(file).mtimeMs;
    again.flush();
    assert.strictEqual(fs.statSync(file).mtimeMs, before, 'nothing new, nothing written');
});

test('events: a damaged file or a full disk does not stop the bot', t => {
    const dir = tempDir(t);
    fs.writeFileSync(path.join(dir, 'events.json'), '{"events":[null,5,{"t":1}');
    const ctx = eventsCtx(dir);
    assert.strictEqual(createEvents(ctx).list().total, 0);
    ctx.config.paths.events = path.join(dir, 'missing-folder', 'events.json');
    const events = createEvents(ctx);
    events.add('system', 'x');
    events.flush();
    events.flush();
    assert.strictEqual(ctx.warnings.length, 1, 'logged once');
    fs.mkdirSync(path.join(dir, 'missing-folder'));
    events.flush();
    assert.strictEqual(store.readJson(ctx.config.paths.events).events.length, 1);
});

// ---------- updater ----------
function repo(t, script = 'echo done') {
    const dir = tempDir(t);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    git('init', '-q');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'data/\n');
    fs.writeFileSync(path.join(dir, 'update.sh'), `#!/bin/bash\n${script}\n`);
    fs.mkdirSync(path.join(dir, 'data'));
    git('add', '-A');
    git('commit', '-qm', 'first');
    const first = git('log', '-1', '--format=%h %s');
    git('commit', '-q', '--allow-empty', '-m', 'second');
    return { dir, git, first, second: git('log', '-1', '--format=%h %s'), commit: git('rev-parse', 'HEAD') };
}

function updaterCtx(dir, timers) {
    const told = [], recorded = [], exits = [];
    const log = Object.assign(() => {}, { warn() {}, error() {} });
    return {
        told, recorded, exits, log, failedServices: {},
        config: { version: 'v2.0.0', paths: { root: dir } },
        timers: { healthyAfter: 60, ...timers },
        events: { add: (type, text) => recorded.push(text), flush() {} },
        notify: async (type, text) => { told.push(text); },
        exit: code => exits.push(code)
    };
}
const versionFile = dir => path.join(dir, 'data', 'version');

test('updater: result codes, last lines, one at a time', async t => {
    const { dir } = repo(t, 'for i in 1 2 3 4 5 6 7 8 9 10; do echo "line $i"; done; sleep 0.3; exit 10');
    const updater = createUpdater(updaterCtx(dir));
    const first = updater.run();
    assert.strictEqual(updater.running, true);
    assert.deepStrictEqual(await updater.run(), { code: 1, out: 'An update is already running.' });
    const result = await first;
    assert.strictEqual(result.code, 10);
    assert.ok(result.out.startsWith('line 3') && result.out.endsWith('line 10'));
    assert.strictEqual(updater.running, false);
});

test('updater: an update that hangs is stopped', async t => {
    const { dir } = repo(t, 'exec sleep 5');
    const ctx = updaterCtx(dir, { updateTimeout: 500 });
    const { code, out } = await createUpdater(ctx).run();
    assert.notStrictEqual(code, 0);
    assert.match(out, /took too long/);
    assert.match(ctx.recorded[0], /Update failed/);
});

test('updater: a new version is announced once and confirmed when it keeps running', async t => {
    const { dir, first, second, commit } = repo(t);
    fs.writeFileSync(versionFile(dir), first);
    let ctx = updaterCtx(dir);
    let updater = createUpdater(ctx);
    updater.start();
    assert.deepStrictEqual(ctx.told, [`🆕 Bot updated to v2.0.0: ${second}`]);
    assert.strictEqual(fs.readFileSync(versionFile(dir), 'utf8'), first, 'not confirmed yet');
    updater.stop();

    ctx = updaterCtx(dir);
    updater = createUpdater(ctx);
    updater.start();
    assert.deepStrictEqual(ctx.told, []);
    await sleep(700);
    assert.strictEqual(fs.readFileSync(versionFile(dir), 'utf8'), second);
    const info = updater.info();
    assert.deepStrictEqual([info.commit, info.subject, info.pending], [commit.slice(0, info.commit.length), 'second', null]);
    assert.deepStrictEqual(info.history.map(h => h.status), ['installed']);
});

test('updater: first install, nothing to announce', async t => {
    const { dir, second } = repo(t);
    const ctx = updaterCtx(dir);
    createUpdater(ctx).start();
    await sleep(700);
    assert.deepStrictEqual(ctx.told, []);
    assert.strictEqual(fs.readFileSync(versionFile(dir), 'utf8'), second);
});

test('updater: a new version without Telegram is not confirmed, unless the network is to blame', async t => {
    const { dir, first, second } = repo(t);
    fs.writeFileSync(versionFile(dir), first);
    const ctx = updaterCtx(dir);
    ctx.failedServices.Telegram = 'x.start is not a function';
    createUpdater(ctx).start();
    await sleep(700);
    assert.deepStrictEqual(ctx.exits, [1]);
    assert.strictEqual(fs.readFileSync(versionFile(dir), 'utf8'), first);

    const offline = updaterCtx(dir);
    offline.failedServices.Telegram = 'getaddrinfo ENOTFOUND api.telegram.org';
    createUpdater(offline).start();
    await sleep(700);
    assert.deepStrictEqual(offline.exits, []);
    assert.strictEqual(fs.readFileSync(versionFile(dir), 'utf8'), second);
});

test('updater: works without a git folder', async t => {
    const dir = tempDir(t);
    const updater = createUpdater(updaterCtx(dir));
    updater.start();
    assert.deepStrictEqual([updater.info().commit, updater.info().history], ['', []]);
    updater.stop();
});

test('boot guard: a longer short hash of the same commit is not a new version', t => {
    const { dir, commit } = repo(t);
    fs.writeFileSync(versionFile(dir), `${commit.slice(0, 5)} second`);
    assert.deepStrictEqual(guard.begin(dir), { exit: false });
    assert.ok(!fs.existsSync(path.join(dir, 'data', 'boot.json')));
});

test('boot guard: finds node and npm when PATH does not have them', () => {
    const real = process.env.PATH;
    process.env.PATH = '/nowhere';
    try {
        const key = Object.keys(guard.environment()).find(k => k.toUpperCase() === 'PATH');
        assert.ok(guard.environment()[key].split(path.delimiter).includes(path.dirname(process.execPath)));
    } finally {
        process.env.PATH = real;
    }
});
