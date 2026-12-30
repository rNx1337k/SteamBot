'use strict';
// Runs every test suite in parallel and prints a short summary. Exit code 1 when something fails.
//   node test/run.js            all of them
//   node test/run.js steam cmd  only the files whose name contains one of these words
//   SHOW_LOG=1 node test/run.js shows the log of the bot in the output of the suites that fail
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SUITE_TIMEOUT = 4 * 60 * 1000;
const root = path.join(__dirname, '..');
const words = process.argv.slice(2).map(w => w.toLowerCase());

const list = dir => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.test.js')).map(f => path.join(dir, f)) : []);

function findBash() {
    // on Windows, plain "bash" may be WSL, which does not see these files: prefer the one of Git
    const candidates = process.platform === 'win32'
        ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']
        : ['bash'];
    return candidates.find(b => spawnSync(b, ['-c', 'exit 0']).status === 0) || null;
}

const suites = [...list(__dirname), ...list(path.join(__dirname, 'unit'))].map(file => ({
    name: path.relative(__dirname, file).replace(/\\/g, '/'), command: process.execPath,
    // resources.test.js forces garbage collections to find leaks
    args: ['--expose-gc', file],
    // measures CPU and memory: it must not share the machine with the others
    alone: path.basename(file) === 'resources.test.js'
}));
const skipped = [];
const updateTest = path.join(__dirname, 'update.test.sh');
if (fs.existsSync(updateTest)) {
    const bash = findBash();
    const script = updateTest.replace(/\\/g, '/');
    // starting programs is very slow on Windows (4 minutes in total): there, every scenario runs on its own
    const scenarios = process.platform === 'win32' ? [...fs.readFileSync(updateTest, 'utf8').matchAll(/\bscenario "([^"]+)"/g)].map(m => m[1]) : [];
    if (bash) suites.push({ name: 'update.test.sh', command: bash, args: [script], parts: scenarios });
    else skipped.push('update.test.sh (bash not found)');
}
const selected = suites.filter(s => !words.length || words.some(w => s.name.toLowerCase().includes(w)));
const jobs = selected.flatMap(s => (s.parts && s.parts.length ? s.parts.map(part => ({ ...s, part, args: [...s.args, part] })) : [s]));

const running = new Set();
function run(suite) {
    return new Promise(resolve => {
        const started = Date.now();
        const child = spawn(suite.command, suite.args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: 'test' } });
        running.add(child);
        let output = '';
        let timedOut = false;
        child.stdout.on('data', d => { output += d; });
        child.stderr.on('data', d => { output += d; });
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, SUITE_TIMEOUT);
        const done = code => {
            clearTimeout(timer);
            running.delete(child);
            const total = word => { const m = new RegExp(`^(?:#|ℹ) ${word} (\\d+)`, 'm').exec(output); return m ? Number(m[1]) : null; };
            const shell = /^(\d+) checks passed, (\d+) failed/m.exec(output);      // update.test.sh
            const [passed, failed] = shell ? [Number(shell[1]), Number(shell[2])] : [total('pass'), total('fail')];
            // a suite that ends without a result did not test anything
            const ok = code === 0 && !timedOut && passed !== null;
            resolve({ suite, ok, output, timedOut, passed: passed || 0, failed: failed || 0, started, ended: Date.now() });
        };
        child.on('error', err => { output += err.message; done(1); });
        child.on('close', done);
    });
}

const finished = new Map();     // suite name -> results of its parts

/** One line per suite, once all its parts have ended. */
function report(result) {
    const { name } = result.suite;
    const parts = [...(finished.get(name) || []), result];
    finished.set(name, parts);
    if (parts.length < jobs.filter(j => j.name === name).length) return;
    const sum = key => parts.reduce((n, p) => n + p[key], 0);
    const seconds = (Math.max(...parts.map(p => p.ended)) - Math.min(...parts.map(p => p.started))) / 1000;
    console.log(`${parts.every(p => p.ok) ? '✓' : '✗'} ${name}  ${sum('passed')} passed, ${sum('failed')} failed, ${seconds.toFixed(1)} s` +
        `${parts.some(p => p.timedOut) ? ' (timed out)' : ''}`);
}

async function pool(items, size) {
    const results = [];
    const queue = [...items];
    await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
        while (queue.length) {
            const result = await run(queue.shift());
            results.push(result);
            report(result);
        }
    }));
    return results;
}

process.on('SIGINT', () => { for (const child of running) child.kill('SIGKILL'); process.exit(130); });

(async () => {
    const started = Date.now();
    if (!selected.length) { console.log('No test suite matches.'); process.exit(1); }
    const results = [
        ...await pool(jobs.filter(s => !s.alone), Math.min(12, Math.max(4, Math.floor(os.cpus().length / 2)))),
        ...await pool(jobs.filter(s => s.alone), 1)
    ];
    const failed = results.filter(r => !r.ok);
    for (const r of failed) console.log(`\n━━━ ${r.suite.name}${r.suite.part ? `: ${r.suite.part}` : ''} ━━━\n${r.output.trim()}`);
    for (const s of skipped) console.log(`- skipped: ${s}`);
    const passed = results.reduce((n, r) => n + r.passed, 0);
    const names = [...new Set(failed.map(r => r.suite.name))];
    console.log(`\n${names.length ? `✗ ${names.length} of ${selected.length} suites failed: ${names.join(', ')}` : `✓ ${selected.length} suites passed`}` +
        ` (${passed} checks, ${((Date.now() - started) / 1000).toFixed(0)} s)`);
    process.exit(failed.length ? 1 : 0);
})();
