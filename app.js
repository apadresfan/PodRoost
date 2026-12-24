'use strict';

/* PodRoost — a home for your podcasts, with AI notes.
   Static PWA, no build step, no dependencies.
   Library, queue, positions and played state live in localStorage on this device. */

const $ = (sel) => document.querySelector(sel);

const STORAGE_KEY = 'podroost.v1';
const INSTALL_DISMISSED_KEY = 'podroost.installDismissed';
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

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const loaded = Object.assign(defaultState(), JSON.parse(raw));
    loaded.episodeSort = normalizeEpisodeSort(loaded.episodeSort);
    loaded.hideListened = !!loaded.hideListened;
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
  list.innerHTML = visible.map(episodeListItem).join('');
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

function episodeListItem(ep) {
  return '<li class="episode-item' + (state.played[ep.id] ? ' is-played' : '') + '" data-episode-id="' + ep.id + '">' +
    (ep.artwork ? '<img src="' + esc(ep.artwork) + '" alt="" loading="lazy">' : '<img alt="">') +
    '<div class="item-main">' +
      '<p class="item-title">' + esc(ep.title) + '</p>' +
      '<p class="item-meta">' + episodeMeta(ep) + '</p>' +
      (ep.description ? '<p class="item-desc">' + esc(stripHtml(ep.description)) + '</p>' : '') +
    '</div>' +
    '<div class="item-actions">' +
      '<button class="btn" data-play="' + ep.id + '" aria-label="Play episode" title="Play">▶</button>' +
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
}

/* ---------------- Player ---------------- */

const audio = $('#audio');

function savePosition() {
  if (!currentEpisode || !isFinite(audio.currentTime)) return;
  if (audio.currentTime > 5) state.positions[currentEpisode.id] = Math.floor(audio.currentTime);
  saveState();
}

function playEpisode(episode, openSheet) {
  if (!episode) return;
  savePosition();
  currentEpisode = episode;
  $('#notes-panel').hidden = true;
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

/* Turn a publisher transcript (JSON, VTT, SRT, or plain text) into plain text. */
function transcriptToText(raw, type) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if ((type && type.includes('json')) || text.startsWith('{') || text.startsWith('[')) {
    try {
      const data = JSON.parse(text);
      const segments = Array.isArray(data) ? data : (data.segments || data.captions || []);
      const joined = segments.map((seg) =>
        typeof seg === 'string' ? seg : (seg.body || seg.text || seg.caption || '')).join(' ');
      if (joined.trim()) return stripHtml(joined);
    } catch (e) { /* fall through to text handling */ }
  }
  // WebVTT / SRT: drop cue numbers, timestamps and headers.
  const lines = text.split(/\r?\n/).filter((line) => {
    const t = line.trim();
    return t && t !== 'WEBVTT' && !/^\d+$/.test(t) && !/-->/.test(t) &&
      !/^(NOTE|STYLE|REGION)\b/.test(t);
  });
  return stripHtml(lines.join(' '));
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
      const raw = await fetchTextChain(ep.transcriptUrl);
      text = transcriptToText(raw, ep.transcriptType);
      if (text) sourceLabel = 'publisher transcript';
    } catch (e) { /* fall back to the description below */ }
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
