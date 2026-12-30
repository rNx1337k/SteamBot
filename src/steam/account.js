'use strict';
// One Steam account: its client, login, recovery and the games it is idling.
//
// connected ── a session is open
// loggingIn ── a login or a reconnection is running (steam-user reconnects by itself after network errors)
// guard     ── waiting for the owner to send a Steam Guard code
// retryTimer ─ waiting before the next login
// Every way out of a session ends in one of these; the watchdog covers a login that never answers.
const { sleep, withTimeout, userError } = require('../util');
const games = require('./games');
const { retryPlan, isTokenRejected } = require('./retry');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const DEFAULT_TIMERS = Object.freeze({
    resetDelay: 5000,           // lets Steam close the old session before the new login
    resumeDelay: 5000,          // after the owner stops playing on another device
    tokenRetry: 5000,           // password login after a rejected session
    wrongCodeWait: 30000,       // a new automatic code exists every 30 s
    breakerWindow: HOUR,        // too many broken sessions in this time...
    breakerWait: HOUR,          // ...and the account rests this long
    noPasswordRetry: 6 * HOUR,
    rotationHour: HOUR          // tests make rotations quick
});
const MAX_RESETS = 5;

const PERSONAS = Object.freeze({ online: 'Online', away: 'Away', busy: 'Busy', snooze: 'Snooze', invisible: 'Invisible', offline: 'Offline' });

// Durations use a clock that never jumps: a Raspberry Pi boots with an old date and corrects it
// minutes later, which would look like an account offline for weeks.
const now = () => performance.now();
const toDate = t => (t === null ? null : Math.round(Date.now() - (now() - t)));

class Account {
    /** raw: the entry of accounts.json, changed in place. manager: see manager.js. */
    constructor(ctx, manager, raw) {
        this.ctx = ctx;
        this.manager = manager;
        this.raw = raw;
        this.timers = { ...DEFAULT_TIMERS, ...ctx.timers };

        this.client = null;
        this.removed = false;
        this.connected = false;
        this.loggingIn = false;
        this.loginStartedAt = 0;
        this.usingToken = false;
        this.attempts = 0;
        this.retryTimer = null;
        this.retryAt = null;
        this.restartTimer = null;

        this.guard = null;              // { domain, mobile, at, submit }
        this.codeSent = false;          // a code was sent and Steam did not log in yet
        this.wrongCodes = 0;

        this.blocked = false;           // the owner is playing on another device
        this.resumeTimer = null;
        this.probing = false;
        this.probeFails = 0;
        this.lastAlive = null;
        this.lastGamesSent = 0;
        this.announced = false;
        this.notOwned = new Set();      // filled in by the library

        this.connectedSince = null;
        this.offlineSince = now();
        this.offlineAlerted = false;    // the owner already knows about this outage
        this.lastError = null;          // { at, message, eresult }
        this.notified = new Map();      // error -> when the owner was told
        this.wasOnline = false;
        this.reconnects = [];
        this.resets = [];
        this.breakerUntil = null;
        this.breakerAlerted = false;

        // rotation: kept in memory only, accounts.json keeps the order the owner chose
        this.current = [];              // games of this turn
        this.turns = new Map();
        this.turnMs = 0;                // time this turn already ran
        this.turnFrom = null;           // running since, or null while nothing is idling
        this.rotationTimer = null;
    }

    get username() { return this.raw.username; }
    get games() { return games.sanitizeGames(this.raw.games, this.ctx.limits.gamesPerAccount); }
    get title() { return games.sanitizeTitle(this.raw.customTitle); }
    get maxSlots() { return games.gameSlots(this.raw.customTitle, this.ctx.limits.slots); }
    get idling() { return this.manager.isIdling(this.username); }
    get hasSession() { return this.manager.tokens.has(this.username); }
    get rotation() {
        return games.rotationOf(this.raw.rotationHours, this.manager.rotationEnabled(), Number(this.ctx.settings.get('rotationHours')) || 4);
    }

    _log(level, text) { this.ctx.log[level](text); }

    _event(type, text, level = 'info') { this.ctx.events.add(type, text, { account: this.username, level }); }

    // ---------- Login ----------

