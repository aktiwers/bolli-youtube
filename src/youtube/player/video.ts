// The app's one <video> element, shared by the live and the on-demand player.

/** A box for the video (e.g. a preview), in layout units */
export interface Rect {
    left: number;
    top: number;
    width: number;
    height: number;
}

/** The largest box of a picture w by h inside room, in its middle (layout units; room's own shape where w or h is 0).
 * Every box the video is given has its picture's shape: not every TV's video layer fits a picture into the element's
 * box as the browser does, some stretch it over the whole box */
export function fitIn(room: Rect, w: number, h: number): Rect {
    var shape = w && h ? w / h : room.width / room.height;
    var width = Math.min(room.width, Math.round(room.height * shape));
    var height = Math.min(room.height, Math.round(room.width / shape));
    return { left: room.left + Math.round((room.width - width) / 2), top: room.top + Math.round((room.height - height) / 2), width: width, height: height };
}

/** Stop; removing the source frees the hardware decoder (placement kept). playing: not paused first, where the video
 * plays (the load ends it all the same): the 2017 LG TV lets a playing pipeline go in ~0.3 s, 12 times of 14, but
 * takes a full second for one that was paused (half the time when paused in the same turn, every time once it has
 * rested paused 0.25 s; that second holds the page's thread). Measured 2026-11-25, tools/tv-bench/lab/
 * teardown_phase.mjs */
export function unloadVideo(video: HTMLVideoElement, playing?: boolean): void {
    if (!playing) {
        video.pause();
    }
    video.removeAttribute('src');
    video.load();
}
