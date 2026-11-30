// A video's streams for the own player (player/own-player.ts), fetched with
// YouTube's VISIONOS client (as yt-dlp and NewPipe use it): every format has
// a plain URL, with no SABR and no player script needed. Requests carry no
// youtube.com cookies, so they are made as a guest and add nothing to the
// account's history. A guest needs a visitor id (else "Sign in to confirm
// you're not a bot"), taken from youtube.com's sw.js_data and kept a week; a
// bot check is retried once with a new one. Formats kept: H.264/MP4 up to
// 1080p60, VP9/WebM up to 2160p60 (4K60 plays without dropped frames on the
// TV) and per audio track (original, dubs) every sound the device plays (AAC,
// Opus, signed in also the surround ones; stable volume), each with its
// init and index byte ranges. Captions are YouTube's timed text as WebVTT,
// with YouTube translations for the Settings languages. Videos a guest may
// not watch (age check, members only) are fetched as the account
// (sabrStreams: the signed-in TV client, formats via SABR only:
// player/sabr-engine.ts); playableStreams tries that first if Settings say so.

import { fakedStreams } from '../core/fake-net.js';
import { ABORTED, abortSent, getText, HttpError } from '../core/http.js';
import { language, tr } from '../core/i18n.js';
import { android, AndroidShell, nativeLayer } from '../core/platform.js';
import { forget, load, save } from '../core/store.js';
import { Ended, paramBytes, text } from './feed.js';
import { languageOrder, subtitleLanguages, trackName } from './languages.js';
import { prefs } from './prefs.js';
import { forgetScript, playerScript, playerSts, scriptAtHand } from './player-script.js';
import { SabrClient } from './sabr.js';
import { pace, pacedVideos } from '../player/pace.js';
import { forgetOnesie, onesie, prepareOnesie } from './onesie.js';
import { freshSignIn, innertubeViaText, lastAccount, newCpn, noAnswer, objectAt, postYouTubeJson, restartPage, tvClient, youtubeLanguage } from './youtube.js';

var PLAYER = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
var VISITOR = 'https://www.youtube.com/sw.js_data';
var VISITOR_KEY = 'youtube.visitor';
var VISITOR_DAYS = 7;
var CLIENT = {
    clientName: 'VISIONOS',
    clientVersion: '1.02',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    osName: 'visionOS',
    osVersion: '26.5.23O471',
    hl: 'en',
    timeZone: 'UTC',
    utcOffsetMinutes: 0
};
/** VISIONOS's number (X-YouTube-Client-Name) */
var CLIENT_NAME = '101';
/** The name a video's guest /player requests are sent under (before its id), by which they can be aborted (askAnew) */
var ASKED = 'streams ';
/** Order of subtitle kinds within a language */
var KINDS = ['own', 'asr', 'translated'];

export interface Range {
    start: number;
    end: number;
}

export interface Format {
    itag: number;
    url: string;
    /** For Media Source: 'video/mp4; codecs="avc1.64002A"'; an HDR format's with its range after it as TVs' Media
     * Sources name it ('video/webm; codecs="vp9.2"; eotf=smpte2084': eotfOf), so every comparison of kinds (kindOf)
     * tells HDR from SDR, and HDR10 from HLG */
    mime: string;
    width: number;
    height: number;
    fps: number;
    /** Average bits per second */
    bitrate: number;
    /** File size (bytes) and duration (s) */
    length: number;
    duration: number;
    init: Range;
    index: Range;
    /** Last-modified version and tags (dub language, stable volume): SABR identifies a format by them */
    lmt: string;
    xtags: string;
    /** Audio: the dub's id ('' the original), whether it has stable volume or is YouTube's Voice boost copy (speech
     * lifted over the rest), and its channels (6: 5.1) */
    track?: string;
    drc?: boolean;
    boost?: boolean;
    channels?: number;
    /** Video: one of YouTube's "Super resolution" copies (upscaledOf), and its higher-bitrate copy for Premium accounts
     * ("1080p Premium") */
    upscaled?: boolean;
    premium?: boolean;
}

/** A track's formats in one sound (soundOf): the best, its stable-volume copy and its Voice boost copy (null: none) */
export interface SoundFormats {
    format: Format;
    stable: Format | null;
    boost: Format | null;
}

export interface Caption {
    url: string;
    language: string;
    /** Display name: "English (auto-generated)", "Danish (auto-translated)" */
    name: string;
    /** Uploaded, speech recognition, or translated by YouTube from another track */
    kind: 'own' | 'asr' | 'translated';
    /** A translation's source track (shown instead while YouTube refuses translations) */
    source?: Caption;
}

/** A video's audio in one language (the original or a dub) */
export interface AudioTrack {
    /** YouTube's id ("en.4"; '' when there is only the original) */
    id: string;
    /** Display name ("French", "English (original)") */
    name: string;
    /** The original audio (not a dub) */
    original: boolean;
    format: Format;
    /** The stable-volume version (null: none) */
    stable: Format | null;
    /** With Dolby as format: the track's best stereo AAC (null: none) */
    stereo?: Format | null;
    /** Its formats by sound, every one the video has and the device plays: what plays is picked from these (audioOf;
     * format, stable and stereo above are Auto's) */
    sounds: { [sound: string]: SoundFormats };
}

export interface Streams {
    title: string;
    channel: string;
    description: string;
    /** A song's art track (musicTrack, told once: Auto asks every second) */
    song?: boolean;
    /** Highest first */
    videos: Format[];
    /** Original audio first */
    audios: AudioTrack[];
    /** Uploaded and auto-generated subtitles as YouTube lists them (captionList adds translations) */
    captions: Caption[];
    /** Translation source and target languages (null: none) */
    translations: Translations | null;
    /** SABR source of the formats (null: each format has its own URL) */
    sabr: Sabr | null;
    /** Every video format the device plays, whatever Settings keep of them (HDR formats, YouTube's upscaled copies),
     * ordered as videos: videos is what the settings keep of these (chosen), made again when they change (reread) with
     * nothing asked: a switch of HDR or Super resolution, in the player or in Settings, costs no request */
    every: Format[];
    /** The settings videos was made under (readUnder): under other choices (another account's, a setting changed)
     * it is made again from every (reread) */
    under: string;
    /** The list is short of what the video has for this device: the video has a size above all the list has for the
     * device, in formats the device does not play, and the device plays that size in some codec (YouTube gives some
     * viewers, for some videos, a list with AV1 alone above 1080p and H.264 below: a TV without AV1 then plays a 4K
     * video in HDR at 1080p in SDR; seen 2026-11-24, as a guest for two of eleven videos, the account's list of the
     * same videos whole). The other method's list may have it in a codec it does play: playableStreams asks (shortOf,
     * fuller) */
    short: boolean;
    /** The video has formats in HDR that this device plays (and that may still play in this run: playableHdr), and
     * upscaled copies ("Super resolution"), kept or not: the player offers a switch for each only where there is
     * something to switch */
    hasHdr: boolean;
    hasUpscaled: boolean;
    /** The other method failed for this video (playableStreams): no point retrying it */
    only?: boolean;
    /** YouTube's paid promotion notice and how long to show it at the start (ms) */
    paid?: { text: string; ms: number };
    /** The seek preview's frames (null: none, as for a live stream) */
    storyboard: Storyboard | null;
    /** A live stream (null: a video): its formats come as numbered segments (player/live-engine.ts) */
    live: Live | null;
}

/** A live stream's segments: about this long each (s), and how far back they reach (s). over: the stream has ended
 * and YouTube still serves it as it was live, for the minutes until it has made a video of it: its head stands, and
 * it plays from its window's start to its head as a video does */
export interface Live {
    segment: number;
    dvr: number;
    over?: boolean;
}

/** A storyboard level: sheets of w x h frames, cols x rows a sheet, one frame every interval ms */
export interface Storyboard {
    /** A sheet's address, with $L for the level and $N for the sheet's name */
    base: string;
    level: number;
    w: number;
    h: number;
    count: number;
    cols: number;
    rows: number;
    interval: number;
    /** The sheet's name, $M for its number ("M$M") */
    name: string;
    /** A blurrier level whose sheets each cover much more of the video (one comes quickly for a far jump: its frame
     * shows while the sharp sheet loads); only on the sharpest level */
    coarse?: Storyboard;
    sigh: string;
}

/** Translatable subtitles: from (source track URL), to (target languages), and heard (the language of the default
 * audio's auto-generated track, '' none) */
export interface Translations {
    from: string;
    to: { code: string; name: string }[];
    heard: string;
}

/** Where and how to request a video's SABR streams */
export interface Sabr {
    /** The streaming URL (with its n parameter transformed) */
    url: string;
    /** /player's videoPlaybackUstreamerConfig */
    config: string;
    client: SabrClient;
    /** The token SABR's server gave with a reload request: the renewal's /player request sends it, else the server goes
     * on asking for a reload and sends no media */
    reloadToken?: string;
}

/** Why there are no streams: YouTube's reason, or what failed */
export interface NoStreams {
    status: string;
    reason: string;
    /** Both ways refused: the first way's own reason (reason has the other's after it, for the play log) */
    first?: string;
    /** The video's length (s) when YouTube tells it anyway (an age check) */
    length?: number;
    /** The TV client, asked as YouTube's player asks (signed in, or as a guest where there is no account), got only an
     * error message (no offer, no way on, not a bot check). Not members-only: refused here even signed in (other apps'
     * own players alike), YouTube's player may still play it for a member, and is asked */
    asYouTube?: boolean;
    /** Both ways failed alike and the TV client's answer was asYouTube: YouTube's player gets the same */
    refused?: boolean;
    /** A live stream that has ended, as YouTube still describes it */
    ended?: Ended;
    /** Both ways failed, at least one of them not by YouTube's word on the video but by its request (streamsFailure):
     * what that failed by, the one most worth asking again first ('no answer', 'http', 'refused') */
    failed?: string;
}

/** The visitor id: the stored one while recent (unless fresh), else a new one */
function visitor(fresh: boolean): Promise<string> {
    var stored = load<{ id: string; at: number }>(VISITOR_KEY);
    if (!fresh && stored && stored.id && Date.now() - stored.at < VISITOR_DAYS * 24 * 3600 * 1000) {
        return Promise.resolve(stored.id);
    }
    // (asked once for starts and preloads at the same time)
    if (!visiting) {
        var asked = visiting = getText(VISITOR).then(function (text) {
            var id = (/"(Cg[A-Za-z0-9_%-]{20,})"/.exec(text) || [])[1];
            if (!id) {
                throw { status: 'NO_VISITOR', reason: 'YouTube gave no visitor id' } as NoStreams;
            }
            save(VISITOR_KEY, { id: id, at: Date.now() });
            return id;
        });
        var done = function (): void {
            if (visiting === asked) {
                visiting = null;
            }
        };
        asked.then(done, done);
    }
    return visiting;
}
var visiting: Promise<string> | null = null;

/** Recently fetched streams (preloaded, or reopened), cached for KEEP_MS. Their URLs last ~6 h; expired ones are
 * fetched again (own-player.ts failed). */
var KEEP_MS = 60 * 60 * 1000;
var KEEP_COUNT = 12;
/** Streams come well within a second (a cold SABR start, its player script first: ~4 s). A request still on its way
 * after this long has likely hung (a connection gone dead lets it wait out its time limits, a minute and more along
 * both methods): it is shared with later callers only this long, and patient asks again then, then after twice as
 * long each time, AGAIN times (asks at 0, 3, 9 and 21 s; counted, not timed: the TV's clock can jump) */
var STUCK_MS = 3000;
var AGAIN = 3;
/** A SABR start from cold first fetches and runs YouTube's player script (~4 s): its requests count as hung only after
 * this long */
var SABR_STUCK_MS = 8000;
/** The line having just answered again (askAnew), a request counts as hung after this long at most, whatever its
 * method (it is asked on a line that answers, the player script at hand; but a connection the browser kept from before
 * the loss can hang it): the next one goes out then. A second word of the line's return within it is the same
 * return: the request it brought has that long */
var BACK_STUCK_MS = 5000;
/** How long a /player reply's tracking URLs stay usable, and how many videos' are kept */
var TRACKING_MS = 10 * 60 * 1000;
var TRACKING_MAX = 4;
/** at: when it was asked, or answered once done */
var kept: { id: string; sabr: boolean; at: number; streams: Promise<Streams>; got: Streams | null }[] = [];

