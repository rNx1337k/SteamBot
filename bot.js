'use strict';
const path = require('path');
const fs = require('fs');
const { execFile, execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');
const TelegramBot = require('node-telegram-bot-api');

const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const BOOSTING_FILE = path.join(__dirname, 'boosting.json');
const DATA_DIR = path.join(__dirname, 'data');
const TOKENS_DIR = path.join(DATA_DIR, 'tokens');
const MAX_GAMES = 32;
const ROTATION_INTERVAL = 2 * 60 * 60 * 1000;
const LOGIN_STAGGER = 15000;
const PROBE_INTERVAL = 3 * 60 * 1000;     // verificação ativa da ligação
const PROBE_TIMEOUT = 45 * 1000;
const PROBE_MAX_FAILS = 2;                // falhas seguidas até recriar a sessão
const GAMES_REFRESH = 60 * 60 * 1000;     // reenvia os jogos a cada hora
const NOTIFY_COOLDOWN = 60 * 60 * 1000;   // não repete o mesmo erro no Telegram
const GUARD_TIMEOUT = 15 * 60 * 1000;     // pedido de código Steam Guard sem resposta expira
const GUARD_RETRY = 60 * 60 * 1000;       // nova tentativa depois de um pedido de código expirar
const MAX_WRONG_CODES = 3;                // códigos 2FA automáticos errados seguidos até desistir
const E = SteamUser.EResult;
const PERSONAS = {
    online: SteamUser.EPersonaState.Online,
    away: SteamUser.EPersonaState.Away,
    busy: SteamUser.EPersonaState.Busy,
    snooze: SteamUser.EPersonaState.Snooze,
    invisible: SteamUser.EPersonaState.Invisible,
    offline: SteamUser.EPersonaState.Offline
};

fs.mkdirSync(TOKENS_DIR, { recursive: true });

function log(msg) {
    console.log(`[${new Date().toISOString()}] ${msg}`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Garante que o rename fica gravado no cartão SD (no Windows não é suportado, ignora-se)
function fsyncDir(dir) {
    try {
        const fd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch {}
}

// Escrita atómica (tmp + fsync + rename) para não corromper ficheiros no cartão SD.
// Permissões 600: o accounts.json tem passwords e não pode ficar legível por outros utilizadores.
function writeJsonAtomic(file, data) {
    const tmp = file + '.tmp';
    try { fs.unlinkSync(tmp); } catch {}
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
        fs.writeSync(fd, JSON.stringify(data, null, 2));
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    fsyncDir(path.dirname(file));
}

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
        if (fallback !== undefined) return fallback;
        throw err;
    }
}

// ---------- Configuração ----------
const TELEGRAM_TOKEN = (process.env.TELEGRAM_TOKEN || '').trim();
const AUTHORIZED_USERS = (process.env.AUTHORIZED_USERS || '')
    .split(',').map(id => parseInt(id.trim(), 10)).filter(Number.isFinite);

if (!TELEGRAM_TOKEN || !AUTHORIZED_USERS.length) {
    log('❌ TELEGRAM_TOKEN ou AUTHORIZED_USERS em falta no .env');
    process.exit(78); // systemd não reinicia com este código (erro de configuração)
}

let config;
try {
    config = readJson(ACCOUNTS_FILE);
    if (!Array.isArray(config.accounts)) throw new Error('falta a lista "accounts"');
} catch (err) {
    log(`❌ Erro ao ler accounts.json: ${err.message}`);
    process.exit(78);
}
// Corrige ficheiros que já tenham ficado com permissões abertas por versões anteriores
for (const f of [ACCOUNTS_FILE, path.join(__dirname, '.env')]) {
    try { fs.chmodSync(f, 0o600); } catch {}
}

// Contas repetidas expulsavam-se uma à outra em ciclo (LogonSessionReplaced)
const duplicateAccounts = [];
{
    const seen = new Set();
    for (const acc of config.accounts) {
        if (!acc || !acc.username) continue;
        const key = acc.username.toLowerCase();
        if (seen.has(key)) duplicateAccounts.push(acc.username);
        seen.add(key);
    }
}

const saved = readJson(BOOSTING_FILE, {});
const state = {
    // anti-ban desligado por defeito: o Steam não bane por farmar horas, a rotação só fazia perder minutos
    antiBanMode: saved.antiBanMode === true,
    accounts: {}
};
const seenAccounts = new Set();
for (const acc of config.accounts) {
    if (!acc || !acc.username || seenAccounts.has(acc.username.toLowerCase())) continue;
    seenAccounts.add(acc.username.toLowerCase());
    const perAccount = saved.accounts && saved.accounts[acc.username];
    state.accounts[acc.username] = typeof perAccount === 'boolean' ? perAccount : saved.boosting !== false;
}

function saveState() {
    try {
        writeJsonAtomic(BOOSTING_FILE, {
            boosting: Object.values(state.accounts).some(Boolean),
            antiBanMode: state.antiBanMode,
            accounts: state.accounts
        });
    } catch (err) {
        log(`⚠️ Erro ao gravar boosting.json: ${err.message}`);
    }
}

function saveConfig() {
    try {
        writeJsonAtomic(ACCOUNTS_FILE, config);
    } catch (err) {
        log(`⚠️ Erro ao gravar accounts.json: ${err.message}`);
    }
}

// ---------- Refresh tokens (evita logins com password a cada reinício) ----------
const tokenFile = username => path.join(TOKENS_DIR, username.replace(/[^a-zA-Z0-9._-]/g, '_') + '.token');

// Um refresh token é um JWT (xxx.yyy.zzz); serve para detetar ficheiros vazios/corrompidos
const isValidToken = t => typeof t === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(t);

function readTokenFile(file) {
    try {
        const t = fs.readFileSync(file, 'utf8').trim();
        return isValidToken(t) ? t : null;
    } catch { return null; }
}

// Se o ficheiro principal ficar corrompido (ex.: falta de luz a meio da escrita), usa a cópia
function readToken(username) {
    const file = tokenFile(username);
    return readTokenFile(file) || readTokenFile(file + '.bak');
}

// Escrita atómica + cópia de segurança: um reinício nunca deve obrigar a novo Steam Guard
function saveToken(username, token) {
    if (!isValidToken(token)) return;
    const file = tokenFile(username);
    const tmp = file + '.tmp';
    try {
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
            fs.writeSync(fd, token);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        if (readTokenFile(file)) fs.copyFileSync(file, file + '.bak');
        fs.renameSync(tmp, file);
        fsyncDir(TOKENS_DIR);
    } catch (err) {
        log(`⚠️ Erro ao gravar token: ${err.message}`);
    }
}

function deleteToken(username) {
    const file = tokenFile(username);
    for (const f of [file, file + '.bak']) {
        try { fs.unlinkSync(f); } catch {}
    }
}

// ---------- Telegram ----------
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: { interval: 1000, params: { timeout: 50 } } });
let lastPollingErrorLog = 0;