    /** Called by the login queue. Returns true when a login really began. */
    login() {
        if (this.ctx.shuttingDown || this.removed || this.connected || this.loggingIn || this.retryTimer) return false;
        const { username, password } = this.raw;
        const token = this.manager.tokens.read(username);
        if (!token && !password) {
            // without a password steam-user would try to log in with an empty one, again and again
            this._fail('No password saved', `Send it with /setpassword ${username} <password>`, this.timers.noPasswordRetry);
            return false;
        }
        if (!this.client) this._createClient();
        this.usingToken = !!token;
        this.loggingIn = true;
        this.loginStartedAt = now();
        this._log('info', `🔄 Logging in ${username}${token ? ' (refresh token)' : ''}...`);
        try {
            this.client.logOn(token ? { refreshToken: token } : { accountName: username, password });
        } catch (err) {
            this.loggingIn = false;
            this._log('error', `⚠️ logOn (${username}): ${err.message}`);
            this.retryIn(60000);
        }
        return true;
    }

    retryIn(delay) {
        if (this.ctx.shuttingDown || this.removed) return;
        clearTimeout(this.retryTimer);
        this._log('info', `⏳ ${this.username}: retrying in ${Math.round(delay / 1000)}s`);
        this.retryAt = now() + delay;
        this.retryTimer = setTimeout(() => {
            this._clearRetry();
            this.manager.queueLogin(this);
        }, delay);
    }

    _clearRetry() {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.retryAt = null;
    }

    _createClient() {
        const { SteamUser } = this.ctx.deps;
        const client = new SteamUser({ dataDirectory: this.ctx.config.paths.data, autoRelogin: true, renewRefreshTokens: true });
        this.client = client;
        client.on('refreshToken', token => this._onToken(token));
        client.on('steamGuard', (domain, callback, lastCodeWrong) => {
            this._onGuard(client, domain, callback, lastCodeWrong)
                .catch(err => this._log('error', `⚠️ steamGuard (${this.username}): ${err.message}`));
        });
        client.on('loggedOn', () => this._onLoggedOn(client));
        client.on('disconnected', (eresult, message) => this._onDisconnected(eresult, message));
        client.on('error', err => this._onError(err));
        client.on('playingState', blocked => this._onPlayingState(client, blocked));
    }

    // steam-user has no public way to stop a client for good, so these internals may change in an update
    _call(client, method, ...args) {
        if (typeof client[method] !== 'function') {
            this._log('warn', `⚠️ steam-user has no ${method}() any more: closing the old session may be incomplete.`);
            return;
        }
        try {
            client[method](...args);
        } catch (err) {
            this._log('warn', `⚠️ ${method} (${this.username}): ${err.message}`);
        }
    }

    /** Shuts the current client down for good. */
    dispose() {
        const old = this.client;
        this.client = null;
        this._stopRotation();
        this._clearRetry();
        clearTimeout(this.resumeTimer);
        this.manager.unqueue(this);
        this._markOffline();
        this.loggingIn = false;
        this.guard = null;
        this.codeSent = false;
        this.blocked = false;
        if (!old) return;
        old.removeAllListeners();
        old.on('error', () => {});      // an 'error' nobody listens to would crash the process; this client is gone
        // The old client must never reconnect on its own: both sessions would kick each other
        // out with LogonSessionReplaced, forever
        if (old.options) old.options.autoRelogin = false;
        old.logOn = () => {};
        old.on('loggedOn', () => this._call(old, 'logOff'));
        this._call(old, '_resetExponentialBackoff', 'logOn');
        this._call(old, 'logOff');
        setTimeout(() => this._call(old, '_disconnect', true), 5000).unref();
    }

    /** Drops the client and logs in again with a new one (recovery from stuck states). */
    reset(delay = this.timers.resetDelay) {
        this.dispose();
        this.retryIn(delay);
    }

    /** A reset the bot decided on. Too many in a row mean that it isn't helping: rest for a while. */
    recover(reason) {
        this._event('reset', `Session recreated: ${reason}`, 'warn');
        this.reset(this._breaker() || this.timers.resetDelay);
    }

