'use strict';

/* PodRoost — a home for your podcasts, with AI notes.
   Static PWA, no build step. The only external code is transformers.js,
   loaded from a CDN on demand when Ronald asks Whisper to transcribe an
   episode with no publisher transcript; the model then caches on-device.
   Library, queue, positions and played state live in localStorage on this device. */

const $ = (sel) => document.querySelector(sel);

const STORAGE_KEY = 'podroost.v1';
const INSTALL_DISMISSED_KEY = 'podroost.installDismissed';
const TRANSCRIPT_CACHE_KEY = 'podroost.transcripts.v1';
const TRANSCRIPT_CACHE_MAX = 20; // episodes kept; oldest evicted first
const WHISPER_DOWNLOADED_KEY = 'podroost.whisperModels.v1';

/* On-device Whisper models (transformers.js, Xenova ONNX builds).
   Small is fully 8-bit quantized (~40 MB). Bigger keeps a full-precision
   encoder with an 8-bit decoder (~140 MB) — the encoder is the part that
   loses accuracy when quantized, and names matter. Model files download
   once from the Hugging Face CDN and stay in the browser cache; the audio
   itself never leaves the device. */
const WHISPER_MODELS = {
  small: {
    id: 'Xenova/whisper-tiny.en', label: 'small', sizeLabel: '~40 MB',
    dtype: 'q8',
  },
  bigger: {
    id: 'Xenova/whisper-base.en', label: 'bigger', sizeLabel: '~140 MB',
    dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' },
  },
};
const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
const WHISPER_SLICE_SEC = 300;      // transcribe in ~5-minute windows
const WHISPER_OVERLAP_SEC = 2;      // small overlap so boundary words survive
const WHISPER_MAX_SEC = 2 * 60 * 60; // decoded-audio memory guard for iPhone

function normalizeWhisperModel(value) {
  return value === 'small' || value === 'bigger' ? value : 'bigger';
}
const SUGGESTIONS = ['Crime Junkie', 'The Daily', 'Hard Fork', 'Stuff You Should Know', 'Radiolab'];

/* ---------------- State ---------------- */

const defaultState = () => ({
  subscriptions: [], // {id, title, author, feedUrl, artwork}
  queue: [],         // episode snapshots, in play order
  positions: {},     // episodeId -> seconds
  played: {},        // episodeId -> true
  speed: 1,
  episodeSort: 'date-newest', // see EPISODE_SORTS — episode list order
  hideListened: false,   // true hides listened episodes from the show episode list
  whisperModel: 'bigger', // 'small' | 'bigger' — Ronald picks, remembered
});

const EPISODE_SORTS = [
  'date-newest', 'date-oldest',
  'title-az', 'title-za',
  'duration-shortest', 'duration-longest',
];

/* Valid sort key for a stored/chosen value. Migrates the old release-date
   keys ('newest'/'oldest') and falls back to newest-first for anything else. */
function normalizeEpisodeSort(value) {
  if (value === 'newest') return 'date-newest';
  if (value === 'oldest') return 'date-oldest';
  return EPISODE_SORTS.indexOf(value) >= 0 ? value : 'date-newest';
}

let state = loadState();
let currentEpisode = null;
let currentShow = null;      // show whose episode list is open
let episodeCache = {};       // feedUrl -> {show, episodes}
let sleepTimerId = null;
let sleepAtEpisodeEnd = false;
let lastPositionSave = 0;
let seeking = false;

/* Transcript panel state for the episode in the player. The transcript is
   either the publisher's (feed-provided, always wins) or one made on this
   device with Whisper when the show provides none. */
let transcriptState = {
  episodeId: null,   // episode the loaded paragraphs belong to
  paragraphs: [],    // [{start, end, text, speaker}] — start/end null when untimed
  timed: false,
  source: null,      // 'publisher' | 'whisper' | null
  model: null,       // Whisper model size that made it: 'small' | 'bigger'
  activeIndex: -1,   // paragraph matching the playhead
  follow: true,      // auto-scroll with playback until the user scrolls manually
  programmaticScroll: false,
  query: '',
  matches: [],       // paragraph indexes containing the search query
  matchPos: -1,      // position within matches
  loadingFor: null,  // episodeId a fetch is in flight for
};

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const loaded = Object.assign(defaultState(), JSON.parse(raw));
    loaded.episodeSort = normalizeEpisodeSort(loaded.episodeSort);
    loaded.hideListened = !!loaded.hideListened;
    loaded.whisperModel = normalizeWhisperModel(loaded.whisperModel);
    return loaded;
  } catch (e) {
    return defaultState();
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) { /* storage full or unavailable — keep playing */ }
}

/* ---------------- Small helpers ---------------- */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function hashId(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return 'ep' + h.toString(36);
}

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return (h > 0 ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
}

function fmtDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function fmtDuration(sec) {
  if (!sec || !isFinite(sec)) return '';
  const mins = Math.round(sec / 60);
  if (mins < 60) return mins + ' min';
  return Math.floor(mins / 60) + ' hr ' + (mins % 60) + ' min';
}

function stripHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}

/* Keep publisher description markup, minus anything that can run code. */
function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  doc.querySelectorAll('script, style, iframe, object, embed, form, link, meta').forEach((el) => el.remove());
  doc.body.querySelectorAll('*').forEach((el) => {
    [...el.attributes].forEach((attr) => {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim().toLowerCase();
      if (name.startsWith('on') || ((name === 'href' || name === 'src') && value.startsWith('javascript:'))) {
        el.removeAttribute(attr.name);
      }
    });
    if (el.tagName === 'A') { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener'); }
  });
  return doc.body.innerHTML;
}

function setStatus(el, message, isError) {
  el.textContent = message || '';
  el.classList.toggle('error', !!isError);
}

/* ---------------- Fetching (direct, then CORS-proxy fallback) ---------------- */

const PROXIES = [
  (url) => url,
  (url) => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(url),
  (url) => 'https://corsproxy.io/?url=' + encodeURIComponent(url),
];

async function fetchWithTimeout(url, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms || 20000);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/* Try the URL directly, then through public CORS proxies. Returns response text. */
async function fetchTextChain(url) {
  let lastError = null;
  for (const wrap of PROXIES) {
    try {
      const res = await fetchWithTimeout(wrap(url));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      if (text && text.trim()) return text;
      throw new Error('Empty response');
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('Could not fetch ' + url);
}

/* ---------------- Podcast search (iTunes Search API) ---------------- */

async function searchPodcasts(term) {
  const url = 'https://itunes.apple.com/search?media=podcast&entity=podcast&limit=30&term=' +
    encodeURIComponent(term);
  const text = await fetchTextChain(url);
  const data = JSON.parse(text);
  return (data.results || [])
    .filter((r) => r.feedUrl)
    .map((r) => ({
      title: r.collectionName || r.trackName || 'Untitled show',
      author: r.artistName || '',
      feedUrl: r.feedUrl,
      artwork: r.artworkUrl600 || r.artworkUrl100 || '',
    }));
}

/* ---------------- RSS parsing ---------------- */

function parseDuration(value) {
  if (!value) return 0;
  value = String(value).trim();
  if (/^\d+$/.test(value)) return parseInt(value, 10);
  const parts = value.split(':').map((p) => parseInt(p, 10) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function childText(el, tagNames) {
  for (const tag of tagNames) {
    const found = el.getElementsByTagName(tag)[0];
    if (found && found.textContent.trim()) return found.textContent.trim();
  }
  return '';
}

function childAttr(el, tagNames, attr) {
  for (const tag of tagNames) {
    const found = el.getElementsByTagName(tag)[0];
    if (found && found.getAttribute(attr)) return found.getAttribute(attr);
  }
  return '';
}

function parseFeed(xmlText, feedUrl) {
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  if (doc.querySelector('parsererror')) throw new Error('That feed could not be read as RSS.');
  const channel = doc.getElementsByTagName('channel')[0] || doc.documentElement;

  const show = {
    title: childText(channel, ['title']) || 'Untitled show',
    author: childText(channel, ['itunes:author', 'managingEditor', 'author']),
    feedUrl,
    artwork: childAttr(channel, ['itunes:image'], 'href') ||
      childText(channel.getElementsByTagName('image')[0] || channel, ['url']),
    description: childText(channel, ['description', 'itunes:summary']),
  };

  const episodes = [];
  const items = channel.getElementsByTagName('item');
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const enclosure = item.getElementsByTagName('enclosure')[0];
    const audioUrl = enclosure ? enclosure.getAttribute('url') : '';
    if (!audioUrl) continue;

    const transcriptEl = item.getElementsByTagName('podcast:transcript')[0];
    const guid = childText(item, ['guid']) || audioUrl;

    episodes.push({
      id: hashId(feedUrl + '|' + guid),
      showTitle: show.title,
      feedUrl,
      title: childText(item, ['title']) || 'Untitled episode',
      date: childText(item, ['pubDate']),
      durationSec: parseDuration(childText(item, ['itunes:duration'])),
      description: childText(item, ['content:encoded', 'description', 'itunes:summary']),
      audioUrl,
      artwork: childAttr(item, ['itunes:image'], 'href') || show.artwork,
      transcriptUrl: transcriptEl ? (transcriptEl.getAttribute('url') || '') : '',
      transcriptType: transcriptEl ? (transcriptEl.getAttribute('type') || '') : '',
    });
  }
  return { show, episodes };
}

async function loadFeed(feedUrl) {
  if (episodeCache[feedUrl]) return episodeCache[feedUrl];
  const xml = await fetchTextChain(feedUrl);
  const parsed = parseFeed(xml, feedUrl);
  episodeCache[feedUrl] = parsed;
  return parsed;
}

/* ---------------- Subscriptions & queue ---------------- */

function isSubscribed(feedUrl) {
  return state.subscriptions.some((s) => s.feedUrl === feedUrl);
}

function subscribe(show) {
  if (isSubscribed(show.feedUrl)) return;
  state.subscriptions.push({
    id: hashId(show.feedUrl),
    title: show.title,
    author: show.author || '',
    feedUrl: show.feedUrl,
    artwork: show.artwork || '',
  });
  saveState();
  renderLibrary();
}

function unsubscribe(feedUrl) {
  state.subscriptions = state.subscriptions.filter((s) => s.feedUrl !== feedUrl);
  saveState();
  renderLibrary();
}

function addToQueue(episode) {
  if (state.queue.some((e) => e.id === episode.id)) return false;
  state.queue.push(episode);
  saveState();
  renderQueue();
  return true;
}

function removeFromQueue(episodeId) {
  state.queue = state.queue.filter((e) => e.id !== episodeId);
  saveState();
  renderQueue();
}

/* ---------------- Views ---------------- */

const VIEWS = ['library', 'search', 'show', 'queue'];

function showView(name) {
  VIEWS.forEach((v) => { $('#view-' + v).hidden = v !== name; });
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.view === name ||
      (name === 'show' && tab.dataset.view === 'library'));
  });
  window.scrollTo(0, 0);
}