bot.on('polling_error', err => {
    if (Date.now() - lastPollingErrorLog > 60000) {
        lastPollingErrorLog = Date.now();
        log(`⚠️ Telegram polling: ${err.code || ''} ${err.message}`);
    }
});
bot.on('error', err => log(`⚠️ Telegram: ${err.message}`));

// O Telegram aceita no máximo 4096 caracteres por mensagem: divide pelas linhas
function splitMessage(text, max = 4000) {
    const parts = [];
    let cur = '';
    for (const line of text.split('\n')) {
        const l = line.length > max ? line.slice(0, max) : line;
        if (cur && cur.length + 1 + l.length > max) { parts.push(cur); cur = l; }
        else cur = cur ? `${cur}\n${l}` : l;
    }
    if (cur) parts.push(cur);
    return parts;
}

async function send(chatId, text) {
    for (const part of splitMessage(String(text))) {
        try {
            await bot.sendMessage(chatId, part);
        } catch (err) {
            log(`⚠️ Falha ao enviar mensagem Telegram: ${err.message}`);
            return;
        }
    }
}

function notify(text) {
    for (const id of AUTHORIZED_USERS) send(id, text);
}

// ---------- Steam ----------
const entries = new Map(); // username -> entry
let shuttingDown = false;

function getTimeOffset() {
    return Promise.race([
        new Promise(resolve => SteamTotp.getTimeOffset((err, offset) => resolve(err ? 0 : offset))),
        sleep(10000).then(() => 0)
    ]);
}

function sanitizeGames(games) {
    return [...new Set((games || []).map(Number).filter(id => Number.isInteger(id) && id > 0))].slice(0, MAX_GAMES);
}

// Nomes dos jogos (preenchido com os dados da biblioteca de cada conta)
const gameNames = new Map();

function gameLabel(id) {
    const name = gameNames.get(Number(id));
    return name ? `${name} (${id})` : String(id);
}

function fmtGames(ids) {
    return ids.map(id => (typeof id === 'number' ? gameLabel(id) : `"${id}"`)).join(', ');
}

// Pede ao Steam os jogos da conta: devolve nome e minutos jogados de cada um
async function fetchOwned(entry) {
    const games = sanitizeGames(entry.account.games);
    if (!entry.connected || !entry.client.steamID || !games.length) return null;
    const res = await Promise.race([
        entry.client.getUserOwnedApps(entry.client.steamID, {
            filterAppids: games, includePlayedFreeGames: true, includeFreeSub: true, includeAppInfo: true
        }),
        sleep(20000).then(() => { throw new Error('sem resposta do Steam'); })
    ]);
    const owned = new Map();
    for (const app of (res && res.apps) || []) {
        if (app.name) gameNames.set(app.appid, app.name);
        owned.set(app.appid, app);
    }
    return { games, owned };
}

// Título personalizado (jogo "não-Steam") + jogos, máximo 32 no total
function gamesList(account) {
    const games = sanitizeGames(account.games);
    const title = typeof account.customTitle === 'string' ? account.customTitle.trim() : '';
    return (title ? [title, ...games] : games).slice(0, MAX_GAMES);
}

function safeGamesPlayed(entry, games) {
    try {
        entry.client.gamesPlayed(games, !!entry.account.kickOtherSessions && games.length > 0);
        entry.lastGamesSent = Date.now();
    } catch (err) {
        log(`⚠️ gamesPlayed (${entry.account.username}): ${err.message}`);
    }
}

function stopRotation(entry) {
    clearTimeout(entry.rotationTimer);
    entry.rotationTimer = null;
}

function applyGames(entry, announce = false) {
    stopRotation(entry);
    entry.paused = false;
    if (!entry.connected) return;

    const { username } = entry.account;
    const games = gamesList(entry.account);
    if (!state.accounts[username] || !games.length) {
        safeGamesPlayed(entry, []);
        return;
    }

    safeGamesPlayed(entry, games);
    log(`🎮 ${username} a farmar: ${fmtGames(games)}`);
    if (announce || !entry.announced) {
        entry.announced = true;
        notify(`🎮 ${username} está a farmar os jogos: ${fmtGames(games)}`);
    }

    if (state.antiBanMode) scheduleRotation(entry);
}

