#!/usr/bin/env node
'use strict';
/*
 * IPTV-player: kleine lokale server.
 * - serveert de frontend (public/)
 * - praat met de Xtream Codes API (player_api.php) of een M3U-lijst
 * - proxyt streams (tegen CORS) zodat de browser ze met hls.js / mpegts.js kan afspelen
 * - optioneel: delen op het thuisnetwerk (met pincode) en casten (Chromecast, DLNA, AirPlay via Safari)
 * Inloggegevens staan alleen in config.json (gitignored, rechten 600), nooit in de code.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const dgram = require('dgram');
const { Readable } = require('stream');
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT) || 8765;
const HOST = process.env.HOST || '0.0.0.0'; // niet-lokale verzoeken worden hieronder afgeschermd
const ROOT = __dirname;
const CONFIG = process.env.IPTV_CONFIG || path.join(ROOT, 'config.json');
const SETTINGS = process.env.IPTV_SETTINGS || path.join(path.dirname(CONFIG), 'settings.json');
const CACHE_DIR = path.join(path.dirname(CONFIG), '.cache');
const PUBLIC = path.join(ROOT, 'public');
const UA = process.env.IPTV_UA || 'IPTVSmartersPlayer';
const MEM_TTL = 15 * 60 * 1000;
const SESSION_MS = 90 * 24 * 3600 * 1000; // sessie op een ander apparaat: 90 dagen
const DISK_STALE = 6 * 60 * 60 * 1000;

const VENDOR = {
  '/vendor/hls.min.js': path.join(ROOT, 'node_modules/hls.js/dist/hls.min.js'),
  '/vendor/mpegts.js': path.join(ROOT, 'node_modules/mpegts.js/dist/mpegts.js'),
};
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json',
};

// ---------- config & instellingen ----------
let cfg = readJson(CONFIG);
let settings = { lan: false, pin: '', castKey: '', sessions: [], ...(readJson(SETTINGS) || {}) };
if (!settings.castKey) { settings.castKey = crypto.randomBytes(16).toString('hex'); saveSettings(); }
if (!settings.proxySecret) { settings.proxySecret = crypto.randomBytes(32).toString('hex'); saveSettings(); }
settings.sessions = (settings.sessions || []).filter((x) => x && typeof x === 'object' && Date.now() - x.at < SESSION_MS);
let m3uCache = null;
const mem = new Map();

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function writePrivate(f, data) { fs.writeFileSync(f, JSON.stringify(data, null, 2), { mode: 0o600 }); fs.chmodSync(f, 0o600); }
function saveSettings() { writePrivate(SETTINGS, settings); }
function saveConfig(c) { writePrivate(CONFIG, c); cfg = c; mem.clear(); m3uCache = null; }
function clearConfig() {
  try { fs.unlinkSync(CONFIG); } catch {}
  try { fs.rmSync(CACHE_DIR, { recursive: true, force: true }); } catch {}
  cfg = null; mem.clear(); m3uCache = null;
}
function normServer(s) {
  s = String(s || '').trim();
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return new URL(s).origin;
}
function lanIp() {
  const nets = os.networkInterfaces();
  const order = ['en0', 'en1', ...Object.keys(nets)];
  for (const n of order) for (const a of nets[n] || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return '127.0.0.1';
}

// ---------- toegang ----------
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function cookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
const hasSession = (req) => {
  const s = cookie(req, 'iptv_s');
  return !!s && settings.sessions.some((x) => x.id === s && Date.now() - x.at < SESSION_MS);
};
const safeEqual = (a, b) => {
  const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
// Pincode: na elke 5 foute pogingen een blokkade die steeds verdubbelt (1, 2, 4 … max 60 min)
const pinGuard = { fails: 0, lockedUntil: 0, lockMin: 1 };

// Alleen verzoeken aan deze Mac zelf (tegen DNS-rebinding): Host moet een eigen adres zijn
function ownHosts() {
  const h = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4') h.add(a.address);
  const name = os.hostname().toLowerCase();
  h.add(name); h.add(name.replace(/\.local$/, '') + '.local');
  return h;
}
function hostOk(hostHeader) {
  if (!hostHeader) return false;
  let u; try { u = new URL('http://' + hostHeader); } catch { return false; }
  if (u.port && Number(u.port) !== PORT) return false;
  return ownHosts().has(u.hostname.toLowerCase());
}
// Proxy-links worden ondertekend; de proxy haalt alleen op wat deze server zelf heeft uitgedeeld
const sign = (u) => crypto.createHmac('sha256', settings.proxySecret).update(u).digest('hex').slice(0, 32);

// ---------- upstream ----------
async function upstream(url, opts = {}) {
  return fetch(url, { redirect: 'follow', ...opts, headers: { 'User-Agent': UA, Accept: '*/*', ...(opts.headers || {}) } });
}
function apiUrl(c, params = {}) {
  return `${c.server}/player_api.php?${new URLSearchParams({ username: c.username, password: c.password, ...params })}`;
}
async function xtreamJson(c, params, timeoutMs = 90000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await upstream(apiUrl(c, params), { signal: ac.signal });
    const text = await r.text();
    if (!r.ok) throw httpErr(502, `Server antwoordde met HTTP ${r.status}`);
    try { return JSON.parse(text); } catch { throw httpErr(502, 'Server gaf geen geldige JSON terug'); }
  } finally { clearTimeout(t); }
}
function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
const b64 = (s) => { if (!s) return ''; try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return s; } };