function showListItem(show, actionsHtml) {
  return '<li class="show-item">' +
    (show.artwork ? '<img src="' + esc(show.artwork) + '" alt="" loading="lazy">' : '<img alt="">') +
    '<div class="item-main">' +
      '<p class="item-title">' + esc(show.title) + '</p>' +
      (show.author ? '<p class="item-sub">' + esc(show.author) + '</p>' : '') +
    '</div>' +
    '<div class="item-actions">' + actionsHtml + '</div>' +
  '</li>';
}

function renderLibrary() {
  const list = $('#library-list');
  $('#library-empty').hidden = state.subscriptions.length > 0;
  list.innerHTML = state.subscriptions.map((show) =>
    showListItem(show,
      '<button class="btn btn-primary" data-open-show="' + esc(show.feedUrl) + '">Episodes</button>' +
      '<button class="btn" data-unsubscribe="' + esc(show.feedUrl) + '">Unsubscribe</button>')
  ).join('');
}

function renderSearchResults(results) {
  const list = $('#search-results');
  list.innerHTML = results.map((show) => {
    const subscribed = isSubscribed(show.feedUrl);
    return showListItem(show,
      '<button class="btn btn-primary" data-open-show="' + esc(show.feedUrl) + '">Episodes</button>' +
      (subscribed
        ? '<button class="btn" disabled>Subscribed ✓</button>'
        : '<button class="btn" data-subscribe="' + esc(show.feedUrl) + '">Subscribe</button>'));
  }).join('');
  // Remember result metadata so Subscribe/Episodes can use it before the feed loads.
  results.forEach((show) => { pendingShows[show.feedUrl] = show; });
}

const pendingShows = {};

/* Episodes sorted in the chosen order (release date, title, or duration).
   Episodes missing the value being sorted by (unparseable date, or no
   duration) are kept, placed last in either direction; title sorting is
   case-insensitive; ties keep their feed order. Input is not mutated. */
function sortEpisodes(episodes) {
  const sort = normalizeEpisodeSort(state.episodeSort);
  const keyOf = (ep) => {
    if (sort === 'title-az' || sort === 'title-za') {
      return String(ep.title == null ? '' : ep.title).toLowerCase();
    }
    if (sort === 'duration-shortest' || sort === 'duration-longest') {
      const secs = Number(ep.durationSec);
      return isFinite(secs) && secs > 0 ? secs : null;
    }
    const time = Date.parse(ep.date);
    return isNaN(time) ? null : time;
  };
  const descending = sort === 'date-newest' || sort === 'title-za' ||
    sort === 'duration-longest';
  return episodes
    .map((ep, index) => ({ ep, index, key: keyOf(ep) }))
    .sort((a, b) => {
      if (a.key === null && b.key === null) return a.index - b.index;
      if (a.key === null) return 1;
      if (b.key === null) return -1;
      if (a.key !== b.key) {
        const cmp = a.key < b.key ? -1 : 1;
        return descending ? -cmp : cmp;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.ep);
}

/* Episodes to show: listened ones dropped when "Hide listened" is on.
   The input array is not mutated. */
function filterListened(episodes) {
  if (!state.hideListened) return episodes.slice();
  return episodes.filter((ep) => !state.played[ep.id]);
}

function listenedCount(episodes) {
  return episodes.filter((ep) => state.played[ep.id]).length;
}

/* Keep the toggle showing its state: "Hide listened" when off,
   "Show listened (N)" with the hidden count when on. */
function updateHideListenedButton(hiddenCount) {
  const btn = $('#hide-listened-toggle');
  if (!btn) return;
  btn.textContent = state.hideListened
    ? 'Show listened (' + (hiddenCount || 0) + ')'
    : 'Hide listened';
  btn.setAttribute('aria-pressed', String(!!state.hideListened));
  btn.classList.toggle('btn-listened', !!state.hideListened);
}

function renderEpisodeList(episodes) {
  const visible = sortEpisodes(filterListened(episodes));
  const hidden = state.hideListened ? listenedCount(episodes) : 0;
  updateHideListenedButton(hidden);
  const list = $('#episode-list');
  const transcriptCache = loadTranscriptCache();
  list.innerHTML = visible.map((ep) => episodeListItem(ep, transcriptCache)).join('');
  bindEpisodeButtons(list, visible);
  const empty = $('#episode-empty');
  const allHidden = episodes.length > 0 && visible.length === 0 && state.hideListened;
  empty.hidden = !allHidden;
  if (allHidden) {
    $('#episode-empty-text').textContent =
      'All ' + episodes.length + (episodes.length === 1 ? ' episode' : ' episodes') +
      ' here ' + (episodes.length === 1 ? 'is' : 'are') +
      ' marked listened, and listened episodes are hidden.';
    $('#episode-empty-show').textContent = 'Show listened (' + hidden + ')';
  }
}

async function openShow(feedUrl) {
  showView('show');
  const status = $('#show-status');
  const header = $('#show-header');
  const list = $('#episode-list');
  list.innerHTML = '';
  $('#episode-empty').hidden = true;
  const known = pendingShows[feedUrl] ||
    state.subscriptions.find((s) => s.feedUrl === feedUrl) || { title: 'Loading…', author: '', artwork: '' };
  renderShowHeader(known, feedUrl);
  setStatus(status, 'Loading episodes…');
  try {
    const { show, episodes } = await loadFeed(feedUrl);
    currentShow = show;
    pendingShows[feedUrl] = show;
    renderShowHeader(show, feedUrl);
    setStatus(status, episodes.length ? '' : 'No playable episodes found in this feed.');
    renderEpisodeList(episodes);
  } catch (e) {
    setStatus(status, 'Could not load this feed. Some feeds block browser access, even through the proxy fallback. (' + e.message + ')', true);
  }
}

function renderShowHeader(show, feedUrl) {
  const subscribed = isSubscribed(feedUrl);
  $('#show-header').innerHTML =
    (show.artwork ? '<img src="' + esc(show.artwork) + '" alt="">' : '') +
    '<div><h2>' + esc(show.title) + '</h2>' +
    (show.author ? '<p>' + esc(show.author) + '</p>' : '') +
    '<p style="margin-top:10px">' +
      (subscribed
        ? '<button class="btn" data-unsubscribe="' + esc(feedUrl) + '">Unsubscribe</button>'
        : '<button class="btn btn-primary" data-subscribe="' + esc(feedUrl) + '">Subscribe</button>') +
    '</p></div>';
}

function episodeMeta(ep) {
  const bits = [];
  if (ep.date) bits.push(fmtDate(ep.date));
  if (ep.durationSec) bits.push(fmtDuration(ep.durationSec));
  const pos = state.positions[ep.id];
  if (pos && pos > 5 && !state.played[ep.id]) bits.push('Resume at ' + fmtTime(pos));
  if (state.played[ep.id]) bits.push('<span class="played-tag">✓ Listened</span>');
  return bits.join(' · ');
}

/* Row Transcript button for every episode: publisher transcript when the
   feed has one, ✓ when one was made on this device, otherwise an offer to
   make one. Opening it never auto-starts transcription. */
function transcriptRowButton(ep, cache) {
  const made = !ep.transcriptUrl && cache &&
    transcriptCacheMatch(cache.byId[ep.id], ep);
  const title = ep.transcriptUrl
    ? 'Publisher transcript available'
    : made
      ? 'Transcript made on this device'
      : 'No publisher transcript — make one on this device';
  return '<button class="btn btn-transcript-row" data-transcript="' + ep.id +
    '" title="' + title + '">Transcript' + (made ? ' ✓' : '') + '</button>';
}

function episodeListItem(ep, transcriptCache) {
  return '<li class="episode-item' + (state.played[ep.id] ? ' is-played' : '') + '" data-episode-id="' + ep.id + '">' +
    (ep.artwork ? '<img src="' + esc(ep.artwork) + '" alt="" loading="lazy">' : '<img alt="">') +
    '<div class="item-main">' +
      '<p class="item-title">' + esc(ep.title) + '</p>' +
      '<p class="item-meta">' + episodeMeta(ep) + '</p>' +
      (ep.description ? '<p class="item-desc">' + esc(stripHtml(ep.description)) + '</p>' : '') +
    '</div>' +
    '<div class="item-actions">' +
      '<button class="btn" data-play="' + ep.id + '" aria-label="Play episode" title="Play">▶</button>' +
      transcriptRowButton(ep, transcriptCache) +
      '<button class="btn" data-queue="' + ep.id + '">+ Queue</button>' +
      '<button class="btn' + (state.played[ep.id] ? ' btn-listened' : '') +
        '" data-toggle-played="' + ep.id + '" aria-pressed="' + !!state.played[ep.id] + '"' +
        (state.played[ep.id] ? ' title="Tap to mark unlistened"' : '') + '>' +
        (state.played[ep.id] ? '✓ Listened' : 'Mark listened') + '</button>' +
    '</div>' +
  '</li>';
}

function bindEpisodeButtons(container, episodes) {
  const byId = {};
  episodes.forEach((ep) => { byId[ep.id] = ep; });
  container.querySelectorAll('[data-play]').forEach((btn) => {
    btn.addEventListener('click', () => playEpisode(byId[btn.dataset.play], true));
  });
  container.querySelectorAll('[data-queue]').forEach((btn) => {
    btn.addEventListener('click', () => {
      btn.textContent = addToQueue(byId[btn.dataset.queue]) ? 'Queued ✓' : 'In queue ✓';
    });
  });
  container.querySelectorAll('[data-transcript]').forEach((btn) => {
    btn.addEventListener('click', () => openTranscriptForEpisode(byId[btn.dataset.transcript]));
  });
  container.querySelectorAll('[data-toggle-played]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.togglePlayed;
      if (state.played[id]) delete state.played[id]; else state.played[id] = true;
      saveState();
      refreshEpisodeLists();
    });
  });
}

