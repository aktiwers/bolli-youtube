package org.bolli.youtube;

import android.os.SystemClock;

import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.HttpDataSource;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.TreeSet;

/** A live stream's segments by SABR, for Segments where the stream's formats have no addresses of their own (the
 * account's streams, which play a live stream where YouTube refuses the guest's request): the page's own
 * src/youtube/player/live-sabr.ts, whose rules these are, measured against YouTube's server on 2026-11-30.
 * Segments asks as it asks a format's address: a kind's segment by the stream's number, or the head's number. One
 * request brings that segment of both kinds (the server sends the sound's with the picture's whatever tracks a
 * request names), so the two kinds' asks for a number share one request: the kind that asks first makes it on its
 * loading thread, the other waits for its answer (and makes it itself where the first was let go meanwhile).
 * A segment that is made is asked by its place in the stream's own time, counted from the last segment the server
 * told the time of (where an answer brings another number than the one asked, its time is the new measure and the
 * ask goes again). One to come is asked as what follows the segment before it, named as held: the server then holds
 * the request until it is made (~5 s); an answer without it is asked again until TIMEOUT_MS.
 * An ad break's cue point comes instead of the segments at its start: it is named from then on, and the ask that
 * brought it goes again at once: the stream's own segments come, no ad.
 * Fails as Segments' own requests: a refusal by its status (403: new streams wanted, as is the server's reload
 * request, whose token the page is told), a network's failing as Net tells it, and SABR's own no (Sabr.Refused:
 * 'protection', 'sabr ...').
 * Its state is its own lock's, never held during a request. */
final class SabrLive {
    /** An ask waits this long for its segment (ms): one to come is held by the server until it is made */
    private static final int TIMEOUT_MS = 30000;
    /** An answer without the segment asked for is asked again at once this many times where it says why (another
     * address, an ad break's cue point, another segment's time); else, and after them, after the server's wait and at
     * least EMPTY_MS */
    private static final int AGAIN = 3;
    private static final int EMPTY_MS = 1000;
    /** A segment asked by one kind is kept for the other this far along the stream (ms; the page's KEEP_MS) */
    private static final long KEEP_MS = 20000;
    /** The ad breaks named in a request at most */
    private static final int ADS = 8;
    /** A part that is not media is no larger than this (a larger one is read past), and a segment no larger than this */
    private static final int PART_MOST = 1024 * 1024;
    private static final int SEGMENT_MOST = 64 * 1024 * 1024;

    /** A Segments' ask on its way here, let go from another thread (Numbered.cut, the video's stop) */
    static final class Asked {
        final DataSpec spec;
        private volatile boolean cut;
        private volatile Net.Http http;
        private volatile Joint on;

        Asked(DataSpec spec) {
            this.spec = spec;
        }

        /** From any thread: its request cut where it waits or reads, its wait for the other kind's request ended */
        void cut() {
            cut = true;
            Net.cut(http, false);
            synchronized (this) {
                notifyAll();
            }
            Joint joint = on;
            if (joint != null) {
                synchronized (joint) {
                    joint.notifyAll();
                }
            }
        }

        /** Its request is over on its own thread (its answer read out, or left) */
        void end() {
            Net.end(http);
            http = null;
        }
    }

    /** A segment asked for both kinds: which kind took it (0 the sound, 1 the picture), whether a thread asks for it
     * now, and what came: each kind's bytes, or the failure. Guarded by itself */
    private static final class Joint {
        final String key;
        final int sq;
        final boolean[] taken = new boolean[2];
        boolean running;
        boolean done;
        byte[][] data;
        IOException error;

        Joint(String key, int sq) {
            this.key = key;
            this.sq = sq;
        }
    }

    /** A segment an answer brought: its bytes in an array of the length its header tells, read into it straight from
     * the answer (gathered in one that grows as they come, each byte was copied four or five times on its way and
     * three to four times the segment left as garbage, every few seconds for as long as the stream plays); in one that
     * grows (more) only where no length is told, or more comes than was told */
    private static final class Piece {
        final Wire.Header header;
        private byte[] data;
        private int size;
        private ByteArrayOutputStream more;

        Piece(Wire.Header header) {
            this.header = header;
            if (header.length > 0 && header.length <= SEGMENT_MOST) {
                data = new byte[(int) header.length];
            }
        }

        int size() {
            return more != null ? more.size() : size;
        }