    /** Counts a broken session. Returns how long to rest, or 0 while there were few. */
    _breaker() {
        const t = now();
        this.resets = this.resets.filter(at => t - at < this.timers.breakerWindow);
        this.resets.push(t);
        const max = this.ctx.limits.resetsPerHour || MAX_RESETS;
        if (this.resets.length <= max) return 0;
        const count = this.resets.length;
        const minutes = Math.round(this.timers.breakerWait / 60000);
        this.resets = [];
        this.breakerUntil = t + this.timers.breakerWait;
        const text = `the session broke ${count} times in ${Math.round(this.timers.breakerWindow / 60000)} min, waiting ${minutes} min before trying again`;
        this._log('warn', `🩺 ${this.username}: ${text}.`);
        this._event('reset', `Resting: ${text}`, 'error');
        if (!this.breakerAlerted) {
            this.breakerAlerted = true;
            this._alert(`🩺 ${this.username}: ${text}.\nIs another program using this account, or is the network unstable? ` +
                `To try now: /restart ${this.username}`);
        }
        return this.timers.breakerWait;
    }

    /** The owner asked for a new login: forget the penalties. */
    restart() {
        if (this.removed) return;
        this.resets = [];
        this.breakerUntil = null;
        this.breakerAlerted = false;
        this.attempts = 0;
        this.wrongCodes = 0;
        this.reset();
    }

    remove() {
        this.dispose();
        this.removed = true;
        clearTimeout(this.restartTimer);
    }

    /** Resolves when Steam confirmed the log-off (or after `wait`). */
    shutdown(wait) {
        this._stopRotation();
        this._clearRetry();
        clearTimeout(this.resumeTimer);
        clearTimeout(this.restartTimer);
        const { client } = this;
        if (!client) return Promise.resolve();
        const gone = this.connected ? new Promise(resolve => client.once('disconnected', resolve)) : Promise.resolve();
        this._call(client, 'logOff');
        return withTimeout(gone, wait, 'timeout').catch(() => { /* no answer: the process is ending anyway */ });
    }

    // ---------- Steam events ----------

    _onToken(token) {
        const first = !this.hasSession;
        if (!this.manager.tokens.save(this.username, token)) return;
        this._log('info', `🔑 Session saved: ${this.username}`);
        this._event('session', first ? 'Session saved' : 'Session renewed');
        if (first) this.ctx.notify('session', `🔑 Session for ${this.username} saved. Restarts will no longer ask for Steam Guard.`);
    }

    async _onGuard(client, domain, callback, lastCodeWrong) {
        const { username } = this;
        const mobile = domain === null || domain === undefined;     // an email code always comes with its domain, even if empty
        const wrong = !!lastCodeWrong || this.codeSent;             // Steam doesn't say when an email code was wrong
        this.codeSent = false;
        if (this.usingToken) this._log('warn', `⚠️ ${username}: Steam asked for a code even with a saved session.`);
        if (mobile && this.raw.sharedSecret) {
            if (wrong) {
                // a wrong shared secret generated a new code every 30s, forever, until Steam locked the account
                if (++this.wrongCodes >= this.ctx.limits.wrongCodes) {
                    const count = this.wrongCodes;
                    this.wrongCodes = 0;
                    this._log('warn', `🩺 ${username}: ${count} wrong 2FA codes in a row, stopping.`);
                    this._event('guard', `Steam rejected ${count} automatic codes in a row`, 'error');
                    this._setError('Wrong Steam Guard codes: the shared secret is probably wrong');
                    this._alert(`❌ ${username}: Steam rejected ${count} automatic codes in a row. ` +
                        `The shared secret is probably wrong — fix it with /secret ${username} <shared_secret>. ` +
                        `Retrying in ${Math.round(this.timers.guardRetry / 60000)} min.`);
                    this.reset(this.timers.guardRetry);
                    return;
                }
                await sleep(this.timers.wrongCodeWait);
                if (this.client !== client) return;
            }
            await this._sendAutoCode(client, callback);
            return;
        }
        this.guard = { domain: domain || null, mobile, at: now(), submit: callback };
        this._log('info', `🔐 ${username}: waiting for a Steam Guard code.`);
        this._event('guard', `Steam Guard code needed (${mobile ? 'mobile app' : 'email'})`, 'warn');
        const links = this.ctx.telegram && this.ctx.telegram.links;     // not there yet while the bot starts
        const buttons = links ? [[{ text: '🔐 Enter code', data: links.enterCode(username) }]] : undefined;
        this.ctx.notify('guard', `🔐 Steam Guard code ${mobile ? '(mobile app)' : `(email ${domain})`} needed for ${username}` +
            `${wrong ? ' — the previous code was wrong' : ''}.\nReply with: /code ${username} <code>`, { buttons });
    }

