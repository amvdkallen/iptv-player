'use strict';
/* IPTV-player frontend: live (met nu-op-tv, gids, zappen, terugkijken), films en series
   (details, verder kijken, volgende aflevering), zoeken, categorieën, favorieten, casten. */

const $ = (s) => document.querySelector(s);
const PAGE = 200;
const GUIDE_PAGE = 40;
const PX_MIN = 4; // gids: pixels per minuut
const isSafari = /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent);
const TYPES = {
  live:   { cats: 'get_live_categories',   items: 'get_live_streams', id: 'stream_id', img: 'stream_icon', label: 'Live' },
  vod:    { cats: 'get_vod_categories',    items: 'get_vod_streams',  id: 'stream_id', img: 'stream_icon', label: 'Films' },
  series: { cats: 'get_series_categories', items: 'get_series',       id: 'series_id', img: 'cover',       label: 'Series' },
};

const state = {
  status: null, tab: 'live', cat: 'all', query: '', catFilter: '', catEdit: false,
  view: localStorage.getItem('iptv.view') || 'list', guideN: GUIDE_PAGE,
  data: {}, filtered: [], shown: 0,
  player: null, playing: null, prevLive: null, zapList: null,
  series: null, cast: null,
};

// ---------- helpers ----------
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') n.style.cssText = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) n.append(k.nodeType ? k : document.createTextNode(String(k)));
  return n;
}
async function api(path, opts) {
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}
const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const xt = (action, params = {}) => api(`/api/xtream/${action}?${new URLSearchParams(params)}`);
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
// zoeken: leestekens negeren, alle woorden moeten voorkomen
const searchKey = (s) => ' ' + norm(s).replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
const matcher = (q) => { const words = searchKey(q).trim().split(' ').filter(Boolean); return (k) => words.every((w) => k.includes(w)); };
const fill = (n, ...kids) => n.replaceChildren(...kids.flat().filter((x) => x != null && x !== false));
const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
const fmtDur = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h} u ${m} min` : `${m} min`; };
const store = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
function img(src, cls) {
  if (!src) return el('div', { class: 'ph' }, '🎬');
  const i = el('img', { src, loading: 'lazy', referrerpolicy: 'no-referrer', alt: '', class: cls });
  i.addEventListener('error', () => i.replaceWith(el('div', { class: 'ph' }, '🎬')), { once: true });
  return i;
}
const yearOf = (it) => Number(it.year) || Number(String(it.releaseDate || it.release_date || '').slice(0, 4))
  || Number((String(it.name).match(/\((\d{4})\)/) || [])[1]) || 0;
const SORTS = {
  added: (a, b) => (Number(b.added || b.last_modified) || 0) - (Number(a.added || a.last_modified) || 0),
  rating: (a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0),
  year: (a, b) => yearOf(b) - yearOf(a),
  name: (a, b) => a.name.localeCompare(b.name, 'nl'),
};

// ---------- favorieten ----------
let favCache = null;
const favs = () => (favCache ??= store('iptv.favs', {}));
const isFav = (type, id) => !!favs()[`${type}:${id}`];
function toggleFav(type, item, btn) {
  const f = favs(); const id = item[TYPES[type].id]; const key = `${type}:${id}`;
  if (f[key]) delete f[key]; else { const { _n, ...clean } = item; f[key] = { type, ...clean, _added: Date.now() }; }
  save('iptv.favs', f); favCache = f;
  if (btn) btn.classList.toggle('on', !!f[key]);
  if (state.tab === 'fav') { renderCats(); render(); }
}
function starBtn(type, item) {
  return el('button', {
    class: 'star' + (isFav(type, item[TYPES[type].id]) ? ' on' : ''), title: 'Favoriet',
    onclick: (e) => { e.stopPropagation(); toggleFav(type, item, e.currentTarget); },
  }, '★');
}

// ---------- kijkgeschiedenis (verder kijken) ----------
let histCache = null;
const hist = () => (histCache ??= store('iptv.hist', {}));
const histOf = (kind, id) => hist()[`${kind}:${id}`];
const isWatched = (h) => h && h.dur > 0 && h.pos / h.dur > 0.92;
function updateHist(final) {
  const p = state.playing;
  if (!p || !(p.kind === 'movie' || p.kind === 'series') || !isFinite(video.duration) || !video.duration) return;
  const h = hist();
  const pos = final ? Math.floor(video.duration) : Math.floor(video.currentTime);
  if (pos < 5 && !h[`${p.kind}:${p.id}`]) return;
  h[`${p.kind}:${p.id}`] = { ...p.meta, kind: p.kind, id: p.id, ext: p.ext, title: p.title, pos, dur: Math.floor(video.duration), at: Date.now() };
  const keys = Object.keys(h).sort((a, b) => h[b].at - h[a].at);
  for (const k of keys.slice(400)) delete h[k];
  save('iptv.hist', h); histCache = h;
}
function progressBar(h) {
  if (!h || !h.dur) return null;
  return el('div', { class: 'bar' }, el('i', { style: `width:${Math.min(100, (h.pos / h.dur) * 100)}%` }));
}

// ---------- categorie-voorkeuren ----------
const catPrefs = (t) => store('iptv.cats.' + t, { hidden: [], pinned: [] });
const saveCatPrefs = (t, p) => save('iptv.cats.' + t, p);
function visibleItems(type) {
  const d = state.data[type]; if (!d) return [];
  const hidden = new Set(catPrefs(type).hidden.map(String));
  return hidden.size ? d.items.filter((x) => !hidden.has(String(x.category_id))) : d.items;
}

// ---------- pincode & login ----------
$('#pinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await post('/api/pin', { pin: new FormData(e.target).get('pin') }); e.target.reset(); boot(); }
  catch (err) { $('#pinError').textContent = err.message; }
});
let loginMode = 'xtream';
document.querySelectorAll('#loginForm .seg button').forEach((b) => b.addEventListener('click', () => {
  loginMode = b.dataset.mode;
  document.querySelectorAll('#loginForm .seg button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('[data-show]').forEach((d) => d.classList.toggle('hidden', d.dataset.show !== loginMode));
}));
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const body = loginMode === 'm3u' ? { type: 'm3u', url: f.get('url') }
    : { type: 'xtream', server: f.get('server'), username: f.get('username'), password: f.get('password') };
  $('#loginError').textContent = 'Bezig met inloggen…';
  try { await post('/api/login', body); e.target.reset(); $('#loginError').textContent = ''; boot(); }
  catch (err) { $('#loginError').textContent = err.message; }
});
$('#logout').addEventListener('click', async () => {
  if (!confirm('Uitloggen? De opgeslagen gegevens worden verwijderd.')) return;
  closePlayer();
  await post('/api/logout');
  state.data = {};
  boot();
});

// ---------- instellingen ----------
$('#settingsBtn').addEventListener('click', async () => {
  const s = await api('/api/settings');
  $('#lanOn').checked = s.lan; $('#lanPin').value = '';
  $('#lanPin').placeholder = s.hasPin ? 'pincode is ingesteld (leeg laten = houden)' : 'nieuwe pincode';
  $('#lanUrl').textContent = s.url; $('#settingsMsg').textContent = '';
  $('#settings').showModal();
});
$('#saveSettings').addEventListener('click', async () => {
  const body = { lan: $('#lanOn').checked };
  if ($('#lanPin').value.trim()) body.pin = $('#lanPin').value.trim();
  try {
    const s = await post('/api/settings', body);
    $('#settingsMsg').style.color = '#7ee787';
    $('#settingsMsg').textContent = s.lan ? `Aan. Open ${s.url} op je iPad of andere laptop.` : 'Delen op het thuisnetwerk staat uit.';
    $('#lanPin').value = '';
  } catch (err) { $('#settingsMsg').style.color = ''; $('#settingsMsg').textContent = err.message; }
});
$('#helpBtn').addEventListener('click', () => $('#help').showModal());

// ---------- navigatie ----------
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.query = e.target.value.trim(); state.guideN = GUIDE_PAGE; render(); }, 200);
});
$('#sort').addEventListener('change', (e) => { localStorage.setItem('iptv.sort.' + state.tab, e.target.value); render(); });
$('#catFilter').addEventListener('input', (e) => { state.catFilter = e.target.value; renderCats(); });
$('#catEdit').addEventListener('click', () => {
  state.catEdit = !state.catEdit;
  $('#catEdit').classList.toggle('active', state.catEdit);
  $('#catEditHint').classList.toggle('hidden', !state.catEdit);
  renderCats();
});
document.querySelectorAll('#viewToggle button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
function setView(v) {
  state.view = v; state.guideN = GUIDE_PAGE; localStorage.setItem('iptv.view', v);
  document.querySelectorAll('#viewToggle button').forEach((x) => x.classList.toggle('active', x.dataset.view === v));
  render();
}

async function setTab(tab) {
  state.tab = tab; state.cat = 'all'; state.guideN = GUIDE_PAGE;
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
  $('#detail').classList.add('hidden');
  $('#sort').classList.toggle('hidden', !(tab === 'vod' || tab === 'series'));
  $('#sort').value = localStorage.getItem('iptv.sort.' + tab) || '';
  $('#viewToggle').classList.toggle('hidden', tab !== 'live');
  setView(state.view);
  updateKeybar();
  if (tab !== 'fav') { try { await ensureData(tab); } catch { return; } }
  renderCats(); render();
}

const loading = {};
function ensureData(type) {
  if (state.data[type]) return Promise.resolve(state.data[type]);
  return (loading[type] ??= loadData(type).finally(() => { delete loading[type]; }));
}
async function loadData(type) {
  if (state.tab === type) { $('#status').textContent = `${TYPES[type].label} laden… (de eerste keer kan dit even duren)`; $('#list').replaceChildren(); $('#cats').replaceChildren(); }
  try {
    const [cats, items] = await Promise.all([xt(TYPES[type].cats), xt(TYPES[type].items)]);
    const list = Array.isArray(items) ? items : [];
    for (const it of list) it._n = searchKey(it.name);
    state.data[type] = { cats: Array.isArray(cats) ? cats : [], items: list };
    if (type === 'live') state.data.live.byNum = new Map(list.map((x) => [String(x.num), x]));
  } catch (err) {
    if (state.tab === type) $('#status').textContent = 'Laden mislukt: ' + err.message;
    throw err;
  }
  return state.data[type];
}

// ---------- categorieën ----------
function renderCats() {
  const box = $('#cats');
  if (state.tab === 'fav') {
    const f = Object.values(favs());
    const mk = (id, label, n) => el('div', { class: 'cat-row' }, el('button', {
      class: state.cat === id ? 'active' : '', onclick: () => { state.cat = id; renderCats(); render(); },
    }, el('span', {}, label), el('span', { class: 'n' }, n)));
    box.replaceChildren(mk('all', 'Alle favorieten', f.length),
      ...Object.keys(TYPES).map((t) => mk(t, TYPES[t].label, f.filter((x) => x.type === t).length)));
    return;
  }
  const d = state.data[state.tab];
  if (!d) return box.replaceChildren();
  const prefs = catPrefs(state.tab);
  const hidden = new Set(prefs.hidden.map(String)), pinned = prefs.pinned.map(String);
  const counts = {};
  for (const it of d.items) counts[it.category_id] = (counts[it.category_id] || 0) + 1;
  const byId = new Map(d.cats.map((c) => [String(c.category_id), c]));
  const ordered = [...pinned.map((id) => byId.get(id)).filter(Boolean), ...d.cats.filter((c) => !pinned.includes(String(c.category_id)))];
  const q = norm(state.catFilter);
  const visibleTotal = visibleItems(state.tab).length;

  const update = (fn) => { const p = catPrefs(state.tab); fn(p); saveCatPrefs(state.tab, p); renderCats(); render(); };
  const catRow = (c, label, depth) => {
    const id = String(c.category_id), isPinned = pinned.includes(id), isHidden = hidden.has(id);
    const main = el('button', {
      class: String(state.cat) === id ? 'active' : '', title: c.category_name,
      onclick: () => { state.cat = id; state.guideN = GUIDE_PAGE; $('#detail').classList.add('hidden'); renderCats(); render(); $('.main').scrollTop = 0; },
    }, el('span', {}, isPinned ? el('span', { class: 'pinmark' }, '📌') : null, label), el('span', { class: 'n' }, counts[c.category_id]));
    const tools = !state.catEdit ? [] : [
      el('button', { class: 'ico' + (isPinned ? ' on' : ''), title: 'Bovenaan vastzetten', onclick: () => update((p) => {
        p.pinned = isPinned ? p.pinned.filter((x) => String(x) !== id) : [...p.pinned, id];
      }) }, '📌'),
      isPinned ? el('button', { class: 'ico on', title: 'Omhoog', onclick: () => update((p) => {
        const i = p.pinned.map(String).indexOf(id); if (i > 0) [p.pinned[i - 1], p.pinned[i]] = [p.pinned[i], p.pinned[i - 1]];
      }) }, '▲') : null,
      el('button', { class: 'ico' + (isHidden ? '' : ' on'), title: isHidden ? 'Tonen' : 'Verbergen', onclick: () => update((p) => {
        p.hidden = isHidden ? p.hidden.filter((x) => String(x) !== id) : [...p.hidden, id];
      }) }, '👁'),
    ];
    return el('div', { class: `cat-row d${depth}` + (isHidden ? ' hidden-cat' : '') }, main, ...tools);
  };

  const shown = ordered
    .filter((c) => counts[c.category_id] && (state.catEdit || !hidden.has(String(c.category_id))))
    .filter((c) => !q || norm(c.category_name).includes(q));
  const pinnedCats = shown.filter((c) => pinned.includes(String(c.category_id)));

  // Boom: regio (EU, VIP, AR…) → land (NL, DE…) → categorie
  const tree = new Map();
  for (const c of shown.filter((x) => !pinned.includes(String(x.category_id)))) {
    const g = parseCat(c.category_name);
    if (!tree.has(g.l1)) tree.set(g.l1, { direct: [], subs: new Map() });
    const n1 = tree.get(g.l1);
    if (g.l2) { if (!n1.subs.has(g.l2)) n1.subs.set(g.l2, []); n1.subs.get(g.l2).push({ c, label: g.label }); }
    else n1.direct.push({ c, label: g.label });
  }
  const openSet = new Set(store('iptv.open.' + state.tab, []));
  const isOpen = (key) => !!q || openSet.has(key);
  const setOpen = (key, v) => { v ? openSet.add(key) : openSet.delete(key); save('iptv.open.' + state.tab, [...openSet]); };
  state.groupCats = new Map();
  const groupCount = (list) => list.reduce((n, x) => n + (hidden.has(String(x.c.category_id)) ? 0 : counts[x.c.category_id]), 0);
  const header = (key, label, list, depth) => {
    state.groupCats.set(key, new Set(list.filter((x) => !hidden.has(String(x.c.category_id))).map((x) => String(x.c.category_id))));
    const open = isOpen(key), selected = state.cat === 'g:' + key;
    return el('div', { class: `cat-row grp d${depth}` }, el('button', {
      class: selected ? 'active' : '', title: label,
      onclick: () => {
        if (open && selected) setOpen(key, false); else { setOpen(key, true); state.cat = 'g:' + key; state.guideN = GUIDE_PAGE; }
        $('#detail').classList.add('hidden'); renderCats(); render(); $('.main').scrollTop = 0;
      },
    }, el('span', {}, el('span', { class: 'chev' }, open ? '▾' : '▸'), label), el('span', { class: 'n' }, groupCount(list))));
  };
  const rows = [];
  if (pinnedCats.length) rows.push(el('div', { class: 'cat-sect' }, 'Vastgezet'), ...pinnedCats.map((c) => catRow(c, c.category_name, 0)));
  for (const [l1, n1] of tree) {
    const all = [...n1.direct, ...[...n1.subs.values()].flat()];
    if (all.length === 1) { rows.push(catRow(all[0].c, all[0].c.category_name, 0)); continue; }
    rows.push(header(l1, codeName(l1), all, 0));
    if (!isOpen(l1)) { for (const [l2, list] of n1.subs) state.groupCats.set(`${l1}/${l2}`, new Set(list.map((x) => String(x.c.category_id)))); continue; }
    for (const [l2, list] of n1.subs) {
      if (list.length === 1) { rows.push(catRow(list[0].c, `${l2} · ${list[0].label}`, 1)); continue; }
      const key = `${l1}/${l2}`;
      rows.push(header(key, codeName(l2), list, 1));
      if (isOpen(key)) rows.push(...list.map((x) => catRow(x.c, x.label, 2)));
    }
    rows.push(...n1.direct.map((x) => catRow(x.c, x.label, 1)));
  }
  const allRow = el('div', { class: 'cat-row' }, el('button', {
    class: state.cat === 'all' ? 'active' : '', onclick: () => { state.cat = 'all'; state.guideN = GUIDE_PAGE; renderCats(); render(); },
  }, el('span', {}, 'Alle'), el('span', { class: 'n' }, visibleTotal)));
  fill(box, allRow, rows);
}

// Categorienamen als "EU- NL ALGEMEEN", "VIP US- MOVIES", "NL| NETFLIX" opsplitsen in regio / land / rest
const CC = new Set('NL BE DE FR ES IT PT UK GB IE PL AT CH US CA AU NZ IN PK BD LK TR GR CY RO HU CZ SK SI HR RS BA ME AL ALB MK BG RU UA BY SE NO DK FI IS EE LV LT LU MT MX BR AR CO CL PE VE EC UY PY BO DO PR CU IL IR IQ SA AE QA KW BH OM JO LB SY EG MA DZ TN LY NG GH ZA KE ET JP KR CN HK TW PH TH VN ID MY SG KU AF CAR'.split(' '));
const NAMES = {
  EU: 'Europa', VIP: 'VIP (Amerika)', AR: 'Arabisch', AF: 'Afrika', AS: 'Azië', LA: 'Latijns-Amerika', MU: 'Multi-taal', EN: 'Engelstalig',
  NL: 'Nederland', BE: 'België', DE: 'Duitsland', FR: 'Frankrijk', ES: 'Spanje', IT: 'Italië', PT: 'Portugal', UK: 'Verenigd Koninkrijk',
  IE: 'Ierland', PL: 'Polen', AT: 'Oostenrijk', CH: 'Zwitserland', US: 'Verenigde Staten', CA: 'Canada', TR: 'Turkije', GR: 'Griekenland',
  RO: 'Roemenië', SE: 'Zweden', NO: 'Noorwegen', DK: 'Denemarken', FI: 'Finland', IN: 'India', PK: 'Pakistan', KU: 'Koerdisch',
  ALB: 'Albanië', CAR: 'Caraïben', MA: 'Marokko', HK: 'Hongkong', LU: 'Luxemburg', MT: 'Malta', XMAS: 'Kerst', '24/7': '24/7-kanalen', EX: 'Ex-Joegoslavië',
};
const codeName = (c) => NAMES[c] ? `${c} · ${NAMES[c]}` : c;
function parseCat(name) {
  const s = String(name).replace(/\s+/g, ' ').trim();
  const m = s.match(/^([^|\-]{1,14}?)\s*[|\-]\s*(.*)$/);
  if (!m) {
    const w = s.match(/^([A-Z]{2,3})\s+(.+)$/); // "VIP PPV LIVE EVENT", "HK NOW SPORTS"
    return w && (CC.has(w[1]) || NAMES[w[1]]) ? { l1: w[1], l2: null, label: w[2] } : { l1: 'Overig', l2: null, label: s };
  }
  let head = m[1].trim().toUpperCase().split(' ').filter(Boolean);
  let rest = m[2].trim();
  if (head.length > 1 && !NAMES[head[0]] && !CC.has(head[0]) && NAMES[head[1]]) head = head.slice(1); // "EST EU- ALB …"
  const l1 = head[0] || 'Overig';
  let l2 = head[1] && head[1] !== l1 ? head[1] : null;
  if (!l2) {
    const t = rest.match(/^([A-Z]{2,3})\b[\s\-|:]*(.*)$/);
    if (t && CC.has(t[1]) && t[1] !== l1 && t[2]) { l2 = t[1]; rest = t[2]; }
  }
  return { l1, l2, label: rest.replace(/^[|\-\s]+/, '').trim() || s };
}

// ---------- lijsten ----------
function currentItems() {
  const q = norm(state.query);
  let items;
  if (state.tab === 'fav') {
    items = Object.values(favs()).sort((a, b) => b._added - a._added);
    if (state.cat !== 'all') items = items.filter((x) => x.type === state.cat);
    if (q) { const m = matcher(q); items = items.filter((x) => m(searchKey(x.name))); }
    return items;
  }
  if (!state.data[state.tab]) return null;
  if (state.cat === 'all') items = visibleItems(state.tab);
  else if (String(state.cat).startsWith('g:')) {
    const set = (state.groupCats && state.groupCats.get(state.cat.slice(2))) || new Set();
    items = state.data[state.tab].items.filter((x) => set.has(String(x.category_id)));
  } else items = state.data[state.tab].items.filter((x) => String(x.category_id) === String(state.cat));
  if (q) { const m = matcher(q); items = items.filter((x) => m(x._n)); }
  const s = (state.tab === 'vod' || state.tab === 'series') && $('#sort').value;
  if (s && SORTS[s]) items = [...items].sort(SORTS[s]);
  return items;
}

function render() {
  const items = currentItems();
  if (!items) return;
  state.filtered = items; state.shown = 0;
  $('#list').replaceChildren();
  renderResume();
  const n = items.length.toLocaleString('nl-NL');
  $('#status').textContent = items.length
    ? `${n} ${state.tab === 'fav' ? 'favorieten' : 'items'}${state.query ? ` voor "${state.query}"` : ''}`
    : (state.tab === 'fav' ? 'Nog geen favorieten. Klik op ★ bij een kanaal, film of serie.' : 'Niets gevonden.');
  if (state.tab === 'live' && state.view === 'guide') return renderGuide();
  renderMore();
}

function renderMore() {
  if (state.tab === 'live' && state.view === 'guide') return;
  const next = state.filtered.slice(state.shown, state.shown + PAGE);
  if (!next.length) return;
  state.shown += next.length;
  const list = $('#list');
  for (const it of next) {
    const type = state.tab === 'fav' ? it.type : state.tab;
    containerFor(list, type).append(type === 'live' ? liveRow(it) : tile(type, it));
  }
}
function containerFor(list, type) {
  let c = list.querySelector(`[data-group="${type}"]`);
  if (!c) {
    if (state.tab === 'fav') list.append(el('h2', { class: 'sect' }, TYPES[type].label));
    c = el('div', { class: type === 'live' ? 'rows' : 'grid', 'data-group': type });
    list.append(c);
  }
  return c;
}

function liveRow(it) {
  const playing = state.playing && state.playing.kind === 'live' && String(state.playing.id) === String(it.stream_id);
  const row = el('div', {
    class: 'row' + (playing ? ' playing' : ''), 'data-id': it.stream_id,
    onclick: () => { state.zapList = state.tab === 'live' ? state.filtered : state.filtered.filter((x) => x.type === 'live'); playLive(it); },
  },
  el('span', { class: 'num' }, it.num || ''), img(it.stream_icon),
  el('div', { class: 'mid' }, el('span', { class: 'name', title: it.name }, it.name), el('div', { class: 'now' }), el('div', { class: 'prog hidden' }, el('i'))),
  Number(it.tv_archive) === 1 ? el('span', { class: 'badge', title: 'Terugkijken mogelijk' }, '⏪') : null,
  starBtn('live', it));
  if (it.epg_channel_id) { if (epgData.has(String(it.stream_id))) fillNow(row); else epgObserver.observe(row); }
  return row;
}

function tile(type, it) {
  const sub = [yearOf(it) || '', it.rating && Number(it.rating) ? `★ ${Number(it.rating).toFixed(1)}` : ''].filter(Boolean).join(' · ');
  const h = type === 'vod' ? histOf('movie', it.stream_id) : null;
  return el('div', { class: 'tile', title: it.name, onclick: () => (type === 'vod' ? openMovie(it) : openSeries(it)) },
    img(it[TYPES[type].img]), starBtn(type, it), isWatched(h) ? el('span', { class: 'done' }, '✓') : null,
    h && !isWatched(h) ? progressBar(h) : null,
    el('div', { class: 'cap' }, it.name, sub ? el('div', { class: 'sub' }, sub) : null));
}

new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting)) renderMore();
}, { root: $('.main'), rootMargin: '600px' }).observe($('#sentinel'));

// ---------- verder kijken ----------
function renderResume() {
  const box = $('#resume');
  const kind = state.tab === 'vod' ? 'movie' : state.tab === 'series' ? 'series' : null;
  if (!kind || state.cat !== 'all' || state.query) return box.classList.add('hidden');
  const seen = new Set();
  const items = Object.values(hist()).filter((h) => h.kind === kind && !isWatched(h) && h.pos > 30)
    .sort((a, b) => b.at - a.at)
    .filter((h) => { const k = h.seriesId || h.id; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 20);
  if (!items.length) return box.classList.add('hidden');
  box.classList.remove('hidden');
  box.replaceChildren(el('h2', { class: 'sect' }, 'Verder kijken'), el('div', { class: 'strip' }, items.map((h) =>
    el('div', { class: 'tile', title: h.title, onclick: () => resumeItem(h) },
      img(h.poster), progressBar(h),
      el('div', { class: 'cap' }, kind === 'series' ? h.seriesName : h.title,
        el('div', { class: 'sub' }, [kind === 'series' ? `S${h.season}E${h.epNum}` : '', `nog ${fmtDur(h.dur - h.pos)}`].filter(Boolean).join(' · ')))))));
}
function resumeItem(h) {
  if (h.kind === 'movie') return playMedia({ kind: 'movie', id: h.id, ext: h.ext, title: h.title, meta: { poster: h.poster } });
  openSeries({ series_id: h.seriesId, name: h.seriesName, cover: h.poster }, { play: h.id });
}

// ---------- EPG: nu op tv ----------
const epgData = new Map(); // id -> listings
const epgFull = new Set(); // ids waarvoor de gids (12 items) al is opgehaald
const epgPending = new Set();
let epgTimer;
const epgObserver = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { epgPending.add(e.target.dataset.id); epgObserver.unobserve(e.target); }
  clearTimeout(epgTimer); epgTimer = setTimeout(flushEpg, 250);
}, { root: $('.main'), rootMargin: '200px' });
async function fetchEpg(ids, limit = 3) {
  for (let i = 0; i < ids.length; i += 40) {
    const chunk = ids.slice(i, i + 40);
    try {
      const d = await api(`/api/epg?ids=${chunk.join(',')}&limit=${limit}`);
      for (const [id, list] of Object.entries(d)) { epgData.set(id, list || []); if (limit >= 12) epgFull.add(id); }
    } catch { chunk.forEach((id) => { epgData.set(id, []); if (limit >= 12) epgFull.add(id); }); }
  }
}
async function flushEpg() {
  const ids = [...epgPending]; epgPending.clear();
  if (!ids.length) return;
  await fetchEpg(ids);
  for (const id of ids) document.querySelectorAll(`.row[data-id="${id}"]`).forEach(fillNow);
}
function nowProg(id) {
  const t = Date.now() / 1000;
  const list = epgData.get(String(id)) || [];
  const i = list.findIndex((e) => e.start_timestamp <= t && e.stop_timestamp > t);
  return i < 0 ? { now: null, next: list.find((e) => e.start_timestamp > t) } : { now: list[i], next: list[i + 1] };
}
function fillNow(row) {
  const { now } = nowProg(row.dataset.id);
  const nowEl = row.querySelector('.now'), prog = row.querySelector('.prog');
  if (!nowEl) return;
  if (!now) { nowEl.textContent = ''; prog.classList.add('hidden'); return; }
  const t = Date.now() / 1000;
  nowEl.textContent = `${now.title}  ·  tot ${hhmm(now.stop_timestamp)}`;
  prog.classList.remove('hidden');
  prog.firstChild.style.width = `${Math.min(100, ((t - now.start_timestamp) / (now.stop_timestamp - now.start_timestamp)) * 100)}%`;
}
setInterval(() => { // voortgang bijwerken; afgelopen programma's opnieuw ophalen
  const t = Date.now() / 1000;
  document.querySelectorAll('.rows .row[data-id]').forEach((row) => {
    const list = epgData.get(row.dataset.id);
    if (list && list.length && !list.some((e) => e.stop_timestamp > t + 60)) { epgData.delete(row.dataset.id); epgObserver.observe(row); }
    else fillNow(row);
  });
}, 60000);

// ---------- gids ----------
async function renderGuide() {
  const chans = state.filtered.slice(0, state.guideN);
  const now = Date.now() / 1000;
  const ws = Math.floor(now / 1800) * 1800 - 1800, hours = 5, we = ws + hours * 3600;
  const width = hours * 60 * PX_MIN, x = (t) => ((t - ws) / 60) * PX_MIN;
  const list = $('#list');
  const missing = chans.filter((c) => c.epg_channel_id && !epgFull.has(String(c.stream_id))).map((c) => String(c.stream_id));
  if (missing.length) { $('#status').textContent += ' · gids laden…'; await fetchEpg(missing, 12); if (state.view !== 'guide' || state.tab !== 'live') return; render(); return; }
  const head = el('div', { class: 'g-row g-head' }, el('div', { class: 'g-ch' }, 'Kanaal'),
    el('div', { class: 'g-line', style: `width:${width}px` }, Array.from({ length: hours * 2 }, (_, i) =>
      el('span', { class: 'g-tick', style: `left:${i * 30 * PX_MIN + 4}px` }, hhmm(ws + i * 1800)))));
  const rows = chans.map((c) => {
    const progs = (epgData.get(String(c.stream_id)) || []).filter((e) => e.stop_timestamp > ws && e.start_timestamp < we);
    const play = () => { state.zapList = state.filtered; playLive(c); };
    return el('div', { class: 'g-row' },
      el('div', { class: 'g-ch', title: c.name, onclick: play }, img(c.stream_icon), el('span', {}, `${c.num ? c.num + ' ' : ''}${c.name}`)),
      el('div', { class: 'g-line', style: `width:${width}px` },
        progs.length ? progs.map((e) => {
          const l = Math.max(0, x(e.start_timestamp)), r = Math.min(width, x(e.stop_timestamp));
          return el('div', {
            class: 'g-prog' + (e.start_timestamp <= now && e.stop_timestamp > now ? ' now' : ''),
            style: `left:${l + 2}px;width:${Math.max(0, r - l - 4)}px`, title: `${hhmm(e.start_timestamp)}–${hhmm(e.stop_timestamp)} ${e.title}\n${e.description || ''}`,
            onclick: play,
          }, e.title, el('small', {}, `${hhmm(e.start_timestamp)}–${hhmm(e.stop_timestamp)}`));
        }) : el('div', { class: 'g-prog', style: `left:2px;width:${width - 4}px`, onclick: play }, el('small', {}, 'Geen gids-informatie'))));
  });
  const inner = el('div', { class: 'guide-inner' }, head, ...rows, el('div', { class: 'g-nowline', style: `left:${190 + x(now)}px` }));
  const box = el('div', { class: 'guide' }, inner);
  const more = state.filtered.length > state.guideN
    ? el('button', { class: 'more', onclick: () => { state.guideN += GUIDE_PAGE; render(); } }, `Meer kanalen (${(state.filtered.length - state.guideN).toLocaleString('nl-NL')} over)`) : null;
  list.replaceChildren(box, more || '');
  box.scrollLeft = Math.max(0, x(now) - 120);
}

// ---------- films ----------
async function openMovie(it) {
  const box = $('#detail');
  box.classList.remove('hidden');
  box.replaceChildren(el('div', { class: 'status' }, `${it.name} laden…`));
  $('.main').scrollTop = 0;
  let info = {};
  try { info = (await xt('get_vod_info', { vod_id: it.stream_id })).info || {}; } catch {}
  const h = histOf('movie', it.stream_id);
  const ext = it.container_extension || 'mp4';
  const poster = info.movie_image || info.cover_big || it.stream_icon;
  const meta = { poster };
  const start = (fromStart) => playMedia({ kind: 'movie', id: it.stream_id, ext, title: it.name, meta, fromStart });
  const backdrop = Array.isArray(info.backdrop_path) ? info.backdrop_path[0] : info.backdrop_path;
  const facts = [info.releasedate ? String(info.releasedate).slice(0, 4) : yearOf(it) || '', info.genre, info.duration,
    Number(info.rating || it.rating) ? `★ ${Number(info.rating || it.rating).toFixed(1)}` : ''].filter(Boolean).join(' · ');
  fill(box,
    backdrop ? el('div', { class: 'backdrop', style: `background-image:url("${encodeURI(backdrop)}")` }) : null,
    el('div', { class: 'head' }, img(poster),
      el('div', {},
        el('h3', {}, info.name || it.name),
        el('div', { class: 'facts' }, facts),
        info.director ? el('div', { class: 'facts' }, 'Regie: ' + info.director) : null,
        info.cast || info.actors ? el('div', { class: 'facts' }, 'Met: ' + (info.cast || info.actors)) : null,
        el('p', { class: 'plot' }, info.plot || info.description || ''),
        el('div', { class: 'btns' },
          h && !isWatched(h) && h.pos > 30
            ? [el('button', { class: 'primary', onclick: () => start(false) }, `▶ Verder kijken (nog ${fmtDur(h.dur - h.pos)})`), el('button', { onclick: () => start(true) }, 'Vanaf het begin')]
            : el('button', { class: 'primary', onclick: () => start(true) }, isWatched(h) ? '▶ Opnieuw kijken' : '▶ Afspelen'),
          info.youtube_trailer ? el('a', { href: `https://www.youtube.com/watch?v=${encodeURIComponent(info.youtube_trailer)}`, target: '_blank', rel: 'noopener' }, el('button', {}, '🎞 Trailer')) : null,
          starBtn('vod', it),
          el('button', { onclick: () => box.classList.add('hidden') }, 'Sluiten'),
          /mkv|avi/i.test(ext) ? el('span', { class: 'hint' }, `Bestand: ${ext}`) : null))));
}

