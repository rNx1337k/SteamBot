#!/bin/bash
# Pulls the latest version from GitHub (runs as the bot user, no sudo needed).
# Exit codes: 0 = updated or repaired (the bot must restart), 10 = nothing to install yet, 1 = error (nothing changed)
# --force also installs a version that did not work before.
#
# After the restart, src/bootguard.js watches the new version and goes back if it keeps crashing.
set -u
cd "$(dirname "$0")" || exit 1
BRANCH=main
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

# Started by systemd, PATH may not have the folder where node and npm are
PATH="${PATH:-}:/usr/local/bin:/usr/bin:/bin"
export PATH GIT_TERMINAL_PROMPT=0 LC_ALL=C.UTF-8
# If the bot dies while it waits for this script, the messages have nowhere to go: keep working
trap '' PIPE

MARKER=data/installing          # exists while the libraries are being installed
OLD_MODULES=data/node_modules.old
TRASH=data/node_modules.trash
UPDATES=data/updates.json       # history and versions that did not work (shared with src/bootguard.js)
NPM_ARGS=(install --omit=dev --no-audit --no-fund --loglevel=error)

for tool in git node; do
    command -v "$tool" >/dev/null || { echo "$tool was not found."; exit 1; }
done
[ -e .git ] || { echo "This is not a git folder, so it cannot update itself. Install it with git clone."; exit 1; }

# Never run two updates at once (/update on Telegram + the automatic update)
mkdir -p data
exec 9>data/update.lock
if command -v flock >/dev/null; then
    flock -n 9 || { echo "An update is already running."; exit 1; }
fi

# ---------- Helpers ----------
free_mb() { df -Pk . 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }'; }

# record <installed|failed> <from> <to> <note>: history, plus the update the boot guard has to watch
record() {
    node -e '
        const fs = require("fs");
        const [file, status, from, to, note] = process.argv.slice(1);
        let u = {};
        try { u = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { /* first update, or a damaged file */ }
        if (!Array.isArray(u.history)) u.history = [];
        u.history.push({ at: Date.now(), from: from.slice(0, 7), to: to.slice(0, 7), status, note: note.slice(0, 200) });
        u.history = u.history.slice(-50);
        u.pending = status === "installed" ? { from, to, at: Date.now() } : null;
        const fd = fs.openSync(file + ".tmp", "w", 0o600);
        fs.writeFileSync(fd, JSON.stringify(u, null, 2));
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fs.renameSync(file + ".tmp", file);' "$UPDATES" "$@" || echo "⚠️ The update history could not be saved."
}

is_bad() { # is_bad <commit>: it crashed on this Pi, or its checks failed 3 times
    [ "$FORCE" = 1 ] && return 1
    node -e '
        const [file, commit] = process.argv.slice(1);
        let u = {};
        try { u = JSON.parse(require("fs").readFileSync(file, "utf8")) || {}; } catch { process.exit(1); }
        const bad = (u.bad || []).some(b => b && b.commit === commit);
        const failed = (u.history || []).filter(h => h && h.status === "failed" && commit.startsWith(h.to) && /^Check/.test(h.note)).length;
        process.exit(bad || failed >= 3 ? 0 : 1);' "$UPDATES" "$1" 2>/dev/null
}

# What decides if npm has to run: not the version number of the bot, which is in both files
packages_of() { # packages_of <commit>
    { git show "$1:package.json"; printf '\0'; git show "$1:package-lock.json"; } 2>/dev/null | node -e '
        let d = "";
        process.stdin.on("data", c => d += c).on("end", () => {
            const [pkg, lock] = d.split("\0").map(t => { try { return JSON.parse(t); } catch { return {}; } });
            const sort = v => v && typeof v === "object" && !Array.isArray(v)
                ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
            const packages = { ...(lock.packages || lock.dependencies) };
            delete packages[""];
            console.log(JSON.stringify(sort([pkg.dependencies, pkg.optionalDependencies, pkg.overrides, packages])));
        });'
}

lock_hash() { git rev-parse HEAD:package-lock.json 2>/dev/null; }

# An installation was cut (power cut, reboot), or the libraries are not the ones of this version
needs_install() {
    [ -e "$MARKER" ] && return 0
    [ "$(cat data/installed 2>/dev/null)" = "$(lock_hash)" ] && [ -d node_modules ] && return 1
    node -e '
        const fs = require("fs");
        const read = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")).packages || null; } catch { return null; } };
        const lock = read("package-lock.json");
        if (!lock) process.exit(1);
        const names = Object.keys(lock).filter(p => p && !(lock[p].dev || lock[p].optional || lock[p].devOptional || lock[p].peer || lock[p].link));
        if (names.length && !fs.existsSync("node_modules")) process.exit(0);
        // npm writes this file at the end of an install, so it tells what was really completed
        const done = read("node_modules/.package-lock.json");
        if (!done) process.exit(1);
        process.exit(names.some(p => !done[p] || done[p].version !== lock[p].version) ? 0 : 1);'
}

run_npm() {
    # --foreground: stopping the update also stops npm
    timeout --foreground -k 30 2700 npm "${NPM_ARGS[@]}" "$@" 9>&-
    local rc=$?
    # npm sometimes rewrites package-lock.json; keep it identical to GitHub
    git checkout --quiet -- package-lock.json 2>/dev/null
    return $rc
}

# npm trusts a folder with the right version number, so a half-copied library needs an install
# from zero. The old folder comes back if npm fails.
reinstall() {
    echo "Installing the libraries again (can take a while on a Pi Zero)..."
    : > "$MARKER"
    rm -rf "$TRASH"
    if [ -d "$OLD_MODULES" ]; then rm -rf node_modules   # left by a repair that was cut
    elif [ -d node_modules ]; then mv node_modules "$OLD_MODULES" || return 1
    fi
    if run_npm --prefer-offline; then
        sync
        [ -d "$OLD_MODULES" ] && mv "$OLD_MODULES" "$TRASH"
        lock_hash > data/installed
        rm -f "$MARKER"
        rm -rf "$TRASH"
        return 0
    fi
    [ -d "$OLD_MODULES" ] && rm -rf node_modules && mv "$OLD_MODULES" node_modules
    return 1
}

# Everything the bot loads is loaded once here: a broken file or library would only show up
# after the restart, with the bot already down
check_version() {
    node --check bot.js || return 1
    git ls-files 'src/*.js' | timeout 600 node -e '
        const path = require("path");
        for (const name of Object.keys(require("./package.json").dependencies || {})) require(name);
        const files = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean);
        for (const file of files) require(path.resolve(file));
        process.exit(0);' >/dev/null
}

