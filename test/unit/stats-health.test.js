'use strict';
const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPaths } = require('../../src/config');
const { createStats, spread, dayNumber } = require('../../src/stats');
const { createHealth } = require('../../src/health');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const FREE = new Map([[730, 'Counter-Strike 2'], [570, 'Dota 2']]);
const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

function sandbox({ accounts = { acc1: { 10: 100 } }, now = at(2026, 3, 10, 12) } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-stats-'));
    dirs.push(dir);
    const paths = buildPaths(dir);
    fs.mkdirSync(paths.data);
    const logs = [];
    const say = m => logs.push(m);
    // `steam` is what Steam answers: name -> { id: minutes }; null = no answer
    const steam = JSON.parse(JSON.stringify(accounts));
    let list = Object.keys(steam).map(username => ({ username, games: Object.keys(steam[username] || { 10: 0 }).map(Number) }));
    const clock = { wall: now, up: 1000, now() { return this.wall; }, mono() { return this.up; } };
    const ctx = {
        config: { paths, version: 'v2.0.0' }, shuttingDown: false, clock,
        timers: { hoursFirst: 10, hoursInterval: 1000 },
        log: Object.assign(m => say(m), { warn: say, info: say, error: say }),
        accounts: { list: () => list },
        library: {
            isFree: id => FREE.has(id), name: id => FREE.get(id) || null,
            async fetchOwned(acc) {
                const answer = steam[acc.username];
                if (answer instanceof Error) throw answer;
                if (!answer) return null;
                return { games: acc.games, owned: new Map(acc.games.filter(id => id in answer).map(id => [id, { appid: id, name: `Game ${id}`, playtime_forever: answer[id] }])) };
            }
        }
    };
    const sb = {
        ctx, steam, logs, paths, clock, stats: createStats(ctx),
        account: name => list.find(a => a.username === name),
        remove: name => { list = list.filter(a => a.username !== name); },
        pass: ms => { clock.wall += ms; clock.up += ms; },
        read: name => JSON.parse(fs.readFileSync(paths[name], 'utf8')),
        restart: ({ offFor = 0 } = {}) => { clock.wall += offFor; clock.up = 5; sb.stats = createStats(ctx); }
    };
    return sb;
}
const byDay = (stats, name, n) => Object.fromEntries(stats.series(name, n).filter(d => d.minutes).map(d => [d.day, d.minutes]));

test('hours.json has the same content as v1', async () => {
    const sb = sandbox({ accounts: { acc1: { 10: 90, 730: 5 } } });
    sb.account('acc1').games = [10, 570, 999, 730];
    await sb.stats.collect();
    const t = sb.clock.wall;
    assert.strictEqual(fs.readFileSync(sb.paths.hours, 'utf8'), JSON.stringify({
        updated: t, accounts: { acc1: { updated: t, games: [
            { id: 10, name: 'Game 10', minutes: 90 },
            { id: 570, name: 'Dota 2', minutes: 0 },
            { id: 999, name: null, minutes: null, notOwned: true },
            { id: 730, name: 'Game 730', minutes: 5 }
        ] } }
    }));
});

test('an account that does not answer keeps its last hours, a removed one leaves the file', async () => {
    const sb = sandbox({ accounts: { acc1: { 10: 90 }, acc2: { 10: 5 }, acc3: { 10: 7 } } });
    await sb.stats.collect();
    sb.steam.acc1 = null;
    sb.steam.acc2 = new Error('no response from Steam');
    sb.remove('acc3');
    sb.pass(30 * MIN);
    await sb.stats.collect();
    const { accounts, updated } = sb.read('hours');
    assert.deepStrictEqual(Object.keys(accounts), ['acc1', 'acc2']);
    assert.strictEqual(accounts.acc1.games[0].minutes, 90);
    assert.strictEqual(accounts.acc1.updated, updated - 30 * MIN);
    assert.ok(sb.logs.some(l => l.includes('acc2') && l.includes('no response')));
});

