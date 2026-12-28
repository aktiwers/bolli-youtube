package org.bolli.youtube;

import android.util.Pair;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.Timeline;
import androidx.media3.common.TrackGroup;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.exoplayer.RendererCapabilities;
import androidx.media3.exoplayer.RendererConfiguration;
import androidx.media3.exoplayer.source.MediaSource.MediaPeriodId;
import androidx.media3.exoplayer.source.TrackGroupArray;
import androidx.media3.exoplayer.source.chunk.Chunk;
import androidx.media3.exoplayer.source.chunk.MediaChunk;
import androidx.media3.exoplayer.source.chunk.MediaChunkIterator;
import androidx.media3.exoplayer.trackselection.BaseTrackSelection;
import androidx.media3.exoplayer.trackselection.ExoTrackSelection;
import androidx.media3.exoplayer.trackselection.MappingTrackSelector;

import java.util.Arrays;
import java.util.List;

/** The page picks what plays: of a video's formats (each a track: Sent.id) the one it names, a switch taken in place.
 * The player loads on in the format wanted when it next asks, so a switch shows where what is loaded ends; one asked
 * nearer has what is loaded past that point let go and loaded again in the new format (as the player's own adaptive
 * choice replaces what it loaded: no stop, the decoder kept). */
final class Picker extends MappingTrackSelector {
    /** A kind's wish: the format wanted, and how far past the picture what is loaded in another is let go (us; -1:
     * nothing let go). Set by the app's thread, read by the player's */
    static final class Wish {
        volatile String id = "";
        volatile long aheadUs = -1;
        /** The formats the player chooses among now (those the device plays, and the one wanted when it chose) */
        volatile List<String> among = Arrays.asList();
    }

    final Wish video = new Wish();
    /** The video's SABR session, where its streams come that way (null: a guest's, a live stream's, a protected one's) */
    volatile Sabr session;
    final Wish audio = new Wish();
    private volatile TrackSelectionParameters parameters = new TrackSelectionParameters.Builder()
            .setMaxVideoSize(MAX_VIDEO_WIDTH, MAX_VIDEO_HEIGHT)
            .setMaxVideoFrameRate((int) MAX_VIDEO_FPS)
            .build();

    @Override
    public boolean isSetParametersSupported() {
        return true;
    }

    @Override
    public TrackSelectionParameters getParameters() {
        return parameters;
    }

    @Override
    public void setParameters(TrackSelectionParameters parameters) {
        this.parameters = parameters;
        invalidate();
    }

    /** A wish's format was set: one the player does not choose among (the device is not known to play it) has it
     * choose anew, with that one in (its stream of that kind made again: a stand, where a format among them is taken
     * with none) */
    void taken(Wish wish) {
        if (!wish.among.contains(wish.id)) {
            invalidate();
        }
    }

    @Override
    protected Pair<RendererConfiguration[], ExoTrackSelection[]> selectTracks(MappedTrackInfo info, int[][][] supports, int[] mixed,
            MediaPeriodId period, Timeline timeline) {
        int count = info.getRendererCount();
        RendererConfiguration[] configurations = new RendererConfiguration[count];
        ExoTrackSelection[] selections = new ExoTrackSelection[count];
        for (int i = 0; i < count; i++) {
            int type = info.getRendererType(i);
            TrackGroupArray groups = info.getTrackGroups(i);
            // (a video has one group of each kind, which one renderer gets)
            if (groups.length == 0 || type != C.TRACK_TYPE_VIDEO && type != C.TRACK_TYPE_AUDIO) {
                continue;
            }
            Wish wish = type == C.TRACK_TYPE_VIDEO ? video : audio;
            TrackGroup group = groups.get(0);
            int[] tracks = playable(group, supports[i][0], wish.id, type == C.TRACK_TYPE_VIDEO, parameters);
            String[] ids = new String[tracks.length];
            for (int t = 0; t < tracks.length; t++) {
                ids[t] = group.getFormat(tracks[t]).id;
            }
            wish.among = Arrays.asList(ids);
            selections[i] = new Chosen(group, tracks, wish);
            configurations[i] = RendererConfiguration.DEFAULT;
        }
        return Pair.create(configurations, selections);
    }

    /** Max video resolution (1920x1080) and frame rate (60 fps) enforced via TrackSelectionParameters */
    static final int MAX_VIDEO_WIDTH = 1920;
    static final int MAX_VIDEO_HEIGHT = 1080;
    static final float MAX_VIDEO_FPS = 60f;

