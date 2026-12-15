// Subtitles one sentence at a time (Settings › Subtitle style › Sentence by sentence): the sentences of a whole
// subtitle file, each shown whole from when its first word starts to be said until the next one starts, or a little
// after it is said when a pause follows.
//
// A port of Electric Eel's Sentences.java (common/src/main/java/com/liskovsoft/smartyoutubetv2/common/exoplayer/other/
// Sentences.java, https://github.com/cygnusx-1-org/electriceel, MIT License, Copyright (c) 2020-present yuliskov) and
// of what it reads the file through: Electric Eel's modified ExoPlayer 2.10 WebVTT decoder (WebvttDecoder,
// WebvttCueParser, WebvttSubtitle: a word's time kept from the <00:00:01.234> tags as WordTimeSpan, cues capped at
// 10 s, a copy of a cue drawn the same way shown once, ExoPlayer is Apache 2.0). Its rules and numbers are kept as they
// are there, the times in whole microseconds as there (Java's long, its integer divisions), so the same file gives the
// same sentences at the same times. Where this differs from Electric Eel, it says so (marked "Not as in Electric Eel").
//
// The text is put back together first: YouTube's automatic captions show each line twice (as the bottom line, then as
// the top one above the next), and overlapping cues show together. The words of automatic captions carry their own
// times. Other subtitles only have the times of their lines, so a sentence that starts within a line starts as far
// into the line's time as it is into its text. Automatic captions without punctuation have no sentences to go by:
// they are cut at the pauses instead. A sentence too long to read at a glance is cut too, at a pause, a comma or near
// its middle.
//
// Made on the main thread after playback starts (as captions.ts parses), in slices of SLICE_MS with a pause between
// them, leaving room for appends and frames: nothing shows until the whole file is made (Electric Eel makes them
// before the file is handed on, too), a few hundred milliseconds on the TV for an hour of speech.

import { pieceAt } from './subtitles.js';

// ---- Electric Eel's numbers (Sentences.java)

/** About three lines at the default size (a line holds about 44 characters) */
var MAX_CHARS = 120;
/** The shortest part of a long sentence cut in two */
var MIN_PART_CHARS = 20;
/** Between the starts of two words: the speaker paused in between */
var PAUSE_US = 1000000;
/** A sentence is not shown through this long a silence within it (e.g. music between its words), punctuated or not */
var SILENCE_US = 3000000;
/** A word ends where the next one starts. Before a pause that is seconds later */
var MAX_WORD_US = 1000000;
/** How long a sentence stays once it is said, unless the next one starts sooner */
var LINGER_US = 1500000;
/** Of a line still shown at the subtitle's last event, which has no end */
var LAST_LINE_US = 3000000;
/** Punctuated text has a sentence end at least every so many characters, on average */
var PUNCTUATED_CHARS = 300;
var ENDS = '.!?…';
/** These need no space after them */
var WIDE_ENDS = '。！？';
var CLOSERS = '"\'”’»)]」』';
var OPENERS = '"\'“‘«([「『';
var CLAUSE_ENDS = ',;:—–、，；：';
/** Followed by a name, so by a capital letter as a new sentence is */
var ABBREVIATIONS: { [word: string]: boolean } = {
    mr: true, mrs: true, ms: true, dr: true, prof: true, sr: true, jr: true, st: true, mt: true, vs: true, lt: true, col: true,
    gen: true, sgt: true, capt: true, rev: true, hon: true
};

// ---- Its WebVTT decoder's (ExoPlayer 2.10 as Electric Eel has it)

/** WebvttSubtitle: a cue lasts at most this long ("fix long lasting subs") */
var MAX_CUE_LENGTH_US = 10000000;
/** WebvttCueParser.CUE_HEADER_PATTERN */
var CUE_HEADER = /^(\S+)\s+-->\s+(\S+)(.*)?$/;
/** A word's time within a cue's text, <00:00:01.234> (WebvttCueParser's TIMESTAMP_TAG_PATTERN; also ',' and fewer
 * digits, as captions.ts reads them: not as in Electric Eel, which reads only YouTube's own form) */
var TIMESTAMP_TAG = /<((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})>/g;
/** Where a word's time stood in the text while it goes through fromHtml (a character of Unicode's private use: text to
 * it, as the escaped tag "&lt;00:00:01.234&gt;" is to Html.fromHtml in Electric Eel). The same character in the
 * subtitle's own text goes through as MARK_TEXT, so it stays text */
var MARK = '';
var MARK_TEXT = '&#57344;';
var CUE_SETTING = /(\S+?):(\S+)/g;

/** Time slice of the work before the main thread gets a turn (~25 ms parses 600 lines in captions.ts) */
var SLICE_MS = 20;
/** Characters of the whole text a turn reads when finding the sentences' ends and pauses (the clock is read every 16
 * turns: some 8,000 characters, a few milliseconds on a TV) */
var TURN_CHARS = 512;
/** Sentences a turn sets the end and text of */
var TURN_SENTENCES = 64;

/** A cue as the decoder leaves it: its time (end capped), its text with where its timed words start and when they are
 * said, and what tells a copy of it drawn the same way */
interface Cue {
    start: number;
    end: number;
    text: string;
    wordStarts: number[];
    wordTimes: number[];
    /** Neither line nor position set (WebvttCue.isNormalCue): such cues are joined into one, one under the other */
    normal: boolean;
    /** Its settings, text and styles: two cues with the same are drawn the same (WebvttSubtitle.isDrawnAs) */
    drawn: string;
}

