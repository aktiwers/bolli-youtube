// The clock's styles (Settings › Screens › Clock: api/prefs.ts CLOCK_STYLES): the screens' clock in the corner
// (views/rail.ts), the one over a video (player/own-player.ts) and the Text size page's model of it
// (views/text-size-page.ts) are each a Clock. A style's parts are built once, into the clock's own element (anew, the
// old ones gone, only where another style is asked for); the minute's tick (main.ts tickClock) then writes only what
// changed: a text, a class name or an inline transform, never a layout read, no timer of its own. Normal is the pill
// as it always was: its one element, its text written once a minute. Every size inside a clock is in em of its own
// font size (Text size › Clock), every colour the text's (currentColor) or its backing's (themes/youtube.css by-clock).

import { h, setClass, setText } from '../core/dom.js';
import { pad2 } from '../core/time.js';

/** A style's parts as built: the minute's writes */
interface Face {
    set(hours: number, minutes: number): void;
}

/** A part of class cls in parent (a div, else tag) */
function part(parent: HTMLElement, cls: string, tag?: string): HTMLElement {
    return parent.appendChild(h(tag || 'div', cls)) as HTMLElement;
}

/** el turned by deg (an inline transform: its own layer's, no layout) */
function turn(el: HTMLElement, deg: number): void {
    el.style.webkitTransform = 'rotate(' + deg + 'deg)';
}

/** An angle as far on from at as needed to point at angle (0..360): forward only, so a hand's transition turns it on
 * through 12 at the hour and at midnight, never back (at < 0: none yet, angle itself) */
export function forward(at: number, angle: number): number {
    return at < 0 ? angle : at + ((angle - at) % 360 + 360) % 360;
}

/** Today's pill: the time as text in the clock's own element */
function normal(root: HTMLElement): Face {
    return { set: function (hours, minutes) { setText(root, pad2(hours) + ':' + pad2(minutes)); } };
}

/** A small round face: four marks, the hours' and the minutes' hands turned by an inline transform, the hub */
function dial(root: HTMLElement): Face {
    part(root, 'by-clock-mark');
    for (var i = 1; i < 4; i++) {
        turn(part(root, 'by-clock-mark'), i * 90);
    }
    var hour = part(root, 'by-clock-hour');
    var minute = part(root, 'by-clock-minute');
    part(root, 'by-clock-hub');
    var hourAt = -1;
    var minuteAt = -1;
    return {
        set: function (hours, minutes) {
            var to = forward(minuteAt, minutes * 6);
            if (to !== minuteAt) {
                turn(minute, minuteAt = to);
            }
            to = forward(hourAt, hours % 12 * 30 + minutes / 2);
            if (to !== hourAt) {
                turn(hour, hourAt = to);
            }
        }
    };
}

/** Two split-flap cards, the hours and the minutes: a card whose number changes turns in once (its class swapped
 * between two of the same turn, which starts it again); not at the first time told */
function flip(root: HTMLElement): Face {
    var cards = [part(root, 'by-clock-card', 'span'), part(root, 'by-clock-card', 'span')];
    var shown = ['', ''];
    var turns = [0, 0];
    var put = function (i: number, text: string): void {
        if (text === shown[i]) {
            return;
        }
        var first = !shown[i];
        shown[i] = text;
        setText(cards[i], text);
        if (!first) {
            turns[i] = 1 - turns[i];
            setClass(cards[i], turns[i] ? 'by-clock-card by-clock-card--a' : 'by-clock-card by-clock-card--b');
        }
    };
    return { set: function (hours, minutes) { put(0, pad2(hours)); put(1, pad2(minutes)); } };
}

/** Four digits in a row placed at left (em), each drawn by its class (digit, its --n for the number): each digit
 * that changed takes its number's class */
function digits(row: HTMLElement, digit: string, left: string[]): Face {
    var els: HTMLElement[] = [];
    var shown = [-1, -1, -1, -1];
    for (var i = 0; i < 4; i++) {
        els[i] = part(row, digit);
        els[i].style.left = left[i];
    }
    return {
        set: function (hours, minutes) {
            var n = [Math.floor(hours / 10), hours % 10, Math.floor(minutes / 10), minutes % 10];
            for (var j = 0; j < 4; j++) {
                if (n[j] !== shown[j]) {
                    shown[j] = n[j];
                    setClass(els[j], digit + ' ' + digit + '--' + n[j]);
                }
            }
        }
    };
}

