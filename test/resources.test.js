'use strict';
// Looks for leaks: runs the real bot with 20 accounts of 32 games, breaks the connections over and
// over with accelerated timers and checks that memory, sessions, listeners and timers stay the same.
// Prints the figures. They are from the computer running the test, not from a Raspberry Pi.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn } = require('child_process');

const ACCOUNTS = 20;
const GAMES = 32;
const WARMUP = 6;
const ROUNDS = 20;
const MB = 1024 * 1024;

if (process.argv[2] === '--child') {
    child().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
} else {
    test('20 accounts with 32 games: nothing grows after many reconnections', { timeout: 60000 }, async () => {
        // the same heap limit as steambot.service; --expose-gc allows measuring what is really kept
        const { code, out, err } = await new Promise((resolve, reject) => {
            const proc = spawn(process.execPath, ['--expose-gc', '--max-old-space-size=192', __filename, '--child'], { cwd: path.join(__dirname, '..') });
            let stdout = '', stderr = '';
            proc.stdout.on('data', d => { stdout += d; });
            proc.stderr.on('data', d => { stderr += d; });
            const timer = setTimeout(() => proc.kill('SIGKILL'), 55000);
            proc.on('error', reject);
            proc.on('close', c => { clearTimeout(timer); resolve({ code: c, out: stdout, err: stderr }); });
        });
        const line = out.split('\n').find(l => l.startsWith('RESULT '));
        assert.ok(line, `the bot did not finish (exit ${code})\n${out.slice(-2000)}\n${err.slice(-3000)}`);
        const r = JSON.parse(line.slice(7));
        console.log(`   ${process.platform} ${process.arch}, Node ${process.version} (not a Raspberry Pi):`);
        for (const [label, value] of r.figures) console.log(`   ${label.padEnd(44)} ${value}`);

        const { before, after } = r;
        assert.strictEqual(r.online, ACCOUNTS, 'every account is back online at the end');
        assert.deepStrictEqual(r.problems, [], 'the fake Steam or Telegram saw a mistake');
        assert.deepStrictEqual(r.errors, [], 'unexpected errors');
        assert.ok(r.replaced >= ACCOUNTS * 2, `only ${r.replaced} sessions were replaced: the test did not test anything`);
        assert.strictEqual(after.clients, ACCOUNTS, 'replaced Steam sessions are still in memory');
        assert.deepStrictEqual(after.listeners, before.listeners, 'event listeners changed');
        // a few short timers may be running at the moment of the measurement
        assert.ok(after.timers <= before.timers + ACCOUNTS, `timers went from ${before.timers} to ${after.timers}`);
        assert.ok(after.heap - before.heap < 6, `the heap grew ${(after.heap - before.heap).toFixed(1)} MB`);
        assert.ok(after.rss - before.rss < 45, `RSS grew ${(after.rss - before.rss).toFixed(1)} MB`);
        assert.ok(after.heap < 120, `the heap is ${after.heap.toFixed(1)} MB of 192`);
    });
}

