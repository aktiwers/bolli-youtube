// Engine for videos YouTube sends the account in copy-protected formats alone (api/streams.ts Drm, drmHere), played
// through the device's own key system (keys.ts). Each format comes as numbered pieces (YouTube's on-the-fly kind: no
// index, no length of its own): piece 0 its init, then the media in pieces of a few seconds, each format's own length
// (6.3 s of picture and 10 s of sound seen; measured here from the first media piece buffered). They are asked as
// YouTube's own TV app asks them (seen on the TV 2026-12-01): a POST of two bytes to the format's address with the
// piece's number, the reply in UMP parts (api/sabr.ts umpParts), its media parts the piece; one past the last answers
// with none. For most such videos the server holds a playback's first requests until about 3 s after its player
// reply: it answers 200 with a message part and keeps the line open with no media. Such a request is let go after
// HELD_MS and asked again (YouTube's own app does the same), from HOLD_FROM_MS after the reply on, for HOLD_MAX_MS at
// most (then 'protection': YouTube's player is offered). A reply fetched ahead (a resting tile: preload.ts) is past
// the hold by the start, and its first pieces and keys may be fetched ahead too (prefetchDrm), so the start only
// appends them and the licence is in already.
// Each track keeps AHEAD_S ahead of the playhead and BEHIND_S behind it. A start or a jump to a place not buffered asks
// each track from the piece it falls in by the pieces' length (the first piece's end measured from the buffer, or for a
// start elsewhere the second piece's start, its first never appended: it would play from 0, with sound, until the
// landing; corrected by the second piece's own start, the length after it by a later piece's: containers.ts
// pieceStart; a piece found not to hold the place, or ending too near it, has the right one asked; one past the last,
// the one before) and seeks there once both hold it (a seek into what is not buffered sticks on this TV until
// the player's nudge, 5 s on: engine.ts seekNudged), the picture standing where it was meanwhile. Each piece begins
// on a keyframe: a jump lands on the start of the piece its place is in (the one keyframe known for sure: the next
// piece's start is not known before it comes, its length varying), where that lies past where the jump came from
// (engine.ts jumpTarget), else on the place itself; a start on the keyframe before its place; a jump past a skipped
// part on the place itself. A start from the beginning tells the TV the video ends WINDOW_S in until its picture moves
// (engine.ts windowFrom: this TV starts at once within 10 s of an end, as dash.ts's start): no more than the first
// pieces fed, cut at the window's end (appendWindowEnd), pieces past its end held, and the piece cut appended again
// once it plays (the sound's past the window's end; the picture's whole from its keyframe, where that lies CUT_AHEAD_S
// ahead of the playhead: its frames past the window's end hang on it). With quick jumps (Settings: Engine.quick) a jump to a place not buffered does the same: both buffers
// emptied at the jump, the window told from its landing once known, lifted as the picture moves there. A small hole
// before the playhead is hopped over (engine.ts hopHole, as dash.ts). The pipeline is kept for the next video as the
// other engines' (pipeline.ts), the keys staying on the video with it. Fails as 'expired' (403: the addresses expired,
// or the key system's keys), 'protection' (the key system, the licence service, or a hold without end), 'network',
// 'media'. A protected video plays at normal speed on webOS (own-player.ts paceFor: the sound of another pace is
// decoded in a worker, sound.ts, which encrypted sound cannot be).

import { Drm, Format, Streams } from '../api/streams.js';
import { umpParts } from '../api/sabr.js';
import { fakedRequest } from '../core/fake-net.js';
import { android } from '../core/platform.js';
import { quiet } from '../core/problems.js';
import { pieceStart, trackScale } from './containers.js';
import { BEHIND_S, bufferedEnd, Engine, hopHole, jumpTarget, KEYFRAME_IN, RETRIES, roomAhead, seekNudged, STILL_AHEAD, TICK_MS, TIMEOUT_MS,
    windowFrom } from './engine.js';
import { closeAhead, freshKeys, initDataOf, keySession, keysOn, mediaKeys, playedWithKeys, releaseSessions } from './keys.js';
import { durationOf } from './pace.js';
import { keepPipeline, openPipeline, Pipeline, setLengthSoon, spoilingFail, takesKept } from './pipeline.js';
import { note } from './play-log.js';

/** A held request is let go after this long (ms) and asked again, until HOLD_MAX_MS after the first ask; a request
 * held while its reply is younger than HOLD_FROM_MS is asked again only then (the hold lasts about 3 s from the reply:
 * 3.0-3.5 s seen) */
var HELD_MS = 500;
var HOLD_FROM_MS = 3000;
var HOLD_MAX_MS = 15000;
/** A held request: its reply's first bytes in (the server's message part, 4 bytes seen) and no more than this many
 * after HELD_MS. One with none yet is not held but slow to begin (a 4K piece of several MB: over 0.5 s, the server
 * making it) and waits on */
