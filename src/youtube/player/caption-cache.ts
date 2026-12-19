// Two-tier LRU cache for YouTube WebVTT subtitles (L1 RAM + L2 IndexedDB).
// Keyed canonically by (videoId, kind, language, sourceLang) so rotating timedtext URL tokens
// (expire, signature, pot) never defeat reuse across replays, style switches, or restarts.
// Falls back silently to L1-only if IndexedDB is unavailable or quota-limited (older webOS TVs).

var DB_NAME = 'bolli-captions';
var DB_VERSION = 1;
var STORE_NAME = 'tracks';

/** L1 RAM LRU limits */
var RAM_MAX_ITEMS = 10;
var RAM_MAX_BYTES = 1536 * 1024;
/** L2 IndexedDB persistent LRU limits (~25 recent videos, 6 MB, 7 days) */
var IDB_MAX_ITEMS = 25;
var IDB_MAX_BYTES = 6 * 1024 * 1024;
var ENTRY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Single VTT payload safety cap (2 MB UTF-16) */
var MAX_SINGLE_BYTES = 2 * 1024 * 1024;

interface RamEntry {
    key: string;
    vtt: string;
    bytes: number;
    at: number;
}

interface StoredEntry {
    key: string;
    vtt: string;
    bytes: number;
    at: number;
    saved: number;
}

var ram: RamEntry[] = [];
var ramBytes = 0;
var dbPromise: Promise<IDBDatabase | null> | null = null;
var idbBroken = false;
/** Lightweight metadata cache for IDB entries (key -> {at, saved, bytes}) so putCachedCaption prunes without scanning 6 MB of VTT strings on every write */
var idbMeta: { [key: string]: { at: number; saved: number; bytes: number } } | null = null;
/** Touch L2 `at` timestamp at most once per 6 hours so cache reads stay readonly and avoid rewriting full VTT blobs */
var TOUCH_INTERVAL_MS = 6 * 3600 * 1000;
interface InFlight {
    promise: Promise<string>;
    waiters: (() => boolean)[];
}
var inFlight: { [key: string]: InFlight } = {};

/** Canonical key independent of rotating timedtext URL parameters; includes trackName and sourceKind so
 * same-language variants ("English" vs "English - CC" / "Commentary") never collide */
export function captionCacheKey(videoId: string, kind: string, language: string, sourceLang?: string, trackName?: string, sourceKind?: string): string {
    if (!videoId) {
        return '';
    }
    var base = videoId + '|' + (kind || 'own') + '|' + (language || '');
    if (sourceLang) {
        base += '|' + sourceLang + (sourceKind ? ':' + sourceKind : '');
    }
    if (trackName) {
        base += '|' + trackName;
    }
    return base;
}

/** Validate that a fetched subtitle payload is genuine WebVTT with at least one cue (rejects empty/HTML soft-blocks) */
export function isValidVtt(text: string): boolean {
    if (!text || text.length < 10) {
        return false;
    }
    var head = text.charCodeAt(0) === 0xFEFF ? text.slice(1, 64) : text.slice(0, 64);
    if (!/^\s*WEBVTT(?:[ \t\r\n]|$)/.test(head)) {
        return false;
    }
    return text.indexOf('-->') > 0;
}

/** Detect an HTML block/captcha page returned with HTTP 200 */
export function isHtmlBlock(text: string): boolean {
    if (!text) {
        return false;
    }
    return /^\s*<(?:!doctype|html|head|body)\b/i.test(text.slice(0, 128));
}

function byteSize(vtt: string): number {
    return vtt.length * 2;
}

function ramGet(key: string): string | null {
    for (var i = 0; i < ram.length; i++) {
        if (ram[i].key === key) {
            var entry = ram[i];
            entry.at = Date.now();
            if (i < ram.length - 1) {
                ram.splice(i, 1);
                ram.push(entry);
            }
            return entry.vtt;
        }
    }
    return null;
}