/** What the subtitle shows between two of its events: its cues' text on one line, with the times of its words */
interface Shown {
    text: string;
    /** Where the words that have their own time start in the text, ascending, and those times */
    wordStarts: number[];
    wordTimes: number[];
    start: number;
    end: number;
}

/** A run of new text, said from start to end (moved on while the text is shown without anything new) */
interface Piece {
    text: string;
    wordStarts: number[];
    wordTimes: number[];
    start: number;
    end: number;
}

/** The sentences (times in microseconds): each from its start to its end, none at once */
export interface Timeline {
    starts: number[];
    ends: number[];
    texts: string[];
}

/** The sentences of a WebVTT file at once (tests, tools); null when it has no text or is not WebVTT */
export function sentencesOf(vtt: string): Timeline | null {
    var b = new Build(vtt);
    while (!b.step(Infinity)) {
        // (all of it)
    }
    return b.result;
}

/** Subtitles one sentence at a time: made in slices from the file, then shown by the time. Until made, nothing shows;
 * when the file has no sentences (no text, not WebVTT) or making them fails, fallback() shows it instead, as it is
 * ("shown as they come", as Electric Eel does then) */
export class SentenceTrack {
    styled = true;
    /** Seconds */
    private starts: number[] = [];
    private ends: number[] = [];
    private texts: string[] = [];
    /** Sentence of the previous lookup: playback asks for nearby times */
    private last = 0;
    private stopped = false;
    private ready = false;
    private instead: { textAt(t: number): string | null; stop?(): void } | null = null;

    constructor(vtt: string, private fallback: () => { textAt(t: number): string | null; stop?(): void }) {
        this.make(new Build(vtt));
    }

    textAt(t: number): string | null {
        if (this.instead) {
            return this.instead.textAt(t);
        }
        var starts = this.starts;
        // (NaN before metadata)
        if (!this.ready || !starts.length || !(t >= starts[0])) {
            return null;
        }
        var k = this.last = pieceAt(starts, this.last, t);
        return t < this.ends[k] ? this.texts[k] : null;
    }

    /** When the text shown next changes after t (seconds; -1: not known, or never): the player shows it then, not at
     * the time update after (own-player.ts armSubtitle) */
    nextAt(t: number): number {
        var starts = this.starts;
        if (this.instead || !this.ready || !starts.length || !(t === t)) {
            return -1;
        }
        if (t < starts[0]) {
            return starts[0];
        }
        var k = pieceAt(starts, this.last, t);
        if (t < this.ends[k]) {
            return this.ends[k];
        }
        return k + 1 < starts.length ? starts[k + 1] : -1;
    }

    /** Stop making them (other subtitles, another style, or the player closed) */
    stop(): void {
        this.stopped = true;
        if (this.instead && this.instead.stop) {
            this.instead.stop();
        }
    }

    private make(b: Build): void {
        if (this.stopped) {
            return;
        }
        var done = false;
        try {
            done = b.step(Date.now() + SLICE_MS);
        } catch (e) {
            // Shown as they come instead (Electric Eel: "Can't make the sentences")
            done = true;
            b.result = null;
        }
        if (!done) {
            var self = this;
            setTimeout(function () { self.make(b); }, 0);
            return;
        }
        var made = b.result;
        if (!made) {
            this.instead = this.fallback();
            return;
        }
        for (var i = 0; i < made.starts.length; i++) {
            this.starts.push(made.starts[i] / 1e6);
            this.ends.push(made.ends[i] / 1e6);
        }
        this.texts = made.texts;
        this.ready = true;
    }
}

/** The work, in steps: read the cues, what shows at each event, the text as said (pieces), its sentence ends, the
 * cuts at pauses and of long sentences, the sentences' times */
class Build {
    result: Timeline | null = null;
    private stage = 0;
    private lines: string[];
    private at = 0;
    private cues: Cue[] = [];
    private times: number[] = [];
    /** Cue indices by start (then file order), the next to come in, and those shown at the event (file order) */
    private byStart: number[] = [];
    private nextCue = 0;
    private active: number[] = [];
    private shown: Shown[] = [];
    /** Automatic captions: their lines roll on across a long pause too */
    private rolling = false;
    private pieces: Piece[] = [];
    private previous = '';
    private previousNew = '';
    private builder: Builder | null = null;
    private ranges: number[][] = [];
    private parts: number[][] = [];
    private sentences: number[][] = [];
    private startsUs: number[] = [];
    private endsUs: number[] = [];
    private texts: string[] = [];

    constructor(vtt: string) {
        this.lines = (vtt || '').split(/\r\n|\r|\n/);
    }

    /** Works until the deadline (Date.now()); true once done (result set) */
    step(deadline: number): boolean {
        var n = 0;
        while (this.stage < 9) {
            // (the clock read every 16 turns: each turn is short)
            if ((++n & 15) === 0 && Date.now() >= deadline) {
                return false;
            }
            this.turn();
        }
        return true;
    }

    private turn(): void {
        switch (this.stage) {
        case 0:
            this.header();
            break;
        case 1:
            this.readCue();
            break;
        case 2:
            this.events();
            break;
        case 3:
            this.readShown();
            break;
        case 4:
            this.toPieces();
            break;
        case 5:
            this.startBuilding();
            break;
        case 6:
            this.cutAtPauses();
            break;
        case 7:
            this.join();
            break;
        default:
            this.finish();
        }
    }

