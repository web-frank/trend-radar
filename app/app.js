'use strict';

/* =========================================================
   Trend Radar - frontend (installable PWA, no build step)
   Data modes:
   - server: /api/health answers -> cards and swipes go through the API
   - local:  no server (or ?demo=1) -> data/demo-cards.json,
             swipes live in localStorage
   ========================================================= */

const APP_VERSION = 1;
const DEMO = new URLSearchParams(location.search).get('demo') === '1';
const DAY = 864e5;

/* ---------- configuration ---------- */
// Override with window.TREND_RADAR_CONFIG (set before app.js) or a config/ui.json file.
// Region labels are configurable: a card has `region: "local" | "world" | any string`.
// A label can be a plain string or a { en, ru } object.
const DEFAULT_CONFIG = {
  brand: 'Trend Radar',
  lang: null,                 // null: saved choice, then English
  dailyLimit: null,           // cards per deck per round (null: 12, or 4 in demo mode)
  wildSlots: 2,               // "wildcard" cards per deck round
  muteAfter: 3,               // left swipes on a topic before it is muted
  cardsUrl: 'data/demo-cards.json',
  regions: { local: { en: 'Local', ru: 'Свои' }, world: { en: 'World', ru: 'Мир' } },
};
const CFG = Object.assign({}, DEFAULT_CONFIG, window.TREND_RADAR_CONFIG || {});
CFG.regions = Object.assign({}, DEFAULT_CONFIG.regions, (window.TREND_RADAR_CONFIG || {}).regions || {});

async function loadUiConfig() {
  if (window.TREND_RADAR_CONFIG && window.TREND_RADAR_CONFIG.configUrl === false) return;
  try {
    const r = await fetch((window.TREND_RADAR_CONFIG || {}).configUrl || 'config/ui.json', { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    const regions = Object.assign({}, CFG.regions, j.regions || {});
    Object.assign(CFG, j, { regions });
  } catch (_) { /* config file is optional */ }
}

/* ---------- i18n ---------- */
const I18N = window.TREND_RADAR_I18N || { en: {} };
let LANG = 'en';
try { LANG = localStorage.getItem('trendradar.lang') || CFG.lang || 'en'; } catch (_) { LANG = CFG.lang || 'en'; }
if (!I18N[LANG]) LANG = 'en';

const fmt = (s, vars) => String(s).replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? vars[k] : m));
const t = (key, vars) => fmt((I18N[LANG] && I18N[LANG][key]) ?? I18N.en[key] ?? key, vars);
// plural-aware lookup: key.one / key.few / key.many / key.other
const tn = (key, n, vars = {}) => {
  let cat = 'other';
  try { cat = new Intl.PluralRules(LANG).select(n); } catch (_) { /* ignore */ }
  const dict = I18N[LANG] || {};
  const s = dict[`${key}.${cat}`] ?? dict[`${key}.other`] ?? I18N.en[`${key}.${cat}`] ?? I18N.en[`${key}.other`] ?? key;
  return fmt(s, Object.assign({ n }, vars));
};
const locale = () => (LANG === 'ru' ? 'ru-RU' : LANG === 'en' ? 'en-GB' : LANG);

function regionLabel(key) {
  if (!key) return '';
  const v = CFG.regions[String(key).toLowerCase()];
  if (v == null) return String(key);
  return typeof v === 'string' ? v : v[LANG] || v.en || String(key);
}
const hasRegion = (c) => c.region && !/^(unknown|n\/a|не указан)$/i.test(c.region);

// static labels in index.html: data-i18n (text) and data-i18n-title (title + aria-label)
function applyStaticI18n() {
  document.documentElement.lang = LANG;
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const s = t(el.dataset.i18nTitle);
    el.title = s; el.setAttribute('aria-label', s);
  });
  document.title = CFG.brand || t('app.name');
}

/* ---------- constants ---------- */
const SWIPE_FEEDS = ['temka', 'news', 'trend', 'repo'];                          // Swipe tab: one deck phase per type
const REFLECTION_FEEDS = ['insight', 'sales', 'self', 'fear', 'quote', 'great'];  // Reflection tab: cards the agent prepares
// Virtual cards are built by the app itself (never uploaded): "remind" resurfaces old likes from Base.
const VIRTUAL = ['remind'];
const FEEDS = [...SWIPE_FEEDS, ...REFLECTION_FEEDS, ...VIRTUAL];                // every card type with a deck
const BASE_TYPES = FEEDS.filter((f) => !VIRTUAL.includes(f));                    // types that can live in Base
// phases follow each other inside a deck section
const SECTION_PHASES = { swipe: SWIPE_FEEDS, insight: [...REFLECTION_FEEDS, ...VIRTUAL] };   // `insight` is the Reflection tab
const phasesOf = (sec = state.section) => SECTION_PHASES[sec] || [];
const sectionOf = (type) => Object.keys(SECTION_PHASES).find((k) => SECTION_PHASES[k].includes(type)) || type;
const isDeck = (sec) => Object.prototype.hasOwnProperty.call(SECTION_PHASES, sec);
const PHASE_INFO = {
  temka: { emoji: '💡' }, news: { emoji: '📰' }, trend: { emoji: '📈' }, repo: { emoji: '⭐' },
  insight: { emoji: '🧠' }, sales: { emoji: '💰' }, self: { emoji: '🪞' }, fear: { emoji: '😨' },
  quote: { emoji: '💬' }, great: { emoji: '🏛' }, remind: { emoji: '🔁' },
};
// Reflection decks have a fixed daily quota; Swipe decks use the configurable limit (times rounds)
const LIMITS = { insight: 5, sales: 1, self: 1, fear: 3, quote: 3, great: 3, remind: 5 };
const limitBase = () => CFG.dailyLimit || (DEMO ? 4 : 12);
const dayKey = () => new Date().toLocaleDateString('sv-SE');
const roundsToday = () => (S.rounds && S.rounds[dayKey()]) || 1;
const limitFor = (sec) => LIMITS[sec] || limitBase() * roundsToday();
const leftIn = (type) => Math.max(0, limitFor(type) - decidedToday(type));
const nextPhase = () => phasesOf().find((p) => leftIn(p) > 0 && candidates(p).length > 0) || null;
const moreAvailable = () => SWIPE_FEEDS.some((p) => candidates(p).length > 0);
const PRESET_FIELD = { news: 'rubric', trend: 'platform', repo: 'lang', insight: 'kind' };
// deck phase title: Reflection phases use `ph.<type>`, Swipe phases use `sec.<type>`
const hasKey = (key) => key in (I18N[LANG] || {}) || key in I18N.en;
const sectionTitle = (type) => t(hasKey(`ph.${type}`) ? `ph.${type}` : `sec.${type}`);
const labelsOf = (type) => ({ left: t(`lab.${type}.left`), up: t(`lab.${type}.up`), down: t(`lab.${type}.down`), right: t(`lab.${type}.right`) });

// note tags and rejection reasons are stored as ids and translated on display
const NOTE_TAGS = {
  temka: ['build', 'client', 'article', 'watch'],
  news: ['apply', 'client', 'post', 'share'],
  trend: ['apply', 'article', 'watch', 'share'],
  repo: ['build', 'readme', 'launch', 'watch'],
};
const REASONS = {
  temka: ['costly', 'nodemand', 'notmine', 'everyone', 'unclear'],
  news: ['notmine', 'known', 'fluff', 'outdated'],
  trend: ['notmine', 'known', 'fluff', 'outdated'],
  repo: ['notmine', 'known', 'norepeat', 'corporate'],
  insight: ['notmine', 'notnow', 'weak', 'known', 'noresources'],
};
const STRONG_TAGS = ['build', 'apply'];
const BASE_STATUSES = ['studying', 'in_progress', 'done', 'dropped'];
// goals use the canonical API statuses; legacy Russian values written by older agents are mapped on read
const GOAL_STATUSES = ['studying', 'in_progress', 'done', 'rejected'];
const GOAL_LEGACY = { 'новая': 'studying', 'new': 'studying', 'в работе': 'in_progress', 'выполнена': 'done', 'отменена': 'rejected', 'cancelled': 'rejected', 'dropped': 'rejected' };
const goalStatusOf = (g) => {
  const raw = S.goalStatus[g.id] || g.status;
  return GOAL_STATUSES.includes(raw) ? raw : GOAL_LEGACY[String(raw || '').toLowerCase()] || 'studying';
};

// preset chips are built lazily so labels follow the language and region config
const PRESETS = {
  temka: () => [
    { id: 'all', name: t('preset.all') },
    { id: 'solo', name: t('preset.solo'), fn: (c) => /^(solo|соло)$/i.test(c.team || '') && (c.repeat || 0) <= 3 },
    { id: 'local', name: regionLabel('local'), fn: (c) => c.region === 'local' },
    { id: 'world', name: regionLabel('world'), fn: (c) => c.region === 'world' },
    { id: 'hot', name: t('preset.hot'), fn: (c) => !!c.signal },
    { id: 'early', name: t('preset.early'), fn: (c) => /^(pre-launch|пре-лонч)$/i.test(c.stage || '') },
    { id: 'funded', name: t('preset.funded'), fn: (c) => /^(funded|получил деньги)$/i.test(c.stage || '') },
  ],
};

const FILTER_GROUPS = {
  temka: ['region', 'categories', 'stage', 'who', 'model', 'team', 'source'],
  news: ['rubric', 'platform', 'kind', 'for', 'urgency', 'lang'],
  trend: ['person', 'platform', 'topics'],
  repo: ['lang', 'topics', 'source'],
  insight: ['kind', 'method'],
};
const SORTS = ['mix', 'fresh', 'popular'];

/* ---------- storage (browser) ---------- */
const store = (() => {
  const KEY = DEMO ? 'trendradar.demo.v1' : 'trendradar.v1';
  const empty = () => ({ rounds: {}, prefs: { haptics: true, buttons: false, sound: true }, swipes: [], baseStatus: {}, goalStatus: {}, goalsLocal: [], weights: {}, leftCount: {}, muted: {}, known: [] });
  let mem = empty();
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) mem = Object.assign(empty(), JSON.parse(raw));
  } catch (_) { /* private mode: keep state in memory */ }
  return {
    key: KEY,
    get data() { return mem; },
    save() {
      try { localStorage.setItem(KEY, JSON.stringify(mem)); } catch (_) { /* ignore */ }
      if (typeof API !== 'undefined') API.saveState();
    },
  };
})();
const S = store.data;

/* ---------- API ---------- */
const API = {
  mode: 'local',
  async init() {
    if (!DEMO) {
      try {
        const r = await fetch('api/health', { cache: 'no-store' });
        if (r.ok) this.mode = 'server';
      } catch (_) { /* no server */ }
    }
    const url = this.mode === 'server' ? 'api/feed?type=all' : CFG.cardsUrl;
    const r = await fetch(url, { cache: this.mode === 'server' ? 'no-store' : 'default' });
    if (r.redirected && r.url.includes('/login.php')) { location.href = '/login.php'; return new Promise(() => {}); }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },
  send(method, path, body) {
    if (this.mode !== 'server') return;
    fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
  },
  swipe(rec) { this.send('POST', 'api/swipe', rec); },
  undo(rec) { this.send('POST', 'api/swipe/undo', { card_id: rec.card_id, swiped_at: rec.swiped_at }); },
  goal(g) { this.send('POST', 'api/goals', g); },
  patch(id, data) { this.send('PATCH', `api/cards/${encodeURIComponent(id)}`, data); },
  // feed learning (weights, muted topics, "known", prefs): debounced, one batch
  saveState() {
    if (this.mode !== 'server') return;
    clearTimeout(this.saveState.t);
    this.saveState.t = setTimeout(() => this.send('POST', 'api/state',
      { weights: S.weights, leftCount: S.leftCount, muted: S.muted, known: S.known, prefs: S.prefs }), 600);
  },
  // merge server data with local data (swipes made offline are uploaded later)
  merge(d) {
    if (this.mode !== 'server') return;
    const key = (x) => `${x.card_id}|${x.swiped_at}`;
    const undone = new Set(d.undone || []);
    const server = new Map((d.swipes || []).map((x) => [key(x), x]));
    // upload offline swipes; never resurrect swipes undone on the server
    for (const loc of S.swipes) if (!server.has(key(loc)) && !undone.has(key(loc))) { this.swipe(loc); server.set(key(loc), loc); }
    S.swipes = [...server.values()].sort((a, b) => String(a.swiped_at).localeCompare(String(b.swiped_at)));
    // the server stores the canonical "rejected"; the UI label set uses "dropped"
    const fromServer = Object.fromEntries(Object.entries(d.base_status || {}).map(([k, v]) => [k, v === 'rejected' ? 'dropped' : v]));
    S.baseStatus = Object.assign({}, S.baseStatus, fromServer);
    S.goalStatus = Object.assign({}, S.goalStatus, d.goal_status || {});
    // goals created offline are uploaded once, then the server copy takes over
    const serverGoalIds = new Set((d.goals || []).map((g) => g.id));
    for (const g of S.goalsLocal) if (!serverGoalIds.has(g.id)) this.goal(g);
    S.goalsLocal = S.goalsLocal.filter((g) => !serverGoalIds.has(g.id));
    const st = d.state || {};
    if (st.weights) Object.assign(S, { weights: st.weights, leftCount: st.leftCount || {}, muted: st.muted || {}, known: st.known || [] });
    else this.saveState();
    if (st.prefs) S.prefs = Object.assign({}, S.prefs, st.prefs);
    store.save();
  },
};