        /** Takes up to most (> 0) of the answer's bytes; how many it took, -1: the answer ended */
        int take(InputStream in, long most, byte[] scratch) throws IOException {
            if (more == null && data != null && size + most <= data.length) {
                int read = in.read(data, size, (int) most);
                if (read > 0) {
                    size += read;
                }
                return read;
            }
            if (more == null) {
                more = new ByteArrayOutputStream(size + scratch.length);
                if (data != null) {
                    more.write(data, 0, size);
                    data = null;
                }
            }
            int read = in.read(scratch, 0, (int) Math.min(most, scratch.length));
            if (read > 0) {
                more.write(scratch, 0, read);
            }
            return read;
        }

        /** Its bytes (the array it read them into, where that came full) */
        byte[] whole() {
            if (more != null) {
                return more.toByteArray();
            }
            return data == null ? new byte[0] : size == data.length ? data : Arrays.copyOf(data, size);
        }
    }

    /** What an answer told */
    private static final class Answer {
        final List<Piece> segments = new ArrayList<>();
        Wire.Live live;
        long backoffMs;
        byte[] cookie;
        final List<Wire.Context> contexts = new ArrayList<>();
        Wire.Sending sending;
        int protection;
        String redirect = "";
        String error = "";
        boolean reload;
        String reloadToken = "";
        final List<Wire.Ad> ads = new ArrayList<>();
        final List<String> adsOver = new ArrayList<>();
    }

    private final String agent;
    private final long segmentMs;
    private String url;
    private byte[] config;
    private JSONObject client;
    /** Counts the renewals: an answer to a request from before one tells the playback after it nothing */
    private int playback;
    private byte[] cookie;
    private final TreeMap<Integer, byte[]> contexts = new TreeMap<>();
    private final TreeSet<Integer> active = new TreeSet<>();
    private final List<Wire.Ad> ads = new ArrayList<>();
    private int rn;
    /** The segment the server last told the time of: its number and start (ms); none yet: knownSq -1 */
    private int knownSq = -1;
    private long knownMs;
    private int head = -1;
    private final List<Joint> joints = new ArrayList<>();
    /** The formats the two kinds play now (the last each asked a segment of) */
    private Sent video;
    private Sent audio;
    /** For the page, each told once (report): the token a server's reload request came with, the address it moved to */
    private String token;
    private String moved;

    SabrLive(String agent, JSONObject sabr, Sent video, Sent audio, double segmentS) throws JSONException {
        this.agent = agent;
        this.video = video;
        this.audio = audio;
        segmentMs = Math.max(1, Math.round(segmentS * 1000));
        take(sabr);
    }

    /** The streams' address, config and client taken: all of them, or (what the page sent cannot be read) none */
    private void take(JSONObject sabr) throws JSONException {
        String address = sabr.getString("url");
        JSONObject as = sabr.getJSONObject("client");
        byte[] decoded;
        try {
            decoded = Sabr.config(sabr);
        } catch (IllegalArgumentException e) {
            throw new JSONException("live sabr: config is not base64");
        }
        url = address;
        config = decoded;
        client = as;
    }

    /** New streams for the same formats (the address expired): asked there from now on, as a playback of its own */
    synchronized void renew(JSONObject sabr) throws JSONException {
        take(sabr);
        playback++;
        cookie = null;
        contexts.clear();
        active.clear();
    }

    /** The format a kind plays from now on (a quality picked: the picture's segments are asked of it) */
    synchronized void plays(Sent format) {
        boolean changed = format.video ? format != video : format != audio;
        if (format.video) {
            video = format;
        } else {
            audio = format;
        }
        if (changed && !joints.isEmpty()) {
            String suffix = " " + video.itag + " " + audio.itag;
            for (Iterator<Joint> each = joints.iterator(); each.hasNext();) {
                if (!each.next().key.endsWith(suffix)) {
                    each.remove();
                }
            }
        }
    }

    /** The session's part of the player's report (native.ts: Report), each thing once */
    synchronized void report(StringBuilder s) {
        if (token != null) {
            s.append(",token:").append(JSONObject.quote(token));
            token = null;
        }
        if (moved != null) {
            s.append(",url:").append(JSONObject.quote(moved));
            moved = null;
        }
    }

    /** The head's number: the sound's latest asked alone */
    int head(Asked asked) throws IOException {
        for (;;) {
            byte[] body;
            String to;
            int in;
            synchronized (this) {
                Wire.Ask ask = ask(video, audio, 1, Wire.HEAD);
                body = Wire.request(ask);
                to = Net.on(url) + "&rn=" + (++rn);
                in = playback;
            }
            Answer a = request(to, body, true, asked, in);
            if (a == null) {
                continue;
            }
            if (a.live == null || a.live.head <= 0) {
                throw new IOException("live sabr: no head told");
            }
            return a.live.head;
        }
    }