// ---------- series ----------
async function openSeries(s, opts = {}) {
  const box = $('#detail');
  box.classList.remove('hidden');
  box.replaceChildren(el('div', { class: 'status' }, `${s.name} laden…`));
  $('.main').scrollTop = 0;
  let info;
  try { info = await xt('get_series_info', { series_id: s.series_id }); }
  catch (err) { box.replaceChildren(el('div', { class: 'player-msg' }, 'Laden mislukt: ' + err.message)); return; }
  const meta = info.info || {};
  let eps = info.episodes || {};
  if (Array.isArray(eps)) { const o = {}; eps.flat().forEach((e) => { (o[e.season] = o[e.season] || []).push(e); }); eps = o; }
  const seasons = Object.keys(eps).sort((a, b) => Number(a) - Number(b));
  for (const sn of seasons) eps[sn].sort((a, b) => Number(a.episode_num) - Number(b.episode_num));
  const name = meta.name || s.name, poster = meta.cover || s.cover;
  state.series = { id: String(s.series_id), name, poster, eps, seasons, item: s };

  const epsBox = el('div', { class: 'rows eps' });
  const seasonBtns = seasons.map((sn) => el('button', { onclick: () => showSeason(sn) }, `Seizoen ${sn}`));
  function showSeason(sn) {
    seasonBtns.forEach((b, i) => b.classList.toggle('active', seasons[i] === sn));
    epsBox.replaceChildren(...eps[sn].map((ep) => {
      const h = histOf('series', ep.id);
      return el('div', { class: 'row', 'data-ep': ep.id, onclick: () => playEpisode(ep, sn) },
        el('span', { class: 'check' }, isWatched(h) ? '✓' : ''),
        el('span', { class: 'num' }, `E${ep.episode_num}`),
        el('span', { class: 'name' }, epTitle(ep)),
        h && !isWatched(h) ? progressBar(h) : null,
        el('span', { class: 'sub' }, (ep.info && ep.info.duration) || ''));
    }));
  }
  // welk seizoen openen: dat van de laatst bekeken aflevering
  const last = Object.values(hist()).filter((h) => h.kind === 'series' && String(h.seriesId) === String(s.series_id)).sort((a, b) => b.at - a.at)[0];
  const backdrop = Array.isArray(meta.backdrop_path) ? meta.backdrop_path[0] : null;
  fill(box,
    backdrop ? el('div', { class: 'backdrop', style: `background-image:url("${encodeURI(backdrop)}")` }) : null,
    el('div', { class: 'head' }, poster ? img(poster) : null,
      el('div', {},
        el('h3', {}, name),
        el('div', { class: 'facts' }, [meta.genre, (meta.releaseDate || meta.releasedate || '').slice(0, 4), Number(meta.rating) ? `★ ${Number(meta.rating).toFixed(1)}` : ''].filter(Boolean).join(' · ')),
        meta.cast ? el('div', { class: 'facts' }, 'Met: ' + meta.cast) : null,
        el('p', { class: 'plot' }, meta.plot || ''),
        el('div', { class: 'btns' },
          last ? el('button', { class: 'primary', onclick: () => continueSeries(last) }, isWatched(last) ? '▶ Volgende aflevering' : `▶ Verder: S${last.season}E${last.epNum}`) : null,
          meta.youtube_trailer ? el('a', { href: `https://www.youtube.com/watch?v=${encodeURIComponent(meta.youtube_trailer)}`, target: '_blank', rel: 'noopener' }, el('button', {}, '🎞 Trailer')) : null,
          starBtn('series', s), el('button', { onclick: () => box.classList.add('hidden') }, 'Sluiten')))),
    seasons.length ? el('div', { class: 'seasons' }, seasonBtns) : el('p', { class: 'status' }, 'Geen afleveringen gevonden.'),
    epsBox);
  if (seasons.length) showSeason(last && eps[last.season] ? String(last.season) : seasons[0]);
  if (opts.play) { const f = findEp(opts.play); if (f) playEpisode(f.ep, f.season); }
}
// afleveringstitels bevatten vaak de serienaam + SxxEyy; die halen we eraf
const epTitle = (ep) => { const t = String(ep.title || '').replace(/^.*?S\d+\s*E\d+\s*[-–:]?\s*/i, '').trim(); return t || `Aflevering ${ep.episode_num}`; };
function findEp(id) {
  const s = state.series; if (!s) return null;
  for (const sn of s.seasons) { const i = s.eps[sn].findIndex((e) => String(e.id) === String(id)); if (i >= 0) return { ep: s.eps[sn][i], season: sn, index: i }; }
  return null;
}
function nextEp(id) {
  const s = state.series, f = findEp(id); if (!f) return null;
  if (s.eps[f.season][f.index + 1]) return { ep: s.eps[f.season][f.index + 1], season: f.season };
  const si = s.seasons.indexOf(f.season);
  const ns = s.seasons[si + 1];
  return ns && s.eps[ns][0] ? { ep: s.eps[ns][0], season: ns } : null;
}
function continueSeries(h) {
  if (!isWatched(h)) { const f = findEp(h.id); if (f) return playEpisode(f.ep, f.season); }
  const n = nextEp(h.id); if (n) playEpisode(n.ep, n.season);
}
function playEpisode(ep, season) {
  const s = state.series;
  playMedia({
    kind: 'series', id: ep.id, ext: ep.container_extension || 'mp4',
    title: `${s.name.replace(/^[A-Z]{2,3}\s*\|\s*/, '')} · S${season}E${ep.episode_num} ${epTitle(ep)}`,
    meta: { poster: s.poster, seriesId: s.id, seriesName: s.name, season, epNum: ep.episode_num },
  });
}

