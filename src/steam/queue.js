'use strict';
// Starts one login at a time, with a gap between them: twenty accounts at once overload a small Pi
// and run into Steam's login rate limit. The gap counts from the start of a login, so an account that
// never gets an answer delays the others by one gap and no more.

class LoginQueue {
    /** start(account) returns true when a login really began. */
    constructor(gap, start) {
        this.gap = gap;
        this.start = start;
        this.waiting = [];
        this.timer = null;
        this.last = -Infinity;
        this.stopped = false;
    }

    add(account) {
        if (this.stopped || this.waiting.includes(account)) return;
        this.waiting.push(account);
        this._schedule();
    }

    has(account) { return this.waiting.includes(account); }

    remove(account) { this.waiting = this.waiting.filter(a => a !== account); }

    stop() {
        this.stopped = true;
        this.waiting = [];
        clearTimeout(this.timer);
        this.timer = null;
    }

    _schedule() {
        if (this.timer || this.stopped || !this.waiting.length) return;
        // performance.now(): the Pi's clock jumps when it gets the time from the internet after booting
        const wait = Math.max(0, this.last + this.gap - performance.now());
        this.timer = setTimeout(() => {
            this.timer = null;
            const account = this.waiting.shift();
            try {
                if (account && this.start(account)) this.last = performance.now();
            } finally {
                this._schedule();
            }
        }, wait);
    }
}

module.exports = { LoginQueue };
