package org.bolli.youtube;

import androidx.media3.common.C;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.analytics.PlayerId;
import androidx.media3.exoplayer.upstream.DefaultAllocator;

/** How much the player loads, as the page's own engines do (player/engine.ts, dash.ts): up to AHEAD_MS ahead of the
 * picture while it holds no more than MOST_BYTES in all, and in any case ALWAYS_MS ahead, so a dense part of a video
 * plays on; behind the picture BEHIND_MS for a jump back, but no more than BEHIND_BYTES of it (the media is held in
 * the app's own memory: a 4K video's 20 s would be most of it; MOST_BYTES is at most a third of what the device lets
 * the app have, and what is behind the picture at most a quarter of that: KEPT_BEHIND). The picture starts with
 * START_MS of media in, and RESTART_MS after it ran dry. */
final class Loading extends DefaultLoadControl {
    private static final int AHEAD_MS_HIGH = 45000;
    private static final int AHEAD_MS_MID = 30000;
    private static final int AHEAD_MS_LOW = 25000;
    private static final int ALWAYS_MS = 6000;
    private static final long HYSTERESIS_US = 2000000L;
    private static final int BEHIND_MS = 20000;
    private static final long BEHIND_BYTES = 16 * 1024 * 1024;
    private static final int START_MS = 250;
    private static final int RESTART_MS_HIGH = 2000;
    private static final int RESTART_MS_MID = 1500;
    private static final int RESTART_MS_LOW = 1000;

    private final int aheadMs;
    private final int mostBytes;
    private final long keptBehind;
    private volatile boolean loadingNow = true;

    /** The playing formats' bits a second (0: not known) */
    volatile int bitrate;
    /** At most this far ahead (us; 0: aheadMs): a video loaded before its start, which needs only what plays first */
    volatile long holdUs;
    /** Nothing more is asked for a moment: a start is being put on its keyframe (NativeVideo), and what would be
     * asked meanwhile would be asked again from there. Set by the thread that read the index, let go by the
     * player's own once the seek has run there */
    volatile boolean held;
    /** At most this far ahead where the memory allows (us; 0: aheadMs): a video by SABR, whose server answers a
     * request for more than it means to send ahead with nothing (Sabr.readaheadUs) */
    volatile long mostUs;

    Loading() {
        this(false, 0);
    }

    Loading(boolean lowRam) {
        this(lowRam, lowRam ? 1024 : 0);
    }

    Loading(boolean lowRam, int totalRamMb) {
        super(new DefaultAllocator(true, C.DEFAULT_BUFFER_SEGMENT_SIZE), aheadMsFor(lowRam, totalRamMb), aheadMsFor(lowRam, totalRamMb), START_MS,
                restartMsFor(lowRam, totalRamMb), mostBytesFor(lowRam, totalRamMb), false, BEHIND_MS, true);
        this.aheadMs = aheadMsFor(lowRam, totalRamMb);
        this.mostBytes = mostBytesFor(lowRam, totalRamMb);
        this.keptBehind = Math.min(BEHIND_BYTES, mostBytes / 4L);
    }

    private static int tier(boolean lowRam, int totalRamMb) {
        if (lowRam || (totalRamMb > 0 && totalRamMb <= 1536)) {
            return 0;
        }
        if (totalRamMb > 0 && totalRamMb <= 2560) {
            return 1;
        }
        return 2;
    }

    private static int aheadMsFor(boolean lowRam, int totalRamMb) {
        int t = tier(lowRam, totalRamMb);
        return t == 0 ? AHEAD_MS_LOW : t == 1 ? AHEAD_MS_MID : AHEAD_MS_HIGH;
    }

    private static int restartMsFor(boolean lowRam, int totalRamMb) {
        int t = tier(lowRam, totalRamMb);
        return t == 0 ? RESTART_MS_LOW : t == 1 ? RESTART_MS_MID : RESTART_MS_HIGH;
    }

    private static int mostBytesFor(boolean lowRam, int totalRamMb) {
        long heap = Runtime.getRuntime().maxMemory();
        int t = tier(lowRam, totalRamMb);
        long cap = t == 0 ? 48L * 1024 * 1024 : t == 1 ? 64L * 1024 * 1024 : (heap >= 256L * 1024 * 1024 ? 128L * 1024 * 1024 : 64L * 1024 * 1024);
        long share = t == 0 ? heap / 4L : heap / 3L;
        return (int) Math.min(cap, Math.max(16L * 1024 * 1024, share));
    }

    /** How much is kept behind the picture (us) */
    long behindUs() {
        int rate = bitrate;
        return rate > 0 ? Math.min(BEHIND_MS * 1000L, keptBehind * 8 * 1000000L / rate) : BEHIND_MS * 1000L;
    }

    @Override
    public long getBackBufferDurationUs(PlayerId player) {
        return behindUs();
    }

    @Override
    public boolean shouldContinueLoading(Parameters parameters) {
        if (held) {
            loadingNow = false;
            return false;
        }
        long ahead = parameters.bufferedDurationUs;
        long hold = holdUs;
        if (hold > 0 && ahead >= hold) {
            loadingNow = false;
            return false;
        }
        // Keep ALWAYS_MS unscaled so 3x-4x speeds cannot bypass mostBytes or SABR mostUs and trigger OOM.
        long alwaysUs = ALWAYS_MS * 1000L;
        if (ahead < alwaysUs) {
            loadingNow = true;
            return true;
        }
        float pace = Math.max(1f, parameters.playbackSpeed);
        long baseMost = mostUs > 0 ? mostUs : (long) (aheadMs * 1000L * pace);
        int allocated = getAllocator().getTotalBytesAllocated();
        if (allocated >= mostBytes) {
            loadingNow = false;
            return false;
        }
        // 2 s hysteresis avoids toggling isLoading on every chunk boundary once the target buffer is reached
        long target = loadingNow ? baseMost : Math.max(alwaysUs, baseMost - HYSTERESIS_US);
        boolean want = ahead < target;
        loadingNow = want;
        return want;
    }
}