/* ---------- state ---------- */
const perFeed = (v) => Object.fromEntries(FEEDS.map((f) => [f, typeof v === 'function' ? v() : v]));
const state = {
  data: { cards: [], reflection: [], goals: [] },
  byId: new Map(),
  section: 'swipe',
  phase: null,
  lastPhase: {},                 // last open phase per deck section
  queues: {},
  deferred: new Set(),
  history: [],
  preset: perFeed('all'),
  filters: perFeed(() => ({})),
  sort: perFeed('mix'),
  baseFilter: { type: 'all', decision: 'right', q: '' },
};

/* ---------- icons (one set, 2px line) ---------- */
const ICON_PATHS = {
  x: 'M18 6 6 18M6 6l12 12',
  up: 'M12 19V5M5 12l7-7 7 7',
  down: 'M12 5v14M19 12l-7 7-7-7',
  heart: 'M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  archive: 'M3 3h18v5H3zM5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4',
  expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  copy: 'M11 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  external: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  check: 'M20 6 9 17l-5-5',
  search: 'M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16ZM21 21l-4.3-4.3',
  rotate: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  layers: 'M12 2 2 7l10 5 10-5-10-5ZM2 17l10 5 10-5M2 12l10 5 10-5',
  target: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20ZM12 6a6 6 0 1 0 0 12 6 6 0 0 0 0-12ZM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3ZM19 16l.9 2.1L22 19l-2.1.9L19 22l-.9-2.1L16 19l2.1-.9L19 16Z',
};
const icon = (name, size = 20) =>
  `<svg class="i" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON_PATHS[name] || ''}"/></svg>`;
function paintIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((el) => {
    const svg = icon(el.dataset.icon, el.closest('.tabs') ? 22 : 20);
    const old = el.querySelector(':scope > svg.i');
    if (old) old.outerHTML = svg; else el.insertAdjacentHTML('afterbegin', svg);
  });
}
ICON_PATHS.gear = 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z';

/* ---------- utilities ---------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? u : '');
const today = () => new Date().toISOString().slice(0, 10);
const fmtDate = (d) => {
  if (!d) return '';
  const x = new Date(d);
  return Number.isNaN(+x) ? '' : x.toLocaleDateString(locale());
};
// short date: "13 Oct" in the current year, otherwise "13 Oct 2025"
const shortDate = (d) => {
  if (!d) return '';
  const x = new Date(d);
  if (Number.isNaN(+x)) return '';
  const sameYear = x.getFullYear() === new Date().getFullYear();
  return x.toLocaleDateString(locale(), sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
};
const dots = (n, max = 5) => '●'.repeat(Math.max(0, Math.min(max, n))) + '○'.repeat(Math.max(0, max - n));
const hash = (s) => [...String(s)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) | 0, 7);
const PALETTE = [['#5b7cfa', '#9b6bff'], ['#16a085', '#4fd1a5'], ['#e67e22', '#ffb454'], ['#c0392b', '#ff6b8b'], ['#2d3e9e', '#45aaf2'], ['#8e44ad', '#e056fd']];
const colors = (s) => PALETTE[Math.abs(hash(s)) % PALETTE.length];
// "12K" / "3,4k" / "1500" -> number
const popNum = (p) => {
  const m = String(p || '').replace(/\s/g, '').match(/([\d.,]+)\s*([Kk])?/);
  if (!m) return 0;
  const n = parseFloat(m[1].replace(',', '.'));
  return m[2] ? n * 1000 : n;
};
const asArr = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]);
const cardTitle = (c) => (c.type === 'quote' ? `“${c.text}” - ${c.author}` : c.type === 'great' ? `${c.person}: ${c.title}` : c.title) || c.person || c.repo || c.id || c.card_id || '';
const typeName = (type) => t(`type.${type}`);

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  el.classList.remove('show'); void el.offsetWidth; el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.classList.remove('show'); setTimeout(() => { el.hidden = true; }, 220); }, 2200);
}

/* ---------- topics and learning ---------- */
function topicKeys(c) {
  if (c.type === 'temka') return asArr(c.categories);
  if (c.type === 'news') return [c.rubric, c.platform].filter(Boolean);
  if (c.type === 'trend' || c.type === 'repo') return asArr(c.topics);
  if (c.type === 'insight') return [c.kind, c.method].filter(Boolean);
  return [];
}
const weight = (k) => S.weights[k] ?? 1;
const isMuted = (c) => topicKeys(c).some((k) => S.muted[k]);

function learn(c, dir) {
  for (const k of topicKeys(c)) {
    if (dir === 'right') {
      S.weights[k] = Math.min(3, weight(k) * 1.2);
      if (c.wildcard || S.muted[k]) { delete S.muted[k]; S.leftCount[k] = 0; S.weights[k] = Math.max(1, S.weights[k]); }
    } else if (dir === 'left') {
      S.weights[k] = Math.max(0.2, weight(k) * 0.7);
      S.leftCount[k] = (S.leftCount[k] || 0) + 1;
      if (S.leftCount[k] >= CFG.muteAfter && !S.muted[k]) S.muted[k] = { at: Date.now() };
    } else if (dir === 'up') {
      S.weights[k] = Math.max(0.2, weight(k) * (c.type === 'temka' ? 0.9 : 0.85));
      if (c.type !== 'temka' && !S.known.includes(k)) S.known.push(k);
    }
  }
}

// muted topics "thaw" once a month (+10% weight)
function thaw() {
  for (const [k, v] of Object.entries(S.muted)) {
    if (Date.now() - v.at > 30 * DAY) {
      S.weights[k] = Math.min(1, weight(k) * 1.1);
      v.at = Date.now();
    }
  }
}

function score(c) {
  const sc = c.scores || {};
  const base = (sc.new_world || 2) * (sc.new_me || 2) * (sc.unusual || 2);
  const keys = topicKeys(c);
  const w = keys.length ? keys.reduce((a, k) => a * weight(k), 1) ** (1 / keys.length) : 1;
  const knownPenalty = keys.some((k) => S.known.includes(k)) ? 0.8 : 1;
  return base * w * knownPenalty;
}

/* ---------- deck: picking the day's cards ---------- */
const decided = () => new Set(S.swipes.filter((s) => s.decision !== 'down').map((s) => s.card_id));
// the day follows local time; only swipes on cards present in the feed count towards the limit
const localDay = (iso) => new Date(iso).toLocaleDateString('sv-SE');
const decidedToday = (sec) => {
  const d = dayKey();
  return S.swipes.filter((s) => s.type === sec && s.decision !== 'down' && localDay(s.swiped_at) === d && state.byId.has(s.card_id)).length;
};

const presetsFor = (sec) => {
  if (sec === 'temka') return PRESETS.temka();
  const field = PRESET_FIELD[sec];
  if (!field) return [{ id: 'all', name: t('preset.all') }];
  const vals = [...new Set(state.data.cards.filter((c) => c.type === sec).map((c) => c[field]).filter(Boolean))];
  return [{ id: 'all', name: t('preset.all') }, ...vals.map((v) => ({ id: v, name: v }))];
};

function matchesFilters(c, sec) {
  const p = presetsFor(sec).find((x) => x.id === state.preset[sec]);
  if (p && p.fn && !p.fn(c)) return false;
  const pf = PRESET_FIELD[sec];
  if (pf && state.preset[sec] !== 'all' && c[pf] !== state.preset[sec]) return false;
  for (const [field, vals] of Object.entries(state.filters[sec])) {
    if (!vals.length) continue;
    if (!asArr(c[field]).some((v) => vals.includes(v))) return false;
  }
  return true;
}

function candidates(sec, ignoreFilters = false) {
  const done = decided();
  return state.data.cards.filter((c) => c.type === sec && !done.has(c.id) && (ignoreFilters || matchesFilters(c, sec)));
}

function sortCards(list, sec) {
  const by = {
    fresh: (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')),
    popular: (a, b) => popNum(b.popularity) - popNum(a.popularity),
    mix: (a, b) => score(b) - score(a),
  }[state.sort[sec]];
  return [...list].sort(by);
}

// variety: at most 3 cards per topic and 4 per source in the first pass
function diversify(list) {
  const out = []; const rest = []; const perTopic = {}; const perSrc = {};
  for (const c of list) {
    const topic = topicKeys(c)[0] || '-';
    const src = c.source || '-';
    if ((perTopic[topic] || 0) >= 3 || (perSrc[src] || 0) >= 4) { rest.push(c); continue; }
    perTopic[topic] = (perTopic[topic] || 0) + 1; perSrc[src] = (perSrc[src] || 0) + 1;
    out.push(c);
  }
  return out.concat(rest);
}

function buildQueue(sec) {
  const remaining = Math.max(0, limitFor(sec) - decidedToday(sec));
  state.data.cards.forEach((c) => { if (c.type === sec) delete c._wild; });
  const all = candidates(sec);
  const wildPool = all.filter((c) => c.wildcard || isMuted(c)).sort((a, b) => (b.scores?.unusual || 0) - (a.scores?.unusual || 0));
  let main = sortCards(all.filter((c) => !wildPool.includes(c)), sec);
  if (state.sort[sec] === 'mix') main = diversify(main);
  const wild = wildPool.slice(0, CFG.wildSlots).map((c) => Object.assign(c, { _wild: true }));
  main = main.slice(0, Math.max(0, remaining - wild.length));
  // wildcards go to the 4th and 9th position
  const q = [...main];
  wild.forEach((c, i) => q.splice(Math.min(q.length, i === 0 ? 3 : 8), 0, c));
  // deferred cards (swipe down) go to the end
  q.sort((a, b) => Number(state.deferred.has(a.id)) - Number(state.deferred.has(b.id)));
  state.queues[sec] = q.slice(0, remaining);
}

/* ---------- card rendering ---------- */
function media(c, cls = '') {
  const [c1, c2] = colors(cardTitle(c));
  const letter = esc(cardTitle(c).trim().charAt(0).toUpperCase());
  if (c.image) {
    const logo = c.image_fit === 'contain' || c.image_fit === 'logo';
    return `<div class="card-media ${cls}${logo ? ' logo' : ''}" style="--c1:${c1};--c2:${c2}">
      <img src="${esc(c.image)}" alt="" decoding="async" onload="this.classList.add('in')" onerror="this.remove()"></div>`;
  }
  return `<div class="card-media ph ${cls}" style="--c1:${c1};--c2:${c2}">${letter}</div>`;
}

const hasMetric = (p) => p && !/^(no metrics|new)\b|метрик нет|^новый/i.test(p);

function metaLine(c) {
  const pop = hasMetric(c.popularity) ? `<span class="meta-pop" title="${esc(t('card.popularity'))}">📈 ${esc(c.popularity)}</span>` : '';
  const src = [c.source, shortDate(c.created_at)].filter(Boolean).join(' · ');
  return `<div class="meta">${src ? `<span class="meta-src">📍 ${esc(src)}</span>` : ''}${pop}${c.signal ? `<span>${esc(c.signal)}</span>` : ''}${link(c)}</div>`;
}

function reasonLine(c) {
  if (!c.reason) return '';
  const wild = c.wildcard || c._wild;
  return `<div class="reason${wild ? ' wild' : ''}">${esc(c.reason)}</div>`;
}

function link(c) {
  const u = safeUrl(c.url);
  return u ? `<a class="link" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(t('card.open'))}${icon('external', 14)}</a>` : '';
}

const regionBadge = (c) => (hasRegion(c) ? ` · <b class="region-badge">${esc(regionLabel(c.region))}</b>` : '');
const kvRow = (label, value) => (value ? `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>` : '');
const tagList = (tags) => `<div class="tags">${tags.filter(Boolean).map((x) => `<span class="tag">${esc(x)}</span>`).join('')}</div>`;
const langTag = (c) => (c.lang && c.lang !== LANG ? ` <span class="tag" title="${esc(t('card.origLang', { lang: c.lang }))}">${esc(String(c.lang).toUpperCase())}</span>` : '');

function renderTemka(c) {
  const [mainCat, ...otherCats] = asArr(c.categories);
  return `${media(c)}
  <div class="card-body">
    <div class="rubric-row"><span>💡 ${esc(mainCat || t('card.startup'))}${regionBadge(c)}</span>${c.repeat ? `<span class="rubric-score" title="${esc(t('card.repeat.title'))}">${esc(t('card.repeat'))} <span class="dots">${dots(c.repeat)}</span></span>` : ''}</div>
    <h2 class="card-title">${esc(c.title)}</h2>
    <p class="card-text">${esc(c.what)}</p>
    <dl class="kv">${kvRow(t('card.problem'), c.problem)}${kvRow(t('card.audience'), c.audience)}${kvRow(t('card.localFit'), c.local || c.ru)}</dl>
    ${tagList([...otherCats, c.stage, c.who, c.model, c.team])}
    ${reasonLine(c)}
    ${metaLine(c)}
  </div>`;
}

function renderNews(c) {
  const isPrompt = !!c.prompt;
  return `${c.image ? media(c, 'short') : ''}<div class="card-body">
    <div class="rubric-row"><span>${isPrompt ? '🧠 ' : '📰 '}${esc(c.rubric || '')}${regionBadge(c)}</span>${c.importance ? `<span class="dots" title="${esc(t('card.importance'))}">${dots(c.importance)}</span>` : ''}</div>
    <h2 class="card-title">${esc(c.title)}${langTag(c)}</h2>
    ${isPrompt
      ? `<div class="prompt-box">${esc(c.prompt)}</div><button class="btn sm" data-copy="${esc(c.id)}">${icon('copy', 16)}${esc(t('card.copy'))}</button>`
      : `<p class="card-text">${esc(c.summary)}</p>`}
    ${c.action ? `<div class="action-line">💡 ${esc(c.action)}</div>` : ''}
    ${tagList([c.platform, c.kind, c.for, c.urgency])}
    ${reasonLine(c)}
    ${metaLine(c)}
  </div>`;
}

function renderTrend(c) {
  const person = c.person || '?';
  const [c1, c2] = colors(person);
  const initials = esc(person.split(/\s+/).map((w) => w[0]).join('').slice(0, 2));
  return `${c.image ? media(c, 'short') : ''}<div class="card-body">
    <div class="person"><div class="avatar" style="background:linear-gradient(135deg, ${c1}, ${c2})">${c.avatar ? `<img src="${esc(c.avatar)}" alt="" onerror="this.remove()">` : ''}${initials}</div>
      <div><div class="person-name">${esc(person)}</div><div class="person-about">${esc([c.about, c.platform].filter(Boolean).join(' · '))}</div></div></div>
    <h2 class="card-title">${esc(c.title)}${langTag(c)}</h2>
    <p class="quote">${esc(c.post)}</p>
    ${c.insight ? `<div class="insight"><b>${esc(t('card.insight'))}</b> ${esc(c.insight)}</div>` : ''}
    ${tagList(asArr(c.topics))}
    ${reasonLine(c)}
    ${metaLine(c)}
  </div>`;
}

const stars = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n || 0));
function renderRepo(c) {
  const starLine = c.stars ? `<span class="repo-stars" title="${esc(t('card.stars'))}">${stars(c.stars)}★${c.gained ? ` <b>+${stars(c.gained)}</b> ${esc(c.period || '')}` : ''}</span>` : '';
  return `${c.image ? media(c, 'short') : ''}<div class="card-body">
    <div class="rubric-row"><span>⭐ ${esc(c.repo || c.title)}${c.lang ? ` · <b class="rubric-region">${esc(c.lang)}</b>` : ''}</span>${starLine}</div>
    <h2 class="card-title">${esc(c.title)}</h2>
    <p class="card-text">${esc(c.what)}</p>
    <dl class="kv">${kvRow(t('card.whyHot'), c.why)}${kvRow(t('card.takeaway'), c.lesson)}</dl>
    ${c.idea ? `<div class="action-line">🛠 ${esc(c.idea)}</div>` : ''}
    ${tagList(asArr(c.topics))}
    ${reasonLine(c)}
    ${metaLine(c)}
  </div>`;
}