    async _sendAutoCode(client, submit) {
        const offset = await this._timeOffset();
        // the account may have been removed or restarted while Steam answered
        if (this.client !== client || !this.raw.sharedSecret) return;
        this.loginStartedAt = now();
        this.codeSent = true;
        submit(this.ctx.deps.SteamTotp.generateAuthCode(this.raw.sharedSecret, offset));
    }

    _timeOffset() {
        const { SteamTotp } = this.ctx.deps;
        const asked = new Promise((resolve, reject) => SteamTotp.getTimeOffset((err, offset) => (err ? reject(err) : resolve(offset))));
        return withTimeout(asked, 10000, 'timeout').catch(err => {
            this._log('warn', `⚠️ Steam time (${this.username}): ${err.message}. Using the clock of this machine.`);
            return 0;
        });
    }

    /** Sends the code the owner typed. False when no code was asked for. */
    submitCode(code) {
        if (!this.guard) return false;
        if (!/^[a-zA-Z0-9]{5,7}$/.test(code || '')) throw userError('Invalid code. Letters and numbers only, 5 to 7 characters.');
        const { submit } = this.guard;
        this.guard = null;
        this.codeSent = true;
        this.loginStartedAt = now();    // the watchdog must not count the time spent waiting for the code
        this._event('guard', 'Steam Guard code sent');
        submit(code.toUpperCase());
        return true;
    }

    /** A shared secret was just saved: answer a pending request for a mobile code with it. */
    secretChanged() {
        this.wrongCodes = 0;
        if (this.guard && this.guard.mobile && this.raw.sharedSecret) {
            const { submit } = this.guard;
            this.guard = null;
            this.loginStartedAt = now();
            this._sendAutoCode(this.client, submit).catch(err => this._log('error', `⚠️ steamGuard (${this.username}): ${err.message}`));
        }
    }

    _onLoggedOn(client) {
        const t = now();
        this.loggingIn = false;
        this.connected = true;
        this.usingToken = true;         // from here on steam-user reconnects with the token, also after a password login
        this.attempts = 0;
        this.wrongCodes = 0;
        this.codeSent = false;
        this.guard = null;
        this.blocked = false;
        this.probeFails = 0;
        this.lastAlive = t;
        this.breakerUntil = null;
        const offlineFor = this.offlineSince === null ? 0 : t - this.offlineSince;
        if (this.offlineAlerted && offlineFor >= this.manager.offlineAlertAfter()) {
            this.ctx.notify('offline', `✅ ${this.username} is back online (it was offline for ${Math.round(offlineFor / 60000)} min).`);
        }
        this.offlineSince = null;
        this.offlineAlerted = false;
        this.connectedSince = t;
        if (this.wasOnline) {
            this.reconnects = this.reconnects.filter(at => t - at < DAY).slice(-499);
            this.reconnects.push(t);
        }
        this._log('info', `✅ Logged in: ${this.username}`);
        this._event('login', this.wasOnline ? 'Logged in again' : 'Logged in');
        this.wasOnline = true;
        this.sendPersona();
        // fetch the game names before announcing; on failure, show only the IDs
        this.ctx.library.fetchOwned(this)
            .catch(err => this._log('warn', `⚠️ Game names (${this.username}): ${err.message}`))
            .then(() => { if (this.client === client) this.apply(); })
            .catch(err => this._log('error', `⚠️ Starting the games (${this.username}): ${err.stack || err.message}`));
    }

    _markOffline() {
        this.connected = false;
        this.connectedSince = null;
        if (this.offlineSince === null) this.offlineSince = now();
    }

    _onDisconnected(eresult, message) {
        this._markOffline();
        this._stopRotation();
        if (this.ctx.shuttingDown) return;
        // steam-user's autoRelogin handles reconnecting; the watchdog covers getting stuck
        this.loggingIn = true;
        this.loginStartedAt = now();
        this._log('info', `🔌 ${this.username} disconnected (${message || eresult}). Reconnecting automatically...`);
        this._event('disconnect', `Disconnected (${message || eresult}), reconnecting`, 'warn');
    }