    /** Segment sq of the picture's format or the sound's (isVideo), as they play now: its bytes. made: the segment
     * exists (no data for a while is then a stuck network) */
    byte[] segment(boolean isVideo, int sq, boolean made, Asked asked) throws IOException {
        int which = isVideo ? 1 : 0;
        Joint joint = null;
        Sent v;
        Sent a;
        synchronized (this) {
            v = video;
            a = audio;
            String key = sq + " " + v.itag + " " + a.itag;
            for (Joint one : joints) {
                if (one.key.equals(key) && !one.taken[which]) {
                    joint = one;
                    break;
                }
            }
            if (joint == null) {
                // (what was asked elsewhere in the stream and not taken by both kinds is of no use any more: a jump)
                long near = (KEEP_MS + segmentMs - 1) / segmentMs;
                for (Iterator<Joint> each = joints.iterator(); each.hasNext();) {
                    if (Math.abs(each.next().sq - sq) > near) {
                        each.remove();
                    }
                }
                joint = new Joint(key, sq);
                joints.add(joint);
            }
            joint.taken[which] = true;
            if (joint.taken[0] && joint.taken[1]) {
                joints.remove(joint);
            }
        }
        asked.on = joint;
        boolean got = false;
        try {
            for (;;) {
                synchronized (joint) {
                    while (joint.running && !joint.done && !asked.cut) {
                        try {
                            joint.wait();
                        } catch (InterruptedException e) {
                            throw new InterruptedIOException("live sabr: let go");
                        }
                    }
                    if (asked.cut) {
                        throw new InterruptedIOException("live sabr: let go");
                    }
                    if (joint.done) {
                        if (joint.error != null) {
                            // (the other kind's thread met it: told on as that one's, its kind kept in the causes)
                            throw new IOException("live sabr: " + joint.error.getMessage(), joint.error);
                        }
                        got = true;
                        byte[] out = joint.data[which];
                        joint.data[which] = null;
                        return out;
                    }
                    joint.running = true;
                }
                try {
                    byte[][] data = pair(v, a, sq, made, asked);
                    byte[] out = data[which];
                    data[which] = null;
                    synchronized (joint) {
                        joint.data = data;
                        joint.done = true;
                    }
                    got = true;
                    return out;
                } catch (IOException | RuntimeException e) {
                    // Let go on this side (a jump, a quality picked, the stop): the other kind, where it waits for
                    // it, asks for it itself. A failure is both kinds', and the next ask for it one anew
                    if (!(asked.cut || e instanceof InterruptedIOException)) {
                        synchronized (joint) {
                            joint.error = e instanceof IOException ? (IOException) e : new IOException(e);
                            joint.done = true;
                        }
                        synchronized (this) {
                            joints.remove(joint);
                        }
                    }
                    throw e;
                } finally {
                    // (however it ended, an Error too: the other kind is not left waiting for a request nobody makes)
                    synchronized (joint) {
                        joint.running = false;
                        joint.notifyAll();
                    }
                }
            }
        } finally {
            asked.on = null;
            // Left without it and not failed (let go): this kind's next ask for the segment takes the same one up
            // again, with the other kind where that holds it too, not a request of its own beside it
            if (!got) {
                synchronized (this) {
                    boolean failed;
                    synchronized (joint) {
                        failed = joint.done && joint.error != null;
                    }
                    if (!failed) {
                        joint.taken[which] = false;
                        if (!joints.contains(joint)) {
                            joints.add(joint);
                        }
                    }
                }
            }
        }
    }