// ---------- speler ----------
const video = $('#video');

function stopPlayer() {
  if (state.playing && (state.playing.kind === 'movie' || state.playing.kind === 'series')) updateHist();
  clearNextUp();
  if (state.player) { try { state.player.destroy(); } catch {} state.player = null; }
  video.pause(); video.removeAttribute('src'); video.load();
  $('#playerMsg').textContent = ''; $('#epg').replaceChildren(); $('#archive').classList.add('hidden');
}
function closePlayer() {
  stopPlayer(); state.playing = null;
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  $('#playerWrap').classList.add('hidden'); markPlaying();
}
$('#closePlayer').addEventListener('click', closePlayer);
$('#copyUrl').addEventListener('click', async () => {
  if (!state.playing) return;
  const p = state.playing.kind === 'live' ? `/play/live/${state.playing.id}.ts` : state.playing.path;
  await navigator.clipboard.writeText(location.origin + p);
  $('#copyUrl').textContent = 'Gekopieerd ✓'; setTimeout(() => ($('#copyUrl').textContent = 'Kopieer URL'), 1500);
});
$('#pipBtn').addEventListener('click', togglePip);
function togglePip() {
  if (document.pictureInPictureElement) return document.exitPictureInPicture().catch(() => {});
  if (video.readyState >= 1) video.requestPictureInPicture().catch((e) => { $('#playerMsg').textContent = 'Beeld-in-beeld lukt niet: ' + e.message; });
}