    /** Whether a video format stays within the configured TrackSelectionParameters limit */
    private static boolean withinVideoLimit(Format format, TrackSelectionParameters params) {
        int maxW = params.maxVideoWidth > 0 && params.maxVideoWidth < Integer.MAX_VALUE ? params.maxVideoWidth : MAX_VIDEO_WIDTH;
        int maxH = params.maxVideoHeight > 0 && params.maxVideoHeight < Integer.MAX_VALUE ? params.maxVideoHeight : MAX_VIDEO_HEIGHT;
        int maxFps = params.maxVideoFrameRate > 0 && params.maxVideoFrameRate < Integer.MAX_VALUE ? params.maxVideoFrameRate : (int) MAX_VIDEO_FPS;
        int maxShort = Math.min(maxW, maxH);
        int maxLong = Math.max(maxW, maxH);
        boolean underSize = true;
        if (format.width > 0 && format.height > 0) {
            int shortSide = Math.min(format.width, format.height);
            int longSide = Math.max(format.width, format.height);
            underSize = shortSide <= maxShort && longSide <= maxLong;
        } else if (format.height > 0) {
            underSize = format.height <= maxShort;
        }
        boolean underFps = format.frameRate <= 0f || Math.floor(format.frameRate) <= maxFps;
        return underSize && underFps;
    }

    private static boolean isPreferredHardwareCodec(Format format, boolean isVideo) {
        String mime = format.sampleMimeType != null ? format.sampleMimeType : "";
        return isVideo ? "video/avc".equalsIgnoreCase(mime) : "audio/mp4a-latm".equalsIgnoreCase(mime);
    }

    /** The group's tracks the device plays within the video limit (preferring AVC/H.264 + AAC hardware codecs), and
     * the wanted one when within the limit; falls back to supported tracks if none meet the limit */
    private static int[] playable(TrackGroup group, int[] supports, String wanted, boolean isVideo, TrackSelectionParameters params) {
        int[] tracks = new int[group.length];
        int count = 0;
        for (int i = 0; i < group.length; i++) {
            Format format = group.getFormat(i);
            boolean allowed = !isVideo || withinVideoLimit(format, params);
            if (allowed && isPreferredHardwareCodec(format, isVideo)
                    && (RendererCapabilities.getFormatSupport(supports[i]) == C.FORMAT_HANDLED || wanted.equals(format.id))) {
                tracks[count++] = i;
            }
        }
        if (count == 0) {
            for (int i = 0; i < group.length; i++) {
                Format format = group.getFormat(i);
                boolean allowed = !isVideo || withinVideoLimit(format, params);
                if (allowed && (RendererCapabilities.getFormatSupport(supports[i]) == C.FORMAT_HANDLED || wanted.equals(format.id))) {
                    tracks[count++] = i;
                }
            }
        }
        if (count == 0 && isVideo) {
            for (int i = 0; i < group.length; i++) {
                if (RendererCapabilities.getFormatSupport(supports[i]) == C.FORMAT_HANDLED || wanted.equals(group.getFormat(i).id)) {
                    tracks[count++] = i;
                }
            }
        }
        // (none: the first, which fails as a format the device does not play)
        if (count == 0) {
            tracks[count++] = 0;
        }
        return Arrays.copyOf(tracks, count);
    }

    /** A kind's tracks with the wanted one selected (of the picker: its session) */
    private final class Chosen extends BaseTrackSelection {
        private final Wish wish;
        private int selected;

        Chosen(TrackGroup group, int[] tracks, Wish wish) {
            super(group, tracks);
            this.wish = wish;
            selected = wanted();
        }

        /** The wanted track's place among these (the one selected, where it is none of them) */
        private int wanted() {
            String id = wish.id;
            for (int i = 0; i < length; i++) {
                if (id.equals(getFormat(i).id)) {
                    return i;
                }
            }
            return selected;
        }

        @Override
        public void updateSelectedTrack(long positionUs, long bufferedUs, long availableUs, List<? extends MediaChunk> queue,
                MediaChunkIterator[] iterators) {
            selected = wanted();
        }

        /** What is loaded from the switch's point on in another format than the wanted one is let go (once) */
        @Override
        public int evaluateQueueSize(long positionUs, List<? extends MediaChunk> queue) {
            long ahead = wish.aheadUs;
            if (ahead < 0) {
                return queue.size();
            }
            wish.aheadUs = -1;
            Format format = getFormat(wanted());
            for (int i = 0; i < queue.size(); i++) {
                MediaChunk chunk = queue.get(i);
                if (chunk.startTimeUs >= positionUs + ahead && !format.equals(chunk.trackFormat)) {
                    return i;
                }
            }
            return queue.size();
        }

        /** A SABR lane's load parked for the playhead (Sabr.parks: before its request, as long as the server means to
         * send no further) in another format than the wanted one is let go, so the wanted one is asked at once: Media3
         * lets a load end before it takes another format. Nothing else: a load on the wire or nearer is the next thing
         * to play, asked again it would come later where little is loaded (Auto stepping up just after a start); a
         * guest's, a live stream's and a protected one's run on as ever */
        @Override
        public boolean shouldCancelChunkLoad(long positionUs, Chunk loading, List<? extends MediaChunk> queue) {
            Sabr by = session;
            return by != null && loading instanceof MediaChunk && loading.bytesLoaded() == 0 && !getFormat(wanted()).equals(loading.trackFormat)
                    && by.parks(loading.startTimeUs);
        }

        @Override
        public int getSelectedIndex() {
            return selected;
        }

        @Override
        public int getSelectionReason() {
            return C.SELECTION_REASON_MANUAL;
        }

        @Override
        public Object getSelectionData() {
            return null;
        }
    }
}