    // ---- WebvttDecoder.decode: the header, then STYLE blocks, NOTE comments and cues

    private header(): void {
        var lines = this.lines;
        // WebvttParserUtil.validateWebvttHeaderLine: not WebVTT, no subtitle (shown as they come instead)
        if (!lines.length || !/^﻿?WEBVTT(?:[ \t].*)?$/.test(lines[0])) {
            this.stage = 9;
            return;
        }
        // readHeader: the rest of the header, but for the styles YouTube writes into it
        var i = 1;
        while (i < lines.length && lines[i] !== '') {
            i++;
        }
        this.at = i;
        this.stage = 1;
    }

    /** One event (getNextEvent: STYLE, NOTE or a cue) */
    private readCue(): void {
        var lines = this.lines;
        var i = this.at;
        if (i >= lines.length) {
            this.lines = [];
            this.stage = 2;
            return;
        }
        var line = lines[i];
        if (line === 'STYLE') {
            // (WebvttCssParser.parseBlock: its rules run to a blank line)
            i++;
            while (i < lines.length && lines[i] !== '') {
                i++;
            }
            this.at = i;
            return;
        }
        if (line.indexOf('NOTE') === 0) {
            // skipComment: to the blank line, which it reads too
            while (i < lines.length && lines[i++] !== '') {
                // (skipped)
            }
            this.at = i;
            return;
        }
        // WebvttCueParser.parseCue: the timing in the first line, or in the second after an id
        var m = CUE_HEADER.exec(lines[i++]);
        if (!m) {
            if (i >= lines.length) {
                this.at = i;
                return;
            }
            m = CUE_HEADER.exec(lines[i++]);
            if (!m) {
                this.at = i;
                return;
            }
        }
        var start = timestampUs(m[1]);
        var end = timestampUs(m[2]);
        // ("Skipping cue with bad header": its text lines are read as events then, as there)
        if (!(start === start && end === end)) {
            this.at = i;
            return;
        }
        // The text to a blank line, each line trimmed (a blank first line, as YouTube's " ", adds nothing)
        var markup = '';
        while (i < lines.length && lines[i] !== '') {
            if (markup.length) {
                markup += '\n';
            }
            markup += trim(lines[i++]);
        }
        // (and the blank line)
        this.at = i + 1;
        this.cues.push(cueOf(start, end, m[3] || '', markup));
    }

    // ---- Sentences.readShown: what the subtitle shows at each of its events

    private events(): void {
        var cues = this.cues;
        // The starts and the ends, each in order (as a file has them, mostly: sorted only if not), merged
        var starts: number[] = [];
        var ends: number[] = [];
        var startsSorted = true;
        var endsSorted = true;
        for (var i = 0; i < cues.length; i++) {
            startsSorted = startsSorted && (!i || cues[i].start >= cues[i - 1].start);
            endsSorted = endsSorted && (!i || cues[i].end >= cues[i - 1].end);
            starts.push(cues[i].start);
            ends.push(cues[i].end);
        }
        var numeric = function (a: number, b: number): number { return a - b; };
        if (!startsSorted) {
            starts.sort(numeric);
        }
        if (!endsSorted) {
            ends.sort(numeric);
        }
        // (a cue's end is often the next one's start)
        var distinct: number[] = [];
        var s = 0;
        var e = 0;
        while (s < starts.length || e < ends.length) {
            var time = e >= ends.length || s < starts.length && starts[s] <= ends[e] ? starts[s++] : ends[e++];
            if (!distinct.length || time > distinct[distinct.length - 1]) {
                distinct.push(time);
            }
        }
        this.times = distinct;
        this.byStart = byStart(cues);
        this.at = 0;
        this.stage = 3;
    }

    /** The cues at the next event time (WebvttSubtitle.getCues) as what is shown (Sentences.read) */
    private readShown(): void {
        var times = this.times;
        var i = this.at;
        if (i >= times.length) {
            this.cues = [];
            this.byStart = [];
            this.active = [];
            this.at = 0;
            this.stage = 4;
            return;
        }
        var t = times[i];
        var end = i + 1 < times.length ? times[i + 1] : t + LAST_LINE_US;
        var cues = this.cues;
        // Cues from start <= t until their (capped) end, in file order
        var still: number[] = [];
        for (var a = 0; a < this.active.length; a++) {
            if (cues[this.active[a]].end > t) {
                still.push(this.active[a]);
            }
        }
        while (this.nextCue < this.byStart.length && cues[this.byStart[this.nextCue]].start <= t) {
            var c = this.byStart[this.nextCue++];
            if (cues[c].end > t) {
                insertSorted(still, c);
            }
        }
        this.active = still;
        var shown = read(cuesAt(cues, still), t, end);
        if (shown.wordStarts.length) {
            this.rolling = true;
        }
        this.shown.push(shown);
        this.at = i + 1;
    }

    // ---- Sentences.toPieces: the text as said, each part once