// Lijsten: geheugen → schijf (direct, ververst op de achtergrond als ze oud zijn) → server
const DISK_ACTIONS = new Set(['get_live_categories', 'get_vod_categories', 'get_series_categories', 'get_live_streams', 'get_vod_streams', 'get_series']);
const inflight = new Map();
function cacheFile(key) {
  const h = crypto.createHash('sha1').update(`${cfg.server}|${cfg.username}|${key}`).digest('hex').slice(0, 20);
  return path.join(CACHE_DIR, h + '.json');
}
function fetchAndStore(key, params, disk) {
  if (inflight.has(key)) return inflight.get(key);
  const p = xtreamJson(cfg, params).then((data) => {
    mem.set(key, { at: Date.now(), data });
    if (disk) { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFile(cacheFile(key), JSON.stringify(data), () => {}); }
    return data;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
async function cachedXtream(action, params = {}, ttl = MEM_TTL) {
  const key = action + '?' + new URLSearchParams(params);
  const hit = mem.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  const disk = DISK_ACTIONS.has(action);
  if (disk) {
    const f = cacheFile(key);
    try {
      const st = fs.statSync(f);
      const data = JSON.parse(fs.readFileSync(f, 'utf8'));
      mem.set(key, { at: Date.now(), data });
      if (Date.now() - st.mtimeMs > DISK_STALE) fetchAndStore(key, { action, ...params }, true).catch(() => {});
      return data;
    } catch {}
  }
  return fetchAndStore(key, { action, ...params }, disk);
}

// ---------- EPG ----------
const epgCache = new Map(); // stream_id -> {at, until, list}
function decodeEpg(list) {
  return (list || []).map((e) => ({
    title: b64(e.title), description: b64(e.description), start: e.start, end: e.end,
    start_timestamp: Number(e.start_timestamp), stop_timestamp: Number(e.stop_timestamp),
    has_archive: Number(e.has_archive) === 1, now_playing: Number(e.now_playing) === 1,
  }));
}
async function shortEpg(id, limit = 10) {
  const now = Date.now() / 1000;
  const c = epgCache.get(id);
  if (c && c.limit >= limit && now < c.until && Date.now() - c.at < 30 * 60 * 1000) return c.list;
  const d = await xtreamJson(cfg, { action: 'get_short_epg', stream_id: id, limit }, 15000);
  const list = decodeEpg(d && d.epg_listings);
  const first = list.find((e) => e.stop_timestamp > now);
  epgCache.set(id, { at: Date.now(), until: first ? first.stop_timestamp : now + 600, list, limit });
  if (epgCache.size > 5000) epgCache.delete(epgCache.keys().next().value);
  return list;
}
async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch { out[k] = null; } }
  }));
  return out;
}