/** Seven-segment digits, slanted: each one box whose two halves' borders are its segments (themes/youtube.css) */
function segment(root: HTMLElement): Face {
    var row = part(root, 'by-clock-row');
    var face = digits(row, 'by-clock-seg', ['0em', '.7em', '1.62em', '2.32em']);
    part(row, 'by-clock-colon');
    return face;
}

/** 3x5 dot-matrix digits: each one small box whose lit dots are its box-shadows, the unlit ones faint behind it */
function pixel(root: HTMLElement): Face {
    var row = part(root, 'by-clock-row');
    // (the digits' columns of dots: 0, 4, 10 and 14; the colon's 8)
    var left = ['-.2em', '.6em', '1.8em', '2.6em'];
    for (var i = 0; i < 4; i++) {
        part(row, 'by-clock-unlit').style.left = left[i];
    }
    var face = digits(row, 'by-clock-pix', left);
    part(row, 'by-clock-pix-colon').style.left = '1.4em';
    return face;
}

/** The time, and under it the day as a line (the night's ends dim, the day's middle brighter) with a mark at now: full
 * by day, a ring by night (from 18:00 to 06:00) */
function day(root: HTMLElement): Face {
    var time = part(root, 'by-clock-time');
    var line = part(root, 'by-clock-line');
    part(line, 'by-clock-night');
    part(line, 'by-clock-daylight');
    part(line, 'by-clock-night by-clock-night--late');
    var now = part(line, 'by-clock-now');
    var at = -1;
    var night = -1;
    var back = false;
    return {
        set: function (hours, minutes) {
            var minute = hours * 60 + minutes;
            if (minute === at) {
                return;
            }
            // (back at the day's start at midnight, or the device's clock set back: put there at once, not slid back
            // along the line; the next minute slides again)
            if (minute < at !== back) {
                back = minute < at;
                now.style.webkitTransition = back ? 'none' : '';
            }
            at = minute;
            setText(time, pad2(hours) + ':' + pad2(minutes));
            now.style.webkitTransform = 'translateX(' + (minute / 1440 * 2.6).toFixed(3) + 'em)';
            var dark = minute < 360 || minute >= 1080 ? 1 : 0;
            if (dark !== night) {
                night = dark;
                setClass(now, dark ? 'by-clock-now by-clock-now--night' : 'by-clock-now');
            }
        }
    };
}

/** The style the clock over a video and the Text size page's model of the clock are drawn in, of the screens' clock's
 * (api/prefs.ts clock): the same, the normal one where that is off */
export function shownStyle(style: string): string {
    return style === 'off' ? 'normal' : style;
}

/** The styles' builders by name (api/prefs.ts CLOCK_STYLES) */
var FACES: { [style: string]: (root: HTMLElement) => Face } = { normal: normal, dial: dial, flip: flip, segment: segment, pixel: pixel, day: day };

/** A clock in its own element (el, of class base: by-clock, by-video-clock, by-sizes-clock-time), drawn in a style */
export class Clock {
    private style = '';
    private face: Face | null = null;

    constructor(private el: HTMLElement, private base: string) {}

    /** The time hours:minutes in style (not one of the styles: the normal one), its parts built first where it is
     * another than drawn so far (once: the minutes after write only what changed) */
    draw(style: string, hours: number, minutes: number): void {
        if (!FACES.hasOwnProperty(style)) {
            style = 'normal';
        }
        if (style !== this.style || !this.face) {
            this.style = style;
            var el = this.el;
            // (a page's element: its text and parts gone at the first; a test's has its text apart from its parts)
            el.textContent = '';
            while (el.firstChild) {
                el.removeChild(el.firstChild);
            }
            setClass(el, style === 'normal' ? this.base : this.base + ' by-clock--' + style);
            this.face = FACES[style](el);
        }
        this.face.set(hours, minutes);
    }
}