/* ---------- Reflection card renderers ---------- */
const INSIGHT_KIND_ICON = { startup: '🚀', economics: '📊', trend: '📈', study: '📚', hypothesis: '🧪', client: '💼' };
const agoDays = (iso) => Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / DAY));

const stepLine = (c) => { const a = c.action || c.first_step; return a ? `<div class="action-line">👣 ${esc(t('card.step'))}: ${esc(a)}</div>` : ''; };

function renderInsight(c) {
  const ev = asArr(c.evidence);
  const sc = c.scores || {};
  const kindIcon = INSIGHT_KIND_ICON[String(c.kind || '').toLowerCase()] || '💡';
  return `<div class="card-body insight-body">
    <div class="rubric-row"><span>${kindIcon} ${esc(c.kind || typeName('insight'))}</span>${c.method ? `<span class="method-badge" title="${esc(t('card.method'))}">${esc(c.method)}</span>` : ''}</div>
    <h2 class="card-title">${esc(c.title)}</h2>
    <p class="card-text">${esc(c.text)}</p>
    ${ev.length ? `<div class="evidence"><div class="ev-h">${esc(t('card.evidence', { n: ev.length }))}</div>${ev.slice(0, 3).map((e) =>
      `<button class="ev-item" data-open="${esc(e.id)}">${esc(e.type ? typeName(e.type) + ' · ' : '')}${esc(e.title)}</button>`).join('')}</div>` : ''}
    ${stepLine(c)}
    ${c.scores ? `<div class="scores3"><span>${esc(t('card.novelty'))} <b class="dots">${dots(sc.new_world || 0)}</b></span><span>${esc(t('card.doable'))} <b class="dots">${dots(sc.doable || 0)}</b></span><span>${esc(t('card.fit'))} <b class="dots">${dots(sc.fit || 0)}</b></span></div>` : ''}
    ${tagList(asArr(c.topics))}
    ${reasonLine(c)}
    ${c.created_at ? `<div class="meta"><span class="meta-src">🧠 ${esc(shortDate(c.created_at))}</span></div>` : ''}
  </div>`;
}

// fear: a question or worry; cards with options answer with one tap, others carry a reframe
function renderFear(c) {
  return `<div class="card-body fear-body">
    <div class="rubric-row"><span>😨 ${esc(c.kind || typeName('fear'))}</span></div>
    <h2 class="card-title">${esc(c.title)}</h2>
    ${c.text ? `<p class="card-text">${esc(c.text)}</p>` : ''}
    ${c.reframe ? `<div class="insight"><b>${esc(t('card.reframe'))}</b> ${esc(c.reframe)}</div>` : ''}
    ${asArr(c.options).length ? `<div class="fear-opts" data-card="${esc(c.id)}">${asArr(c.options).map((o) => `<button class="fear-opt" data-answer="${esc(o)}">${esc(o)}</button>`).join('')}</div>` : ''}
    ${stepLine(c)}
    ${c.why ? `<div class="meta"><span class="meta-src">🧠 ${esc(c.why)}</span></div>` : ''}
  </div>`;
}

function renderQuote(c) {
  const take = c.takeaway || c.today;
  return `<div class="card-body quote-body">
    <div class="rubric-row"><span>💬 ${esc(c.kind || typeName('quote'))}</span></div>
    <blockquote class="big-quote">“${esc(c.text)}”</blockquote>
    <div class="quote-author">- ${esc(c.author)}${c.about ? `<span>${esc(c.about)}</span>` : ''}</div>
    ${take ? `<div class="action-line">☀️ ${esc(take)}</div>` : ''}
  </div>`;
}

function renderGreat(c) {
  const [c1, c2] = colors(c.person || c.id);
  const initials = esc((c.person || '?').split(/\s+/).map((w) => w[0]).slice(0, 2).join(''));
  return `<div class="card-body great-body">
    ${c.person ? `<div class="person"><span class="avatar" style="background:linear-gradient(135deg,${c1},${c2})">${initials}</span>
      <div><div class="person-name">${esc(c.person)}</div><div class="person-about">${esc(c.about || '')}</div></div></div>` : ''}
    <h2 class="card-title">${esc(c.title)}</h2>
    <p class="card-text">${esc(c.text)}</p>
    ${c.lesson ? `<div class="action-line">👣 ${esc(c.lesson)}</div>` : ''}
    ${stepLine(c)}
  </div>`;
}

// sales: a pattern or technique + what to say / do
function renderSales(c) {
  return `<div class="card-body sales-body">
    <div class="rubric-row"><span>💰 ${esc(c.kind || typeName('sales'))}</span></div>
    <h2 class="card-title">${esc(c.title)}</h2>
    ${c.fact ? `<div class="sales-fact">${esc(c.fact)}</div>` : ''}
    <p class="card-text">${esc(c.text)}</p>
    ${c.script ? `<div class="insight"><b>${esc(t('card.script'))}</b> ${esc(c.script)}</div>` : ''}
    ${stepLine(c)}
  </div>`;
}

// self: a theme + a new angle + a question and an exercise for today
function renderSelf(c) {
  return `<div class="card-body self-body">
    <div class="rubric-row"><span>🪞 ${esc(c.theme || typeName('self'))}</span></div>
    <h2 class="card-title">${esc(c.title)}</h2>
    <p class="card-text">${esc(c.text)}</p>
    ${c.question ? `<div class="self-q">❓ ${esc(t('card.question'))} ${esc(c.question)}</div>` : ''}
    ${stepLine(c)}
  </div>`;
}

// remind: an old like from Base shown again with a small tag
function renderRemind(c) {
  const st = t(`status.${c.status || 'studying'}`);
  return `${renderCard(c.orig)}<div class="remind-tag">🔁 ${esc(tn('card.remindDays', agoDays(c.liked_at), { s: st }))}</div>`;
}

const renderGeneric = (c) => `<div class="card-body"><h2 class="card-title">${esc(cardTitle(c))}</h2><p class="card-text">${esc(c.text || c.summary || c.what || '')}</p>${metaLine(c)}</div>`;
const CARD_RENDERERS = {
  temka: renderTemka, news: renderNews, trend: renderTrend, repo: renderRepo,
  insight: renderInsight, fear: renderFear, quote: renderQuote, great: renderGreat, sales: renderSales, self: renderSelf, remind: renderRemind,
};
const renderCard = (c) => (CARD_RENDERERS[c.type] || renderGeneric)(c);

/* ---------- haptics ---------- */
// Android: Vibration API. iPhone (Safari, iOS 18+): the system "tick" of an <input switch> toggle.
const haptic = (() => {
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const iosTick = () => {
    const label = document.createElement('label');
    label.ariaHidden = 'true';
    label.style.display = 'none';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    label.appendChild(input);
    document.head.appendChild(label);
    label.click();
    document.head.removeChild(label);
  };
  const patterns = { tick: 8, light: 12, medium: 20, heavy: 32, success: [14, 60, 24], warn: [24, 70, 24] };
  return (kind = 'light') => {
    if (S.prefs && S.prefs.haptics === false) return;
    try {
      if (!isIOS && navigator.vibrate) { navigator.vibrate(patterns[kind] || 12); return; }
      iosTick();
      if (kind === 'success' || kind === 'heavy' || kind === 'warn') setTimeout(iosTick, 110);
    } catch (_) { /* ignore */ }
  };
})();

