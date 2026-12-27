#!/bin/bash
# Pulls the latest version from GitHub (runs as the bot user, no sudo needed).
# Exit codes: 0 = updated (the bot must restart), 10 = nothing to install yet, 1 = error (nothing changed)
set -u
cd "$(dirname "$0")" || exit 1
BRANCH=main

# Never run two updates at once (/update on Telegram + the automatic update)
mkdir -p data
exec 9>data/update.lock
if command -v flock >/dev/null; then
    flock -n 9 || { echo "An update is already running."; exit 1; }
fi

git fetch --quiet origin "$BRANCH" || { echo "Could not reach GitHub."; exit 1; }
OLD=$(git rev-parse HEAD)
NEW=$(git rev-parse "origin/$BRANCH")
if [ "$OLD" = "$NEW" ]; then
    echo "✅ Already up to date ($(git log -1 --format='%h %s'))."
    exit 10
fi

# Only install versions that passed the GitHub checks (CI).
# If GitHub can't be asked (no internet, rate limit), the local checks below still protect the bot.
REPO=$(git remote get-url origin | sed -E 's#^(git@github\.com:|https://github\.com/)##; s#\.git$##')
CHECKS=$(curl -fsS --max-time 20 -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$REPO/commits/$NEW/check-runs" 2>/dev/null | node -e '
    let d = "";
    process.stdin.on("data", c => d += c).on("end", () => {
        try {
            const runs = JSON.parse(d).check_runs || [];
            if (!runs.length) return console.log("none");
            if (runs.some(r => r.status !== "completed")) return console.log("pending");
            console.log(runs.every(r => ["success", "skipped", "neutral"].includes(r.conclusion)) ? "success" : "failure");
        } catch { console.log("unknown"); }
    });' 2>/dev/null)
case "$CHECKS" in
    pending) echo "⏳ The new version ($(git log -1 --format='%h' "$NEW")) is still being tested on GitHub. Try again in a few minutes."; exit 10 ;;
    failure) echo "The new version ($(git log -1 --format='%h' "$NEW")) failed the GitHub checks, so it was not installed."; exit 1 ;;
esac

# The Pi never has its own code changes: it always matches GitHub.
# (reset instead of merge: works even if the GitHub history was rewritten.
#  .env, accounts.json and data/ are never touched, because git ignores them.)
git reset --hard --quiet "origin/$BRANCH" || { echo "Could not apply the new version."; exit 1; }

rollback() {
    echo "$1 Rolling back to the previous version."
    git reset --hard --quiet "$OLD"
    [ "${DEPS_CHANGED:-0}" = 1 ] && npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null 2>&1
    exit 1
}

DEPS_CHANGED=0
if ! git diff --quiet "$OLD" "$NEW" -- package.json package-lock.json; then
    DEPS_CHANGED=1
    echo "Installing new dependencies (can take a while on a Pi Zero)..."
    npm install --omit=dev --no-audit --no-fund --loglevel=error || rollback "npm install failed."
    # npm sometimes rewrites package-lock.json; keep it identical to GitHub
    git checkout --quiet -- package-lock.json 2>/dev/null
fi

node --check bot.js || rollback "The new bot.js has errors."
# A broken or half-installed library would only show up after the restart, with the bot already down
node -e 'for (const name of Object.keys(require("./package.json").dependencies)) require(name);' >/dev/null || rollback "The new libraries do not load."
chmod +x update.sh 2>/dev/null

echo "Updated: $(git log --format='%h %s' "$OLD..$NEW" | head -5)"
exit 0