    _onError(err) {
        this.loggingIn = false;
        this.guard = null;
        this.codeSent = false;
        this._markOffline();
        this._stopRotation();
        if (this.ctx.shuttingDown) return;

        const E = this.ctx.deps.SteamUser.EResult;
        const { eresult } = err;
        let { delay, backoff, hint } = retryPlan(E, eresult, { attempts: this.attempts, kick: !!this.raw.kickOtherSessions, username: this.username });
        if (this.usingToken && isTokenRejected(E, eresult)) {
            this.manager.tokens.remove(this.username);
            this._event('session', `Steam rejected the saved session (${err.message})`, 'warn');
            delay = this.timers.tokenRetry;
            hint = 'The saved session is no longer valid, logging in with the password.';
        } else if (backoff) {
            this.attempts++;
        } else if (eresult === E.LogonSessionReplaced) {
            delay = this._breaker() || delay;
        }
        this._fail(err.message, hint, delay, eresult);
    }

    _setError(message, eresult) { this.lastError = { at: now(), message, eresult }; }

    /** Records the error, tells the owner (not the same one every time) and plans the next login. */
    _fail(message, hint, delay, eresult) {
        this._setError(message, eresult);
        this._log('error', `❌ Error (${this.username}): ${message}`);
        this._event('error', message, 'error');
        const t = now();
        const last = this.notified.get(message);
        if (last === undefined || t - last >= this.timers.notifyCooldown) {
            for (const [key, at] of this.notified) if (t - at >= this.timers.notifyCooldown) this.notified.delete(key);
            this.notified.set(message, t);
            this._alert(`❌ Error (${this.username}): ${message}\nRetrying in ${Math.round(delay / 60000) || 1} min.${hint ? `\n${hint}` : ''}`);
        }
        this.retryIn(delay);
    }

    _alert(text) {
        // with error alerts turned off the owner has not been told: the offline alert still has to come
        if (this.ctx.settings.get('alerts.errors') !== false) this.offlineAlerted = true;
        this.ctx.notify('errors', text);
    }

    _onPlayingState(client, blocked) {
        if (blocked && !this.blocked) {
            this.blocked = true;
            this._stopRotation();
            clearTimeout(this.resumeTimer);
            this._log('info', `⏸️ ${this.username} is playing on another device.`);
            this._event('idle', 'Paused: playing on another device');
        } else if (!blocked && this.blocked) {
            this.blocked = false;
            this._log('info', `▶️ ${this.username} is free again, resuming.`);
            this._event('idle', 'Free again, resuming');
            clearTimeout(this.resumeTimer);
            this.resumeTimer = setTimeout(() => { if (this.client === client) this.apply(); }, this.timers.resumeDelay);
        }
    }

    // ---------- Games ----------

    /** What runs and what waits, following the rotation in force. */
    _plan() {
        return games.pickGames({
            games: this.games, priorities: this.raw.priorities, slots: this.maxSlots,
            rotating: this.rotation.hours > 0, keep: this.current, turns: this.turns
        });
    }

    /** Tells Steam which games to idle, after any change. */
    apply(announce = false) {
        this._stopRotation();
        if (!this.connected) return;
        const { username, title } = this;
        const { playing } = this._plan();
        const list = title ? [title, ...playing] : playing;
        if (!this.idling || !list.length) {
            this._send([]);
            return;
        }
        this.current = playing;
        // the owner is playing on another device and wants to go on: start when they stop
        if (this.blocked && !this.raw.kickOtherSessions) return;
        this._send(list);
        const text = list.map(g => (typeof g === 'number' ? this.ctx.library.label(g) : `"${g}"`)).join(', ');
        this._log('info', `🎮 ${username} idling: ${text}`);
        if (announce || !this.announced) {
            this.announced = true;
            this._event('idle', `Idling ${playing.length} game(s)`);
            this.ctx.notify('idling', `🎮 ${username} is idling: ${text}`);
        }
        this.updateRotation();
    }

    _send(list) {
        try {
            this.client.gamesPlayed(list, !!this.raw.kickOtherSessions && list.length > 0);
            this.lastGamesSent = now();
        } catch (err) {
            this._log('error', `⚠️ gamesPlayed (${this.username}): ${err.message}`);
        }
    }

    sendPersona() {
        if (!this.connected) return;
        const { EPersonaState } = this.ctx.deps.SteamUser;
        const wanted = String(this.raw.persona || 'online').toLowerCase();
        try {
            this.client.setPersona(EPersonaState[Object.hasOwn(PERSONAS, wanted) ? PERSONAS[wanted] : PERSONAS.online]);
        } catch (err) {
            this._log('error', `⚠️ setPersona (${this.username}): ${err.message}`);
        }
    }

