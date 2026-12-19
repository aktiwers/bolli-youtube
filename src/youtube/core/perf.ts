// Built-in measurement, read through remote DevTools (window.__bolli):
//   marks:  named moments in ms since the app started
//   lags:   [time, ms] when the main thread was blocked for > 100 ms
//   keys:   [time, keyCode, ms until the next frame was drawn]
//   zaps:   [channel, ms from request to first video frame]
//   saver:  [time, message] the TV's screensaver requests and the app's answers
//   stalls: [time, channel, what was done] a live picture that stood still
//   net:    [time, what the TV's connection manager said, and when it was asked]
//   rest:   ms each piece of the rest of the app's script held the page as it was read (core/rest.ts)
// Costs one 100 ms timer (while the app shows) and one animation frame per key press.

export interface Perf {
    start: number;
    marks: { [name: string]: number };
    lags: number[][];
    keys: number[][];
    zaps: (string | number)[][];
    saver: (string | number)[][];
    stalls: (string | number)[][];
    net: (string | number)[][];
    rest: number[];
}

var MAX = 300;

var perf: Perf = {
    start: Date.now(),
    marks: {},
    lags: [],
    keys: [],
    zaps: [],
    saver: [],
    stalls: [],
    net: [],
    rest: []
};

function push<T>(list: T[], item: T): void {
    list.push(item);
    if (list.length > MAX) {
        list.shift();
    }
}

var perfPaused = false;
var perfTimer = 0;
var perfWatch: (() => void) | null = null;

export function setPerfPaused(paused: boolean): void {
    if (perfPaused === paused) {
        return;
    }
    perfPaused = paused;
    clearInterval(perfTimer);
    perfTimer = 0;
    if (!paused && !document.hidden && perfWatch) {
        perfWatch();
    }
}

export function initPerf(): void {
    (window as unknown as { __bolli: Perf }).__bolli = perf;
    var last = 0;
    var watch = function () {
        clearInterval(perfTimer);
        last = Date.now();
        perfTimer = setInterval(function () {
            var now = Date.now();
            var lag = now - last - 100;
            if (lag > 100) {
                push(perf.lags, [now - lag, lag]);
            }
            last = now;
        }, 100) as unknown as number;
    };
    perfWatch = watch;
    // Paused in the background (preloaded, or another app in front) and during fullscreen playback:
    // avoids waking the TV 10 times a second when idle or playing video
    document.addEventListener('visibilitychange', function () {
        clearInterval(perfTimer);
        perfTimer = 0;
        if (!document.hidden && !perfPaused) {
            watch();
        }
    });
    if (!document.hidden && !perfPaused) {
        watch();
    }
}

export function mark(name: string): void {
    if (perf.marks[name] === undefined) {
        perf.marks[name] = Date.now() - perf.start;
    }
}

/** How long each piece of the rest of the app's script held the page (core/rest.ts, once all are in) */
export function restHeld(ms: number[]): void {
    perf.rest = ms;
}

export function noteKey(code: number, at: number): void {
    window.requestAnimationFrame(function () {
        push(perf.keys, [at, code, Date.now() - at]);
    });
}

export function noteZap(channel: string, ms: number): void {
    push(perf.zaps, [channel, ms]);
}

export function noteStall(channel: string, action: string): void {
    push(perf.stalls, [Date.now(), channel, action]);
}

export function noteSaver(message: string): void {
    push(perf.saver, [Date.now(), message]);
}

export function noteNet(message: string): void {
    push(perf.net, [Date.now(), message]);
}