    private toPieces(): void {
        var list = this.shown;
        var i = this.at;
        if (i >= list.length) {
            this.shown = [];
            this.stage = this.pieces.length ? 5 : 9;
            return;
        }
        this.at = i + 1;
        var shown = list[i];
        if (!shown.text) {
            if (!this.rolling) {
                // E.g. the same line said again after a while
                this.previous = '';
                this.previousNew = '';
            }
            return;
        }
        var start = newTextStart(shown.text, this.previous, this.previousNew);
        this.previous = shown.text;
        if (start >= shown.text.length) {
            var pieces = this.pieces;
            if (pieces.length) {
                // Still shown, so still said
                var last = pieces[pieces.length - 1];
                last.end = Math.max(last.end, shown.end);
            }
            return;
        }
        var piece = toPiece(shown, start);
        this.previousNew = piece.text;
        this.pieces.push(piece);
    }

    // ---- Sentences.Builder.build

    /** The text put together, then its sentences' ends found, TURN_CHARS characters a turn */
    private startBuilding(): void {
        if (!this.builder) {
            this.builder = new Builder(this.pieces);
            return;
        }
        var b = this.builder;
        if (!b.splitAtEnds(this.ranges, TURN_CHARS)) {
            return;
        }
        b.punctuated = b.ends * PUNCTUATED_CHARS >= b.text.length;
        this.at = 0;
        this.stage = 6;
    }

    /** Each range cut at its pauses, TURN_CHARS characters a turn */
    private cutAtPauses(): void {
        var i = this.at;
        if (i >= this.ranges.length) {
            this.at = 0;
            this.stage = 7;
            return;
        }
        var b = this.builder!;
        if (b.cutAtPauses(this.ranges[i][0], this.ranges[i][1], b.punctuated ? SILENCE_US : PAUSE_US, this.parts, TURN_CHARS)) {
            this.at = i + 1;
        }
    }

    /** Said at once with the one before (the same word's time): shown with it */
    private join(): void {
        var i = this.at;
        if (i >= this.parts.length) {
            this.at = 0;
            this.stage = 8;
            return;
        }
        var part = this.parts[i];
        var startUs = this.builder!.startUsAt(part[0]);
        var sentences = this.sentences;
        var starts = this.startsUs;
        if (sentences.length && startUs <= starts[starts.length - 1]) {
            sentences[sentences.length - 1][1] = part[1];
        } else {
            sentences.push(part);
            starts.push(startUs);
        }
        this.at = i + 1;
    }

    /** Each sentence's end and text, TURN_SENTENCES a turn */
    private finish(): void {
        var b = this.builder!;
        var sentences = this.sentences;
        var startsUs = this.startsUs;
        var count = sentences.length;
        var stop = Math.min(count, this.at + TURN_SENTENCES);
        for (var i = this.at; i < stop; i++) {
            var sentence = sentences[i];
            var endUs = b.saidUsAt(sentence[1] - 1) + LINGER_US;
            if (i + 1 < count) {
                endUs = Math.min(endUs, startsUs[i + 1]);
            }
            // The next one starts later, so there's room
            this.endsUs.push(Math.max(endUs, startsUs[i] + 1));
            this.texts.push(b.text.substring(sentence[0], sentence[1]));
        }
        this.at = stop;
        if (stop < count) {
            return;
        }
        this.result = count ? { starts: startsUs, ends: this.endsUs, texts: this.texts } : null;
        this.stage = 9;
    }
}

/** A cue of the file as WebvttCueParser makes it, its end capped as WebvttSubtitle has it */
function cueOf(start: number, end: number, settings: string, markup: string): Cue {
    var text = cueText(markup);
    return {
        start: start,
        // MOD of Electric Eel's: "fix long lasting subs"
        end: end - start <= MAX_CUE_LENGTH_US ? end : start + MAX_CUE_LENGTH_US,
        text: text.text,
        wordStarts: text.wordStarts,
        wordTimes: text.wordTimes,
        normal: isNormal(settings),
        // (the settings place and align it; its text without the words' times, which are not drawn, has its styles)
        drawn: trim(settings).replace(/\s+/g, ' ') + '\u0001' + text.text + '\u0001' + markup.replace(TIMESTAMP_TAG, '')
    };
}

/** Neither a line nor a position among a cue's settings (WebvttCueParser.parseCueSettingsList, WebvttCue.isNormalCue) */
function isNormal(settings: string): boolean {
    var normal = true;
    settings.replace(CUE_SETTING, function (all: string, name: string, value: string): string {
        var v = value.split(',')[0];
        if (name === 'line' && (/%$/.test(v) ? isFinite(parseFloat(v)) : /^-?\d+$/.test(v))) {
            normal = false;
        } else if (name === 'position' && /%$/.test(v) && isFinite(parseFloat(v))) {
            normal = false;
        }
        return all;
    });
    return normal;
}

/** WebvttCueParser.parseCueText for what the sentences read of it: the text, and where each timed word starts in it
 * (at the space before the word: a word's time tag comes before it, the space after the tag) and when it is said.
 * Electric Eel puts such cues through Html.fromHtml (fromHtml here), its tags and entities dropped and decoded, its
 * spaces and line breaks joined into one space, the timestamps kept as text, then reads it once more for them. Other
 * cues (with styles of their own and no word times) keep their line breaks there: the sentences join all of them with
 * one space anyway, so they go the same way here. Not as in Electric Eel: that second reading takes the text's
 * "&" (from "&amp;") and "<" (from "&lt;") for the start of an entity and a tag, and drops them and what follows
 * (e.g. "AT&T" became "AT", "I <3 it" lost its end); here they stay as said */