// ---------- M3U ----------
function parseM3U(text) {
  const live = [], vod = [];
  const liveCats = new Map(), vodCats = new Map();
  let meta = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attrs = {};
      line.replace(/([\w-]+)="([^"]*)"/g, (_, k, v) => { attrs[k] = v; return ''; });
      const comma = line.lastIndexOf(',');
      meta = { name: comma >= 0 ? line.slice(comma + 1).trim() : attrs['tvg-name'] || '', attrs };
    } else if (!line.startsWith('#') && meta) {
      const url = line;
      const group = meta.attrs['group-title'] || 'Overig';
      const isVod = /\/(movie|series)\//i.test(url) || /\.(mp4|mkv|avi|mov|m4v)(\?|$)/i.test(url);
      const cats = isVod ? vodCats : liveCats;
      if (!cats.has(group)) cats.set(group, String(cats.size + 1));
      const item = {
        name: meta.name || meta.attrs['tvg-name'] || 'Zonder naam', category_id: cats.get(group),
        stream_icon: meta.attrs['tvg-logo'] || '', epg_channel_id: meta.attrs['tvg-id'] || '', _url: url,
      };
      const ext = (url.match(/\.(\w{2,4})(\?|$)/) || [])[1] || 'ts';
      if (isVod) { item.stream_id = vod.length; item.container_extension = ext; vod.push(item); }
      else { item.stream_id = live.length; item.num = live.length + 1; live.push(item); }
      meta = null;
    }
  }
  const toCats = (m) => [...m].map(([name, id]) => ({ category_id: id, category_name: name }));
  return { live, vod, liveCats: toCats(liveCats), vodCats: toCats(vodCats) };
}
async function getM3U() {
  if (m3uCache && Date.now() - m3uCache.at < MEM_TTL) return m3uCache;
  const r = await upstream(cfg.url);
  if (!r.ok) throw httpErr(502, `M3U ophalen mislukt (HTTP ${r.status})`);
  m3uCache = { ...parseM3U(await r.text()), at: Date.now() };
  return m3uCache;
}
const stripPrivate = (arr) => arr.map(({ _url, ...rest }) => rest);
async function m3uAction(action, params) {
  const m = await getM3U();
  const byCat = (arr) => params.category_id ? arr.filter((x) => x.category_id === params.category_id) : arr;
  switch (action) {
    case 'get_live_categories': return m.liveCats;
    case 'get_vod_categories': return m.vodCats;
    case 'get_live_streams': return stripPrivate(byCat(m.live));
    case 'get_vod_streams': return stripPrivate(byCat(m.vod));
    case 'get_short_epg': return { epg_listings: [] };
    case 'get_series_categories': case 'get_series': return [];
    default: return {};
  }
}

// ---------- DLNA (UPnP MediaRenderer) ----------
let dlnaCache = { at: 0, list: [] };
async function discoverDlna() {
  if (Date.now() - dlnaCache.at < 30000) return dlnaCache.list;
  const locations = await new Promise((resolve) => {
    const found = new Set();
    const sock = dgram.createSocket('udp4');
    sock.on('message', (m) => { const l = (m.toString().match(/LOCATION:\s*(\S+)/i) || [])[1]; if (l) found.add(l); });
    sock.on('error', () => resolve(found));
    sock.bind(() => {
      const msg = 'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n';
      sock.send(msg, 1900, '239.255.255.250'); setTimeout(() => sock.send(msg, 1900, '239.255.255.250'), 600);
    });
    setTimeout(() => { try { sock.close(); } catch {} resolve(found); }, 2600);
  });
  const list = (await mapLimit([...locations], 6, async (loc) => {
    const ac = new AbortController(); setTimeout(() => ac.abort(), 3000);
    const xml = await (await fetch(loc, { signal: ac.signal })).text();
    const tag = (t, s = xml) => ((s.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1] || '').trim();
    const svc = xml.split('<service>').find((s) => /AVTransport/.test(s));
    if (!svc) return null;
    const base = tag('URLBase') || loc;
    const manufacturer = tag('manufacturer');
    return {
      location: loc, manufacturer, model: tag('modelName'),
      name: tag('roomName') || tag('friendlyName').replace(/^[\d.]+\s*-\s*/, '').replace(/\s*-\s*RINCON_\w+$/, '') || new URL(loc).hostname,
      control: new URL(tag('controlURL', svc), base).toString(),
      audioOnly: /sonos/i.test(manufacturer),
    };
  })).filter(Boolean);
  dlnaCache = { at: Date.now(), list };
  return list;
}
const xmlEsc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
async function soap(control, action, args) {
  const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID>${args}</u:${action}></s:Body></s:Envelope>`;
  const r = await fetch(control, {
    method: 'POST', body,
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"urn:schemas-upnp-org:service:AVTransport:1#${action}"` },
  });
  const text = await r.text();
  if (!r.ok) throw httpErr(502, `Tv weigerde ${action} (HTTP ${r.status}) ${(text.match(/<errorDescription>([^<]*)/) || [])[1] || ''}`.trim());
  return text;
}
async function dlnaDevice(location) {
  const d = (await discoverDlna()).find((x) => x.location === location);
  if (!d) throw httpErr(404, 'Apparaat niet (meer) gevonden');
  return d;
}

