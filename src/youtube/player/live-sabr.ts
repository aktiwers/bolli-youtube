// A live stream's segments by SABR (api/sabr.ts), for the live engine (live-engine.ts) where the stream's formats come
// without addresses of their own: the signed-in TV client's (api/streams.ts sabrStreams), which plays a live stream
// where YouTube refuses the guest's request (its bot check on a home's address, an age check, members only).
// The engine asks as it asks a format's own address: one track's segment by its number, or the latest for the head's
// number. Here one request brings that segment of both tracks (the server sends the sound's with the picture's
// whatever tracks the request names), so the two tracks' asks for a number share one request: one request a segment,
// where the addresses take two.
// A segment that is made is asked by its place in the stream's own time, counted from the last segment the server
// told the time of (a stream's segments are as long as each other; where an answer brings another number than the
// one asked, its time is the new measure and the ask goes again). One to come is asked as what follows the segment
// before it, named as buffered: the server then holds the request until it is made (seen: ~5 s), as a format's own
// address does; an answer without it (the server's hold is over after ~7.5 s) is asked again until TIMEOUT_MS.
// An ad break's cue point (api/sabr.ts SabrAd) comes instead of the segments at its start: it is named from then on,
// and the ask that brought it goes again at once: the stream's own segments come, no ad.
// Android's own player asks the same way where it plays the stream (the shell's SabrLive.java, whose rules these are).
// Rejects as the engine's own fetch does: 403 (new streams wanted: the address expired, or the server asks for a
// reload, whose token the streams keep for the renewal), 'moved', 'network', 'abort'; and with a failure of SABR's own
// for the engine to pass on (sabrFailure).

import { fakedRequest } from '../core/fake-net.js';
import { base64Bytes, BufferedRange, SabrAd, SabrAnswer, sabrFault, SabrKept, SabrReader, sabrRequest, SABR_HEAD } from '../api/sabr.js';
import { Format, Sabr } from '../api/streams.js';
import { youtubePage } from '../api/youtube.js';
import { onLost, onNetwork } from './networks.js';
import { note } from './play-log.js';

/** A live segment's bytes and the head's number, as the engine takes them */
/** (other: fetched by the other track's ask, not timed by this one's) */
export type Got = { data: ArrayBuffer; head: number; other?: boolean };

/** A request on its way, as the engine holds it to let it go */
export interface Asked {
    abort(): void;
}

/** A request waits this long for its answer (ms): one for a segment to come is held by the server until it is made */
var TIMEOUT_MS = 30000;
/** An answer without the segment asked for is asked again at once this many times where it says why (another
 * address, an ad break's cue point, another segment's time); else, and after them, after the server's wait and at
 * least EMPTY_MS */
var AGAIN = 3;
var EMPTY_MS = 1000;
/** A segment asked by one track is kept for the other this far along the stream (ms): what the engine loads ahead
 * (live-engine.ts AHEAD_S) and a segment over, so after a quality change, the picture asked again from the playhead
 * while the sound is that far on, the picture's segments that came with the sound's are still there for it. Further
 * off is elsewhere in the stream (a jump): of no use any more */
var KEEP_MS = 20000;
/** The ad breaks named in a request at most: the latest (a break lasts a minute or two) */
var ADS = 8;
/** A request's tracks (enabledTrackTypesBitfield): both, the sound alone */
var BOTH = 0;
var SOUND = 1;

/** One request's segment of both tracks, by itag, and the head's number then */
interface Pair {
    head: number;
    data: { [itag: number]: ArrayBuffer };
}

/** A segment asked for both tracks: its key (number and formats), which track took it (0 picture, 1 sound), how many
 * of them still wait for it, and its request on its way (null: none) */
interface Joint {
    key: string;
    sq: number;
    done: Promise<Pair>;
    taken: boolean[];
    waiting: number;
    asked: Asked | null;
    gone: boolean;
}

/** A failure of SABR's own in what a segment's ask rejected with ('' none: the engine's own kinds): the server's
 * error, or its attestation wanted ('protection': only YouTube's player gets past it) */
export function sabrFailure(e: unknown): string {
    return typeof e === 'string' && (e === 'protection' || e.indexOf('sabr ') === 0) ? e : '';
}

export class SabrLive {
    private url: string;
    private config: Uint8Array;
    private kept = new SabrKept();
    private ads: SabrAd[] = [];
    private rn = 0;
    /** The segment the server last told the time of: its number and start (ms, the stream's own time); null: none yet */
    private known: { sq: number; ms: number } | null = null;
    private head = -1;
    private joints: Joint[] = [];

    /** segmentMs: a segment's length (the formats' targetDurationSec) */
    constructor(private sabr: Sabr, private segmentMs: number) {
        this.url = sabr.url;
        this.config = base64Bytes(sabr.config);
    }