/* Re-render lists that show played/resume state, without refetching feeds. */
function refreshEpisodeLists() {
  updateListenedButton();
  if (currentShow && !$('#view-show').hidden) {
    const cached = episodeCache[currentShow.feedUrl];
    if (cached) renderEpisodeList(cached.episodes);
  }
  renderQueue();
}

function renderQueue() {
  const list = $('#queue-list');
  $('#queue-empty').hidden = state.queue.length > 0;
  const badge = $('#queue-count');
  badge.hidden = state.queue.length === 0;
  badge.textContent = state.queue.length;
  const transcriptCache = loadTranscriptCache();
  list.innerHTML = state.queue.map((ep) =>
    '<li class="episode-item" data-episode-id="' + ep.id + '">' +
      (ep.artwork ? '<img src="' + esc(ep.artwork) + '" alt="" loading="lazy">' : '<img alt="">') +
      '<div class="item-main">' +
        '<p class="item-title">' + esc(ep.title) + '</p>' +
        '<p class="item-sub">' + esc(ep.showTitle) + '</p>' +
        '<p class="item-meta">' + episodeMeta(ep) + '</p>' +
      '</div>' +
      '<div class="item-actions">' +
        '<button class="btn" data-play="' + ep.id + '" aria-label="Play episode" title="Play">▶</button>' +
        transcriptRowButton(ep, transcriptCache) +
        '<button class="btn" data-remove-queue="' + ep.id + '">Remove</button>' +
      '</div>' +
    '</li>'
  ).join('');
  const byId = {};
  state.queue.forEach((ep) => { byId[ep.id] = ep; });
  list.querySelectorAll('[data-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ep = byId[btn.dataset.play];
      removeFromQueue(ep.id);
      playEpisode(ep, true);
    });
  });
  list.querySelectorAll('[data-remove-queue]').forEach((btn) => {
    btn.addEventListener('click', () => removeFromQueue(btn.dataset.removeQueue));
  });
  list.querySelectorAll('[data-transcript]').forEach((btn) => {
    btn.addEventListener('click', () => openTranscriptForEpisode(byId[btn.dataset.transcript]));
  });
}

/* ---------------- Player ---------------- */

const audio = $('#audio');

function savePosition() {
  if (!currentEpisode || !isFinite(audio.currentTime)) return;
  if (audio.currentTime > 5) state.positions[currentEpisode.id] = Math.floor(audio.currentTime);
  saveState();
}

function playEpisode(episode, openSheet, autoplay) {
  if (!episode) return;
  // Switching episodes stops a transcription job for the old one.
  if (whisperJob && whisperJob.episodeId !== episode.id) cancelWhisperJob();
  savePosition();
  const transcriptWasOpen = !$('#transcript-panel').hidden;
  currentEpisode = episode;
  $('#notes-panel').hidden = true;
  resetTranscriptPanel();
  setStatus($('#player-status'), '');

  audio.src = episode.audioUrl;
  audio.playbackRate = state.speed || 1;
  $('#speed-select').value = String(state.speed || 1);

  // Resume where this episode left off.
  const resumeAt = state.positions[episode.id] || 0;
  const onMeta = () => {
    audio.removeEventListener('loadedmetadata', onMeta);
    if (resumeAt > 5 && (!audio.duration || resumeAt < audio.duration - 10)) {
      audio.currentTime = resumeAt;
    }
    updateSeekUI();
  };
  audio.addEventListener('loadedmetadata', onMeta);

  updatePlayerUI();
  $('#mini-player').hidden = false;
  if (openSheet) $('#player-sheet').hidden = false;
  updateMediaSession();
  // An open transcript panel follows along to the new episode.
  if (transcriptWasOpen) openTranscript();

  if (autoplay === false) { updatePlayButtons(); return; }
  audio.play().catch(() => {
    setStatus($('#player-status'),
      'The audio could not be loaded. The publisher’s audio host may be unreachable from this browser.', true);
  });
}

function updatePlayerUI() {
  if (!currentEpisode) return;
  const ep = currentEpisode;
  $('#mini-title').textContent = ep.title;
  $('#mini-show').textContent = ep.showTitle;
  $('#mini-artwork').src = ep.artwork || 'icon.svg';
  $('#player-title').textContent = ep.title;
  $('#player-show').textContent = ep.showTitle;
  $('#player-artwork').src = ep.artwork || 'icon.svg';
  $('#player-description').innerHTML = ep.description
    ? sanitizeHtml(ep.description)
    : '<p>No description provided.</p>';
  updatePlayButtons();
  updateListenedButton();
  updateSeekUI();
}

function updatePlayButtons() {
  const label = audio.paused ? '▶' : '⏸';
  $('#btn-play').textContent = label;
  $('#mini-play').textContent = label;
}

function updateSeekUI() {
  if (seeking) return;
  const duration = audio.duration || (currentEpisode && currentEpisode.durationSec) || 0;
  $('#seek').value = duration ? Math.round((audio.currentTime / duration) * 1000) : 0;
  $('#time-current').textContent = fmtTime(audio.currentTime);
  $('#time-total').textContent = fmtTime(duration);
}

function togglePlay() {
  if (!currentEpisode) return;
  if (whisperJob && audio.paused) {
    setStatus($('#player-status'),
      'Playback stays paused while transcribing — cancel transcription to play.');
    return;
  }
  if (audio.paused) {
    audio.play().catch(() => {
      setStatus($('#player-status'), 'The audio could not be loaded from the publisher’s host.', true);
    });
  } else {
    audio.pause();
  }
}

function skip(seconds) {
  if (!currentEpisode) return;
  const duration = audio.duration || Infinity;
  audio.currentTime = Math.min(Math.max(0, audio.currentTime + seconds), duration);
  savePosition();
  updateSeekUI();
}

function playNext() {
  while (state.queue.length) {
    const next = state.queue.shift();
    saveState();
    renderQueue();
    if (!currentEpisode || next.id !== currentEpisode.id) {
      playEpisode(next, !$('#player-sheet').hidden);
      return true;
    }
  }
  return false;
}

function markCurrentPlayed() {
  if (!currentEpisode) return;
  state.played[currentEpisode.id] = true;
  delete state.positions[currentEpisode.id];
  saveState();
  refreshEpisodeLists();
}

/* Keep the player's listened button showing the current episode's state:
   "Mark listened" when unlistened, "✓ Listened" when listened. */
function updateListenedButton() {
  const btn = $('#btn-mark-played');
  if (!btn) return;
  const listened = !!(currentEpisode && state.played[currentEpisode.id]);
  btn.textContent = listened ? '✓ Listened' : 'Mark listened';
  btn.classList.toggle('btn-listened', listened);
  btn.setAttribute('aria-pressed', String(listened));
  if (listened) btn.title = 'Tap to mark unlistened'; else btn.removeAttribute('title');
}

/* Toggle listened for the episode in the player, without touching playback.
   Returns the new state, or null when no episode is loaded. */
function toggleCurrentListened() {
  if (!currentEpisode) return null;
  if (state.played[currentEpisode.id]) {
    delete state.played[currentEpisode.id];
    saveState();
    refreshEpisodeLists();
    return false;
  }
  markCurrentPlayed();
  return true;
}

function updateMediaSession() {
  if (!('mediaSession' in navigator) || !currentEpisode) return;
  const ep = currentEpisode;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: ep.title,
      artist: ep.showTitle,
      album: 'PodRoost',
      artwork: ep.artwork ? [{ src: ep.artwork, sizes: '512x512' }] : [],
    });
    navigator.mediaSession.setActionHandler('play', () => audio.play());
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('seekbackward', () => skip(-15));
    navigator.mediaSession.setActionHandler('seekforward', () => skip(30));
    navigator.mediaSession.setActionHandler('nexttrack', () => playNext());
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      if (details.seekTime != null) audio.currentTime = details.seekTime;
    });
  } catch (e) { /* Media Session is a progressive enhancement */ }
}

function setSleepTimer(minutes) {
  clearTimeout(sleepTimerId);
  sleepTimerId = null;
  sleepAtEpisodeEnd = false;
  const status = $('#sleep-status');
  if (minutes === -1) {
    sleepAtEpisodeEnd = true;
    setStatus(status, 'Sleep timer: playback stops at the end of this episode.');
  } else if (minutes > 0) {
    const until = new Date(Date.now() + minutes * 60000);
    setStatus(status, 'Sleep timer: playback stops at ' +
      until.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) + '.');
    sleepTimerId = setTimeout(() => {
      audio.pause();
      $('#sleep-select').value = '0';
      setStatus(status, 'Sleep timer stopped playback. Good night. 🦉');
    }, minutes * 60000);
  } else {
    setStatus(status, '');
  }
}

/* ---------------- AI Notes (on-device, extractive) ---------------- */

const STOP_WORDS = new Set(('the a an and or but if then else of at by for with about into through after over ' +
  'between out against during without before under around among is are was were be been being have has had ' +
  'do does did will would shall should can could may might must i you he she it we they this that these those ' +
  'am an as so than too very just not no yes on in to from up down off again further once here there when ' +
  'where why how all any both each few more most other some such own same don should now s t m re ll ve d ' +
  'one two get got like really also back go going know think thing things way well right yeah oh um uh').split(' '));

const MENTION_STOP = new Set(['I', 'The', 'A', 'An', 'And', 'But', 'Or', 'If', 'When', 'Then', 'So', 'In', 'On',
  'At', 'To', 'For', 'With', 'It', 'This', 'That', 'He', 'She', 'We', 'They', 'You', 'My', 'His', 'Her',
  'Their', 'Our', 'Your', 'Episode', 'Podcast', 'Show', 'Part', 'Chapter']);