// Anti-ban: a cada ~2h pára 1-3 min e retoma com os jogos numa ordem diferente
function scheduleRotation(entry) {
    const jitter = Math.floor(Math.random() * 20 * 60 * 1000);
    entry.rotationTimer = setTimeout(() => {
        if (!entry.connected || !state.antiBanMode || !state.accounts[entry.account.username]) return;
        entry.paused = true;
        safeGamesPlayed(entry, []);
        const pause = 60000 + Math.floor(Math.random() * 120000);
        entry.rotationTimer = setTimeout(() => {
            const games = sanitizeGames(entry.account.games);
            if (games.length > 1) {
                const shift = Math.floor(Math.random() * games.length);
                entry.account.games = games.slice(shift).concat(games.slice(0, shift));
            }
            applyGames(entry);
        }, pause);
    }, ROTATION_INTERVAL + jitter);
}

function setPersona(entry) {
    const persona = PERSONAS[String(entry.account.persona || 'online').toLowerCase()];
    try {
        entry.client.setPersona(persona === undefined ? PERSONAS.online : persona);
    } catch (err) {
        log(`⚠️ setPersona (${entry.account.username}): ${err.message}`);
    }
}

// Avisa no Telegram, mas não repete o mesmo erro da mesma conta durante 1h
function notifyError(entry, text) {
    const now = Date.now();
    if (entry.lastNotifyText === text && now - entry.lastNotifyAt < NOTIFY_COOLDOWN) return;
    entry.lastNotifyText = text;
    entry.lastNotifyAt = now;
    notify(text);
}

function scheduleRetry(entry, delay) {
    if (shuttingDown) return;
    clearTimeout(entry.retryTimer);
    log(`⏳ ${entry.account.username}: nova tentativa em ${Math.round(delay / 1000)}s`);
    entry.retryTimer = setTimeout(() => {
        entry.retryTimer = null;
        doLogOn(entry);
    }, delay);
}

function doLogOn(entry) {
    if (shuttingDown || entry.connected || entry.loggingIn) return;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;

    const { username, password } = entry.account;
    const token = readToken(username);
    entry.usingToken = !!token;
    entry.loggingIn = true;
    entry.loginStartedAt = Date.now();
    log(`🔄 A logar ${username}${token ? ' (refresh token)' : ''}...`);

    try {
        entry.client.logOn(token ? { refreshToken: token } : { accountName: username, password });
    } catch (err) {
        entry.loggingIn = false;
        log(`⚠️ logOn (${username}): ${err.message}`);
        scheduleRetry(entry, 60000);
    }
}

const TOKEN_REJECTED = new Set([E.InvalidPassword, E.AccessDenied, E.Expired, E.Revoked, E.InvalidSignature].filter(v => v !== undefined));

