'use strict';
// How long to wait after Steam refuses or ends a session. The delays were tuned in production.
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const names = (E, list) => list.map(name => E[name]).filter(value => value !== undefined);

/** Answers that mean "this refresh token is no longer good". */
const isTokenRejected = (E, eresult) =>
    names(E, ['InvalidPassword', 'AccessDenied', 'Expired', 'Revoked', 'InvalidSignature']).includes(eresult);

/**
 * attempts: failures in a row already seen. kick: the account closes sessions on other devices.
 * Returns { delay, backoff, hint }; backoff = this failure counts as one more attempt.
 */
function retryPlan(E, eresult, { attempts = 0, kick = false, username = '<username>' } = {}) {
    const is = (...list) => eresult !== undefined && names(E, list).includes(eresult);
    if (is('InvalidPassword')) return { delay: 6 * HOUR, hint: `If the password changed, send it with /setpassword ${username} <password>` };
    // the owner is playing on another PC; resume as soon as they stop
    if (is('LoggedInElsewhere')) return { delay: kick ? MIN : 5 * MIN, hint: 'The account is in use on another device.' };
    if (is('LogonSessionReplaced')) return { delay: 2 * MIN, hint: 'Another program logged in with this account. Is a second copy of the bot running?' };
    if (is('RateLimitExceeded', 'AccountLoginDeniedThrottle')) return { delay: 45 * MIN, hint: 'Steam is limiting the logins from this network. Waiting is the only fix.' };
    if (is('AccountDisabled', 'AccountLockedDown', 'Banned')) return { delay: 12 * HOUR, hint: 'Steam blocked this account. Check it on the Steam website.' };
    // network errors / Steam maintenance: 30s, 1m, 2m, 4m, 8m, max. 10m
    return { delay: Math.min(30000 * 2 ** Math.min(attempts, 10), 10 * MIN), backoff: true, hint: '' };
}

module.exports = { retryPlan, isTokenRejected };
