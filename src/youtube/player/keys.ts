// The device's own key system for videos YouTube sends the account in copy-protected formats alone (api/streams.ts
// Drm, played by player/drm-engine.ts): Widevine through the standard interface, as YouTube's own TV app uses it. One
// MediaKeys for the app's run, put on the player's video once (the element keeps it from video to video); a key
// session for each piece of init data the media brings (picture and sound have their own), whose requests go to
// YouTube's licence service as the account (InnerTube player/get_drm_license, as YouTube's TV app asks it) and whose
// answers are handed back. Nothing is decrypted or kept by the app: the keys stay in the device's key system. No
// service certificate is set (on the 2017 LG setServerCertificate never settles): the key system asks for it itself,
// a 2-byte request the same service answers. A session can be made ahead from a format's init piece (initDataOf: a
// resting tile's start, drm-engine.ts prefetchDrm), so its licence is in before the picture asks for it; the start's
// 'encrypted' event then finds it by its init data. Sessions are closed once their video's engine has stopped (after
// LINGER_MS: the same video started again, a quality change or a retry, takes them back) or, made ahead and not
// taken, after AHEAD_MS: the key system holds few. On the 2017 LG a video's media on a fresh pipeline (another codec
// than the last: pipeline.ts) after one played with these keys never starts (seen 2026-12-01, with sessions made after
// it as well): such a start lets the pipeline go and puts a new MediaKeys on the video (freshKeys); sessions are kept
// by the MediaKeys they were made on. What fails is noted in the play log (the Error log shows it around the player's
// own line for the failure: 'protection', YouTube's player offered).

import { base64, base64Bytes } from '../api/sabr.js';
import { Drm } from '../api/streams.js';
import { innertube, newCpn } from '../api/youtube.js';
import { quiet } from '../core/problems.js';
import { isWebm, psshBoxes, webmKeyIds } from './containers.js';
import { note } from './play-log.js';
import { releasePipeline } from './pipeline.js';

var SYSTEM = 'com.widevine.alpha';
/** The formats the key system is asked to take: H.264 in MP4 and VP9 in WebM, AAC sound (what YouTube protects) */
var CONFIG = [{
    initDataTypes: ['cenc', 'webm'],
    videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.4d401e"' }, { contentType: 'video/webm; codecs="vp9"' }],
    audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }]
}];
/** A session made ahead and not taken is closed after this long (ms); one whose engine stopped, after LINGER_MS */
var AHEAD_MS = 60000;
var LINGER_MS = 20000;
/** Key statuses that end playback ('output-restricted': a display the content may not go to) */
var BAD = /^(internal-error|output-restricted|expired)$/;

var made: Promise<any> | null = null;
/** The MediaKeys on the player's video (null: none yet) */
var onVideo: any = null;

/** The app's MediaKeys (made at the first protected video, kept for the app's run); rejects where the device's key
 * system refuses */
export function mediaKeys(): Promise<any> {
    if (!made) {
        var asked = made = (navigator as any).requestMediaKeySystemAccess(SYSTEM, CONFIG).then(function (access: any) {
            return access.createMediaKeys();
        });
        asked.then(null, function () {
            if (made === asked) {
                made = null;
            }
        });
    }
    return made as Promise<any>;
}

/** The keys put on video (once: the element keeps them). An element whose kept pipeline does not take them has the
 * pipeline let go first (pipeline.ts releasePipeline: the engine then opens a fresh one) */
export function keysOn(video: HTMLVideoElement, keys: any): Promise<void> {
    var v = video as any;
    if (v.bolliKeys === keys) {
        return Promise.resolve();
    }
    var set = function (): Promise<void> {
        return v.setMediaKeys(keys).then(function () {
            v.bolliKeys = onVideo = keys;
        });
    };
    return set().then(null, function () {
        note('keys', 'not taken on the kept pipeline: a fresh one');
        releasePipeline(video);
        return set();
    });
}

/** Whether the player's video has had keys put on it: a start on a fresh pipeline then needs new ones (freshKeys) */
export function playedWithKeys(): boolean {
    return !!onVideo;
}

/** A new MediaKeys for a start on a fresh pipeline after one that played with keys (playedWithKeys): the pipeline let go
 * first (pipeline.ts releasePipeline: the video's keys can be replaced only without its media), the old keys' sessions
 * closed */
export function freshKeys(video: HTMLVideoElement): Promise<any> {
    releasePipeline(video);
    held.slice().forEach(drop);
    made = null;
    return mediaKeys();
}

/** A session made or making (held by its MediaKeys, its video's id and its init data) */
interface Held {
    keys: any;
    id: string;
    key: string;
    session: any;
    ready: Promise<void>;
    /** Told of a key status that ends playback (the engine playing it: onFail) */
    failed: ((why: string) => void) | null;
    /** Closes it later (ms timer; 0: in use), and whether it was made ahead and not taken yet */
    timer: number;
    ahead: boolean;
}
var held: Held[] = [];