function createClient(entry) {
    const { account } = entry;
    const { username } = account;
    const client = new SteamUser({ dataDirectory: DATA_DIR, autoRelogin: true, renewRefreshTokens: true });
    entry.client = client;

    client.on('refreshToken', token => {
        const hadToken = !!readToken(username);
        saveToken(username, token);
        log(`🔑 Sessão guardada: ${username}`);
        if (!hadToken) notify(`🔑 Sessão de ${username} guardada. A partir de agora os reinícios não pedem Steam Guard.`);
    });

    client.on('steamGuard', async (domain, callback, lastCodeWrong) => {
        try {
            if (entry.usingToken) log(`⚠️ ${username}: o Steam pediu código mesmo com sessão guardada.`);
            if (!domain && account.sharedSecret) {
                if (lastCodeWrong) {
                    // shared secret errado gerava um código novo a cada 30s, sem fim, até o Steam bloquear a conta
                    if (++entry.wrongCodes >= MAX_WRONG_CODES) {
                        log(`🩺 ${username}: ${entry.wrongCodes} códigos 2FA errados seguidos, a parar.`);
                        notify(`❌ ${username}: o Steam rejeitou ${entry.wrongCodes} códigos automáticos seguidos. ` +
                            `O shared secret deve estar errado — corrige com /secret ${username} <shared_secret>. ` +
                            `Nova tentativa em ${GUARD_RETRY / 60000} min.`);
                        entry.wrongCodes = 0;
                        resetClient(entry, GUARD_RETRY);
                        return;
                    }
                    await sleep(30000);
                    if (entry.client !== client) return;
                }
                const offset = await getTimeOffset();
                callback(SteamTotp.generateAuthCode(account.sharedSecret, offset));
                return;
            }
            entry.pendingGuard = callback;
            entry.pendingGuardMobile = !domain;
            entry.pendingGuardAt = Date.now();
            notify(`🔐 Código Steam Guard ${domain ? `(email ${domain})` : '(app móvel)'} necessário para ${username}` +
                `${lastCodeWrong ? ' — o código anterior estava errado' : ''}.\nResponde com: /code ${username} <código>`);
        } catch (err) {
            log(`⚠️ steamGuard (${username}): ${err.message}`);
        }
    });

    client.on('loggedOn', () => {
        entry.loggingIn = false;
        entry.connected = true;
        entry.attempts = 0;
        entry.wrongCodes = 0;
        entry.probeFails = 0;
        entry.lastAlive = Date.now();
        entry.lastNotifyText = null;
        entry.pendingGuard = null;
        entry.blocked = false;
        log(`✅ Logado: ${username}`);
        setPersona(entry);
        // vai buscar os nomes dos jogos antes de anunciar (máx. 20s; se falhar, mostra só os IDs)
        fetchOwned(entry)
            .catch(err => log(`⚠️ Nomes dos jogos (${username}): ${err.message}`))
            .finally(() => { if (entry.client === client) applyGames(entry); });
    });

    client.on('disconnected', (eresult, msg) => {
        entry.connected = false;
        stopRotation(entry);
        if (shuttingDown) return;
        // autoRelogin do steam-user trata da reconexão; o watchdog cobre o caso de ficar preso
        entry.loggingIn = true;
        entry.loginStartedAt = Date.now();
        log(`🔌 ${username} desconectado (${msg || eresult}). A reconectar automaticamente...`);
    });

    client.on('error', err => {
        entry.loggingIn = false;
        entry.connected = false;
        stopRotation(entry);
        if (shuttingDown) return;

        const r = err.eresult;
        let delay;
        if (entry.usingToken && TOKEN_REJECTED.has(r)) {
            deleteToken(username);
            delay = 5000;
        } else if (r === E.InvalidPassword) {
            delay = 6 * 60 * 60 * 1000;
        } else if (r === E.LoggedInElsewhere) {
            // o dono está a jogar noutro PC; volta assim que ele sair
            delay = account.kickOtherSessions ? 60 * 1000 : 5 * 60 * 1000;
        } else if (r === E.LogonSessionReplaced) {
            // alguém (ou outra instância deste bot) fez login com a mesma conta
            delay = 2 * 60 * 1000;
        } else if (r === E.RateLimitExceeded || r === E.AccountLoginDeniedThrottle) {
            delay = 45 * 60 * 1000;
        } else if (r === E.AccountDisabled || r === E.AccountLockedDown) {
            delay = 12 * 60 * 60 * 1000;
        } else {
            // erros de rede / manutenção do Steam: 30s, 1m, 2m, 4m, 8m, máx. 10m
            delay = Math.min(30000 * 2 ** entry.attempts, 10 * 60 * 1000);
            entry.attempts++;
        }

        log(`❌ Erro (${username}): ${err.message}`);
        notifyError(entry, `❌ Erro (${username}): ${err.message}\nNova tentativa em ${Math.round(delay / 60000) || 1} min.`);
        scheduleRetry(entry, delay);
    });

    client.on('playingState', blocked => {
        if (blocked && !entry.blocked) {
            entry.blocked = true;
            log(`⏸️ ${username} está a jogar noutro dispositivo.`);
        } else if (!blocked && entry.blocked) {
            entry.blocked = false;
            log(`▶️ ${username} libertado, a retomar boost.`);
            setTimeout(() => applyGames(entry), 5000);
        }
    });

    return client;
}

// Desliga o cliente atual de vez (usado ao recriar o cliente ou ao remover a conta)
function disposeClient(entry) {
    const old = entry.client;
    old.removeAllListeners();
    old.on('error', () => {});
    // Garante que o cliente antigo nunca volta a ligar sozinho (senão as duas sessões
    // expulsam-se uma à outra com LogonSessionReplaced)
    old.options.autoRelogin = false;
    old.logOn = () => {};
    old.on('loggedOn', () => { try { old.logOff(); } catch {} });
    try { old._resetExponentialBackoff('logOn'); } catch {}
    try { old.logOff(); } catch {}
    setTimeout(() => { try { old._disconnect(true); } catch {} }, 5000);
    stopRotation(entry);
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    entry.connected = false;
    entry.loggingIn = false;
    entry.pendingGuard = null;
}

// Descarta o cliente atual e cria um novo (recuperação de estados presos)
function resetClient(entry, delay = 5000) {
    disposeClient(entry);
    createClient(entry);
    scheduleRetry(entry, delay);
}

function addEntry(account, loginDelay) {
    const entry = {
        account, client: null, connected: false, loggingIn: false, loginStartedAt: 0,
        retryTimer: null, rotationTimer: null, attempts: 0, wrongCodes: 0, blocked: false,
        pendingGuard: null, pendingGuardMobile: false, pendingGuardAt: 0,
        usingToken: false, announced: false, paused: false,
        probing: false, probeFails: 0, lastAlive: 0, lastGamesSent: 0,
        lastNotifyText: null, lastNotifyAt: 0
    };
    createClient(entry);
    entries.set(account.username, entry);
    setTimeout(() => doLogOn(entry), loginDelay);
    return entry;
}

// ---------- Atualizações (git) ----------
const VERSION_FILE = path.join(DATA_DIR, 'version');

function gitVersion() {
    try {
        return execFileSync('git', ['log', '-1', '--format=%h %s'], { cwd: __dirname, timeout: 10000 }).toString().trim();
    } catch { return null; }
}

let updating = false;
function runUpdate(chatId) {
    if (updating) { send(chatId, 'ℹ️ Já há uma atualização a decorrer.'); return; }
    updating = true;
    send(chatId, '🔄 A procurar atualizações...');
    execFile('bash', [path.join(__dirname, 'update.sh')], { cwd: __dirname, timeout: 20 * 60 * 1000 }, (err, stdout, stderr) => {
        updating = false;
        const out = `${stdout}${stderr}`.trim().split('\n').slice(-8).join('\n');
        const code = err ? err.code : 0;
        if (code === 10) { send(chatId, `✅ ${out}`); return; }
        if (code !== 0) { send(chatId, `❌ Atualização falhou (o bot continua na versão atual):\n${out}`); return; }
        log(`🆕 ${out}`);
        send(chatId, `🆕 ${out}\n♻️ A reiniciar o bot (volta em ~30 s)...`)
            .finally(() => shutdown('update'));
    });
}