/* ---------- sounds (Web Audio synthesis, no files) ---------- */
const sfx = (() => {
  let ctx = null;
  const ac = () => {
    if (!ctx) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      ctx = new C();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  };
  // tone with an envelope: frequency f -> f2, duration d, volume v
  const tone = ({ f = 440, f2 = null, t = 0, d = 0.12, type = 'sine', v = 0.08 }) => {
    const c = ctx; const t0 = c.currentTime + t;
    const o = c.createOscillator(); const g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f, t0);
    if (f2) o.frequency.exponentialRampToValueAtTime(f2, t0 + d);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(v, t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + d);
    o.connect(g).connect(c.destination);
    o.start(t0); o.stop(t0 + d + 0.02);
  };
  // "whoosh": noise through a band-pass filter (for swipes)
  const whoosh = ({ t = 0, d = 0.18, v = 0.05, from = 1800, to = 300 }) => {
    const c = ctx; const t0 = c.currentTime + t;
    const len = Math.floor(c.sampleRate * d);
    const buf = c.createBuffer(1, len, c.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = c.createBufferSource(); src.buffer = buf;
    const bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 0.9;
    bp.frequency.setValueAtTime(from, t0); bp.frequency.exponentialRampToValueAtTime(to, t0 + d);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(v, t0 + 0.03); g.gain.exponentialRampToValueAtTime(0.0001, t0 + d);
    src.connect(bp).connect(g).connect(c.destination);
    src.start(t0); src.stop(t0 + d + 0.02);
  };
  const chord = (notes, step, opts = {}) => notes.forEach((f, i) => tone({ f, t: i * step, d: 0.18, type: 'triangle', v: 0.06, ...opts }));
  const SOUNDS = {
    right: () => { whoosh({ from: 600, to: 2400, v: 0.035, d: 0.16 }); chord([659, 988], 0.07); },        // like: bright rise
    wild: () => { whoosh({ from: 600, to: 2400, v: 0.035 }); chord([784, 988, 1319, 1568], 0.05, { v: 0.05, d: 0.2 }); }, // liked a wildcard
    left: () => { whoosh({ from: 1600, to: 200, v: 0.06, d: 0.2 }); tone({ f: 170, f2: 95, d: 0.16, v: 0.06 }); }, // reject: dull downward
    up: () => { whoosh({ from: 500, to: 1600, v: 0.03, d: 0.14 }); tone({ f: 523, f2: 784, d: 0.14, type: 'sine', v: 0.06 }); }, // too hard / already known
    down: () => { whoosh({ from: 1200, to: 400, v: 0.03, d: 0.14 }); tone({ f: 494, f2: 330, d: 0.16, type: 'sine', v: 0.06 }); }, // defer
    undo: () => { whoosh({ from: 300, to: 1400, v: 0.04, d: 0.15 }); tone({ f: 392, f2: 587, t: 0.05, d: 0.12, type: 'triangle', v: 0.05 }); },
    arm: () => tone({ f: 1400, d: 0.03, type: 'square', v: 0.02 }),                                   // crossed the swipe threshold
    tick: () => tone({ f: 1900, d: 0.022, type: 'square', v: 0.018 }),                                 // chips, filters
    tab: () => tone({ f: 880, f2: 990, d: 0.06, type: 'sine', v: 0.045 }),                             // tabs
    open: () => tone({ f: 330, f2: 560, d: 0.11, type: 'sine', v: 0.045 }),                            // sheet opens
    close: () => tone({ f: 560, f2: 330, d: 0.1, type: 'sine', v: 0.035 }),                            // sheet closes
    save: () => chord([523, 659, 784], 0.06),                                                          // note saved
    goal: () => chord([392, 523, 659, 784], 0.07, { v: 0.055 }),                                       // saved / goal reached
    done: () => { chord([523, 659, 784, 1047], 0.11, { d: 0.32, v: 0.06 }); tone({ f: 1047, t: 0.48, d: 0.5, type: 'sine', v: 0.04 }); }, // day completed
    on: () => tone({ f: 660, f2: 880, d: 0.07, type: 'triangle', v: 0.05 }),                           // toggle on
    off: () => tone({ f: 660, f2: 440, d: 0.07, type: 'triangle', v: 0.04 }),                          // toggle off
    warn: () => { tone({ f: 233, d: 0.12, type: 'sawtooth', v: 0.03 }); tone({ f: 196, t: 0.13, d: 0.16, type: 'sawtooth', v: 0.03 }); },
    expand: () => tone({ f: 740, f2: 1100, d: 0.07, type: 'sine', v: 0.04 }),                          // open card
  };
  // unlock audio on iOS at the first touch
  const unlock = () => { const c = ac(); if (c) { const b = c.createBuffer(1, 1, 22050); const s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.start(0); } };
  document.addEventListener('touchstart', unlock, { once: true, passive: true });
  document.addEventListener('pointerdown', unlock, { once: true, passive: true });
  let last = 0;
  return (name) => {
    if (S.prefs && S.prefs.sound === false) return;
    const now = performance.now();
    // background sheet sounds must not cut off the main sound just played
    if ((name === 'open' || name === 'close') && now - last < 350) return;
    last = now;
    try { if (ac() && SOUNDS[name]) SOUNDS[name](); } catch (_) { /* ignore */ }
  };
})();

const reduceMotion = () => false; // animations are always on (by design)

/* ---------- deck ---------- */
function renderFeed(opts = {}) {
  if (!state.phase) { renderAllDone(opts); return; }
  const sec = state.phase;
  const view = $('#view');
  view.className = 'view' + (opts.fade ? ' fade-in' : '');
  const q = state.queues[sec] || [];
  const doneN = decidedToday(sec);
  const swipeDeck = state.section === 'swipe';
  const round = swipeDeck ? roundsToday() : 1;
  const lim = swipeDeck ? limitBase() : limitFor(sec);      // the progress bar covers the current round only
  const doneInRound = Math.max(0, doneN - (round - 1) * lim);
  const remaining = Math.max(0, limitFor(sec) - doneN);
  const counter = $('#counter');
  const txt = remaining ? t('counter.left', { n: Math.min(remaining, q.length) }) : '';
  if (counter.textContent && counter.textContent !== txt) {
    counter.classList.remove('bump'); void counter.offsetWidth; counter.classList.add('bump');
  }
  counter.textContent = txt;

  const shown = swipeDeck ? Math.min(lim, doneInRound + Math.min(remaining, q.length)) || lim : lim;
  const progress = `${phaseBar()}<div class="progress" aria-label="${esc(t('progress.aria', { done: doneInRound, total: shown }))}" style="grid-template-columns:repeat(${shown},1fr)">${Array.from({ length: shown }, (_, i) =>
    `<i class="${i < doneInRound ? 'on' : ''}${i === doneInRound - 1 && opts.justDone ? ' pop' : ''}"></i>`).join('')}</div>`;

  if (!remaining) {
    view.innerHTML = `${progress}<div class="done celebrate"><div class="big">✅</div><h2>${esc(t('done.today'))}</h2>
      <p>${esc(t('done.count', { done: doneN, total: limitFor(sec) }))}</p>
      <button class="btn" data-goto="base">${icon('archive', 18)}${esc(t('done.openBase'))}</button></div>`;
    if (opts.justDone) { haptic('success'); sfx('done'); confetti(view); }
    return;
  }
  if (!q.length) {
    const any = candidates(sec, true).length;
    view.innerHTML = `${progress}<div class="done"><div class="big">🗂</div><h2>${esc(any ? t('empty.filtered') : t('empty.out'))}</h2>
      <p>${esc(any ? t('empty.filteredHint') : t('empty.outHint'))}</p>
      ${any ? `<button class="btn" data-reset-filters>${icon('rotate', 18)}${esc(t('empty.reset'))}</button>` : ''}</div>`;
    return;
  }

  const L = labelsOf(sec);
  view.innerHTML = `${progress}<div class="deck" id="deck"></div>
    ${S.prefs?.buttons ? `<div class="actions">
      ${[['left', 'x'], ['up', 'up'], ['down', 'down'], ['right', 'heart']].map(([d, ic]) =>
        `<div class="act-col"><button class="act ${d}" data-dir="${d}" aria-label="${esc(L[d])}">${icon(ic, d === 'right' ? 26 : 24)}</button><span>${esc(L[d])}</span></div>`).join('')}
    </div>` : ''}`;

  const deck = $('#deck');
  const visible = q.slice(0, 3);
  [...visible].reverse().forEach((c) => {
    const depth = visible.indexOf(c);
    const el = document.createElement('article');
    el.className = `card depth-${depth}${depth === 0 && opts.enter ? ` enter-${opts.enter}` : ''}`;
    el.dataset.id = c.id;
    el.innerHTML = renderCard(c) + `<div class="tint"></div>
      <div class="stamp right">${esc(L.right)}</div><div class="stamp left">${esc(L.left)}</div>
      <div class="stamp up">${esc(L.up)}</div><div class="stamp down">${esc(L.down)}</div>
      ${depth === 0 ? `<span class="expand" aria-hidden="true">${icon('expand', 14)}</span>` : ''}`;
    deck.appendChild(el);
    if (depth === 0) attachDrag(el, c);
  });
  if (!state.hintShown) showSwipeHint(deck, L);
}

// phase bar (Startups / News / ... or Insights / Sales / ...). Tap a phase that still has cards to jump to it.
function phaseBar() {
  const ph = phasesOf();
  return `<div class="phases${ph.length > 3 ? ' many' : ''}">${ph.map((p) => {
    const cur = p === state.phase;
    const open = !cur && leftIn(p) > 0 && candidates(p).length > 0;
    const done = !cur && !open && state.phase && ph.indexOf(p) < ph.indexOf(state.phase);
    return `<span class="ph${cur ? ' cur' : ''}${done ? ' done' : ''}${open ? ' jump' : ''}"${open ? ` data-jump="${p}" role="button"` : ''}>${done ? icon('check', 12) : PHASE_INFO[p].emoji}<em> ${esc(sectionTitle(p))}</em></span>`;
  }).join('<i></i>')}</div>`;
}

// splash between phases: "Now: News"
function renderPhaseIntro(p, then) {
  const view = $('#view');
  const n = Math.min(leftIn(p), candidates(p).length);
  const round = roundsToday();
  view.className = 'view';
  view.innerHTML = `${phaseBar()}<div class="phase-intro" role="status">
      <div class="pi-emoji">${PHASE_INFO[p].emoji}</div>
      <div class="pi-small">${esc(round > 1 && state.section === 'swipe' && p === SWIPE_FEEDS[0] ? t('phase.round', { n: round }) : t('phase.now'))}</div>
      <h2 class="pi-title">${esc(sectionTitle(p))}</h2>
      <div class="pi-count">${esc(tn('phase.count', n))}</div>
      <div class="pi-bar"><i></i></div>
    </div>`;
  haptic('medium');
  sfx('tab');
  const go = () => { if (isDeck(state.section) && state.phase === p) { renderFeed({ enter: 'back' }); updateChrome(); } };
  const tm = setTimeout(go, 1500);
  view.querySelector('.phase-intro').addEventListener('click', () => { clearTimeout(tm); go(); }, { once: true });
  then && then();
}

// everything reviewed: offer one more round
function renderAllDone(opts = {}) {
  const view = $('#view');
  view.className = 'view';
  const ph = phasesOf();
  const stat = ph.map((p) => {
    const day = S.swipes.filter((x) => x.type === p && x.decision !== 'down' && localDay(x.swiped_at) === dayKey() && state.byId.has(x.card_id));
    const liked = day.filter((x) => x.decision === 'right').length;
    return `<div class="dstat"><div class="ds-emoji">${PHASE_INFO[p].emoji}</div><b>${day.length}</b><span class="ds-name">${esc(sectionTitle(p))}</span>
      <span class="ds-like${liked ? ' on' : ''}">${icon('heart', 12)}${liked}</span></div>`;
  }).join('');
  const more = state.section === 'swipe' && moreAvailable();
  const left = SWIPE_FEEDS.map((p) => candidates(p).length).reduce((a, b) => a + b, 0);
  view.innerHTML = `<div class="done celebrate all-done">
      <div class="big">🎯</div>
      <h2>${esc(t('done.today'))}</h2>
      <div class="dstats${ph.length > 3 ? ' many' : ''}"${ph.length > 3 ? ` style="grid-template-columns: repeat(${ph.length}, minmax(0, 1fr))"` : ''}>${stat}</div>
      ${more ? `<button class="btn primary big-btn" data-more>${icon('sparkle', 18)}${esc(t('done.more'))}</button>
      <p class="hint-more">${esc(tn('done.stock', left))}</p>`
      : `<p>${esc(state.section !== 'swipe' ? t('done.reflectFinished') : DEMO ? t('done.finishedDemo') : t('done.finished'))}</p>`}
      ${state.section === 'insight' ? `<button class="btn" data-goto-goals>${icon('target', 18)}${esc(t('done.openGoals'))}</button>` : ''}
      <button class="btn" data-goto="base">${icon('archive', 18)}${esc(t('done.openBase'))}</button></div>`;
  $('#counter').textContent = '';
  if (opts.justDone) { haptic('success'); sfx('done'); confetti(view); }
}

function moreRound() {
  S.rounds = S.rounds || {};
  S.rounds[dayKey()] = roundsToday() + 1;
  store.save();
  haptic('success');
  sfx('goal');
  state.phase = null;
  refreshFeed(true, true);
}

