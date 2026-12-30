'use strict';
// A fake Steam with the behaviour of the real steam-user library that matters to the bot
// (login by password or refresh token, Steam Guard, relogin, forced logoffs, playing elsewhere).
//
//   const steam = createFakeSteam({ acc1: { guard: 'mobile', secret }, acc2: { error: E.RateLimitExceeded } });
//   createApp({ deps: { SteamUser: steam.SteamUser, SteamTotp: steam.SteamTotp, ... } })
//   steam.account('acc1').silent = true;   // every option can be changed while the bot runs
const { EventEmitter } = require('events');
const RealSteamUser = require('steam-user');
const RealTotp = require('steam-totp');

const E = RealSteamUser.EResult;
const STEAM_LIBRARY = [
    { appid: 730, name: 'Counter-Strike 2', playtime_forever: 120 },
    { appid: 4000, name: 'Garry\'s Mod', playtime_forever: 60 }
];

const DEFAULTS = {
    password: null,       // null = any password is accepted
    guard: null,          // 'email' | 'mobile': a password login needs a code
    code: 'ABC12',        // the code Steam accepts (with `secret`, the codes it generates work too)
    secret: null,         // shared secret Steam knows for this account
    rejectToken: false,   // refresh tokens are answered with AccessDenied
    error: null,          // EResult for the next logins; an array is used up one login at a time
    silent: false,        // logins are never answered
    delay: 1,             // ms Steam takes to answer
    probes: true,         // answers to getPlayerCount / getProductChanges / getUserOwnedApps
    owned: null,          // [{ appid, name, playtime_forever }]
    free: null,           // free licences Steam grants (null = the first 3 asked, once)
    held: [],             // free games the account has a licence for but never played: not in the owned list
    blocked: false,       // a game is running on another device
    renewToken: false,    // a token login also returns a new refresh token
    minutesPerSecond: 0   // playtime grows by itself while a game is idling
};

const b64 = data => Buffer.from(JSON.stringify(data)).toString('base64url');