const isValidSecret = s =>typeof s === 'string' && Buffer.from(s, 'base64').length === 20;

// ---------- Comandos Telegram ----------
function findEntry(username) {
    if (!username) return null;
    const u = username.toLowerCase();
    for (const [name, entry] of entries) if (name.toLowerCase() === u) return entry;
    return null;
}

function targets(arg) {
    if (!arg) return null;
    if (['all', 'todas', 'todos'].includes(arg.toLowerCase())) return [...entries.values()];
    const e = findEntry(arg);
    return e ? [e] : null;
}

const HELP = `💡 Comandos disponíveis:
/mod antiban - Liga/desliga a pausa e rotação a cada ~2h.
/start <username|all> - Inicia o boost.
/stop <username|all> - Para o boost.
/restart <username|all> - Força novo login.
/addaccount <username> <password> [shared_secret] - Adiciona uma conta.
/removeaccount <username> confirmar - Remove uma conta.
/addgame <username> <game_id> [game_id...] - Adiciona jogos.
/removegame <username> <game_id> [game_id...] - Remove jogos.
/listgames - Lista os jogos de todas as contas.
/hours [username|all] - Horas acumuladas em cada jogo.
/status - Estado do boost e das contas.
/code <username> <codigo> - Envia o código Steam Guard.
/secret <username> <shared_secret|off> - Códigos Steam Guard automáticos.
/persona <username|all> <online|away|busy|snooze|invisible|offline> - Estado do perfil.
/title <username|all> <texto|off> - Título personalizado ("a jogar: texto").
/kick <username|all> - Liga/desliga expulsar outras sessões de jogo.
/update - Atualiza o bot a partir do GitHub.
/help - Mostra esta lista.`;

// Menu que o Telegram mostra ao escrever "/"
const BOT_COMMANDS = [
    ['status', 'Estado do boost e das contas'],
    ['hours', 'Horas acumuladas em cada jogo'],
    ['listgames', 'Lista os jogos de todas as contas'],
    ['start', 'Inicia o boost: /start <conta|all>'],
    ['stop', 'Para o boost: /stop <conta|all>'],
    ['restart', 'Força novo login: /restart <conta|all>'],
    ['addaccount', 'Adiciona conta: /addaccount <conta> <password> [secret]'],
    ['removeaccount', 'Remove conta: /removeaccount <conta> confirmar'],
    ['addgame', 'Adiciona jogos: /addgame <conta> <id...>'],
    ['removegame', 'Remove jogos: /removegame <conta> <id...>'],
    ['code', 'Código Steam Guard: /code <conta> <código>'],
    ['persona', 'Estado do perfil: /persona <conta|all> <estado>'],
    ['title', 'Título personalizado: /title <conta|all> <texto|off>'],
    ['kick', 'Expulsar outras sessões: /kick <conta|all>'],
    ['secret', 'Shared secret: /secret <conta> <secret|off>'],
    ['mod', 'Anti-ban: /mod antiban'],
    ['update', 'Atualiza o bot a partir do GitHub'],
    ['help', 'Lista de comandos']
].map(([command, description]) => ({ command, description }));

async function sendHours(chatId, list) {
    const blocks = [];
    for (const e of list) {
        const name = e.account.username;
        if (!sanitizeGames(e.account.games).length) { blocks.push(`👤 ${name}: sem jogos`); continue; }
        if (!e.connected) { blocks.push(`👤 ${name}: offline`); continue; }
        try {
            const res = await fetchOwned(e);
            if (!res) { blocks.push(`👤 ${name}: ainda a ligar, tenta daqui a pouco`); continue; }
            const { games, owned } = res;
            const lines = games.map(id => {
                const app = owned.get(id);
                if (!app) return `• ${gameLabel(id)}: ⚠️ não está na biblioteca (não conta horas)`;
                return `• ${gameLabel(id)}: ${(app.playtime_forever / 60).toFixed(1)} h`;
            });
            blocks.push(`👤 ${name}:\n${lines.join('\n')}`);
        } catch (err) {
            blocks.push(`👤 ${name}: ❌ ${err.message}`);
        }
    }
    send(chatId, `⏱️ Horas:\n\n${blocks.join('\n\n')}`);
}