var HELD_BYTES = 64;
/** Buffered ahead of the playhead (s) */
var AHEAD_S = 30;
/** UMP's media part (api/sabr.ts) */
var MEDIA = 21;
/** What is buffered this far past the playhead (s) is removed: left from before a jump back */
var FAR_S = 120;
/** A jump's piece found not to hold its place is asked anew at most this many times */
var HOPS = 3;
/** The picture's piece a window cut goes in again whole where it begins at least this far ahead of the playhead (s) */
var CUT_AHEAD_S = 1;
/** Pieces fetched ahead (prefetchDrm) are taken by a start this long after, and let go then (ms) */
var EARLY_MS = 60000;

/** Each request's number (rn), as YouTube's app counts them */
var asked = 0;

interface Got {
    /** The piece's media (the reply's own bytes where it came in one part) */
    data: Uint8Array;
    /** The successful request's time (ms), and the tries it took */
    ms: number;
    tries: number;
}

/** Piece n of format f (0: its init) of drm's video: its media. Asked again while the server holds it (not once
 * cancelled says so); rejects with the HTTP status, 'end' (past the last piece), 'held' (held for HOLD_MAX_MS),
 * 'network', 'abort'. started: given each request, to abort it */
export function askPiece(f: Format, n: number, drm: Drm, started?: (xhr: XMLHttpRequest) => void, cancelled?: () => boolean): Promise<Got> {
    var first = Date.now();
    var tries = 0;
    var once = function (): Promise<Got> {
        tries++;
        if (cancelled && cancelled()) {
            return Promise.reject('abort');
        }
        return new Promise<Got>(function (ok, fail) {
            var xhr = fakedRequest() || new XMLHttpRequest();
            var t0 = Date.now();
            var loaded = 0;
            xhr.open('POST', f.url + '&alr=yes&cpn=' + drm.cpn + '&cver=' + encodeURIComponent(drm.cver) + '&sq=' + n + '&rn=' + (++asked) + '&rbuf=0&ump=1&srfvp=1');
            xhr.responseType = 'arraybuffer';
            xhr.timeout = TIMEOUT_MS;
            var held = setTimeout(function () {
                if (loaded > 0 && loaded <= HELD_BYTES) {
                    xhr.onload = xhr.onerror = xhr.ontimeout = xhr.onabort = null;
                    xhr.abort();
                    fail('held');
                }
            }, HELD_MS);
            xhr.onprogress = function (e) {
                loaded = e.loaded;
            };
            xhr.onload = function () {
                clearTimeout(held);
                if (xhr.status < 200 || xhr.status >= 300) {
                    fail(xhr.status);
                    return;
                }
                var parts: Uint8Array[] = [];
                var size = 0;
                try {
                    umpParts(new Uint8Array(xhr.response as ArrayBuffer)).forEach(function (part) {
                        if (part.type === MEDIA) {
                            // (its first byte the header's id)
                            parts.push(part.data.subarray(1));
                            size += part.data.length - 1;
                        }
                    });
                } catch (e) {
                    fail('network');
                    return;
                }
                if (!size) {
                    fail('end');
                    return;
                }
                ok({ data: parts.length === 1 ? parts[0] : joined(parts, size), ms: Date.now() - t0, tries: tries });
            };
            xhr.onerror = xhr.ontimeout = function () {
                clearTimeout(held);
                fail('network');
            };
            xhr.onabort = function () {
                clearTimeout(held);
                fail('abort');
            };
            if (started) {
                started(xhr);
            }
            xhr.send(new Uint8Array([0x78, 0]));
        }).then(null, function (e: unknown) {
            if (e !== 'held') {
                throw e;
            }
            var now = Date.now();
            if (now - first >= HOLD_MAX_MS) {
                throw 'held';
            }
            // (asked again once the hold may be over: from HOLD_FROM_MS after the reply, then each HELD_MS)
            var wait = Math.max(0, drm.at + HOLD_FROM_MS - now);
            return wait ? new Promise<Got>(function (ok, fail) {
                setTimeout(function () { once().then(ok, fail); }, wait);
            }) : once();
        });
    };
    return once();
}

function joined(parts: Uint8Array[], size: number): Uint8Array {
    var data = new Uint8Array(size);
    var at = 0;
    parts.forEach(function (p) {
        data.set(p, at);
        at += p.length;
    });
    return data;
}

/** A start's pieces fetched ahead: the video's id, when they were asked, each piece by itag and number, and their
 * requests (aborted where the start is not made: dropEarly) */
interface Early {
    id: string;
    at: number;
    pieces: { [piece: string]: Promise<Got> };
    asks: XMLHttpRequest[];
    timer: number;
}
var early: Early | null = null;

function pieceKey(f: Format, n: number): string {
    return f.itag + '#' + n;
}

