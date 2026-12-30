'use strict';
// Options the owner changes from Telegram, kept in data/settings.json.
const { readJson, writeJson } = require('./store');
const { userError } = require('./util');

const HOURS_OF_DAY = Object.freeze([...Array(24).keys()]);

const DEFINITIONS = Object.freeze({
    'alerts.errors': { label: 'Alert: login and connection errors', type: 'bool', value: true },
    'alerts.offline': { label: 'Alert: account offline and back online', type: 'bool', value: true },
    'alerts.idling': { label: 'Alert: account started idling', type: 'bool', value: true },
    'alerts.session': { label: 'Alert: session saved or lost', type: 'bool', value: true },
    'alerts.updates': { label: 'Alert: updates', type: 'bool', value: true },
    'alerts.system': { label: 'Alert: restarts and system problems', type: 'bool', value: true },
    'alerts.daily': { label: 'Daily report', type: 'bool', value: false },
    offlineMinutes: { label: 'Minutes offline before an alert', type: 'choice', choices: [15, 30, 60, 120], value: 30 },
    rotationHours: { label: 'Hours between game rotations', type: 'choice', choices: [1, 2, 4, 8, 12, 24], value: 4 },
    dailyHour: { label: 'Hour of the daily report', type: 'choice', choices: HOURS_OF_DAY, value: 21 },
    // the buttons offer these; any "from-to" pair of hours is accepted when typed
    quietHours: { label: 'Quiet hours', type: 'choice', choices: ['', '22-7', '22-8', '23-7', '23-8', '0-8', '1-9'], value: '' },
    autoBackup: { label: 'Weekly automatic backup', type: 'bool', value: true }
});

function parseQuietHours(text) {
    const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(text || '');
    if (!m) return null;
    const from = Number(m[1]), to = Number(m[2]);
    return from < 24 && to < 24 && from !== to ? { from, to } : null;
}

/** True when `date` falls inside "23-8" (from 23:00 until 07:59). The range may cross midnight. */
function inQuietHours(text, date = new Date()) {
    const range = parseQuietHours(text);
    if (!range) return false;
    const h = date.getHours();
    return range.from < range.to ? h >= range.from && h < range.to : h >= range.from || h < range.to;
}

/** The value in its stored form. Throws a user-readable error when it is not acceptable. */
function normalize(key, value) {
    const def = DEFINITIONS[key];
    const word = String(value).trim().toLowerCase();
    if (def.type === 'bool') {
        if (['true', 'on', 'yes', '1'].includes(word)) return true;
        if (['false', 'off', 'no', '0'].includes(word)) return false;
        throw userError(`${def.label}: use on or off.`);
    }
    if (key === 'quietHours') {
        if (['', 'off', 'none'].includes(word)) return '';
        const range = parseQuietHours(word);
        if (!range) throw userError('Quiet hours: use two different hours from 0 to 23, for example 23-8, or off.');
        return `${range.from}-${range.to}`;
    }
    const number = word === '' ? NaN : Number(word);
    if (!def.choices.includes(number)) throw userError(`${def.label}: use one of ${def.choices.join(', ')}.`);
    return number;
}

function createSettings(ctx) {
    const file = ctx.config.paths.settings;
    const values = {};
    let internal = {};      // bookkeeping that is not an option, such as the day of the last daily report

    function load() {
        let saved = {};
        for (const source of [file, `${file}.bak`]) {
            try {
                const data = readJson(source);
                if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
                saved = data;
                break;
            } catch (err) {
                if (err.code !== 'ENOENT') ctx.log.warn(`⚠️ Settings file unusable (${source}): ${err.message}`);
            }
        }
        for (const [key, def] of Object.entries(DEFINITIONS)) {
            values[key] = def.value;
            if (!Object.hasOwn(saved, key)) continue;
            try {
                values[key] = normalize(key, saved[key]);
            } catch (err) {
                ctx.log.warn(`⚠️ settings.json, "${key}" ignored: ${err.message}`);
            }
        }
        if (saved._internal && typeof saved._internal === 'object') internal = { ...saved._internal };
    }

    function save() {
        if (ctx.discardState) return;   // a backup was just restored: the file on disk is the good one
        writeJson(file, { ...values, _internal: internal }, { backup: true });
    }

    load();

    return {
        get: key => values[key],
        set(key, value) {
            if (!Object.hasOwn(DEFINITIONS, key)) throw userError(`Unknown setting: ${key}`);
            const next = normalize(key, value);
            if (values[key] === next) return next;
            values[key] = next;
            try {
                save();
            } catch (err) {
                ctx.log.error(`❌ Error saving settings.json: ${err.message}`);
                throw userError(`The setting is active, but it could not be saved (${err.code || err.message}) and will be lost on restart. Is the SD card full?`);
            }
            return next;
        },
        all: () => ({ ...values }),
        describe: () => Object.entries(DEFINITIONS).map(([key, { label, type, choices }]) => (
            { key, label, type, ...(choices && { choices: [...choices] }), value: values[key] })),
        getInternal: key => internal[key],
        setInternal(key, value) {
            internal[key] = value;
            try { save(); } catch (err) { ctx.log.warn(`⚠️ Error saving settings.json: ${err.message}`); }
        }
    };
}

module.exports = { createSettings, inQuietHours, parseQuietHours };