function handleMessage(msg) {
    if (!msg || typeof msg.text !== 'string' || !msg.chat) return;
    const chatId = msg.chat.id;
    const fromId = msg.from && msg.from.id;

    if (!AUTHORIZED_USERS.includes(chatId) && !AUTHORIZED_USERS.includes(fromId)) {
        send(chatId, '⛔ Não tens permissão para controlar este bot.');
        return;
    }

    const parts = msg.text.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase().replace(/@\w+$/, '');
    const args = parts.slice(1);

    switch (cmd) {
        case '/mod': {
            const mode = (args[0] || '').toLowerCase();
            if (mode === 'antiban') {
                state.antiBanMode = !state.antiBanMode;
                for (const e of entries.values()) applyGames(e);
                send(chatId, `🔄 Modo anti-ban ${state.antiBanMode ? 'ativado' : 'desativado'}.`);
            } else {
                send(chatId, '❌ Use: /mod antiban');
                return;
            }
            saveState();
            break;
        }
        case '/start':
        case '/stop': {
            if (!args[0]) { send(chatId, HELP); return; }
            const list = targets(args[0]);
            if (!list) { send(chatId, '❌ Conta não encontrada.'); return; }
            const on = cmd === '/start';
            for (const e of list) {
                state.accounts[e.account.username] = on;
                applyGames(e, on);
            }
            saveState();
            send(chatId, on ? `🚀 Boost iniciado para ${args[0]}.` : `🛑 Boost parado para ${args[0]}.`);
            break;
        }
        case '/restart': {
            const list = targets(args[0]);
            if (!list) { send(chatId, '❌ Use: /restart <username|all>'); return; }
            // só reinicia se a conta ainda existir (pode ter sido removida durante o intervalo)
            list.forEach((e, i) => setTimeout(() => {
                if (entries.get(e.account.username) === e) resetClient(e);
            }, i * LOGIN_STAGGER));
            send(chatId, `🔁 A reiniciar login de ${list.length} conta(s).`);
            break;
        }
        case '/addaccount': {
            // Apaga logo a mensagem para a password não ficar no histórico do chat
            bot.deleteMessage(chatId, msg.message_id).catch(() => {});
            const [username, password, secret] = args;
            if (!username || !password) {
                send(chatId, '❌ Use: /addaccount <username> <password> [shared_secret]');
                return;
            }
            if (findEntry(username)) { send(chatId, `❌ A conta ${username} já existe.`); return; }
            if (['all', 'todas', 'todos'].includes(username.toLowerCase())) {
                send(chatId, '❌ Esse nome está reservado para os comandos (/start all, ...).');
                return;
            }
            if (secret && !isValidSecret(secret)) {
                send(chatId, '❌ Shared secret inválido (é o campo "shared_secret" do .maFile, 28 caracteres a acabar em "="). Podes omiti-lo.');
                return;
            }
            const account = { username, password, games: [] };
            if (secret) account.sharedSecret = secret;
            config.accounts.push(account);
            saveConfig();
            state.accounts[username] = true;
            saveState();
            addEntry(account, 1000);
            send(chatId, `✅ Conta ${username} adicionada, a fazer login...\n` +
                `${secret ? '' : 'Se o Steam pedir código, responde com /code.\n'}` +
                `Depois adiciona jogos com: /addgame ${username} <game_id>`);
            break;
        }
        case '/update':
            runUpdate(chatId);
            break;
        case '/removeaccount': {
            const [username, confirm] = args;
            const entry = findEntry(username);
            if (!entry) { send(chatId, '❌ Use: /removeaccount <username> confirmar'); return; }
            const name = entry.account.username;
            if ((confirm || '').toLowerCase() !== 'confirmar') {
                send(chatId, `⚠️ Isto remove ${name} do bot e apaga a sessão guardada.\nPara confirmar: /removeaccount ${name} confirmar`);
                return;
            }
            disposeClient(entry);
            entries.delete(name);
            deleteToken(name);
            config.accounts = config.accounts.filter(a => !a || !a.username || a.username.toLowerCase() !== name.toLowerCase());
            saveConfig();
            delete state.accounts[name];
            saveState();
            log(`🗑️ Conta removida: ${name}`);
            send(chatId, `🗑️ Conta ${name} removida.`);
            break;
        }
        case '/addgame':
        case '/removegame': {
            const [username, ...rawIds] = args;
            // aceita "730 440" e também "730,440"
            const ids = rawIds.join(',').split(',').filter(Boolean).map(Number);
            if (!username || !ids.length || ids.some(id => !Number.isInteger(id) || id <= 0)) {
                send(chatId, `❌ Comando inválido. Use: ${cmd} <username> <game_id> [game_id...]`);
                return;
            }
            const entry = findEntry(username);
            if (!entry) { send(chatId, '❌ Conta não encontrada.'); return; }
            const acc = entry.account;
            acc.games = sanitizeGames(acc.games);
            // o título personalizado ocupa um dos 32 lugares; sem isto o último jogo era ignorado em silêncio
            const hasTitle = typeof acc.customTitle === 'string' && acc.customTitle.trim() !== '';
            const maxGames = MAX_GAMES - (hasTitle ? 1 : 0);
            const done = [], skipped = [];
            for (const id of [...new Set(ids)]) {
                if (cmd === '/addgame') {
                    if (acc.games.includes(id)) skipped.push(`${id} (já existe)`);
                    else if (acc.games.length >= maxGames) skipped.push(`${id} (máx. ${maxGames} jogos)`);
                    else { acc.games.push(id); done.push(id); }
                } else if (acc.games.includes(id)) {
                    acc.games = acc.games.filter(g => g !== id);
                    done.push(id);
                } else {
                    skipped.push(`${id} (não existe)`);
                }
            }
            if (done.length) {
                saveConfig();
                applyGames(entry);
                // atualiza os nomes em segundo plano
                if (cmd === '/addgame') fetchOwned(entry).catch(() => {});
            }
            const verb = cmd === '/addgame' ? 'adicionado(s) a' : 'removido(s) de';
            send(chatId, [
                done.length ? `✅ ${done.join(', ')} ${verb} ${acc.username}.` : '',
                skipped.length ? `⚠️ Ignorado(s): ${skipped.join(', ')}` : ''
            ].filter(Boolean).join('\n'));
            break;
        }
        case '/listgames': {
            const list = [...entries.values()].map(({ account: a }) => {
                const games = sanitizeGames(a.games);
                return `👤 ${a.username}:\n${games.length ? games.map(id => `🎮 ${gameLabel(id)}`).join('\n') : 'Nenhum jogo'}`;
            }).join('\n\n');
            send(chatId, `📋 Jogos:\n${list}`);
            break;
        }
        case '/hours': {
            const list = args[0] ? targets(args[0]) : [...entries.values()];
            if (!list) { send(chatId, '❌ Use: /hours [username|all]'); return; }
            sendHours(chatId, list).catch(err => send(chatId, `❌ ${err.message}`));
            break;
        }
        case '/status': {
            const lines = [...entries.values()].map(e => {
                const s = e.connected ? (e.blocked ? '⏸️ a jogar noutro sítio' : '🟢 online')
                    : e.pendingGuard ? '🔐 à espera de código'
                    : e.retryTimer ? '⏳ à espera para tentar' : '🟡 a ligar';
                const alive = e.connected && e.lastAlive ? ` | ✔ há ${Math.round((Date.now() - e.lastAlive) / 60000)} min` : '';
                const guard = readToken(e.account.username) ? '🔑' : '⚠️ sem sessão';
                const auto = e.account.sharedSecret ? ' | 2FA auto' : '';
                return `${e.account.username}: ${s} | boost ${state.accounts[e.account.username] ? 'on' : 'off'}${alive} | ${guard}${auto}`;
            });
            const mem = Math.round(process.memoryUsage().rss / 1048576);
            const up = Math.round(process.uptime() / 3600 * 10) / 10;
            send(chatId, `🚀 Status:\nAnti-ban: ${state.antiBanMode ? 'on' : 'off'}\nRAM: ${mem} MB | Uptime: ${up} h\n\n👥 Contas:\n${lines.join('\n')}`);
            break;
        }
        case '/code': {
            const [username, code] = args;
            const entry = findEntry(username);
            if (!entry) { send(chatId, '❌ Use: /code <username> <código>'); return; }
            if (!entry.pendingGuard) { send(chatId, `ℹ️ Nenhum código pendente para ${entry.account.username}.`); return; }
            if (!/^[a-zA-Z0-9]{5,7}$/.test(code || '')) { send(chatId, '❌ Código inválido. Apenas letras e números, entre 5 a 7 caracteres.'); return; }
            const cb = entry.pendingGuard;
            entry.pendingGuard = null;
            cb(code.toUpperCase());
            send(chatId, `✅ Código enviado para a conta ${entry.account.username}.`);
            break;
        }
        case '/secret': {
            // Apaga logo a mensagem para o segredo não ficar no histórico do chat
            bot.deleteMessage(chatId, msg.message_id).catch(() => {});
            const [username, secret] = args;
            const entry = findEntry(username);
            if (!entry) { send(chatId, '❌ Use: /secret <username> <shared_secret>  (ou "off" para remover)'); return; }
            if ((secret || '').toLowerCase() === 'off') {
                delete entry.account.sharedSecret;
                saveConfig();
                send(chatId, `✅ Shared secret removido de ${entry.account.username}.`);
                return;
            }
            let valid = false;
            try { valid = Buffer.from(secret || '', 'base64').length === 20; } catch {}
            if (!valid) { send(chatId, '❌ Shared secret inválido (é o campo "shared_secret" do .maFile, 28 caracteres a acabar em "=").'); return; }
            entry.account.sharedSecret = secret;
            entry.wrongCodes = 0;
            saveConfig();
            send(chatId, `✅ Shared secret guardado para ${entry.account.username}. Os códigos Steam Guard passam a ser automáticos.`);
            if (entry.pendingGuard && entry.pendingGuardMobile) {
                const cb = entry.pendingGuard;
                entry.pendingGuard = null;
                getTimeOffset().then(offset => cb(SteamTotp.generateAuthCode(secret, offset)));
            }
            break;
        }
        case '/persona': {
            const list = targets(args[0]);
            const persona = (args[1] || '').toLowerCase();
            if (!list || !(persona in PERSONAS)) {
                send(chatId, `❌ Use: /persona <username|all> <${Object.keys(PERSONAS).join('|')}>`);
                return;
            }
            for (const e of list) {
                e.account.persona = persona;
                if (e.connected) setPersona(e);
            }
            saveConfig();
            send(chatId, `✅ Estado ${persona} aplicado a ${list.length} conta(s).`);
            break;
        }
        case '/title': {
            const list = targets(args[0]);
            const title = args.slice(1).join(' ').slice(0, 64);
            if (!list || !title) { send(chatId, '❌ Use: /title <username|all> <texto|off>'); return; }
            for (const e of list) {
                if (title.toLowerCase() === 'off') delete e.account.customTitle;
                else e.account.customTitle = title;
                applyGames(e);
            }
            saveConfig();
            send(chatId, title.toLowerCase() === 'off' ? '✅ Título removido.' : `✅ Título "${title}" aplicado.`);
            break;
        }
        case '/kick': {
            const list = targets(args[0]);
            if (!list) { send(chatId, '❌ Use: /kick <username|all>'); return; }
            for (const e of list) {
                e.account.kickOtherSessions = !e.account.kickOtherSessions;
                applyGames(e);
            }
            saveConfig();
            send(chatId, list.map(e => `${e.account.username}: expulsar outras sessões ${e.account.kickOtherSessions ? 'ON' : 'OFF'}`).join('\n'));
            break;
        }
        case '/help':
            send(chatId, HELP);
            break;
        default:
            send(chatId, '❓ Comando inválido. Usa /help para ver os comandos.');
    }
}