    /** Segment sq of both kinds (the sound's bytes, the picture's): asked until an answer brings it */
    private byte[][] pair(Sent v, Sent a, int sq, boolean made, Asked asked) throws IOException {
        long began = SystemClock.elapsedRealtime();
        int quick = 0;
        for (;;) {
            byte[] body;
            String to;
            int in;
            boolean coming;
            synchronized (this) {
                // To come: what follows the segment before it. (the head's number is the server's latest answer's)
                coming = head >= 0 && sq > head;
                Wire.Ask ask = ask(v, a, 0, timeOf(coming ? sq - 1 : sq) + segmentMs / 2);
                if (coming) {
                    ask.buffered.add(new Wire.Run(ask.video, timeOf(sq - 1), segmentMs, sq - 1, sq - 1));
                    ask.buffered.add(new Wire.Run(ask.audio, timeOf(sq - 1), segmentMs, sq - 1, sq - 1));
                }
                body = Wire.request(ask);
                to = Net.on(url) + "&rn=" + (++rn);
                in = playback;
            }
            Answer got = request(to, body, made && !coming, asked, in);
            if (got == null) {
                continue;
            }
            byte[] picture = null;
            byte[] sound = null;
            boolean other = false;
            for (Piece piece : got.segments) {
                if (piece.header.number != sq) {
                    other = true;
                } else if (piece.header.itag == v.itag) {
                    picture = piece.whole();
                } else if (piece.header.itag == a.itag) {
                    sound = piece.whole();
                }
            }
            if (picture != null && sound != null) {
                return new byte[][] { sound, picture };
            }
            boolean why = !got.redirect.isEmpty() || !got.ads.isEmpty() || other;
            if (why && ++quick <= AGAIN) {
                continue;
            }
            if (SystemClock.elapsedRealtime() - began >= TIMEOUT_MS) {
                throw new IOException("live sabr: segment " + sq + " did not come");
            }
            long wait = Math.max(got.backoffMs, EMPTY_MS);
            synchronized (asked) {
                if (!asked.cut && wait > 0) {
                    try {
                        asked.wait(wait);
                    } catch (InterruptedException e) {
                        throw new InterruptedIOException("live sabr: let go");
                    }
                }
            }
            if (asked.cut) {
                throw new InterruptedIOException("live sabr: let go");
            }
        }
    }

    /** A request's ask at playerMs for tracks of the formats v and a (the lock held) */
    private Wire.Ask ask(Sent v, Sent a, int tracks, long playerMs) {
        Wire.Ask ask = new Wire.Ask();
        ask.playerMs = playerMs;
        ask.tracks = tracks;
        ask.video = Sabr.id(v);
        ask.audio = Sabr.id(a);
        ask.height = v.height;
        ask.audioTrack = a.track;
        ask.drc = a.drc;
        ask.config = config;
        Sabr.client(ask, client);
        ask.cookie = cookie;
        for (Map.Entry<Integer, byte[]> context : contexts.entrySet()) {
            if (active.contains(context.getKey())) {
                ask.contextTypes.add(context.getKey());
                ask.contextValues.add(context.getValue());
            } else {
                ask.unsent.add(context.getKey());
            }
        }
        ask.ads.addAll(ads);
        return ask;
    }

    /** Segment sq's start in the stream's own time (ms), counted from the last one the server told the time of (the
     * lock held) */
    private long timeOf(int sq) {
        return knownSq < 0 ? 0 : Math.max(0, knownMs + (sq - knownSq) * segmentMs);
    }

    /** One request and its answer, read whole; what it tells beyond its segments taken note of. watched: no data for a
     * while is a stuck network (else it waits for a segment to come). Null: it was asked before a renewal, and tells
     * the playback after it nothing (asked again there) */
    private Answer request(String to, byte[] body, boolean watched, Asked asked, int in) throws IOException {
        Net.Http http = Net.toH2(to, agent, !watched);
        asked.http = http;
        boolean answered = false;
        Answer a = new Answer();
        try {
            // (let go since it was looked at: a cut made meanwhile found no request)
            if (asked.cut) {
                throw new InterruptedIOException("live sabr: let go");
            }
            // As the page's request from youtube.com's own page
            http.post(body);
            http.header("Origin", "https://www.youtube.com");
            http.header("Referer", "https://www.youtube.com/");
            int status = http.status();
            answered = true;
            if (status < 200 || status >= 300) {
                throw new HttpDataSource.InvalidResponseCodeException(status, http.message(), null, http.headers(), asked.spec, new byte[0]);
            }
            read(new BufferedInputStream(http.body(), 65536), a);
        } catch (IOException e) {
            // (no answer, or its line cut or stalled: its network passed over, the request asked of the next at once
            // where there is one; one let go from this side is no network's failing)
            throw asked.cut || e instanceof Wire.Ended && answered ? e : Net.failed(to, e, watched);
        } finally {
            asked.end();
        }
        synchronized (this) {
            if (in != playback) {
                return null;
            }
            took(a);
        }
        if (!a.error.isEmpty()) {
            throw new Sabr.Refused("sabr " + a.error, "live sabr answer");
        }
        if (a.reload) {
            // (new streams wanted: told as an address refused, which the page renews, with the token it is told of)
            throw new HttpDataSource.InvalidResponseCodeException(403, "live sabr: reload wanted", null, new HashMap<>(), asked.spec, new byte[0]);
        }
        if (a.protection == 3) {
            throw new Sabr.Refused("protection", "live sabr answer");
        }
        return a;
    }