function attachDrag(el, card) {
  let sx = 0; let sy = 0; let dx = 0; let dy = 0; let t0 = 0; let active = false;
  let lastX = 0; let lastY = 0; let lastT = 0; let vx = 0; let vy = 0;
  let armed = null; let grabTop = true;
  const stamps = {
    right: el.querySelector('.stamp.right'), left: el.querySelector('.stamp.left'),
    up: el.querySelector('.stamp.up'), down: el.querySelector('.stamp.down'),
  };
  const tint = el.querySelector('.tint');
  const next = () => $('#deck .card.depth-1');
  const btn = (d) => document.querySelector(`.act.${d}`);
  const TINT = { right: 'var(--good)', left: 'var(--bad)', up: 'var(--warn)', down: 'var(--info)' };

  const paint = () => {
    const dist = Math.max(Math.abs(dx), Math.abs(dy));
    const p = Math.min(1, dist / 110);
    const d = direction(dx, dy, 24);
    for (const [k, s] of Object.entries(stamps)) {
      const on = k === d;
      s.style.opacity = on ? p : 0;
      s.style.scale = on ? String(0.8 + 0.25 * p) : '0.8';
    }
    tint.style.background = d ? TINT[d] : 'transparent';
    tint.style.opacity = d ? 0.16 * p : 0;
    ['left', 'up', 'down', 'right'].forEach((k) => {
      const b = btn(k);
      if (b) b.style.transform = k === d ? `scale(${1 + 0.22 * p})` : '';
    });
    const n = next();
    if (n) n.style.transform = `scale(${0.95 + 0.05 * p}) translateY(${14 - 14 * p}px)`;
    const now = direction(dx, dy, 90);
    if (now !== armed) { if (now) { haptic('tick'); sfx('arm'); } armed = now; }
  };

  el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('a, button')) return;
    active = true; sx = lastX = e.clientX; sy = lastY = e.clientY; dx = dy = 0; vx = vy = 0;
    t0 = lastT = performance.now(); armed = null;
    const r = el.getBoundingClientRect();
    grabTop = e.clientY < r.top + r.height / 2;
    el.setPointerCapture(e.pointerId);
    el.classList.add('dragging', 'pressing');
    el.classList.remove('spring', 'enter-up', 'enter-down', 'enter-left', 'enter-right', 'enter-back');
    const n = next();
    if (n) n.classList.add('dragging');
  });
  el.addEventListener('pointermove', (e) => {
    if (!active) return;
    const now = performance.now();
    const dt = Math.max(1, now - lastT);
    vx = 0.7 * vx + 0.3 * ((e.clientX - lastX) / dt);
    vy = 0.7 * vy + 0.3 * ((e.clientY - lastY) / dt);
    lastX = e.clientX; lastY = e.clientY; lastT = now;
    dx = e.clientX - sx; dy = e.clientY - sy;
    if (Math.abs(dx) + Math.abs(dy) > 4) el.classList.remove('pressing');
    const rot = (dx / 16) * (grabTop ? 1 : -1);
    el.style.transform = `translate(${dx}px, ${dy}px) rotate(${rot}deg)`;
    paint();
  });
  const reset = () => {
    el.classList.add('spring');
    el.style.transform = '';
    tint.style.opacity = 0;
    Object.values(stamps).forEach((s) => { s.style.opacity = 0; });
    ['left', 'up', 'down', 'right'].forEach((k) => { const b = btn(k); if (b) b.style.transform = ''; });
    const n = next();
    if (n) { n.classList.remove('dragging'); n.style.transform = ''; }
  };
  const end = () => {
    if (!active) return;
    active = false;
    el.classList.remove('dragging', 'pressing');
    const speed = Math.hypot(vx, vy);
    let dir = direction(dx, dy, 90);
    if (!dir && speed > 0.55) dir = direction(dx, dy, 36);   // fast flick
    if (dir) { fly(el, dir, { vx, vy, rot: (dx / 16) * (grabTop ? 1 : -1) }).then(() => commit(card, dir)); return; }
    reset();
    if (Math.abs(dx) < 6 && Math.abs(dy) < 6 && performance.now() - t0 < 350) { haptic('tick'); sfx('expand'); openDetail(card); }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

function direction(dx, dy, min) {
  const ax = Math.abs(dx); const ay = Math.abs(dy);
  if (Math.max(ax, ay) < min) return null;
  if (ax >= ay) return dx > 0 ? 'right' : 'left';
  return dy < 0 ? 'up' : 'down';
}

function fly(el, dir, v = {}) {
  const W = innerWidth; const H = innerHeight;
  const rot = v.rot || ({ right: 14, left: -14 }[dir] || 0);
  const to = {
    right: `translate(${W * 1.3}px, ${(v.vy || 0) * 220}px) rotate(${rot + 18}deg)`,
    left: `translate(${-W * 1.3}px, ${(v.vy || 0) * 220}px) rotate(${rot - 18}deg)`,
    up: `translate(${(v.vx || 0) * 220}px, ${-H}px) rotate(${rot}deg)`,
    down: `translate(${(v.vx || 0) * 220}px, ${H}px) rotate(${rot}deg) scale(.9)`,
  }[dir];
  const s = el.querySelector(`.stamp.${dir}`);
  if (s) { s.style.opacity = 1; s.style.scale = '1.05'; }
  const b = document.querySelector(`.act.${dir}`);
  if (b) { b.classList.remove('pressed'); void b.offsetWidth; b.classList.add('pressed'); }
  haptic({ right: 'success', left: 'medium', up: 'medium', down: 'light' }[dir]);
  const flown = state.byId.get(el.dataset.id);
  sfx(dir === 'right' && flown && (flown.wildcard || flown._wild) ? 'wild' : dir);
  if (dir === 'right' && !reduceMotion()) burst(el);
  el.classList.remove('dragging', 'spring');
  el.classList.add('flying');
  el.style.transform = to;
  el.style.opacity = '0';
  const n = $('#deck .card.depth-1');
  if (n) { n.classList.remove('dragging'); n.style.transform = ''; n.classList.add('promote'); }
  return new Promise((r) => setTimeout(r, reduceMotion() ? 0 : 280));
}

// hearts on a right swipe
function burst(el) {
  const deck = $('#deck');
  if (!deck) return;
  const r = el.getBoundingClientRect(); const d = deck.getBoundingClientRect();
  const box = document.createElement('div');
  box.className = 'burst';
  box.style.left = `${r.left - d.left + r.width / 2}px`;
  box.style.top = `${r.top - d.top + r.height / 2}px`;
  for (let i = 0; i < 10; i++) {
    const s = document.createElement('span');
    const a = (Math.PI * 2 * i) / 10 + Math.random() * 0.4;
    const dist = 70 + Math.random() * 60;
    s.textContent = i % 3 ? '♥' : '✦';
    s.style.setProperty('--x', `${Math.cos(a) * dist}px`);
    s.style.setProperty('--y', `${Math.sin(a) * dist}px`);
    s.style.animationDelay = `${Math.random() * 60}ms`;
    box.appendChild(s);
  }
  deck.appendChild(box);
  setTimeout(() => box.remove(), 900);
}

// confetti on the "all done for today" screen
function confetti(root) {
  if (reduceMotion()) return;
  const box = document.createElement('div');
  box.className = 'confetti';
  const cols = ['var(--accent)', 'var(--good)', 'var(--warn)', 'var(--info)', 'var(--bad)'];
  for (let i = 0; i < 36; i++) {
    const s = document.createElement('i');
    s.style.left = `${Math.random() * 100}%`;
    s.style.background = cols[i % cols.length];
    s.style.animationDelay = `${Math.random() * 300}ms`;
    s.style.setProperty('--r', `${Math.random() * 720 - 360}deg`);
    s.style.setProperty('--dx', `${Math.random() * 80 - 40}px`);
    box.appendChild(s);
  }
  root.appendChild(box);
  setTimeout(() => box.remove(), 2200);
}


// first-run gesture hint
function showSwipeHint(deck, L) {
  let seen = false;
  try { seen = localStorage.getItem('trendradar.hint') === '1'; } catch (_) { /* ignore */ }
  state.hintShown = true;
  if (seen) return;
  const h = document.createElement('div');
  h.className = 'hint-overlay';
  h.innerHTML = `<div class="hint-card">
      <div class="hand">👆</div>
      <div class="hint-grid">
        <span>↑ ${esc(L.up)}</span>
        <span>← ${esc(L.left)}</span><span>${esc(L.right)} →</span>
        <span>↓ ${esc(L.down)}</span>
      </div>
      <p>${esc(t('hint.tap'))}</p>
      <button class="btn primary">${esc(t('hint.ok'))}</button>
    </div>`;
  deck.appendChild(h);
  h.addEventListener('click', () => {
    h.classList.add('out');
    setTimeout(() => h.remove(), 250);
    try { localStorage.setItem('trendradar.hint', '1'); } catch (_) { /* ignore */ }
    haptic('tick');
  });
}

function swipeTop(dir) {
  const el = $('#deck .card.depth-0');
  if (!el || el.classList.contains('flying')) return;
  const card = state.byId.get(el.dataset.id);
  fly(el, dir).then(() => commit(card, dir));
}

const snapshot = () => JSON.stringify({ weights: S.weights, leftCount: S.leftCount, muted: S.muted, known: S.known });

function commit(card, dir, answer = '') {
  const sec = card.type;
  const q = state.queues[sec];
  if (dir === 'down') {
    state.deferred.add(card.id);
    const i = q.indexOf(card);
    if (i >= 0) { q.splice(i, 1); q.push(card); }
    state.history.push({ card, dir });
    toast(t('toast.deferred'));
    renderFeed(); updateChrome();
    return;
  }
  const snap = snapshot();
  const rec = {
    card_id: card.id, type: sec, title: cardTitle(card), decision: dir, note: '', tags: [], reason: '',
    wildcard: !!(card.wildcard || card._wild), swiped_at: new Date().toISOString(),
  };
  S.swipes.push(rec);
  const prevStatus = card.orig ? S.baseStatus[card.orig.id] : undefined;     // remind cards change the status of the original
  if (dir === 'right' && !S.baseStatus[card.id] && !VIRTUAL.includes(sec)) S.baseStatus[card.id] = 'studying';
  learn(card, dir);
  store.save();
  API.swipe(rec);
  state.history.push({ card, dir, rec, snap, prevStatus });
  state.queues[sec] = q.filter((c) => c !== card);
  if (!state.queues[sec].length || leftIn(sec) <= 0) refreshFeed(false, false, true);
  else { renderFeed({ justDone: true }); updateChrome(); }
  afterSwipe(card, dir, rec, answer);
}

// per-type follow-up after a swipe: note/reason sheet, goal, answer, status change
function afterSwipe(card, dir, rec, answer) {
  const sec = card.type;
  if (sec === 'insight' && dir === 'right') { goalFromInsight(card); return; }
  if (sec === 'fear') {
    if (answer) { rec.note = answer; store.save(); API.swipe(rec); toast(t('toast.answer', { a: answer })); }
    else if (dir === 'right' && asArr(card.options).length) openAnswerSheet(rec, card);
    else if (dir === 'right') { sfx('save'); toast(t('toast.savedBase')); }
    return;
  }
  if (sec === 'remind') {
    const st = { right: 'in_progress', left: 'dropped', up: 'done' }[dir];
    S.baseStatus[card.orig.id] = st; store.save(); API.patch(card.orig.id, { status: st });
    toast(t('toast.remindStatus', { s: t(`status.${st}`) }));
    return;
  }
  if (sec === 'sales' || sec === 'self') { if (dir === 'right') { sfx('save'); toast(t('toast.inWork')); } return; }
  if (sec === 'quote' || sec === 'great') { if (dir === 'right') { sfx('save'); toast(t('toast.savedBase')); } return; }
  if (dir === 'right') openNoteSheet(rec, card); else openReasonSheet(rec, card);
}

function undo() {
  const h = state.history.pop();
  if (!h) return;
  const sec = h.card.type;
  const q = state.queues[sec] || (state.queues[sec] = []);
  if (h.dir === 'down') {
    state.deferred.delete(h.card.id);
    const i = q.indexOf(h.card);
    if (i >= 0) q.splice(i, 1);
    q.unshift(h.card);
  } else {
    S.swipes = S.swipes.filter((s) => s !== h.rec);
    Object.assign(S, JSON.parse(h.snap));
    if (h.dir === 'right') delete S.baseStatus[h.card.id];
    if (h.card.type === 'remind') {
      if (h.prevStatus) S.baseStatus[h.card.orig.id] = h.prevStatus; else delete S.baseStatus[h.card.orig.id];
      API.patch(h.card.orig.id, { status: h.prevStatus || 'studying' });
    }
    if (h.card.type === 'insight' && h.dir === 'right') {                    // hide the goal created from this insight
      const g = S.goalsLocal.find((x) => x.from === h.card.id) || (state.data.goals || []).find((x) => x.from === h.card.id);
      if (g) { g.hidden = true; API.goal(g); }
    }
    store.save();
    API.undo(h.rec);
    q.unshift(h.card);
  }
  closeSheet();
  haptic('light');
  sfx('undo');
  const target = sectionOf(sec);
  state.phase = sec;
  state.lastPhase[target] = sec;
  if (state.section !== target) switchSection(target);
  else { buildQueue(sec); renderFeed({ enter: h.dir === 'down' ? 'back' : h.dir }); updateChrome(); }
  toast(t('toast.undone'));
}

// answering a "fear" with a button on the card: the card flies away to the right
function answerFear(btn) {
  const id = btn.closest('[data-card]')?.dataset.card;
  const card = state.byId.get(id);
  if (!card) return;
  const el = document.querySelector(`#deck .card.depth-0[data-id="${CSS.escape(id)}"]`);
  closeSheet();
  haptic('success'); sfx('save');
  btn.classList.add('picked');
  if (el) setTimeout(() => fly(el, 'right', {}).then(() => commit(card, 'right', btn.dataset.answer)), 180);
}

/* ---------- sheets ---------- */
function openSheet(html, onMount) {
  const sh = $('#sheet'); const bd = $('#sheetBackdrop');
  clearTimeout(closeSheet.t);
  sh.innerHTML = `<div class="grabber" aria-hidden="true"></div>${html}`;
  sh.hidden = false; bd.hidden = false;
  sh.style.transform = '';
  requestAnimationFrame(() => { sh.classList.add('open'); bd.classList.add('open'); });
  sh.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => { haptic('tick'); sfx('tick'); }));
  sfx('open');
  onMount && onMount(sh);
}
function closeSheet() {
  const sh = $('#sheet'); const bd = $('#sheetBackdrop');
  if (sh.hidden) return;
  sfx('close');
  sh.classList.remove('open'); bd.classList.remove('open');
  sh.style.transform = '';
  clearTimeout(closeSheet.t);
  closeSheet.t = setTimeout(() => { sh.hidden = true; bd.hidden = true; }, reduceMotion() ? 0 : 260);
}
// the sheet can be dragged down by its top part
function bindSheetDrag() {
  const sh = $('#sheet');
  let y0 = null; let dy = 0;
  sh.addEventListener('pointerdown', (e) => {
    if (e.clientY - sh.getBoundingClientRect().top > 44 || e.target.closest('button, input, textarea, select, a')) return;
    y0 = e.clientY; dy = 0; sh.setPointerCapture(e.pointerId); sh.classList.add('dragging');
  });
  sh.addEventListener('pointermove', (e) => {
    if (y0 == null) return;
    dy = Math.max(0, e.clientY - y0);
    sh.style.transform = `translate(-50%, ${dy}px)`;
  });
  const up = () => {
    if (y0 == null) return;
    y0 = null; sh.classList.remove('dragging');
    if (dy > 90) { haptic('tick'); closeSheet(); } else sh.style.transform = '';
  };
  sh.addEventListener('pointerup', up);
  sh.addEventListener('pointercancel', up);
}

