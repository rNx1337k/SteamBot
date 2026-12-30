'use strict';
// Files that survive power cuts: temporary file + fsync + rename, readable only by the bot's user.
const fs = require('fs');
const path = require('path');

function fsyncDir(dir) {
    // makes the rename itself reach the SD card (not supported on Windows, ignored there)
    try {
        const fd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch { /* not supported */ }
}

function replaceFile(file, content, fsync) {
    const tmp = `${file}.tmp`;
    try { fs.unlinkSync(tmp); } catch { /* nothing left over */ }
    try {
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
            // not writeSync: on an almost full SD card it can write only a part and report no error
            fs.writeFileSync(fd, content);
            if (fsync) fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
    } catch (err) {
        // the partial copy may hold passwords, and it takes the space the next try needs
        try { fs.unlinkSync(tmp); } catch { /* it was never created */ }
        throw err;
    }
}

function isJson(content) {
    try {
        JSON.parse(content);
        return true;
    } catch { return false; }
}

/**
 * Atomic write. With { backup: true } the previous content is kept in `file.bak`, unless it is
 * damaged (empty, or broken JSON in a .json file): a good backup is never replaced by a bad one.
 */
function writeFileAtomic(file, content, { backup = false, fsync = true } = {}) {
    if (backup) {
        let previous = null;
        try {
            previous = fs.readFileSync(file);
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
        if (previous && previous.length && (!file.endsWith('.json') || isJson(previous.toString('utf8').replace(/^\uFEFF/, '')))) {
            replaceFile(`${file}.bak`, previous, fsync);
        }
    }
    replaceFile(file, content, fsync);
    if (fsync) fsyncDir(path.dirname(file));
}

const writeJson = (file, data, options = {}) => writeFileAtomic(file, JSON.stringify(data, null, options.compact ? 0 : 2), options);

/** Parsed file, or `fallback` when it is missing or damaged. Without a fallback it throws. */
function readJson(file, fallback) {
    try {
        // Windows editors may add an invisible mark (BOM) at the start, which JSON.parse refuses
        return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
        if (fallback !== undefined) return fallback;
        throw err;
    }
}

module.exports = { writeFileAtomic, writeJson, readJson, fsyncDir };