    // The time a turn already ran survives reconnections, so a bad network can't stop the rotation
    _stopRotation() {
        clearTimeout(this.rotationTimer);
        this.rotationTimer = null;
        if (this.turnFrom !== null) this.turnMs += now() - this.turnFrom;
        this.turnFrom = null;
    }

    /** Starts, moves or stops the timer of the next turn. Also called when the settings change. */
    updateRotation() {
        this._stopRotation();
        const { hours } = this.rotation;
        if (!hours) {
            this.turnMs = 0;
            this.turns = new Map();
            return;
        }
        if (!this.connected || !this.idling || this.blocked || !this._plan().waiting.length) return;
        this.turnFrom = now();
        const left = Math.max(0, hours * this.timers.rotationHour - this.turnMs);
        this.rotationTimer = setTimeout(() => this._rotate(), left);
        this.rotationTimer.unref();
    }

    _rotate() {
        this._stopRotation();
        const before = this.current;
        this.turns = games.countTurn({ games: this.games, priorities: this.raw.priorities, turns: this.turns, played: before });
        this.turnMs = 0;
        this.current = [];
        this.apply();
        const names = list => list.map(id => this.ctx.library.label(id)).join(', ') || 'none';
        const entered = this.current.filter(id => !before.includes(id));
        if (entered.length) {
            this._event('idle', `Rotation: in ${names(entered)}; out ${names(before.filter(id => !this.current.includes(id)))}`);
        }
    }

    // ---------- Checks ----------

    /**
     * steam-user doesn't detect a "half-dead" TCP connection (e.g. the Pi's Wi-Fi silently drops).
     * We make two light requests to Steam; any answer to either (even an error) proves the session
     * is alive. Two, so that Steam dropping one of them doesn't make healthy sessions reconnect.
     */
    async probe() {
        if (!this.connected || this.probing || this.ctx.shuttingDown) return;
        this.probing = true;
        const { client } = this;
        try {
            const answered = async request => {
                try { await request(); } catch (err) { if (!err || err.eresult === undefined) throw err; }
                return true;
            };
            const alive = await withTimeout(Promise.any([
                answered(() => client.getPlayerCount(730)), answered(() => client.getProductChanges(0))
            ]), this.timers.probeTimeout, 'timeout').catch(() => false);    // no answer is a result here, handled below
            if (client !== this.client || !this.connected || this.ctx.shuttingDown) return;

            if (alive) {
                const t = now();
                this.probeFails = 0;
                this.lastAlive = t;
                if (t - this.connectedSince >= this.timers.breakerWindow) this.breakerAlerted = false;
                // resend the games periodically so Steam doesn't "forget" the state
                if (this.idling && !this.blocked && t - this.lastGamesSent > this.timers.gamesRefresh) {
                    const { playing } = this._plan();
                    if (this.title || playing.length) this._send(this.title ? [this.title, ...playing] : playing);
                }
            } else if (++this.probeFails >= this.ctx.limits.probeFails) {
                this._log('warn', `🩺 ${this.username}: session not responding, reconnecting.`);
                this.recover('Steam stopped answering');
            } else {
                this._log('warn', `🩺 ${this.username}: no response from Steam (${this.probeFails}/${this.ctx.limits.probeFails}).`);
            }
        } finally {
            this.probing = false;
        }
    }

    /** Gets the account out of any state nothing else would end. */
    watchdog() {
        if (this.removed) return;
        const { username } = this;
        if (this.guard && now() - this.guard.at > this.timers.guardTimeout) {
            // unanswered code request: without this the account would be stuck forever
            this._log('warn', `🩺 ${username}: Steam Guard code not received, will retry later.`);
            this._event('guard', 'The code request expired', 'warn');
            this.ctx.notify('guard', `⌛ The Steam Guard code request for ${username} expired. ` +
                `Retrying in ${Math.round(this.timers.guardRetry / 60000)} min (or use /restart ${username}).`);
            this.offlineAlerted = true;
            this.reset(this.timers.guardRetry);
            return;
        }
        if (this.connected) {
            this.updateRotation();      // the interval may have changed in the settings
            return;
        }
        if (this.guard || this.retryTimer) return;
        if (!this.loggingIn) {
            this.manager.queueLogin(this);
        } else if (now() - this.loginStartedAt > this.timers.loginStuck) {
            this._log('warn', `🩺 ${username} stuck connecting for >${Math.round(this.timers.loginStuck / 60000)} min, recreating client.`);
            this.recover('the login got no answer');
        }
    }