function ramPut(key: string, vtt: string): void {
    var bytes = byteSize(vtt);
    if (bytes > RAM_MAX_BYTES) {
        return;
    }
    for (var i = 0; i < ram.length; i++) {
        if (ram[i].key === key) {
            ramBytes -= ram[i].bytes;
            ram.splice(i, 1);
            break;
        }
    }
    ram.push({ key: key, vtt: vtt, bytes: bytes, at: Date.now() });
    ramBytes += bytes;
    while (ram.length > RAM_MAX_ITEMS || ramBytes > RAM_MAX_BYTES && ram.length > 1) {
        var drop = ram.shift();
        if (drop) {
            ramBytes -= drop.bytes;
        }
    }
}

function openDb(): Promise<IDBDatabase | null> {
    if (idbBroken) {
        return Promise.resolve(null);
    }
    if (dbPromise) {
        return dbPromise;
    }
    var idb: IDBFactory | undefined;
    try {
        idb = typeof indexedDB !== 'undefined' ? indexedDB : undefined;
    } catch (e) {
        idb = undefined;
    }
    if (!idb) {
        idbBroken = true;
        return Promise.resolve(null);
    }
    dbPromise = new Promise<IDBDatabase | null>(function (resolve) {
        try {
            var blocked = false;
            var req = idb!.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function () {
                try {
                    var db = req.result;
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
                    }
                } catch (e) {
                    // Ignored: onerror/onsuccess handles fallback
                }
            };
            req.onsuccess = function () {
                var db = req.result;
                if (blocked) {
                    try { db.close(); } catch (e) { /* ignored */ }
                    return;
                }
                db.onversionchange = function () {
                    try { db.close(); } catch (e) { /* ignored */ }
                    dbPromise = null;
                    idbMeta = null;
                };
                resolve(db);
            };
            req.onerror = function () {
                idbBroken = true;
                dbPromise = null;
                resolve(null);
            };
            req.onblocked = function () {
                blocked = true;
                dbPromise = null;
                resolve(null);
            };
        } catch (e) {
            idbBroken = true;
            dbPromise = null;
            resolve(null);
        }
    });
    return dbPromise;
}

/** Synchronous L1 lookup */
export function getCachedCaptionSync(key: string): string | null {
    return key ? ramGet(key) : null;
}

/** Async L1 -> L2 lookup; null on miss or expired entry */
export function getCachedCaption(key: string): Promise<string | null> {
    if (!key) {
        return Promise.resolve(null);
    }
    var hit = ramGet(key);
    if (hit !== null) {
        return Promise.resolve(hit);
    }
    return openDb().then(function (db) {
        if (!db) {
            return null;
        }
        return new Promise<string | null>(function (resolve) {
            try {
                // Fast readonly lookup; only open a background readwrite transaction to delete expired entries or
                // refresh `at` when older than TOUCH_INTERVAL_MS (avoids rewriting full VTT blobs on every hit).
                var tx = db.transaction(STORE_NAME, 'readonly');
                var store = tx.objectStore(STORE_NAME);
                var req = store.get(key);
                req.onsuccess = function () {
                    var entry = req.result as StoredEntry | undefined;
                    if (!entry || !entry.vtt) {
                        resolve(null);
                        return;
                    }
                    var now = Date.now();
                    if (now - (entry.saved || entry.at) > ENTRY_TTL_MS || !isValidVtt(entry.vtt)) {
                        if (idbMeta) {
                            delete idbMeta[key];
                        }
                        try {
                            db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).delete(key);
                        } catch (e) { /* ignored */ }
                        resolve(null);
                        return;
                    }
                    if (now - (entry.at || 0) >= TOUCH_INTERVAL_MS) {
                        entry.at = now;
                        if (idbMeta && idbMeta[key]) {
                            idbMeta[key].at = now;
                        }
                        try {
                            db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(entry);
                        } catch (e) { /* ignored */ }
                    }
                    ramPut(key, entry.vtt);
                    resolve(entry.vtt);
                };
                req.onerror = function () { resolve(null); };
            } catch (e) {
                resolve(null);
            }
        });
    });
}