function splitSentences(text) {
  const matches = text.match(/[^.!?]+[.!?]+["'”’)]?\s*/g) || [text];
  return matches.map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 5);
}

function wordFrequencies(text) {
  const freq = {};
  (text.toLowerCase().match(/[a-z][a-z'-]+/g) || []).forEach((w) => {
    if (w.length > 2 && !STOP_WORDS.has(w)) freq[w] = (freq[w] || 0) + 1;
  });
  return freq;
}

function scoreSentence(sentence, freq, index, total) {
  const words = sentence.toLowerCase().match(/[a-z][a-z'-]+/g) || [];
  if (!words.length) return 0;
  let score = 0;
  words.forEach((w) => { if (freq[w]) score += freq[w]; });
  score /= Math.sqrt(words.length);
  if (index < total * 0.15) score *= 1.25;       // openings usually frame the episode
  if (words.length > 45) score *= 0.7;           // very long sentences read poorly as notes
  return score;
}

function extractMentions(text) {
  const counts = {};
  const pattern = /\b([A-Z][a-z]+(?:\s+(?:of|the|de|van|von)\s+[A-Z][a-z]+|\s+[A-Z][a-z]+)*)\b/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    let name = match[1].trim();
    // Drop a leading sentence-starter word glued to a real name ("The Daily" -> "Daily" is kept whole;
    // "Then John Smith" -> "John Smith").
    const words = name.split(/\s+/);
    while (words.length > 1 && MENTION_STOP.has(words[0])) words.shift();
    name = words.join(' ');
    if (words.length === 1 && MENTION_STOP.has(name)) continue;
    if (name.length < 3) continue;
    counts[name] = (counts[name] || 0) + 1;
  }
  return Object.entries(counts)
    .filter(([name, count]) => count >= 2 || name.includes(' '))
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 10)
    .map(([name]) => name);
}

function buildNotes(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const sentences = splitSentences(clean);
  const freq = wordFrequencies(clean);
  const scored = sentences.map((sentence, i) => ({
    sentence, i, score: scoreSentence(sentence, freq, i, sentences.length),
  }));
  const ranked = [...scored].sort((a, b) => b.score - a.score);

  const summary = ranked.slice(0, 3).sort((a, b) => a.i - b.i).map((s) => s.sentence);
  const keyPoints = ranked.slice(0, 5).map((s) => s.sentence);
  const topics = Object.entries(freq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([w]) => w);
  return {
    summary,
    keyPoints,
    mentions: extractMentions(clean),
    topics,
    wordCount: clean ? clean.split(/\s+/).length : 0,
  };
}

/* ---------------- Publisher transcripts ----------------
   Feeds may carry a podcast:transcript file: JSON segments, WebVTT, SRT,
   or plain text. Parse any of them into readable paragraphs; timed formats
   keep timestamps so paragraphs can seek, highlight and auto-scroll. */

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&amp;/gi, '&');
}

/* Strip markup tags/entities from one cue and tidy whitespace. */
function cleanCueText(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,!?;:%”’)\]])/g, '$1')
    .trim();
}

/* "01:02:03.456", "02:03,456" or "03.456" -> seconds (null if unparseable). */
function parseTimestamp(value) {
  if (typeof value === 'number' && isFinite(value)) {
    // Some JSON transcripts stamp milliseconds; a start past 10 hours is ms.
    return value > 36000 ? value / 1000 : value;
  }
  const m = String(value || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/);
  if (!m) {
    const plain = parseFloat(value);
    return isFinite(plain) ? plain : null;
  }
  return (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2], 10) * 60) +
    parseInt(m[3], 10) + (m[4] ? parseInt(m[4].padEnd(3, '0'), 10) / 1000 : 0);
}

function parseJsonCues(data) {
  const segments = Array.isArray(data)
    ? data
    : (data.segments || data.captions || data.transcript || data.results || []);
  if (!Array.isArray(segments)) return [];
  const cues = [];
  segments.forEach((seg) => {
    if (typeof seg === 'string') {
      const text = cleanCueText(seg);
      if (text) cues.push({ start: null, end: null, text, speaker: '' });
      return;
    }
    if (!seg || typeof seg !== 'object') return;
    const text = cleanCueText(seg.body || seg.text || seg.caption || seg.content || '');
    if (!text) return;
    cues.push({
      start: parseTimestamp(seg.startTime != null ? seg.startTime
        : seg.start_time != null ? seg.start_time
        : seg.start != null ? seg.start : seg.begin),
      end: parseTimestamp(seg.endTime != null ? seg.endTime
        : seg.end_time != null ? seg.end_time : seg.end),
      text,
      speaker: cleanCueText(seg.speaker || seg.speakerName || ''),
    });
  });
  return cues;
}