function openNoteSheet(rec, card) {
  const tags = NOTE_TAGS[card.type] || [];
  openSheet(`<h2>${esc(t('sheet.noteTitle', { title: cardTitle(card) }))}</h2><p class="hint">${esc(t('sheet.noteHint', { a: t('tag.build'), b: t('tag.apply') }))}</p>
    <div class="wrap">${tags.map((id) => `<button class="chip" data-tag="${esc(id)}">${esc(t(`tag.${id}`))}</button>`).join('')}</div>
    <div class="sheet-actions"><button class="btn" data-close>${esc(t('sheet.skip'))}</button><button class="btn primary" data-save>${icon('check', 18)}${esc(t('sheet.save'))}</button></div>`, (sh) => {
    sh.querySelectorAll('[data-tag]').forEach((b) => b.addEventListener('click', () => b.classList.toggle('active')));
    sh.querySelector('[data-save]').addEventListener('click', () => {
      rec.tags = [...sh.querySelectorAll('[data-tag].active')].map((b) => b.dataset.tag);
      if (rec.tags.some((x) => STRONG_TAGS.includes(x))) for (const k of topicKeys(card)) S.weights[k] = Math.min(3, weight(k) * 1.25);
      store.save();
      API.swipe(rec);
      closeSheet();
      haptic('success');
      sfx('save');
      toast(t('toast.saved'));
    });
  });
}

function openAnswerSheet(rec, card) {
  openSheet(`<h2>${esc(card.title)}</h2><p class="hint">${esc(t('sheet.answerHint'))}</p>
    <div class="wrap">${asArr(card.options).map((o) => `<button class="chip" data-ans="${esc(o)}">${esc(o)}</button>`).join('')}</div>
    <div class="sheet-actions"><button class="btn" data-close>${esc(t('sheet.skip'))}</button></div>`, (sh) => {
    sh.querySelectorAll('[data-ans]').forEach((b) => b.addEventListener('click', () => {
      rec.note = b.dataset.ans; store.save(); API.swipe(rec); closeSheet(); haptic('success'); toast(t('toast.answer', { a: rec.note }));
    }));
  });
}

function openReasonSheet(rec, card) {
  if (!REASONS[card.type]) return;
  const L = labelsOf(card.type);
  const label = rec.decision === 'left' ? L.left : L.up;
  openSheet(`<h2>${esc(t('sheet.why', { label }))}</h2><p class="hint">${esc(t('sheet.whyHint'))}</p>
    <div class="wrap">${REASONS[card.type].map((id) => `<button class="chip" data-reason="${esc(id)}">${esc(t(`reason.${id}`))}</button>`).join('')}</div>
    <div class="sheet-actions"><button class="btn" data-close>${esc(t('sheet.skip'))}</button></div>`, (sh) => {
    sh.querySelectorAll('[data-reason]').forEach((b) => b.addEventListener('click', () => {
      rec.reason = b.dataset.reason;
      store.save();
      API.swipe(rec);
      closeSheet();
    }));
  });
}

function openDetail(card) {
  openSheet(`<div class="detail">${renderCard(card)}</div>
    <div class="sheet-actions"><button class="btn" data-close>${esc(t('sheet.close'))}</button></div>`);
}

// display text for a filter value (regions use the configurable labels)
const fieldValue = (field, v) => (field === 'region' ? regionLabel(v) : v);

function openFilterSheet() {
  const sec = state.phase;
  if (!sec) return;
  const all = candidates(sec, true);
  const cur = state.filters[sec];
  const html = FILTER_GROUPS[sec].map((field) => {
    const counts = {};
    all.forEach((c) => asArr(c[field]).forEach((v) => { counts[v] = (counts[v] || 0) + 1; }));
    const opts = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (!opts.length) return '';
    return `<div class="grp">${esc(t(`fld.${field}`))}</div><div class="wrap">${opts.map(([v, n]) =>
      `<button class="chip${(cur[field] || []).includes(v) ? ' active' : ''}" data-f="${esc(field)}" data-v="${esc(v)}">${esc(fieldValue(field, v))}<span class="n">${n}</span></button>`).join('')}</div>`;
  }).join('');
  openSheet(`<h2>${esc(t('filter.title', { name: sectionTitle(sec) }))}</h2>
    <div class="grp">${esc(t('filter.preset'))}</div><div class="wrap">${presetChips(sec)}</div>
    <div class="grp">${esc(t('filter.sort'))}</div><div class="wrap">${SORTS.map((id) =>
      `<button class="chip${state.sort[sec] === id ? ' active' : ''}" data-sort="${id}">${esc(t(`sort.${id}`))}</button>`).join('')}</div>
    ${html}
    <div class="sheet-actions"><button class="btn" data-reset-filters>${icon('rotate', 18)}${esc(t('filter.reset'))}</button><button class="btn primary" data-apply>${icon('check', 18)}${esc(t('filter.show'))}</button></div>`, (sh) => {
    sh.querySelectorAll('[data-sort]').forEach((b) => b.addEventListener('click', () => {
      sh.querySelectorAll('[data-sort]').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
    }));
    sh.querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => b.classList.toggle('active')));
    sh.querySelectorAll('[data-pick-preset]').forEach((b) => b.addEventListener('click', () => {
      sh.querySelectorAll('[data-pick-preset]').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
    }));
    sh.querySelector('[data-apply]').addEventListener('click', () => {
      state.preset[sec] = sh.querySelector('[data-pick-preset].active')?.dataset.pickPreset || 'all';
      state.sort[sec] = sh.querySelector('[data-sort].active')?.dataset.sort || 'mix';
      const f = {};
      sh.querySelectorAll('[data-f].active').forEach((b) => { (f[b.dataset.f] = f[b.dataset.f] || []).push(b.dataset.v); });
      state.filters[sec] = f;
      closeSheet();
      refreshFeed();
    });
  });
}

/* ---------- top bar ---------- */
// presets live in the filter sheet (first block)
function presetChips(sec) {
  const all = candidates(sec, true);
  const field = PRESET_FIELD[sec];
  return presetsFor(sec).map((p) => {
    const n = p.id === 'all' ? all.length : all.filter((c) => (p.fn ? p.fn(c) : c[field] === p.id)).length;
    return `<button class="chip${state.preset[sec] === p.id ? ' active' : ''}" data-pick-preset="${esc(p.id)}" ${n ? '' : 'disabled'}>${esc(p.name)}<span class="n">${n}</span></button>`;
  }).join('');
}

function renderPresets() {
  // the active preset is a thin chip under the title (tap opens filters)
  const box = $('#presets');
  const p = isDeck(state.section) && state.phase && presetsFor(state.phase).find((x) => x.id === state.preset[state.phase] && x.id !== 'all');
  box.innerHTML = p ? `<button class="chip active" data-open-filters>${esc(p.name)}<span class="n" data-clear-preset aria-label="${esc(t('filter.clearPreset'))}">${icon('x', 12)}</span></button>` : '';
  box.hidden = !p;
}

function updateChrome() {
  const sec = state.phase;
  const feed = isDeck(state.section) && !!sec;
  $('#title').textContent = feed ? sectionTitle(sec) : t(`sec.${state.section}`);
  $('#filterBtn').hidden = !feed || !FILTER_GROUPS[sec];
  document.body.classList.toggle('is-feed', feed);
  if (feed) {
    const active = Object.values(state.filters[sec]).some((v) => v.length) || state.sort[sec] !== 'mix' || state.preset[sec] !== 'all';
    $('#filterBtn .dot').hidden = !active;
  }
  $('#undoBtn').disabled = !state.history.length;
  if (!feed) $('#counter').textContent = '';
  renderPresets();
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.section === state.section));
}

// intro: show the phase splash; justDone: arrived after a swipe (confetti at the end)
function refreshFeed(fade = true, intro = false, justDone = false) {
  const prev = state.phase;
  // a phase picked by tap stays while it still has cards
  state.phase = prev && phasesOf().includes(prev) && leftIn(prev) > 0 && candidates(prev).length > 0 ? prev : nextPhase();
  state.lastPhase[state.section] = state.phase;
  if (!state.phase) { renderAllDone({ justDone }); updateChrome(); return; }
  buildQueue(state.phase);
  updateChrome();
  if (intro || (prev && prev !== state.phase) || justDone) { renderPhaseIntro(state.phase); return; }
  renderFeed({ fade });
}

function switchSection(sec) {
  state.section = sec;
  closeSheet();
  if (isDeck(sec)) {
    state.phase = state.lastPhase[sec] || null;     // each deck section remembers its own phase
    if (sec === 'insight') buildVirtual();
    refreshFeed();
    return;
  }
  updateChrome();
  ({ base: renderBase, settings: renderSettings }[sec])();
  $('#view').classList.add('fade-in');
}

/* ---------- Base (liked cards) ---------- */
function baseRows() {
  const f = state.baseFilter;
  const want = f.decision === 'right' ? ['right'] : ['left', 'up'];
  const latest = new Map();
  S.swipes.filter((s) => want.includes(s.decision) && !VIRTUAL.includes(s.type)).forEach((s) => latest.set(s.card_id, s));
  return [...latest.values()].reverse().filter((s) => {
    if (f.type !== 'all' && s.type !== f.type) return false;
    if (f.q) {
      const c = state.byId.get(s.card_id) || {};
      const hay = [s.title, s.note, ...(s.tags || []).map((x) => t(`tag.${x}`)), c.what, c.summary, c.post, c.text, c.author, c.person, c.lesson, c.today, c.repo, ...asArr(c.categories), ...asArr(c.topics), c.rubric].join(' ').toLowerCase();
      if (!hay.includes(f.q.toLowerCase())) return false;
    }
    return true;
  });
}