test('the first reading is not gained time; later ones are', async () => {
    const sb = sandbox();
    assert.strictEqual(sb.stats.forAccount('acc1').total, null);
    assert.strictEqual(sb.stats.forAccount('acc1').today, null);
    await sb.stats.collect();
    assert.strictEqual(sb.stats.forAccount('ACC1').today, 0);
    sb.steam.acc1[10] = 130;
    sb.account('acc1').games.push(20);
    sb.steam.acc1[20] = 9000;
    sb.pass(30 * MIN);
    await sb.stats.collect();
    const s = sb.stats.forAccount('acc1');
    assert.deepStrictEqual([s.total, s.today, s.last7, s.last30], [9130, 30, 30, 30]);
    assert.deepStrictEqual(s.games.map(g => [g.id, g.minutes, g.today]), [[20, 9000, 0], [10, 130, 30]]);
});

test('time around midnight goes to the right day', async () => {
    const sb = sandbox({ now: at(2026, 3, 10, 23, 40) });
    await sb.stats.collect();
    sb.steam.acc1[10] += 30;
    sb.pass(30 * MIN);
    await sb.stats.collect();
    assert.deepStrictEqual(byDay(sb.stats, 'acc1', 5), { '2026-03-10': 20, '2026-03-11': 10 });
    assert.strictEqual(sb.stats.forAccount('acc1').today, 10);
    assert.strictEqual(sb.stats.forAccount('acc1').games[0].last7, 30);
});

test('days without the bot are filled in, and the sum stays exact', async () => {
    const sb = sandbox({ now: at(2026, 3, 10, 12) });
    await sb.stats.collect();
    sb.steam.acc1[10] += 1001;
    sb.restart({ offFor: 3 * DAY });
    await sb.stats.collect();
    const days = byDay(sb.stats, 'acc1', 10);
    assert.deepStrictEqual(Object.keys(days), ['2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13']);
    assert.strictEqual(Object.values(days).reduce((a, b) => a + b), 1001);
});

test('after months away the difference is not invented as recent hours', async () => {
    const sb = sandbox();
    await sb.stats.collect();
    sb.steam.acc1[10] += 50000;
    sb.restart({ offFor: 100 * DAY });
    await sb.stats.collect();
    assert.strictEqual(sb.stats.forAccount('acc1').last30, 0);
    assert.strictEqual(sb.stats.forAccount('acc1').total, 50100);
    sb.steam.acc1[10] += 30;
    sb.pass(30 * MIN);
    await sb.stats.collect();
    assert.strictEqual(sb.stats.forAccount('acc1').today, 30);
});

test('a restart or crash loses nothing, even with the history written every 2 hours', async () => {
    const sb = sandbox({ now: at(2026, 3, 10, 6) });
    for (let i = 0; i < 6; i++) { await sb.stats.collect(); sb.steam.acc1[10] += 30; sb.pass(30 * MIN); }
    sb.restart();          // no stop(): a power cut
    await sb.stats.collect();
    assert.strictEqual(sb.stats.forAccount('acc1').today, 180);
});

test('few writes: the history every 2 hours and on a new day', async () => {
    const sb = sandbox({ now: at(2026, 3, 10, 0, 5) });
    let writes = 0, last = 0;
    for (let i = 0; i < 48; i++) {
        await sb.stats.collect();
        const { mtimeMs, ino } = fs.statSync(sb.paths.stats);
        if (mtimeMs + ino !== last) { writes++; last = mtimeMs + ino; }
        sb.steam.acc1[10] += 30;
        sb.pass(30 * MIN);
    }
    assert.ok(writes <= 13, `${writes} writes`);
});

