// YouTube subtitles shown as YouTube's players show them. Auto-generated
// cues (and their translations) hold two lines, the previous one above the
// current one, with a time before each word (<00:00:03.151>). Shown whole at
// the cue start, a line would appear up to 3 s before it is spoken, so words
// appear at their times. Uploaded subtitles have no word times and are shown
// as they are. Settings › Subtitle style: word by word, two lines at a time, or
// sentence by sentence (each sentence whole as its first word is said, of
// automatic and uploaded subtitles alike; not on live streams).
//
// Parsing runs on the main thread after playback starts. An hour of words
// (~8,000 cues, 370 KB) takes ~335 ms on the TV even in one pass, so it is
// read in slices with a pause between them, leaving room for appends and frames.
// The sentences take four times that work: the app's worker makes them
// (SentenceTrack; sentences.ts is the worker's, nothing here imports it).

import { getText } from '../core/http.js';
import { tr } from '../core/i18n.js';
import { load, save } from '../core/store.js';
import { cleanText, Cue, parseVtt, pieceAt, SubtitleTrack, trimCueHolds } from './subtitles.js';
import { fetchDeduped, getCachedCaption, isHtmlBlock, isValidVtt, putCachedCaption } from './caption-cache.js';
import { Job, offThreadComing, offThreadJob } from '../api/off-thread.js';
import { prefs } from '../api/prefs.js';
import { note } from './play-log.js';

/** A word time in a cue's text (captured, so split keeps it) */
var WORD_TIME = /<((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})>/;
var TIMING = /^\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/;
var TAGS = /<[^>]*>/g;
/** Delay before retrying subtitles that failed to load (once, never on HTTP 429) */
var AGAIN_MS = 2000;
/** Minimum gap between uncached timedtext network requests (ms) to avoid 429 bursts when zapping */
var MIN_FETCH_GAP_MS = 350;
/** Maximum hold after the last spoken word in WordByWord / TwoLines before clearing on silence (s) */
var MAX_TAIL_S = 2.5;
/** Persisted 429 cooldown keys and escalating backoff schedules (minutes) */
var TRANS_REFUSED_KEY = 'youtube.captionTransRefused';
var ALL_REFUSED_KEY = 'youtube.captionAllRefused';
var TRANS_BACKOFF_MIN = [60, 120, 240];
var ALL_BACKOFF_MIN = [5, 15, 30, 60];
var MAX_TRANS_COOLDOWN_MS = 6 * 60 * 60 * 1000;
var MAX_ALL_COOLDOWN_MS = 2 * 60 * 60 * 1000;
var SOFT_BLOCK_TRANS_MS = 10 * 60 * 1000;
var SOFT_BLOCK_ALL_MS = 5 * 60 * 1000;

interface Cooldown {
    until: number;
    strikes: number;
}

var transCooldown: Cooldown | null = null;
var allCooldown: Cooldown | null = null;
var lastNetFetchAt = 0;
/** Gaps between cues shorter than this keep the previous cue shown (YouTube's 10 ms cues between lines) */
var GAP_S = 0.1;
/** Lines parsed per slice (~25 ms on the TV) */
var SLICE_LINES = 600;
/** Two lines with a pause this long between them are not paired (the second would show long before it is said) */
var PAIR_GAP_S = 1;
/** Sentence by sentence: a sentence's most characters at a subtitle size of 100 % or less (Electric Eel's: about three
 * lines) */
var SENTENCE_CHARS = 120;
/** A part of a long file's sentences is asked for again only for a place this far from the one asked for last (s: not
 * at each time update while one is on its way) */
var ASK_APART_S = 5;

/** Subtitle style options (Settings and player): value, name and description */
export var CAPTION_STYLES = [
    { value: 'words', name: tr('Word by word'), note: tr('Each word comes as it is said, as on YouTube') },
    { value: 'lines', name: tr('Two lines at a time'), note: tr('Two lines show, then the next two take their place, as normal subtitles') },
    { value: 'sentences', name: tr('Sentence by sentence'), note: tr('Each whole sentence shows as its first word is said, until the next one starts') }
];