function renderBase() {
  const view = $('#view');
  view.className = 'view scroll';
  const f = state.baseFilter;
  const rows = baseRows();
  const chip = (k, v, label) => `<button class="chip${f[k] === v ? ' active' : ''}" data-bf="${k}" data-v="${v}">${esc(label)}</button>`;
  view.innerHTML = `
    <div class="toolbar"><label class="search">${icon('search', 18)}<input type="search" placeholder="${esc(t('base.search'))}" value="${esc(f.q)}" id="baseSearch"></label></div>
    <div class="segmented three">
      <button class="${f.decision === 'right' ? 'active' : ''}" data-bf="decision" data-v="right">${icon('heart', 16)}${esc(t('base.liked'))}</button>
      <button class="${f.decision === 'rejected' ? 'active' : ''}" data-bf="decision" data-v="rejected">${icon('x', 16)}${esc(t('base.rejected'))}</button>
      <button class="${f.decision === 'goals' ? 'active' : ''}" data-bf="decision" data-v="goals">${icon('target', 16)}${esc(t('base.goals'))}</button>
    </div>
    ${f.decision === 'goals' ? goalsList(f.q) : `<div class="filter-row">
      <div class="chips">${chip('type', 'all', t('base.all'))}${BASE_TYPES.map((x) => chip('type', x, sectionTitle(x))).join('')}</div>
    </div>
    <div class="list">${rows.length ? rows.map(baseRow).join('') : `<div class="empty">${esc(f.decision === 'right' ? t('base.empty') : t('base.emptyRejected'))}</div>`}</div>`}`;

  $('#baseSearch').addEventListener('input', (e) => {
    state.baseFilter.q = e.target.value;
    clearTimeout(renderBase.t);
    renderBase.t = setTimeout(() => { renderBase(); const i = $('#baseSearch'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 250);
  });
}

function baseRow(s) {
  const c = state.byId.get(s.card_id);
  const st = S.baseStatus[s.card_id] || 'studying';
  const title = c ? cardTitle(c) : s.title || t('base.notInWindow');
  const quoteLike = c && ['quote', 'great'].includes(c.type);
  const sub = [typeName(s.type), fmtDate(s.swiped_at), c && !quoteLike ? (hasRegion(c) ? regionLabel(c.region) : c.rubric || c.person) : ''].filter(Boolean).join(' · ');
  const extra = c?.type === 'quote' ? c.today && `☀️ ${c.today}` : c?.type === 'great' ? c.lesson && `👣 ${c.lesson}` : '';
  const answer = s.type === 'fear' && s.note ? t('base.answerLine', { a: s.note }) : s.note;
  const note = [s.tags?.length ? s.tags.map((x) => `#${t(`tag.${x}`)}`).join(' ') : '', answer, s.reason ? t('base.reasonLine', { r: t(`reason.${s.reason}`) }) : '', extra].filter(Boolean).join(' - ');
  return `<div class="row">
    <div class="row-top"><span class="row-title" data-open="${esc(s.card_id)}" role="button" tabindex="0">${esc(title)}</span><span class="badge">${esc(typeName(s.type))}</span></div>
    <div class="row-sub">${esc(sub)}${s.wildcard ? ' · 🎲' : ''}</div>
    ${note ? `<div class="row-note">${esc(note)}</div>` : ''}
    ${s.decision === 'right' ? `<div class="row-top"><select class="status" data-status="${esc(s.card_id)}" aria-label="${esc(t('base.liked'))}">${BASE_STATUSES.map((x) => `<option value="${x}"${x === st ? ' selected' : ''}>${esc(t(`status.${x}`))}</option>`).join('')}</select></div>` : ''}
  </div>`;
}

function exportJSON() {
  const payload = {
    exported_at: new Date().toISOString(),
    swipes: S.swipes, base_status: S.baseStatus, goal_status: S.goalStatus, goals_local: S.goalsLocal,
    weights: S.weights, muted: S.muted, known: S.known,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `trendradar-swipes-${today()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(t('set.exported'));
}

/* ---------- Goals (a tab inside Base) ---------- */
function allGoals() {
  const ids = new Set((state.data.goals || []).map((g) => g.id));
  const local = new Map(S.goalsLocal.map((g) => [g.id, g]));
  const all = [...(state.data.goals || []).map((g) => local.get(g.id) || g), ...S.goalsLocal.filter((g) => !ids.has(g.id))]
    .filter((g) => !g.hidden);
  // demo goals hide as soon as a real one exists
  return all.some((g) => !g.demo) ? all.filter((g) => !g.demo) : all;
}

const GOAL_SOURCES = ['app', 'user', 'agent'];

// latest weekly reflection uploaded by the agent: summary + wins / gaps / focus
function weeklyBlock() {
  const w = (state.data.reflection || [])[0];
  if (!w) return `<div class="plaque"><p>${esc(t('goals.weekEmpty'))}</p></div>`;
  const list = (key, items) => (asArr(items).length ? `<div class="grp">${esc(t(key))}</div><ul class="week-list">${asArr(items).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
  return `<div class="plaque week"><h3>${esc(w.title || w.week || '')}</h3>${w.summary ? `<p>${esc(w.summary)}</p>` : ''}
    ${list('goals.wins', w.wins)}${list('goals.gaps', w.gaps)}${list('goals.focus', w.focus)}</div>`;
}

// Goals live in Base as the third tab: add your own goal, see the weekly reflection, track statuses
function goalsList(q = '') {
  const needle = q.toLowerCase();
  const goals = allGoals().filter((g) => !needle || [g.title, g.text, g.first_step, g.analogs, g.ru_analogs].join(' ').toLowerCase().includes(needle));
  const rows = goals.map((g) => {
    const st = goalStatusOf(g);
    const src = state.byId.get(g.from);
    const origin = GOAL_SOURCES.includes(g.source) ? g.source : g.local ? 'user' : 'agent';
    return `<div class="row">
      <div class="row-top"><span class="row-title">${esc(g.title)}</span><span class="badge">${esc(t(`goals.from.${origin}`))}</span></div>
      ${g.text ? `<div class="row-note">${esc(g.text)}</div>` : ''}
      ${src && cardTitle(src) !== g.title ? `<div class="row-sub"><a href="#" data-open="${esc(src.id)}">${esc(cardTitle(src))}</a></div>` : ''}
      ${g.first_step ? `<dl class="kv"><dt>${esc(t('card.step'))}</dt><dd>${esc(g.first_step)}</dd></dl>` : ''}
      <div class="row-top"><select class="status" data-goal="${esc(g.id)}" aria-label="${esc(t('card.goal'))}">${GOAL_STATUSES.map((x) => `<option value="${x}"${x === st ? ' selected' : ''}>${esc(t(`gstatus.${x}`))}</option>`).join('')}</select>
        <button class="btn sm" data-goal-remove="${esc(g.id)}" aria-label="${esc(t('goals.remove'))}">${icon('x', 14)}${esc(t('goals.remove'))}</button></div>
    </div>`;
  }).join('');
  return `<div class="section-h">${esc(t('goals.title'))}</div>
    <form class="goal-form" id="goalForm"><input type="text" id="goalInput" maxlength="200" placeholder="${esc(t('goals.add'))}" autocomplete="off"><button class="btn primary sm" type="submit">${icon('check', 16)}${esc(t('goals.addBtn'))}</button></form>
    <div class="list">${rows || `<div class="empty">${esc(q ? t('base.empty') : t('goals.empty'))}</div>`}</div>
    <div class="section-h">${esc(t('goals.week'))}</div>${weeklyBlock()}`;
}

function saveGoal(g) {
  S.goalsLocal = [...S.goalsLocal.filter((x) => x.id !== g.id), g];
  store.save();
  API.goal(g);
}

// the user types a goal of their own
function addGoal(title) {
  const text = title.trim();
  if (!text) { toast(t('toast.goalEmpty')); return false; }
  saveGoal({ id: `g-user-${Date.now()}`, local: true, source: 'user', title: text, status: 'studying', created_at: new Date().toISOString() });
  sfx('goal'); haptic('success');
  toast(t('toast.goalAdded'));
  return true;
}

function removeGoal(id) {
  const g = allGoals().find((x) => x.id === id);
  if (!g) return;
  saveGoal({ ...g, hidden: true });
  haptic('light'); sfx('tick');
  toast(t('toast.goalRemoved'));
}

// a right swipe on an insight turns it into a goal
function goalFromInsight(card) {
  const exist = allGoals().find((g) => g.from === card.id);
  if (exist) { toast(t('toast.goalAdded')); return; }
  const hidden = [...S.goalsLocal, ...(state.data.goals || [])].find((g) => g.from === card.id);
  saveGoal({
    ...(hidden || {}), id: `g-ins-${card.id}`, local: true, source: 'app', from: card.id, hidden: false,
    title: card.title, text: card.text || '', first_step: card.action || card.first_step || '',
    status: 'studying', created_at: new Date().toISOString(),
  });
  API.patch(card.id, { goal: true });
  sfx('goal');
  toast(t('toast.goalAdded'));
}

/* ---------- virtual cards (Reflection) ---------- */
// old likes from Base come back as "remind" cards. Ids carry the date, so a skipped one returns tomorrow.
function buildVirtual() {
  const day = dayKey();
  state.data.cards = state.data.cards.filter((c) => !c.virtual);
  for (const [k, c] of state.byId) if (c.virtual) state.byId.delete(k);
  const add = (c) => { c.virtual = true; state.data.cards.push(c); state.byId.set(c.id, c); };
  // likes older than 3 days, not done/dropped, and not reminded in the last 14 days (today's reminders stay in the deck)
  const recent = new Set(S.swipes.filter((s) => s.type === 'remind' && localDay(s.swiped_at) !== day && Date.now() - Date.parse(s.swiped_at) < 14 * DAY).map((s) => s.card_id.split(':')[1]));
  const liked = new Map();
  S.swipes.filter((s) => s.decision === 'right' && SWIPE_FEEDS.includes(s.type)).forEach((s) => liked.set(s.card_id, s));
  [...liked.values()]
    .filter((s) => Date.now() - Date.parse(s.swiped_at) > 3 * DAY && !['done', 'dropped'].includes(S.baseStatus[s.card_id]) && !recent.has(s.card_id) && state.byId.has(s.card_id))
    .sort((a, b) => hash(a.card_id + day) - hash(b.card_id + day))
    .slice(0, 8)
    .forEach((s) => {
      const o = state.byId.get(s.card_id);
      add({ id: `remind:${s.card_id}:${day}`, type: 'remind', title: cardTitle(o), orig: o, liked_at: s.swiped_at, status: S.baseStatus[s.card_id], created_at: s.swiped_at });
    });
}

/* ---------- Settings ---------- */
function renderSettings() {
  const view = $('#view');
  view.className = 'view scroll';
  const week = S.swipes.filter((s) => Date.now() - Date.parse(s.swiped_at) < 7 * DAY && s.decision !== 'down');
  const cnt = (d) => week.filter((s) => s.decision === d).length;
  const reasons = {};
  week.forEach((s) => { if (s.reason) reasons[s.reason] = (reasons[s.reason] || 0) + 1; });
  const ws = Object.entries(S.weights).filter(([, w]) => Math.abs(w - 1) > 0.01).sort((a, b) => b[1] - a[1]);
  const langs = Object.keys(I18N);
  const langNames = { en: 'English', ru: 'Русский' };
  view.innerHTML = `
    <div class="section-h">${esc(t('set.week'))}</div>
    <div class="stat-grid">
      <div class="stat"><b>${week.length}</b><span>${esc(t('set.total'))}</span></div>
      <div class="stat"><b>${cnt('right')}</b><span>${esc(t('set.liked'))}</span></div>
      <div class="stat"><b>${cnt('left')}</b><span>${esc(t('set.rejected'))}</span></div>
      <div class="stat"><b>${cnt('up')}</b><span>${esc(t('set.hardKnown'))}</span></div>
    </div>

    <div class="section-h">${esc(t('set.learned'))}</div>
    ${ws.length ? `<div class="list">${ws.slice(0, 10).map(([k, w]) => `<div class="weight-row"><span>${esc(k)}</span><div class="bar"><i style="width:${Math.min(100, w / 3 * 100)}%"></i></div><span>${w.toFixed(1)}×</span></div>`).join('')}</div>`
      : `<div class="plaque"><p>${esc(t('set.learnedEmpty'))}</p></div>`}

    <div class="section-h">${esc(t('set.muted'))}</div>
    ${Object.keys(S.muted).length ? `<div class="pill-list">${Object.keys(S.muted).map((k) => `<span class="pill">${esc(k)}<button data-unmute="${esc(k)}" aria-label="${esc(t('set.unmute'))}">${icon('rotate', 14)}</button></span>`).join('')}</div>`
      : `<div class="plaque"><p>${esc(t('set.mutedEmpty', { n: CFG.muteAfter }))}</p></div>`}

    <div class="section-h">${esc(t('set.known'))}</div>
    ${S.known.length ? `<div class="pill-list">${S.known.map((k) => `<span class="pill">${esc(k)}<button data-unknown="${esc(k)}" aria-label="${esc(t('set.knownRemove'))}">${icon('x', 14)}</button></span>`).join('')}</div>`
      : `<div class="plaque"><p>${esc(t('set.knownEmpty'))}</p></div>`}

    ${Object.keys(reasons).length ? `<div class="section-h">${esc(t('set.reasons'))}</div><div class="pill-list">${Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([r, n]) => `<span class="pill">${esc(t(`reason.${r}`))} <b>${n}</b>&nbsp;</span>`).join('')}</div>` : ''}

    <div class="section-h">${esc(t('set.prefs'))}</div>
    <div class="plaque switch-row"><span>${esc(t('set.haptics'))}</span><input type="checkbox" id="hapticsToggle" ${S.prefs?.haptics !== false ? 'checked' : ''}></div>
    <div class="plaque switch-row"><span>${esc(t('set.sound'))}</span><input type="checkbox" id="soundToggle" ${S.prefs?.sound !== false ? 'checked' : ''}></div>
    <div class="plaque switch-row"><span>${esc(t('set.test'))}</span><button class="btn sm" id="hapticTest">${esc(t('set.testBtn'))}</button></div>
    <div class="plaque switch-row"><span>${esc(t('set.dark'))}</span><input type="checkbox" id="themeToggle" ${document.documentElement.dataset.theme === 'dark' ? 'checked' : ''}></div>
    <div class="plaque switch-row"><span>${esc(t('set.buttons'))}</span><input type="checkbox" id="buttonsToggle" ${S.prefs?.buttons ? 'checked' : ''}></div>
    ${langs.length > 1 ? `<div class="plaque switch-row"><span>${esc(t('set.language'))}</span><select class="lang-select" id="langSelect">${langs.map((l) => `<option value="${l}"${l === LANG ? ' selected' : ''}>${esc(langNames[l] || l)}</option>`).join('')}</select></div>` : ''}
    ${API.mode === 'server' && location.protocol === 'https:' ? `<div class="plaque settings-auth">
      <div class="switch-row"><span>${esc(t('face.title'))}</span><span class="badge" id="faceStatus">…</span></div>
      <div class="settings-btns"><button class="btn sm" id="faceOn">${icon('check', 16)}${esc(t('face.enable'))}</button>
      <a class="btn sm" href="/logout.php">${icon('x', 16)}${esc(t('face.logout'))}</a></div></div>` : ''}

    <div class="section-h">${esc(t('set.data'))}</div>
    <div class="plaque switch-row"><span>${esc(t('set.export'))}</span><button class="btn sm" id="exportBtn">${icon('download', 16)}${esc(t('set.exportBtn'))}</button></div>
    <div class="plaque switch-row"><span>${esc(t('set.reset'))}</span><button class="btn sm" id="resetBtn">${icon('rotate', 16)}${esc(t('set.resetBtn'))}</button></div>
    <p class="version">${esc(t('set.version', { v: APP_VERSION }))}${DEMO ? ' · demo' : ''}</p>`;
  $('#faceOn')?.addEventListener('click', enableFaceId);
  $('#hapticTest')?.addEventListener('click', () => { haptic('success'); sfx('save'); });
  $('#exportBtn')?.addEventListener('click', exportJSON);
  $('#resetBtn')?.addEventListener('click', resetData);
  faceStatus();
}

function resetData() {
  if (!confirm(t('set.resetConfirm'))) return;
  try {
    localStorage.removeItem(store.key);
    localStorage.removeItem('trendradar.hint');
  } catch (_) { /* ignore */ }
  location.reload();
}

/* ---------- Face ID / passkeys (calls /webauthn.php on the server) ---------- */
const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
};

async function faceStatus() {
  const el = $('#faceStatus');
  if (!el) return;
  try {
    const r = await (await fetch('/webauthn.php?a=status', { method: 'POST' })).json();
    el.textContent = r.passkeys ? t('face.on', { n: r.passkeys }) : t('face.off');
  } catch (_) { el.textContent = t('face.offline'); }
}

async function enableFaceId() {
  if (!window.PublicKeyCredential) { toast(t('face.unsupported')); return; }
  try {
    const o = await (await fetch('/webauthn.php?a=reg-options', { method: 'POST' })).json();
    if (o.error) throw new Error(o.error);
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: b64u.dec(o.challenge), rp: o.rp,
      user: { id: b64u.dec(o.user.id), name: o.user.name, displayName: o.user.displayName },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: b64u.dec(id) })),
      timeout: 60000, attestation: 'none' } });
    const r = cred.response;
    if (!r.getPublicKey) throw new Error(t('face.needUpdate'));
    const res = await (await fetch('/webauthn.php?a=reg-verify', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: cred.id, publicKey: b64u.enc(r.getPublicKey()), publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
        authenticatorData: b64u.enc(r.getAuthenticatorData()), clientDataJSON: b64u.enc(r.clientDataJSON) }) })).json();
    if (!res.ok) throw new Error(res.error || t('face.saveFail'));
    haptic('success');
    sfx('goal');
    toast(t('face.enabled'));
    faceStatus();
  } catch (e) {
    haptic('warn');
    sfx('warn');
    toast(e.name === 'InvalidStateError' ? t('face.already') : e.name === 'NotAllowedError' ? t('face.cancelled') : e.message);
  }
}