# A git that was cut leaves its lock behind, and every later update would fail
if [ -n "$(find .git -maxdepth 1 -name index.lock -mmin +5 2>/dev/null)" ]; then
    echo "Removing the lock of a git command that was interrupted."
    rm -f .git/index.lock
fi

# Files a power cut left empty or missing (an update cut in the middle)
REPAIRED=0
damaged_files() {
    git -c core.quotePath=false ls-tree -r -l HEAD | while read -r _ _ _ size name; do
        [ "$size" != 0 ] && [ ! -s "$name" ] && echo "$name"
    done
}
if ! git ls-files >/dev/null 2>&1; then
    rm -f .git/index        # damaged; the reset makes it again
    git reset --hard --quiet HEAD && REPAIRED=1
elif [ -n "$(damaged_files)" ]; then
    git reset --hard --quiet HEAD && REPAIRED=1
fi
[ "$REPAIRED" = 1 ] && { sync; echo "Damaged files of the bot were restored."; }

# Ends without a new version, but first repairs the installed one if it needs it
finish() { # finish <exit code>
    if needs_install; then
        [ "$(free_mb)" -ge 200 ] || { echo "Not enough free space on the disk to repair the libraries."; exit 1; }
        reinstall || { echo "The libraries could not be installed. It will be tried again."; exit 1; }
        REPAIRED=1
    fi
    [ "$REPAIRED" = 1 ] && exit 0
    exit "$1"
}

# ---------- Is there a new version? ----------
# "+": works even if the GitHub history was rewritten.
# 9>&-: git may leave its cleanup running in the background, and it must not keep the lock.
timeout 600 git -c core.fsync=all -c http.lowSpeedLimit=100 -c http.lowSpeedTime=60 \
    fetch --quiet origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 9>&- || { echo "Could not reach GitHub."; finish 1; }
OLD=$(git rev-parse HEAD) || exit 1
NEW=$(git rev-parse "origin/$BRANCH") || exit 1
NEW_NAME=$(git log -1 --format='%h' "$NEW")
if [ "$OLD" = "$NEW" ]; then
    echo "✅ Already up to date ($(git log -1 --format='%h %s'))."
    finish 10
fi
if is_bad "$NEW"; then
    echo "The new version ($NEW_NAME) did not work on this Pi, so it is skipped until there is a newer one."
    finish 10
fi