/** The text shown at a time (null: none); styled: in a Subtitle style; stop: stop parsing; nextAt: when the text
 * changes after a time (-1: not known), for a style shown on time (sentences), and timed: whether it has anything to
 * show that way now; source: the WebVTT it was made of
 * (loadCaptions keeps it, for restyledFrom); changed: set by who shows it, called when what it shows at a time became
 * another by itself (sentences made); sized: the subtitle size changed, the video at a time (sentences are as long as
 * fit it) */
export interface Captions {
    textAt(t: number): string | null;
    styled?: boolean;
    authored?: boolean;
    stop?(): void;
    nextAt?(t: number): number;
    timed?(): boolean;
    source?: string;
    changed?: (() => void) | null;
    sized?(at: number): void;
}

/** A sentence's most characters at a subtitle size (percent): as many fewer above 100 % as the letters are larger, so
 * it stays about three lines. On the TV (2026-12-15) Electric Eel's 120 took 2-3 lines at 100 %, 4-5 at 150 % and 5-6
 * at 200 %, where the top one of wide letters left the screen */
export function sentenceChars(percent: number): number {
    return percent > 100 ? Math.round(SENTENCE_CHARS * 100 / percent) : SENTENCE_CHARS;
}

/** Whether subtitles shown as track are shown otherwise once the style is to instead of from: those in a style, and
 * any (uploaded ones too) to or from sentence by sentence */
export function restyles(track: Captions, from: string, to: string): boolean {
    return from !== to && (!!track.styled || from === 'sentences' || to === 'sentences');
}

/** track in style to, made again from the file it was made of, without asking YouTube for it again: works across all
 * subtitle styles (words, lines, sentences) whenever track.source is kept. at: where the video plays (s; captionsOf) */
export function restyledFrom(track: Captions, from: string, to: string, live?: boolean, at?: () => number): Captions | null {
    if (!track.source || from === to) {
        return null;
    }
    var again = captionsOf(track.source, to, live, at, track.authored);
    again.source = track.source;
    again.authored = track.authored;
    return again;
}

/** Turns cues with word times into display cues: called per cue (times and raw text), then at the end */
interface Reader {
    cue(start: number, end: number, text: string, cues: Cue[]): void;
    end(cues: Cue[]): void;
}

function readCooldown(key: string): Cooldown {
    var stored = load<Cooldown>(key);
    if (stored && typeof stored.until === 'number' && typeof stored.strikes === 'number') {
        return { until: stored.until, strikes: stored.strikes };
    }
    return { until: 0, strikes: 0 };
}

function getTransCooldown(): Cooldown {
    if (!transCooldown) {
        transCooldown = readCooldown(TRANS_REFUSED_KEY);
    }
    return transCooldown;
}

function getAllCooldown(): Cooldown {
    if (!allCooldown) {
        allCooldown = readCooldown(ALL_REFUSED_KEY);
    }
    return allCooldown;
}

function saveCooldown(key: string, cd: Cooldown): void {
    save(key, cd);
}

function clearCooldownStrikes(translated: boolean): void {
    var cd = translated ? getTransCooldown() : getAllCooldown();
    if (cd.strikes || cd.until) {
        cd.strikes = 0;
        cd.until = 0;
        saveCooldown(translated ? TRANS_REFUSED_KEY : ALL_REFUSED_KEY, cd);
    }
}

/** Whether YouTube refused translations recently (persisted across restarts; the player shows the source track instead) */
export function translationsRefused(): boolean {
    return Date.now() < getTransCooldown().until;
}

/** Whether YouTube refused any caption requests recently (cache hits still succeed while this is active) */
export function allCaptionsRefused(): boolean {
    return Date.now() < getAllCooldown().until;
}

/** Reset persisted/in-memory 429 cooldown state (for tests) */
export function resetCaptionCooldowns(): void {
    transCooldown = { until: 0, strikes: 0 };
    allCooldown = { until: 0, strikes: 0 };
    saveCooldown(TRANS_REFUSED_KEY, transCooldown);
    saveCooldown(ALL_REFUSED_KEY, allCooldown);
    lastNetFetchAt = 0;
}