function markPlaying() {
  setTimeout(updateKeybar, 0);
  document.querySelectorAll('.row.playing').forEach((r) => r.classList.remove('playing'));
  if (state.playing && state.playing.kind === 'live') document.querySelectorAll(`.row[data-id="${state.playing.id}"]`).forEach((r) => r.classList.add('playing'));
}
function showPlayer(title) {
  $('#playerWrap').classList.remove('hidden');
  $('#nowTitle').textContent = title;
  $('.main').scrollTop = 0;
}

function playTs(url, live = true) {
  if (window.mpegts && mpegts.getFeatureList().mseLivePlayback) {
    const p = mpegts.createPlayer({ type: 'mpegts', isLive: live, url }, { enableStashBuffer: true, liveBufferLatencyChasing: false });
    p.on(mpegts.Events.ERROR, (type, detail) => { $('#playerMsg').textContent = `Afspelen mislukt (${type}: ${detail}).`; });
    p.attachMediaElement(video); p.load(); p.play();
    state.player = p;
  } else { video.src = url; video.play().catch(() => {}); }
}

function playLive(it) {
  const id = String(it.stream_id);
  if (state.playing && state.playing.kind === 'live' && state.playing.id !== id) state.prevLive = state.playing.item;
  state.playing = { kind: 'live', id, item: it, title: it.name };
  if (state.cast) return castCurrent();
  stopPlayer();
  showPlayer(`${it.num ? it.num + ' · ' : ''}${it.name}`); markPlaying();
  $('#archiveBtn').classList.toggle('hidden', Number(it.tv_archive) !== 1);
  const formats = (state.status.info && state.status.info.allowed_output_formats) || ['m3u8', 'ts'];
  const hlsUrl = `/play/live/${id}.m3u8`, tsUrl = `/play/live/${id}.ts`;
  const fallback = () => { if (state.player) { try { state.player.destroy(); } catch {} state.player = null; } playTs(tsUrl); };
  if (formats.includes('m3u8') && (isSafari || !(window.Hls && Hls.isSupported())) && video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = hlsUrl; video.play().catch(() => {});
  } else if (formats.includes('m3u8') && window.Hls && Hls.isSupported()) {
    const h = new Hls({ lowLatencyMode: false, manifestLoadingMaxRetry: 1 });
    h.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) { console.warn('HLS faalt, terugval op TS', d); fallback(); } });
    h.loadSource(hlsUrl); h.attachMedia(video);
    h.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
    state.player = h;
  } else playTs(tsUrl);
  showLiveEpg(id);
}

