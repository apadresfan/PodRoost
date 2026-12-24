# PodRoost

**A home for your podcasts, with AI notes.**

PodRoost is a simple, installable podcast player that runs entirely in the
browser. No build step, no account, no cloud AI. The one external download
is optional: if you ask PodRoost to transcribe an episode that has no
publisher transcript, it fetches the Whisper speech model (see below) and
then runs it on your device.

**Design: Primary Blocks on Classroom Navy** — a minimalist
elementary-classroom scheme: deep navy (#16213e) background, cream text on
the navy, black text on the light blocks, 2px black borders, rounded
blocks, and bold contrasting primary colors (red header, blue player bar,
yellow and green
accents, rotating light blue/yellow/green episode blocks).

## Features

- **Find shows** — search podcasts by name (iTunes Search API), or paste an
  RSS feed URL to open it directly.
- **Subscribe** — your library of shows, with episode lists showing artwork,
  dates, durations and descriptions.
- **Player** — play/pause, seek bar, skip back 15 seconds / forward 30
  seconds, playback speed (0.75×–2×), sleep timer (including "end of
  episode"), Up Next queue with automatic next episode, resume position per
  episode, mark episodes listened/unlistened from the episode list or
  the player, sort episodes from a dropdown (release date newest/oldest,
  title A–Z/Z–A, or duration shortest/longest), and hide listened
  episodes with a toggle that shows how many are hidden.
- **Lock-screen controls** — Media Session API metadata (album: PodRoost)
  with play/pause, skip and next handlers where the browser supports them.
- **Publisher transcripts** — when a feed provides one
  (`podcast:transcript`: JSON, WebVTT, SRT, or plain text), episodes get a
  Transcript button in the player and on the episode row. Timed transcripts
  show as readable paragraphs with timestamps: tap a paragraph to jump the
  audio there, the current paragraph highlights and auto-scrolls during
  playback (scrolling by hand pauses follow-along, with a Follow playback
  button to resume), and a search box finds text with a match count and
  jump-to-match. Plain-text transcripts show as paragraphs without
  tap-to-jump; episodes without one say so plainly. Fetched transcripts
  are cached on-device (last 20 episodes) so reopening is instant.
- **Make a transcript (on-device Whisper)** — when a show provides no
  transcript, the transcript panel offers "Transcribe this episode."
  You pick the speech model size, and the choice is remembered:
  **Small** (whisper-tiny.en, ~40 MB download, faster, rougher on names)
  or **Bigger** (whisper-base.en, ~140 MB download, better names and
  accuracy, slower; Bigger is the default). The model downloads once from
  the Hugging Face CDN via transformers.js and stays in the browser
  cache — a "downloaded ✓" badge shows which sizes are already on the
  device. Transcription then runs entirely on-device: playback pauses,
  a progress bar shows each stage (model download, fetching audio,
  transcribing by timestamp) with elapsed time and a Cancel button, and
  the result appears in the same timed-paragraph view (tap-to-jump,
  highlight/follow, search), labeled "Made on this device — Whisper
  (small/bigger)." Made transcripts are saved in the same per-episode
  cache, feed AI Notes, and can be deleted or redone at the other size.
  A publisher transcript always wins when the feed provides one, and
  transcription never starts by itself.
- **AI Notes** — one tap builds a summary, key points, and people/places and
  topics mentioned, extracted on-device from the publisher transcript when
  the feed provides one (`podcast:transcript`), otherwise from a transcript
  made on this device when one exists, otherwise from the episode
  description. The source is always labeled. No cloud AI, no API key.
- **Installable PWA** — web app manifest, theme color, app icons, and a
  service worker that caches the app shell for offline opening. An
  Add to Home Screen card explains the iPhone steps; its × / "Got it —
  hide this" dismissal is remembered on the device (a small "Install
  PodRoost" footer link brings the card back), and it never shows when
  running installed. Because iOS Safari
  ignores SVG apple-touch-icons, the home-screen icon is a real PNG file
  (`icon-180.png`, referenced from `index.html`); the manifest lists
  `icon-192.png` and `icon-512.png` (any + maskable) alongside the SVG.

## Run it locally

Any static file server works. From this folder:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000> in a browser. Serving over `http://localhost`
(or HTTPS) is needed for the service worker and install prompt; opening
`index.html` as a `file://` page still plays podcasts, but without the
offline shell.

## Files

| File | What it is |
| --- | --- |
| `index.html` | Page structure |
| `styles.css` | Mobile-first Primary Blocks styling (classroom primary colors) |
| `app.js` | Search, RSS parsing, player, queue, transcripts, on-device Whisper, AI Notes |
| `manifest.webmanifest` | PWA manifest (name/short name: PodRoost) |
| `sw.js` | Service worker — caches the app shell only |
| `icon.svg` | App icon (Echo the Owl — red owl on a branch, Classroom Navy) |
| `icon-180.png` / `icon-192.png` / `icon-512.png` | PNG app icons (iOS home screen + manifest) |

## Honest notes

- **Your library lives on each device.** Subscriptions, queue, playback
  positions and played state are stored in the browser's `localStorage`.
  They do not sync between phone and computer, and clearing site data
  clears the library.
- **RSS loads through a proxy fallback.** Browsers block most podcast feeds
  with CORS, so PodRoost tries the feed directly, then public CORS proxies
  (`api.allorigins.win`, `corsproxy.io`). Most feeds load, but some may fail,
  and the proxies are third-party services outside PodRoost's control.
- **AI Notes are basic and extractive.** They pick the most representative
  sentences from the transcript or description on your device. They are not
  a cloud AI summary and cannot answer questions about an episode.
- **Audio streams from the publisher.** Episodes play from the feed's own
  audio URL; there are no offline downloads.
- **On-device transcription has real limits.** Keep PodRoost open on
  screen while Whisper works — Safari slows or pauses background pages,
  so there is no overnight transcription. It uses real battery, and a
  long episode can take a good chunk of its running time. Wi-Fi is
  recommended for the first model download (~40 MB small, ~140 MB
  bigger). Some shows block downloading their audio file (CORS), even
  through the proxy fallback; those episodes cannot be transcribed and
  PodRoost says so instead of failing silently. Episodes over 2 hours
  are refused to protect iPhone memory. The model files come from the
  Hugging Face CDN and the transformers.js library from the jsDelivr
  CDN, both only when you tap Transcribe; the episode audio itself
  never leaves the device, and clearing site data removes the cached
  model and made transcripts.

Live site (GitHub Pages): https://apadresfan.github.io/PodRoost/