function monoNow(): number {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

/** Gentle pacing between uncached timedtext requests to prevent bursts during rapid video switching.
 * Uses monotonic clock (immune to NTP jumps) and only stamps lastNetFetchAt when a request actually fires
 * (cancelled !still() calls never inflate delay for subsequent tracks). */
function pacedGetText(url: string, still: () => boolean): Promise<string> {
    if (!still()) {
        return Promise.resolve('');
    }
    var now = monoNow();
    var wait = lastNetFetchAt ? Math.min(MIN_FETCH_GAP_MS, lastNetFetchAt + MIN_FETCH_GAP_MS - now) : 0;
    if (wait <= 0) {
        lastNetFetchAt = now;
        return getText(url);
    }
    return new Promise<string>(function (resolve, reject) {
        setTimeout(function () {
            if (!still()) {
                resolve('');
                return;
            }
            lastNetFetchAt = monoNow();
            getText(url).then(resolve, reject);
        }, wait);
    });
}

function validateFetched(vtt: string, translated: boolean): { ok: boolean; html: boolean } {
    if (isValidVtt(vtt)) {
        return { ok: true, html: false };
    }
    return { ok: false, html: isHtmlBlock(vtt) };
}

function noteSoftBlock(translated: boolean): void {
    var cd = translated ? getTransCooldown() : getAllCooldown();
    var until = Date.now() + (translated ? SOFT_BLOCK_TRANS_MS : SOFT_BLOCK_ALL_MS);
    if (until > cd.until) {
        cd.until = until;
        saveCooldown(translated ? TRANS_REFUSED_KEY : ALL_REFUSED_KEY, cd);
    }
}

function fetchCaptionText(url: string, still: () => boolean, translated: boolean): Promise<string> {
    var attempt = function (canRetry: boolean): Promise<string> {
        return pacedGetText(url, still).then(function (vtt) {
            if (!still()) {
                return '';
            }
            var check = validateFetched(vtt, translated);
            if (check.ok) {
                clearCooldownStrikes(translated);
                return vtt;
            }
            if (check.html) {
                note('subtitles soft-blocked', translated ? 'translated HTML reply' : 'HTML reply');
                noteSoftBlock(translated);
                return Promise.reject({ status: 429, softBlock: true });
            }
            if (canRetry) {
                return new Promise<string>(function (resolve, reject) {
                    setTimeout(function () {
                        if (!still()) {
                            resolve('');
                        } else {
                            attempt(false).then(resolve, reject);
                        }
                    }, AGAIN_MS);
                });
            }
            note('subtitles empty', translated ? 'empty translated VTT' : 'empty VTT');
            return Promise.reject({ status: 200, softBlock: translated, message: 'empty subtitles' });
        }, function (e) {
            note('subtitles failed', String(e && (e.message || e.status) || e));
            if (refusal(e, translated)) {
                throw e;
            }
            if (!canRetry) {
                throw e;
            }
            return new Promise<string>(function (resolve, reject) {
                setTimeout(function () {
                    if (!still()) {
                        resolve('');
                    } else {
                        attempt(false).then(resolve, reject);
                    }
                }, AGAIN_MS);
            });
        });
    };
    return attempt(true);
}

/** Load the subtitles at url in the set style, if still() says they are still wanted (else null). Checks L1/L2 cache
 * first (skipped for live streams), deduplicates in-flight fetches, enforces persisted 429 cooldowns + Retry-After
 * without retrying 429s, and paces uncached requests. A live stream's (live) are not shown sentence by sentence
 * (captionsOf). at: where the video plays (s; captionsOf). cacheKey: canonical key from captionCacheKey() */
export function loadCaptions(url: string, still: () => boolean, translated: boolean, live?: boolean, at?: () => number, cacheKey?: string, authored?: boolean): Promise<Captions | null> {
    var key = !live && cacheKey ? cacheKey : '';
    var fromCache = key ? getCachedCaption(key) : Promise.resolve<string | null>(null);
    return fromCache.then(function (cached) {
        if (!still()) {
            return null;
        }
        if (cached !== null) {
            var hit = captionsOf(cached, prefs().captionStyle, live, at, authored);
            hit.source = cached;
            hit.authored = authored;
            return hit;
        }
        if (translated && translationsRefused()) {
            return Promise.reject({ status: 429 });
        }
        if (!translated && allCaptionsRefused()) {
            return Promise.reject({ status: 429 });
        }
        return fetchDeduped(key, function (anyActive) {
            return fetchCaptionText(url, anyActive, translated);
        }, still).then(function (vtt) {
            if (!vtt || !still()) {
                return null;
            }
            if (key) {
                putCachedCaption(key, vtt);
            }
            var track = captionsOf(vtt, prefs().captionStyle, live, at, authored);
            track.source = vtt;
            track.authored = authored;
            return track;
        });
    });
}

/** Whether e is YouTube refusing subtitles with HTTP 429 (translated or not): persists cooldown with exponential
 * backoff and honors Retry-After; never retried */
function refusal(e: any, translated: boolean): boolean {
    if (!e || e.status !== 429) {
        return false;
    }
    var cd = translated ? getTransCooldown() : getAllCooldown();
    var table = translated ? TRANS_BACKOFF_MIN : ALL_BACKOFF_MIN;
    var maxMs = translated ? MAX_TRANS_COOLDOWN_MS : MAX_ALL_COOLDOWN_MS;
    var idx = Math.min(cd.strikes, table.length - 1);
    var baseMs = table[idx] * 60 * 1000;
    var retryMs = typeof e.retryAfter === 'number' && e.retryAfter > 0 ? e.retryAfter * 1000 : 0;
    var waitMs = Math.min(maxMs, Math.max(baseMs, retryMs));
    cd.strikes = cd.strikes + 1;
    cd.until = Math.max(cd.until, Date.now() + waitMs);
    saveCooldown(translated ? TRANS_REFUSED_KEY : ALL_REFUSED_KEY, cd);
    return true;
}

/** YouTube's WebVTT as a track: sentence by sentence ('sentences', with word times or without; as follows if there
 * are none or no worker to make them); else with word times, word by word ('words') or two lines at a time ('lines');
 * without word times, as it is (with silence-hold capping for non-live cues). A live stream's (live) are never
 * sentence by sentence: its file may hold only what has been said so far, and Electric Eel shows a live stream's as
 * they come too. at: where the video plays (s; not given: not known), asked for a long file's first sentences only */
export function captionsOf(vtt: string, style: string, live?: boolean, at?: () => number, authored?: boolean): Captions {
    if (style === 'sentences' && !live) {
        return new SentenceTrack(vtt, at ? at() : NaN, authored);
    }
    if (!WORD_TIME.test(vtt)) {
        var cues = parseVtt(vtt);
        // Preserve exact timings on human-authored uploaded tracks ('own') and live streams; trim silent holds only on ASR/translated tracks
        return new SubtitleTrack(live || authored ? cues : trimCueHolds(cues));
    }
    return new SpeechTrack(vtt.split(/\r\n|\r|\n/), style === 'lines' ? new TwoLines() : new WordByWord());
}

/** Pass the cue whose timing line is lines[i] (if it is one) to reader; returns the index of the next line */
function readCue(lines: string[], i: number, reader: Reader, cues: Cue[]): number {
    var m = lines[i].indexOf('-->') >= 0 ? TIMING.exec(lines[i]) : null;
    i++;
    if (!m) {
        return i;
    }
    // Up to an empty line (a line of spaces is a blank "previous line", as in YouTube's first cue)
    var text: string[] = [];
    while (i < lines.length && lines[i] !== '' && lines[i].indexOf('-->') < 0) {
        text.push(lines[i++]);
    }
    reader.cue(seconds(m[1]), seconds(m[2]), text.join('\n'), cues);
    return i;
}

/** Entities or line breaks: a line that needs the full cleaning (one RegExp for all words: in ES5 a literal is a new
 * one each time) */
var NEEDS_CLEANING = /[&\n]/;

/** Word by word: one cue per word time with the words so far (the line above is cleaned once, the current line's
 * words as they come). Trailing silence holds and rolling blank-line carryovers are capped at MAX_TAIL_S. */
class WordByWord implements Reader {
    private lastLine = '';
    private lastSpoken = -1;
    private lastEnd = -1;

    cue(start: number, end: number, text: string, cues: Cue[]): void {
        // [text, time, text, time, text …]
        var parts = text.split(WORD_TIME);
        var head = parts[0];
        var nl = head.lastIndexOf('\n');
        var above = nl >= 0 ? cleanText(head.slice(0, nl)) : '';
        var line = head.slice(nl + 1).replace(TAGS, '');
        var from = start;
        for (var k = 1; k < parts.length; k += 2) {
            var at = Math.min(end, seconds(parts[k]));
            if (at > from) {
                add(cues, from, at, above, line);
                from = at;
            }
            line += parts[k + 1].replace(TAGS, '');
        }
        var said = NEEDS_CLEANING.test(line) ? cleanText(line) : line.trim();
        var tailEnd = end;
        if (parts.length > 1) {
            this.lastSpoken = from;
            this.lastLine = said;
            tailEnd = Math.min(end, from + MAX_TAIL_S);
        } else {
            // Rolling blank-bottom-line carryover right after the previous cue vs standalone untimed cue (e.g. "[Music]" / "Yeah")
            if (!said && above && above === this.lastLine && this.lastSpoken >= 0 && this.lastEnd >= 0 && start - this.lastEnd <= GAP_S) {
                tailEnd = Math.min(end, this.lastSpoken + MAX_TAIL_S);
            } else {
                var shown = said || above;
                if (shown) {
                    this.lastSpoken = start;
                    this.lastLine = shown;
                    tailEnd = Math.min(end, start + Math.min(10, Math.max(MAX_TAIL_S, shown.length * 0.12 + 1.0)));
                }
            }
        }
        this.lastEnd = end;
        add(cues, from, tailEnd, above, line);
    }

    end(): void {
        return undefined;
    }
}

function add(cues: Cue[], start: number, end: number, above: string, line: string): void {
    // Entities or multiple lines need the full cleaning
    var said = NEEDS_CLEANING.test(line) ? cleanText(line) : line.trim();
    var text = above && said ? above + '\n' + said : above || said;
    if (end > start && text) {
        cues.push({ start: start, end: end, text: text });
    }
}

/** Extract the last embedded word timestamp in a raw cue line, or -1 if none */
function lastWordTime(text: string): number {
    var parts = text.split(WORD_TIME);
    return parts.length > 1 ? seconds(parts[parts.length - 2]) : -1;
}

/** Two lines at a time: each cue's current line, whole, paired with the next one (from the first's start to the
 * second's end) unless a pause separates them */
class TwoLines implements Reader {
    /** A line waiting for its pair */
    private first: Cue | null = null;
    /** The last line taken and its end time */
    private said = '';
    private saidEnd = -1;

    cue(start: number, end: number, text: string, cues: Cue[]): void {
        var bottom = text.slice(text.lastIndexOf('\n') + 1);
        var said = cleanText(bottom) || cleanText(text).split('\n').pop() || '';
        // YouTube's short cue between two lines repeats the previous line: skip it (a later repeat is a new line)
        if (!said || said === this.said && start - this.saidEnd < GAP_S) {
            return;
        }
        var lastWord = lastWordTime(bottom);
        var cappedEnd = lastWord >= start ? Math.min(end, lastWord + MAX_TAIL_S) :
            Math.min(end, start + Math.min(10, Math.max(MAX_TAIL_S, said.length * 0.12 + 1.2)));
        if (cappedEnd <= start) {
            return;
        }
        this.said = said;
        this.saidEnd = end;
        var first = this.first;
        if (first && start - first.end < PAIR_GAP_S) {
            cues.push({ start: first.start, end: cappedEnd, text: first.text + '\n' + said });
            this.first = null;
        } else {
            this.end(cues);
            this.first = { start: start, end: cappedEnd, text: said };
        }
    }

    /** Flush an unpaired line (followed by a pause, or the last) */
    end(cues: Cue[]): void {
        if (this.first) {
            cues.push(this.first);
            this.first = null;
        }
    }
}

/** Auto-generated cues, built by reader as they are parsed (SLICE_LINES at a time) into pieces: piece k shows
 * texts[k] from starts[k] until starts[k + 1], nothing from end on (cues are in order, so one pass) */
class SpeechTrack implements Captions {
    styled = true;
    changed: (() => void) | null = null;
    private starts: number[] = [];
    private texts: (string | null)[] = [];
    /** Piece of the previous lookup: playback asks for nearby times */
    private last = 0;
    /** End of the last cue added (-1: none yet); nothing shows after it (not parsed yet, or the end) */
    private end = -1;
    private stopped = false;

    constructor(lines: string[], private reader: Reader) {
        this.read(lines, 0);
    }

    textAt(t: number): string | null {
        var starts = this.starts;
        // (NaN before metadata)
        if (!starts.length || !(t >= starts[0]) || t >= this.end) {
            return null;
        }
        this.last = pieceAt(starts, this.last, t);
        return this.texts[this.last];
    }

    /** When the text shown changes next after t (seconds; -1: none) */
    nextAt(t: number): number {
        var starts = this.starts;
        var n = starts.length;
        if (!n || !(t === t) || t >= this.end) {
            return -1;
        }
        if (t < starts[0]) {
            return starts[0];
        }
        var k = pieceAt(starts, this.last, t);
        return k + 1 < n ? starts[k + 1] : this.end;
    }

    /** Whether cues are parsed and ready for timed display */
    timed(): boolean {
        return this.starts.length > 0;
    }

    /** Stop parsing (other subtitles, another style, or the player closed) */
    stop(): void {
        this.stopped = true;
        this.changed = null;
    }

    /** Parse SLICE_LINES lines from at, the rest after a timeout */
    private read(lines: string[], at: number): void {
        if (this.stopped) {
            return;
        }
        var prevEnd = this.end;
        var cues: Cue[] = [];
        var stop = Math.min(lines.length, at + SLICE_LINES);
        while (at < stop) {
            at = readCue(lines, at, this.reader, cues);
        }
        if (at >= lines.length) {
            this.reader.end(cues);
        }
        for (var i = 0; i < cues.length; i++) {
            this.add(cues[i]);
        }
        if (this.changed && this.end > prevEnd) {
            this.changed();
        }
        if (at < lines.length) {
            var self = this;
            setTimeout(function () { self.read(lines, at); }, 0);
        }
    }

    private add(c: Cue): void {
        // A cue overlapping the previous one starts at its end (YouTube's never overlap)
        var start = Math.max(c.start, this.end);
        if (c.end <= start) {
            return;
        }
        // Nothing shows in a gap
        if (this.end >= 0 && start > this.end + GAP_S) {
            this.lay(this.end, null);
        }
        this.lay(start, c.text);
        this.end = c.end;
    }

    /** Add a piece from start (the same text as the previous piece extends it) */
    private lay(start: number, text: string | null): void {
        var n = this.texts.length;
        if (n && this.texts[n - 1] === text) {
            return;
        }
        this.starts.push(start);
        this.texts.push(text);
    }
}

/** Sentence by sentence: the file's sentences, each whole from when its first word is said. The app's worker makes
 * them (off-thread.ts offThreadJob; parse-worker.ts, sentences.ts): of a long file first those around where the video
 * plays, here ~0.1 s after the file on the TV, then all of them, which take their place (a place outside the first is
 * asked for as the video comes there: aim). Nothing shows until the first are here. With no worker, a file without
 * sentences (no text, not WebVTT) or their making failed, it shows as word by word does instead ("shown as they come",
 * as Electric Eel does then) */
class SentenceTrack implements Captions {
    styled = true;
    changed: (() => void) | null = null;
    /** Seconds */
    private starts: number[] = [];
    private ends: number[] = [];
    private texts: string[] = [];
    /** What they are good for (s): nothing yet, a part's span, or all of it once the whole file is made */
    private from = 0;
    private to = 0;
    /** Sentence of the previous lookup: playback asks for nearby times */
    private last = 0;
    /** Their making under way (null: none, or done), the place it was last told (NaN: none), and the sentences' most
     * characters it makes them with */
    private job: Job | null = null;
    private aimed = NaN;
    private chars: number;
    /** The worker was not there yet when they were to be made (Android: its script still being read): asked again
     * at the next time looked up */
    private waits = false;
    private instead: Captions | null = null;
    private stopped = false;

    constructor(public source: string, at: number, public authored?: boolean) {
        this.chars = sentenceChars(prefs().captionSize);
        this.make(at);
    }

    textAt(t: number): string | null {
        if (this.waits) {
            this.make(t);
        }
        if (this.instead) {
            return this.instead.textAt(t);
        }
        // (NaN before metadata)
        if (!(t >= this.from && t < this.to)) {
            this.aim(t);
            return null;
        }
        var starts = this.starts;
        if (!starts.length || t < starts[0]) {
            return null;
        }
        var k = this.last = pieceAt(starts, this.last, t);
        return t < this.ends[k] ? this.texts[k] : null;
    }

    /** When the text shown changes next after t (seconds; -1: not known, or never): the player shows it then, not at
     * the time update after (own-player.ts armSubtitle) */
    nextAt(t: number): number {
        if (this.instead) {
            return this.instead.nextAt ? this.instead.nextAt(t) : -1;
        }
        var starts = this.starts;
        if (!starts.length || !(t >= this.from && t < this.to)) {
            return -1;
        }
        if (t < starts[0]) {
            return starts[0];
        }
        var k = pieceAt(starts, this.last, t);
        if (t < this.ends[k]) {
            return this.ends[k];
        }
        return k + 1 < starts.length ? starts[k + 1] : -1;
    }

    /** Whether there are sentences to show on time (not before the first are made, nor shown as word by word) */
    timed(): boolean {
        if (this.instead) {
            return !!(this.instead.timed && this.instead.timed());
        }
        return this.starts.length > 0;
    }

    /** The subtitle size changed: made again if its sentences are of another length (those here stay shown until the
     * first of the new are) */
    sized(at: number): void {
        var chars = sentenceChars(prefs().captionSize);
        if (chars !== this.chars && !this.instead && !this.stopped) {
            this.chars = chars;
            this.make(at);
        }
    }

    /** Stop making them (other subtitles, another style, or the player closed) */
    stop(): void {
        this.stopped = true;
        this.waits = false;
        this.changed = null;
        this.end();
        if (this.instead && this.instead.stop) {
            this.instead.stop();
        }
    }

    private end(): void {
        if (this.job) {
            this.job.stop();
            this.job = null;
        }
    }

    private make(at: number): void {
        var self = this;
        this.end();
        this.aimed = at;
        this.job = offThreadJob('sentences', this.source, { chars: this.chars, at: at }, function (m) { self.heard(m); },
            function () { self.fall(); });
        this.waits = !this.job && offThreadComing();
        if (!this.job && !this.waits) {
            this.fall();
        }
    }

    /** The worker's answer: sentences (a part's, or the whole file's with done), none with done (the file has none),
     * or neither (it is at work) */
    private heard(m: { made: { from: number; to: number; starts: number[]; ends: number[]; text: string } | null; done: boolean }): void {
        var made = m.made;
        if (m.done) {
            this.job = null;
        }
        if (!made) {
            if (m.done) {
                this.fall();
            }
            return;
        }
        this.starts = made.starts;
        this.ends = made.ends;
        this.texts = made.text.split('\n');
        this.from = made.from;
        this.to = made.to;
        this.last = 0;
        // (these took the place of those before: a place they are not good for is asked for anew, the last one too)
        this.aimed = NaN;
        if (this.changed) {
            this.changed();
        }
    }

    /** The video plays at a place the sentences here are not good for (a jump, a long file's whole not made yet): the
     * worker makes those around it first */
    private aim(t: number): void {
        if (this.job && t === t && !(Math.abs(t - this.aimed) < ASK_APART_S)) {
            this.aimed = t;
            this.job.tell({ aim: t });
        }
    }

    /** Shown as word by word does instead */
    private fall(): void {
        this.end();
        if (!this.stopped) {
            var self = this;
            this.instead = captionsOf(this.source, 'words', false, undefined, this.authored);
            this.instead.changed = function () {
                if (self.changed) {
                    self.changed();
                }
            };
            if (this.changed) {
                this.changed();
            }
        }
    }
}

/** Seconds of "hh:mm:ss.mmm" or "mm:ss.mmm" (minutes from the digits and one parseFloat, as splitting each time
 * would dominate the parsing cost) */
function seconds(time: string): number {
    var at = time.lastIndexOf(':');
    var whole = 0;
    var n = 0;
    for (var i = 0; i < at; i++) {
        var c = time.charCodeAt(i);
        if (c === 58) {
            whole = (whole + n) * 60;
            n = 0;
        } else {
            n = n * 10 + c - 48;
        }
    }
    var sec = time.slice(at + 1);
    return (whole + n) * 60 + parseFloat(time.indexOf(',') < 0 ? sec : sec.replace(',', '.'));
}
