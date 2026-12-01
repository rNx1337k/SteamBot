#!/bin/bash
# Vai buscar a versão mais recente ao GitHub (corre como o utilizador do bot, sem sudo).
# Saída: 0 = atualizado (é preciso reiniciar o bot), 10 = já estava atualizado, 1 = erro (nada mudou)
set -u
cd "$(dirname "$0")" || exit 1
BRANCH=main

# Evita duas atualizações ao mesmo tempo (/update no Telegram + atualização automática)
mkdir -p data
exec 9>data/update.lock
if command -v flock >/dev/null; then
    flock -n 9 || { echo "An update is already running."; exit 1; }
fi

git fetch --quiet origin "$BRANCH" || { echo "Could not reach GitHub."; exit 1; }
OLD=$(git rev-parse HEAD)
NEW=$(git rev-parse "origin/$BRANCH")
if [ "$OLD" = "$NEW" ]; then
    echo "Already up to date ($(git log -1 --format='%h %s'))."
    exit 10
fi

# O Pi nunca tem alterações próprias ao código: fica sempre igual ao GitHub.
# (reset em vez de merge: funciona mesmo que o histórico do GitHub tenha sido reescrito.
#  O .env, o accounts.json e a pasta data/ não são tocados, porque o git ignora-os.)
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
fi

node --check bot.js || rollback "The new bot.js has errors."
chmod +x update.sh 2>/dev/null

echo "Updated: $(git log --format='%h %s' "$OLD..$NEW" | head -5)"
exit 0