function createFakeSteam(accounts = {}, { reconnectDelay = 30 } = {}) {
    const known = new Map();
    let tokenSerial = 0;
    const steam = {
        E,
        clients: [],       // every client ever created
        logins: [],        // { name, at, token } for every login attempt
        problems: [],      // misuse of the library the real Steam would punish
        online: true       // false: nobody can log in and nothing is answered (no internet)
    };

    /** The live options of an account, created on first use. */
    steam.account = name => {
        const key = String(name).toLowerCase();
        if (!known.has(key)) {
            known.set(key, {
                ...DEFAULTS, name, steamID: `7650000000000${String(known.size + 1).padStart(4, '0')}`,
                owned: STEAM_LIBRARY.map(app => ({ ...app })), held: [], licences: null, client: null, validTokens: new Set()
            });
        }
        return known.get(key);
    };
    for (const [name, options] of Object.entries(accounts)) Object.assign(steam.account(name), options);

    /** A refresh token Steam accepts for this account (same shape as the real ones). */
    steam.tokenFor = name => {
        const acc = steam.account(name);
        const token = `${b64({ typ: 'JWT', alg: 'EdDSA' })}.${b64({ iss: 'steam', sub: acc.steamID, aud: ['client', 'web'], jti: ++tokenSerial })}.sig${String(tokenSerial).padStart(6, '0')}xyz`;
        acc.validTokens.add(token);
        return token;
    };

    /** The client currently logged in with this account, or null. */
    steam.client = name => steam.account(name).client;
    /** Games Steam currently shows for the account. */
    steam.playing = name => { const c = steam.client(name); return c ? c.games || [] : []; };

    /** Steam or the network ends the session. Network errors reconnect alone, the rest emit 'error'. */
    steam.drop = (name, eresult = E.NoConnection) => { const c = steam.client(name); if (c) c._handleLogOff(eresult, E[eresult]); };

    /** The owner starts or stops a game on another device. */
    steam.playElsewhere = (name, on) => {
        const acc = steam.account(name);
        acc.blocked = on;
        if (acc.client) acc.client.emit('playingState', on, on ? 570 : 0);
    };

    /** No internet: open sessions drop and logins are not answered until setOnline(true). */
    steam.setOnline = on => {
        steam.online = on;
        if (!on) for (const acc of known.values()) if (acc.client) acc.client._handleLogOff(E.NoConnection, 'NoConnection');
    };

    /** Pretend the account has been idling for this long. */
    steam.advance = (name, minutes) => {
        const acc = steam.account(name);
        for (const app of acc.owned) if (steam.playing(name).includes(app.appid)) app.playtime_forever += minutes;
    };

    class SteamUser extends EventEmitter {
        constructor(options) {
            super();
            this.options = { autoRelogin: false, ...options };
            this.steamID = null;
            this.games = null;
            this.persona = null;
            this._connecting = false;
            this._timers = new Set();
            this._details = null;
            this._acc = null;
            this.licenses = null;
            this.gamesLog = [];
            steam.clients.push(this);
        }

        _later(ms, fn) {
            const timer = setTimeout(() => { this._timers.delete(timer); fn(); }, ms);
            this._timers.add(timer);
        }

        logOn(details) {
            // like the real one: these are thrown one tick later, inside a promise
            process.nextTick(async () => {
                if (this.steamID) throw new Error('Already logged on, cannot log on again');
                if (this._connecting) throw new Error('Already attempting to log on, cannot log on again');
                if (details !== true) {
                    this._details = { ...details };
                    if (details.refreshToken) {
                        if (details.accountName || details.password) throw new Error('Cannot specify account_name when logging in with a refresh token');
                        const { sub, iss } = JSON.parse(Buffer.from(details.refreshToken.split('.')[1], 'base64url').toString());
                        if (iss !== 'steam') throw new Error('refreshToken is not a Steam refresh token');
                        this._acc = [...known.values()].find(a => a.steamID === sub) || null;
                    } else {
                        this._acc = steam.account(details.accountName);
                    }
                }
                this._connecting = true;
                const acc = this._acc;
                steam.logins.push({ name: acc ? acc.name : '?', at: Date.now(), token: !!this._details.refreshToken });
                this._later(acc ? acc.delay : 1, () => this._answer());
            });
        }

        _fail(eresult) {
            this._connecting = false;
            if ([E.Fail, E.ServiceUnavailable, E.TryAnotherCM].includes(eresult)) {
                this._later(reconnectDelay, () => this.logOn(true));
                return;
            }
            const err = new Error(E[eresult] || String(eresult));
            err.eresult = eresult;
            this.emit('error', err);
        }

        _answer() {
            const acc = this._acc;
            const details = this._details;
            if (!steam.online || (acc && acc.silent)) {
                // the library keeps trying by itself and tells nobody
                this._connecting = false;
                this._later(reconnectDelay, () => this.logOn(true));
                return;
            }
            if (acc && acc.error !== null) {
                const eresult = Array.isArray(acc.error) ? acc.error.shift() : acc.error;
                if (Array.isArray(acc.error) && !acc.error.length) acc.error = null;
                if (eresult) { this._fail(eresult); return; }
            }
            if (details.refreshToken) {
                if (!acc || acc.rejectToken || !acc.validTokens.has(details.refreshToken)) { this._fail(E.AccessDenied); return; }
            } else {
                if (acc.password !== null && details.password !== acc.password) { this._fail(E.InvalidPassword); return; }
                if (acc.guard) {
                    const code = details.code;
                    const good = code && (code === acc.code || (acc.secret && code === RealTotp.generateAuthCode(acc.secret, 0)));
                    if (!good) {
                        this._connecting = false;
                        // the real library never says that an email code was wrong
                        this.emit('steamGuard', acc.guard === 'email' ? 'example.com' : null, answer => {
                            this._details.code = answer;
                            this.logOn(true);
                        }, acc.guard === 'mobile' && !!code);
                        return;
                    }
                }
                details.refreshToken = steam.tokenFor(acc.name);
                delete details.password; delete details.accountName; delete details.code;
                this.emit('refreshToken', details.refreshToken);
                if (this._dead) return;
            }
            this._connecting = false;
            if (acc.client && acc.client !== this) {
                steam.problems.push(`${acc.name}: logged in twice at the same time`);
                acc.client._handleLogOff(E.LogonSessionReplaced, 'LogonSessionReplaced');
            }
            acc.client = this;
            this.steamID = acc.steamID;
            this._sendLicences();
            this.emit('loggedOn', { eresult: E.OK }, null);
            if (acc.renewToken && this.options.renewRefreshTokens && this.steamID) this.emit('refreshToken', steam.tokenFor(acc.name));
            if (acc.blocked && this.steamID) this.emit('playingState', true, 570);
        }

        _end() {
            for (const timer of this._timers) clearTimeout(timer);
            this._timers.clear();
            this._connecting = false;
            this.steamID = null;
            this.games = null;
            if (this._acc && this._acc.client === this) this._acc.client = null;
        }

        _handleLogOff(eresult, message) {
            const nonFatal = [0, E.Fail, E.NoConnection, E.ServiceUnavailable, E.TryAnotherCM].includes(eresult);
            this._end();
            if (this.options.autoRelogin && nonFatal) {
                this.emit('disconnected', eresult, message);
                if (this.options.autoRelogin) this._later(reconnectDelay, () => { if (!this.steamID && !this._connecting) this.logOn(true); });
                return;
            }
            const err = new Error(message);
            err.eresult = eresult;
            this.emit('error', err);
        }

        logOff() {
            const was = !!this.steamID;
            this._end();
            if (was) setImmediate(() => this.emit('disconnected', 0, 'Logged off'));
        }

        relog() { if (!this.steamID) throw new Error('Cannot relog if not already connected'); this._handleLogOff(0, 'relog'); }

        gamesPlayed(games, force) {
            const list = [].concat(games === undefined || games === null ? [] : games);
            if (list.length > 32) steam.problems.push(`${this._acc && this._acc.name}: ${list.length} games at once`);
            this.gamesLog.push({ at: Date.now(), games: list, force: !!force });
            if (!this.steamID) return;
            this._grow();
            this.games = list;
            this._since = Date.now();
            if (force && this._acc.blocked) setImmediate(() => steam.playElsewhere(this._acc.name, false));
        }

        kickPlayingSession() { steam.playElsewhere(this._acc.name, false); return Promise.resolve({ playingApp: 0 }); }

        setPersona(state) { this.persona = state; }

        _grow() {
            const acc = this._acc;
            if (!acc || !acc.minutesPerSecond || !this.games) return;
            const now = Date.now();
            steam.advance(acc.name, (now - (this._since || now)) / 1000 * acc.minutesPerSecond);
            this._since = now;
        }

        _request(result) {
            if (!this.steamID) return Promise.reject(new Error('Not logged on'));
            if (!this._acc.probes || !steam.online) return Promise.reject(new Error('Request timed out'));
            return new Promise(resolve => { setTimeout(() => resolve(result()), this._acc.delay); });
        }

        getUserOwnedApps(steamID, { filterAppids = null } = {}) {
            const acc = this._acc;
            return this._request(() => {
                this._grow();
                return {
                    app_count: acc.owned.length,
                    apps: acc.owned.filter(app => !filterAppids || filterAppids.includes(app.appid)).map(app => ({ ...app, playtime_forever: Math.floor(app.playtime_forever) }))
                };
            });
        }

        // one package per app, numbered after it
        _sendLicences() {
            const acc = this._acc;
            this.licenses = [...new Set([...acc.owned.map(app => app.appid), ...acc.held])].map(id => ({ package_id: 5000000 + id, flags: 0 }));
        }

        getProductInfo(apps, packages) {
            return this._request(() => ({
                apps: {}, unknownApps: [], unknownPackages: [],
                packages: Object.fromEntries(packages.map(p => (typeof p === 'object' ? p.id : p)).map(id => [id, { packageinfo: { packageid: id, appids: [id - 5000000] } }]))
            }));
        }

        requestFreeLicense(ids) {
            const acc = this._acc;
            return this._request(() => {
                const granted = ids.filter((id, i) => !acc.held.includes(id) && (acc.free ? acc.free.includes(id) : i < 3 && !acc.licences));
                acc.licences = (acc.licences || []).concat(granted);
                acc.held = acc.held.concat(granted);
                this._sendLicences();
                return { grantedPackageIds: granted.map(id => 5000000 + id), grantedAppIds: granted };
            });
        }

        getPlayerCount() { return this._request(() => ({ playerCount: 1 })); }
        getProductChanges() { return this._request(() => ({ currentChangeNumber: 1, appChanges: [], packageChanges: [] })); }
        _resetExponentialBackoff() { if (!this._connecting && !this.steamID) { for (const t of this._timers) clearTimeout(t); this._timers.clear(); } }
        _disconnect() { this._end(); }
    }
    SteamUser.EResult = RealSteamUser.EResult;
    SteamUser.EPersonaState = RealSteamUser.EPersonaState;

    steam.SteamUser = SteamUser;
    // the real codes, without asking Steam for the time
    steam.SteamTotp = { ...RealTotp, getTimeOffset: callback => setImmediate(callback, null, 0, 0) };
    /** Stops every timer the fake still holds. */
    steam.close = () => { for (const c of steam.clients) c._end(); };
    return steam;
}

module.exports = { createFakeSteam, E };