function cueText(markup: string): { text: string; wordStarts: number[]; wordTimes: number[] } {
    var times: number[] = [];
    var marked = (markup.indexOf(MARK) >= 0 ? markup.split(MARK).join(MARK_TEXT) : markup).replace(TIMESTAMP_TAG,
        function (all: string, time: string): string {
            times.push(timestampUs(time));
            return MARK;
        });
    // (where each word's time is in what fromHtml makes of it)
    var marks: number[] = [];
    var html = fromHtml(marked, marks);
    var wordStarts: number[] = [];
    var wordTimes: number[] = [];
    var text = '';
    var from = 0;
    for (var k = 0; k < marks.length; k++) {
        var pos = marks[k];
        text += html.slice(from, pos);
        from = pos + 1;
        // Html.fromHtml joined the spaces on both sides of the tag when it dropped it: the text stays as it was
        if (html.charAt(from) === ' ' && text.charAt(text.length - 1) === ' ') {
            from++;
        }
        var time = times[k];
        if (time === time) {
            wordStarts.push(text.length);
            wordTimes.push(time);
        }
    }
    text += html.slice(from);
    // Each timed word up to the next one (a span is set only over some text)
    var starts: number[] = [];
    var timesUs: number[] = [];
    for (var i = 0; i < wordStarts.length; i++) {
        var end = i + 1 < wordStarts.length ? wordStarts[i + 1] : text.length;
        if (end > wordStarts[i]) {
            starts.push(wordStarts[i]);
            timesUs.push(wordTimes[i]);
        }
    }
    return { text: text, wordStarts: starts, wordTimes: timesUs };
}

/** Android's Html.fromHtml(markup).toString() as it treats a cue's text: tags dropped (a line break for <br>, <p> and
 * <div>), entities decoded, and of spaces and line breaks one space, none at the start or after a line break
 * (HtmlToSpannedConverter.handleCharacters); "<" before no tag stays. Where a MARK of the markup itself goes is put
 * in marks (one decoded from an entity is text) */
function fromHtml(markup: string, marks: number[]): string {
    var out = '';
    var n = markup.length;
    var i = 0;
    while (i < n) {
        var c = markup.charAt(i);
        if (c === '<' && /[A-Za-z\/!?]/.test(markup.charAt(i + 1))) {
            var close = markup.indexOf('>', i + 1);
            if (close >= 0) {
                var name = /^\/?\s*([A-Za-z][A-Za-z0-9]*)/.exec(markup.slice(i + 1, close));
                var tag = name ? name[1].toLowerCase() : '';
                if (tag === 'br' || (tag === 'p' || tag === 'div') && out && out.charAt(out.length - 1) !== '\n') {
                    out += '\n';
                }
                i = close + 1;
                continue;
            }
        }
        if (c === '&') {
            var entity = /^&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/.exec(markup.slice(i, i + 12));
            var decoded = entity ? decodeEntity(entity[1]) : null;
            if (decoded !== null) {
                // (decoded text is the text's own: a space from &#32; is joined as any)
                for (var d = 0; d < decoded.length; d++) {
                    out = addChar(out, decoded.charAt(d));
                }
                i += entity![0].length;
                continue;
            }
        }
        if (c === MARK) {
            marks.push(out.length);
        }
        out = addChar(out, c);
        i++;
    }
    return out;
}

function addChar(out: string, c: string): string {
    if (c === ' ' || c === '\n') {
        var pred = out ? out.charAt(out.length - 1) : '\n';
        return pred !== ' ' && pred !== '\n' ? out + ' ' : out;
    }
    return out + c;
}

var ENTITIES: { [name: string]: string } = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '‎', rlm: '‏', hellip: '…',
    mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«',
    raquo: '»', copy: '©', reg: '®', trade: '™', shy: '­', zwj: '‍', zwnj: '‌'
};

/** An entity's text (null: none known, left as it is) */
function decodeEntity(name: string): string | null {
    if (name.charAt(0) === '#') {
        var hex = name.charAt(1) === 'x' || name.charAt(1) === 'X';
        var cp = parseInt(name.substr(hex ? 2 : 1), hex ? 16 : 10);
        if (!(cp > 0 && cp <= 0x10ffff)) {
            return null;
        }
        if (cp < 0x10000) {
            return String.fromCharCode(cp);
        }
        cp -= 0x10000;
        return String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, name) ? ENTITIES[name] : null;
}

/** Microseconds of "hh:mm:ss.ttt", "mm:ss.ttt" or "ss.ttt" (WebvttParserUtil.parseTimestampUs), NaN if malformed.
 * Not as in Electric Eel: ".5" is half a second there 5 ms, and "," stands for "." as captions.ts reads it */
function timestampUs(s: string): number {
    var m = /^(\d+(?::\d+)*)(?:[.,](\d+))?$/.exec(s);
    if (!m) {
        return NaN;
    }
    var parts = m[1].split(':');
    var value = 0;
    for (var i = 0; i < parts.length; i++) {
        value = value * 60 + parseInt(parts[i], 10);
    }
    var ms = m[2] ? parseInt((m[2] + '00').substr(0, 3), 10) : 0;
    return (value * 1000 + ms) * 1000;
}