/** A video's streams as a guest (cached for KEEP_MS; fresh: asked anew, past the cache); rejects with NoStreams */
export function streams(id: string, fresh?: boolean): Promise<Streams> {
    // (while the bot check is known, the ask that finds out whether it still holds is one request, with a new
    // visitor id at once: not the refusal first and then that)
    return keep(id, false, function () { return ask(id, !!botKnown()); }, fresh);
}

/** A video's streams as the account (askSigned; cached like streams; reloadToken: a reload's); rejects with NoStreams */
export function sabrStreams(id: string, reloadToken?: string, fresh?: boolean): Promise<Streams> {
    return keep(id, true, function () { return askSigned(id, reloadToken || ''); }, fresh);
}

/** A video's streams by one method: the account's (sabr; token: a reload's, if any), else a guest's */
export function streamsBy(id: string, sabr: boolean, token: string, fresh?: boolean): Promise<Streams> {
    return sabr ? sabrStreams(id, token, fresh) : streams(id, fresh);
}

/** The guest path worked lately where SABR failed for reasons not the video's own: it goes first until this time,
 * then the Settings choice again (0: nothing learned). A refusal by the bot check ends it (botRefusedNow) */
var learnedUntil = 0;
var LEARNED_MS = 30 * 60 * 1000;
/** SABR first for every video after YouTube's bot check refused the guest path (which it does for every video alike
 * while it lasts: a start would pay two refused requests first), until the guest path is asked again this much later.
 * With Settings › Streams by SABR off, SABR is for what the guest path cannot play, its starts being the slower: a start
 * that finds the check still on pays the refusal once (~0.3 s; one request while the check is known: streams), one that
 * finds it gone plays as a guest at most this long after (at once after the TV's address changed: addressSeen). That
 * long after a first refusal; twice as long after each refusal that follows one with no guest's
 * streams between them, BOT_MOST_MS at most: the check lasts days once it is on (a home's address, from 2026-11-27
 * on: every 10 minutes and at each start of the app it was asked and refused again, two requests each time that
 * tell YouTube of a client that does not take its no) */
var BOT_MS = 10 * 60 * 1000;
var BOT_MOST_MS = 60 * 60 * 1000;
/** The bot check as the guest path last met it: when it refused, for how long SABR goes first after that (0: the
 * guest path is asked at the next start), and the addresses it refused at (from: each as a number made of it, the
 * last FROM of them; none in a state kept before 2026-11-30). null: not known to be on; undefined: not read yet. Kept,
 * as the TV's own (the check is its address's, whoever watches): a start of the app under it goes by SABR at once, and
 * its wait goes on growing */
var BOT_KEY = 'youtube.botCheck';
var FROM = 4;
interface BotCheck {
    at: number;
    wait: number;
    from?: number[];
}
var bot: BotCheck | null | undefined;
/** The address YouTube sees this TV at, as the last signed-in reply's stream URL named it (addressOf; 0: none yet) */
var address = 0;

function botKnown(): BotCheck | null {
    if (bot === undefined) {
        var kept = load<BotCheck>(BOT_KEY);
        bot = kept && kept.at > 0 && kept.wait >= 0 ? kept : null;
    }
    return bot;
}

/** The address a stream URL was made for (its ip parameter: the one YouTube saw the request come from), as a number
 * made of it (the address itself is not kept); an IPv6 one by its network alone (its first four groups: the rest
 * changes by itself, day by day); 0: the URL names none */
export function addressOf(url: string): number {
    var ip = decodeURIComponent((/[?&]ip=([^&]*)/.exec(url) || [])[1] || '');
    if (ip.indexOf(':') >= 0) {
        ip = ip.split(':').slice(0, 4).join(':');
    }
    var n = 0;
    for (var i = 0; i < ip.length; i++) {
        n = (n * 31 + ip.charCodeAt(i)) % 2147483647;
    }
    return ip ? n + 1 : 0;
}

/** A signed-in reply's stream URL came: the address it names is this TV's now. Under a bot check known from other
 * addresses alone (the router started anew, another network), the check may not hold here: its wait is over, so the
 * next start asks the guest path (one request), and is back on it at once where it answers. An address the check
 * already refused at brings nothing (a line with two addresses, IPv4 and IPv6, goes between them) */
export function addressSeen(url: string): void {
    var now = addressOf(url);
    var b = botKnown();
    if (!now || now === address) {
        return;
    }
    address = now;
    if (b && b.wait && b.from && b.from.length && b.from.indexOf(now) < 0) {
        bot = { at: b.at, wait: 0, from: b.from };
        save(BOT_KEY, bot);
    }
}

/** Whether the bot check is known to refuse the guest path now: it refused, and its wait is not over (a clock set
 * back since: not known). While it is, nothing asks the guest path: a start, a tile's rest (firstStreams), a tile's
 * length (views/tiles.ts) */
export function botOn(): boolean {
    var b = botKnown();
    var since = b ? Date.now() - b.at : -1;
    return !!b && since >= 0 && since < b.wait;
}

/** The bot check refused the guest path: SABR first from now, for BOT_MS, or twice the wait before where it was
 * known (at another address than before it begins anew: wait 0, addressSeen). Within a wait it changes nothing (one
 * refusal is told twice: by the request that met it, and by the start SABR then played) */
function botRefusedNow(): void {
    // (newer than the guest path having worked where SABR failed: that went first for a while, each start and each
    // tile's rest then paying this refusal before SABR's streams)
    learnedUntil = 0;
    var before = botKnown();
    if (botOn()) {
        return;
    }
    var from = (before && before.from || []).filter(function (a) { return a !== address; });
    bot = { at: Date.now(), wait: before && before.wait ? Math.min(BOT_MOST_MS, before.wait * 2) : BOT_MS, from: (address ? from.concat([address]) : from).slice(-FROM) };
    save(BOT_KEY, bot);
}

/** The guest path's streams came, or SABR going first for the check failed: it is no reason for SABR first any more */
export function botGone(): void {
    if (botKnown()) {
        bot = null;
        forget(BOT_KEY);
    }
}

/** Videos the guest path refused for a reason of their own (an age check, members only) and SABR played, and when:
 * SABR goes first for them for LEARNED_MS (each of their starts and preloads paid the refusal first) */
var signedInOnly: { [id: string]: number } = {};

/** Whether SABR goes first now (for video id, if given): for a video only SABR played lately, else the method that
 * worked lately, else sabrFirst (Settings) */
export function sabrFirstNow(sabrFirst: boolean, id?: string): boolean {
    if (id && signedInOnlyNow(id)) {
        return true;
    }
    return Date.now() < learnedUntil ? false : botOn() || sabrFirst;
}

/** Whether a live stream that SABR's streams came for first (s, by sabr) is asked of the guest path too, its streams
 * the ones to play where they come: the guest's own addresses are what a start is fetched ahead of (nothing is fetched
 * ahead of the account's: player/live-sabr.ts) and what has played live streams all along, and SABR going first is
 * Settings' or a sound's choice, made for videos. Not while the bot check is known to refuse the guest path (learned
 * by it: every start would pay the refusals) */
export function guestLiveToo(s: Streams, sabr: boolean): boolean {
    return sabr && !!s.live && !botOn();
}

/** Whether only SABR played video id lately (the guest path refused it for a reason of its own) */
function signedInOnlyNow(id: string): boolean {
    var at = signedInOnly[id];
    return !!at && Date.now() - at < LEARNED_MS;
}

/** The method (sabr or as a guest) played where the other failed (why: the other's reason, if known; none: the
 * player's ladder switched methods for a start that did not move). SABR goes first for every video only after the bot
 * check (botRefused: for BOT_MS, longer after each refusal in a row, kept over a start of the app), and for one video
 * (id) only after a refusal about that video (an age check, members only: it is then played by SABR alone); any other failure of the guest path, or a ladder's switch to SABR, teaches nothing: the
 * next start asks as a guest again. The guest path goes first for a while after SABR failed for a reason not the
 * video's own */
export function learnMethod(sabr: boolean, why?: NoStreams, id?: string): void {
    var now = Date.now();
    var video = !!why && aboutTheVideo(why);
    if (sabr && !!why && botRefused(why)) {
        botRefusedNow();
    } else if (!sabr && !video) {
        learnedUntil = now + LEARNED_MS;
    } else if (sabr && id && video) {
        for (var other in signedInOnly) {
            if (now - signedInOnly[other] >= LEARNED_MS) {
                delete signedInOnly[other];
            }
        }
        signedInOnly[id] = now;
    }
}

/** A failure that is about the video, not the method: an age check, members only, private, paid, region, no SABR
 * stream (the reply names none), removed (not the player script failing for SABR: SABR_SCRIPT) */
export function aboutTheVideo(e: NoStreams): boolean {
    return e.status === 'NO_SABR' || noneCanPlay(e) || /\b(age|members?|private|premium|purchase|rent(al|ed)?|country)\b/i.test(e.reason || '');
}

/** A refusal only YouTube's player may get past: paid (bought, rented, Premium) or members-only, by YouTube's reason
 * (the first way's, else the one for the log). Offered to the viewer, never handed over (own-player.ts giveUp) */
export function onlyYouTubePlays(e: NoStreams): boolean {
    return /\b(members?|premium|purchase[sd]?|payment|rent(al|ed)?|paid)\b/i.test(e.first || e.reason || '');
}

/** Removed, or a live stream not live yet: no method plays it, nor YouTube's player */
export function noneCanPlay(e: NoStreams): boolean {
    return e.status === 'ERROR' || e.status === 'LIVE_STREAM_OFFLINE';
}

/** Why YouTube refused a video (e), as its player says it in the app's language: the requests ask in English (their
 * reasons are read here), so in another language the guest's is asked once more in it; '' where that one was not
 * refused alike or did not answer */
export function reasonInLanguage(id: string, e: NoStreams): Promise<string> {
    if (inEnglish()) {
        // (both ways refused: the first's own, not the other's after it)
        return Promise.resolve(e.first || e.reason || '');
    }
    return visitor(false).then(function (visitorId) {
        return askPlayer(id, visitorId, youtubeLanguage());
    }).then(function (reply) {
        var playable = reply && reply.playabilityStatus || {};
        return playable.status === e.status && playable.reason || '';
    }, function () {
        return '';
    });
}

/** The streams asked ahead of a start, and for a tile's preview: as a guest (age-restricted videos are not prepared:
 * SABR needs YouTube's player script), or SABR first where a start would ask so (signedInFirst), or for a video only
 * SABR played lately (sabrFirstNow) */
export function firstStreams(id: string): Promise<Streams> {
    // (a guest's list short of what the video has: the other method's asked now, ahead of the start, not at OK)
    return sabrFirstNow(signedInFirst(), id) ? playableStreams(id, true) : streams(id).then(function (s) { return shortOf(s) ? playableStreams(id, false) : s; }, function (e: NoStreams) {
        // (refused by the bot check, known: the streams a start would ask for now, SABR's)
        if (botRefused(e) && botOn()) {
            return playableStreams(id, true);
        }
        throw e;
    });
}

/** A video's streams for the own player: as a guest, else via SABR (age check, members only); sabrFirst reverses
 * the order, as does the method that worked lately (sabrFirstNow). If both fail, rejects with the first reason (and the
 * other's), or the TV client's where both were refused alike (refused). With asking (a viewer waiting), each method's
 * request is asked again if it hangs (patient), and the other method asked only while asking says they are still
 * wanted (asking(sabr, again): the method about to be asked, and whether as a hanging request's ask again). */