async function child() {
    const { createSandbox, waitFor, sleep } = require('./helpers/sandbox');
    // the helper keeps every log line for its checks, which would look like a leak of the bot
    const write = process.stdout.write.bind(process.stdout);
    let logLines = 0;
    process.stdout.write = (chunk, ...rest) => {
        if (typeof chunk === 'string' && /^\[\d{4}-\d\d-\d\dT/.test(chunk)) { logLines++; return true; }
        return write(chunk, ...rest);
    };
    const errors = [];
    process.on('unhandledRejection', e => errors.push(String((e && e.stack) || e)));
    process.on('uncaughtException', e => errors.push(String((e && e.stack) || e)));

    // counts every timer, also the ones that do not hold the process
    const timers = new Set();
    require('async_hooks').createHook({
        init(id, type) { if (type === 'Timeout') timers.add(id); },
        destroy(id) { timers.delete(id); }
    }).enable();

    const names = Array.from({ length: ACCOUNTS }, (_, i) => `acc${i + 1}`);
    const owned = Array.from({ length: GAMES }, (_, i) => ({ appid: 1000 + i, name: `Some Game With A Name ${i}`, playtime_forever: 600 }));
    const sb = await createSandbox({
        accounts: names.map(username => ({ username, password: 'pw', games: owned.map(g => g.appid) })),
        steam: Object.fromEntries(names.map(n => [n, { owned: owned.map(g => ({ ...g })), minutesPerSecond: 60 }])),
        timers: {
            loginGap: 1, probeInterval: 150, probeTimeout: 100, gamesRefresh: 100, watchdogInterval: 150,
            hoursFirst: 100, hoursInterval: 250, inboxPoll: 100, healthInterval: 200, appTick: 200, memoryLog: 200, resetDelay: 50
        }
    });
    const { ctx, steam, telegram } = sb;

    // Every session ever created, held weakly: what is still there after a collection is a leak
    const refs = [];
    const known = new WeakSet();
    let created = 0;
    function forgetFakes() {
        for (const c of steam.clients) {
            if (known.has(c)) continue;
            known.add(c);
            refs.push(new WeakRef(c));
            created++;
        }
        // the fakes keep a record of everything for other tests
        steam.clients.length = 0;
        steam.logins.length = 0;
        for (const n of names) if (steam.client(n)) steam.client(n).gamesLog.length = 0;
        telegram.clear();
    }
    const allOnline = what => waitFor(() => names.every(n => steam.client(n) && ctx.accounts.get(n).snapshot().connected), what, 15000);

    async function measure(expected) {
        // a replaced session is closed for good some seconds later; wait for that
        await waitFor(async () => {
            forgetFakes();
            global.gc();
            await sleep(50);
            return refs.filter(r => r.deref()).length <= expected;
        }, 'old sessions to be released', 8000).catch(() => { /* the count below reports it */ });
        await sleep(200);
        global.gc();
        await sleep(20);
        global.gc();
        const usage = process.memoryUsage();
        const count = emitter => emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0);
        return {
            heap: usage.heapUsed / MB, rss: usage.rss / MB, timers: timers.size,
            clients: refs.filter(r => r.deref()).length,
            listeners: { process: count(process), sessions: names.map(n => count(steam.client(n))) }
        };
    }

    async function round(i) {
        steam.setOnline(false);                               // the internet goes away and comes back
        await sleep(20);
        steam.setOnline(true);
        await allOnline('reconnection');
        if (i % 2) {
            ctx.accounts.restart(ctx.accounts.list());        // every session is replaced
            const old = names.map(n => steam.client(n));
            await waitFor(() => names.every((n, k) => steam.client(n) && steam.client(n) !== old[k]), 'new sessions', 15000);
            await allOnline('login after a restart');
        }
        if (i % 3 === 0) for (const text of ['/status', '/hours', '/listgames', '/dashboard', '/health', '/statistics', '/account acc1']) await sb.cmd(text, { quiet: 10 });
        await ctx.stats.collect();
        ctx.health.report();
        forgetFakes();
    }

    await allOnline('first login');
    for (let i = 0; i < WARMUP; i++) await round(i);
    const before = await measure(ACCOUNTS);
    const createdBefore = created;

    const started = performance.now();
    const cpu = process.cpuUsage();
    for (let i = 0; i < ROUNDS; i++) await round(i);
    const seconds = (performance.now() - started) / 1000;
    const busy = process.cpuUsage(cpu);
    const after = await measure(ACCOUNTS);

    // how expensive the jobs that repeat all day are
    const time = async (n, fn) => { const t = performance.now(); for (let i = 0; i < n; i++) await fn(); return `${((performance.now() - t) / n).toFixed(2)} ms`; };
    const fs = require('fs');
    const size = name => `${(fs.statSync(sb.file(name)).size / 1024).toFixed(1)} KB`;
    ctx.stats.flush();
    const mb = v => `${v.toFixed(1)} MB`;
    const figures = [
        ['accounts / games', `${ACCOUNTS} / ${ACCOUNTS * GAMES}`],
        ['heap before -> after', `${mb(before.heap)} -> ${mb(after.heap)}`],
        ['RSS before -> after (with the fake servers)', `${mb(before.rss)} -> ${mb(after.rss)}`],
        ['timers before -> after', `${before.timers} -> ${after.timers}`],
        ['sessions replaced / still in memory', `${created - createdBefore} / ${after.clients - ACCOUNTS}`],
        ['listeners per session', String(Math.max(...after.listeners.sessions))],
        ['CPU during the stress', `${((busy.user + busy.system) / 1000 / ROUNDS).toFixed(0)} ms per round (${ROUNDS} rounds in ${seconds.toFixed(1)} s)`],
        ['log lines', String(logLines)],
        ['stats.global()', await time(50, () => ctx.stats.global())],
        ['health.report()', await time(20, () => ctx.health.report())],
        ['hours.json / stats.json', `${size('data/hours.json')} / ${size('data/stats.json')}`]
    ];
    const online = names.filter(n => steam.client(n)).length;
    const problems = [...new Set([...steam.problems, ...telegram.problems])];
    await sb.close();
    process.stdout.write(`RESULT ${JSON.stringify({ figures, before, after, online, problems, errors, replaced: created - createdBefore })}\n`);
}