/** Cue indices by start, cues with equal starts in file order (Chrome 38's sort is not stable) */
function byStart(cues: Cue[]): number[] {
    var order: number[] = [];
    var sorted = true;
    for (var i = 0; i < cues.length; i++) {
        order.push(i);
        sorted = sorted && (i === 0 || cues[i].start >= cues[i - 1].start);
    }
    if (!sorted) {
        order.sort(function (a, b) { return cues[a].start - cues[b].start || a - b; });
    }
    return order;
}

function insertSorted(list: number[], value: number): void {
    var i = list.length;
    while (i > 0 && list[i - 1] > value) {
        i--;
    }
    list.splice(i, 0, value);
}

/** WebvttSubtitle.getCues of the cues shown (indices, in file order): a cue drawn the same as one already taken is
 * shown once; the normal cues are joined into one, under the others, one under the other */
function cuesAt(cues: Cue[], shown: number[]): Cue[] {
    var list: Cue[] = [];
    var taken: { [drawn: string]: boolean } = {};
    var normal: Cue | null = null;
    var joined = false;
    for (var i = 0; i < shown.length; i++) {
        var cue = cues[shown[i]];
        if (taken[cue.drawn]) {
            continue;
        }
        taken[cue.drawn] = true;
        if (!cue.normal) {
            list.push(cue);
        } else if (!normal) {
            normal = cue;
        } else {
            if (!joined) {
                // (a copy: the first cue's own lists stay as they are)
                normal = { start: normal.start, end: normal.end, text: normal.text, wordStarts: normal.wordStarts.slice(),
                    wordTimes: normal.wordTimes.slice(), normal: true, drawn: '' };
                joined = true;
            }
            var base = normal.text.length + 1;
            normal.text += '\n' + cue.text;
            for (var w = 0; w < cue.wordStarts.length; w++) {
                normal.wordStarts.push(base + cue.wordStarts[w]);
                normal.wordTimes.push(cue.wordTimes[w]);
            }
        }
    }
    if (normal) {
        list.push(normal);
    }
    return list;
}

/** Character.isWhitespace or Character.isSpaceChar (manual captions pad their lines with no-break spaces, which within
 * a sentence would show as gaps) */
function isSpace(c: number): boolean {
    return c === 32 || c >= 9 && c <= 13 || c >= 0x1c && c <= 0x1f || c === 0xa0 || c === 0x1680 || c >= 0x2000 && c <= 0x200a ||
        c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;
}

/** Sentences.read: the cues' text on one line, one space between words, none at either end, with the times of its
 * words */
function read(cues: Cue[], start: number, end: number): Shown {
    var raw = '';
    var starts: number[] = [];
    var times: number[] = [];
    for (var i = 0; i < cues.length; i++) {
        var text = cues[i].text;
        if (!text) {
            continue;
        }
        if (raw) {
            raw += ' ';
        }
        var base = raw.length;
        raw += text;
        for (var w = 0; w < cues[i].wordStarts.length; w++) {
            starts.push(base + cues[i].wordStarts[w]);
            times.push(cues[i].wordTimes[w]);
        }
    }
    // Where each raw position went
    var out: string[] = [];
    var length = 0;
    var spaced = true;
    var positions: number[] = [];
    for (var p = 0; p < raw.length; p++) {
        positions.push(length);
        var c = raw.charCodeAt(p);
        if (isSpace(c)) {
            if (!spaced) {
                out.push(' ');
                length++;
                spaced = true;
            }
        } else {
            out.push(raw.charAt(p));
            length++;
            spaced = false;
        }
    }
    positions.push(length);
    var joined = out.join('');
    if (spaced && length) {
        joined = joined.slice(0, -1);
    }
    // The spans start at the space before their word, in order of the words, but that's not promised
    var order: number[] = [];
    var sorted = true;
    for (var k = 0; k < starts.length; k++) {
        order.push(k);
        sorted = sorted && (k === 0 || positions[starts[k]] >= positions[starts[k - 1]]);
    }
    if (!sorted) {
        order.sort(function (a, b) { return positions[starts[a]] - positions[starts[b]] || a - b; });
    }
    var wordStarts: number[] = [];
    var wordTimes: number[] = [];
    for (var o = 0; o < order.length; o++) {
        var at = positions[starts[order[o]]];
        if (at < joined.length && (!wordStarts.length || at > wordStarts[wordStarts.length - 1])) {
            wordStarts.push(at);
            wordTimes.push(times[order[o]]);
        }
    }
    return { text: joined, wordStarts: wordStarts, wordTimes: wordTimes, start: start, end: end };
}

/** Where the new text starts in what's shown: past the text shown before (automatic captions show the line before above
 * the new one, overlapping cues show the earlier one with the later), or past the part of it that was new. The text's
 * length when nothing in it is new (the earlier of overlapping cues has ended). */
function newTextStart(text: string, previous: string, previousNew: string): number {
    if (startsWithWords(text, previous)) {
        return Math.min(text.length, previous.length + 1);
    }
    if (startsWithWords(text, previousNew)) {
        return Math.min(text.length, previousNew.length + 1);
    }
    if (endsWithWords(previous, text)) {
        return text.length;
    }
    return 0;
}

function startsWithWords(text: string, prefix: string): boolean {
    return !!prefix && text.length >= prefix.length && text.substr(0, prefix.length) === prefix &&
        (text.length === prefix.length || text.charAt(prefix.length) === ' ');
}