bot.on('message', msg => {
    try {
        handleMessage(msg);
    } catch (err) {
        log(`⚠️ Erro ao processar comando: ${err.stack || err.message}`);
    }
});

// ---------- Verificação ativa da sessão ----------
// O steam-user não deteta uma ligação TCP "meio morta" (ex.: Wi-Fi do Pi cai em silêncio).
// Fazemos um pedido leve ao Steam; qualquer resposta (mesmo erro) prova que a sessão está viva.
async function probe(entry) {
    if (!entry.connected || entry.probing || shuttingDown) return;
    entry.probing = true;
    const client = entry.client;
    try {
        const alive = await Promise.race([
            client.getPlayerCount(730).then(() => true, err => !!err && err.eresult !== undefined),
            sleep(PROBE_TIMEOUT).then(() => false)
        ]);
        if (client !== entry.client || !entry.connected) return;

        if (alive) {
            entry.probeFails = 0;
            entry.lastAlive = Date.now();
            // reenvia os jogos periodicamente para o Steam não "esquecer" o estado
            if (!entry.paused && !entry.blocked && Date.now() - entry.lastGamesSent > GAMES_REFRESH) {
                const games = state.accounts[entry.account.username] ? gamesList(entry.account) : [];
                if (games.length) safeGamesPlayed(entry, games);
            }
        } else if (++entry.probeFails >= PROBE_MAX_FAILS) {
            log(`🩺 ${entry.account.username}: sessão sem resposta, a recriar ligação.`);
            resetClient(entry);
        } else {
            log(`🩺 ${entry.account.username}: sem resposta do Steam (${entry.probeFails}/${PROBE_MAX_FAILS}).`);
        }
    } finally {
        entry.probing = false;
    }
}