/* WebVTT and SRT share the "start --> end" cue shape. */
function parseTimedTextCues(raw) {
  const cues = [];
  String(raw || '').replace(/\r\n?/g, '\n').split(/\n\s*\n/).forEach((block) => {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const timingAt = lines.findIndex((l) => l.includes('-->'));
    if (timingAt < 0) return;
    const timing = lines[timingAt].match(/(\S+)\s*-->\s*(\S+)/);
    if (!timing) return;
    let text = lines.slice(timingAt + 1).join(' ');
    let speaker = '';
    const voice = text.match(/<v(?:\.[^>\s]+)?\s+([^>]+)>/i);
    if (voice) speaker = cleanCueText(voice[1]);
    text = cleanCueText(text);
    if (!speaker) {
      const named = text.match(/^([A-Z][A-Za-z0-9 .'-]{0,29}):\s+(.+)$/);
      if (named && named[1] === named[1].toUpperCase()) {
        speaker = named[1].trim();
        text = named[2];
      }
    }
    if (text) {
      cues.push({
        start: parseTimestamp(timing[1]),
        end: parseTimestamp(timing[2]),
        text,
        speaker,
      });
    }
  });
  return cues;
}

/* Plain text: blank-line paragraphs, long blocks split at sentence ends. */
function parsePlainParagraphs(raw) {
  const blocks = String(raw || '').replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => cleanCueText(b))
    .filter(Boolean);
  const paragraphs = [];
  blocks.forEach((block) => {
    if (block.length <= 700) {
      paragraphs.push({ start: null, end: null, text: block, speaker: '' });
      return;
    }
    let current = '';
    block.match(/[^.!?]+[.!?]+["'”’)]?\s*|[^.!?]+$/g).forEach((sentence) => {
      if (current && (current.length + sentence.length) > 520) {
        paragraphs.push({ start: null, end: null, text: current.trim(), speaker: '' });
        current = '';
      }
      current += sentence;
    });
    if (current.trim()) {
      paragraphs.push({ start: null, end: null, text: current.trim(), speaker: '' });
    }
  });
  return paragraphs;
}

/* Group short cues into readable timed paragraphs: break on speaker change,
   a long pause, ~50 seconds, or ~420 characters. */
function groupCues(cues) {
  const paragraphs = [];
  let current = null;
  cues.forEach((cue) => {
    const startNew = !current ||
      (cue.speaker && current.speaker && cue.speaker !== current.speaker) ||
      (cue.start != null && current.end != null && cue.start - current.end > 8) ||
      (cue.start != null && current.start != null && cue.start - current.start >= 50) ||
      current.text.length >= 420;
    if (startNew) {
      current = {
        start: cue.start, end: cue.end, text: cue.text, speaker: cue.speaker || '',
      };
      paragraphs.push(current);
    } else {
      current.text += ' ' + cue.text;
      if (cue.end != null) current.end = cue.end;
      if (!current.speaker && cue.speaker) current.speaker = cue.speaker;
    }
  });
  return paragraphs;
}

/* Parse any publisher transcript into {paragraphs, timed}. */
function parseTranscript(raw, type) {
  const text = String(raw || '').trim();
  if (!text) return { paragraphs: [], timed: false };
  if ((type && type.includes('json')) || text.startsWith('{') || text.startsWith('[')) {
    try {
      const cues = parseJsonCues(JSON.parse(text));
      if (cues.length) {
        const timed = cues.some((c) => c.start != null);
        return { paragraphs: timed ? groupCues(cues) : cues, timed };
      }
    } catch (e) { /* fall through to text handling */ }
  }
  if (text.includes('-->')) {
    const cues = parseTimedTextCues(text);
    if (cues.length) return { paragraphs: groupCues(cues), timed: true };
  }
  return { paragraphs: parsePlainParagraphs(text), timed: false };
}

/* Plain-text view of a transcript, for AI Notes. */
function transcriptToText(raw, type) {
  return parseTranscript(raw, type).paragraphs.map((p) => p.text).join(' ');
}

/* Paragraph indexes containing the query (case-insensitive). */
function findTranscriptMatches(paragraphs, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const matches = [];
  paragraphs.forEach((p, i) => {
    if ((p.speaker + ' ' + p.text).toLowerCase().includes(q)) matches.push(i);
  });
  return matches;
}

/* Bounded per-episode transcript cache in localStorage (last 20 episodes),
   so reopening a transcript is instant and works offline. */
function loadTranscriptCache() {
  try {
    const parsed = JSON.parse(localStorage.getItem(TRANSCRIPT_CACHE_KEY) || 'null');
    if (parsed && Array.isArray(parsed.order) && parsed.byId) return parsed;
  } catch (e) { /* corrupt cache — start fresh */ }
  return { order: [], byId: {} };
}

/* Does a cache entry belong to this episode, in its current form?
   Publisher entries match on transcript URL; Whisper-made entries match on
   audio URL and only count when the feed provides no transcript — a
   publisher transcript always wins over one we made. */
function transcriptCacheMatch(entry, episode) {
  if (!entry || !Array.isArray(entry.paragraphs) || !entry.paragraphs.length) return false;
  if (episode.transcriptUrl) {
    return entry.source !== 'whisper' && entry.url === episode.transcriptUrl;
  }
  return entry.source === 'whisper' && entry.audioUrl === episode.audioUrl;
}

function cachedTranscript(episode) {
  const entry = loadTranscriptCache().byId[episode.id];
  if (transcriptCacheMatch(entry, episode)) {
    return {
      paragraphs: entry.paragraphs, timed: !!entry.timed, fromCache: true,
      source: entry.source === 'whisper' ? 'whisper' : 'publisher',
      model: entry.model || null,
    };
  }
  return null;
}

function cacheTranscript(episode, parsed, meta) {
  try {
    const cache = loadTranscriptCache();
    cache.byId[episode.id] = {
      url: episode.transcriptUrl || '',
      audioUrl: episode.audioUrl || '',
      source: (meta && meta.source) || 'publisher',
      model: (meta && meta.model) || null,
      timed: parsed.timed,
      paragraphs: parsed.paragraphs,
      savedAt: Date.now(),
    };
    cache.order = cache.order.filter((id) => id !== episode.id);
    cache.order.push(episode.id);
    while (cache.order.length > TRANSCRIPT_CACHE_MAX) {
      delete cache.byId[cache.order.shift()];
    }
    localStorage.setItem(TRANSCRIPT_CACHE_KEY, JSON.stringify(cache));
    return true;
  } catch (e) {
    return false; /* storage full — transcript still shows this visit */
  }
}

function deleteCachedTranscript(episode) {
  try {
    const cache = loadTranscriptCache();
    delete cache.byId[episode.id];
    cache.order = cache.order.filter((id) => id !== episode.id);
    localStorage.setItem(TRANSCRIPT_CACHE_KEY, JSON.stringify(cache));
  } catch (e) { /* ignore — panel state is cleared either way */ }
}

/* Fetch (or reuse the cached) publisher transcript for an episode. */
async function fetchTranscript(episode, force) {
  if (!force) {
    const hit = cachedTranscript(episode);
    if (hit) return hit;
  }
  const raw = await fetchTextChain(episode.transcriptUrl);
  const parsed = parseTranscript(raw, episode.transcriptType);
  if (!parsed.paragraphs.length) throw new Error('Transcript file was empty');
  cacheTranscript(episode, parsed, { source: 'publisher' });
  return {
    paragraphs: parsed.paragraphs, timed: parsed.timed,
    fromCache: false, source: 'publisher', model: null,
  };
}

function resetTranscriptPanel() {
  transcriptState = {
    episodeId: null, paragraphs: [], timed: false, source: null, model: null,
    activeIndex: -1, follow: true, programmaticScroll: false, query: '',
    matches: [], matchPos: -1, loadingFor: null,
  };
  $('#transcript-panel').hidden = true;
  $('#btn-transcript').setAttribute('aria-expanded', 'false');
  $('#transcript-body').innerHTML = '';
  $('#transcript-search-input').value = '';
  setStatus($('#transcript-status'), '');
  $('#transcript-retry').hidden = true;
  $('#transcript-follow').hidden = true;
  if (!whisperJob) $('#whisper-box').hidden = true;
  updateTranscriptSearchUI();
}

/* Episode-row Transcript button: load the episode (paused) and open its
   transcript in the player. */
function openTranscriptForEpisode(episode) {
  if (!episode) return;
  if (!currentEpisode || currentEpisode.id !== episode.id) {
    playEpisode(episode, true, false);
  } else {
    $('#player-sheet').hidden = false;
  }
  openTranscript();
}

async function openTranscript(force) {
  if (!currentEpisode) return;
  const ep = currentEpisode;
  const panel = $('#transcript-panel');
  panel.hidden = false;
  $('#btn-transcript').setAttribute('aria-expanded', 'true');
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  if (!ep.transcriptUrl) {
    // No publisher transcript: show one made on this device if we have it,
    // otherwise offer to make one with Whisper. Never auto-start.
    if (whisperJob && whisperJob.episodeId === ep.id) {
      showWhisperBox('running');
      return;
    }
    const made = cachedTranscript(ep);
    transcriptState.episodeId = ep.id;
    transcriptState.activeIndex = -1;
    transcriptState.follow = true;
    $('#transcript-retry').hidden = true;
    $('#transcript-follow').hidden = true;
    if (made) {
      transcriptState.paragraphs = made.paragraphs;
      transcriptState.timed = made.timed;
      transcriptState.source = 'whisper';
      transcriptState.model = made.model;
      setStatus($('#transcript-status'), whisperTranscriptLabel(made.model) +
        ' · tap a paragraph to jump there');
      renderTranscript();
      updateTranscriptHighlight(true);
      showWhisperBox('made');
    } else {
      transcriptState.paragraphs = [];
      transcriptState.timed = false;
      transcriptState.source = null;
      transcriptState.model = null;
      $('#transcript-body').innerHTML = '';
      setStatus($('#transcript-status'),
        'This show doesn’t provide a transcript for this episode yet.');
      updateTranscriptSearchUI();
      showWhisperBox('ready');
    }
    return;
  }

  // Publisher transcript present — it always wins; no Whisper box.
  $('#whisper-box').hidden = true;

  if (!force && transcriptState.episodeId === ep.id && transcriptState.paragraphs.length) {
    updateTranscriptHighlight(true);
    return;
  }
  if (transcriptState.loadingFor === ep.id) return;

  transcriptState.loadingFor = ep.id;
  setStatus($('#transcript-status'), 'Loading transcript…');
  $('#transcript-retry').hidden = true;
  try {
    const result = await fetchTranscript(ep, force);
    if (!currentEpisode || currentEpisode.id !== ep.id) return; // moved on
    transcriptState.episodeId = ep.id;
    transcriptState.paragraphs = result.paragraphs;
    transcriptState.timed = result.timed;
    transcriptState.source = 'publisher';
    transcriptState.model = null;
    transcriptState.activeIndex = -1;
    transcriptState.follow = true;
    $('#transcript-follow').hidden = true;
    setStatus($('#transcript-status'), result.timed
      ? 'Publisher transcript · tap a paragraph to jump there'
      : 'Publisher transcript · no timestamps, so no tap-to-jump');
    renderTranscript();
    updateTranscriptHighlight(true);
  } catch (e) {
    if (!currentEpisode || currentEpisode.id !== ep.id) return;
    transcriptState.episodeId = ep.id;
    transcriptState.paragraphs = [];
    $('#transcript-body').innerHTML = '';
    setStatus($('#transcript-status'),
      'Could not load the transcript. The publisher’s transcript host may be unreachable from this browser. (' +
      e.message + ')', true);
    $('#transcript-retry').hidden = false;
    updateTranscriptSearchUI();
  } finally {
    if (transcriptState.loadingFor === ep.id) transcriptState.loadingFor = null;
  }
}

function closeTranscript() {
  $('#transcript-panel').hidden = true;
  $('#btn-transcript').setAttribute('aria-expanded', 'false');
}

/* Paragraph text with search matches marked. */
function highlightedText(text, query) {
  const q = String(query || '').trim();
  if (!q) return esc(text);
  const pattern = new RegExp('(' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig');
  return esc(text).replace(pattern, '<mark>$1</mark>');
}

function renderTranscript() {
  const body = $('#transcript-body');
  const query = transcriptState.query;
  body.innerHTML = transcriptState.paragraphs.map((p, i) => {
    const inner =
      (p.start != null ? '<span class="transcript-time">' + fmtTime(p.start) + '</span>' : '') +
      '<span class="transcript-text">' +
        (p.speaker ? '<strong>' + esc(p.speaker) + ':</strong> ' : '') +
        highlightedText(p.text, query) +
      '</span>';
    const classes = 'transcript-para' +
      (i === transcriptState.activeIndex ? ' is-active' : '') +
      (transcriptState.matches.includes(i) ? ' is-match' : '');
    return p.start != null
      ? '<button type="button" class="' + classes + '" data-transcript-para="' + i +
        '" aria-label="Play from ' + fmtTime(p.start) + '">' + inner + '</button>'
      : '<p class="' + classes + '" data-transcript-para="' + i + '">' + inner + '</p>';
  }).join('');
  body.querySelectorAll('[data-transcript-para]').forEach((el) => {
    el.addEventListener('click', () => {
      const p = transcriptState.paragraphs[parseInt(el.dataset.transcriptPara, 10)];
      if (!p || p.start == null) return;
      if (whisperJob) {
        setStatus($('#player-status'),
          'Playback stays paused while transcribing — cancel transcription to play.');
        return;
      }
      transcriptState.follow = true;
      $('#transcript-follow').hidden = true;
      audio.currentTime = p.start;
      savePosition();
      updateSeekUI();
      audio.play().catch(() => {
        setStatus($('#player-status'), 'The audio could not be loaded from the publisher’s host.', true);
      });
      updateTranscriptHighlight(true);
    });
  });
  updateTranscriptSearchUI();
}

function updateTranscriptSearchUI() {
  const count = $('#transcript-search-count');
  const hasQuery = !!transcriptState.query.trim();
  const hasMatches = transcriptState.matches.length > 0;
  count.textContent = !hasQuery ? ''
    : hasMatches
      ? transcriptState.matches.length + (transcriptState.matches.length === 1 ? ' match' : ' matches')
      : 'No matches';
  $('#transcript-search-prev').hidden = !hasMatches;
  $('#transcript-search-next').hidden = !hasMatches;
  $('#transcript-search-input').disabled = !transcriptState.paragraphs.length;
}

function scrollTranscriptTo(index) {
  const body = $('#transcript-body');
  const el = body.querySelector('[data-transcript-para="' + index + '"]');
  if (!el) return;
  transcriptState.programmaticScroll = true;
  body.scrollTo({ top: Math.max(0, el.offsetTop - body.clientHeight / 3), behavior: 'smooth' });
  setTimeout(() => { transcriptState.programmaticScroll = false; }, 450);
}

function jumpToTranscriptMatch(direction) {
  if (!transcriptState.matches.length) return;
  transcriptState.matchPos =
    (transcriptState.matchPos + direction + transcriptState.matches.length) %
    transcriptState.matches.length;
  const index = transcriptState.matches[transcriptState.matchPos];
  scrollTranscriptTo(index);
  const el = $('#transcript-body').querySelector('[data-transcript-para="' + index + '"]');
  if (el) {
    el.classList.add('is-flash');
    setTimeout(() => el.classList.remove('is-flash'), 900);
  }
}

/* Highlight the paragraph under the playhead; auto-scroll only while
   following (manual scrolling pauses follow until re-enabled). */
function updateTranscriptHighlight(forceScroll) {
  if ($('#transcript-panel').hidden || !transcriptState.timed ||
      !currentEpisode || transcriptState.episodeId !== currentEpisode.id) return;
  const t = audio.currentTime || 0;
  let index = -1;
  for (let i = 0; i < transcriptState.paragraphs.length; i++) {
    if (transcriptState.paragraphs[i].start != null && transcriptState.paragraphs[i].start <= t) {
      index = i;
    } else if (transcriptState.paragraphs[i].start != null) {
      break;
    }
  }
  if (index === transcriptState.activeIndex && !forceScroll) return;
  transcriptState.activeIndex = index;
  $('#transcript-body').querySelectorAll('[data-transcript-para]').forEach((el) => {
    el.classList.toggle('is-active',
      parseInt(el.dataset.transcriptPara, 10) === index);
  });
  if (index >= 0 && transcriptState.follow) scrollTranscriptTo(index);
}

/* ---------------- On-device Whisper transcription ----------------
   For episodes with no publisher transcript. Ronald picks the model size;
   the model downloads once from the Hugging Face CDN (transformers.js)
   into the browser cache, then transcription runs entirely on-device.
   Playback pauses during a job, progress is always visible, and nothing
   ever auto-starts. */

let whisperJob = null;          // running job, or null
let whisperBoxMode = 'ready';   // 'ready' | 'made' | 'running' | 'error'
const whisperPipelines = {};    // modelKey -> loaded transformers.js pipeline

function whisperTranscriptLabel(model) {
  return 'Made on this device — Whisper (' + normalizeWhisperModel(model) + ')';
}

/* Which models have finished downloading on this device (our own record;
   the browser cache itself is checked too, in refreshWhisperBadges). */
function downloadedWhisperModels() {
  try {
    const parsed = JSON.parse(localStorage.getItem(WHISPER_DOWNLOADED_KEY) || '{}');
    return { small: !!parsed.small, bigger: !!parsed.bigger };
  } catch (e) {
    return { small: false, bigger: false };
  }
}

function markWhisperModelDownloaded(modelKey) {
  try {
    const models = downloadedWhisperModels();
    models[modelKey] = true;
    localStorage.setItem(WHISPER_DOWNLOADED_KEY, JSON.stringify(models));
  } catch (e) { /* ignore — badge is a nicety, cache still works */ }
  refreshWhisperBadges();
}

function refreshWhisperBadges() {
  const models = downloadedWhisperModels();
  $('#whisper-downloaded-small').hidden = !models.small;
  $('#whisper-downloaded-bigger').hidden = !models.bigger;
  // Best-effort: if the browser cache holds model files but our record was
  // cleared, still show the badge. transformers.js caches under its own name.
  if ('caches' in window && (!models.small || !models.bigger)) {
    caches.keys().then((names) => Promise.all(
      names.map((name) => caches.open(name).then((cache) => cache.keys()))
    )).then((keyLists) => {
      const urls = keyLists.flat().map((req) => req.url);
      ['small', 'bigger'].forEach((key) => {
        if (!models[key] && urls.some((u) => u.includes(WHISPER_MODELS[key].id))) {
          $('#whisper-downloaded-' + key).hidden = false;
        }
      });
    }).catch(() => { /* cache inspection is optional */ });
  }
}

/* ~5-minute transcription windows covering the episode. Each window reads
   a couple of seconds early (overlap) so words on a boundary survive;
   cues from the overlap are dropped by whisperCuesFromChunks. */
function planWhisperSlices(durationSec) {
  const slices = [];
  if (!isFinite(durationSec) || durationSec <= 0) return slices;
  for (let start = 0; start < durationSec; start += WHISPER_SLICE_SEC) {
    slices.push({
      start,
      end: Math.min(durationSec, start + WHISPER_SLICE_SEC),
      readFrom: Math.max(0, start - WHISPER_OVERLAP_SEC),
    });
  }
  return slices;
}

/* transformers.js chunks [{timestamp:[start,end], text}] from one window
   -> cues on the episode timeline. offsetSec is where the window's audio
   began; cues starting before minStartSec belong to the previous window's
   overlap and are dropped. */
function whisperCuesFromChunks(chunks, offsetSec, minStartSec) {
  const cues = [];
  (chunks || []).forEach((chunk) => {
    const text = cleanCueText(chunk && chunk.text);
    if (!text) return;
    const ts = (chunk && chunk.timestamp) || [];
    const start = (typeof ts[0] === 'number' ? ts[0] : 0) + offsetSec;
    const end = (typeof ts[1] === 'number' ? ts[1] : ts[0] || 0) + offsetSec;
    if (start < minStartSec - 0.5) return;
    cues.push({ start, end: Math.max(end, start), text, speaker: '' });
  });
  return cues;
}

function showWhisperBox(mode) {
  whisperBoxMode = mode;
  const box = $('#whisper-box');
  box.hidden = false;
  document.querySelectorAll('input[name="whisper-model"]').forEach((radio) => {
    radio.checked = radio.value === state.whisperModel;
    radio.disabled = mode === 'running';
  });
  refreshWhisperBadges();
  const intro = $('#whisper-intro');
  const startBtn = $('#whisper-start');
  $('#whisper-warning').hidden = mode === 'running';
  $('#whisper-progress-wrap').hidden = mode !== 'running';
  $('#whisper-cancel').hidden = mode !== 'running';
  $('#whisper-cancel').disabled = false;
  $('#whisper-delete').hidden = mode !== 'made';
  startBtn.hidden = mode === 'running';
  if (mode !== 'error') $('#whisper-error').hidden = true;
  if (mode === 'ready' || mode === 'error') {
    intro.textContent = 'No publisher transcript — make one right on this ' +
      'device with Whisper. Free and private: the speech model downloads ' +
      'once, then everything runs here. No account, no cloud.';
    startBtn.textContent = mode === 'error'
      ? 'Try again' : 'Transcribe this episode';
  } else if (mode === 'made') {
    intro.textContent = whisperTranscriptLabel(transcriptState.model) +
      '. Pick a model size and transcribe again to redo it, or delete it.';
    startBtn.textContent = 'Transcribe again';
  } else if (mode === 'running') {
    intro.textContent = 'Making your transcript on this device. ' +
      'Playback is paused — keep PodRoost open until it finishes.';
  }
}

function paintWhisperProgress() {
  if (!whisperJob) return;
  const pct = Math.max(0, Math.min(100, Math.round(whisperJob.progressPct || 0)));
  $('#whisper-progress-bar').style.width = pct + '%';
  $('#whisper-progress-track').setAttribute('aria-valuenow', String(pct));
  const elapsed = fmtTime((Date.now() - whisperJob.startedAt) / 1000);
  $('#whisper-progress-text').textContent =
    (whisperJob.progressText || 'Working…') + ' · ' + elapsed + ' elapsed';
}

function setWhisperProgress(pct, text) {
  if (!whisperJob) return;
  whisperJob.progressPct = pct;
  whisperJob.progressText = text;
  paintWhisperProgress();
}

/* Download the episode audio: direct first, then the same proxy chain as
   feeds. Streams with progress when the host reports a size. */
async function fetchEpisodeAudio(episode, job, onProgress) {
  let lastError = null;
  for (let attempt = 0; attempt < PROXIES.length; attempt++) {
    if (job.cancelled) throw new Error('cancelled');
    const controller = new AbortController();
    const onJobAbort = () => controller.abort();
    job.abort.signal.addEventListener('abort', onJobAbort);
    const timer = setTimeout(() => controller.abort(), 20 * 60 * 1000);
    try {
      onProgress(0, 0, attempt);
      const res = await fetch(PROXIES[attempt](episode.audioUrl),
        { signal: controller.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const type = (res.headers.get('content-type') || '').toLowerCase();
      if (type.includes('text/html') || type.includes('application/json')) {
        throw new Error('host returned a web page, not audio');
      }
      const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        const parts = [];
        let loaded = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value);
          loaded += value.length;
          onProgress(loaded, total, attempt);
        }
        const buffer = new Uint8Array(loaded);
        let at = 0;
        parts.forEach((part) => { buffer.set(part, at); at += part.length; });
        if (loaded < 100000) throw new Error('audio download was too small to be an episode');
        return buffer.buffer;
      }
      const buffer = await res.arrayBuffer();
      if (buffer.byteLength < 100000) throw new Error('audio download was too small to be an episode');
      onProgress(buffer.byteLength, buffer.byteLength, attempt);
      return buffer;
    } catch (e) {
      if (job.cancelled) throw new Error('cancelled');
      lastError = e;
    } finally {
      clearTimeout(timer);
      job.abort.signal.removeEventListener('abort', onJobAbort);
    }
  }
  throw new Error('This show blocks downloading its audio file, even ' +
    'through the proxy fallback, so PodRoost cannot transcribe it. (' +
    (lastError ? lastError.message : 'download failed') + ')');
}

/* Decode compressed audio to mono 16 kHz samples (Int16 to halve memory).
   The compressed buffer and decoded AudioBuffer are released by the caller
   dropping references; only the Int16 samples are kept for slicing. */
async function decodeToMono16k(arrayBuffer) {
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OfflineCtx) throw new Error('This browser cannot decode audio for transcription.');
  let decoded;
  try {
    decoded = await new OfflineCtx(1, 16000, 16000).decodeAudioData(arrayBuffer);
  } catch (e) {
    throw new Error('Safari could not decode this episode’s audio ' +
      '(unusual format, or too large for this device).');
  }
  const durationSec = decoded.duration;
  if (!durationSec || durationSec < 5) {
    throw new Error('The downloaded audio was too short to transcribe.');
  }
  if (durationSec > WHISPER_MAX_SEC) {
    throw new Error('This episode is ' + fmtDuration(durationSec) +
      ' long — over PodRoost’s ' + fmtDuration(WHISPER_MAX_SEC) +
      ' on-device transcription limit for iPhone memory.');
  }
  const channels = [];
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    channels.push(decoded.getChannelData(c));
  }
  const rate = decoded.sampleRate;
  const outLength = Math.floor(durationSec * 16000);
  const samples = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = (i / 16000) * rate;
    const at = Math.floor(pos);
    const frac = pos - at;
    let value = 0;
    for (let c = 0; c < channels.length; c++) {
      const data = channels[c];
      const a = data[Math.min(at, data.length - 1)] || 0;
      const b = data[Math.min(at + 1, data.length - 1)] || 0;
      value += a + (b - a) * frac;
    }
    value /= channels.length;
    samples[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)));
  }
  return { samples, durationSec };
}