function endsWithWords(text: string, suffix: string): boolean {
    return !!suffix && text.length >= suffix.length && text.substr(text.length - suffix.length) === suffix &&
        (text.length === suffix.length || text.charAt(text.length - suffix.length - 1) === ' ');
}

function toPiece(shown: Shown, start: number): Piece {
    var wordStarts: number[] = [];
    var wordTimes: number[] = [];
    for (var i = 0; i < shown.wordStarts.length; i++) {
        // A span starts at the space before its word, which is just before the new text
        if (shown.wordStarts[i] >= start - 1) {
            var wordStart = Math.max(0, shown.wordStarts[i] - start);
            if (!wordStarts.length || wordStart > wordStarts[wordStarts.length - 1]) {
                wordStarts.push(wordStart);
                wordTimes.push(shown.wordTimes[i]);
            }
        }
    }
    return { text: shown.text.substring(start), wordStarts: wordStarts, wordTimes: wordTimes, start: shown.start, end: shown.end };
}

/** As far into the piece's time as the position is into its text (Piece.timeAt) */
function timeAt(piece: Piece, position: number): number {
    var length = Math.max(1, piece.text.length);
    return piece.start + Math.floor((piece.end - piece.start) * Math.max(0, Math.min(position, length)) / length);
}

/** Util.binarySearchFloor(list, value, inclusive: true, stayInBounds: false) of a list ascending without repeats: the
 * last index at or before value, -1 if none */