async function showLiveEpg(id) {
  if (!epgData.has(id) || !nowProg(id).now) await fetchEpg([id], 4);
  if (!state.playing || state.playing.id !== id) return;
  const t = Date.now() / 1000;
  const list = (epgData.get(id) || []).filter((e) => e.stop_timestamp > t).slice(0, 3);
  $('#epg').replaceChildren(...list.map((e, i) => el('div', {},
    el('b', {}, `${hhmm(e.start_timestamp)}–${hhmm(e.stop_timestamp)} `), i === 0 ? 'Nu: ' : '', e.title,
    i === 0 && e.description ? el('div', { class: 'hint' }, e.description) : null)));
}

// terugkijken
$('#archiveBtn').addEventListener('click', async () => {
  const p = state.playing; if (!p || p.kind !== 'live') return;
  const box = $('#archive');
  if (!box.classList.contains('hidden')) return box.classList.add('hidden');
  box.classList.remove('hidden');
  box.replaceChildren(el('div', { class: 'status' }, 'Uitzendingen laden…'));
  try {
    const list = await api(`/api/epg/archive?stream_id=${p.id}`);
    if (!list.length) return box.replaceChildren(el('div', { class: 'status' }, 'Geen terug te kijken uitzendingen gevonden.'));
    const kids = []; let day = '';
    for (const e of list) {
      const d = new Date(e.start_timestamp * 1000).toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' });
      if (d !== day) { day = d; kids.push(el('h4', {}, d)); }
      kids.push(el('div', { class: 'row', onclick: () => playTimeshift(p.item, e) },
        el('span', { class: 'num' }, hhmm(e.start_timestamp)), el('span', { class: 'name', title: e.description || '' }, e.title),
        el('span', { class: 'sub' }, fmtDur(e.stop_timestamp - e.start_timestamp))));
    }
    box.replaceChildren(...kids);
  } catch (err) { box.replaceChildren(el('div', { class: 'player-msg' }, 'Laden mislukt: ' + err.message)); }
});
function playTimeshift(ch, e) {
  // start = servertijd "YYYY-MM-DD HH:MM:SS" → "YYYY-MM-DD:HH-MM"
  const m = String(e.start).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) { $('#playerMsg').textContent = 'Onbekend tijdformaat voor deze uitzending.'; return; }
  const dur = Math.ceil((e.stop_timestamp - e.start_timestamp) / 60);
  const path = `/play/timeshift/${ch.stream_id}.ts?start=${m[1]}:${m[2]}-${m[3]}&dur=${dur}`;
  state.playing = { kind: 'timeshift', id: String(ch.stream_id), item: ch, path, title: `${ch.name} · ${e.title} (${hhmm(e.start_timestamp)})` };
  if (state.cast) return castCurrent();
  stopPlayer(); showPlayer(state.playing.title); markPlaying();
  playTs(path, false);
}