export function playableStreams(id: string, sabrFirst: boolean, asking?: Asking): Promise<Streams> {
    var sabr = sabrFirstNow(sabrFirst, id);
    // (a video only SABR plays is marked so as when the guest path refused it: the player does not switch to that path)
    var signedIn = sabr && signedInOnlyNow(id);
    var by = function (viaSabr: boolean): Promise<Streams> {
        var ask = function (fresh: boolean): Promise<Streams> { return streamsBy(id, viaSabr, '', fresh); };
        return asking ? patient(ask, function () { return asking(viaSabr, true); }, stuckFor(viaSabr)) : ask(false);
    };
    return by(sabr).then(function (s) {
        if (signedIn) {
            return onlyBy(s);
        }
        // A live stream by SABR first: the guest's where YouTube gives it (guestLiveToo: as before SABR played one,
        // when it answered "no SABR stream" and the guest path was asked), the account's kept for where it is
        // refused, which is learned as any refusal of the guest path; not once the viewer has gone
        if (guestLiveToo(s, sabr) && !(asking && !asking(false, false))) {
            return by(false).then(null, function (e: NoStreams) {
                learnMethod(true, e, id);
                return onlyBy(s);
            });
        }
        // Short of what the video has for this device (Streams.short): the other method's list, taken where it has
        // a higher format the device plays (one request more, for such a video alone; not once the viewer has gone)
        // (nor a guest's list while the bot check is known to refuse it: a request for a refusal)
        if (!shortOf(s) || asking && !asking(!sabr, false) || sabr && botOn()) {
            return s;
        }
        return orFuller(s, function () { return sabr ? streams(id) : sabrStreams(id); });
    }, function (e: NoStreams) {
        // Removed, an upcoming live stream, or no network: the other method cannot play it either; nor is it asked once
        // the viewer has gone, or for a request let go (askAnew)
        if (noneCanPlay(e) || noAnswer(e) || letGo(e) || asking && !asking(!sabr, false)) {
            throw e;
        }
        // (SABR, first for the bot check, failed for a reason not the video's: nobody signed in any more, its script:
        // the starts after this one go by Settings again, not each by a SABR request that fails)
        if (sabr && !aboutTheVideo(e)) {
            botGone();
        }
        return by(!sabr).then(function (s) {
            learnMethod(!sabr, e, id);
            return onlyBy(s);
        }, function (other: NoStreams) {
            // Refused alike, as YouTube's player would be: the TV client's reason, as that player shows it (with the
            // guest's details of an ended live stream)
            var tv = sabr ? e : other;
            var guest = sabr ? other : e;
            if (tv.asYouTube && guest.status === tv.status) {
                throw { status: tv.status, reason: tv.reason, refused: true, ended: guest.ended } as NoStreams;
            }
            var by = [streamsFailure(e), streamsFailure(other)];
            // (SABR having no stream for a live one says nothing of the video: the other way's reason leads, as
            // members-only, which YouTube's player is offered for, and as the viewer is told)
            var lead = e.status === 'NO_SABR' && other.reason ? other : e;
            throw { status: lead.status, first: lead.reason, reason: e.reason + (other.reason ? ' (' + (sabr ? 'as a guest' : 'SABR') + ': ' + other.reason + ')' : ''),
                failed: ['no answer', 'http', 'refused'].filter(function (one) { return by.indexOf(one) >= 0; })[0] } as NoStreams;
        });
    });
}

/** s, or the other method's list (ask) where that has more for the device (fuller): asked once, not patiently, and
 * waited for FULLER_MS at most. The list in hand plays where the other does not come in that time, fails, or cannot
 * even be asked */
export function orFuller(s: Streams, ask: () => Promise<Streams>): Promise<Streams> {
    return new Promise<Streams>(function (resolve) {
        var timer = setTimeout(function () { resolve(s); }, FULLER_MS);
        var no = function (): void {
            clearTimeout(timer);
            resolve(s);
        };
        try {
            ask().then(function (o) {
                clearTimeout(timer);
                resolve(fuller(s, o));
            }, no);
        } catch (e) {
            no();
        }
    });
}

/** The highest format of s the device plays, whatever Settings keep (lines; 0 none) */
function top(s: Streams): number {
    return s.every.length ? s.every[0].height : 0;
}

/** How long a start waits for the other method's list where the first is short (ms): the first plays if it does not
 * come (a kept one comes at once; one asked ahead, with the tile's streams, is kept by the time of OK) */
var FULLER_MS = 1500;

/** Whether the other method's list is worth asking for: s is short of what the video has for this device, and what
 * it has is below the most Settings › Quality play (Auto: 4K). A guest's short list only while YouTube's player
 * script is at hand (the signed-in method needs it: asked cold, while browsing or at a start, it would fetch and
 * start the script for a list that then comes too late; it is at hand from a session's first video on, which asks
 * the signed-in streams for its sound: the player's soundAhead) */
export function shortOf(s: Streams): boolean {
    return s.short && top(s) < (prefs().quality || AUTO_LINES) && (!!s.sabr || scriptAtHand());
}

/** s, or other (the other method's streams of the same video) where that has a higher format the device plays */
export function fuller(s: Streams, other: Streams): Streams {
    return top(other) > top(s) ? other : s;
}

/** A copy of s marked as playable by its method only (the kept one serves later plays, which try the first method
 * again) */
function onlyBy(s: Streams): Streams {
    var only = {} as Streams;
    for (var name in s) {
        (only as any)[name] = (s as any)[name];
    }
    only.only = true;
    return only;
}

/** A video's streams kept by this method at now: answered within KEEP_MS, or on their way for less than stuck */
function keptOf(id: string, sabr: boolean, now: number): typeof kept[0] | undefined {
    return kept.filter(function (k) { return k.id === id && k.sabr === sabr && now - k.at < (k.got ? KEEP_MS : stuckFor(sabr)); })[0];
}

/** The settings that decide what is kept of a video's formats, as they are now: HDR (and on Android whether a player
 * that shows it is on: hdrHere), and YouTube's upscaled copies; the HDR kinds left alone for this run (hdrFailed); and
 * on Android the screen's ranges where they changed in this run (screenChanges: streams held from before, the
 * player's or a video's loaded ahead, are made again, else they kept HDR formats for a screen that shows none now) */
function readUnder(): string {
    var p = prefs();
    return (p.hdr ? 'hdr' : '') + (hdrHere(p) ? '' : ' sdr') + (p.upscaled ? ' upscaled' : '') + failedHdr +
        (screenChanges ? ' screen' + screenChanges : '');
}

/** Whether HDR formats may play here as Settings are: everywhere but on Android, where only Android's own player shows
 * them (the web view's draws a video into the page, in SDR), so only where the app has it (its script named it on the
 * page: player/engine.ts nativeHook) and Settings › Android's video player has it on. A start that falls to the web
 * view's player all the same (Android's declines a video) takes none either: own-player.ts startable */
function hdrHere(p: { nativePlayer: boolean }): boolean {
    return typeof window === 'undefined' || !android() || !!nativeLayer() && p.nativePlayer;
}

/** The HDR kinds that did not start in this run of the app while the video then played in another kind (' -kind'
 * each; '' none): left alone until the app starts anew (chosen) */
var failedHdr = '';

/** A format of kind did not start (the player's fallback went on to another kind, which plays): where it is an HDR
 * kind, no video is started in it again in this run of the app. A device whose Media Source says yes to an HDR
 * format its decoder then does not show would otherwise pay the wait for the fallback (the player's
 * START_GIVE_UP_MS) at every video that has HDR; the next run tries once more. SDR kinds are left as they are: one
 * video's fault must not take a codec away for the rest of the run. */
export function hdrFailed(kind: string): void {
    if (hdrOf(kind) && failedHdr.indexOf(' -' + kind) < 0) {
        failedHdr += ' -' + kind;
    }
}

/** What the settings as they are keep of every (a video's formats the device plays): HDR formats where Settings want
 * HDR (left out, a video plays as it always did, in SDR), YouTube's upscaled copies where they want those (left out,
 * a video plays no higher than uploaded) */
function chosen(every: Format[]): Format[] {
    var p = prefs();
    var hdr = p.hdr && hdrHere(p);
    return hdr && p.upscaled && !failedHdr && !screenChanges ? every : every.filter(function (f) {
        return (!hdrOf(f.mime) || hdr && notFailed(f) && stillShown(f)) && (p.upscaled || !f.upscaled);
    });
}

/** Whether the screen shows HDR format f's range now. Asked only on Android once its screen's ranges changed in this
 * run (screenChanges): every was made under the ranges before (another TV since, or its HDR switched off) */
function stillShown(f: Format): boolean {
    var shell = screenChanges ? android() : null;
    return !shell || screenShows(shell, hdrOf(f.mime));
}

/** Whether f's kind has not been left alone in this run (hdrFailed) */
function notFailed(f: Format): boolean {
    return !failedHdr || failedHdr.indexOf(' -' + kindOf(f.mime)) < 0;
}

/** s's videos as the settings now keep them: made again from every where they were made under other choices (each
 * account has its own; a switch in the player or in Settings), nothing asked. True if that changed them. Whoever
 * holds s sees it: the kept streams, the player's, a video loaded ahead (whose format may no longer be among them:
 * keeps) */
export function reread(s: Streams): boolean {
    var under = readUnder();
    if (s.under === under) {
        return false;
    }
    s.under = under;
    s.videos = chosen(s.every);
    s.hasHdr = playableHdr(s.every);
    return true;
}

/** Whether every has formats in HDR that may still play in this run: not of a kind left alone since it showed no
 * picture (hdrFailed), and not on Android while no player there shows them (hdrHere). The player offers its HDR switch
 * for them alone: after the fallback on the TV (2026-11-25, the failure made to happen) the switch stood at On over a
 * picture in SDR, and did nothing */
function playableHdr(every: Format[]): boolean {
    return hdrHere(prefs()) && every.some(function (f) { return !!hdrOf(f.mime) && notFailed(f) && stillShown(f); });
}

/** Whether f is among what the settings now keep of s's formats (a video loaded ahead in a format they no longer
 * keep is not taken up) */
export function keeps(s: Streams, f: Format): boolean {
    reread(s);
    return s.videos.indexOf(f) >= 0;
}

/** A video's streams as a start would get them first, where they are at hand now (kept, answered: nothing asked;
 * null: not): a start reads from them what it is about to play before it stops what plays (the player's start) */
export function streamsNow(id: string, sabrFirst: boolean): Streams | null {
    var had = keptOf(id, sabrFirstNow(sabrFirst, id), Date.now());
    if (!had || !had.got) {
        return null;
    }
    reread(had.got);
    return had.got;
}

/** How long a request by this method may be on its way before it counts as hung */
export function stuckFor(sabr: boolean): number {
    return sabr ? SABR_STUCK_MS : STUCK_MS;
}

function keep(id: string, sabr: boolean, asking: () => Promise<Streams>, fresh?: boolean): Promise<Streams> {
    // (a TV test's answer in place of YouTube's, core/fake-net.ts: never kept)
    var faked = fakedStreams();
    if (faked) {
        return faked;
    }
    var now = Date.now();
    var had = keptOf(id, sabr, now);
    // (fresh: past one on its way, not past streams that came)
    if (had && (had.got || !fresh)) {
        // (read under other settings: what these keep of its formats, with nothing asked)
        if (had.got) {
            reread(had.got);
        }
        return had.streams;
    }
    var asked = asking();
    var entry: typeof kept[0] = { id: id, sabr: sabr, at: now, streams: asked, got: null };
    kept = kept.filter(function (k) { return !(k.id === id && k.sabr === sabr); }).concat([entry]).slice(-KEEP_COUNT);
    asked.then(function (s) {
        entry.at = Date.now();
        entry.got = s;
    }, function () {
        kept = kept.filter(function (k) { return k !== entry; });
    });
    return asked;
}

/** A viewer waiting for streams, asked before a request beyond the first (sabr: its method; again: a hanging request
 * asked again, else the other method's first): false once they are no longer wanted */
export type Asking = (sabr: boolean, again: boolean) => boolean;

/** The streams waited for (patient): each one's way to ask anew for the line's return; and when the line last came
 * back (askAnew; ms, 0: never) */
var waiting: (() => void)[] = [];
var backAt = 0;

/** Whether the line came back within BACK_STUCK_MS */
function justBack(): boolean {
    var since = Date.now() - backAt;
    return since >= 0 && since < BACK_STUCK_MS;
}

/** The line answers again after a loss (the player says so, for the video it plays, id; the TV saying it is online
 * counts too): the streams still waited for (patient: the player's) are asked anew at once, their time for an answer
 * starting over, short at first (BACK_STUCK_MS). The video's requests on their way from before are let go, as the
 * browser may have put them on connections that hang on for their own time: no later caller shares one, and the
 * guest's are aborted (SABR's, made of several from YouTube's page, run out their time; so does a guest's on webOS
 * TV 2.x's engine). Once per return (justBack) */
export function askAnew(id: string): void {
    if (justBack()) {
        return;
    }
    backAt = Date.now();
    kept = kept.filter(function (k) { return !!k.got || k.id !== id; });
    abortSent(ASKED + id);
    waiting.slice().forEach(function (anew) { anew(); });
}

/** A request let go for the line's return (askAnew): not a failure of its own */
function letGo(e: NoStreams): boolean {
    return e.status === 'HTTP' && e.reason === ABORTED;
}

/** Whether the TV's line is down now (the player's: player/networks.ts lineDown, given by setLineDown): while it is,
 * a hanging request is not asked again on a timer (it could not be answered, and would hold one of the browser's few
 * connections to YouTube that the line's return needs); the return asks at once (askAnew) */