test('upgrade from v1: its hours.json is the starting point', async () => {
    const sb = sandbox({ accounts: { acc1: { 10: 160 } } });
    fs.writeFileSync(sb.paths.hours, JSON.stringify({ updated: sb.clock.wall - HOUR, accounts: { acc1: { updated: sb.clock.wall - HOUR, games: [{ id: 10, name: 'x', minutes: 100 }] } } }));
    sb.restart();
    assert.strictEqual(sb.stats.forAccount('acc1').total, 100);
    await sb.stats.collect();
    assert.strictEqual(sb.stats.forAccount('acc1').today, 60);
});

test('a changed clock does not lose or multiply hours', async () => {
    const sb = sandbox({ now: at(2026, 3, 10, 12) });
    await sb.stats.collect();
    for (const jump of [400 * DAY, -400 * DAY, -3 * HOUR, 3 * HOUR]) {
        sb.steam.acc1[10] += 30;
        sb.pass(30 * MIN);
        sb.clock.wall += jump;
        await sb.stats.collect();
    }
    sb.clock.wall = at(2026, 3, 10, 15);
    // one reading was made in the "future": it stays there, the others are today
    assert.strictEqual(sb.stats.forAccount('acc1').today, 90);
    // clock not set yet after a boot: nothing is recorded under 1970, and nothing is lost
    sb.steam.acc1[10] += 30;
    sb.clock.wall = 5000;
    await sb.stats.collect();
    sb.clock.wall = at(2026, 3, 10, 16);
    await sb.stats.collect();
    assert.strictEqual(sb.stats.forAccount('acc1').today, 120);
});

test('totals that go down and incomplete answers never create hours', async () => {
    const sb = sandbox({ accounts: { acc1: { 10: 500, 730: 5000 } } });
    await sb.stats.collect();
    const step = async change => { Object.assign(sb.steam.acc1, change); sb.pass(30 * MIN); await sb.stats.collect(); };
    await step({ 10: 400 });
    delete sb.steam.acc1[730];         // Steam leaves the free game out once
    await step({});
    await step({ 730: 5010 });
    const s = sb.stats.forAccount('acc1');
    assert.strictEqual(s.today, 10);
    // first seen as "0" because Steam left it out, then it shows its real total
    const two = sandbox({ accounts: { acc1: { 730: 1 } } });
    delete two.steam.acc1[730];
    await two.stats.collect();
    two.steam.acc1[730] = 8000;
    two.pass(30 * MIN);
    await two.stats.collect();
    assert.strictEqual(two.stats.forAccount('acc1').today, 0);
});

test('a removed game keeps its hours in the account; added again it starts anew', async () => {
    const sb = sandbox({ accounts: { acc1: { 10: 100, 20: 0 } } });
    await sb.stats.collect();
    sb.steam.acc1[10] = 130;
    sb.pass(30 * MIN);
    await sb.stats.collect();
    sb.account('acc1').games = [20];
    sb.steam.acc1[10] = 400;
    sb.pass(30 * MIN);
    await sb.stats.collect();
    let s = sb.stats.forAccount('acc1');
    assert.deepStrictEqual([s.today, s.games.length], [30, 1]);
    sb.account('acc1').games = [20, 10];
    sb.pass(30 * MIN);
    await sb.stats.collect();
    s = sb.stats.forAccount('acc1');
    assert.strictEqual(s.today, 30);
    assert.strictEqual(s.games.find(g => g.id === 10).today, 30);
    sb.account('acc1').games = [];
    await sb.stats.collect();
    assert.deepStrictEqual(sb.read('hours').accounts, {});
    assert.strictEqual(sb.stats.forAccount('acc1').today, 30);
});

test('the history has a limited size', async () => {
    const sb = sandbox({ now: at(2025, 1, 1, 12) });
    for (let i = 0; i < 450; i++) { await sb.stats.collect(); sb.steam.acc1[10] += 60; sb.pass(DAY); }
    const { days, accounts } = sb.read('stats');
    assert.strictEqual(days.length, 400);
    assert.strictEqual(accounts.acc1.days.length, 400);
    assert.strictEqual(accounts.acc1.games[10].days.length, 35);
    assert.strictEqual(sb.stats.forAccount('acc1').last7, 5 * 60 + 30);   // nothing read today, and yesterday only up to noon
    assert.strictEqual(sb.stats.series('acc1', 30).length, 30);
});