/** The pieces fetched ahead let go: those on their way aborted, the keys made ahead closed (another tile's start
 * fetched ahead, its tile left, none taken in EARLY_MS) */
function dropEarly(): void {
    var e = early;
    early = null;
    if (e) {
        clearTimeout(e.timer);
        e.asks.forEach(function (xhr) { xhr.abort(); });
        closeAhead(e.id);
    }
}

/** A start of s's video in formats video and audio, at its beginning, fetched ahead (its tile rests in focus): both
 * init pieces and first media pieces, and the key sessions their init data asks for (not where the start will need new
 * keys: keys.ts freshKeys), once the reply is past the server's hold (else the start's own requests are as quick, and
 * these would be held). A start within EARLY_MS takes them; another tile's start fetched ahead drops them */
export function prefetchDrm(video: Format, audio: Format, s: Streams, still: () => boolean): void {
    // (nothing of the page's own for Android's player: DrmEngine.load)
    if (android()) {
        return;
    }
    var drm = s.drm as Drm;
    var wait = Math.max(0, drm.at + HOLD_FROM_MS - Date.now());
    dropEarly();
    var ready: Early = early = { id: drm.id, at: Date.now() + wait, pieces: {}, asks: [], timer: 0 };
    var gone = function (): boolean { return early !== ready; };
    ready.timer = setTimeout(function () {
        // (its tile left while the hold went by: nothing asked)
        if (gone() || !still()) {
            if (!gone()) {
                dropEarly();
            }
            return;
        }
        ready.timer = setTimeout(function () {
            if (early === ready) {
                dropEarly();
            }
        }, EARLY_MS) as unknown as number;
        var keyed = !playedWithKeys() || takesKept([video.mime, audio.mime], true);
        [video, audio].forEach(function (f) {
            [0, 1].forEach(function (n) {
                var got = ready.pieces[pieceKey(f, n)] = askPiece(f, n, drm, function (xhr) { ready.asks.push(xhr); }, gone);
                // (a piece that does not come is asked again by the start itself)
                got.then(null, function () {
                    delete ready.pieces[pieceKey(f, n)];
                });
            });
            // (keys made ahead that did not come: the start makes its own and says what it met)
            ready.pieces[pieceKey(f, 0)].then(function (init) {
                if (!keyed || gone()) {
                    return undefined;
                }
                return mediaKeys().then(function (keys) {
                    initDataOf(init.data).forEach(function (one) {
                        keySession(keys, drm, one.type, one.data, null, true).then(null, quiet('drm', 'a copy-protected start\'s keys were not made ahead'));
                    });
                });
            }).then(null, quiet('drm', 'a copy-protected start was not fetched ahead'));
        });
    }, wait) as unknown as number;
}

/** The pieces fetched ahead for a start of id, taken (null: none, or another video's, dropped) */
function takeEarly(id: string): Early | null {
    var e = early && early.id === id && Date.now() - early.at < EARLY_MS ? early : null;
    if (e) {
        clearTimeout(e.timer);
        early = null;
    } else {
        dropEarly();
    }
    return e;
}

class Track {
    sb: SourceBuffer | null = null;
    /** The next piece to fetch (0: the init), whether one is being fetched, and its request */
    next = 0;
    busy = false;
    xhr: XMLHttpRequest | null = null;
    /** Counts jumps: a reply to a request made before one is dropped */
    gen = 0;
    /** Fetched pieces waiting for the buffer */
    waiting: Uint8Array[] = [];
    failures = 0;
    /** Where the first media piece ends (s; 0: not measured yet), the pieces' length after it (s), and whether every
     * piece is asked for; an MP4's timescale (from its init: a piece's own start read by it) */
    first = 0;
    scale = 0;
    pieceS = 0;
    done = false;
    /** The last piece appended within a window (appended again once it lifts, where the window cut it: lift), and the
     * buffer to be emptied (a quick jump) */
    cut: Uint8Array | null = null;
    clear = false;
    /** The cut piece goes in again from here (s; 0: none): the sound's only past the window's end (as dash.ts's), none
     * under the playhead replaced (that made the TV stumble 1.7 s, 2026-12-01); the picture's from its own start, its
     * keyframe, where that lies ahead of the playhead (lift) */
    cutFrom = 0;
    /** A jump's place (s) and the piece asked for it (-1: none): checked by its own start once it comes */
    aim = -1;
    aimed = -1;
    /** The jump's pieces asked anew for it so far (at most HOPS: pieces of lengths too unlike to find it by) */
    hops = 0;

    constructor(public format: Format) {}
}

/** Where a jump goes once both tracks hold it: its place (s), where it came from, how it lands ('start': the keyframe
 * before; 'past' a skipped part: the place itself; '': a jump), and when it was made (ms) */
interface Landing {
    to: number;
    from: number;
    kind: string;
    at: number;
}