/* ---------- events ---------- */
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const m = document.querySelector('meta[name="theme-color"]');
  if (m) m.content = theme === 'dark' ? '#111318' : '#f5f6f8';
  try { localStorage.setItem('trendradar.theme', theme); } catch (_) { /* ignore */ }
}

function setLanguage(lang) {
  if (!I18N[lang]) return;
  LANG = lang;
  try { localStorage.setItem('trendradar.lang', lang); } catch (_) { /* ignore */ }
  applyStaticI18n();
  switchSection(state.section);
}

function bind() {
  document.querySelector('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-section]');
    if (b && b.dataset.section !== state.section) { haptic('tick'); sfx('tab'); switchSection(b.dataset.section); }
  });
  $('#undoBtn').addEventListener('click', undo);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = document.documentElement.dataset.theme === 'dark' ? '#111318' : '#f5f6f8';
  $('#filterBtn').addEventListener('click', openFilterSheet);
  $('#sheetBackdrop').addEventListener('click', closeSheet);
  bindSheetDrag();
  $('#demoClose')?.addEventListener('click', () => {
    $('#demoBanner').hidden = true;
    try { sessionStorage.setItem('trendradar.demoHidden', '1'); } catch (_) { /* ignore */ }
  });

  document.addEventListener('click', (e) => {
    const target = e.target;
    if (target.closest('[data-clear-preset]')) { haptic('tick'); sfx('close'); state.preset[state.phase] = 'all'; refreshFeed(); return; }
    if (target.closest('[data-more]')) { moreRound(); return; }
    if (target.closest('[data-open-filters]')) { openFilterSheet(); return; }
    const dirBtn = target.closest('.act[data-dir]');
    if (dirBtn) { swipeTop(dirBtn.dataset.dir); return; }
    if (target.closest('[data-close]')) { closeSheet(); return; }
    if (target.closest('[data-reset-filters]')) {
      const sec = state.phase;
      if (sec) { state.filters[sec] = {}; state.sort[sec] = 'mix'; state.preset[sec] = 'all'; }
      closeSheet(); refreshFeed(); return;
    }
    const goto = target.closest('[data-goto]');
    if (goto) { switchSection(goto.dataset.goto); return; }
    const jump = target.closest('[data-jump]');
    if (jump && isDeck(state.section)) {
      haptic('tick'); sfx('tab');
      state.phase = jump.dataset.jump; state.lastPhase[state.section] = state.phase; buildQueue(state.phase); updateChrome(); renderPhaseIntro(state.phase); return;
    }
    const copy = target.closest('[data-copy]');
    if (copy) {
      const c = state.byId.get(copy.dataset.copy);
      navigator.clipboard?.writeText(c.prompt).then(() => toast(t('card.copied')), () => toast(t('card.copyFail')));
      return;
    }
    const open = target.closest('[data-open]');
    if (open) {
      e.preventDefault();
      const c = state.byId.get(open.dataset.open);
      if (c) openDetail(c); else toast(t('toast.cardGone'));
      return;
    }
    const ans = target.closest('[data-answer]');
    if (ans) { answerFear(ans); return; }
    const rmGoal = target.closest('[data-goal-remove]');
    if (rmGoal) { removeGoal(rmGoal.dataset.goalRemove); renderBase(); return; }
    if (target.closest('[data-goto-goals]')) { state.baseFilter.decision = 'goals'; switchSection('base'); return; }
    const bf = target.closest('[data-bf]');
    if (bf) { haptic('tick'); sfx('tick'); state.baseFilter[bf.dataset.bf] = bf.dataset.v; renderBase(); return; }
    const un = target.closest('[data-unmute]');
    if (un) { delete S.muted[un.dataset.unmute]; S.leftCount[un.dataset.unmute] = 0; S.weights[un.dataset.unmute] = 1; store.save(); renderSettings(); toast(t('set.topicBack')); return; }
    const uk = target.closest('[data-unknown]');
    if (uk) { S.known = S.known.filter((k) => k !== uk.dataset.unknown); store.save(); renderSettings(); }
  });

  document.addEventListener('submit', (e) => {
    if (e.target.id !== 'goalForm') return;
    e.preventDefault();
    const input = $('#goalInput');
    if (addGoal(input.value)) renderBase();
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.matches('.switch-row input[type=checkbox]')) sfx(el.checked ? 'on' : 'off');
    if (el.id === 'soundToggle') {
      S.prefs = Object.assign(S.prefs || {}, { sound: el.checked });
      store.save();
      if (el.checked) sfx('on');
      return;
    }
    if (el.id === 'themeToggle') { setTheme(el.checked ? 'dark' : 'light'); haptic('tick'); return; }
    if (el.id === 'buttonsToggle') {
      S.prefs = Object.assign(S.prefs || {}, { buttons: el.checked });
      store.save();
      haptic('tick');
      toast(el.checked ? t('set.buttonsOn') : t('set.buttonsOff'));
      return;
    }
    if (el.id === 'hapticsToggle') {
      S.prefs = Object.assign(S.prefs || {}, { haptics: el.checked });
      store.save();
      if (el.checked) haptic('medium');
      return;
    }
    if (el.id === 'langSelect') { setLanguage(el.value); return; }
    const goal = el.closest('[data-goal]');
    if (goal) {
      haptic(goal.value === 'done' ? 'success' : 'light'); sfx(goal.value === 'done' ? 'done' : 'tick');
      S.goalStatus[goal.dataset.goal] = goal.value; store.save(); API.patch(goal.dataset.goal, { status: goal.value });
      toast(t('toast.status', { s: t(`gstatus.${goal.value}`) }));
      return;
    }
    const st = el.closest('[data-status]');
    if (st) {
      haptic('light'); sfx('tick');
      S.baseStatus[st.dataset.status] = st.value; store.save(); API.patch(st.dataset.status, { status: st.value });
      toast(t('toast.status', { s: t(`status.${st.value}`) }));
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!$('#sheet').hidden) { if (e.key === 'Escape') closeSheet(); return; }
    if (!isDeck(state.section) || !state.phase || e.target.closest('input, textarea, select')) return;
    const map = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
    if (map[e.key]) { e.preventDefault(); swipeTop(map[e.key]); }
    if ((e.metaKey || e.ctrlKey) && e.key === 'z') { e.preventDefault(); undo(); }
  });
}

/* ---------- start ---------- */
async function start() {
  paintIcons();
  document.addEventListener('touchstart', () => {}, { passive: true }); // enables :active in iOS Safari
  // block pinch zoom (iOS Safari ignores user-scalable)
  document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
  document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
  $('#view').innerHTML = '<div class="deck"><div class="card skeleton"><div class="sk sk-media"></div><div class="sk sk-line w60"></div><div class="sk sk-line"></div><div class="sk sk-line w80"></div></div></div>';
  await loadUiConfig();
  let savedLang = null;
  try { savedLang = localStorage.getItem('trendradar.lang'); } catch (_) { /* ignore */ }
  if (!savedLang && CFG.lang && I18N[CFG.lang]) LANG = CFG.lang;   // config language applies until the user picks one
  applyStaticI18n();
  bind();
  thaw();
  store.save();
  try {
    state.data = await API.init();
  } catch (err) {
    $('#view').innerHTML = `<div class="done"><div class="big">⚠️</div><h2>${esc(t('err.load'))}</h2><p>${esc(err.message)}</p>
      <button class="btn" onclick="location.reload()">${icon('rotate', 18)}${esc(t('err.retry'))}</button></div>`;
    return;
  }
  state.data.cards = (state.data.cards || []).filter((c) => FEEDS.includes(c.type) && !VIRTUAL.includes(c.type));
  API.merge(state.data);
  state.data.cards.forEach((c) => state.byId.set(c.id, c));
  let demoHidden = false;
  try { demoHidden = sessionStorage.getItem('trendradar.demoHidden') === '1'; } catch (_) { /* ignore */ }
  const isDemo = DEMO || !!state.data.demo;
  const banner = $('#demoBanner span');
  if (banner) banner.dataset.i18n = API.mode === 'server' ? 'demo.server' : 'demo.banner';
  $('#demoBanner').hidden = demoHidden || !isDemo;
  applyStaticI18n();
  switchSection('swipe');

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

start();
