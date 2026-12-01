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
    flock -n 9 || { echo "Já há uma atualização a decorrer."; exit 1; }
fi

git fetch --quiet origin "$BRANCH" || { echo "Não foi possível contactar o GitHub."; exit 1; }
OLD=$(git rev-parse HEAD)
NEW=$(git rev-parse "origin/$BRANCH")
if [ "$OLD" = "$NEW" ]; then
    echo "Já está na versão mais recente ($(git log -1 --format='%h %s'))."
    exit 10
fi

# O Pi nunca tem alterações próprias ao código: fica sempre igual ao GitHub.
# (reset em vez de merge: funciona mesmo que o histórico do GitHub tenha sido reescrito.
#  O .env, o accounts.json e a pasta data/ não são tocados, porque o git ignora-os.)
git reset --hard --quiet "origin/$BRANCH" || { echo "Não foi possível aplicar a versão nova."; exit 1; }

rollback() {
    echo "$1 A voltar à versão anterior."
    git reset --hard --quiet "$OLD"
    [ "${DEPS_CHANGED:-0}" = 1 ] && npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null 2>&1
    exit 1
}

DEPS_CHANGED=0
if ! git diff --quiet "$OLD" "$NEW" -- package.json package-lock.json; then
    DEPS_CHANGED=1
    echo "A instalar dependências novas (pode demorar no Pi Zero)..."
    npm install --omit=dev --no-audit --no-fund --loglevel=error || rollback "Falha no npm install."
fi

node --check bot.js || rollback "O bot.js novo tem erros."
chmod +x update.sh 2>/dev/null

echo "Atualizado: $(git log --format='%h %s' "$OLD..$NEW" | head -5)"
exit 0