var lineDownNow: () => boolean = function () { return false; };

export function setLineDown(f: () => boolean): void {
    lineDownNow = f;
}

/** ask(false)'s streams, asked again while none have come (ask(true): a new request, past the cache): wait (by
 * default STUCK_MS) later, then after twice as long each time, AGAIN times, and at once, with all of that anew, when
 * the line comes back (askAnew: right after one the first wait is BACK_STUCK_MS at most); again() first, false once
 * they are no longer wanted. The first streams that come are taken. A failure with an answer from YouTube (about the
 * video, a refusal, an odd reply) is the answer at once; one with none waits for the requests still on their way and
 * those planned, and once none are left rejects with the last failure (not that of a request let go). */
export function patient(ask: (fresh: boolean) => Promise<Streams>, again: () => boolean, first?: number): Promise<Streams> {
    return new Promise<Streams>(function (resolve, reject) {
        var open = 0;
        var done = false;
        var timer = 0;
        var stuck = first || STUCK_MS;
        var wait = justBack() ? Math.min(stuck, BACK_STUCK_MS) : stuck;
        var left = AGAIN;
        var last: NoStreams | null = null;
        var noMore = function (): void {
            clearTimeout(timer);
            timer = 0;
            waiting = waiting.filter(function (one) { return one !== back; });
        };
        var settle = function (): void {
            done = true;
            noMore();
        };
        // The next ask after wait (then twice as long), AGAIN of them
        var plan = function (): void {
            clearTimeout(timer);
            timer = left-- > 0 ? setTimeout(anew, wait) as unknown as number : 0;
            wait *= 2;
        };
        var anew = function (): void {
            if (done) {
                return;
            }
            // (the line down: no ask that cannot be answered; its return asks at once, back)
            if (lineDownNow() && open) {
                plan();
                return;
            }
            if (!again()) {
                // No longer wanted: settled by the requests on their way, at once if none
                noMore();
                if (!open) {
                    settle();
                    reject(last || { status: 'NO_REPLY', reason: 'no longer wanted' } as NoStreams);
                }
                return;
            }
            take(ask(true));
            plan();
        };
        // The line is back: asked anew now, the waits and their count from the start
        var back = function (): void {
            wait = Math.min(stuck, BACK_STUCK_MS);
            left = AGAIN;
            anew();
        };
        var take = function (asked: Promise<Streams>): void {
            open++;
            asked.then(function (s) {
                if (!done) {
                    settle();
                    resolve(s);
                }
            }, function (e: NoStreams) {
                open--;
                last = letGo(e) && last || e;
                if (!done && (!unanswered(e) || !open && !timer)) {
                    settle();
                    reject(last);
                }
            });
        };
        waiting.push(back);
        take(ask(false));
        plan();
    });
}

/** A failure with no answer from YouTube at all (the network down, a request timed out or let go, a server error):
 * worth asking again; any other is YouTube's answer (about the video, a refusal, an odd reply) */
export function unanswered(e: NoStreams): boolean {
    return noAnswer(e) || letGo(e) || e.status === 'HTTP' && /^(timeout|network error|HTTP 5\d\d)$/.test(e.reason || '');
}

/** What a streams request's failure is, as the player's ladder names it (player/ladder.ts cause): 'no answer' (none
 * came at all: the network down, a request timed out), 'refused' (answered with HTTP 403: YouTube refusing this
 * player, where the line holds), 'http' (any other answer that is none about the video: an HTTP error, a server's
 * among them, or a reply that cannot be read), or '' (YouTube's answer about the video or this player: a refusal, a
 * method that cannot be had). Of both ways failing (playableStreams): what either's request failed by */
export function streamsFailure(e: NoStreams): string {
    var reason = e.reason || '';
    if (e.failed) {
        return e.failed;
    }
    if (noAnswer(e) || letGo(e) || e.status === 'HTTP' && /^(timeout|network error)/.test(reason)) {
        return 'no answer';
    }
    return e.status !== 'HTTP' ? '' : /^(HTTP|YouTube answered) 403\b/.test(reason) ? 'refused' : 'http';
}

/** A SABR /player request's playback context: the player script's signature timestamp, the device's playback (as
 * YouTube's TV player sends it), and a reload's token if any */
export function sabrPlayback(sts: number, reloadToken: string): { [name: string]: unknown } {
    var playback: { [name: string]: unknown } = { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS', signatureTimestamp: sts },
        devicePlaybackCapabilities: { supportsVp9Encoding: true, supportXhr: true } };
    if (reloadToken) {
        playback.reloadPlaybackContext = { reloadPlaybackParams: { token: reloadToken } };
    }
    return playback;
}

/** Drop cached streams so they are fetched again (their URLs expired) */
export function forgetStreams(id: string): void {
    kept = kept.filter(function (k) { return k.id !== id; });
}

/** Drop the cached streams of all videos but id (the line came back: the TV may have another address now, which
 * their URLs are refused for) */
export function forgetOtherStreams(id: string): void {
    kept = kept.filter(function (k) { return k.id === id; });
}

/** History's report URLs (a /player reply's playbackTracking) and the playback id that reply was asked with: the
 * reports name the same */
export interface Tracking {
    tracking: any;
    cpn: string;
}

/** Tracking of the last signed-in /player replies (the newest TRACKING_MAX videos': a preload asks for others), with
 * their video and token, so History reporting (api/stats.ts) needs no second request */
var tracked: (Tracking & { id: string; at: number; token: string })[] = [];

/** The Tracking of a recent signed-in /player reply for id with this token, usable once (null: none) */
export function takeTracking(id: string, token: string): Tracking | null {
    var t = tracked.filter(function (one) { return one.id === id; })[0];
    tracked = tracked.filter(function (one) { return one !== t; });
    return t && t.token === token && Date.now() - t.at < TRACKING_MS ? t : null;
}

/** When the page may be restarted again for YouTube asking (0: now): RESTART_AGAIN_MS after a restart, RESTART_IDLE_MS
 * after one that did not help (asked again at once: YouTube's answer stands for this TV a while). Meanwhile the
 * guest path plays. */
var restartAfter = 0;
var RESTART_AGAIN_MS = 30 * 60 * 1000;
var RESTART_IDLE_MS = 6 * 3600 * 1000;

/** Whether a refusal is YouTube asking its TV app to restart ("The YouTube app needs to restart"; its button reloads
 * the page) */
function asksRestart(playable: { errorScreen?: unknown }): boolean {
    return !!playable.errorScreen && /RELOAD_PAGE/.test(JSON.stringify(playable.errorScreen));
}

/** The signed-in player request as YouTube's TV app asks it on a Samsung TV (the device as yt-dlp's tv_samsung, the TV
 * app's version this TV's /tv page gives), inside an Onesie request (api/onesie.ts), whose inner headers carry that
 * TV's user agent. Since 2026-11-06 YouTube gives an LG TV's client (this app's user agent, which a request from the
 * page cannot change) another variant of its player script (tv-player-ias-tcl), whose signature timestamp it then
 * wants and whose n transform no solver finds yet (yt-dlp/ejs issue 77); a Samsung TV's is the classic one
 * (playerScript) */