function playMedia({ kind, id, ext, title, meta = {}, fromStart = false }) {
  const path = `/play/${kind}/${id}.${ext}`;
  if (state.playing) stopPlayer();
  state.playing = { kind, id: String(id), ext, path, title, meta };
  if (state.cast) return castCurrent();
  showPlayer(title); markPlaying();
  $('#archiveBtn').classList.add('hidden');
  video.src = path;
  const h = histOf(kind, id);
  const pos = !fromStart && h && !isWatched(h) ? h.pos : 0;
  video.addEventListener('loadedmetadata', () => { if (pos > 0 && pos < video.duration - 30) video.currentTime = pos; }, { once: true });
  video.play().catch(() => {});
}

setInterval(() => { if (!video.paused && state.playing) updateHist(); }, 10000);
video.addEventListener('pause', () => updateHist());
video.addEventListener('error', () => {
  if (!state.playing || state.player) return;
  const ext = (state.playing.path || '').split('.').pop();
  $('#playerMsg').textContent = `Deze browser kan dit bestand niet afspelen (${ext}).` +
    (/mkv|avi/i.test(ext) ? ' MKV/AVI werkt het best in Chrome, of kopieer de URL en open hem in VLC.' : '');
});

// volgende aflevering automatisch
let nextUpTimer = null;
function clearNextUp() { clearInterval(nextUpTimer); nextUpTimer = null; $('#nextUp').classList.add('hidden'); }
video.addEventListener('ended', () => {
  const p = state.playing; if (!p) return;
  if (p.kind === 'movie' || p.kind === 'series') updateHist(true);
  if (p.kind !== 'series' || !state.series || String(p.meta.seriesId) !== state.series.id) return;
  const n = nextEp(p.id); if (!n) return;
  let left = 8;
  const box = $('#nextUp');
  const draw = () => box.replaceChildren(el('span', {}, `Volgende: S${n.season}E${n.ep.episode_num} ${epTitle(n.ep)} over ${left} s`),
    el('button', { class: 'primary', onclick: () => { clearNextUp(); playEpisode(n.ep, n.season); } }, 'Nu'),
    el('button', { onclick: clearNextUp }, 'Annuleren'));
  draw(); box.classList.remove('hidden');
  nextUpTimer = setInterval(() => { left--; if (left <= 0) { clearNextUp(); playEpisode(n.ep, n.season); } else draw(); }, 1000);
});