/* Load (downloading on first use) the chosen Whisper pipeline. */
async function loadWhisperPipeline(modelKey, onProgress) {
  if (whisperPipelines[modelKey]) return whisperPipelines[modelKey];
  // Only keep one model in memory at a time.
  for (const key of Object.keys(whisperPipelines)) {
    try { await whisperPipelines[key].dispose(); } catch (e) { /* ignore */ }
    delete whisperPipelines[key];
  }
  const transformers = await import(TRANSFORMERS_CDN);
  if (transformers.env) {
    transformers.env.allowLocalModels = false;
    transformers.env.useBrowserCache = true;
  }
  const files = {};
  const transcriber = await transformers.pipeline(
    'automatic-speech-recognition',
    WHISPER_MODELS[modelKey].id,
    {
      dtype: WHISPER_MODELS[modelKey].dtype,
      progress_callback: (event) => {
        if (!event || !event.file) return;
        if (event.status === 'progress' || event.status === 'done') {
          files[event.file] = {
            loaded: event.loaded || 0,
            total: event.total || 0,
          };
          let loaded = 0;
          let total = 0;
          Object.values(files).forEach((f) => { loaded += f.loaded; total += f.total; });
          onProgress(total ? (loaded / total) * 100 : 0, loaded, total);
        }
      },
    }
  );
  whisperPipelines[modelKey] = transcriber;
  markWhisperModelDownloaded(modelKey);
  return transcriber;
}