test('damaged files start a new history instead of stopping the bot', async () => {
    const sb = sandbox();
    for (const content of ['{"days":[1,', '[]', '{"days":[5,3],"accounts":{}}', '{"days":[1],"accounts":{"acc1":null,"acc2":{"days":["x"],"games":{"1":7}}}}']) {
        fs.writeFileSync(sb.paths.stats, content);
        fs.writeFileSync(sb.paths.hours, content);
        sb.restart();
        await sb.stats.collect();
        assert.strictEqual(sb.stats.forAccount('acc1').total, 100);
    }
    assert.ok(sb.logs.some(l => l.includes('history starts again')));
});

test('global, series, rename and forget', async () => {
    const sb = sandbox({ accounts: { acc1: { 10: 100, 20: 5 }, acc2: { 10: 50 }, acc3: null } });
    await sb.stats.collect();
    sb.steam.acc1[10] += 20; sb.steam.acc2[10] += 10;
    sb.pass(30 * MIN);
    await sb.stats.collect();
    const g = sb.stats.global();
    assert.deepStrictEqual([g.total, g.today, g.accounts.length], [185, 30, 3]);
    assert.deepStrictEqual(g.topGames[0], { id: 10, name: 'Game 10', minutes: 180 });
    assert.strictEqual(g.accounts[2].total, null);
    assert.strictEqual(sb.stats.series(null, 7).pop().minutes, 30);
    sb.stats.rename('acc2', 'other');
    assert.strictEqual(sb.stats.forAccount('other').today, 10);
    sb.stats.forget('acc1');
    assert.deepStrictEqual(Object.keys(sb.read('hours').accounts), ['other']);
    assert.deepStrictEqual(Object.keys(sb.read('stats').accounts), ['other']);
});

test('collect during a collect reads once more; a removed account does not come back', async () => {
    const sb = sandbox();
    let calls = 0;
    const fetch = sb.ctx.library.fetchOwned;
    sb.ctx.library.fetchOwned = async acc => { calls++; await new Promise(r => setTimeout(r, 10)); return fetch(acc); };
    const all = [sb.stats.collect(), sb.stats.collect(), sb.stats.collect()];
    await Promise.all(all);
    assert.strictEqual(calls, 2);
    const pending = sb.stats.collect();
    sb.remove('acc1');
    sb.stats.forget('acc1');
    await pending;
    assert.deepStrictEqual(sb.read('hours').accounts, {});
    assert.strictEqual(sb.stats.forAccount('acc1').total, null);
});

test('a write that fails is logged and tried again', async () => {
    const sb = sandbox();
    fs.mkdirSync(sb.paths.stats + '.tmp');       // the temporary file can't be created
    await sb.stats.collect();
    assert.ok(sb.logs.some(l => l.includes('stats file')));
    fs.rmdirSync(sb.paths.stats + '.tmp');
    await sb.stats.collect();
    assert.ok(fs.existsSync(sb.paths.stats));
});

test('spread covers a day with 23 or 25 hours without a loop or a loss', () => {
    for (const [from, to] of [[at(2026, 3, 28, 22), at(2026, 3, 30, 3)], [at(2026, 10, 24, 22), at(2026, 10, 26, 3)]]) {
        const parts = spread(777, from, to);
        assert.strictEqual(parts.length, 3);
        assert.strictEqual(parts.reduce((s, [, m]) => s + m, 0), 777);
        assert.strictEqual(parts[2][0] - parts[0][0], 2);
    }
    assert.deepStrictEqual(spread(5, 10, 10), [[dayNumber(10), 5]]);
});

