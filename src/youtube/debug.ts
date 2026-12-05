// The DevTools hooks on window.__bolli (the TV tests use them too): play a video, show a section or a page, the
// screen and its focused tile, the players, the settings and InnerTube requests. Async results go to __bolli.reply
// (null until they come; a failure as { error }).

import { problem } from './core/problems.js';
import { Page, Video } from './api/feed.js';
import { offThreadStats } from './api/off-thread.js';
import { tryLook } from './ui/theme.js';
import { prefs, reloadPrefs, setPref } from './api/prefs.js';
import { forgetStreams, onRawFormats, sabrStreams, streams, Streams, takeLiveAsOver, takeRangesAs, takeSized } from './api/streams.js';
import { identities, innertube, innertubeAs } from './api/youtube.js';
import { keySources } from './api/onesie.js';
import { sabrPolicies, sabrTried } from './api/sabr.js';
import { Cast } from './cast.js';
import { fakeNet } from './core/fake-net.js';
import { OwnPlayer, startFormats } from './player/own-player.js';
import { pipelineStats } from './player/pipeline.js';
import { preloadVideo } from './player/preload.js';
import { pace } from './player/pace.js';
import { soundNow, soundOffset, soundStats } from './player/sound.js';
import { TvApp } from './player/tv-app.js';
import { toast } from './ui/toast.js';

/** What the hooks reach in the app (main.ts): playing a tile's video, a section shown as the rail does (focused), a
 * page opened as its tile does, the visible screen and its focused tile, and the players */
export interface DebugApp {
    play: (video: Video) => void;
    section: (id: string) => void;
    page: (p: Page) => void;
    screen: () => unknown;
    focused: () => Video | null;
    own: OwnPlayer;
    tv: TvApp;
    cast: Cast;
}