# Only install versions that passed the GitHub checks (CI).
# If GitHub can't be asked (no internet, rate limit), the local checks below still protect the bot.
# (config instead of "remote get-url": that one applies the url rewrites of the user's git settings)
REPO=$(git config --get remote.origin.url | sed -E 's#^(ssh://)?(git@|https?://([^@/]*@)?)github\.com[:/]##; s#/$##; s#\.git$##')
CHECKS=$(curl -fsS --max-time 20 -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$REPO/commits/$NEW/check-runs?per_page=100" 2>/dev/null | node -e '
    let d = "";
    process.stdin.on("data", c => d += c).on("end", () => {
        try {
            const runs = JSON.parse(d).check_runs || [];
            if (!runs.length) return console.log("none");
            if (runs.some(r => r.status !== "completed")) return console.log("pending");
            console.log(runs.every(r => ["success", "skipped", "neutral"].includes(r.conclusion)) ? "success" : "failure");
        } catch { console.log("unknown"); }
    });' 2>/dev/null)
# GitHub takes a moment to create the checks of a commit that was just pushed
if [ "$CHECKS" = none ] && [ $(($(date +%s) - $(git log -1 --format=%ct "$NEW"))) -lt 600 ]; then CHECKS=pending; fi
case "$CHECKS" in
    pending) echo "⏳ The new version ($NEW_NAME) is still being tested on GitHub. Try again in a few minutes."; finish 10 ;;
    failure) echo "The new version ($NEW_NAME) failed the GitHub checks, so it was not installed."; finish 1 ;;
esac

# ---------- Can it be installed here? ----------
NODE_NEEDED=$(git show "$NEW:package.json" | node -e '
    let d = "";
    process.stdin.on("data", c => d += c).on("end", () => {
        try {
            const needed = Number((/>=\s*(\d+)/.exec(JSON.parse(d).engines.node) || [])[1]);
            if (needed > parseInt(process.versions.node, 10)) console.log(needed);
        } catch { /* no requirement */ }
    });')
if [ -n "$NODE_NEEDED" ]; then
    echo "The new version needs Node.js $NODE_NEEDED or newer and this Pi has $(node -v), so it was not installed."
    finish 1
fi

FRESH=0; DEPS_CHANGED=0
if needs_install; then FRESH=1; DEPS_CHANGED=1
elif [ "$(packages_of "$OLD")" != "$(packages_of "$NEW")" ]; then DEPS_CHANGED=1
fi
NEEDED_MB=50
if [ "$DEPS_CHANGED" = 1 ]; then
    NEEDED_MB=200
    command -v npm >/dev/null || { echo "npm was not found, so the new version was not installed."; exit 1; }
fi
FREE_MB=$(free_mb)
if [ -n "$FREE_MB" ] && [ "$FREE_MB" -lt "$NEEDED_MB" ]; then
    echo "Not enough free space on the disk ($FREE_MB MB, $NEEDED_MB MB needed), so the new version was not installed."
    exit 1
fi

if [ -f tools/backup.js ]; then
    timeout 300 node tools/backup.js create >/dev/null 2>data/backup.log ||
        echo "⚠️ The backup before the update failed: $(tail -n 1 data/backup.log)"
    rm -f data/backup.log
fi

# ---------- Install ----------
# Keep the last version that worked reachable, so that git never deletes it
GOOD=$(cut -d' ' -f1 data/version 2>/dev/null)
git update-ref refs/steambot/previous "$(git rev-parse --verify --quiet "${GOOD:-HEAD}^{commit}" || echo "$OLD")"

rollback() { # rollback <reason>
    trap '' TERM INT HUP
    echo "$1 Rolling back to the previous version."
    rm -f .git/index.lock       # we hold the update lock: it can only be from the reset that was stopped
    git -c core.fsync=all reset --hard --quiet "$OLD"
    record failed "$OLD" "$NEW" "$1"
    if [ "$DEPS_CHANGED" = 1 ]; then
        # the marker stays if this fails, and the next start or update repairs it
        if [ "$FRESH" = 1 ]; then reinstall >/dev/null 2>&1
        else run_npm --prefer-offline >/dev/null 2>&1 && rm -f "$MARKER"
        fi
        [ -e "$MARKER" ] && echo "⚠️ The libraries of the previous version could not be installed. It will be tried again."
    fi
    sync
    exit 1
}
trap 'rollback "The update was interrupted."' TERM INT HUP

[ "$DEPS_CHANGED" = 1 ] && : > "$MARKER"
# The Pi never has its own code changes: it always matches GitHub.
# (reset instead of merge: works even if the GitHub history was rewritten.
#  .env, accounts.json and data/ are never touched, because git ignores them.)
git -c core.fsync=all reset --hard --quiet "$NEW" || rollback "Could not apply the new version."

if [ "$FRESH" = 1 ]; then
    reinstall || rollback "npm install failed."
elif [ "$DEPS_CHANGED" = 1 ]; then
    echo "Installing new dependencies (can take a while on a Pi Zero)..."
    run_npm || rollback "npm install failed."
fi
check_version || rollback "Check failed: the new version or its libraries do not load."
chmod +x update.sh 2>/dev/null
record installed "$OLD" "$NEW" "$(git log -1 --format='%h %s' "$NEW")"
# before the marker goes: a power cut now must not leave half-written files that look complete
sync
if [ "$DEPS_CHANGED" = 1 ]; then
    lock_hash > data/installed
    rm -f "$MARKER"
fi

echo "Updated: $(git log --format='%h %s' "$OLD..$NEW" | head -5)"
exit 0