    /** New streams for the same formats (the address expired): asked there from now on, as a playback of its own */
    renew(sabr: Sabr): void {
        this.sabr = sabr;
        this.url = sabr.url;
        this.config = base64Bytes(sabr.config);
        this.kept = new SabrKept();
    }

    /** Segment sq of the picture's format (video) or the sound's (audio; sound: which of them), or the sound's latest
     * (sq -1) for the head's number. started: given the request, to let it go; made: the segment exists (no data for a
     * while is then a stuck network) */
    segment(video: Format, audio: Format, sound: boolean, sq: number, started?: (asked: Asked) => void, made?: boolean): Promise<Got> {
        var self = this;
        if (sq < 0) {
            return this.request(video, audio, SOUND, SABR_HEAD, [], true, started).then(function (a) {
                if (!a.live || a.live.head <= 0) {
                    throw 'network';
                }
                return { data: new ArrayBuffer(0), head: a.live.head };
            });
        }
        var which = sound ? 1 : 0;
        var key = sq + ' ' + video.itag + ' ' + audio.itag;
        var joint = this.joints.filter(function (j) { return j.key === key && !j.taken[which]; })[0];
        var other = !!joint;
        if (!joint) {
            // (what was asked elsewhere in the stream and not taken by both tracks is of no use any more: a jump)
            var near = Math.ceil(KEEP_MS / this.segmentMs);
            this.joints = this.joints.filter(function (j) { return Math.abs(j.sq - sq) <= near; });
            var anew: Joint = { key: key, sq: sq, done: null as unknown as Promise<Pair>, taken: [], waiting: 0, asked: null, gone: false };
            anew.done = this.pair(video, audio, sq, !!made, anew);
            this.joints.push(anew);
            // (failed: asked anew by the next ask for it)
            anew.done.then(null, function () { self.drop(anew); });
            joint = anew;
        }
        var mine = joint;
        mine.taken[which] = true;
        mine.waiting++;
        if (mine.taken[0] && mine.taken[1]) {
            this.drop(mine);
        }
        var itag = sound ? audio.itag : video.itag;
        return new Promise<Got>(function (resolve, reject) {
            var left = false;
            if (started) {
                started({ abort: function () {
                    if (left) {
                        return;
                    }
                    left = true;
                    reject('abort');
                    // (the other track may still wait for it: let go once neither does)
                    if (--mine.waiting <= 0) {
                        mine.gone = true;
                        self.drop(mine);
                        if (mine.asked) {
                            mine.asked.abort();
                        }
                    }
                } });
            }
            mine.done.then(function (pair) {
                if (!left) {
                    left = true;
                    mine.waiting--;
                    resolve({ data: pair.data[itag], head: pair.head, other: other });
                }
            }, function (e) {
                if (!left) {
                    left = true;
                    mine.waiting--;
                    reject(e);
                }
            });
        });
    }

    private drop(joint: Joint): void {
        this.joints = this.joints.filter(function (j) { return j !== joint; });
    }

    /** Segment sq of both tracks: asked until an answer brings it (see the file's head) */
    private pair(video: Format, audio: Format, sq: number, made: boolean, joint: Joint): Promise<Pair> {
        var self = this;
        var began = Date.now();
        var quick = 0;
        var attempt = function (): Promise<Pair> {
            if (joint.gone) {
                return Promise.reject('abort');
            }
            // To come: what follows the segment before it. (the head's number is the server's latest answer's)
            var coming = self.head >= 0 && sq > self.head;
            var buffered = coming ? [self.has(video, sq - 1), self.has(audio, sq - 1)] : [];
            var at = self.timeOf(coming ? sq - 1 : sq) + self.segmentMs / 2;
            return self.request(video, audio, BOTH, at, buffered, made && !coming, function (asked) { joint.asked = asked; }).then(function (a) {
                joint.asked = null;
                var data: { [itag: number]: ArrayBuffer } = {};
                var other = false;
                a.segments.forEach(function (g) {
                    if (g.init) {
                        return;
                    }
                    if (g.num === sq) {
                        data[g.itag] = g.data.buffer as ArrayBuffer;
                    } else {
                        other = true;
                    }
                });
                if (data[video.itag] && data[audio.itag]) {
                    return { head: self.head, data: data };
                }
                var why = a.redirect ? 'another address' : a.ads.length ? 'an ad break\'s cue point' : other ? 'another segment came' : '';
                note('live sabr', 'segment ' + sq + ' did not come' + (why ? ': ' + why : coming ? ' yet' : ''));
                if (why && ++quick <= AGAIN) {
                    return attempt();
                }
                if (Date.now() - began >= TIMEOUT_MS) {
                    throw 'network';
                }
                return new Promise<Pair>(function (resolve) {
                    setTimeout(function () { resolve(attempt()); }, Math.max(a.backoffMs, EMPTY_MS));
                });
            });
        };
        return attempt();
    }