    /** An answer's parts read into a */
    private static void read(InputStream in, Answer a) throws IOException {
        Map<Integer, Piece> open = new HashMap<>();
        byte[] scratch = new byte[32768];
        for (;;) {
            long type = Wire.number(in);
            if (type < 0) {
                return;
            }
            long size = Wire.number(in);
            if (size < 0) {
                throw new Wire.Ended("answer cut in a part's head");
            }
            if (type == Wire.MEDIA) {
                if (size < 1) {
                    continue;
                }
                int id = in.read();
                if (id < 0) {
                    throw new Wire.Ended("answer cut in a part");
                }
                Piece piece = open.get(id);
                long left = size - 1;
                if (piece == null || piece.size() + left > SEGMENT_MOST) {
                    Wire.skip(in, left, scratch);
                    continue;
                }
                while (left > 0) {
                    int read = piece.take(in, left, scratch);
                    if (read < 0) {
                        throw new Wire.Ended("answer cut in a part");
                    }
                    left -= read;
                }
                continue;
            }
            if (size > PART_MOST) {
                Wire.skip(in, size, scratch);
                continue;
            }
            byte[] p = Wire.bytes(in, (int) size);
            switch ((int) type) {
                case Wire.MEDIA_HEADER:
                    Wire.Header header = new Wire.Header(p);
                    if (!header.init) {
                        open.put(header.id, new Piece(header));
                    }
                    break;
                case Wire.MEDIA_END:
                    Piece whole = p.length > 0 ? open.remove(p[0] & 0xff) : null;
                    if (whole != null) {
                        a.segments.add(whole);
                    }
                    break;
                case Wire.LIVE_METADATA:
                    a.live = new Wire.Live(p);
                    break;
                case Wire.CUEPOINT_LIST:
                    Wire.cues(p, a.ads, a.adsOver);
                    break;
                case Wire.NEXT_REQUEST_POLICY:
                    Wire.Policy policy = new Wire.Policy(p);
                    a.backoffMs = policy.backoffMs;
                    if (policy.cookie != null) {
                        a.cookie = policy.cookie;
                    }
                    break;
                case Wire.STREAM_PROTECTION_STATUS:
                    a.protection = Wire.protection(p);
                    break;
                case Wire.SABR_REDIRECT:
                    a.redirect = Wire.redirect(p);
                    break;
                case Wire.SABR_ERROR:
                    a.error = Wire.error(p);
                    break;
                case Wire.RELOAD_PLAYER_RESPONSE:
                    a.reload = true;
                    a.reloadToken = Wire.reloadToken(p);
                    break;
                case Wire.SABR_CONTEXT_UPDATE:
                    a.contexts.add(new Wire.Context(p));
                    break;
                case Wire.SABR_CONTEXT_SENDING_POLICY:
                    a.sending = new Wire.Sending(p);
                    break;
                default:
                    break;
            }
        }
    }

    /** What an answer tells beyond its segments (the lock held) */
    private void took(Answer a) {
        if (a.cookie != null) {
            cookie = a.cookie;
        }
        for (Wire.Context context : a.contexts) {
            contexts.put(context.type, context.value);
            if (context.byDefault) {
                active.add(context.type);
            }
        }
        if (a.sending != null) {
            active.addAll(a.sending.start);
            active.removeAll(a.sending.stop);
            for (int type : a.sending.discard) {
                contexts.remove(type);
            }
        }
        if (!a.redirect.isEmpty()) {
            url = a.redirect;
            moved = a.redirect;
        }
        if (a.reload) {
            token = a.reloadToken;
        }
        if (a.live != null && a.live.head > 0) {
            head = Math.max(head, a.live.head);
            knownSq = a.live.head;
            knownMs = a.live.headMs;
        }
        for (Piece piece : a.segments) {
            // (the head the server names lags what it sends: a segment that came is made)
            head = Math.max(head, piece.header.number);
            // (a segment of the picture's: its start is the stream's time to the millisecond; the sound's lies a frame
            // off, and is taken only where none is known)
            if (piece.header.itag == video.itag || knownSq < 0) {
                knownSq = piece.header.number;
                knownMs = piece.header.startMs;
            }
        }
        for (String over : a.adsOver) {
            for (Iterator<Wire.Ad> each = ads.iterator(); each.hasNext();) {
                if (each.next().id.equals(over)) {
                    each.remove();
                }
            }
        }
        for (Wire.Ad ad : a.ads) {
            boolean known = false;
            for (Wire.Ad one : ads) {
                known = known || one.id.equals(ad.id);
            }
            if (!known) {
                ads.add(ad);
            }
        }
        while (ads.size() > ADS) {
            ads.remove(0);
        }
    }
}