    /** Offline long enough to tell the owner, who doesn't know yet. */
    needsOfflineAlert() {
        return !this.connected && !this.guard && !this.offlineAlerted && this.offlineSince !== null &&
            now() - this.offlineSince >= this.manager.offlineAlertAfter();
    }

    // ---------- State ----------

    _state() {
        if (this.connected) return this.blocked ? 'playing-elsewhere' : 'online';
        if (this.guard) return 'waiting-code';
        return this.retryTimer ? 'waiting-retry' : 'connecting';
    }

    _problems(waiting) {
        const { username } = this;
        const E = this.ctx.deps.SteamUser.EResult;
        const list = [];
        const add = (level, text, hint) => list.push({ level, text, hint });
        if (!this.connected) {
            if (this.guard) add('bad', 'Waiting for a Steam Guard code', `/code ${username} <code>`);
            else if (!this.raw.password && !this.hasSession) add('bad', 'No password and no saved session', `/setpassword ${username} <password>`);
            else if (this.lastError && this.lastError.eresult === E.InvalidPassword && !this.hasSession) add('bad', 'Steam rejected the password', `/setpassword ${username} <password>`);
            else if (this.breakerUntil !== null && this.retryTimer) add('bad', 'The session kept breaking, resting before the next try', `Close other programs using the account, then /restart ${username}`);
            else if (this.offlineSince !== null && now() - this.offlineSince >= this.manager.offlineAlertAfter()) {
                add('bad', `Offline for ${Math.round((now() - this.offlineSince) / 60000)} min${this.lastError ? ` (${this.lastError.message})` : ''}`, `/restart ${username}`);
            }
        } else if (!this.hasSession) {
            add('warn', 'No saved session: a restart will need the password and maybe a code', `/restart ${username}`);
        }
        const configured = this.games;
        if (this.idling && !configured.length && !this.title) add('warn', 'No games to idle', `/addgame ${username} <game_id>`);
        const missing = configured.filter(id => this.notOwned.has(id));
        if (missing.length) add('warn', `Not in the library, hours don't count: ${missing.map(id => this.ctx.library.label(id)).join(', ')}`, `/removegame ${username} ${missing.join(' ')}`);
        if (this.idling && waiting.length && !this.rotation.hours) {
            add('warn', `${waiting.length} game(s) have no free slot and never run`, `Turn on the rotation with /rotation, or change what runs with /priority`);
        }
        return list;
    }

    /** Everything the interface shows about the account. Never contains secrets. */
    snapshot() {
        const t = now();
        const { playing, waiting } = this._plan();
        const { hours, source } = this.rotation;
        const configured = this.games;
        const active = this.connected && this.idling && !this.blocked;
        return {
            username: this.username,
            state: this._state(),
            connected: this.connected,
            blocked: this.connected && this.blocked,
            idling: this.idling,
            games: configured,
            playing: active ? playing : [],
            waiting,
            maxSlots: this.maxSlots,
            customTitle: this.title || null,
            persona: Object.hasOwn(PERSONAS, String(this.raw.persona).toLowerCase()) ? String(this.raw.persona).toLowerCase() : 'online',
            kick: !!this.raw.kickOtherSessions,
            hasSession: this.hasSession,
            hasSecret: !!this.raw.sharedSecret,
            hasPassword: !!this.raw.password,
            rotationHours: hours,
            rotationSource: source,
            nextRotationAt: this.turnFrom === null || !this.rotationTimer ? null : toDate(this.turnFrom + hours * this.timers.rotationHour - this.turnMs),
            priorities: Object.fromEntries(configured.map(id => [id, games.priorityOf(this.raw.priorities, id)])),
            connectedSince: toDate(this.connectedSince),
            offlineSince: toDate(this.offlineSince),
            lastAlive: toDate(this.lastAlive),
            lastError: this.lastError ? { at: toDate(this.lastError.at), message: this.lastError.message } : null,
            retryAt: toDate(this.retryAt),
            guard: this.guard ? { domain: this.guard.domain, at: toDate(this.guard.at) } : null,
            reconnects24h: this.reconnects.filter(at => t - at < DAY).length,
            problems: this._problems(waiting)
        };
    }
}

module.exports = { Account, PERSONAS };
