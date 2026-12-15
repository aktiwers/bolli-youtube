# Third-party code in the app

| File | What | Version | Licence | Source |
|---|---|---|---|---|
| `qrcode.js` | QR Code Generator for JavaScript, by Kazuhiko Arase | 1.4.4 (npm `qrcode-generator`, sha1 63f771224854759329a99048806a53ed278740e7) | MIT, see `qrcode-LICENSE.txt` | https://github.com/kazuhikoarase/qrcode-generator |
| `../../../src/youtube/player/sentences.ts` (built into `app.js`) | The subtitle style "Sentence by sentence": a port to TypeScript of Electric Eel's `Sentences.java`, and of how its ExoPlayer 2.10 WebVTT decoder (`WebvttDecoder`, `WebvttCueParser`, `WebvttSubtitle`) reads a file | Electric Eel commit fb8b57122afd96f57d97eaddc025ef6ce3fca8f8 (2026-12-12) | Electric Eel: MIT, see `electriceel-LICENSE.txt`. ExoPlayer: Apache 2.0, see `../fonts/LICENSE-Roboto.txt` (the Apache License 2.0 text) | https://github.com/cygnusx-1-org/electriceel |

`qrcode.js` is unchanged. It is plain ES5 (checked with acorn) and makes no network calls. The app loads it only when the login screen needs a QR code (`src/ui/qr.ts`).

`sentences.ts` is a port, not a copy: the same rules and numbers, the same sentences at the same times for the same file (checked against Electric Eel's own Java code on test files), with the differences it lists in its comments. It makes no network calls.