export class DrmEngine implements Engine {
    private tracks: Track[] = [];
    private pipe: Pipeline | null = null;
    private stopped = false;
    private timer = 0;
    private listeners: { [event: string]: (e: Event) => void } = {};
    private keys: any = null;
    /** The video's length (s) */
    private length = 0;
    /** Where the start goes once the pieces' lengths are known (s; -1: none, or there already), and a jump's landing */
    private startAt = -1;
    private landing: Landing | null = null;
    /** The window (s; 0: none, or lifted): the length the TV is told until the picture moves; a jump's told only once
     * its seek is made */
    private window = 0;
    private windowDue = false;
    /** At most this far ahead (s; 0: AHEAD_S): a video loaded ahead */
    private most = 0;
    /** The line is down: nothing asked (wait) */
    private lineWait = false;
    /** The start's pieces fetched ahead (prefetchDrm), until taken */
    private early: Early | null = null;
    private seekTimer = 0;
    private onFail: (why: string) => void;
    readahead = AHEAD_S;
    loaded?: (bytes: number, ms: number) => void;
    /** Set before load for a start at the end of a skipped part: it lands on the place itself (engine.ts Engine.past) */
    past?: boolean;
    /** Quick jumps (Settings): a jump to a place not buffered gets a window as the start (Engine.quick) */
    quick?: boolean;

    constructor(private video: HTMLVideoElement, private drm: Drm, onFail: (why: string) => void) {
        this.onFail = spoilingFail(onFail);
    }

    load(video: Format, audio: Format, startAt: number): void {
        var self = this;
        // (Android's web view refuses the key system: there its own player plays these, and where it does not now, the
        // video is YouTube's player's at once, with nothing asked for it here)
        if (android()) {
            note('drm', this.drm.id + ': not in the web view');
            setTimeout(function () { self.onFail('protection'); }, 0);
            return;
        }
        this.tracks = [new Track(video), new Track(audio)];
        this.startAt = startAt > 0 ? startAt : -1;
        this.early = takeEarly(this.drm.id);
        note('drm', this.drm.id + ': ' + video.height + 'p ' + (/webm/.test(video.mime) ? 'VP9' : 'H.264') + ', the reply ' + (Date.now() - this.drm.at) + ' ms old' +
            (this.early ? ', its start fetched ahead' : ''));
        var mimes = [video.mime, audio.mime];
        // (a fresh pipeline after one played with keys: new keys on the video, the pipeline let go first: keys.ts)
        var keyed = playedWithKeys();
        var fresh = keyed && !takesKept(mimes);
        // (each step only while this engine is still the one: a stopped one's would let go of, or take, the next one's
        // pipeline)
        var still = function (): void {
            if (self.stopped) {
                throw 'stale';
            }
        };
        var put = function (keys: any): Promise<void> {
            still();
            self.keys = keys;
            return keysOn(self.video, keys);
        };
        var newKeys = function (): Promise<void> {
            note('drm', 'new keys for a fresh pipeline');
            return freshKeys(self.video).then(put);
        };
        var open = function (): Promise<Pipeline> {
            still();
            return openPipeline(self.video, mimes);
        };
        (fresh ? newKeys() : mediaKeys().then(put)).then(open).then(function (pipe) {
            // (the kept pipeline not taken after all, a fresh one opened with the old keys: new keys, and opened anew)
            if (keyed && !fresh && pipe.uses === 1 && !self.stopped) {
                return newKeys().then(open);
            }
            return pipe;
        }).then(function (pipe) {
            self.pipe = pipe;
            if (self.stopped) {
                keepPipeline(self.video, pipe);
            } else {
                self.open();
            }
        }, function (e: unknown) {
            if (!self.stopped && e !== 'stale') {
                self.onFail(e === 'media' ? 'media' : 'protection');
            }
        });
    }

    private open(): void {
        var self = this;
        var pipe = this.pipe as Pipeline;
        this.length = this.tracks[0].format.duration || this.tracks[1].format.duration;
        this.window = this.startAt < 0 ? windowFrom(0, this.length) : 0;
        // (told once no buffer updates: a kept pipeline's may still be emptying, and either throws then; each buffer's
        // window end is set before its first append: feed)
        setLengthSoon(pipe, this.window || this.length);
        this.tracks.forEach(function (t, i) {
            t.sb = pipe.buffers[i];
        });
        pipe.onUpdate = function (i) {
            var t = self.tracks[i];
            if (t) {
                self.measure(t);
                self.land();
                self.trim(t);
                self.feed(t);
                self.pump();
                self.endIfDone();
            }
        };
        this.on('encrypted', function (e) { self.encrypted(e as any); });
        this.on('error', function () { self.onFail('media'); });
        this.on('seeked', function () { clearTimeout(self.seekTimer); });
        this.on('waiting', function () { hopHole(self.video); });
        this.on('playing', function () { self.lift(); });
        this.timer = setInterval(function () {
            self.land();
            self.tracks.forEach(function (t) {
                self.trim(t);
                self.feed(t);
            });
            self.pump();
            self.endIfDone();
        }, TICK_MS) as unknown as number;
        this.pump();
    }

