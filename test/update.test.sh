#!/bin/bash
# Tests update.sh and the boot guard (bot.js + src/bootguard.js) with real git repositories in a
# temporary folder. npm and curl are fakes, and nothing leaves this computer.
# Run with: bash test/update.test.sh [part of a test name]
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
ONLY="${1:-}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILED=0; PASSED=0; NAME=""
HAS_FLOCK=0; command -v flock >/dev/null && HAS_FLOCK=1

# ---------- Fake npm and curl ----------
mkdir -p "$TMP/bin" "$TMP/state"
export FAKE_STATE="$TMP/state"
export REAL_PATH="$PATH"
cat > "$TMP/bin/fake-npm.js" <<'JS'
// "Installs" what package-lock.json says. FAKE_STATE/npm-mode: ok, fail, offline, hang (half installed)
const fs = require('fs'), path = require('path');
const state = process.env.FAKE_STATE;
const mode = fs.existsSync(`${state}/npm-mode`) ? fs.readFileSync(`${state}/npm-mode`, 'utf8').trim() : 'ok';
fs.appendFileSync(`${state}/npm-calls`, `${process.argv.slice(2).join(' ')}\n`);
if (mode === 'offline') { console.error('npm ERR! code ENOTFOUND\nnpm ERR! network request failed'); process.exit(1); }
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
// like the real npm: a folder with the right version is trusted, even if files are missing
for (const [dir, { version }] of Object.entries(lock.packages)) {
    if (!dir) continue;
    let current = null;
    try { current = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version; } catch { /* missing */ }
    if (current === version) continue;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), version, main: 'index.js' }));
    if (mode === 'hang') { fs.rmSync(path.join(dir, 'index.js'), { force: true }); fs.writeFileSync(`${state}/npm-hanging`, String(process.pid)); setTimeout(() => {}, 60000); return; }
    if (mode === 'fail') { console.error('npm ERR! broken package'); process.exit(1); }
    fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = '${version}';`);
}
fs.writeFileSync('node_modules/.package-lock.json', JSON.stringify({ packages: lock.packages }));
fs.appendFileSync('package-lock.json', '\n');   // npm sometimes rewrites it
JS
printf '#!/bin/bash\nexec node "%s" "$@"\n' "$(cygpath -m "$TMP/bin/fake-npm.js" 2>/dev/null || echo "$TMP/bin/fake-npm.js")" > "$TMP/bin/npm"
printf '@node "%%~dp0fake-npm.js" %%*\r\n' > "$TMP/bin/npm.cmd"
cat > "$TMP/bin/curl" <<'SH'
#!/bin/bash
echo "$*" >> "$FAKE_STATE/curl-calls"
[ -f "$FAKE_STATE/checks" ] || exit 22
cat "$FAKE_STATE/checks"
SH
cat > "$TMP/bin/df" <<'SH'
#!/bin/bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted\nx 1 1 %s 1%% /\n' $(($(cat "$FAKE_STATE/free-mb" 2>/dev/null || echo 5000) * 1024))
SH
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH"

# Own git configuration: the address looks like GitHub but leads to a local folder
export GIT_CONFIG_GLOBAL="$TMP/gitconfig" GIT_CONFIG_NOSYSTEM=1
ORIGIN="$TMP/origin.git"
ORIGIN_URL="$(cygpath -m "$ORIGIN" 2>/dev/null || echo "$ORIGIN")"
git config --global user.name test
git config --global user.email test@example.com
git config --global core.autocrlf false
git config --global init.defaultBranch main
git config --global advice.detachedHead false
git config --global "url.file://${ORIGIN_URL/#\//\/}.insteadOf" "https://github.com/test/bot.git"
case "$ORIGIN_URL" in /*) ;; *) git config --global --unset-all "url.file://$ORIGIN_URL.insteadOf"; git config --global "url.file:///$ORIGIN_URL.insteadOf" "https://github.com/test/bot.git" ;; esac

# ---------- Helpers ----------
check() { # check <what> <command...>
    local what="$1"; shift
    if "$@"; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "  ✗ $NAME: $what"
        echo "    exit code ${CODE:-?}, output:"; sed 's/^/    | /' "$TMP/out" 2>/dev/null | tail -15
    fi
}
is() { [ "$1" = "$2" ] || { echo "    '$1' is not '$2'"; false; }; }
has() { grep -qF -- "$2" "$1"; }
hasnt() { ! grep -qF -- "$2" "$1" 2>/dev/null; }
head_is() { is "$(git -C "$PI" log -1 --format=%s)" "$1"; }
clean() { is "$(git -C "$PI" status --porcelain)" ""; }
npm_calls() { cat "$FAKE_STATE/npm-calls" 2>/dev/null | wc -l | tr -d ' '; }
lib() { (cd "$PI" && node -p 'require("lib")' 2>/dev/null); }
json() { (cd "$PI" && node -p "const u = JSON.parse(require('fs').readFileSync('data/updates.json', 'utf8')); $1"); }
checks() { printf '{"check_runs":[%s]}' "$1" > "$FAKE_STATE/checks"; }
GREEN='{"status":"completed","conclusion":"success"}'

app() { # app <kind>: the bot of a test version
    mkdir -p "$DEV/src"
    CHANGES=$((${CHANGES:-0} + 1))
    if [ "$1" = syntax ]; then echo 'this is not javascript' > "$DEV/src/app.js"; return; fi
    cat > "$DEV/src/app.js" <<JS
// change $CHANGES: every version is a different commit
const KIND = '$1';
const lib = require('lib');
class ConfigError extends Error {}
JS
    cat >> "$DEV/src/app.js" <<'JS'
const fs = require('fs'), path = require('path');
exports.installProcessHandlers = () => process.on('uncaughtException', () => process.exit(1));
exports.createApp = ({ rootDir, onExit }) => {
    if (KIND === 'config') throw new ConfigError('bad configuration');
    if (KIND === 'crash') throw new TypeError('broken version');
    const log = msg => console.log(msg);
    log.warn = log.error = log;
    const ctx = {
        config: { version: `v-${KIND}`, paths: { root: rootDir } }, timers: { healthyAfter: 100 }, log,
        events: { add() {}, flush() {} }, failedServices: KIND === 'no-telegram' ? { Telegram: 'x is not a function' } : {},
        notify: async (type, text) => fs.appendFileSync(path.join(rootDir, 'data', 'told'), `${text}\n`), exit: onExit
    };
    return { ctx, start: async () => {
        log(`RUNNING with lib ${lib}`);
        if (KIND === 'quits') return;                               // ends by itself, with exit code 0
        if (KIND === 'disk-full') { setTimeout(() => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); }, 20); return; }
        if (KIND === 'killed') process.kill(process.pid, 'SIGKILL');
        require('./updater').createUpdater(ctx).start();
        if (KIND === 'late') setTimeout(() => { throw new Error('crash after healthy'); }, 400);
        else setTimeout(() => onExit(0), 500);                      // systemctl stop
    } };
};
JS
}
packages() { # packages <bot version> <lib version> [engines]
    printf '{"name":"bot","version":"%s","engines":{"node":"%s"},"dependencies":{"lib":"%s"}}\n' "$1" "${3:->=18}" "$2" > "$DEV/package.json"
    printf '{"name":"bot","version":"%s","packages":{"":{"version":"%s"},"node_modules/lib":{"version":"%s"}}}\n' "$1" "$1" "$2" > "$DEV/package-lock.json"
}
push() { # push <subject> [seconds ago]
    local when; when="$(($(date +%s) - ${2:-3600})) +0000"
    (cd "$DEV" && git add -A && GIT_AUTHOR_DATE="$when" GIT_COMMITTER_DATE="$when" git commit -qm "$1" && git push -qf origin HEAD:main) || exit 1
}
v2_files() {
    mkdir -p "$DEV/src"
    cp "$REPO/bot.js" "$REPO/update.sh" "$DEV/"
    cp "$REPO/src/bootguard.js" "$REPO/src/updater.js" "$DEV/src/"
    (cd "$DEV" && git add -A && git update-index --chmod=+x update.sh)
}
scenario() { # scenario <name> [v1]: a new "GitHub" and a new "Pi" with a working version
    NAME="$1"
    case "$NAME" in *"$ONLY"*) ;; *) return 1 ;; esac
    echo "• $NAME"
    N=$((${N:-0} + 1)); DEV="$TMP/dev$N"; PI="$TMP/pi$N"
    rm -rf "$ORIGIN" "${FAKE_STATE:?}"/*; : > "$TMP/out"
    checks "$GREEN"
    git init -q --bare "$ORIGIN"
    git init -q "$DEV"
    git -C "$DEV" remote add origin "https://github.com/test/bot.git"
    printf 'data/\nnode_modules/\n*.tmp\n' > "$DEV/.gitignore"
    packages 1.0.0 1
    if [ "${2:-}" = v1 ]; then
        # like v1.2.1: one file, writes data/version when it starts
        cp "$REPO/test/fixtures/update-v1.2.1.sh" "$DEV/update.sh"
        cat > "$DEV/bot.js" <<'JS'
const fs = require('fs');
const version = require('child_process').execFileSync('git', ['log', '-1', '--format=%h %s'], { cwd: __dirname }).toString().trim();
let previous = null;
try { previous = fs.readFileSync('data/version', 'utf8').trim(); } catch {}
if (previous && version !== previous) fs.appendFileSync('data/told', `Bot updated: ${version}\n`);
fs.writeFileSync('data/version', version);
console.log(`RUNNING v1 with lib ${require('lib')}`);
JS
        (cd "$DEV" && git add -A && git update-index --chmod=+x update.sh)
    else
        v2_files; app good
    fi
    push "first" 7200
    git clone -q "https://github.com/test/bot.git" "$PI" 2>/dev/null
    (cd "$PI" && npm install && git checkout -q -- package-lock.json && mkdir -p data && git log -1 --format='%h %s' > data/version)
    rm -f "$FAKE_STATE/npm-calls"
}
update() { (cd "$TMP" && bash "$PI/update.sh" "$@") > "$TMP/out" 2>&1; CODE=$?; }
start() { (cd "$PI" && node bot.js) > "$TMP/out" 2>&1; CODE=$?; }
starts() { local i; for i in $(seq "$1"); do start; done; }

# ---------- update.sh ----------
if scenario "nothing new"; then
    update; check "exit 10" is $CODE 10; check "says so" has "$TMP/out" "Already up to date"
    check "npm not used" is "$(npm_calls)" 0
fi

if scenario "only the version number changed"; then
    packages 1.0.1 1; echo '// x' >> "$DEV/bot.js"; push "second"
    update; check "exit 0" is $CODE 0; check "installed" head_is "second"; check "npm not used" is "$(npm_calls)" 0
    check "history" is "$(json 'u.history.length + u.history[0].status + u.history[0].note.slice(-6)')" "1installedsecond"
    check "pending" is "$(json 'u.pending.to')" "$(git -C "$DEV" rev-parse HEAD)"
    check "no marker" test ! -e "$PI/data/installing"
    check "asks GitHub about the right commit" has "$FAKE_STATE/curl-calls" "/repos/test/bot/commits/$(git -C "$DEV" rev-parse HEAD)/check-runs"
fi

if scenario "new libraries"; then
    packages 1.1.0 2; push "second"
    update; check "exit 0" is $CODE 0; check "npm used once" is "$(npm_calls)" 1; check "new library" is "$(lib)" 2
    check "no marker" test ! -e "$PI/data/installing"; check "lock restored" clean
    update; check "then nothing" is $CODE 10
fi

if scenario "GitHub checks"; then
    echo '// x' >> "$DEV/bot.js"; push "second"
    checks '{"status":"in_progress","conclusion":null}'; update; check "pending: exit 10" is $CODE 10; check "not installed" head_is "first"
    checks "$GREEN,"'{"status":"completed","conclusion":"failure"}'; update; check "failed: exit 1" is $CODE 1; check "not installed" head_is "first"
    rm "$FAKE_STATE/checks"; update; check "GitHub API down: installed" is $CODE 0
    echo '// y' >> "$DEV/bot.js"; push "third" 5; checks ''; update; check "just pushed, no checks yet: exit 10" is $CODE 10
    echo '// z' >> "$DEV/bot.js"; push "fourth" 3600; update; check "old commit without checks: installed" is $CODE 0
fi

if scenario "npm fails"; then
    packages 1.1.0 2; push "second"; echo fail > "$FAKE_STATE/npm-mode"
    update; check "exit 1" is $CODE 1; check "back to the old version" head_is "first"
    check "marker stays, npm also failed for the old version" test -e "$PI/data/installing"
    check "history" is "$(json 'u.history[0].status + (u.pending === null)')" "failedtrue"
    echo ok > "$FAKE_STATE/npm-mode"; packages 1.2.0 1; push "third"
    update; check "the next one repairs everything" is $CODE 0; check "library" is "$(lib)" 1
    check "no marker" test ! -e "$PI/data/installing"
fi

if scenario "a version that does not load"; then
    app syntax; packages 1.1.0 2; push "second"
    update; check "exit 1" is $CODE 1; check "back" head_is "first"; check "old library" is "$(lib)" 1; check "clean" clean
    update; update; check "third try: exit 1" is $CODE 1
    update; check "then skipped" is $CODE 10; check "says so" has "$TMP/out" "skipped until there is a newer one"
    update --force; check "--force tries again" is $CODE 1
    app good; push "third"; update; check "a newer one is installed" is $CODE 0
fi

if scenario "power cut during npm install"; then
    packages 1.1.0 2; push "second"; echo hang > "$FAKE_STATE/npm-mode"
    (cd "$TMP" && exec bash "$PI/update.sh") > "$TMP/out" 2>&1 & PID=$!
    for _ in $(seq 100); do [ -f "$FAKE_STATE/npm-hanging" ] && break; sleep 0.2; done
    kill -9 $PID; node -e 'process.kill(Number(process.argv[1]), "SIGKILL")' "$(cat "$FAKE_STATE/npm-hanging")"; wait $PID 2>/dev/null; sleep 0.5
    check "new files, half a library" head_is "second"; check "marker" test -e "$PI/data/installing"; check "library broken" is "$(lib)" ""
    echo ok > "$FAKE_STATE/npm-mode"
    cp -r "$PI" "$PI-guard"
    update; check "update.sh repairs it: exit 0" is $CODE 0; check "library" is "$(lib)" 2; check "no marker" test ! -e "$PI/data/installing"
    update; check "then nothing" is $CODE 10
    PI="$PI-guard"; start; check "the boot guard repairs it" has "$TMP/out" "RUNNING with lib 2"; check "no marker" test ! -e "$PI/data/installing"
    check "no leftovers" test ! -e "$PI/data/node_modules.old"
fi

if scenario "update stopped with SIGTERM"; then
    packages 1.1.0 2; push "second"; echo hang > "$FAKE_STATE/npm-mode"
    (cd "$TMP" && exec bash "$PI/update.sh") > "$TMP/out" 2>&1 & PID=$!
    for _ in $(seq 100); do [ -f "$FAKE_STATE/npm-hanging" ] && break; sleep 0.2; done
    echo ok > "$FAKE_STATE/npm-mode"
    kill -TERM $PID; node -e 'process.kill(Number(process.argv[1]), "SIGKILL")' "$(cat "$FAKE_STATE/npm-hanging")"; wait $PID; CODE=$?
    check "exit 1" is $CODE 1; check "back" head_is "first"; check "old library" is "$(lib)" 1; check "no marker" test ! -e "$PI/data/installing"
fi

if scenario "power cut during git reset"; then
    echo '// x' >> "$DEV/bot.js"; push "second"
    : > "$PI/src/app.js"; rm "$PI/src/updater.js"; touch -d '1 hour ago' "$PI/.git/index.lock" "$PI/src/app.js"
    cp -r "$PI" "$PI-guard"; touch -d '1 hour ago' "$PI-guard/.git/index.lock"
    checks '{"status":"queued"}'
    update; check "files restored: exit 0" is $CODE 0; check "clean" clean; check "same version" head_is "first"
    checks "$GREEN"; update; check "then updates" is $CODE 0; check "installed" head_is "second"
    PI="$PI-guard"; start; check "the boot guard restores them and restarts" is $CODE 1; check "clean" clean
    start; check "and then starts" has "$TMP/out" "RUNNING"
fi

if scenario "damaged git index"; then
    : > "$PI/.git/index"; echo '// x' >> "$DEV/bot.js"; push "second"
    update; check "exit 0" is $CODE 0; check "installed" head_is "second"; check "clean" clean
fi

if scenario "rewritten history"; then
    OLD=$(git -C "$PI" rev-parse HEAD)
    (cd "$DEV" && git checkout -q --orphan new); echo '// x' >> "$DEV/bot.js"; push "rewritten"
    update; check "exit 0" is $CODE 0; check "installed" head_is "rewritten"
    git -C "$PI" reflog expire --expire=now --all; git -C "$PI" gc -q --prune=now
    check "the previous version is kept" git -C "$PI" cat-file -e "$OLD"
fi

if scenario "GitHub cannot be reached"; then
    mv "$ORIGIN" "$ORIGIN.off"; update; check "exit 1" is $CODE 1; check "says so" has "$TMP/out" "Could not reach GitHub"; rm -rf "$ORIGIN.off"
fi

if scenario "not a git folder"; then
    rm -rf "$PI/.git"; update; check "exit 1" is $CODE 1; check "says so" has "$TMP/out" "not a git folder"
    start; check "the bot starts" is $CODE 0
fi

if scenario "disk almost full"; then
    echo '// x' >> "$DEV/bot.js"; push "second"; echo 20 > "$FAKE_STATE/free-mb"
    update; check "exit 1" is $CODE 1; check "not touched" head_is "first"
    echo 100 > "$FAKE_STATE/free-mb"; update; check "100 MB are enough without npm" is $CODE 0
    packages 1.1.0 2; push "third"; update; check "but not with npm" is $CODE 1; check "not touched" head_is "second"
fi

if scenario "needs a newer Node.js"; then
    packages 1.1.0 1 ">=99"; push "second"; update; check "exit 1" is $CODE 1; check "not touched" head_is "first"; check "says so" has "$TMP/out" "needs Node.js 99"
fi

if scenario "backup before the update"; then
    mkdir -p "$DEV/tools"; echo 'require("fs").appendFileSync("data/backup-calls", process.argv.slice(2).join(" ") + "\n");' > "$DEV/tools/backup.js"; push "second"
    update; echo 'console.error("backup broken"); process.exit(1);' > "$DEV/tools/backup.js"; push "third"
    update; check "made with the installed version" has "$PI/data/backup-calls" "create"
    echo '// x' >> "$DEV/bot.js"; push "fourth"; update; check "a failure is only a warning" is $CODE 0; check "warning" has "$TMP/out" "backup broken"
fi

if [ $HAS_FLOCK = 1 ] && scenario "two updates at once"; then
    flock "$PI/data/update.lock" sleep 3 & sleep 0.5; update; check "exit 1" is $CODE 1; check "says so" has "$TMP/out" "already running"; wait
fi

# ---------- Boot guard ----------
if scenario "v1.2.1 installs a v2 that works" v1; then
    start; check "v1 runs" is $CODE 0
    v2_files; app good; packages 2.0.0 2; push "v2"
    update; check "v1's update.sh installs it" is $CODE 0; check "v2" head_is "v2"
    start; check "runs" has "$TMP/out" "RUNNING with lib 2"; check "confirmed" has "$PI/data/version" " v2"
    check "the owner is told" has "$PI/data/told" "Bot updated to v-good"
    start; check "only once" is "$(grep -c updated "$PI/data/told")" 1
fi

if scenario "v1.2.1 installs a v2 that crashes" v1; then
    start; v2_files; app crash; packages 2.0.0 2; push "v2"; update; check "installed" is $CODE 0
    starts 3; check "still v2 after three crashes" head_is "v2"
    start; check "exits to restart" is $CODE 1; check "back to v1" head_is "first"; check "old library" is "$(lib)" 1
    start; check "v1 runs" has "$TMP/out" "RUNNING v1 with lib 1"; check "v1 tells the owner" has "$PI/data/told" "Bot updated"
    update; check "not installed again" is $CODE 10; check "still v1" head_is "first"
    app good; push "v2 fixed"; update; check "the fix is installed" is $CODE 0
    start; check "and runs" has "$TMP/out" "RUNNING with lib 2"; check "confirmed" has "$PI/data/version" "v2 fixed"
    check "no old rollback message" hasnt "$PI/data/told" "did not work"
fi

if scenario "rollback between two v2 versions"; then
    app killed; packages 2.0.1 2; push "bad"; update; starts 4; check "back" head_is "first"; check "clean" clean; check "library" is "$(lib)" 1
    check "history" is "$(json 'u.history.map(h => h.status).join() + u.bad.length')" "installed,rolled-back1"
    start; check "runs" is $CODE 0; check "the owner is told" has "$PI/data/told" "An update did not work on this Pi"
    start; check "only once" is "$(grep -c 'did not work' "$PI/data/told")" 1
    update; check "skipped" is $CODE 10
fi

if scenario "a version that ends by itself with exit code 0"; then
    app quits; push "bad"; update; starts 4; check "back" head_is "first"
fi

if scenario "a version that runs without Telegram"; then
    app no-telegram; push "bad"; update; start; check "not accepted" is $CODE 1; starts 3; check "back" head_is "first"
fi

if scenario "configuration errors do not count"; then
    app config; push "second"; update; starts 5; check "exit 78" is $CODE 78; check "not undone" head_is "second"
fi

if scenario "a full disk does not count"; then
    app disk-full; push "second"; update; starts 5; check "exit 1" is $CODE 1; check "not undone" head_is "second"
fi

if scenario "stops and restarts do not count"; then
    app good; push "second"; update
    sed -i 's/healthyAfter: 100/healthyAfter: 9000/' "$PI/src/app.js"
    starts 5; check "runs" is $CODE 0; check "not undone" is "$(git -C "$PI" log -1 --format=%s)" "second"
fi

if scenario "power cuts count half"; then
    app killed; push "second"; update
    for _ in 1 2 3 4 5 6; do start; check "not undone" head_is "second"; sed -i 's/"boot":"[^"]*"/"boot":"another"/' "$PI/data/boot.json"; done
    start; check "undone after six" head_is "first"
fi

if scenario "a crash after it was confirmed"; then
    app late; push "second"; update; starts 5; check "crashes" is $CODE 1; check "not undone" head_is "second"
fi

if scenario "rollback without internet"; then
    app crash; packages 2.0.0 2; push "bad"; update; echo offline > "$FAKE_STATE/npm-mode"; starts 4
    check "back" head_is "first"; check "marker" test -e "$PI/data/installing"
    start; check "starts with what is there" has "$TMP/out" "RUNNING with lib 2"
    echo ok > "$FAKE_STATE/npm-mode"; start; check "repaired later" has "$TMP/out" "RUNNING with lib 1"; check "no marker" test ! -e "$PI/data/installing"
fi

if scenario "missing library without internet"; then
    echo '// x' >> "$DEV/bot.js"; push "second"; update; rm -r "$PI/node_modules"; echo offline > "$FAKE_STATE/npm-mode"
    starts 6; check "not undone" head_is "second"; check "crashes" is $CODE 1
    echo ok > "$FAKE_STATE/npm-mode"; start; check "repaired when it is back" has "$TMP/out" "RUNNING with lib 1"
fi

if scenario "damaged library"; then
    rm "$PI/node_modules/lib/index.js"; start; check "crashes" is $CODE 1
    start; check "installed again" has "$TMP/out" "RUNNING with lib 1"; check "npm used once" is "$(npm_calls)" 1
fi

if scenario "damaged bot files"; then
    : > "$PI/src/updater.js"; rm "$PI/src/app.js"; start; check "crashes" is $CODE 1; start; check "restored" is $CODE 0; check "clean" clean
fi

if scenario "the guard itself is broken"; then
    echo 'syntax error here' > "$DEV/src/bootguard.js"; sed -i "s#require('./updater').createUpdater(ctx).start();##" "$DEV/src/app.js"
    (cd "$DEV" && git rm -q --cached src/updater.js && rm src/updater.js); push "second"
    git -C "$PI" fetch -q origin && git -C "$PI" reset -q --hard origin/main
    start; check "the bot starts" has "$TMP/out" "RUNNING"; check "says so" has "$TMP/out" "Boot guard not available"
fi

if scenario "the guard cannot write"; then
    echo '// x' >> "$DEV/bot.js"; push "second"; update; mkdir "$PI/data/boot.json"
    start; check "the bot starts" has "$TMP/out" "RUNNING"
fi

if scenario "damaged state files"; then
    app crash; push "second"; update; echo '{"broken' > "$PI/data/updates.json"; echo 'x' > "$PI/data/boot.json"
    starts 4; check "still goes back" head_is "first"
fi

if scenario "no previous version known"; then
    app crash; push "second"; update; rm "$PI/data/version" "$PI/data/updates.json"; starts 5; check "stays" head_is "second"; check "exit 1" is $CODE 1
fi

if [ $HAS_FLOCK = 1 ] && scenario "two starts at the same time"; then
    app killed; push "bad"; update; starts 3
    (cd "$PI" && node bot.js) > "$TMP/out1" 2>&1 & (cd "$PI" && node bot.js) > "$TMP/out2" 2>&1 & wait
    check "back" head_is "first"; check "clean" clean; check "once" is "$(json 'u.history.filter(h => h.status === "rolled-back").length')" 1
    start; check "runs" is $CODE 0
fi

if scenario "a second start while the first is running"; then
    app good; push "second"; update; sed -i 's/healthyAfter: 100/healthyAfter: 90000/; s/onExit(0), 500/onExit(0), 15000/' "$PI/src/app.js"
    (cd "$PI" && node bot.js) > /dev/null 2>&1 & sleep 2
    (cd "$PI" && node -e 'const g = require("./src/bootguard"); g.begin(process.cwd());') > "$TMP/out" 2>&1
    check "not counted" is "$(cd "$PI" && node -p 'JSON.parse(require("fs").readFileSync("data/boot.json")).score')" 0
    wait
fi

if scenario "Node.js too old for the new version" v1; then
    start; v2_files; app good; push "v2"; update
    echo 'Object.defineProperty(process.versions, "node", { value: "16.20.0" });' > "$TMP/old-node.js"
    (cd "$PI" && node -r "$(cygpath -m "$TMP/old-node.js" 2>/dev/null || echo "$TMP/old-node.js")" bot.js) > "$TMP/out" 2>&1; CODE=$?
    check "restart" is $CODE 1; check "back to v1" head_is "first"; check "says so" has "$TMP/out" "too old"
fi

if [ $HAS_FLOCK = 1 ] && scenario "a start in the middle of an update"; then
    app good; push "second"; update
    flock "$PI/data/update.lock" sleep 3 & sleep 0.5; SECONDS=0; start
    check "waited" test $SECONDS -ge 2; check "then runs" is $CODE 0; check "says so" has "$TMP/out" "waiting for it to finish"; wait
fi

echo
if [ $HAS_FLOCK = 0 ]; then echo "(flock is not available here: the lock tests were skipped)"; fi
echo "$PASSED checks passed, $FAILED failed"
[ "$FAILED" = 0 ]