// ---------- toetsenbord ----------
let zapBuf = '', zapTimer;
function zap(dir) {
  const p = state.playing; if (!p || p.kind !== 'live') return;
  const list = (state.zapList && state.zapList.length ? state.zapList : visibleItems('live')).filter((x) => !x.type || x.type === 'live');
  if (!list.length) return;
  const i = list.findIndex((x) => String(x.stream_id) === p.id);
  playLive(list[(i + dir + list.length) % list.length]);
}
async function zapToNumber(n) {
  const d = await ensureData('live').catch(() => null);
  const ch = d && d.byNum.get(String(n));
  if (ch) { state.zapList = visibleItems('live'); playLive(ch); }
  else { $('#zapNum').textContent = `${n} ?`; setTimeout(() => $('#zapNum').classList.add('hidden'), 900); return; }
  $('#zapNum').classList.add('hidden');
}
document.addEventListener('keydown', (e) => {
  const tag = document.activeElement.tagName;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) { if (e.key === 'Escape') document.activeElement.blur(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]')) return;
  const p = state.playing, live = p && p.kind === 'live', vidFocus = document.activeElement === video;
  const k = e.key;
  if (k === '/') { e.preventDefault(); $('#search').focus(); return; }
  if (/^[0-9]$/.test(k) && (live || state.tab === 'live')) {
    zapBuf += k; clearTimeout(zapTimer);
    $('#zapNum').textContent = zapBuf; $('#zapNum').classList.remove('hidden');
    if (!p || $('#playerWrap').classList.contains('hidden')) { $('#playerWrap').classList.remove('hidden'); }
    zapTimer = setTimeout(() => { const n = zapBuf; zapBuf = ''; zapToNumber(n); }, 1300);
    return;
  }
  if (k === 'g' && state.tab === 'live') return setView(state.view === 'guide' ? 'list' : 'guide');
  if (!p) return;
  switch (k) {
    case 'ArrowUp': if (live) { e.preventDefault(); zap(+1); } break;
    case 'ArrowDown': if (live) { e.preventDefault(); zap(-1); } break;
    case 'Backspace': if (live && state.prevLive) { e.preventDefault(); playLive(state.prevLive); } break;
    case 'ArrowLeft': if (!live && !vidFocus) { e.preventDefault(); video.currentTime = Math.max(0, video.currentTime - 10); } break;
    case 'ArrowRight': if (!live && !vidFocus) { e.preventDefault(); video.currentTime += 10; } break;
    case ' ': if (!vidFocus) { e.preventDefault(); video.paused ? video.play() : video.pause(); } break;
    case 'f': case 'F': {
      if (document.fullscreenElement) document.exitFullscreen(); else $('.video-box').requestFullscreen().catch(() => {});
      break;
    }
    case 'm': case 'M': video.muted = !video.muted; break;
    case 'p': case 'P': togglePip(); break;
    case 'Escape': if (!document.fullscreenElement) closePlayer(); break;
  }
});

// ---------- sneltoetsen zichtbaar ----------
const KEYS = {
  live: [['↑ ↓', 'zappen'], ['0–9', 'kanaalnummer'], ['⌫', 'vorig kanaal'], ['spatie', 'pauze'], ['F', 'volledig scherm'], ['M', 'geluid'], ['P', 'beeld-in-beeld'], ['G', 'gids'], ['Esc', 'sluiten']],
  media: [['← →', '10 s terug/vooruit'], ['spatie', 'pauze'], ['F', 'volledig scherm'], ['M', 'geluid'], ['P', 'beeld-in-beeld'], ['Esc', 'sluiten']],
  cast: [['↑ ↓', 'zappen op de tv'], ['0–9', 'kanaalnummer'], ['⌫', 'vorig kanaal']],
  idleLive: [['/', 'zoeken'], ['0–9', 'kanaal kiezen'], ['G', 'lijst / gids']],
  idle: [['/', 'zoeken']],
};
const ALL_KEYS = [
  ['Live', KEYS.live], ['Films en series', KEYS.media],
  ['Overal', [['/', 'zoeken'], ['G', 'lijst / gids (live)'], ['⌘ ingedrukt', 'dit overzicht']]],
];
const keyChips = (list) => list.map(([k, t]) => el('span', { class: 'kchip' }, el('kbd', {}, k), t));
function updateKeybar() {
  const bar = $('#keybar'); if (!bar) return;
  const p = state.playing;
  const ctx = state.cast && p ? (p.kind === 'live' ? 'cast' : 'idle')
    : p && !$('#playerWrap').classList.contains('hidden') ? (p.kind === 'live' ? 'live' : 'media')
      : state.tab === 'live' ? 'idleLive' : 'idle';
  fill(bar, keyChips(KEYS[ctx]), el('span', { class: 'spacer' }), el('span', { class: 'khint' }, 'Houd ⌘ ingedrukt voor alle sneltoetsen'));
}
// ⌘ ingedrukt houden → overzicht (zolang je hem vasthoudt)
let cmdTimer = null;
function showKeyOverlay(v) {
  const o = $('#keyOverlay');
  if (v) fill(o, el('div', { class: 'card' }, el('h2', {}, 'Sneltoetsen'),
    ALL_KEYS.map(([title, list]) => el('div', {}, el('h4', {}, title), el('div', { class: 'kgrid' }, keyChips(list))))));
  o.classList.toggle('hidden', !v);
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Meta') { clearTimeout(cmdTimer); cmdTimer = setTimeout(() => showKeyOverlay(true), 450); }
  else if (e.metaKey) { clearTimeout(cmdTimer); showKeyOverlay(false); } // ⌘+toets (bijv. ⌘R): geen overzicht
});
document.addEventListener('keyup', (e) => { if (e.key === 'Meta') { clearTimeout(cmdTimer); showKeyOverlay(false); } });
window.addEventListener('blur', () => { clearTimeout(cmdTimer); showKeyOverlay(false); });

// ---------- casten ----------
const castState = { ready: false, ctx: null, ctrl: null, dlnaPaused: false };
window.initCast = () => {
  try {
    const ctx = cast.framework.CastContext.getInstance();
    ctx.setOptions({ receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID, autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED });
    ctx.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, (ev) => {
      if (ev.sessionState === cast.framework.SessionState.SESSION_ENDED && state.cast && state.cast.type === 'chromecast') endCastUi();
    });
    const player = new cast.framework.RemotePlayer();
    castState.ctrl = new cast.framework.RemotePlayerController(player);
    castState.ctx = ctx; castState.ready = true;
  } catch (e) { console.warn('Cast niet beschikbaar', e); }
};
function castUrl(path) {
  const c = state.status.cast;
  return `${c.base}${path}${path.includes('?') ? '&' : '?'}k=${c.key}`;
}
function castPath(p, target) {
  if (p.kind === 'live') return target === 'chromecast' ? `/play/live/${p.id}.m3u8` : `/play/live/${p.id}.ts`;
  return p.path;
}