    /** The media's init data: its key session (one held already, maybe made ahead) */
    private encrypted(e: { initDataType: string; initData: ArrayBuffer | null }): void {
        var self = this;
        if (!e.initData || !this.keys) {
            return;
        }
        keySession(this.keys, this.drm, e.initDataType, new Uint8Array(e.initData), function (why) {
            if (!self.stopped) {
                self.onFail(why);
            }
        }).then(null, function () {
            if (!self.stopped) {
                self.onFail('protection');
            }
        });
    }

    /** A track's piece length, from its first media piece buffered (a start elsewhere: its second's, the first not
     * appended); then a start not at the beginning seeks there */
    private measure(t: Track): void {
        var b = t.sb && t.sb.buffered;
        if (!t.pieceS && t.next >= 2 && !t.waiting.length && b && b.length) {
            t.first = t.pieceS = this.startAt >= 0 ? b.start(0) : b.end(0);
        }
        // (both tracks measured and their pieces in: the start goes there)
        if (this.startAt >= 0 && this.tracks.every(function (one) { return one.pieceS > 0 && one.next >= 2 && !one.waiting.length; })) {
            var to = this.startAt;
            this.startAt = -1;
            this.goTo(to, this.video.currentTime, this.past ? 'past' : 'start');
        }
    }

    /** The piece holding time at (s) by the track's lengths (1: the first media piece) */
    private pieceAt(t: Track, at: number): number {
        return at < t.first ? 1 : 2 + Math.floor((at - t.first) / t.pieceS);
    }

    /** Piece n came: its own start refines the pieces' length; a jump's piece that does not hold the jump's place has
     * the right one asked next (this one appended all the same: the video's, where it lies) */
    private placed(t: Track, n: number, data: Uint8Array): void {
        if (n === 0) {
            t.scale = trackScale(data);
        }
        var start = n >= 2 && t.first ? pieceStart(data, t.scale) : NaN;
        // (the second piece's start: the first's end, exact (the start's window cut the sound's first piece: 9.5 s
        // measured for 10); a later one's: the length after it)
        if (n === 2 && !isNaN(start) && start > 0) {
            t.first = start;
            t.pieceS = t.pieceS || start;
        } else if (!isNaN(start) && start > t.first) {
            t.pieceS = (start - t.first) / (n - 2);
        }
        if (t.aimed !== n) {
            return;
        }
        var aim = t.aim;
        t.aim = t.aimed = -1;
        var right = isNaN(start) || t.hops >= HOPS ? n : this.pieceAt(t, aim);
        if (right !== n) {
            t.hops++;
            note('drm', this.kind(t) + ' ' + n + ' begins at ' + start.toFixed(2) + ': ' + right + ' holds ' + aim.toFixed(2));
            t.next = right;
            t.aim = aim;
            t.aimed = right;
        } else if (t === this.tracks[0] && this.landing && this.landing.to === aim && this.landing.kind !== 'past' && !isNaN(start) && start <= aim) {
            // (the picture's piece holding the place: the landing onto its keyframe)
            this.landing.to = this.landing.kind === 'start' ? start + KEYFRAME_IN : jumpTarget([start], aim, this.landing.from);
            this.jumpWindow();
        }
    }

    /** A quick jump's window, once its landing is known (its buffers were emptied at the jump): its pieces cut at its
     * end now, the length told after the seek (told before, a jump back has the browser hop to that end: dash.ts) */
    private jumpWindow(): void {
        var l = this.landing as Landing;
        if (this.quick && l.kind === '') {
            this.window = windowFrom(l.to, this.length);
            this.windowDue = this.window > 0;
        }
    }

    /** Each idle track fetches its next piece while less than AHEAD_S is buffered ahead (its init and first media piece
     * first: a start elsewhere waits for both tracks' lengths; within a window up to its end: the TV given media up to
     * the end it is told, as dash.ts's whole segments within it; a jump's pieces stood 20 s with 3 s of its picture,
     * 2026-12-01) */
    private pump(): void {
        if (this.stopped || this.lineWait) {
            return;
        }
        for (var i = 0; i < this.tracks.length; i++) {
            var t = this.tracks[i];
            // (a start elsewhere: its second piece measures the length, the first is not asked)
            if (this.startAt >= 0 && t.next === 1) {
                t.next = 2;
            }
            var measuring = this.startAt >= 0 && !t.pieceS && t.next === 2;
            if (t.busy || t.waiting.length || t.done || t.next >= 2 && !measuring && (!t.pieceS || this.startAt >= 0 || this.windowFull(t))) {
                continue;
            }
            var ahead = this.ahead(t);
            // (a landing's piece whatever lies after it: what is loaded just past the landing counts as ahead of it,
            // and the piece holding it was never asked, the jump standing for good, 2026-12-01)
            if (t.next < 2 || measuring || t.aim >= 0 || roomAhead(ahead, ahead * t.format.bitrate / 8, this.most || AHEAD_S)) {
                this.fetch(t);
            }
        }
    }