setInterval(() => {
    [...entries.values()].forEach((entry, i) => {
        // espalha as verificações para não sobrecarregar o Pi
        setTimeout(() => probe(entry).catch(err => log(`⚠️ probe: ${err.message}`)), i * 5000);
    });
}, PROBE_INTERVAL);

// ---------- Watchdog ----------
setInterval(() => {
    if (shuttingDown) return;
    for (const entry of entries.values()) {
        // pedido de código sem resposta: sem isto a conta ficava presa para sempre
        if (entry.pendingGuard && Date.now() - entry.pendingGuardAt > GUARD_TIMEOUT) {
            log(`🩺 ${entry.account.username}: código Steam Guard não recebido, a tentar de novo mais tarde.`);
            notify(`⌛ O pedido de código Steam Guard de ${entry.account.username} expirou. ` +
                `Nova tentativa em ${GUARD_RETRY / 60000} min (ou usa /restart ${entry.account.username}).`);
            resetClient(entry, GUARD_RETRY);
            continue;
        }
        if (entry.connected || entry.pendingGuard || entry.retryTimer) continue;
        if (!entry.loggingIn) {
            doLogOn(entry);
        } else if (Date.now() - entry.loginStartedAt > 10 * 60 * 1000) {
            log(`🩺 ${entry.account.username} preso a ligar há >10 min, a recriar cliente.`);
            resetClient(entry);
        }
    }
    if (!bot.isPolling()) {
        log('🩺 Polling do Telegram parado, a reiniciar.');
        bot.startPolling().catch(err => log(`⚠️ startPolling: ${err.message}`));
    }
}, 5 * 60 * 1000);

setInterval(() => {
    log(`📊 RAM ${Math.round(process.memoryUsage().rss / 1048576)} MB, uptime ${Math.round(process.uptime() / 60)} min`);
}, 60 * 60 * 1000);

// ---------- Processo ----------
process.on('unhandledRejection', reason => log(`⚠️ unhandledRejection: ${(reason && reason.stack) || reason}`));
process.on('uncaughtException', err => {
    log(`💥 uncaughtException: ${err.stack || err.message}`);
    // estado pode estar inconsistente: sai e deixa o systemd reiniciar
    setTimeout(() => process.exit(1), 1000);
});

function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`🛑 ${signal} recebido, a terminar...`);
    for (const entry of entries.values()) {
        stopRotation(entry);
        clearTimeout(entry.retryTimer);
        try { entry.client.logOff(); } catch {}
    }
    bot.stopPolling().catch(() => {});
    setTimeout(() => process.exit(0), 3000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ---------- Arranque ----------
for (const account of config.accounts) {
    if (!account || !account.username || findEntry(account.username)) continue;
    addEntry(account, entries.size * LOGIN_STAGGER);
}
saveState();
bot.setMyCommands(BOT_COMMANDS).catch(err => log(`⚠️ setMyCommands: ${err.message}`));
if (duplicateAccounts.length) {
    log(`⚠️ Contas repetidas no accounts.json (ignoradas): ${duplicateAccounts.join(', ')}`);
    notify(`⚠️ Contas repetidas no accounts.json foram ignoradas: ${duplicateAccounts.join(', ')}`);
}
// Avisa quando arrancou numa versão nova (via /update ou atualização automática)
{
    const version = gitVersion();
    if (version) {
        let previous = null;
        try { previous = fs.readFileSync(VERSION_FILE, 'utf8').trim(); } catch {}
        if (version !== previous) {
            if (previous) notify(`🆕 Bot atualizado para: ${version}`);
            try { fs.writeFileSync(VERSION_FILE, version); } catch {}
        }
    }
}
log(`🤖 Bot iniciado com ${entries.size} conta(s).`);