function endWhisperJob() {
  if (!whisperJob) return;
  clearInterval(whisperJob.timer);
  if (whisperJob.wakeLock) {
    whisperJob.wakeLock.release().catch(() => { /* ignore */ });
  }
  whisperJob = null;
}

function cancelWhisperJob() {
  if (!whisperJob || whisperJob.cancelled) return;
  whisperJob.cancelled = true;
  whisperJob.abort.abort();
  $('#whisper-cancel').disabled = true;
  setWhisperProgress(whisperJob.progressPct,
    'Cancelling — stopping after the current piece…');
}

async function startWhisperTranscription() {
  const ep = currentEpisode;
  if (!ep || whisperJob) return;
  if (ep.transcriptUrl) return; // publisher transcript wins; never offered
  const modelKey = normalizeWhisperModel(state.whisperModel);
  const model = WHISPER_MODELS[modelKey];

  audio.pause();
  setStatus($('#player-status'),
    'Playback paused while PodRoost transcribes on this device.');
  whisperJob = {
    episodeId: ep.id, modelKey, cancelled: false,
    abort: new AbortController(), startedAt: Date.now(),
    progressPct: 0, progressText: 'Starting…', timer: null, wakeLock: null,
  };
  const job = whisperJob;
  job.timer = setInterval(paintWhisperProgress, 1000);
  if (navigator.wakeLock && navigator.wakeLock.request) {
    navigator.wakeLock.request('screen')
      .then((lock) => { job.wakeLock = lock; })
      .catch(() => { /* screen may dim; transcription still runs */ });
  }
  showWhisperBox('running');
  setWhisperProgress(1, 'Preparing the ' + modelKey + ' Whisper model…');

  try {
    // 1) Model (downloads once, then browser cache).
    const already = downloadedWhisperModels()[modelKey];
    const transcriber = await loadWhisperPipeline(modelKey, (pct, loaded, total) => {
      const mb = (n) => (n / 1048576).toFixed(0);
      setWhisperProgress(1 + pct * 0.14,
        'Downloading the ' + modelKey + ' speech model (' + model.sizeLabel +
        ', one time) — ' + Math.round(pct) + '%' +
        (total ? ' (' + mb(loaded) + ' of ' + mb(total) + ' MB)' : '') +
        '. Wi-Fi recommended.');
    });
    if (job.cancelled) throw new Error('cancelled');
    setWhisperProgress(15, already
      ? 'Speech model ready (already downloaded). Fetching the episode audio…'
      : 'Speech model downloaded and saved on this device. Fetching the episode audio…');

    // 2) Episode audio.
    let arrayBuffer = await fetchEpisodeAudio(ep, job, (loaded, total, attempt) => {
      const mb = (n) => (n / 1048576).toFixed(1);
      setWhisperProgress(total ? 15 + (loaded / total) * 10 : 18,
        'Fetching episode audio' + (attempt > 0 ? ' (via proxy)' : '') + ' — ' +
        mb(loaded) + ' MB' + (total ? ' of ' + mb(total) + ' MB' : '') + '…');
    });
    if (job.cancelled) throw new Error('cancelled');

    // 3) Decode to 16 kHz mono, then release the compressed copy.
    setWhisperProgress(26, 'Preparing the audio…');
    const decoded = await decodeToMono16k(arrayBuffer);
    arrayBuffer = null;
    if (job.cancelled) throw new Error('cancelled');

    // 4) Transcribe window by window, progress by audio position.
    const slices = planWhisperSlices(decoded.durationSec);
    const cues = [];
    for (let i = 0; i < slices.length; i++) {
      if (job.cancelled) throw new Error('cancelled');
      const slice = slices[i];
      setWhisperProgress(28 + (slice.start / decoded.durationSec) * 70,
        'Transcribing on this device — ' + fmtTime(slice.start) + ' of ' +
        fmtTime(decoded.durationSec) + ' (' + (i + 1) + ' of ' + slices.length +
        ' pieces). Keep PodRoost open.');
      const from = Math.floor(slice.readFrom * 16000);
      const to = Math.min(decoded.samples.length, Math.ceil(slice.end * 16000));
      const windowAudio = new Float32Array(to - from);
      for (let s = from; s < to; s++) windowAudio[s - from] = decoded.samples[s] / 32768;
      const output = await transcriber(windowAudio, {
        return_timestamps: true,
        chunk_length_s: 30,
        stride_length_s: 5,
      });
      const chunks = (output && output.chunks && output.chunks.length)
        ? output.chunks
        : (output && output.text
          ? [{ timestamp: [slice.start - slice.readFrom, slice.end - slice.readFrom], text: output.text }]
          : []);
      cues.push(...whisperCuesFromChunks(chunks, slice.readFrom, slice.start));
      // Let the UI breathe between windows.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (job.cancelled) throw new Error('cancelled');
    if (!cues.length) {
      throw new Error('Whisper finished but heard no speech it could ' +
        'transcribe in this episode.');
    }
    cues.sort((a, b) => a.start - b.start);
    const paragraphs = groupCues(cues);
    const saved = cacheTranscript(ep,
      { paragraphs, timed: true }, { source: 'whisper', model: modelKey });

    endWhisperJob();
    if (currentEpisode && currentEpisode.id === ep.id) {
      transcriptState.episodeId = ep.id;
      transcriptState.paragraphs = paragraphs;
      transcriptState.timed = true;
      transcriptState.source = 'whisper';
      transcriptState.model = modelKey;
      transcriptState.activeIndex = -1;
      transcriptState.follow = true;
      $('#transcript-follow').hidden = true;
      setStatus($('#transcript-status'), whisperTranscriptLabel(modelKey) +
        ' · tap a paragraph to jump there' +
        (saved ? '' : ' · could not save (storage full), so it shows this visit only'));
      renderTranscript();
      showWhisperBox('made');
      setStatus($('#player-status'),
        'Transcript done ✓ Press play when you’re ready.');
    }
    refreshEpisodeLists();
  } catch (e) {
    const wasCancelled = job.cancelled || e.message === 'cancelled';
    endWhisperJob();
    if (!currentEpisode || currentEpisode.id !== ep.id) return;
    if (wasCancelled) {
      setStatus($('#player-status'), 'Transcription cancelled.');
      // Back to whatever was there before: made transcript or the offer.
      openTranscript();
    } else {
      const errorEl = $('#whisper-error');
      errorEl.textContent = 'Transcription failed. ' + e.message;
      errorEl.hidden = false;
      showWhisperBox(transcriptState.source === 'whisper' &&
        transcriptState.paragraphs.length ? 'made' : 'error');
      errorEl.hidden = false; // showWhisperBox('made') hides it; keep visible
      setStatus($('#player-status'), 'Transcription failed — see the transcript panel.', true);
    }
  }
}

function deleteMadeTranscript() {
  const ep = currentEpisode;
  if (!ep || whisperJob) return;
  deleteCachedTranscript(ep);
  transcriptState.paragraphs = [];
  transcriptState.timed = false;
  transcriptState.source = null;
  transcriptState.model = null;
  transcriptState.activeIndex = -1;
  $('#transcript-body').innerHTML = '';
  $('#transcript-follow').hidden = true;
  setStatus($('#transcript-status'),
    'This show doesn’t provide a transcript for this episode yet.');
  updateTranscriptSearchUI();
  showWhisperBox('ready');
  refreshEpisodeLists();
}

async function generateNotes() {
  if (!currentEpisode) return;
  const ep = currentEpisode;
  const panel = $('#notes-panel');
  const source = $('#notes-source');
  const body = $('#notes-body');
  panel.hidden = false;
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  source.textContent = 'Reading the episode on this device…';
  body.innerHTML = '';

  let text = '';
  let sourceLabel = '';
  if (ep.transcriptUrl) {
    try {
      const result = await fetchTranscript(ep);
      text = result.paragraphs.map((p) => p.text).join(' ');
      if (text) sourceLabel = 'publisher transcript';
    } catch (e) { /* fall back to the description below */ }
  }
  if (!text && !ep.transcriptUrl) {
    const made = cachedTranscript(ep);
    if (made) {
      text = made.paragraphs.map((p) => p.text).join(' ');
      if (text) {
        sourceLabel = 'transcript made on this device (Whisper ' +
          (made.model || 'bigger') + ')';
      }
    }
  }
  if (!text) {
    text = stripHtml(ep.description || '');
    sourceLabel = 'episode description';
  }
  if (!text || text.split(/\s+/).length < 25) {
    source.textContent = 'Source: ' + sourceLabel + ' — too little text to make notes from.';
    body.innerHTML = '<p>This episode doesn’t provide a transcript or a long enough description for AI Notes.</p>';
    return;
  }

  const notes = buildNotes(text);
  source.textContent = 'Source: ' + sourceLabel + ' · ' + notes.wordCount.toLocaleString() +
    ' words read on-device · no cloud AI';
  body.innerHTML =
    '<section class="notes-block summary"><h4>Summary</h4><p>' + esc(notes.summary.join(' ')) + '</p></section>' +
    '<section class="notes-block key-points"><h4>Key points</h4><ul>' + notes.keyPoints.map((p) => '<li>' + esc(p) + '</li>').join('') + '</ul></section>' +
    (notes.mentions.length
      ? '<section class="notes-block mentions-block"><h4>People &amp; places mentioned</h4><ul class="mentions">' +
        notes.mentions.map((m) => '<li>' + esc(m) + '</li>').join('') + '</ul></section>'
      : '') +
    (notes.topics.length
      ? '<section class="notes-block topics-block"><h4>Topics</h4><ul class="mentions">' +
        notes.topics.map((t) => '<li>' + esc(t) + '</li>').join('') + '</ul></section>'
      : '');
}

/* ---------------- Search ---------------- */

async function handleSearch(query) {
  const status = $('#search-status');
  const results = $('#search-results');
  query = query.trim();
  if (!query) return;

  // A pasted RSS URL subscribes/opens directly instead of searching.
  if (/^https?:\/\//i.test(query)) {
    setStatus(status, 'Opening that feed…');
    try {
      const { show } = await loadFeed(query);
      pendingShows[query] = show;
      setStatus(status, '');
      openShow(query);
    } catch (e) {
      setStatus(status, 'Could not load that feed URL. Check the link and try again. (' + e.message + ')', true);
    }
    return;
  }

  setStatus(status, 'Searching…');
  results.innerHTML = '';
  try {
    const shows = await searchPodcasts(query);
    if (!shows.length) {
      setStatus(status, 'No podcasts found for “' + query + '”. Try a different name.');
      return;
    }
    setStatus(status, shows.length + ' result' + (shows.length === 1 ? '' : 's') + ' for “' + query + '”');
    renderSearchResults(shows);
  } catch (e) {
    setStatus(status, 'Search failed — check your connection and try again. (' + e.message + ')', true);
  }
}

/* ---------------- Install card & service worker ---------------- */

function setupInstallCard() {
  const card = $('#install-card');
  const reopen = $('#install-reopen');
  const standalone = window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  // Already installed: the directions never show, and no way-back link either.
  if (standalone) {
    card.hidden = true;
    reopen.hidden = true;
    return;
  }

  const isDismissed = () => {
    try { return !!localStorage.getItem(INSTALL_DISMISSED_KEY); } catch (e) { return false; }
  };
  const showCard = () => {
    card.hidden = false;
    reopen.hidden = true;
  };
  const hideCard = () => {
    card.hidden = true;
    reopen.hidden = false;
  };
  const dismiss = () => {
    try { localStorage.setItem(INSTALL_DISMISSED_KEY, '1'); } catch (e) { /* ignore */ }
    hideCard();
  };

  $('#install-dismiss').addEventListener('click', dismiss);
  $('#install-close').addEventListener('click', dismiss);
  reopen.addEventListener('click', () => {
    try { localStorage.removeItem(INSTALL_DISMISSED_KEY); } catch (e) { /* ignore */ }
    showCard();
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  if (isDismissed()) hideCard();
  else showCard();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then(() => {
    const status = $('#install-status');
    if (status && !$('#install-card').hidden) {
      status.textContent = 'Offline shell ready (service worker registered). ' +
        'Add PodRoost to your Home Screen and it gets its own icon, like an app.';
    }
  }).catch(() => { /* graceful fallback: PodRoost still works as a normal web page */ });
}

/* ---------------- Wiring ---------------- */

function init() {
  // Suggestion chips
  $('#suggestion-chips').innerHTML = SUGGESTIONS.map((name) =>
    '<button type="button" class="chip" data-suggestion="' + esc(name) + '">' + esc(name) + '</button>'
  ).join('');
  document.querySelectorAll('[data-suggestion]').forEach((chip) => {
    chip.addEventListener('click', () => {
      showView('search');
      $('#search-input').value = chip.dataset.suggestion;
      handleSearch(chip.dataset.suggestion);
    });
  });

  // Tabs
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => showView(tab.dataset.view));
  });
  $('#show-back').addEventListener('click', () => showView('library'));

  // Episode sort dropdown (persisted in localStorage with the rest of state)
  const sortSelect = $('#episode-sort');
  sortSelect.value = state.episodeSort;
  sortSelect.addEventListener('change', (event) => {
    state.episodeSort = normalizeEpisodeSort(event.target.value);
    saveState();
    refreshEpisodeLists();
  });

  // Hide/show listened episodes (persisted; composes with the sort above).
  // Marking an episode listened re-renders the list, so with hide on it
  // leaves the view right away.
  updateHideListenedButton(0);
  const setHideListened = (hide) => {
    state.hideListened = hide;
    saveState();
    refreshEpisodeLists();
    if (!currentShow) updateHideListenedButton(0);
  };
  $('#hide-listened-toggle').addEventListener('click', () => {
    setHideListened(!state.hideListened);
  });
  $('#episode-empty-show').addEventListener('click', () => setHideListened(false));

  // Search
  $('#search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    handleSearch($('#search-input').value);
  });

  // Delegated subscribe / unsubscribe / open-show buttons (library, search, show header)
  document.addEventListener('click', (event) => {
    const openBtn = event.target.closest('[data-open-show]');
    if (openBtn) { openShow(openBtn.dataset.openShow); return; }
    const subBtn = event.target.closest('[data-subscribe]');
    if (subBtn) {
      const feedUrl = subBtn.dataset.subscribe;
      const show = pendingShows[feedUrl] || (currentShow && currentShow.feedUrl === feedUrl ? currentShow : null);
      if (show) {
        subscribe(show);
        if (!$('#view-show').hidden) renderShowHeader(show, feedUrl);
        if (!$('#view-search').hidden) handleSearch($('#search-input').value);
      }
      return;
    }
    const unsubBtn = event.target.closest('[data-unsubscribe]');
    if (unsubBtn) {
      const feedUrl = unsubBtn.dataset.unsubscribe;
      unsubscribe(feedUrl);
      if (!$('#view-show').hidden && currentShow) renderShowHeader(currentShow, feedUrl);
    }
  });

  // Player controls
  $('#btn-play').addEventListener('click', togglePlay);
  $('#mini-play').addEventListener('click', togglePlay);
  $('#btn-back').addEventListener('click', () => skip(-15));
  $('#btn-forward').addEventListener('click', () => skip(30));
  $('#btn-next').addEventListener('click', () => { if (!playNext()) setStatus($('#player-status'), 'Up Next is empty.'); });
  $('#mini-next').addEventListener('click', () => playNext());
  $('#mini-expand').addEventListener('click', () => { $('#player-sheet').hidden = false; });
  $('#player-close').addEventListener('click', () => { $('#player-sheet').hidden = true; });
  $('#btn-notes').addEventListener('click', generateNotes);
  $('#btn-transcript').addEventListener('click', () => {
    if (!currentEpisode) {
      setStatus($('#player-status'), 'Play an episode first, then open its transcript.');
      return;
    }
    if ($('#transcript-panel').hidden) openTranscript();
    else closeTranscript();
  });
  $('#transcript-close').addEventListener('click', closeTranscript);
  $('#transcript-retry').addEventListener('click', () => openTranscript(true));
  $('#transcript-follow').addEventListener('click', () => {
    transcriptState.follow = true;
    $('#transcript-follow').hidden = true;
    updateTranscriptHighlight(true);
  });
  $('#transcript-search-input').addEventListener('input', (event) => {
    transcriptState.query = event.target.value;
    transcriptState.matches = findTranscriptMatches(
      transcriptState.paragraphs, transcriptState.query);
    transcriptState.matchPos = -1;
    renderTranscript();
    if (transcriptState.matches.length) jumpToTranscriptMatch(1);
  });
  $('#transcript-search-prev').addEventListener('click', () => jumpToTranscriptMatch(-1));
  $('#transcript-search-next').addEventListener('click', () => jumpToTranscriptMatch(1));
  // Whisper model-size picker (Ronald's choice, persisted) + job controls.
  document.querySelectorAll('input[name="whisper-model"]').forEach((radio) => {
    radio.checked = radio.value === state.whisperModel;
    radio.addEventListener('change', () => {
      state.whisperModel = normalizeWhisperModel(radio.value);
      saveState();
      refreshWhisperBadges();
    });
  });
  $('#whisper-start').addEventListener('click', startWhisperTranscription);
  $('#whisper-cancel').addEventListener('click', cancelWhisperJob);
  $('#whisper-delete').addEventListener('click', deleteMadeTranscript);
  // Scrolling the transcript by hand pauses follow-along auto-scroll.
  $('#transcript-body').addEventListener('scroll', () => {
    if (transcriptState.programmaticScroll || !transcriptState.follow) return;
    transcriptState.follow = false;
    if (transcriptState.timed && transcriptState.paragraphs.length) {
      $('#transcript-follow').hidden = false;
    }
  }, { passive: true });
  $('#btn-mark-played').addEventListener('click', () => {
    const listened = toggleCurrentListened();
    if (listened === null) {
      setStatus($('#player-status'), 'Play an episode first, then mark it listened.');
    } else {
      setStatus($('#player-status'), listened ? 'Marked as listened ✓' : 'Marked as unlistened.');
    }
  });
  $('#btn-queue-current').addEventListener('click', (event) => {
    if (currentEpisode) {
      event.target.textContent = addToQueue(currentEpisode) ? 'Queued ✓' : 'In queue ✓';
    }
  });

  const seek = $('#seek');
  seek.addEventListener('input', () => {
    seeking = true;
    const duration = audio.duration || 0;
    $('#time-current').textContent = fmtTime((seek.value / 1000) * duration);
  });
  seek.addEventListener('change', () => {
    const duration = audio.duration || 0;
    if (duration) audio.currentTime = (seek.value / 1000) * duration;
    seeking = false;
    savePosition();
    updateSeekUI();
  });

  $('#speed-select').addEventListener('change', (event) => {
    state.speed = parseFloat(event.target.value) || 1;
    audio.playbackRate = state.speed;
    saveState();
  });
  $('#sleep-select').addEventListener('change', (event) => {
    setSleepTimer(parseInt(event.target.value, 10));
  });

  // Audio events
  audio.addEventListener('play', updatePlayButtons);
  audio.addEventListener('pause', () => { updatePlayButtons(); savePosition(); });
  audio.addEventListener('timeupdate', () => {
    updateSeekUI();
    updateTranscriptHighlight();
    const now = Date.now();
    if (now - lastPositionSave > 5000) { lastPositionSave = now; savePosition(); }
  });
  audio.addEventListener('loadedmetadata', updateSeekUI);
  audio.addEventListener('ended', () => {
    markCurrentPlayed();
    updatePlayButtons();
    if (sleepAtEpisodeEnd) {
      sleepAtEpisodeEnd = false;
      $('#sleep-select').value = '0';
      setStatus($('#sleep-status'), 'Sleep timer stopped playback at the end of the episode. 🦉');
      return;
    }
    playNext();
  });
  audio.addEventListener('error', () => {
    if (currentEpisode && audio.src) {
      setStatus($('#player-status'),
        'The audio could not be loaded. The publisher’s audio host may be unreachable from this browser.', true);
    }
  });
  window.addEventListener('beforeunload', savePosition);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') savePosition();
  });

  renderLibrary();
  renderQueue();
  setupInstallCard();
  registerServiceWorker();
}

document.addEventListener('DOMContentLoaded', init);