    /** Whether a window is up and the track buffered up to its end (a landing's piece aside) */
    private windowFull(t: Track): boolean {
        return this.window > 0 && t.aim < 0 && !!t.sb && this.now() + this.ahead(t) >= this.window - 0.1;
    }

    private fetch(t: Track): void {
        var self = this;
        var n = t.next;
        var gen = t.gen;
        var key = pieceKey(t.format, n);
        var kept = this.early && this.early.pieces[key];
        if (kept) {
            // (taken: kept no longer once both tracks have theirs)
            var pieces = (this.early as Early).pieces;
            delete pieces[key];
            if (!Object.keys(pieces).length) {
                this.early = null;
            }
        }
        var got = kept || askPiece(t.format, n, this.drm, function (xhr) { t.xhr = xhr; }, function () { return self.stopped || t.gen !== gen; });
        t.busy = true;
        got.then(function (g) {
            if (self.stopped || t.gen !== gen) {
                return;
            }
            t.busy = false;
            t.xhr = null;
            t.failures = 0;
            t.next = n + 1;
            t.waiting.push(g.data);
            self.placed(t, n, g.data);
            if (n > 0 && t === self.tracks[0] && self.loaded) {
                self.loaded(g.data.byteLength, g.ms);
            }
            if (n < 2 || g.tries > 1) {
                note('drm', self.kind(t) + ' ' + n + ': ' + Math.round(g.data.byteLength / 1024) + ' KB' +
                    (kept ? ' (fetched ahead)' : g.tries > 1 ? ' after ' + g.tries + ' asks (the server held it)' : ''));
            }
            self.feed(t);
        }, function (e: unknown) {
            if (self.stopped || t.gen !== gen) {
                return;
            }
            t.busy = false;
            t.xhr = null;
            if (e === 'end' && t.aimed === n && n > 1 && t.hops < HOPS) {
                // (a jump's piece past the last, its length guessed long: the one before)
                t.hops++;
                t.next = t.aimed = n - 1;
                self.pump();
            } else if (e === 'end') {
                t.done = true;
                t.aim = t.aimed = -1;
                self.endIfDone();
            } else if (e === 403) {
                self.onFail('expired');
            } else if (e === 'held') {
                self.onFail('protection');
            } else if (e !== 'abort' && ++t.failures > RETRIES && self.ahead(t) < STILL_AHEAD) {
                self.onFail('network');
            }
            // Else asked again on the next tick
        });
    }

    /** Appends the track's next fetched piece once its buffer is free (the window's end gone with the window); within a
     * window, not a piece past its end (held until the lift) */
    private feed(t: Track): void {
        if (!t.sb || t.sb.updating) {
            return;
        }
        if (t.clear) {
            t.clear = false;
            try {
                if (t.sb.buffered.length) {
                    t.sb.remove(0, Infinity);
                    return;
                }
            } catch (e) {
                this.onFail('media');
                return;
            }
        }
        // (A piece past the window's end, fetched while the piece crossing it was going in, waits for the lift: appended,
        // it went in cut to nothing and took that piece's place as the one appended again at the lift, whose part past
        // the window's end was then never in: a hole from 9.5 s to the next piece's start, where the picture stood,
        // 2026-12-02. Not where a jump's landing is not held by the track yet: land then asks it the piece holding it)
        if (!t.waiting.length || t.next >= 2 && this.windowFull(t) && (!this.landing || this.holds(t, this.landing.to))) {
            return;
        }
        try {
            var from = t.cutFrom;
            t.cutFrom = 0;
            // (the window's start put back first: an end set at or below a start left from the last re-append throws, a
            // quick jump back just after a lift failing as 'media')
            if (t.sb.appendWindowStart !== 0) {
                t.sb.appendWindowStart = 0;
            }
            if ((this.window || Infinity) !== t.sb.appendWindowEnd) {
                t.sb.appendWindowEnd = this.window || Infinity;
            }
            if (from) {
                t.sb.appendWindowStart = from;
            }
            if (this.window && t.next >= 2) {
                t.cut = t.waiting[0];
            }
            t.sb.appendBuffer(t.waiting[0]);
            t.waiting.shift();
        } catch (e) {
            // Full: the trim after the next update makes room
            if ((e as Error).name !== 'QuotaExceededError') {
                this.onFail('media');
            }
        }
    }