// ---------- API ----------
const XT_ACTIONS = new Set([
  'get_live_categories', 'get_vod_categories', 'get_series_categories',
  'get_live_streams', 'get_vod_streams', 'get_series', 'get_series_info', 'get_vod_info',
]);
function streamBase(req) { return `http://${lanIp()}:${PORT}`; }

async function handleApi(req, res, url) {
  const p = url.pathname;
  const local = isLocal(req);

  if (p === '/api/pin' && req.method === 'POST') {
    const { pin } = await readBody(req, { limit: 1024, timeoutMs: 5000 });
    // Vanaf hier geen await meer: controle, vergelijking en telling gebeuren in één keer (geen race)
    const now = Date.now();
    if (now < pinGuard.lockedUntil) throw httpErr(429, `Te veel pogingen, probeer het over ${Math.ceil((pinGuard.lockedUntil - now) / 60000)} min opnieuw`);
    if (!settings.pin || !safeEqual(String(pin), settings.pin)) {
      if (++pinGuard.fails % 5 === 0) {
        pinGuard.lockedUntil = now + pinGuard.lockMin * 60000;
        pinGuard.lockMin = Math.min(60, pinGuard.lockMin * 2);
        console.warn(`Pincode: ${pinGuard.fails} foute pogingen, geblokkeerd tot ${new Date(pinGuard.lockedUntil).toLocaleTimeString('nl-NL')}`);
      }
      throw httpErr(401, 'Onjuiste pincode');
    }
    Object.assign(pinGuard, { fails: 0, lockedUntil: 0, lockMin: 1 });
    const s = crypto.randomBytes(24).toString('hex');
    settings.sessions = [...settings.sessions.slice(-19), { id: s, at: now }]; saveSettings();
    res.setHeader('Set-Cookie', `iptv_s=${s}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
    return json(res, { ok: true });
  }

  if (p === '/api/status') {
    if (!local && !hasSession(req)) return json(res, { needPin: true });
    const base = { local, lan: settings.lan, hasPin: !!settings.pin };
    if (!cfg) return json(res, { ...base, loggedIn: false });
    return json(res, {
      ...base, loggedIn: true, type: cfg.type,
      server: cfg.type === 'xtream' ? cfg.server : new URL(cfg.url).origin,
      info: cfg.info || null,
      // voor casten: apparaten op het netwerk halen de stream hier op, met deze sleutel
      cast: { base: streamBase(req), key: settings.castKey },
    });
  }

  if (!local && !hasSession(req)) throw httpErr(401, 'Pincode nodig');

  // ---- alleen vanaf deze Mac ----
  const localOnly = () => { if (!local) throw httpErr(403, 'Alleen op de Mac zelf'); };

  if (p === '/api/login' && req.method === 'POST') {
    localOnly();
    const body = await readBody(req);
    let c;
    if (body.type === 'm3u') {
      const u = new URL(String(body.url || '').trim());
      const user = u.searchParams.get('username'), pass = u.searchParams.get('password');
      c = /get\.php$/i.test(u.pathname) && user && pass
        ? { type: 'xtream', server: u.origin, username: user, password: pass }
        : { type: 'm3u', url: u.toString() };
    } else {
      c = { type: 'xtream', server: normServer(body.server), username: String(body.username || '').trim(), password: String(body.password || '') };
      if (!c.username || !c.password) throw httpErr(400, 'Vul gebruikersnaam en wachtwoord in');
    }
    if (c.type === 'xtream') {
      const data = await xtreamJson(c, {}, 20000).catch((e) => { throw httpErr(502, 'Kan de server niet bereiken: ' + e.message); });
      const ui = data && data.user_info;
      if (!ui || Number(ui.auth) !== 1) throw httpErr(401, 'Inloggen geweigerd door de server (controleer gegevens)');
      c.info = { status: ui.status, exp_date: ui.exp_date, max_connections: ui.max_connections, allowed_output_formats: ui.allowed_output_formats };
      saveConfig(c);
    } else {
      saveConfig(c);
      try { await getM3U(); } catch (e) { clearConfig(); throw e; }
    }
    return json(res, { ok: true });
  }
  if (p === '/api/logout' && req.method === 'POST') { localOnly(); clearConfig(); return json(res, { ok: true }); }

  if (p === '/api/settings') {
    localOnly();
    if (req.method === 'POST') {
      const b = await readBody(req);
      if (typeof b.lan === 'boolean') settings.lan = b.lan;
      if (b.pin !== undefined) {
        if (!/^\d{4,8}$/.test(String(b.pin))) throw httpErr(400, 'Pincode moet 4 tot 8 cijfers zijn');
        settings.pin = String(b.pin); settings.sessions = [];
      }
      if (settings.lan && !settings.pin) throw httpErr(400, 'Stel eerst een pincode in');
      saveSettings();
    }
    return json(res, { lan: settings.lan, hasPin: !!settings.pin, url: `http://${lanIp()}:${PORT}` });
  }

  if (p === '/api/open-safari' && req.method === 'POST') {
    localOnly();
    const { hash } = await readBody(req);
    if (!/^play=(live|movie|series):[\w-]+(\.\w{2,5})?$/.test(String(hash))) throw httpErr(400, 'Ongeldig');
    execFile('open', ['-a', 'Safari', `http://127.0.0.1:${PORT}/#${hash}`]);
    return json(res, { ok: true });
  }

  if (p === '/api/dlna/devices') return json(res, await discoverDlna());
  if (p === '/api/dlna/play' && req.method === 'POST') {
    const b = await readBody(req);
    const d = await dlnaDevice(b.location);
    if (!/^\/play\/(live|movie|series|timeshift)\/[\w-]+\.\w{2,5}(\?[\w=&:%-]*)?$/.test(String(b.path))) throw httpErr(400, 'Ongeldige stream');
    const sep = b.path.includes('?') ? '&' : '?';
    const mediaUrl = `${streamBase(req)}${b.path}${sep}k=${settings.castKey}`;
    const isLive = /^\/play\/live\//.test(b.path);
    const mime = /\.mp4/.test(b.path) ? 'video/mp4' : /\.mkv/.test(b.path) ? 'video/x-matroska' : 'video/mp2t';
    const proto = `http-get:*:${mime}:DLNA.ORG_OP=${isLive ? '00' : '01'};DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000`;
    const didl = `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="0" parentID="-1" restricted="1"><dc:title>${xmlEsc(b.title || 'IPTV')}</dc:title><upnp:class>object.item.videoItem</upnp:class><res protocolInfo="${proto}">${xmlEsc(mediaUrl)}</res></item></DIDL-Lite>`;
    await soap(d.control, 'Stop', '').catch(() => {});
    await soap(d.control, 'SetAVTransportURI', `<CurrentURI>${xmlEsc(mediaUrl)}</CurrentURI><CurrentURIMetaData>${xmlEsc(didl)}</CurrentURIMetaData>`);
    await soap(d.control, 'Play', '<Speed>1</Speed>');
    return json(res, { ok: true, name: d.name });
  }
  if (p === '/api/dlna/control' && req.method === 'POST') {
    const b = await readBody(req);
    const d = await dlnaDevice(b.location);
    const action = { stop: 'Stop', pause: 'Pause', play: 'Play' }[b.action];
    if (!action) throw httpErr(400, 'Onbekende actie');
    await soap(d.control, action, action === 'Play' ? '<Speed>1</Speed>' : '');
    return json(res, { ok: true });
  }

  if (!cfg) throw httpErr(401, 'Niet ingelogd');

  if (p === '/api/epg') {
    // ?ids=1,2,3&limit=n → { id: [listings] }
    const ids = String(url.searchParams.get('ids') || '').split(',').filter((x) => /^\d+$/.test(x)).slice(0, 80);
    const limit = Math.min(Number(url.searchParams.get('limit')) || 3, 24);
    if (cfg.type === 'm3u') return json(res, {});
    const lists = await mapLimit(ids, 8, (id) => shortEpg(id, limit));
    return json(res, Object.fromEntries(ids.map((id, i) => [id, lists[i] || []])));
  }
  if (p === '/api/epg/archive') {
    const id = url.searchParams.get('stream_id');
    if (!/^\d+$/.test(String(id))) throw httpErr(400, 'stream_id ontbreekt');
    const d = await xtreamJson(cfg, { action: 'get_simple_data_table', stream_id: id }, 30000);
    const now = Date.now() / 1000;
    return json(res, decodeEpg(d && d.epg_listings).filter((e) => e.stop_timestamp < now && e.has_archive).reverse());
  }

  if (p.startsWith('/api/xtream/')) {
    const action = p.slice('/api/xtream/'.length);
    if (!XT_ACTIONS.has(action)) throw httpErr(400, 'Onbekende actie');
    const params = Object.fromEntries(url.searchParams);
    if (cfg.type === 'm3u') return json(res, await m3uAction(action, params));
    return json(res, await cachedXtream(action, params, action.endsWith('_info') ? 60 * 60 * 1000 : MEM_TTL));
  }
  throw httpErr(404, 'Niet gevonden');
}

// ---------- streams ----------
function proxyLink(abs, key) { return '/proxy?u=' + encodeURIComponent(abs) + '&s=' + sign(abs) + (key ? '&k=' + key : ''); }
function rewritePlaylist(text, base, key) {
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${proxyLink(new URL(u, base).toString(), key)}"`);
    return proxyLink(new URL(t, base).toString(), key);
  }).join('\n');
}
const isPlaylist = (r, u) => /mpegurl/i.test(r.headers.get('content-type') || '') || /\.m3u8(\?|$)/i.test(u);

function corsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*'); // alleen gezet bij een geldige castsleutel
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
}

async function pipeUpstream(req, res, target, { live = false } = {}) {
  const key = new URL(req.url, 'http://x').searchParams.get('k');
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  let r;
  try { r = await upstream(target, { headers, signal: ac.signal }); }
  catch (e) { if (ac.signal.aborted) return; throw httpErr(502, 'Stream niet bereikbaar: ' + e.message); }
  const finalUrl = r.url || target;
  if (r.ok && isPlaylist(r, finalUrl)) {
    const text = await r.text();
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' });
    return res.end(rewritePlaylist(text, finalUrl, key));
  }
  const out = { 'Cache-Control': 'no-cache' };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) { const v = r.headers.get(h); if (v) out[h] = v; }
  if (live && !out['content-type']) out['content-type'] = 'video/mp2t';
  if (req.headers['getcontentfeatures.dlna.org']) {
    out['contentFeatures.dlna.org'] = `DLNA.ORG_OP=${live ? '00' : '01'};DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000`;
    out['transferMode.dlna.org'] = 'Streaming';
  }
  res.writeHead(r.status, out);
  if (!r.body || req.method === 'HEAD') { ac.abort(); return res.end(); }
  Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
}

async function handlePlay(req, res, url) {
  if (!cfg) throw httpErr(401, 'Niet ingelogd');
  const ts = url.pathname.match(/^\/play\/timeshift\/(\d+)\.(ts|m3u8)$/);
  if (ts && cfg.type === 'xtream') {
    const start = url.searchParams.get('start'), dur = url.searchParams.get('dur');
    if (!/^\d{4}-\d{2}-\d{2}:\d{2}-\d{2}$/.test(String(start)) || !/^\d{1,4}$/.test(String(dur))) throw httpErr(400, 'Ongeldige tijd');
    const u = encodeURIComponent(cfg.username), pw = encodeURIComponent(cfg.password);
    return pipeUpstream(req, res, `${cfg.server}/timeshift/${u}/${pw}/${dur}/${start}/${ts[1]}.${ts[2]}`);
  }
  const m = url.pathname.match(/^\/play\/(live|movie|series)\/([\w-]+)\.(\w{2,5})$/);
  if (!m) throw httpErr(404, 'Onbekende stream');
  const [, kind, id, ext] = m;
  let target;
  if (cfg.type === 'm3u') {
    const item = (await getM3U())[kind === 'live' ? 'live' : 'vod'][Number(id)];
    if (!item) throw httpErr(404, 'Stream niet gevonden');
    target = item._url;
  } else {
    const u = encodeURIComponent(cfg.username), pw = encodeURIComponent(cfg.password);
    target = `${cfg.server}/${kind}/${u}/${pw}/${id}.${ext}`;
  }
  return pipeUpstream(req, res, target, { live: kind === 'live' });
}