    /** Segment sq's start in the stream's own time (ms), counted from the last one the server told the time of */
    private timeOf(sq: number): number {
        var known = this.known;
        return known ? Math.max(0, known.ms + (sq - known.sq) * this.segmentMs) : 0;
    }

    /** Segment sq of f as one the request has */
    private has(f: Format, sq: number): BufferedRange {
        // (a Format is its own FormatId: itag, lmt, xtags)
        return { format: f, startMs: this.timeOf(sq), durationMs: this.segmentMs, firstSegment: sq, lastSegment: sq };
    }

    /** One request at playerMs (the stream's own time) for tracks, and what its answer tells beyond its segments taken
     * note of: the cookie and contexts to send back, the head, a segment's time, the ad breaks, another address */
    private request(video: Format, audio: Format, tracks: number, playerMs: number, buffered: BufferedRange[], made: boolean,
        started?: (asked: Asked) => void): Promise<SabrAnswer> {
        var self = this;
        return new Promise<SabrAnswer>(function (resolve, reject) {
            var gone = false;
            var xhr: XMLHttpRequest | null = null;
            if (started) {
                started({ abort: function () {
                    gone = true;
                    if (xhr) {
                        xhr.abort();
                    } else {
                        reject('abort');
                    }
                } });
            }
            // Sent from youtube.com's page, as its own player's (and sabr-engine.ts's)
            youtubePage().then(function (w) {
                if (gone) {
                    return;
                }
                var sent = self.kept.sent();
                var body = sabrRequest({
                    playerMs: playerMs,
                    tracks: tracks,
                    video: video,
                    audio: audio,
                    height: video.height,
                    audioTrack: audio.track || '',
                    drc: !!audio.drc,
                    initialized: [],
                    buffered: buffered,
                    config: self.config,
                    client: self.sabr.client,
                    cookie: self.kept.cookie,
                    contexts: sent.contexts,
                    unsent: sent.unsent,
                    ads: self.ads
                });
                // (the playback it is asked in: a renewal starts another)
                var playback = self.kept;
                var used = onNetwork(self.url) + '&rn=' + (++self.rn);
                var x = xhr = fakedRequest() || new (w as unknown as { XMLHttpRequest: typeof XMLHttpRequest }).XMLHttpRequest();
                x.open('POST', used, true);
                x.responseType = 'arraybuffer';
                x.timeout = TIMEOUT_MS;
                x.onload = function () {
                    // (asked before a renewal, whatever its status: its cookie, its address and its failures, a 403
                    // included, are the old playback's, the ask goes again in the new one)
                    if (playback !== self.kept) {
                        reject('network');
                        return;
                    }
                    if (x.status === 403) {
                        reject(403);
                        return;
                    }
                    if (x.status < 200 || x.status >= 300 || !x.response) {
                        reject(x.status || 'network');
                        return;
                    }
                    var reader = new SabrReader();
                    reader.push(new Uint8Array(x.response as ArrayBuffer));
                    var a = reader.answer;
                    self.take(a, video.itag);
                    // (new streams wanted as the engine's own fetch tells them: 403)
                    var fault = sabrFault(a, self.sabr);
                    if (fault) {
                        reject(fault === 'expired' ? 403 : fault);
                    } else {
                        resolve(a);
                    }
                };
                onLost(x, used, function () { reject('moved'); }, function () { reject('network'); }, made);
                x.ontimeout = function () { reject('network'); };
                x.onabort = function () { reject('abort'); };
                x.send(body);
            }, function () {
                reject('network');
            });
        });
    }

    /** What an answer tells beyond its segments */
    private take(a: SabrAnswer, picture: number): void {
        var self = this;
        this.kept.take(a);
        if (a.redirect) {
            this.url = a.redirect;
            this.sabr.url = a.redirect;
        }
        if (a.live && a.live.head > 0) {
            this.head = Math.max(this.head, a.live.head);
            this.known = { sq: a.live.head, ms: a.live.headMs };
        }
        a.segments.forEach(function (g) {
            if (g.init) {
                return;
            }
            // (the head the server names lags what it sends: a segment waited for comes with the head still told as
            // one or two before it, seen on the TV 2026-11-30; a segment that came is made)
            self.head = Math.max(self.head, g.num);
            // (a segment of the picture's: its start is the stream's time to the millisecond; the sound's lies a frame off)
            if (g.itag === picture || !self.known) {
                self.known = { sq: g.num, ms: g.startMs };
            }
        });
        if (a.adsOver.length) {
            this.ads = this.ads.filter(function (ad) { return a.adsOver.indexOf(ad.id) < 0; });
        }
        a.ads.forEach(function (ad) {
            if (!self.ads.some(function (one) { return one.id === ad.id; })) {
                note('live sabr', 'an ad break of ' + Math.round(ad.durationMs / 1000) + ' s: no ad asked for');
                self.ads.push(ad);
            }
        });
        if (this.ads.length > ADS) {
            this.ads = this.ads.slice(-ADS);
        }
    }
}