var SIGNED_IN_AS: { [field: string]: string } = { deviceMake: 'Samsung', deviceModel: 'UKS9800', osName: 'Tizen', osVersion: '2.4.0',
    userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1' };

/** A signed-in player request's reply (as text) and how it was asked */
interface SignedReply {
    text: string;
    /** The sign-in it went with (null: none) */
    sign: { token: string } | null;
    /** The client fields it was asked as (SIGNED_IN_AS), and this TV's own */
    as: { [field: string]: string };
    own: any;
    cpn: string;
}

/** The player request as the signed-in TV client (SIGNED_IN_AS, by Onesie) for video id, with the player script's
 * signature timestamp (sts, asked beside the client details and Onesie's) and a reload's token ('' none): the one way
 * the app asks it, for playing (askSigned) and for History's report URLs (signedTracking). Rejects with SABR_SCRIPT if
 * what it needs is not there */
function signedPlayer(id: string, sts: Promise<number>, reloadToken: string): Promise<SignedReply> {
    return Promise.all<any>([sts, tvClient(), prepareOnesie()]).then(function (ready) {
        var own = ready[1].context.client;
        // SIGNED_IN_AS with the TV app's version this TV's /tv page gives
        var as: { [field: string]: string } = { clientVersion: own.clientVersion || '' };
        for (var field in SIGNED_IN_AS) {
            as[field] = SIGNED_IN_AS[field];
        }
        var cpn = newCpn();
        return Promise.all<any>([freshSignIn(), innertubeViaText('player', {
            videoId: id,
            cpn: cpn,
            contentCheckOk: true,
            racyCheckOk: true,
            playbackContext: sabrPlayback(ready[0], reloadToken)
        }, onesie(as))]).then(function (got) {
            return { text: got[1], sign: got[0], as: as, own: own, cpn: cpn };
        });
    }, function (e: Error) {
        throw { status: 'SABR_SCRIPT', reason: e.message } as NoStreams;
    });
}

/** The player request as the signed-in TV client (signedPlayer), with the player script's signature timestamp (and a
 * reload's token, '' none): the formats, the SABR URL (n transformed by that script) and the client details SABR
 * requests send; History's report URLs are kept (takeTracking). Asked to restart, the page, its client details and the
 * script are made anew and it is asked once more (restartAfter; restarted: this is that ask) */
function askSigned(id: string, reloadToken: string, restarted?: boolean): Promise<Streams> {
    var asked = playerScript();
    return signedPlayer(id, asked.then(function (script) { return script.sts; }), reloadToken).then(function (signed) {
        // (in: the timestamp came from it)
        return asked.then(function (script) {
            var own = signed.own;
            var as = signed.as;
            var reply = JSON.parse(signed.text) || {};
            var playable = reply.playabilityStatus || {};
            if (playable.status !== 'OK' && asksRestart(playable)) {
                if (Date.now() >= restartAfter) {
                    restartAfter = Date.now() + RESTART_AGAIN_MS;
                    restartPage();
                    forgetScript();
                    forgetOnesie();
                    return askSigned(id, reloadToken, true);
                }
                if (restarted) {
                    restartAfter = Date.now() + RESTART_IDLE_MS;
                }
            }
            if (playable.status !== 'OK') {
                // (the line under the reason that YouTube's player shows too)
                var message = playable.errorScreen && playable.errorScreen.playerErrorMessageRenderer;
                var reason = playable.reason || '';
                var under = message ? text(message.subreason) : '';
                var failed = { status: playable.status || 'NO_REPLY', reason: under && under !== reason ? (reason ? reason + (/[.!?]$/.test(reason) ? ' ' : '. ') : '') + under : reason } as NoStreams;
                if (!message || message.proceedButton || botCheck(playable)) {
                    throw failed;
                }
                // Not signed in: as YouTube's player only if there is no account (else its token may just have failed)
                return (signed.sign ? Promise.resolve('') : lastAccount()).then(function (key) {
                    failed.asYouTube = !key;
                    throw failed;
                });
            }
            if (signed.sign && reply.playbackTracking) {
                tracked = [{ id: id, at: Date.now(), token: signed.sign.token, tracking: reply.playbackTracking, cpn: signed.cpn }]
                    .concat(tracked.filter(function (one) { return one.id !== id; })).slice(0, TRACKING_MAX);
            }
            var url = reply.streamingData && reply.streamingData.serverAbrStreamingUrl;
            if (url) {
                addressSeen(url);
            }
            var config = reply.playerConfig && reply.playerConfig.mediaCommonConfig && reply.playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig &&
                reply.playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig.videoPlaybackUstreamerConfig;
            if (!url || !config) {
                throw { status: 'NO_SABR', reason: 'no SABR stream' } as NoStreams;
            }
            var n = (/[?&]n=([^&]*)/.exec(url) || [])[1];
            return (n ? script.n(decodeURIComponent(n)) : Promise.resolve('')).then(function (changed: string) {
                if (n) {
                    url = url.replace(/([?&]n=)[^&]*/, '$1' + encodeURIComponent(changed));
                }
                var s = streamsOf(reply, true);
                // (a live stream this device plays nothing of as one, no picture or no sound: the guest's way is asked)
                if (reply.videoDetails && reply.videoDetails.isLive && (!s.live || !s.videos.length || !s.audios.length)) {
                    throw { status: 'NO_SABR', reason: 'no SABR stream' } as NoStreams;
                }
                s.sabr = {
                    url: url,
                    config: config,
                    client: { version: as.clientVersion, osName: as.osName, osVersion: as.osVersion, make: as.deviceMake, model: as.deviceModel, hl: own.hl || 'en' }
                };
                return s;
            }, function (e: Error) {
                // The transform may still be starting, or fail now: SABR is then unavailable
                throw { status: 'SABR_SCRIPT', reason: e.message } as NoStreams;
            });
        });
    }).then(null, function (e: NoStreams | Error) {
        throw noStreams(e);
    });
}

/** History's report URLs for video id (api/stats.ts; null: none came): the signed-in player request (signedPlayer), its
 * playbackTracking alone read from the reply. As this TV's own client, YouTube refuses it without the LG variant's
 * signature timestamp ("The page needs to be reloaded"); the classic one comes without running the script (playerSts) */
export function signedTracking(id: string): Promise<Tracking | null> {
    return signedPlayer(id, playerSts(), '').then(function (signed) {
        var tracking = objectAt(signed.text, '"playbackTracking":');
        return tracking ? { tracking: tracking, cpn: signed.cpn } : null;
    });
}

/** A playability status saying the client looks like a bot (not about the video) */
function botCheck(playable: any): boolean {
    return /bot/i.test(playable.reason || '');
}

/** Whether e is YouTube's bot check ("Sign in to confirm you're not a bot"): a refusal of the guest path itself, for
 * every video alike while it lasts (seen 2026-11-27 for every signed-out client from one home's address, after two
 * days of test starts) */
function botRefused(e: NoStreams): boolean {
    return e.status === 'LOGIN_REQUIRED' && botCheck(e);
}

/** A failure as NoStreams: an HTTP or other error gets status HTTP and its message */
function noStreams(e: NoStreams | { message: string }): NoStreams {
    return (e as NoStreams).reason !== undefined ? e as NoStreams : { status: 'HTTP', reason: (e as { message: string }).message };
}

/** The guest's /player request for a video, its texts in language hl (CLIENT's: English, as its reasons are read here) */
function askPlayer(id: string, visitorId: string, hl: string): Promise<any> {
    var client: { [name: string]: unknown } = { visitorData: visitorId };
    for (var name in CLIENT) {
        client[name] = (CLIENT as { [name: string]: unknown })[name];
    }
    client.hl = hl;
    return postYouTubeJson<any>(PLAYER, {
        context: { client: client },
        videoId: id,
        playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
        contentCheckOk: true,
        racyCheckOk: true
    }, { 'X-YouTube-Client-Name': CLIENT_NAME, 'X-YouTube-Client-Version': CLIENT.clientVersion, 'X-Goog-Visitor-Id': visitorId }, ASKED + id);
}

/** Fetch a video's streams (again: retry with a new visitor id after a bot check) */
function ask(id: string, again: boolean): Promise<Streams> {
    return visitor(again).then(function (visitorId) {
        return askPlayer(id, visitorId, CLIENT.hl);
    }).then(function (reply) {
        var playable = reply && reply.playabilityStatus || {};
        if (playable.status === 'OK') {
            botGone();
            return streamsOf(reply);
        }
        // A bot check (not an age check, private video etc.): retry with a new visitor id
        if (!again && botRefused(playable)) {
            return ask(id, true);
        }
        // (a check that is known, found still on once its wait was over: its next wait begins here, whoever asked, a
        // tile's rest or a tile's length too: what is asked after it goes by SABR, not each to this refusal until a
        // start comes. A first refusal is learned only where SABR then plays: learnMethod)
        if (botRefused(playable) && botKnown()) {
            botRefusedNow();
        }
        var details = reply && reply.videoDetails || {};
        throw { status: playable.status || 'NO_REPLY', reason: playable.reason || '', length: +details.lengthSeconds || undefined,
            ended: details.isLiveContent && !details.isLive && details.title && details.channelId ? { id: id, title: details.title, channel: details.author || '', channelId: details.channelId } : undefined } as NoStreams;
    }, function (e: HttpError | NoStreams) {
        throw noStreams(e);
    });
}

/** Tests on a TV: a live stream is taken for one that has ended (played from its window's start to the head it has
 * then), so that way of playing can be tried while no stream has just ended */
var liveAsOver = false;
export function takeLiveAsOver(on: boolean): void {
    liveAsOver = on;
}

/** Told every /player reply's formats as they come, before any is left out (debug.ts formats: all that YouTube offers
 * for a video; null, as ever outside a check: nobody looks) */
var rawSeen: ((formats: any[]) => void) | null = null;
export function onRawFormats(seen: ((formats: any[]) => void) | null): void {
    rawSeen = seen;
}

/** What the own player can play from a /player reply (sabr: formats come via SABR, not URLs) */
export function streamsOf(reply: any, sabr?: boolean): Streams {
    var details = reply.videoDetails || {};
    var formats: any[] = reply.streamingData && reply.streamingData.adaptiveFormats || [];
    if (rawSeen) {
        rawSeen(formats);
    }
    // A live stream's formats are numbered segments (no index). So are those of a stream that has just ended, until
    // YouTube has made a video of it: no format of it has an index yet (over). Only of a stream: an upload whose
    // formats come without an index is no stream that ended, and the live engine has no head to find in it. By SABR
    // a stream that is live plays so too (player/live-sabr.ts); one that has ended is the guest's alone (not seen by
    // SABR yet)
    var numbered = sabr && !details.isLive ? [] : formats.filter(function (f) { return f.targetDurationSec; });
    var over = !sabr && !details.isLive && !!details.isLiveContent && !formats.some(function (f) { return f.indexRange; });
    var live = details.isLive || over ? numbered[0] || null : null;
    var playable = formats.filter(function (f) {
        // (a WebM video needs its length: its last segment ends there; a live stream's segments are numbered, SABR's
        // come whole)
        return (f.url || sabr) && (live ? f.targetDurationSec : f.initRange && f.indexRange && (sabr || !/webm/.test(f.mimeType || '') || +f.contentLength > 0)) &&
            /^((video|audio)\/mp4;|video\/webm; codecs="vp0?9[".]|audio\/webm; codecs="opus")/.test(f.mimeType || '') &&
            // (an HDR format in a range the app can name; the device is asked about it with its range: supported.
            // Whether Settings want HDR, and YouTube's upscaled copies, is decided over what is kept here: chosen)
            eotfOf(f) !== ODD_RANGE && shown(f) && supported(f);
    });
    // VP9 before AV1 before H.264 at the same height and frame rate: VP9 goes up to 4K, so most videos use one codec
    // and the TV's pipeline can be reused for the next video (a codec change tears it down: player/pipeline.ts); AV1
    // (where the TV plays it) saves bandwidth over H.264, and may be all there is at 8K
    var every = playable.filter(function (f) { return /^video\/(mp4; codecs="(avc1|av01)|webm)/.test(f.mimeType); }).map(formatOf);
    var rank = function (f: Format): number { return /webm/.test(f.mime) ? 2 : /av01/.test(f.mime) ? 1 : 0; };
    // (HDR before SDR at the same height and frame rate: where Settings want HDR and the device plays it, a video that
    // has it starts in it; the steps after that stay in the start's range: a kind of its own, kindOf)
    var hdr = function (f: Format): number { return hdrOf(f.mime) ? 1 : 0; };
    every.sort(function (a, b) { return b.height - a.height || b.fps - a.fps || hdr(b) - hdr(a) || rank(b) - rank(a) || b.bitrate - a.bitrate; });
    // (whether the video has a size above all this list has for the device, which the device plays in some codec:
    // Streams.short. Asked only for sizes above the list's own top: none for a list that is whole. A size the
    // device plays in no codec is not missing: no other list has it either, and a TV with a Full HD decoder would
    // ask twice for every 4K video; a codec the device plays only up to a lower size counts as lacking above it: a
    // device with AV1 up to 1080p and VP9 up to 4K is short of a 4K video whose list has 4K in AV1 alone)
    var has = every.length ? every[0].height : 0;
    var short = !live && has > 0 && formats.some(function (f) {
        return f.height > has && /^video\//.test(f.mimeType || '') && shown(f) && sizePlays(f);
    });
    // Every sound the device plays: stereo AAC and Opus, and with SABR the surround ones (Dolby Digital 5.1 and Plus,
    // 5.1 AAC, Eclipsa), which YouTube offers for some videos, to the signed-in TV client only (a surround start's
    // audio cut is handled in the SABR engine: containers.ts wholeFrames)
    var audios = audioTracks(playable.filter(function (f) {
        var sound = soundOf(f.mimeType, +f.audioChannels || 2);
        return !!sound && (sabr || sound === 'aac' || sound === 'opus');
    }));
    var tracklist = reply.captions && reply.captions.playerCaptionsTracklistRenderer || {};
    var paid = reply.paidContentOverlay && reply.paidContentOverlay.paidContentOverlayRenderer;
    var s: Streams = {
        title: details.title || '',
        channel: details.author || '',
        description: details.shortDescription || '',
        videos: chosen(every),
        every: every,
        audios: audios,
        captions: captionsOf(tracklist),
        translations: translationsOf(tracklist),
        sabr: null,
        under: readUnder(),
        short: short,
        // (what the video has of each among the formats the device plays, whatever Settings keep: the player's switches)
        hasHdr: playableHdr(every),
        hasUpscaled: every.some(function (f) { return !!f.upscaled; }),
        storyboard: storyboardOf(reply.storyboards),
        live: live ? { segment: +live.targetDurationSec, dvr: +live.maxDvrDurationSec || 0 } : null
    };
    // (one that has ended reaches back over all of it where YouTube names no window)
    if (s.live && (over || liveAsOver)) {
        s.live.over = true;
        s.live.dvr = s.live.dvr || +details.lengthSeconds || 0;
    }
    // (its words ours in another app language: the player is asked in English)
    var said = paid && text(paid.text);
    if (said) {
        s.paid = { text: inEnglish() ? said : tr('Includes paid promotion'), ms: +paid.durationMs || 10000 };
    }
    return s;
}

/** The sounds YouTube has a video's audio in, as Settings › Audio codec lists them: stereo AAC and Opus, 5.1 AAC,
 * Dolby Digital 5.1 and Dolby Digital Plus 5.1, Eclipsa Audio 5.1 (IAMF) */
export var SOUNDS = ['aac', 'opus', 'aac51', 'ac3', 'eac3', 'iamf'];
var SOUND_NAMES: { [sound: string]: string } = { aac: 'AAC', opus: 'Opus', aac51: 'AAC 5.1', ac3: 'Dolby Digital 5.1', eac3: 'Dolby Digital Plus 5.1', iamf: 'Eclipsa Audio 5.1' };
/** A format of each sound, as YouTube names its (the device is asked about these: soundPlays) */
var SOUND_SAMPLES: { [sound: string]: string } = {
    aac: 'audio/mp4; codecs="mp4a.40.2"', opus: 'audio/webm; codecs="opus"', aac51: 'audio/mp4; codecs="mp4a.40.2"',
    ac3: 'audio/mp4; codecs="ac-3"', eac3: 'audio/mp4; codecs="ec-3"', iamf: 'audio/mp4; codecs="iamf.001.001.Opus"'
};

/** The sound of an audio format (one of SOUNDS; '' none the player takes: Opus with more than two channels, or a codec
 * not known here) */
export function soundOf(mime: string, channels: number): string {
    var codec = (/^audio\/(?:mp4|webm); codecs="([a-z0-9-]+)/.exec(mime) || [])[1] || '';
    var wide = channels > 2;
    return codec === 'mp4a' ? (wide ? 'aac51' : 'aac') : codec === 'opus' ? (wide ? '' : 'opus') : codec === 'ac-3' ? 'ac3' : codec === 'ec-3' ? 'eac3' :
        codec === 'iamf' ? 'iamf' : '';
}

/** A sound as viewers name it ("AAC", "Dolby Digital 5.1"; '' one not known) */
export function soundName(sound: string): string {
    return SOUND_NAMES[sound] || '';
}

/** Whether this device plays the sound, asked as its formats are (supported): Settings say so on one it does not play
 * (chosen all the same, videos play as with Auto: audioOf) */
export function soundPlays(sound: string): boolean {
    var mime = SOUND_SAMPLES[sound];
    return !!mime && supported({ mimeType: mime });
}

/** Whether Settings ask for sound only signed-in streams have: Voice boost, or a surround codec the device plays */
export function soundSignedIn(): boolean {
    var sound: string = prefs().sound;
    return prefs().voiceBoost || sound !== 'auto' && sound !== 'aac' && sound !== 'opus' && soundPlays(sound);
}

/** Whether a start asks for a video's streams signed in first (by SABR): Settings › Streams by SABR, or sound only
 * those streams have */
export function signedInFirst(): boolean {
    return prefs().sabr || soundSignedIn();
}

/** The sounds the decoder would not take in this run of the app (soundFailed): not played again */
var failed: { [sound: string]: boolean } = {};

/** The sound a track plays in: the one Settings › Audio codec chose where the track has it; else Auto's: Dolby Digital
 * 5.1 where it has it (as YouTube's TV app takes it first), else stereo AAC, else what there is. None that failed in
 * this run while another is left */
function played(track: AudioTrack): SoundFormats {
    var want: string = prefs().sound;
    var order = (want === 'auto' ? [] : [want]).concat(['ac3', 'aac'], SOUNDS);
    var first: SoundFormats | null = null;
    for (var i = 0; i < order.length; i++) {
        var has = track.sounds[order[i]];
        if (has && !failed[order[i]]) {
            return has;
        }
        first = first || has || null;
    }
    return first || { format: track.format, stable: track.stable, boost: null };
}

/** A track's Voice boost copy (null: none): in the sound it plays in where that has one, else its stereo one's (AAC
 * before Opus; YouTube boosts a video's own stereo audio only) */
function boostOf(track: AudioTrack): Format | null {
    var own = played(track).boost;
    if (own) {
        return own;
    }
    for (var i = 0; i < 2; i++) {
        var stereo = track.sounds[SOUNDS[i]];
        if (stereo && stereo.boost && !failed[SOUNDS[i]]) {
            return stereo.boost;
        }
    }
    return null;
}

/** A track's format to play: its Voice boost copy if on and it has one (before the codec chosen: surround has none);
 * else in the sound it plays in (played), the stable-volume copy if on and there is one (YouTube has each as a copy of
 * its own, none with both) */
export function audioOf(track: AudioTrack): Format {
    // Played at another pace: stereo AAC, the one sound Web Audio decodes on this TV (player/sound.ts), its Voice boost
    // or stable-volume copy as Settings say
    var aac = pace() !== 1 ? track.sounds.aac : null;
    if (aac) {
        return prefs().voiceBoost && aac.boost || prefs().stableVolume && aac.stable || aac.format;
    }
    var boost = prefs().voiceBoost ? boostOf(track) : null;
    if (boost) {
        return boost;
    }
    var sound = played(track);
    return prefs().stableVolume && sound.stable ? sound.stable : sound.format;
}

/** Whether a track has a stable-volume copy in the sound it plays in (none in surround) */
export function stableFor(track: AudioTrack): boolean {
    return !!played(track).stable;
}

/** Whether a track has a Voice boost copy (YouTube sends them signed in only, of the video's own stereo audio) */
export function boostFor(track: AudioTrack): boolean {
    return !!boostOf(track);
}

/** The decoder would not take a track's format playing: its sound is not played again in this run of the app. False
 * where that leaves the track nothing else to play (stereo AAC, or all it has failed) */
export function soundFailed(track: AudioTrack, playing: Format): boolean {
    var sound = soundOf(playing.mime, playing.channels || 2);
    if (!sound || sound === 'aac') {
        return false;
    }
    failed[sound] = true;
    var next = audioOf(track);
    return next !== playing && !failed[soundOf(next.mime, next.channels || 2)];
}

/** Per audio track its formats by sound (soundOf), in each the best bitrate (itag 140 over 139), the best
 * stable-volume one (isDrc; none in surround: as YouTube's "Unavailable with surround sound") and the best Voice boost
 * one (xtags vb); format, stable and stereo as Auto plays them (Dolby Digital over AAC); the original first, then dubs
 * by name */
function audioTracks(formats: any[]): AudioTrack[] {
    var tracks: { [id: string]: AudioTrack } = {};
    var ids: string[] = [];
    formats.forEach(function (f) {
        var about = f.audioTrack || {};
        var id = about.id || '';
        var track = tracks[id];
        if (!track) {
            ids.push(id);
            // (in another app language named by the language its id begins with: "fr.3"; its kind from its tags)
            var said = about.displayName || '';
            var name = said && ours(said, id.split('.')[0]);
            var kind = name !== said ? xtag(f.xtags, 'acont') : '';
            name = kind === 'dubbed-auto' ? tr('{1} (auto-dubbed)', name) : kind === 'descriptive' ? tr('{1} (audio description)', name) : name;
            track = tracks[id] = { id: id, name: name || tr('Original'), original: !f.audioTrack || !!about.audioIsDefault, format: null as unknown as Format, stable: null, sounds: {} };
        }
        var format = formatOf(f);
        var sound = soundOf(format.mime, format.channels || 2);
        format.boost = !f.isDrc && !!xtag(format.xtags, 'vb');
        // (a copy alone is no sound to play: the sound is kept once its plain one came)
        var has = track.sounds[sound] || (track.sounds[sound] = { format: null as unknown as Format, stable: null, boost: null });
        var slot: 'stable' | 'boost' | 'format' = f.isDrc ? 'stable' : format.boost ? 'boost' : 'format';
        var had = has[slot];
        if (!had || format.bitrate > had.bitrate) {
            has[slot] = format;
        }
    });
    var list = ids.map(function (id) { return tracks[id]; }).filter(function (t) {
        for (var sound in t.sounds) {
            if (!t.sounds[sound].format) {
                delete t.sounds[sound];
            }
        }
        var aac = t.sounds.aac;
        var auto = t.sounds.ac3 || aac || t.sounds[SOUNDS.filter(function (sound) { return !!t.sounds[sound]; })[0]];
        if (auto) {
            t.format = auto.format;
            t.stable = auto.stable;
            t.stereo = aac && auto !== aac ? aac.format : null;
        }
        return !!auto;
    });
    list.sort(function (a, b) {
        return (b.original ? 1 : 0) - (a.original ? 1 : 0) || (inEnglish() ? 0 : languageOrder(a.id.split('.')[0]) - languageOrder(b.id.split('.')[0])) ||
            (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
    // With dubs, mark the original (YouTube's English name may say so already; ours, when it gave none, does)
    list.forEach(function (t) {
        if (t.original && list.length > 1 && t.name !== tr('Original') && !/original/i.test(t.name)) {
            t.name = tr('{1} (original)', t.name);
        }
    });
    return list;
}

/** The audio track a start plays (Settings › Audio language): the video's own (the first: audioTracks puts it there),
 * or the dub in the language chosen where the video has one: in that very code first ("pt-PT" before "pt-BR",
 * "zh-Hant" before "zh-CN"), else in a variant of it ("pt" takes "pt-BR"); in each, one made by people before one
 * YouTube made, never an audio description; its own where none is (its own in that language: itself). Old and new codes
 * of a language are one (sameCode: "iw" from the subtitles' list takes a "he" track). Picked from the list there is:
 * nothing asked, and for its own (the default) nothing looked through */
export function startTrack(audios: AudioTrack[]): AudioTrack {
    var want = prefs().audioLanguage;
    var own = audios[0];
    if (!want || audios.length < 2) {
        return own;
    }
    var full = sameCode(want);
    var code = base(full);
    // (the best so far: 0 that code by people, 1 by YouTube, 2 a variant by people, 3 by YouTube)
    var best: AudioTrack | null = null;
    var rank = 4;
    for (var i = 0; i < audios.length; i++) {
        var t = audios[i];
        var language = sameCode(t.id.split('.')[0]);
        if (base(language) === code) {
            // (its kind read only for a track in the language: YouTube's tags, acont)
            var kind = t.original ? '' : xtag(t.format.xtags, 'acont');
            if (kind !== 'descriptive') {
                var r = (language === full ? 0 : 2) + (kind === 'dubbed-auto' ? 1 : 0);
                if (!r) {
                    return t;
                }
                if (r < rank) {
                    best = t;
                    rank = r;
                }
            }
        }
    }
    return best || own;
}

/** Languages' old codes by their new ones, and Norwegian's and Filipino's two (the subtitles' list has "iw", "in", "no"
 * and "fil"; a track may have the other) */
var OLD_CODES: { [code: string]: string } = { he: 'iw', id: 'in', yi: 'ji', nb: 'no', tl: 'fil' };

/** A language code with its base in one form of those two may have (OLD_CODES): "he-IL" as "iw-IL" */
function sameCode(language: string): string {
    var b = base(language);
    var old = OLD_CODES.hasOwnProperty(b) ? OLD_CODES[b] : '';
    return old ? old + language.slice(b.length) : language;
}

/** Media Source's answers by codec, range, height and frame rate (asked once each: a video with dubs has ~100 formats
 * of a few kinds) */
var SUPPORTED: { [key: string]: boolean } = {};

/** For a check in a TV's simulator (debug.ts asTv): its Media Source taken at its word as a TV's is (sized: AV1 where
 * it says yes, as on a webOS TV that plays AV1; a desktop's ignores sizes, so the app would use none of its AV1), the
 * answers so far asked anew */
export function takeSized(on: boolean): void {
    sized = on;
    ranged = on;
    forgetAnswers();
}

/** What the device plays is asked anew: the answers so far and the streams kept (made by them) are let go */
function forgetAnswers(): void {
    SUPPORTED = {};
    kept = [];
}
/** Whether Media Source here checks a video's size and frame rate (webOS does; elsewhere they are ignored; null: not
 * asked yet) */
var sized: boolean | null = null;
/** Whether Media Source here answers for a video's range (eotf; a TV's does; null: not asked yet) */
var ranged: boolean | null = null;
/** What the device's own configuration says of its screen (takeScreenHdr): false, it shows no HDR, and no HDR format
 * is played whatever its Media Source says (null: it says nothing, the Media Source's word stands) */
var screenHdr: boolean | null = null;

/** The device's own word on whether its screen shows HDR (a webOS TV's model configuration, asked once as the app
 * starts: main.ts). Where it says no, HDR formats are not played (a decoder may take them all the same, the picture
 * then mapped down by the TV, or shown flat), Settings › HDR says so (hdrBlocked), and the answers so far and the
 * streams kept are let go; where it says yes, nothing changes: the Media Source is asked as ever. */
export function takeScreenHdr(shows: boolean): void {
    var was = screenHdr !== false;
    screenHdr = shows;
    if (was !== shows) {
        forgetAnswers();
    }
}

/** On Android, the HDR ranges its screen shows as the shell names them ('hdr10,hlg'; '': none, or a shell that does
 * not tell; null: not asked yet). Asked when an HDR format is first asked about (screenRanges), and again as the app
 * comes back to the front (screenAgain) */
var ranges: string | null = null;
/** For a check on a device whose screen shows no HDR (debug.ts hdrAs, the debug hook alone): the screen's ranges and
 * the decoders' word on HDR formats (decodes null: their own) taken in place of the shell's (null: none taken) */
var rangesAs: { types: string; decodes: boolean | null } | null = null;
/** How often Android's screen's ranges changed in this run (screenAgain; a check's: takeRangesAs): readUnder */
var screenChanges = 0;

/** The ranges Android's screen shows (ranges), asked of the shell once */
function screenRanges(shell: AndroidShell): string {
    if (rangesAs) {
        return rangesAs.types;
    }
    if (ranges === null) {
        ranges = shell.hdrTypes ? shell.hdrTypes() : '';
    }
    return ranges;
}

/** Whether Android's screen shows an HDR format's range (eotf: smpte2084 needs HDR10, arib-std-b67 HLG) */
function screenShows(shell: AndroidShell, eotf: string): boolean {
    return (',' + screenRanges(shell) + ',').indexOf(eotf === 'smpte2084' ? ',hdr10,' : ',hlg,') >= 0;
}

/** Android, the app back in front: the screen's ranges asked again where they were asked before (another TV, or the
 * same one's HDR switched in its settings, meanwhile); where they changed, the answers so far and the streams kept are
 * let go, as takeScreenHdr does. One call of the shell's, nothing where they were never asked; none on webOS */
export function screenAgain(): void {
    var shell = android();
    if (!shell || ranges === null) {
        return;
    }
    var was = ranges;
    ranges = null;
    if (screenRanges(shell) !== was) {
        screenChanges++;
        forgetAnswers();
    }
}

/** For a check in Android's emulator, whose screen shows no HDR (debug.ts hdrAs): the screen taken to show types
 * ('hdr10,hlg'), and the decoders to say decodes of every HDR format (null: their own word); types null: the shell's
 * word again, asked anew. The answers so far and the streams kept are let go */
export function takeRangesAs(types: string | null, decodes?: boolean | null): void {
    rangesAs = types === null ? null : { types: types, decodes: typeof decodes === 'boolean' ? decodes : null };
    ranges = null;
    screenChanges++;
    forgetAnswers();
}

/** Whether Android's own player here plays an HDR format (eotf its range): the screen shows the range, and a hardware
 * decoder takes the codec's 10-bit HDR profile at its size and frame rate (the shell's decodesHdr). The web view's
 * Media Source is not asked: it does not answer for a range, and it does not play these (hdrHere) */
function androidHdr(shell: AndroidShell, f: any, codec: string, eotf: string): boolean {
    if (!screenShows(shell, eotf) || !f.width || !f.height) {
        return false;
    }
    if (rangesAs && rangesAs.decodes !== null) {
        return rangesAs.decodes;
    }
    return !!shell.decodesHdr && shell.decodesHdr(codec, eotf, f.width, f.height, f.fps || 0);
}

/** Whether this device plays the format: its codec, and its size and frame rate where Media Source checks them (webOS)
 * or, on Android, as its decoders say; so 8K, 60 fps or AV1 formats are used only where the device plays them. AV1
 * not where nothing tells (a Media Source may say yes to AV1 it would decode in software). An HDR format on Android as
 * Android's own player would play it: androidHdr */
function supported(f: any): boolean {
    if (typeof MediaSource === 'undefined') {
        return true;
    }
    if (sized === null) {
        // A size every device plays and one none does: only a platform that checks sizes tells them apart
        sized = MediaSource.isTypeSupported('video/mp4; codecs="avc1.4d401e"; width=640; height=360; framerate=30') &&
            !MediaSource.isTypeSupported('video/mp4; codecs="avc1.4d401e"; width=30000; height=20000; framerate=30');
    }
    var eotf = eotfOf(f);
    if (eotf && screenHdr === false) {
        return false;
    }
    var shell = android();
    if (eotf && ranged === null && !shell) {
        // A range every HDR TV knows and one none does: only a Media Source that reads the field tells them apart (one
        // that ignores it says yes to both, and then says nothing about HDR: a desktop's, a web view's)
        ranged = sized && MediaSource.isTypeSupported('video/webm; codecs="vp9"; eotf=bt709') &&
            !MediaSource.isTypeSupported('video/webm; codecs="vp9"; eotf=bolli-none');
    }
    var key = f.mimeType + ' ' + eotf + ' ' + (f.width || 0) + 'x' + (f.height || 0) + ' ' + (f.fps || 0);
    if (SUPPORTED[key] === undefined) {
        var codec = (/codecs="([^".]+)/.exec(f.mimeType) || [])[1] || '';
        if (eotf && shell) {
            SUPPORTED[key] = androidHdr(shell, f, codec, eotf);
            return SUPPORTED[key];
        }
        // (HDR only where the device's Media Source answers for the range: nothing else tells whether its screen shows it)
        var asked = (!eotf || !!ranged) && MediaSource.isTypeSupported(f.mimeType + (eotf ? '; eotf=' + eotf : '') +
            (sized && f.width && f.height ? '; width=' + f.width + '; height=' + f.height + (f.fps ? '; framerate=' + f.fps : '') : ''));
        var decoders = shell && shell.decodes && f.width && f.height ? shell.decodes(codec, f.width, f.height, f.fps || 0) : null;
        SUPPORTED[key] = asked && (decoders !== null ? decoders : sized || !/av01/.test(f.mimeType));
    }
    return SUPPORTED[key];
}

/** A format's codec as viewers name it ("VP9", "AV1", "H.264"; '' one not known) */
export function codecName(mime: string): string {
    var kind = codecKind(mime);
    return kind === 'video/webm vp9' ? 'VP9' : kind === 'video/mp4 av01' ? 'AV1' : kind === 'video/mp4 avc1' ? 'H.264' : '';
}

/** Why this device plays no HDR now ('' it does), for Settings › HDR: 'screen', its screen shows none (webOS: also
 * where its Media Source plays none, which is where its screen shows none); on Android also 'decoder', no hardware
 * decoder takes HDR; 'player', Settings have Android's own video player off, the one player here that shows HDR;
 * 'app', the app here has no player that shows it (a build without Android's own player) or its shell cannot tell */
export function hdrBlocked(): string {
    var shell = typeof window === 'undefined' ? null : android();
    if (!shell) {
        return hdrSamples(false) ? '' : 'screen';
    }
    if (!shell.hdrTypes && !rangesAs) {
        return 'app';
    }
    if (!screenShows(shell, 'smpte2084') && !screenShows(shell, 'arib-std-b67')) {
        return 'screen';
    }
    return !hdrHere(prefs()) ? (nativeLayer() ? 'player' : 'app') : hdrSamples(true) ? '' : 'decoder';
}

/** Whether the device plays YouTube's HDR10 in VP9 or AV1 at 1080p (and on Android, hlg: its HLG in VP9), asked as
 * its formats are (supported) */
function hdrSamples(hlg: boolean): boolean {
    return supported({ mimeType: 'video/webm; codecs="vp9.2"', width: 1920, height: 1080, fps: 30 }) ||
        supported({ mimeType: 'video/mp4; codecs="av01.0.08M.10.0.110.09.16.09.0"', width: 1920, height: 1080, fps: 30 }) ||
        hlg && supported({ mimeType: 'video/webm; codecs="vp09.02.40.10.01.09.18.09.00"', width: 1920, height: 1080, fps: 30 });
}

/** Android's screen's HDR ranges as Stats for nerds names them ("HDR10, HLG", "none"), where they were asked ('' not
 * yet: nothing is asked for it) */
export function screenRangesName(): string {
    var shell = android();
    var types = rangesAs ? rangesAs.types : ranges;
    return !shell || types === null ? '' : types ? types.toUpperCase().split(',').join(', ') : 'none';
}

/** Settings › Video codec's choices as format kinds without their range (codecKind) */
var CODEC_KINDS: { [codec: string]: string } = { vp9: 'video/webm vp9', av1: 'video/mp4 av01', h264: 'video/mp4 avc1' };
/** A format of each codec that a device playing the codec at all plays: 1080p at 30 fps, in the codec string YouTube
 * gives its 1080p (H.264 High 4.0, AV1 Main 4.0 8-bit), so the device is asked about the codec, not about 4K or 60 fps
 * (H.264 has no more than 1080p here). sizePlays asks the same strings at a format's own size and frame rate: a
 * device that holds a size against the string's level says no there, and its list then counts as whole, as before */
var CODEC_SAMPLES: { [codec: string]: string } = { vp9: 'video/webm; codecs="vp9"', av1: 'video/mp4; codecs="av01.0.08M.08"', h264: 'video/mp4; codecs="avc1.640028"' };

/** Whether this device plays the codec ('vp9', 'av1', 'h264'), asked as its formats are (supported): Settings say so
 * on one it does not play (chosen all the same, videos play as with Auto: preferred) */
export function codecPlays(codec: string): boolean {
    var mime = CODEC_SAMPLES[codec];
    return !!mime && supported({ mimeType: mime, width: 1920, height: 1080, fps: 30 });
}

/** Whether the device plays f's size and frame rate in any codec (in SDR, asked as its formats are: supported): a list
 * that has that size only in formats the device does not play is short of it then (Streams.short) */
function sizePlays(f: any): boolean {
    for (var codec in CODEC_SAMPLES) {
        if (supported({ mimeType: CODEC_SAMPLES[codec], width: f.width, height: f.height, fps: f.fps })) {
            return true;
        }
    }
    return false;
}

/** The formats a start or the quality menu picks from: those of the codec Settings prefer if the video has any, else
 * all (Auto: all). The streams keep every codec, for the fallback ladder's codec step */
export function preferred(videos: Format[]): Format[] {
    var kind = CODEC_KINDS[prefs().codec];
    var mine = kind ? videos.filter(function (f) { return codecKind(f.mime) === kind; }) : [];
    // (played faster than normal, none the decoder would fall behind on: player/pace.ts)
    return pacedVideos(mine.length ? mine : videos);
}

/** The most lines the player plays: 8K, where the device plays it (supported, shown) */
var MAX_LINES = 4320;
/** Auto's highest (the quality setting's default): 4K, as 8K takes ~80 Mbit/s */
export var AUTO_LINES = 2160;
/** A song's art track (its picture the album's cover, standing still) plays no higher than this: its picture is under
 * the player's music screen (player/own-player.ts showMusic), and a tile's preview of it still looks clean */
export var MUSIC_LINES = 360;

/** Whether a video is a song's art track: YouTube's own, made from a label's release (its channel "<artist> - Topic",
 * its description ending "Auto-generated by YouTube.", as YouTube Music marks MUSIC_VIDEO_TYPE_ATV; seen 2026-11-14);
 * told once per video (kept in song) */
export function musicTrack(s: { channel: string; description: string; song?: boolean }): boolean {
    if (s.song === undefined) {
        s.song = / - Topic$/.test(s.channel) || /Auto-generated by YouTube\.\s*$/.test(s.description);
    }
    return s.song;
}

/** An art track's artists as YouTube's TV app names them under the title ("Flying Lotus & Sid Sriram"; three or more:
 * "A, B & C"): from its description's line "<title> · <artist> · <artist>" (YouTube writes it under "Provided to
 * YouTube by"), else its channel without " - Topic" */
export function musicArtists(s: { channel: string; description: string }): string {
    var lines = s.description.split('\n');
    for (var i = 0; i < lines.length && i < 6; i++) {
        var parts = lines[i].split(' · ');
        if (parts.length > 1) {
            var names = parts.slice(1);
            var last = names.pop() as string;
            return names.length ? names.join(', ') + ' & ' + last : last;
        }
    }
    return s.channel.replace(/ - Topic$/, '');
}

/** The highest lines a start may pick and Auto may reach for s: the quality setting's (Auto: AUTO_LINES), an art
 * track's no higher than MUSIC_LINES whatever the setting (its picture is under the music screen) */
export function linesFor(s: { channel: string; description: string }): number {
    var lines = prefs().quality || AUTO_LINES;
    return musicTrack(s) ? Math.min(lines, MUSIC_LINES) : lines;
}
/** The most lines this device shows (0: not known yet): MAX_LINES, on Android at most its display's */
var lines = 0;
/** Whether the device should get this format: up to its lines, by the short side so portrait videos count by width
 * (on Android, formats larger than the display drop frames) */
function shown(f: any): boolean {
    if (!lines) {
        var shell = typeof window === 'undefined' ? null : android();
        lines = Math.min(MAX_LINES, shell ? shell.screenHeight() : MAX_LINES);
    }
    return !f.height || Math.min(f.width || f.height, f.height) <= lines;
}

/** The sharpest storyboard level of a /player reply's storyboards (spec: "base|w#h#count#cols#rows#interval#name#sigh|..."),
 * with the one whose sheets cover the most time as its coarse level; null when there is none with frames over time */
function storyboardOf(boards: any): Storyboard | null {
    var spec: string = boards && boards.playerStoryboardSpecRenderer && boards.playerStoryboardSpecRenderer.spec || '';
    var parts = spec.split('|');
    var best: Storyboard | null = null;
    var widest: Storyboard | null = null;
    for (var i = 1; i < parts.length; i++) {
        var f = parts[i].split('#');
        var level: Storyboard = { base: parts[0], level: i - 1, w: +f[0], h: +f[1], count: +f[2], cols: +f[3], rows: +f[4], interval: +f[5], name: f[6] || '', sigh: f[7] || '' };
        if (level.interval > 0 && level.w > 0 && level.cols > 0 && level.rows > 0) {
            best = !best || level.w > best.w ? level : best;
            widest = !widest || sheetSeconds(level) > sheetSeconds(widest) ? level : widest;
        }
    }
    if (best && widest && sheetSeconds(widest) > sheetSeconds(best)) {
        best.coarse = widest;
    }
    return best;
}

/** How long one of sb's sheets covers (s) */
export function sheetSeconds(sb: Storyboard): number {
    return sb.cols * sb.rows * sb.interval / 1000;
}

/** A frame of a storyboard: its sheet's address and its column and row there */
export interface StoryboardFrame {
    url: string;
    col: number;
    row: number;
}

/** Where the frame at t (s) is */
export function storyboardFrame(sb: Storyboard, t: number): StoryboardFrame {
    var index = Math.max(0, Math.min(sb.count - 1, Math.floor(t * 1000 / sb.interval)));
    var per = sb.cols * sb.rows;
    var at = index % per;
    var url = sb.base.replace('$L', String(sb.level)).replace('$N', sb.name.replace('$M', String(Math.floor(index / per))));
    return { url: url + (sb.sigh ? '&sigh=' + sb.sigh : ''), col: at % sb.cols, row: Math.floor(at / sb.cols) };
}

/** The video's uploaded and auto-generated subtitles */
function captionsOf(list: any): Caption[] {
    return (list.captionTracks || []).filter(function (t: any) { return t.baseUrl; }).map(function (t: any) {
        var said = text(t.name) || t.languageCode || '';
        var asr = t.kind === 'asr';
        // In another app language its language's name there, a track's own name after YouTube's " - " kept
        var dash = said.indexOf(' - ');
        var name = ours(said, t.languageCode || '');
        if (name !== said && dash >= 0) {
            name += said.slice(dash);
        }
        return { url: t.baseUrl + '&fmt=vtt', language: t.languageCode || '', name: asr && !/auto/i.test(name) ? tr('{1} (auto-generated)', name) : name,
            kind: asr ? 'asr' : 'own' } as Caption;
    });
}

/** The app is in English, as the player request is asked (YouTube's names and notices from it shown as they come) */
function inEnglish(): boolean {
    return language() === 'en';
}

/** A track's name: YouTube's in English (the player request's language), else its language's in the app's language
 * (YouTube's for a language not known here) */
function ours(said: string, code: string): string {
    return inEnglish() || !code ? said : trackName(code) || said;
}

/** A format's tag (YouTube's xtags: a base64 list of key and value pairs, e.g. acont=dubbed-auto, drc=1; '' none) */
function xtag(xtags: string, key: string): string {
    var b = paramBytes(xtags);
    // Each pair: field 1 (0x0a), its length, then field 1 the key and field 2 (0x12) the value, each with its length
    for (var at = 0; at + 1 < b.length && b.charCodeAt(at) === 0x0a; at += 2 + b.charCodeAt(at + 1)) {
        var pair = b.substr(at + 2, b.charCodeAt(at + 1));
        var keyLength = pair.charCodeAt(1);
        if (pair.charCodeAt(0) === 0x0a && pair.substr(2, keyLength) === key && pair.charCodeAt(2 + keyLength) === 0x12) {
            return pair.substr(4 + keyLength, pair.charCodeAt(3 + keyLength));
        }
    }
    return '';
}

/** The translation source: uploaded English, else another uploaded track, else the auto-generated track of the
 * default audio (a dubbed video has one per dub, timed to that dub, so it is taken from the default audio's list) */
function translationsOf(list: any): Translations | null {
    var all: any[] = list.captionTracks || [];
    var usable = function (t: any): boolean { return !!t && !!t.baseUrl && !!t.isTranslatable; };
    var own = all.filter(function (t) { return usable(t) && t.kind !== 'asr'; });
    var sound = (list.audioTracks || [])[list.defaultAudioTrackIndex || 0];
    var heard = (sound && sound.captionTrackIndices || []).map(function (i: number) { return all[i]; }).filter(usable)[0] || null;
    var from = own.filter(function (t) { return base(t.languageCode || '') === 'en'; })[0] || own[0] || heard || all.filter(usable)[0];
    var to = (list.translationLanguages || []).filter(function (l: any) { return !!l.languageCode; }).map(function (l: any) {
        return { code: l.languageCode, name: text(l.languageName) };
    });
    return from && to.length ? { from: from.baseUrl, to: to, heard: heard && heard.kind === 'asr' ? heard.languageCode || '' : '' } : null;
}

/** A video's subtitles for the lists: uploaded, auto-generated, and YouTube translations for the Settings languages
 * it lacks. Settings languages first (each in KINDS order), the rest in YouTube's order. Built on each call, since
 * Settings can change while the streams are cached. */
export function captionList(s: Streams): Caption[] {
    var wanted = subtitleLanguages();
    var captions = s.captions.slice();
    var t = s.translations;
    if (t) {
        var source = captions.filter(function (c) { return c.url === t!.from + '&fmt=vtt'; })[0];
        t.to.forEach(function (l) {
            // Another dub's auto-generated track is timed to that dub, so it does not count
            var has = captions.some(function (c) { return c.kind === 'own' && sameLanguage(c.language, l.code); }) || !!t!.heard && sameLanguage(t!.heard, l.code);
            if (wanted.indexOf(l.code) >= 0 && !has) {
                captions.push({ url: t!.from + '&fmt=vtt&tlang=' + l.code, language: l.code, name: tr('{1} (auto-translated)', ours(l.name, l.code)), kind: 'translated',
                    source: source });
            }
        });
    }
    var rank = function (c: Caption): number {
        var at = wanted.indexOf(c.language);
        if (at < 0) {
            at = wanted.indexOf(base(c.language));
        }
        return (at < 0 ? wanted.length : at) * 3 + KINDS.indexOf(c.kind);
    };
    // By rank, else YouTube's order (by the English names), in another app language by the names there (sort is not
    // stable here)
    var named = !inEnglish();
    var order = captions.map(function (c, i) { return { c: c, rank: rank(c), i: i }; });
    order.sort(function (a, b) {
        return a.rank - b.rank || (named ? languageOrder(a.c.language) - languageOrder(b.c.language) || (a.c.name < b.c.name ? -1 : a.c.name > b.c.name ? 1 : 0) : 0) ||
            a.i - b.i;
    });
    return order.map(function (o) { return o.c; });
}

/** Whether language matches code: equal, or code has no region ("en") and language is a regional variant ("en-GB") */
function sameLanguage(language: string, code: string): boolean {
    return language === code || code.indexOf('-') < 0 && base(language) === code;
}

/** Subtitles in a language: exact match, else the same base language ("pt-PT": "pt"); uploaded first, as captionList
 * orders them ('' or none: null) */
export function captionIn(captions: Caption[], language: string): Caption | null {
    return language ? captions.filter(function (c) { return c.language === language; })[0] ||
        captions.filter(function (c) { return base(c.language) === base(language); })[0] || null : null;
}

/** "en" of "en-GB" */
export function base(language: string): string {
    return language.split('-')[0];
}


/** A format's byte range (none, as a live format's segments are numbered: 0 to -1) */
function rangeOf(r: any): Range {
    return r ? { start: +r.start, end: +r.end } : { start: 0, end: -1 };
}

function formatOf(f: any): Format {
    var eotf = eotfOf(f);
    return {
        itag: f.itag,
        url: f.url,
        mime: f.mimeType + (eotf ? '; eotf=' + eotf : ''),
        width: f.width || 0,
        height: f.height || 0,
        fps: f.fps || 0,
        bitrate: f.averageBitrate || f.bitrate || 0,
        length: +f.contentLength || 0,
        duration: (+f.approxDurationMs || 0) / 1000,
        init: rangeOf(f.initRange),
        index: rangeOf(f.indexRange),
        lmt: String(f.lastModified || ''),
        xtags: f.xtags || '',
        track: f.audioTrack && f.audioTrack.id || '',
        drc: !!f.isDrc,
        channels: +f.audioChannels || 0,
        upscaled: upscaledOf(f),
        premium: /Premium/.test(f.qualityLabel || '')
    };
}

/** Whether a /player reply's format is one of YouTube's "Super resolution" copies: a video uploaded below 1080p,
 * upscaled by YouTube to the heights above its own (since 2025-10; seen 2026-11-25: a 240p upload with 360p, 480p and
 * 720p copies, in VP9 and AV1). Its xtags say so: a base64 protobuf holding the key "sr" with the value "1" */
export function upscaledOf(f: { mimeType?: string; xtags?: string }): boolean {
    return !!f.xtags && (f.mimeType || '').indexOf('video/') === 0 && xtag(f.xtags, 'sr') === '1';
}

/** The format to play: the highest up to maxHeight (0: any), else the lowest. At equal height and frame rate, prefer
 * kind (the codec of the current pipeline, so it can be reused: player/pipeline.ts) */
export function pickFormat(videos: Format[], maxHeight: number, kind?: string): Format | null {
    for (var i = 0; i < videos.length; i++) {
        if (!maxHeight || videos[i].height <= maxHeight) {
            var first = videos[i];
            // (the kept pipeline's kind only where it is the first's range: a video that starts in HDR is not taken
            // back to SDR to save a pipeline, nor the other way)
            var same = kind && hdrOf(kind) === hdrOf(first.mime) ? videos.filter(function (f) {
                return f.height === first.height && f.fps === first.fps && kindOf(f.mime) === kind;
            })[0] : null;
            return same || first;
        }
    }
    return videos.length ? videos[videos.length - 1] : null;
}

/** kindOf's answers by mime, read once each (YouTube's mimes are a few dozen in all; a playing video's formats are
 * asked for theirs every second while its quality follows the connection, player/own-player.ts autoStep, and at every
 * start, preview and quality step: after a mime's first time an ask reads nothing and makes nothing) */
var MIME_KINDS: { [mime: string]: string } = {};

/** A format's container and codec, which decide the Media Source buffer it needs ('video/webm vp9', 'video/mp4 avc1',
 * 'audio/mp4 mp4a'), and an HDR format's range after them ('video/webm vp9 smpte2084'): a TV sets its picture to a
 * pipeline's range when the pipeline is made and keeps it (seen 2026-11-12: an SDR video on an HDR pipeline shown as
 * HDR, and the other way dull), so HDR and SDR, and HDR10 and HLG, are kinds of their own and never share one */
export function kindOf(mime: string): string {
    var kind = MIME_KINDS[mime];
    if (kind === undefined) {
        var eotf = hdrOf(mime);
        kind = MIME_KINDS[mime] = codecKind(mime) + (eotf ? ' ' + eotf : '');
    }
    return kind;
}

/** A format's container and codec without its range ('video/webm vp9' for VP9 in SDR and HDR, under either of
 * YouTube's names for it: "vp9", "vp9.2", "vp09.02..."): what Settings › Video codec chooses by, and a codec's name */
export function codecKind(mime: string): string {
    var m = /^([^;]+);\s*codecs="([^.",]+)/.exec(mime);
    return m ? m[1] + ' ' + (m[2] === 'vp09' ? 'vp9' : m[2]) : mime;
}

/** An HDR format's range as its mime (or a kind) names it: 'smpte2084' (HDR10), 'arib-std-b67' (HLG); '' SDR */
export function hdrOf(mime: string): string {
    // (nearly every format asked about is in SDR, and a sort asks at every comparison: nothing is made for those)
    var m = /(?:; eotf=| )(smpte2084|arib-std-b67)$/.exec(mime);
    return m ? m[1] : '';
}

/** A 10-bit format in a range the player does not know (neither HDR10's nor HLG's: YouTube has none, 2026-11): never
 * played, with HDR on or off (eotfOf) */
export var ODD_RANGE = 'other';

/** A /player reply's format's range, as TVs' Media Sources name it (their eotf): 'smpte2084' (PQ: HDR10),
 * 'arib-std-b67' (HLG), '' (SDR). By what YouTube says of its colours (colorInfo's transfer); where it says nothing,
 * by the codec's own word: VP9 profile 2 ("vp9.2", "vp09.02...") and a 10-bit AV1 are YouTube's HDR formats, and the
 * long names carry the transfer (16 PQ, 18 HLG; none named: PQ, as nearly all of YouTube's HDR). A 10-bit format in
 * any other range: ODD_RANGE */
export function eotfOf(f: { mimeType?: string; colorInfo?: { transferCharacteristics?: string } }): string {
    var mime = f.mimeType || '';
    if (mime.indexOf('video/') !== 0) {
        return '';
    }
    var parts = ((/codecs="([^"]+)"/.exec(mime) || [])[1] || '').split('.');
    var deep = parts[0] === 'vp9' ? parts[1] === '2' : parts[0] === 'vp09' ? parts[1] === '02' : parts[0] === 'av01' && parts[3] === '10';
    var transfer = f.colorInfo && f.colorInfo.transferCharacteristics || '';
    if (transfer) {
        return /SMPTEST2084/.test(transfer) ? 'smpte2084' : /ARIB_STD_B67/.test(transfer) ? 'arib-std-b67' : deep ? ODD_RANGE : '';
    }
    var named = parts[0] === 'vp09' ? parts[6] : parts[0] === 'av01' ? parts[7] : '';
    return !deep ? '' : named === '18' ? 'arib-std-b67' : !named || named === '16' ? 'smpte2084' : ODD_RANGE;
}