async function handleProxy(req, res, url) {
  if (!cfg) throw httpErr(401, 'Niet ingelogd');
  const u = url.searchParams.get('u'), sig = url.searchParams.get('s') || '';
  if (!u || !/^https?:\/\//i.test(u)) throw httpErr(400, 'Ongeldige URL');
  if (!safeEqual(sig, sign(u))) throw httpErr(403, 'Ongeldige proxy-link');
  return pipeUpstream(req, res, u);
}

// ---------- http plumbing ----------
function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
// Leest een JSON-body; settelt altijd (te groot, time-out, afgebroken verbinding → reject)
function readBody(req, { limit = 1e5, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let b = '', done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(t); fn(v); };
    const t = setTimeout(() => { finish(reject, httpErr(408, 'Time-out')); req.destroy(); }, timeoutMs);
    req.on('data', (d) => {
      b += d;
      if (b.length > limit) { finish(reject, httpErr(413, 'Te groot')); req.destroy(); }
    });
    req.on('end', () => { try { finish(resolve, b ? JSON.parse(b) : {}); } catch { finish(reject, httpErr(400, 'Ongeldige JSON')); } });
    req.on('error', (e) => finish(reject, e));
    req.on('close', () => finish(reject, httpErr(400, 'Verbinding verbroken')));
  });
}
function serveStatic(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Niet gevonden'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const isStream = url.pathname.startsWith('/play/') || url.pathname === '/proxy';
  const keyOk = isStream && safeEqual(url.searchParams.get('k') || '', settings.castKey);
  try {
    // 1. Host-header: alleen eigen adressen (DNS-rebinding)
    if (!hostOk(req.headers.host)) { res.writeHead(421, { 'Content-Type': 'text/plain' }); return res.end('Onbekende host'); }
    // 2. Verzoeken vanaf andere websites weigeren (CSRF, uitlezen van streams); cast-apparaten met sleutel mogen wel
    const origin = req.headers.origin;
    const crossSite = (origin && origin !== 'null' && !hostOk(origin.replace(/^https?:\/\//, ''))) || origin === 'null'
      || req.headers['sec-fetch-site'] === 'cross-site';
    if (crossSite && !keyOk) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Verzoek van een andere website geweigerd'); }
    if (keyOk) corsHeaders(res);
    if (req.method === 'OPTIONS') { res.writeHead(keyOk ? 204 : 403); return res.end(); }
    // 3. Wijzigende API-verzoeken alleen als JSON (dwingt een CORS-preflight af)
    if (req.method === 'POST' && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      res.writeHead(415, { 'Content-Type': 'text/plain' }); return res.end('Alleen JSON');
    }

    // Toegang van buiten deze Mac: streams met castsleutel, of thuisnetwerk aan (pincode voor de rest)
    if (!isLocal(req)) {
      if (!keyOk) {
        if (!settings.lan) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Delen op het thuisnetwerk staat uit.'); }
        if (isStream && !hasSession(req)) throw httpErr(401, 'Pincode nodig');
      }
    }

    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/play/')) return await handlePlay(req, res, url);
    if (url.pathname === '/proxy') return await handleProxy(req, res, url);
    if (VENDOR[url.pathname]) return serveStatic(res, VENDOR[url.pathname]);
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.join(PUBLIC, path.normalize(rel));
    if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
    return serveStatic(res, file);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    const status = e.status || (e.name === 'AbortError' ? 504 : 500);
    if (status >= 500) console.error(`[${req.method} ${url.pathname}]`, e.message);
    json(res, { error: e.message || 'Fout' }, status);
  }
});

server.listen(PORT, HOST, () => {
  const link = `http://127.0.0.1:${PORT}`;
  console.log(`IPTV-player draait op ${link}  (thuisnetwerk: ${settings.lan ? `http://${lanIp()}:${PORT}` : 'uit'})  stoppen: Ctrl+C`);
  if (process.argv.includes('--open') && process.platform === 'darwin') execFile('open', [link]);
});