$('#castBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleCastMenu(); });
document.addEventListener('click', (e) => { if (!e.target.closest('.dropdown')) $('#castMenu').classList.add('hidden'); });
async function toggleCastMenu() {
  const m = $('#castMenu');
  if (!m.classList.contains('hidden')) return m.classList.add('hidden');
  m.classList.remove('hidden');
  const p = state.playing;
  const dlnaBox = el('div', { class: 'menu-col' }, el('button', { disabled: true }, 'Tv’s zoeken…'));
  const airplay = isSafari && window.WebKitPlaybackTargetAvailabilityEvent
    ? el('button', { onclick: () => { m.classList.add('hidden'); video.webkitShowPlaybackTargetPicker(); } }, '🍏 AirPlay-apparaat kiezen')
    : state.status.local
      ? el('button', { onclick: () => openInSafari() }, '🍏 Openen in Safari voor AirPlay')
      : el('button', { disabled: true }, 'AirPlay: open de player in Safari');
  fill(m,
    el('div', { class: 'sect' }, 'Chromecast'),
    castState.ready ? el('button', { onclick: () => startCast('chromecast') }, '📺 Chromecast kiezen…') : el('button', { disabled: true }, 'Alleen in Chrome beschikbaar'),
    el('div', { class: 'sect' }, 'Tv (DLNA)'), dlnaBox,
    el('div', { class: 'sect' }, 'AirPlay (Apple TV)'), airplay,
    state.cast ? el('button', { onclick: () => { m.classList.add('hidden'); stopCast(); } }, '⏹ Stoppen met casten') : null);
  if (!p) return;
  try {
    const devs = await api('/api/dlna/devices');
    const tvs = devs.filter((d) => !d.audioOnly), speakers = devs.filter((d) => d.audioOnly);
    fill(dlnaBox,
      tvs.map((d) => el('button', { title: `${d.manufacturer} ${d.model}`, onclick: () => startCast('dlna', d) }, `📺 ${d.name}`)),
      tvs.length ? null : el('button', { disabled: true }, 'Geen tv gevonden. Staat de tv aan?'),
      speakers.length ? el('button', { disabled: true, title: speakers.map((d) => d.name).join(', ') }, `🔈 ${speakers.length} speaker(s) gevonden: alleen geluid, geen beeld`) : null);
  } catch (err) { dlnaBox.replaceChildren(el('button', { disabled: true }, 'Zoeken mislukt: ' + err.message)); }
}
async function openInSafari() {
  const p = state.playing; if (!p) return;
  const hash = p.kind === 'live' ? `play=live:${p.id}` : p.kind === 'timeshift' ? null : `play=${p.kind}:${p.id}.${p.ext}`;
  if (!hash) { $('#playerMsg').textContent = 'Terugkijken kan niet via Safari; kies Chromecast of een tv.'; return; }
  closePlayer();
  await post('/api/open-safari', { hash });
  $('#castMenu').classList.add('hidden');
}
async function startCast(type, dev) {
  $('#castMenu').classList.add('hidden');
  if (type === 'chromecast') {
    try { if (!castState.ctx.getCurrentSession()) await castState.ctx.requestSession(); }
    catch { return; } // gebruiker annuleerde
    const s = castState.ctx.getCurrentSession();
    state.cast = { type, name: s.getCastDevice().friendlyName };
  } else state.cast = { type, name: dev.name, location: dev.location };
  castCurrent();
}
async function castCurrent() {
  const p = state.playing, c = state.cast; if (!p || !c) return;
  stopPlayer(); // abonnement: meestal maar 1 stream tegelijk
  $('#playerWrap').classList.add('hidden'); markPlaying();
  $('#castBar').classList.remove('hidden');
  $('#castText').textContent = `📡 ${c.name}: ${p.title} laden…`;
  try {
    if (c.type === 'chromecast') {
      const url = castUrl(castPath(p, 'chromecast'));
      const live = p.kind === 'live' || p.kind === 'timeshift';
      const ct = p.kind === 'live' ? 'application/x-mpegURL' : p.kind === 'timeshift' ? 'video/mp2t' : /mkv/i.test(p.ext) ? 'video/x-matroska' : 'video/mp4';
      const mi = new chrome.cast.media.MediaInfo(url, ct);
      mi.streamType = live ? chrome.cast.media.StreamType.LIVE : chrome.cast.media.StreamType.BUFFERED;
      if (p.kind === 'live') { mi.hlsSegmentFormat = chrome.cast.media.HlsSegmentFormat.TS; mi.hlsVideoSegmentFormat = chrome.cast.media.HlsVideoSegmentFormat.MPEG2_TS; }
      mi.metadata = new chrome.cast.media.GenericMediaMetadata(); mi.metadata.title = p.title;
      const req = new chrome.cast.media.LoadRequest(mi);
      const h = histOf(p.kind, p.id);
      if (!live && h && !isWatched(h)) req.currentTime = h.pos;
      await castState.ctx.getCurrentSession().loadMedia(req);
    } else {
      await post('/api/dlna/play', { location: c.location, path: castPath(p, 'dlna'), title: p.title });
      castState.dlnaPaused = false;
    }
    $('#castText').textContent = `📡 Speelt op ${c.name}: ${p.title}` + (p.kind === 'live' ? '  (↑/↓ om te zappen)' : '');
  } catch (err) {
    $('#castText').textContent = `📡 ${c.name}: afspelen mislukt (${err.message || err.code || err}).`;
  }
}
async function stopCast() {
  const c = state.cast; if (!c) return;
  try {
    if (c.type === 'chromecast') castState.ctx.endCurrentSession(true);
    else await post('/api/dlna/control', { location: c.location, action: 'stop' });
  } catch {}
  endCastUi();
}
function endCastUi() { state.cast = null; $('#castBar').classList.add('hidden'); updateKeybar(); }
$('#castStop').addEventListener('click', stopCast);
$('#castPause').addEventListener('click', async () => {
  const c = state.cast; if (!c) return;
  if (c.type === 'chromecast') castState.ctrl && castState.ctrl.playOrPause();
  else { castState.dlnaPaused = !castState.dlnaPaused; await post('/api/dlna/control', { location: c.location, action: castState.dlnaPaused ? 'pause' : 'play' }).catch(() => {}); }
});

// ---------- deeplink (#play=live:123 / movie:123.mkv / series:456.mp4) ----------
async function handleDeepLink() {
  const m = location.hash.match(/^#play=(live|movie|series):([\w-]+?)(?:\.(\w{2,5}))?$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname);
  const [, kind, id, ext] = m;
  if (kind === 'live') {
    const d = await ensureData('live').catch(() => null);
    const ch = d && d.items.find((x) => String(x.stream_id) === id);
    if (ch) playLive(ch);
  } else playMedia({ kind, id, ext: ext || 'mp4', title: kind === 'movie' ? 'Film' : 'Aflevering' });
  if (isSafari) $('#playerMsg').textContent = 'Klik op het AirPlay-icoon in de speler (of op 📡 Casten) om naar je Apple TV te sturen.';
}

// ---------- start ----------
async function boot() {
  state.status = await api('/api/status');
  const s = state.status;
  $('#pinScreen').classList.toggle('hidden', !s.needPin);
  $('#login').classList.toggle('hidden', !!s.needPin || s.loggedIn);
  $('#app').classList.toggle('hidden', !s.loggedIn);
  if (s.needPin) return;
  if (!s.loggedIn && !s.local) { $('#loginError').textContent = 'Log eerst in op de Mac.'; return; }
  if (!s.loggedIn) return;
  document.body.classList.toggle('remote', !s.local);
  const i = s.info;
  const exp = i && i.exp_date ? new Date(Number(i.exp_date) * 1000).toLocaleDateString('nl-NL') : null;
  $('#acctInfo').textContent = [s.server.replace(/^https?:\/\//, ''), exp && `geldig tot ${exp}`].filter(Boolean).join(' · ');
  await setTab('live').catch(() => {});
  handleDeepLink();
  // achtergrond: films en series alvast laden (snellere tabwissel)
  setTimeout(() => { ensureData('vod').catch(() => {}); ensureData('series').catch(() => {}); }, 1500);
}
boot();