function pruneFromMeta(store: IDBObjectStore, metaMap: { [key: string]: { at: number; saved: number; bytes: number } }, protectKey: string, now: number): void {
    var kept: { key: string; at: number; bytes: number }[] = [];
    var total = 0;
    var keys = Object.keys(metaMap);
    for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var m = metaMap[k];
        if (k !== protectKey && now - (m.saved || m.at) > ENTRY_TTL_MS) {
            delete metaMap[k];
            try { store.delete(k); } catch (e) { /* ignored */ }
        } else {
            kept.push({ key: k, at: m.at || 0, bytes: m.bytes || 0 });
            total += m.bytes || 0;
        }
    }
    var remaining = kept.length;
    if (remaining > IDB_MAX_ITEMS || total > IDB_MAX_BYTES) {
        kept.sort(function (a, b) { return a.at - b.at; });
        for (var j = 0; j < kept.length && (remaining > IDB_MAX_ITEMS || total > IDB_MAX_BYTES); j++) {
            if (kept[j].key !== protectKey) {
                remaining--;
                total -= kept[j].bytes;
                delete metaMap[kept[j].key];
                try { store.delete(kept[j].key); } catch (e) { /* ignored */ }
            }
        }
    }
}

/** Store a verified WebVTT string in L1 RAM and L2 IndexedDB, enforcing LRU item/byte/TTL caps */
export function putCachedCaption(key: string, vtt: string): void {
    if (!key || !isValidVtt(vtt)) {
        return;
    }
    var bytes = byteSize(vtt);
    if (bytes > MAX_SINGLE_BYTES) {
        return;
    }
    ramPut(key, vtt);
    openDb().then(function (db) {
        if (!db) {
            return;
        }
        try {
            var now = Date.now();
            var tx = db.transaction(STORE_NAME, 'readwrite');
            var store = tx.objectStore(STORE_NAME);
            store.put({ key: key, vtt: vtt, bytes: bytes, at: now, saved: now });
            if (idbMeta) {
                idbMeta[key] = { at: now, saved: now, bytes: bytes };
                pruneFromMeta(store, idbMeta, key, now);
                return;
            }
            // Hydrate metadata once per session so subsequent writes do zero full-store VTT scans
            var built: { [key: string]: { at: number; saved: number; bytes: number } } = {};
            var cursorReq = store.openCursor();
            cursorReq.onsuccess = function () {
                var cursor = cursorReq.result;
                if (cursor) {
                    var v = cursor.value as StoredEntry;
                    built[v.key] = { at: v.at || 0, saved: v.saved || v.at || 0, bytes: v.bytes || (v.vtt ? v.vtt.length * 2 : 0) };
                    cursor.continue();
                    return;
                }
                idbMeta = built;
                pruneFromMeta(store, built, key, now);
            };
        } catch (e) {
            // Quota or IDB failure: L1 RAM remains intact
        }
    });
}

/** Deduplicate concurrent network fetches for the same canonical caption key. Tracks all active waiters so
 * cancelling Caller 1 never poisons or aborts the shared fetch while Caller 2 is still waiting. */
export function fetchDeduped(key: string, load: (anyActive: () => boolean) => Promise<string>, still?: () => boolean): Promise<string> {
    var check = still || function () { return true; };
    if (!key) {
        return load(check);
    }
    if (Object.prototype.hasOwnProperty.call(inFlight, key)) {
        inFlight[key].waiters.push(check);
        return inFlight[key].promise;
    }
    var waiters: (() => boolean)[] = [check];
    var anyActive = function (): boolean {
        for (var i = 0; i < waiters.length; i++) {
            if (waiters[i]()) {
                return true;
            }
        }
        return false;
    };
    var p = load(anyActive).then(function (vtt) {
        delete inFlight[key];
        return vtt;
    }, function (err) {
        delete inFlight[key];
        throw err;
    });
    inFlight[key] = { promise: p, waiters: waiters };
    return p;
}

/** Clear L1 memory cache (for tests or low-memory pressure) */
export function clearCaptionRamCache(): void {
    ram = [];
    ramBytes = 0;
}