    /** The picture moves: the window lifted, the video's length told, the piece it cut appended again (the sound's past
     * its end, the picture's from its keyframe where that lies ahead: cutFrom) */
    private lift(): void {
        if (!this.window || !this.pipe) {
            return;
        }
        var window = this.window;
        this.window = 0;
        setLengthSoon(this.pipe, this.length);
        var self = this;
        this.tracks.forEach(function (t) {
            // (only one the window cut: its buffer reaches the window's end, or the piece is still going in, cut at it as
            // it ends (the picture moving before the append was done: a hole, 2026-12-02); the picture's first piece
            // ends before it)
            var sb = t.sb as SourceBuffer;
            if (t.cut && (sb.updating || sb.buffered.length && sb.buffered.end(sb.buffered.length - 1) >= window - 0.1)) {
                t.waiting.unshift(t.cut);
                // (the picture's frames past the window's end hang on the piece's keyframe at its start: from the
                // window's end alone they were dropped up to the next piece's, a hole where the picture stood (9.5 to
                // 11.3 s, 2026-12-02). The piece whole where it begins ahead of the playhead, nothing under it replaced;
                // from a hair before its start, so its keyframe is in whatever the piece's first time stamp says)
                var own = t === self.tracks[0] ? pieceStart(t.cut, t.scale) : NaN;
                t.cutFrom = own > self.video.currentTime + CUT_AHEAD_S ? Math.max(0.01, own - 0.05) : window;
            }
            t.cut = null;
            self.feed(t);
        });
        this.pump();
    }

    /** A jump's place held by both tracks: the seek there */
    private land(): void {
        var self = this;
        var l = this.landing;
        if (!l) {
            return;
        }
        var to = l.to;
        if (this.video.readyState >= 1 && this.tracks.every(function (t) { return self.holds(t, to); })) {
            this.landing = null;
            this.seekTo(to);
            if (this.windowDue && this.pipe) {
                this.windowDue = false;
                setLengthSoon(this.pipe, this.window);
            }
            note('drm', 'landed at ' + to.toFixed(2) + ' after ' + (Date.now() - l.at) + ' ms');
            return;
        }
        // (a track idle that does not hold it: the landing moved before its piece, onto a keyframe, or its piece was
        // not found by its length: the piece holding it asked, HOPS times at most; then the landing where both tracks
        // hold media after it)
        var idle = this.tracks.filter(function (t) {
            return !self.holds(t, to) && t.aim < 0 && !t.busy && !t.waiting.length && t.pieceS > 0 && !!t.sb && !t.sb.updating;
        });
        idle.forEach(function (t) {
            if (t.hops < HOPS) {
                t.hops++;
                // (one holding the place but ending within half a second of it: the next piece)
                self.aimAt(t, bufferedEnd((t.sb as SourceBuffer).buffered, to, 0.001) > to ? to + 0.5 : to);
            }
        });
        var later = this.later(to);
        if (idle.length && idle.every(function (t) { return t.hops >= HOPS; }) && later > to) {
            note('drm', 'landing moved to ' + later.toFixed(2) + ': ' + to.toFixed(2) + ' not found');
            l.to = later;
        }
        this.pump();
    }

    /** The earliest time after at that every track holds (s; -1: none) */
    private later(at: number): number {
        var from = -1;
        for (var i = 0; i < this.tracks.length; i++) {
            var b = this.tracks[i].sb && (this.tracks[i].sb as SourceBuffer).buffered;
            var first = -1;
            for (var j = 0; b && j < b.length; j++) {
                if (b.end(j) > at + 0.5) {
                    first = Math.max(at, b.start(j));
                    break;
                }
            }
            if (first < 0) {
                return -1;
            }
            from = Math.max(from, first);
        }
        var self = this;
        return this.tracks.every(function (t) { return self.holds(t, from + 0.05); }) ? from + 0.05 : -1;
    }

    /** Removes what lies more than BEHIND_S behind the playhead, and what lies far past it (left from before a jump back);
     * not while a jump lands */
    private trim(t: Track): void {
        var b = t.sb && t.sb.buffered;
        if (!b || !b.length || t.sb!.updating || this.landing || this.video.seeking) {
            return;
        }
        var now = this.video.currentTime;
        try {
            if (b.start(0) < now - BEHIND_S - 1) {
                t.sb!.remove(b.start(0), now - BEHIND_S);
            } else if (b.end(b.length - 1) > now + FAR_S) {
                t.sb!.remove(now + FAR_S, Infinity);
            }
        } catch (e) {
            // tried again after the next update
        }
    }

    /** The track asked from the piece holding to (by its lengths), checked by that piece's own start */
    private aimAt(t: Track, to: number): void {
        this.restart(t);
        t.done = false;
        t.next = t.pieceS ? this.pieceAt(t, to) : 1;
        t.aim = to;
        t.aimed = t.next;
    }