function floorIndex(list: number[], value: number): number {
    var lo = 0;
    var hi = list.length - 1;
    var found = -1;
    while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        if (list[mid] <= value) {
            found = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return found;
}

/** Character.isLowerCase: a letter that has an upper case and is not it */
function isLowerCase(c: string): boolean {
    return c !== c.toUpperCase() && c === c.toLowerCase();
}

/** Character.isLetter, for one character: one with cases, or of a script without them */
function isLetter(c: string): boolean {
    return c.toLowerCase() !== c.toUpperCase() ||
        /[ªºƻǀ-ǃʔא-תؠ-يٮ-ۓऄ-हก-ะぁ-ゖァ-ヺ㐀-䶿一-鿿가-힣]/.test(c);
}

function trim(s: string): string {
    // (Java's String.trim: everything up to a space, control characters too)
    return s.replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');
}

/** The sentences of the pieces put together (Sentences.Builder) */
class Builder {
    text: string;
    punctuated = false;
    /** How many sentence ends splitAtEnds found */
    ends = 0;
    private offsets: number[] = [];
    // (where splitAtEnds and cutAtPauses go on from, on their next call)
    private endsAt = 0;
    private endsStart = 0;
    private pausesAt = -1;
    private partStart = 0;

    constructor(private pieces: Piece[]) {
        var parts: string[] = [];
        var length = 0;
        for (var i = 0; i < pieces.length; i++) {
            if (i) {
                length++;
            }
            this.offsets.push(length);
            parts.push(pieces[i].text);
            length += pieces[i].text.length;
        }
        this.text = parts.join(' ');
    }

    /** Cuts the text after each sentence's end: a full stop, a question or exclamation mark, an ellipsis (with any
     * closing quotes or brackets after them) and a space. Not after an abbreviation or an initial, nor before a word in
     * lower case. Counts them in ends. Reads on from where it stopped, some chars characters a call (a sentence's end
     * read whole); true once through the text */
    splitAtEnds(out: number[][], chars: number): boolean {
        var text = this.text;
        var length = text.length;
        var start = this.endsStart;
        var ends = this.ends;
        var stop = Math.min(length, this.endsAt + chars);
        for (var i = this.endsAt; i < stop; i++) {
            var c = text.charAt(i);
            var isWide = WIDE_ENDS.indexOf(c) >= 0;
            if (!isWide && ENDS.indexOf(c) < 0) {
                continue;
            }
            var markStart = i;
            var isDotsOnly = c === '.' || c === '…';
            var end = i + 1;
            // E.g. ?! or ... or a closing quote
            while (end < length) {
                var next = text.charAt(end);
                if (ENDS.indexOf(next) >= 0 || WIDE_ENDS.indexOf(next) >= 0) {
                    isWide = isWide || WIDE_ENDS.indexOf(next) >= 0;
                    isDotsOnly = isDotsOnly && (next === '.' || next === '…');
                } else if (CLOSERS.indexOf(next) < 0) {
                    break;
                }
                end++;
            }
            i = end - 1;
            // E.g. 3.5 or youtube.com
            if (!isWide && end < length && text.charAt(end) !== ' ') {
                continue;
            }
            if (isDotsOnly && (this.isAbbreviation(markStart) || this.isLowerCaseNext(end))) {
                continue;
            }
            this.addTrimmed(start, end, out);
            start = end;
            ends++;
        }
        this.endsAt = i;
        this.endsStart = start;
        this.ends = ends;
        if (i < length) {
            return false;
        }
        this.addTrimmed(start, length, out);
        return true;
    }

    private isAbbreviation(dotPosition: number): boolean {
        var text = this.text;
        var start = (dotPosition >= 1 ? text.lastIndexOf(' ', dotPosition - 1) : -1) + 1;
        while (start < dotPosition && OPENERS.indexOf(text.charAt(start)) >= 0) {
            start++;
        }
        var word = text.substring(start, dotPosition);
        if (!word) {
            return false;
        }
        // An initial, or e.g. U.S.
        if (word.length === 1 && isLetter(word) || word.indexOf('.') >= 0) {
            return true;
        }
        return ABBREVIATIONS.hasOwnProperty(word.toLowerCase());
    }

    private isLowerCaseNext(position: number): boolean {
        var text = this.text;
        while (position < text.length && (text.charAt(position) === ' ' || OPENERS.indexOf(text.charAt(position)) >= 0)) {
            position++;
        }
        return position < text.length && isLowerCase(text.charAt(position));
    }

    private addTrimmed(start: number, end: number, out: number[][]): void {
        var text = this.text;
        while (start < end && text.charAt(start) === ' ') {
            start++;
        }
        while (end > start && text.charAt(end - 1) === ' ') {
            end--;
        }
        if (end > start) {
            out.push([start, end]);
        }
    }

    /** Cuts at each pause at least that long (any pause, in text without punctuation), then as long sentences are.
     * Reads on from where it stopped in the range, some chars characters a call; true once through it */
    cutAtPauses(start: number, end: number, minPauseUs: number, out: number[][], chars: number): boolean {
        var text = this.text;
        if (this.pausesAt < 0) {
            this.pausesAt = start + 1;
            this.partStart = start;
        }
        var partStart = this.partStart;
        var stop = Math.min(end - 1, this.pausesAt + chars);
        for (var i = this.pausesAt; i < stop; i++) {
            if (text.charAt(i) === ' ' && this.pauseUsAt(i) >= minPauseUs) {
                this.cutLong(partStart, i, out);
                partStart = i + 1;
            }
        }
        if (i < end - 1) {
            this.pausesAt = i;
            this.partStart = partStart;
            return false;
        }
        this.cutLong(partStart, end, out);
        this.pausesAt = -1;
        return true;
    }

    /** Cuts a sentence too long to read at a glance, at the space after the longest pause, else after the comma nearest
     * its middle, else nearest its middle */
    private cutLong(start: number, end: number, out: number[][]): void {
        if (end - start <= MAX_CHARS) {
            this.addTrimmed(start, end, out);
            return;
        }
        var text = this.text;
        var middle = Math.floor((start + end) / 2);
        var pauseAt = -1;
        var longestPauseUs = PAUSE_US - 1;
        var clauseAt = -1;
        var anyAt = -1;
        for (var i = start + MIN_PART_CHARS; i < end - MIN_PART_CHARS; i++) {
            if (text.charAt(i) !== ' ') {
                continue;
            }
            var pauseUs = this.pauseUsAt(i);
            if (pauseUs > longestPauseUs) {
                longestPauseUs = pauseUs;
                pauseAt = i;
            }
            var before = text.charAt(i - 1);
            var after = text.charAt(i + 1);
            if ((CLAUSE_ENDS.indexOf(before) >= 0 || CLAUSE_ENDS.indexOf(after) >= 0) &&
                (clauseAt === -1 || Math.abs(i - middle) < Math.abs(clauseAt - middle))) {
                clauseAt = i;
            }
            if (anyAt === -1 || Math.abs(i - middle) < Math.abs(anyAt - middle)) {
                anyAt = i;
            }
        }
        var at = pauseAt !== -1 ? pauseAt : clauseAt !== -1 ? clauseAt : anyAt;
        if (at === -1) {
            // One long word, or text without spaces
            this.addTrimmed(start, end, out);
            return;
        }
        this.cutLong(start, at, out);
        this.cutLong(at + 1, end, out);
    }

    /** From the start of the word before the space to the start of the word after it. None within a line whose words
     * have no times of their own: those are only guessed from where in the line they are */
    private pauseUsAt(space: number): number {
        var piece = this.pieceAt(space - 1);
        if (piece === this.pieceAt(space + 1) && !this.pieces[piece].wordStarts.length) {
            return 0;
        }
        return this.startUsAt(space + 1) - this.startUsAt(space - 1);
    }

    /** The piece the position is in: on the space between two, the next one */
    private pieceAt(position: number): number {
        var index = Math.max(0, floorIndex(this.offsets, position));
        if (index + 1 < this.pieces.length && position >= this.offsets[index] + this.pieces[index].text.length) {
            index++;
        }
        return index;
    }

    /** When the word at the position starts to be said */
    startUsAt(position: number): number {
        var index = this.pieceAt(position);
        var piece = this.pieces[index];
        var inPiece = Math.max(0, position - this.offsets[index]);
        if (piece.wordStarts.length) {
            var word = floorIndex(piece.wordStarts, inPiece);
            return word >= 0 ? piece.wordTimes[word] : piece.start;
        }
        return timeAt(piece, inPiece);
    }

    /** When the text up to the position (inclusive) has been said */
    saidUsAt(position: number): number {
        var index = this.pieceAt(position);
        var piece = this.pieces[index];
        var inPiece = Math.max(0, position - this.offsets[index]);
        if (piece.wordStarts.length) {
            var word = floorIndex(piece.wordStarts, inPiece);
            var wordStartUs = word >= 0 ? piece.wordTimes[word] : piece.start;
            var nextWordStartUs = word + 1 < piece.wordStarts.length ? piece.wordTimes[word + 1] : piece.end;
            return Math.max(wordStartUs, Math.min(nextWordStartUs, wordStartUs + MAX_WORD_US));
        }
        return timeAt(piece, inPiece + 1);
    }
}