// ---------- health ----------
function healthSandbox({ host = {}, platform = 'linux', accounts = [], telegram = {}, info = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steambot-health-'));
    dirs.push(dir);
    const root = path.join(dir, 'host');
    const paths = buildPaths(path.join(dir, 'bot'));
    fs.mkdirSync(paths.data, { recursive: true });
    fs.mkdirSync(root);
    // ':' is not allowed in Windows file names: the firmware file is answered by the fake below
    let firmware = null;
    for (const [name, content] of Object.entries(host)) {
        if (name.includes(':')) { firmware = content; continue; }
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), content);
    }
    fs.writeFileSync(paths.env, 'X=1');
    fs.writeFileSync(paths.accounts, '{"accounts":[]}', { mode: 0o600 });
    fs.writeFileSync(path.join(paths.root, 'package.json'), JSON.stringify({ dependencies: { lib: '1.0.0' } }));
    const library = path.join(paths.root, 'node_modules', 'lib', 'package.json');
    fs.mkdirSync(path.dirname(library), { recursive: true });
    fs.writeFileSync(library, '{"version":"1.0.0"}');
    fs.mkdirSync(path.join(paths.root, '.git'));
    fs.chmodSync(paths.env, 0o600);
    const sent = [], events = [];
    const log = Object.assign(() => {}, { warn() {}, info() {}, error() {} });
    const ctx = {
        config: { paths, version: 'v2.0.0' }, timers: {}, log, failedServices: {},
        redact: { clean: t => String(t).replace('SECRET', '•••') },
        events: { add: (...a) => events.push(a) }, notify: async (...a) => { sent.push(a); },
        accounts: { list: () => accounts.map(a => ({ snapshot: () => ({ username: 'acc1', connected: true, problems: [], ...a }) })) },
        telegram: { status: () => ({ polling: true, lastOkAt: Date.now(), lastError: null, failures: 0, ...telegram }) },
        updater: { info: () => ({ version: 'v2.0.0', commit: 'abc1234', history: [], ...info }) }
    };
    const real = fs.readFileSync;
    const health = createHealth(ctx, { root, platform });
    const withFirmware = fn => (...args) => {
        fs.readFileSync = (file, ...rest) => (String(file).endsWith('get_throttled') && firmware !== null ? firmware : real(file, ...rest));
        try { return fn(...args); } finally { fs.readFileSync = real; }
    };
    return { ctx, paths, library, sent, events, health: { ...health, system: withFirmware(health.system), report: withFirmware(health.report), checkAlerts: withFirmware(health.checkAlerts) } };
}
const check = (sb, name) => sb.health.report().checks.find(c => c.name === name);
const THROTTLED = 'sys/devices/platform/soc/soc:firmware/get_throttled';
const PI = {
    'proc/meminfo': 'MemTotal:         439392 kB\nMemFree:           20000 kB\nMemAvailable:     256000 kB\n',
    'sys/class/thermal/thermal_zone0/temp': '47078\n', [THROTTLED]: '0\n'
};

test('system() reads a Pi', () => {
    const s = healthSandbox({ host: PI }).health.system();
    assert.deepStrictEqual([s.memTotalMB, s.memFreeMB, s.tempC, s.undervoltage], [429, 250, 47.1, false]);
    assert.ok(s.rssMB > 10 && s.heapMB > 0 && s.cpuPercent >= 0 && s.uptimeMs > 0 && s.hostUptimeMs > 0);
});

test('system() gives null for what this computer does not have', () => {
    const s = healthSandbox({ platform: 'win32' }).health.system();
    assert.deepStrictEqual([s.tempC, s.undervoltage, s.load1], [null, null, null]);
    assert.ok(s.memTotalMB > 0 && s.memFreeMB > 0);
    const r = healthSandbox({ platform: 'win32' }).health.report();
    assert.ok(!r.checks.some(c => c.name === 'Temperature' || c.name === 'Power'));
});