    private seekTo(to: number): void {
        clearTimeout(this.seekTimer);
        this.seekTimer = seekNudged(this.video, to);
    }

    /** Plays from to (s; from: where it comes from; kind: 'start', 'past' a skipped part, or '' a jump): at once where both
     * tracks hold it, else each asked from the piece it falls in, landed once both hold it (a quick jump's buffers
     * emptied now, its window told once its landing is known: not past a skipped part, whose landing is its place) */
    private goTo(to: number, from: number, kind: string): void {
        var self = this;
        if (this.tracks.every(function (t) { return self.holds(t, to); })) {
            this.landing = null;
            this.seekTo(to);
            return;
        }
        // (a start's window not lifted yet: the length told again, the jump has a window of its own or none)
        if (this.window && this.pipe && !this.windowDue) {
            setLengthSoon(this.pipe, this.length);
        }
        this.window = 0;
        this.windowDue = false;
        this.landing = { to: to, from: from, kind: kind, at: Date.now() };
        this.tracks.forEach(function (t) {
            self.aimAt(t, to);
            t.clear = !!self.quick && kind === '';
            t.cut = null;
            t.hops = 0;
        });
        note('drm', (kind || 'jump') + ' to ' + to.toFixed(2) + ' from ' + from.toFixed(2) + ': pieces ' + this.tracks.map(function (t) { return t.next; }).join(' and '));
        this.pump();
    }

    jump(to: number, from: number, past?: boolean): void {
        if (this.stopped) {
            return;
        }
        // (before the pieces' lengths are known: the start goes there)
        if (this.startAt >= 0 || !this.tracks.every(function (t) { return t.pieceS > 0; })) {
            note('drm', 'jump to ' + to.toFixed(2) + ' once the lengths are known');
            this.startAt = to;
            this.past = !!past;
            return;
        }
        this.goTo(to, from, past ? 'past' : '');
    }

    seekTarget(): number {
        return this.landing ? this.landing.to : this.startAt;
    }

    /** The video's length while the TV is told a window's (engine.ts Engine.realLength; as dash.ts's) */
    realLength(): number {
        return this.window || this.length > 0 && durationOf(this.video) < this.length - 0.5 ? this.length : 0;
    }

    hold(s: number): void {
        this.most = s;
        this.pump();
    }

    stop(): void {
        this.stopped = true;
        clearInterval(this.timer);
        clearTimeout(this.seekTimer);
        for (var event in this.listeners) {
            this.video.removeEventListener(event, this.listeners[event]);
        }
        this.listeners = {};
        this.tracks.forEach(function (t) {
            if (t.xhr) {
                t.xhr.abort();
            }
        });
        this.tracks = [];
        this.early = null;
        releaseSessions(this.drm.id);
        keepPipeline(this.video, this.pipe);
    }

    letGo(): void {
        var self = this;
        this.tracks.forEach(function (t) { self.restart(t); });
    }

    wait(on: boolean, ask?: boolean): void {
        this.lineWait = on;
        if (on) {
            this.letGo();
        } else if (ask !== false) {
            this.pump();
        }
    }

    /** Every piece of both tracks asked for and appended: the end told to the TV, which plays out what it holds */
    private endIfDone(): void {
        var pipe = this.pipe;
        if (this.stopped || !pipe || pipe.source.readyState !== 'open') {
            return;
        }
        for (var i = 0; i < this.tracks.length; i++) {
            var t = this.tracks[i];
            if (!t.done || t.busy || t.waiting.length || !t.sb || t.sb.updating) {
                return;
            }
        }
        try {
            pipe.length = 0;
            pipe.source.endOfStream();
        } catch (e) {
            // tried again on the next tick
        }
    }

    /** Drops the track's request and what it fetched (a reply to it is dropped too) */
    private restart(t: Track): void {
        t.gen++;
        if (t.xhr) {
            t.xhr.abort();
            t.xhr = null;
        }
        t.busy = false;
        t.waiting = [];
        t.failures = 0;
    }

    private on(event: string, listener: (e: Event) => void): void {
        this.listeners[event] = listener;
        this.video.addEventListener(event, listener);
    }

    private kind(t: Track): string {
        return t === this.tracks[0] ? 'video' : 'audio';
    }

    /** Seconds buffered ahead of the playhead in the track (of a jump's place while it lands) */
    private ahead(t: Track): number {
        var now = this.now();
        return t.sb ? bufferedEnd(t.sb.buffered, now, 1) - now : 0;
    }

    /** Where the tracks are measured from: a jump's landing while it is under way, else the playhead */
    private now(): number {
        return this.landing ? this.landing.to : this.video.currentTime;
    }

    private holds(t: Track, at: number): boolean {
        return !!t.sb && bufferedEnd(t.sb.buffered, at, 0.001) > at + 0.5;
    }
}