export function debugHooks(app: DebugApp): void {
    var debug = (window as unknown as { __bolli: { [name: string]: unknown } }).__bolli;
    /** Puts what asked brings in __bolli.reply */
    var toReply = function (asked: Promise<unknown>): void {
        debug.reply = null;
        asked.then(function (r) { debug.reply = r; }, function (e) { debug.reply = { error: String(e) }; });
    };
    // play(id, t?): plays a video as OK on its tile does (t: start in seconds)
    debug.play = function (id: string, t?: number): void {
        app.play({ id: id, title: id, channel: '', length: '', info: '', start: t });
    };
    // liveAsOver(on): live streams asked for from now on play as one that has ended does (api/streams.ts)
    debug.liveAsOver = takeLiveAsOver;
    // asTv(on): in LG's simulator, this browser's Media Source taken at its word as a TV's (AV1 where it says yes)
    debug.asTv = takeSized;
    // hdrAs(types, decodes?): on Android, for a check in the emulator (its screen shows no HDR), the screen taken to
    // show these HDR ranges ('hdr10,hlg'; '' none) and, given, the decoders to say decodes (true, false) of every HDR
    // format; hdrAs(null): the shell's word again. The formats are asked about anew (api/streams.ts takeRangesAs)
    debug.hdrAs = takeRangesAs;
    // fakeNet(mode): the player's requests from now on answered as a failing line or YouTube would (core/fake-net.ts):
    // 'offline' (no answer for media, streams and the line's probe), 'youtube' (media and streams HTTP 503, the probe
    // asked for real), '403' (the same with HTTP 403), 'refuse' (the streams refused as for a video only YouTube's
    // player plays); '' (or anything else): all real again. Returns the mode set
    debug.fakeNet = fakeNet;
    // own: the app's player; tv: YouTube's TV app hidden in this one (player/tv-app.ts)
    // ahead(id): what a tile of video id resting in focus asks for ahead of its start (player/preload.ts)
    debug.ahead = function (id: string): void {
        preloadVideo(id, 0, '');
    };
    debug.own = app.own;
    debug.tv = app.tv;
    debug.pipes = pipelineStats;
    debug.offThread = offThreadStats;
    // sound: the paced sound's decodes, stretch and nodes (player/sound.ts); pace(): the factor in force (player/pace.ts)
    debug.sound = soundStats;
    debug.pace = pace;
    // soundOffset(ms): the paced sound's output against the picture, set live (player/sound.ts; + later)
    debug.soundOffset = soundOffset;
    // soundNow(): the paced sound's clocks and its place against the video's (player/sound.ts), read only
    debug.soundNow = soundNow;
    debug.cast = app.cast;
    // streams(id): the formats the app's player gets for a video (no URLs)
    debug.streams = function (id: string): void {
        debug.reply = null;
        forgetStreams(id);
        streams(id).then(function (s) {
            debug.reply = { videos: s.videos.map(function (f) { return f.itag + ' ' + f.height + 'p ' + f.mime; }), audios: s.audios.length, start: !!startFormats(s), paid: s.paid || null };
        }, function (e) { debug.reply = { error: e }; });
    };
    // formats(id, signedOnly?): all that YouTube offers for a video, as a guest and as the account (SABR), before the app
    // leaves any out: every field of each format but its addresses (only that it has one) and what tells nothing of its
    // kind (its index's place, its size, length and date), and what the app keeps of them here (two requests; signedOnly:
    // the account's alone, one request: no guest's from an address YouTube asks guests there for a bot check)
    debug.formats = function (id: string, signedOnly?: boolean): void {
        debug.reply = null;
        var out: { [how: string]: unknown } = {};
        var one = function (f: { [field: string]: unknown }): { [field: string]: unknown } {
            var o: { [field: string]: unknown } = {};
            for (var k in f) {
                if (k === 'url' || k === 'signatureCipher' || k === 'cipher') {
                    o['has_' + k] = true;
                } else if (k !== 'initRange' && k !== 'indexRange' && k !== 'lastModified' && k !== 'approxDurationMs' && k !== 'contentLength') {
                    o[k] = f[k];
                }
            }
            return o;
        };
        var ask = function (how: string, asked: () => Promise<Streams>): Promise<void> {
            onRawFormats(function (formats) { out[how] = formats.map(one); });
            return asked().then(function (s) {
                out[how + 'Kept'] = s.videos.map(function (f) { return f.itag; }).concat(s.audios.map(function (t) { return t.format.itag; }));
            }, function (e) { out[how + 'Error'] = e; }).then(function () { onRawFormats(null); });
        };
        forgetStreams(id);
        (signedOnly ? Promise.resolve() : ask('guest', function () { return streams(id, true); })).then(function () {
            return ask('signed', function () { return sabrStreams(id, '', true); });
        }).then(function () { debug.reply = out; });
    };
    // sabrTry({name: value}): the signed-in engine's loading tried otherwise (api/sabr.ts sabrTried: watch, slow,
    // slowAfter, ahead, aheadMb, cut, whole, keepWorker); sabrTry(null): none again.
    // sabrPolicies: the answers' policies while watched
    debug.sabrTry = function (tried: { [name: string]: number } | null): { [name: string]: number } {
        for (var gone in sabrTried) {
            delete sabrTried[gone];
        }
        for (var name in tried || {}) {
            sabrTried[name] = (tried as { [name: string]: number })[name];
        }
        return sabrTried;
    };
    debug.sabrPolicies = sabrPolicies;
    // sabr(id): the formats the signed-in method (SABR) gets for a video and the time it took, or why it failed
    debug.sabr = function (id: string): void {
        debug.reply = null;
        var t0 = Date.now();
        forgetStreams(id);
        sabrStreams(id).then(function (s) {
            debug.reply = { ms: Date.now() - t0, videos: s.videos.map(function (f) { return f.itag; }), audios: s.audios.map(function (t) { return t.format.itag; }) };
        }, function (e) { debug.reply = { ms: Date.now() - t0, error: e }; });
    };
    // section(id): shows a section as the rail does, focused
    // onesieKeys(keep?): Onesie's key sources through the page, whether each gives a key (none shown); keep ('tv',
    // 'android'): that one's kept for the app's next start
    debug.onesieKeys = function (keep?: string): void {
        toReply(keySources(keep));
    };
    debug.section = app.section;
    // innertubeAs(n, endpoint, body): an InnerTube request as the n-th signed-in account
    debug.innertubeAs = function (n: number, endpoint: string, body: { [key: string]: unknown }): void {
        toReply(identities().then(function (got) { return innertubeAs(got.list[n], endpoint, body); }));
    };
    // prefs(), setPref(name, value), reloadPrefs(): read, change and reload the settings (used by tests)
    debug.prefs = prefs;
    debug.setPref = setPref;
    debug.reloadPrefs = reloadPrefs;
    // (a look's part shown without being kept: the TV checks try fonts, colours and icons and leave the settings be)
    debug.tryLook = tryLook;
    // problem(level, kind, text): notes a line for Settings › About › Latest problems (core/problems.ts), as the app does
    debug.problem = problem;
    // toast(text, icon): shows a toast
    debug.toast = toast;
    // innertube(endpoint, body): an InnerTube request as the app makes it (signed in)
    debug.innertube = function (endpoint: string, body: { [key: string]: unknown }): void {
        toReply(innertube(endpoint, body));
    };
    // page(browseId, params?): opens a page as OK on its tile does; screen(): the visible view; focused(): the focused
    // tile's video and page
    debug.page = function (browseId: string, params?: string): void {
        app.page(params ? { browseId: browseId, params: params } : { browseId: browseId });
    };
    debug.screen = app.screen;
    debug.focused = function (): unknown {
        var video = app.focused();
        return video ? { id: video.id, page: video.page || null } : null;
    };
}