test('a healthy bot is ok, and every problem has a hint', () => {
    const good = healthSandbox({ host: PI, platform: 'win32', accounts: [{}] }).health.report();
    const notOk = good.checks.filter(c => c.level !== 'ok');
    // a computer running the tests may be short of disk, memory or git; nothing else may complain
    assert.deepStrictEqual(notOk.filter(c => !['Disk', 'Memory', 'Installation'].includes(c.name)), []);

    const long = Date.now() - HOUR;
    const bad = healthSandbox({
        host: { ...PI, 'proc/meminfo': 'MemTotal: 439392 kB\nMemAvailable: 9000 kB\n', 'sys/class/thermal/thermal_zone0/temp': '82000', [THROTTLED]: '50005' },
        accounts: [{ connected: false, offlineSince: long, problems: [{ level: 'warn', text: 'Waiting for a code', hint: '/code acc1 <code>' }] }],
        telegram: { lastOkAt: long, lastError: { message: 'bad SECRET' } },
        info: { history: [{ at: 2, status: 'rolled-back', note: 'crash' }, { at: 1, status: 'installed' }] }
    });
    fs.writeFileSync(bad.library, '{"version":"0.9.0"}');
    bad.ctx.failedServices.Backups = 'boom';
    const r = bad.health.report();
    assert.strictEqual(r.level, 'bad');
    const levels = Object.fromEntries(r.checks.map(c => [c.name, c.level]));
    for (const name of ['Telegram', 'Steam', 'Memory', 'Temperature', 'Power', 'Installation', 'Backups']) assert.strictEqual(levels[name], 'bad', name);
    for (const name of ['acc1', 'Last update']) assert.strictEqual(levels[name], 'warn', name);
    for (const c of r.checks) if (c.level !== 'ok') assert.ok(c.hint, `${c.name} has no hint`);
    assert.ok(!JSON.stringify(r).includes('SECRET'));
});

test('power: now and since the boot are told apart', () => {
    assert.strictEqual(check(healthSandbox({ host: { [THROTTLED]: '50000' } }), 'Power').level, 'warn');
    assert.strictEqual(check(healthSandbox({ host: { [THROTTLED]: '1' } }), 'Power').level, 'bad');
    assert.strictEqual(healthSandbox({ host: { [THROTTLED]: 'nonsense' } }).health.system().undervoltage, null);
});

test('damaged config files are reported without quoting them', () => {
    const sb = healthSandbox();
    fs.writeFileSync(sb.paths.accounts, '{"accounts":[{"password":"hunter22" oops');
    const c = check(sb, 'Config files');
    assert.strictEqual(c.level, 'bad');
    assert.match(c.text, /accounts\.json is not valid JSON/);
    assert.ok(!JSON.stringify(c).includes('hunter22'));
    fs.unlinkSync(sb.paths.env);
    assert.match(check(sb, 'Config files').text, /\.env is missing/);
});

test('a check that breaks does not break the report', () => {
    const sb = healthSandbox();
    sb.ctx.updater.info = () => { throw new Error('x'); };
    assert.strictEqual(check(sb, 'Last update').level, 'warn');
});

test('clock: a file from the future or no time from the internet', () => {
    const sb = healthSandbox({ host: { 'run/systemd/timesync/other': '' } });
    assert.strictEqual(check(sb, 'Clock').level, 'warn');
    fs.writeFileSync(sb.paths.hours, '{}');
    const future = Date.now() / 1000 + 86400;
    fs.utimesSync(sb.paths.hours, future, future);
    assert.strictEqual(check(sb, 'Clock').level, 'bad');
});

test('the owner is told once about a problem of the Pi', async () => {
    const sb = healthSandbox({ host: { ...PI, 'sys/class/thermal/thermal_zone0/temp': '85000' } });
    await sb.health.checkAlerts();
    await sb.health.checkAlerts();
    const hot = sb.sent.filter(([type, text]) => type === 'system' && text.includes('85 °C'));
    assert.strictEqual(hot.length, 1);
    assert.ok(sb.events.length >= 1);
});