/** A licence (or the service certificate the key system asked for) for message, from YouTube's licence service as the
 * account; rejects 'protection' where it refuses. Android's own player asks by it too (android/native.ts: its key
 * system's requests handed to the page) */
export function licence(drm: Drm, sessionId: string, message: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
    return (innertube('player/get_drm_license', {
        drmSystem: 'DRM_SYSTEM_WIDEVINE',
        videoId: drm.id,
        cpn: drm.cpn,
        sessionId: sessionId,
        licenseRequest: base64(new Uint8Array(message)),
        drmParams: drm.params,
        drmVideoFeature: 'DRM_VIDEO_FEATURE_SDR'
    }) as Promise<any>).then(function (reply) {
        if (!reply || reply.status !== 'LICENSE_STATUS_OK' || !reply.license) {
            note('keys', drm.id + ': YouTube\'s licence service refused, status ' + (reply && reply.status || 'none'));
            throw 'protection';
        }
        return base64Bytes(reply.license);
    });
}

/** The session for init data (type 'cenc' or 'webm') of drm's video: one held already, else one made now (ahead: for
 * a start to come). Resolves once its licence is in; rejects 'protection' (the key system or the licence service).
 * failed: told of a key status that ends playback */
export function keySession(keys: any, drm: Drm, type: string, data: Uint8Array, failed: ((why: string) => void) | null, ahead?: boolean): Promise<void> {
    var key = type + ':' + base64(data);
    var had = held.filter(function (h) { return h.keys === keys && h.id === drm.id && h.key === key; })[0];
    if (had) {
        if (!ahead) {
            clearTimeout(had.timer);
            had.timer = 0;
            had.ahead = false;
            had.failed = failed;
        }
        return had.ready;
    }
    var session = keys.createSession();
    var sessionId = newCpn();
    var h: Held = { keys: keys, id: drm.id, key: key, session: session, ready: Promise.resolve(), failed: failed, timer: 0, ahead: !!ahead };
    var started = Date.now();
    h.ready = new Promise<void>(function (ok, fail) {
        session.addEventListener('message', function (m: any) {
            licence(drm, sessionId, m.message).then(function (bytes) {
                return session.update(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
            }).then(function () {
                // (the certificate's answer first, then the licence's: settled once a licence is in)
                if (m.message.byteLength > 16) {
                    note('keys', drm.id + ' ' + type + ': licence in after ' + (Date.now() - started) + ' ms' + (ahead ? ' (ahead)' : ''));
                    ok();
                }
            }, function (e: unknown) {
                fail('protection');
                drop(h);
                if (e !== 'protection') {
                    note('keys', drm.id + ': the key system took no licence' + (ahead ? ' (ahead)' : '') + ': ' + String(e && (e as Error).name || e));
                }
            });
        });
        session.addEventListener('keystatuseschange', function () {
            var bad = '';
            try {
                session.keyStatuses.forEach(function (status: string) {
                    if (BAD.test(status)) {
                        bad = status;
                    }
                });
            } catch (e) {
                // (a key system without the statuses: its failures come as the video's error)
                return;
            }
            if (bad && h.failed) {
                note('keys', drm.id + ': the key system says ' + bad);
                h.failed(bad === 'expired' ? 'expired' : 'protection');
            }
        });
        session.generateRequest(type, data).then(null, function (e: unknown) {
            fail('protection');
            drop(h);
            note('keys', drm.id + ': the key system made no request' + (ahead ? ' (ahead)' : '') + ': ' + String(e && (e as Error).name || e));
        });
    });
    held.push(h);
    if (ahead) {
        h.timer = setTimeout(function () { drop(h); }, AHEAD_MS) as unknown as number;
    }
    return h.ready;
}

/** Video id's sessions made ahead and not taken, closed now (its start fetched ahead was dropped: drm-engine.ts) */
export function closeAhead(id: string): void {
    held.filter(function (h) { return h.id === id && h.ahead; }).forEach(drop);
}

/** Video id's sessions let go of (its engine stopped): closed after LINGER_MS unless a start takes them back */
export function releaseSessions(id: string): void {
    held.forEach(function (h) {
        if (h.id === id && !h.timer) {
            h.failed = null;
            h.timer = setTimeout(function () { drop(h); }, LINGER_MS) as unknown as number;
        }
    });
}

function drop(h: Held): void {
    clearTimeout(h.timer);
    held = held.filter(function (one) { return one !== h; });
    try {
        h.session.close().then(null, quiet('drm', 'a key session was not closed', 'info'));
    } catch (e) {
        // (closed already)
        return;
    }
}

/** The init data a format's init piece brings, as the key system's 'encrypted' event gives it: an MP4's every pssh box
 * in its moov, together ('cenc'); a WebM's key ids, each ('webm') */
export function initDataOf(init: Uint8Array): { type: string; data: Uint8Array }[] {
    if (isWebm(init)) {
        return webmKeyIds(init).map(function (id) { return { type: 'webm', data: id }; });
    }
    var pssh = psshBoxes(init);
    return pssh ? [{ type: 'cenc', data: pssh }] : [];
}
