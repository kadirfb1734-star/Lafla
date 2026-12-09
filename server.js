'use strict';
/*
 * Sohbet sunucusu — bağımlılık yok, sadece Node.js (18+).
 *  - Kayıt / giriş (scrypt ile şifre özeti)
 *  - Mesajlaşma, iletildi / görüldü, çevrimiçi, yazıyor
 *  - Fotoğraf / video / ses mesajı / dosya / GIF
 *  - Çoklu cihaz
 *  - Sesli / görüntülü arama için WebRTC sinyalleşmesi
 *  - Arka plan bildirimi (Web Push, VAPID) ve uygulama kapalıyken gelen arama
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const UP_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL = 60 * 24 * 3600 * 1000; // 60 gün
const MAX_UPLOAD_MB = Math.max(1, parseInt(process.env.MAX_UPLOAD_MB, 10) || 500); // dosya sınırı (MB), MAX_UPLOAD_MB ile değişir
const MAX_UPLOAD = MAX_UPLOAD_MB * 1024 * 1024;
const MAX_LABEL = MAX_UPLOAD_MB >= 1024 ? Math.round(MAX_UPLOAD_MB / 1024 * 10) / 10 + ' GB' : MAX_UPLOAD_MB + ' MB';
const GIPHY_KEY = process.env.GIPHY_API_KEY || '';
const CALL_TTL = 45 * 1000;

try { fs.mkdirSync(UP_DIR, { recursive: true }); } catch (e) { /* */ }

/* ------------------------------------------------------------ veri */
const db = { users: {}, sessions: {}, messages: [], files: {}, push: {}, vapid: null, groups: {}, gmsgs: [], nicks: {}, friends: {}, freq: [], dis: {}, mutes: {}, mygifs: {} };
function applyRaw(raw) {
  db.users = raw.users || {};
  db.sessions = raw.sessions || {};
  db.messages = raw.messages || [];
  db.files = raw.files || {};
  db.push = raw.push || {};
  db.vapid = raw.vapid || null;
  db.groups = raw.groups || {};
  db.gmsgs = raw.gmsgs || [];
  db.nicks = raw.nicks || {};
  db.friends = raw.friends || {};
  db.freq = Array.isArray(raw.freq) ? raw.freq : [];
  db.dis = raw.dis || {};
  db.mutes = raw.mutes || {};
  db.mygifs = raw.mygifs || {};
}
try { applyRaw(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { /* ilk çalıştırma */ }

let saveTimer = null;
function saveNow() {
  try {
    const tmp = DATA_FILE + '.tmp';
    // tüm veritabanını tek metne çevirmek belleği ikiye katlıyordu: parça parça diske yaz
    const fd = fs.openSync(tmp, 'w');
    try {
      const w = (str) => fs.writeSync(fd, str);
      w('{');
      let first = true;
      for (const k of Object.keys(db)) {
        const v = db[k];
        if (v === undefined) continue;
        w((first ? '' : ',') + JSON.stringify(k) + ':');
        first = false;
        if (Array.isArray(v) && v.length > 500) {
          w('[');
          for (let i = 0; i < v.length; i += 500) w((i ? ',' : '') + JSON.stringify(v.slice(i, i + 500)).slice(1, -1));
          w(']');
        } else w(JSON.stringify(v));
      }
      w('}');
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('Kayıt hatası:', e.message);
  }
  if (typeof scheduleBackup === 'function') scheduleBackup();
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 400);
}
function shutdown() {
  saveNow();
  if (typeof BK_ON !== 'undefined' && BK_ON) { bkDirty = true; runBackup().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 4000); }
  else process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// kullanıcı -> sohbet ettiği kişiler
const contactIdx = new Map();
function link(a, b) {
  if (!contactIdx.has(a)) contactIdx.set(a, new Set());
  if (!contactIdx.has(b)) contactIdx.set(b, new Set());
  contactIdx.get(a).add(b);
  contactIdx.get(b).add(a);
}
db.messages.forEach((m) => link(m.from, m.to));
Object.keys(db.friends).forEach((a) => (db.friends[a] || []).forEach((b) => link(a, b)));

function purgeSessions() {
  const now = Date.now();
  for (const t of Object.keys(db.sessions)) {
    if (now - db.sessions[t].created > SESSION_TTL) delete db.sessions[t];
  }
}
purgeSessions();
setInterval(() => { purgeSessions(); save(); }, 3600 * 1000).unref();

/* ------------------------------------------------- hız sınırlama */
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
  h.n++;
  return h.n > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
}, 60000).unref();

function clientIp(req) {
  // X-Forwarded-For'a yalnızca istek bir ara sunucudan (özel ağ) geliyorsa güven; ilk değeri istemci uydurabilir, sonuncuyu al
  const direct = req.socket.remoteAddress || '';
  const viaProxy = /^(::1|(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)|f[cd])/i.test(direct);
  const xf = req.headers['x-forwarded-for'];
  if (viaProxy && xf) return String(xf).split(',').pop().trim();
  return direct;
}

/* ---------------------------------------------------- yardımcılar */
const USER_RE = /^[a-z0-9_]{3,20}$/;

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function verifyPassword(password, user) {
  const a = Buffer.from(hashPassword(password, user.salt), 'hex');
  const b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function newSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { user: username, created: Date.now() };
  save();
  return token;
}
function cleanText(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}
function toInt(v, max) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 && n <= max ? n : 0;
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}
function fail(res, code, message) { json(res, code, { error: message }); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100 * 1024) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}); }
      catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function auth(req, url) {
  let token = '';
  const h = req.headers['authorization'];
  if (h && h.startsWith('Bearer ')) token = h.slice(7).trim();
  if (!token) token = url.searchParams.get('token') || '';
  const s = db.sessions[token];
  if (!s) return null;
  if (Date.now() - s.created > SESSION_TTL) { delete db.sessions[token]; return null; }
  if (!db.users[s.user]) return null;
  return { user: s.user, token };
}

/* ------------------------------------------- bağlantılar / aktiflik */
const conns = new Map();          // kullanıcı -> Set<{res, device, visible}>
const announced = new Set();
const offlineTimers = new Map();

const hideTimers = new Map();
const HIDE_GRACE_MS = 0;   // uygulamadan çıkınca anında çevrimdışı
// aktif = sayfa görünür ya da arama sürüyor (arama sırasında arka plana geçse de çevrimdışı olma)
function isActive(u) {
  // arka planda çalışan uygulama da çevrimiçi sayılır; yalnızca bağlantı kopunca çevrimdışı olunur
  return isOnline(u);
}
// bağlantı açık olsa bile uygulama arka plandaysa/çıkıldıysa çevrimdışı say, dönünce çevrimiçi yap
function syncActive(u) {
  if (!isOnline(u)) return;
  if (isActive(u)) {
    clearTimeout(hideTimers.get(u)); hideTimers.delete(u);
    if (!announced.has(u)) { announced.add(u); broadcastPresence(u); }
  } else if (!hideTimers.has(u)) {
    hideTimers.set(u, setTimeout(() => {
      hideTimers.delete(u);
      if (isOnline(u) && !isActive(u) && announced.has(u)) {
        announced.delete(u);
        if (db.users[u]) db.users[u].lastSeen = Date.now();
        save();
        broadcastPresence(u);
      }
    }, HIDE_GRACE_MS));
  }
}
function isOnline(u) { const s = conns.get(u); return !!s && s.size > 0; }
function hasVisible(u) {
  const s = conns.get(u);
  if (!s) return false;
  for (const c of s) if (c.visible) return true;
  return false;
}
// durum: usr.pm = 'online' (varsayılan) | 'dnd' (rahatsız etme) | 'off' (çevrimdışı görün); usr.stx = serbest metin
function presence(u) {
  const usr = db.users[u];
  const pm = (usr && usr.pm) || 'online';
  const hide = pm === 'off';
  return {
    online: announced.has(u) && !hide,
    lastSeen: hide ? 0 : (usr ? usr.lastSeen || 0 : 0),
    mode: pm === 'dnd' ? 'dnd' : 'online',   // 'off' başkalarına hiç söylenmez
    text: (usr && usr.stx) || '',
  };
}
function writeTo(conn, event, data) {
  try { conn.res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (e) { /* kapanmış */ }
}
function pushTo(u, event, data) {
  const set = conns.get(u);
  if (!set) return;
  for (const c of set) writeTo(c, event, data);
}
function broadcastPresence(u) {
  const p = presence(u);
  const set = contactIdx.get(u);
  if (!set) return;
  for (const other of set) pushTo(other, 'presence', { user: u, online: p.online, lastSeen: p.lastSeen, mode: p.mode, text: p.text });
}

function pub(m) {
  if (m.deleted) return { id: m.id, cid: m.cid, from: m.from, to: m.to, text: '', kind: 'deleted', ts: m.ts, status: m.status };
  const o = { id: m.id, cid: m.cid, from: m.from, to: m.to, text: m.text, kind: m.kind, ts: m.ts, status: m.status };
  if (m.file) o.file = m.file;
  if (m.exp) o.exp = m.exp;
  if (m.rp) o.rp = m.rp;
  if (m.fwd) o.fwd = 1;
  if (m.edited) o.edited = m.edited;
  if (m.pin) o.pin = m.pin.ts;
  return o;
}
const hiddenFor = (m, u) => !!(m.hid && m.hid.includes(u));
const DIS_OPTS = [0, 86400, 604800, 2592000];   // kapalı, 24 saat, 7 gün, 1 ay
const DIS_LABEL = { 86400: '24 saat', 604800: '7 gün', 2592000: '1 ay' };
const pairKey = (a, b) => [a, b].sort().join('|');
const disOf1 = (a, b) => db.dis[pairKey(a, b)] || 0;
const isMuted = (u, chat) => !!(db.mutes[u] && db.mutes[u].includes(chat));
function wipeFile(m) {
  if (m.file && m.file.id && /^[a-f0-9]{24}$/.test(m.file.id)) {
    delete db.files[m.file.id];
    fs.unlink(path.join(UP_DIR, m.file.id), () => {});
  }
}


/* ------------------------------------------------- grup aramaları (bellekte) */
// gid -> { started, by, type, parts: Map(user -> {device, ts}) }  (mesh WebRTC: ses/görüntü sunucudan geçmez)
const gcalls = new Map();
const GCALL_MAX = 8;
const gring = new Map(); // kullanıcı -> son grup arama çağrısı (arka plan bildirimi için)
function gcallInfo(gid) {
  const c = gcalls.get(gid);
  if (!c) return null;
  return { by: c.by, started: c.started, type: c.type, users: [...c.parts.keys()] };
}
function gcallPush(g) { toGroup(g, 'gcall', { g: g.id, call: gcallInfo(g.id) }); }
function fmtMin(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  return s >= 3600 ? Math.floor(s / 3600) + ' sa ' + Math.floor((s % 3600) / 60) + ' dk' : s >= 60 ? Math.floor(s / 60) + ' dk ' + (s % 60) + ' sn' : s + ' sn';
}
function gcallLeave(g, u) {
  const c = gcalls.get(g.id);
  if (!c || !c.parts.has(u)) return;
  c.parts.delete(u);
  for (const other of c.parts.keys()) pushTo(other, 'gsignal', { g: g.id, from: u, data: { type: 'left' } });
  if (!c.parts.size) {
    gcalls.delete(g.id);
    for (const [k, v] of gring) if (v.g === g.id) gring.delete(k);
    sysMsg(g, c.by, 'Grup araması bitti · ' + fmtMin(Date.now() - c.started));
  }
  gcallPush(g);
}
// bağlantısı kopan ya da sekmesi kapanan katılımcıyı düşür
setInterval(() => {
  for (const [gid, c] of [...gcalls]) {
    const g = db.groups[gid];
    if (!g) { gcalls.delete(gid); continue; }
    for (const [u, p] of [...c.parts]) if (Date.now() - p.ts > 35000) gcallLeave(g, u);
  }
  for (const [u, r] of [...gring]) if (Date.now() - r.ts > 45000) gring.delete(u);
}, 8000).unref();

/* ------------------------------------------------------------- gruplar */
const GID_RE = /^[a-f0-9]{10}$/;
function gOf(id) { return GID_RE.test(String(id)) ? db.groups[id] || null : null; }
function inGroup(g, u) { return !!g && g.members.includes(u); }
function pubGroup(g) {
  return {
    g: g.id, name: g.name, owner: g.owner, av: g.av || 0, call: gcallInfo(g.id),
    dis: g.dis || 0,
    members: g.members.map((u) => ({ u, name: db.users[u] ? db.users[u].name : u, av: db.users[u] ? db.users[u].av || 0 : 0 })),
  };
}
function pubG(m) {
  const base = { id: m.id, cid: m.cid, g: m.g, from: m.from, ts: m.ts };
  if (m.deleted) return Object.assign(base, { text: '', kind: 'deleted', rb: (m.rb || []).length });
  const o = Object.assign(base, { text: m.text, kind: m.kind, rb: (m.rb || []).length });
  if (m.file) o.file = m.file;
  if (m.exp) o.exp = m.exp;
  if (m.rp) o.rp = m.rp;
  if (m.fwd) o.fwd = 1;
  if (m.edited) o.edited = m.edited;
  if (m.pin) o.pin = m.pin.ts;
  return o;
}
function toGroup(g, event, data, except) {
  for (const u of g.members) if (u !== except) pushTo(u, event, data);
}
function mentionSet(text, g) {
  const out = new Set();
  if (typeof text !== 'string' || text.indexOf('@') < 0) return out;
  const re = /(^|[^a-z0-9_@])@([a-z0-9_]{3,20})(?![a-z0-9_])/gi;
  let x;
  while ((x = re.exec(text)) !== null) {
    const u = x[2].toLowerCase();
    if (u === 'everyone' || u === 'herkes') g.members.forEach((k) => out.add(k));
    else if (g.members.includes(u)) out.add(u);
  }
  return out;
}
function addGmsg(g, m) {
  if (g.dis && m.kind !== 'sys') m.exp = (m.ts || Date.now()) + g.dis * 1000;
  db.gmsgs.push(m);
  save();
  const payload = { msg: pubG(m), name: db.users[m.from] ? db.users[m.from].name : m.from, gname: g.name };
  toGroup(g, 'gmsg', payload);
  if (m.kind !== 'sys') {
    const ment = mentionSet(m.text, g);
    for (const u of g.members) if (u !== m.from && !hasVisible(u)) pushUser(u, 'msg', 'g:' + g.id, ment.has(u));
  }
}
function sysMsg(g, from, text) {
  addGmsg(g, { id: crypto.randomBytes(8).toString('hex'), cid: '', g: g.id, from, text, kind: 'sys', ts: Date.now(), rb: [] });
}
function groupsFor(u) {
  const out = [];
  for (const g of Object.values(db.groups)) {
    if (!inGroup(g, u)) continue;
    let last = null, unread = 0;
    for (let i = db.gmsgs.length - 1; i >= 0; i--) {
      const m = db.gmsgs[i];
      if (m.g !== g.id || hiddenFor(m, u)) continue;
      if (!last) last = m;
      if (m.from !== u && m.kind !== 'sys' && !m.deleted && !(m.rb || []).includes(u)) unread++;
      else if (last && m !== last && unread === 0 && false) break;
    }
    const pg = pubGroup(g);
    out.push({
      muted: isMuted(u, 'g:' + g.id), user: 'g:' + g.id, group: pg, name: g.name, av: g.av || 0, online: false, lastSeen: 0,
      last: last ? Object.assign(pubG(last), { fromName: db.users[last.from] ? db.users[last.from].name : last.from }) : { id: 'g0', g: g.id, from: g.owner, text: '', kind: 'sys', ts: g.created },
      unread,
    });
  }
  return out;
}
// kişinin adı/fotoğrafı değişince ilgili herkese bildir
function announceProfile(u) {
  const usr = db.users[u];
  const data = { user: u, name: usr.name, av: usr.av || 0 };
  const targets = new Set([u]);
  (contactIdx.get(u) || new Set()).forEach((x) => targets.add(x));
  for (const g of Object.values(db.groups)) if (inGroup(g, u)) g.members.forEach((x) => targets.add(x));
  targets.forEach((x) => pushTo(x, 'profile', data));
}
const AV_MAGIC = (b) => (b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && b[1] === 0x50) || (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP');
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ------------------------------------------------ GIF paketi + kendi GIF'lerim */
const MAX_MYGIF = 5 * 1024 * 1024;   // tek GIF en fazla 5 MB
const MAX_MYGIF_COUNT = 80;          // kişi başı en fazla 80 GIF
function gifMime(b) {
  if (b.length < 12) return '';
  if (b.slice(0, 4).toString() === 'GIF8') return 'image/gif';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return '';
}
// sunucuyla gelen hazır paket (public/gifpack/xxx.gif)
function builtinGif(u) {
  if (typeof u !== 'string' || !/^\/gifpack\/[a-z0-9_-]{1,40}\.gif$/.test(u)) return '';
  return fs.existsSync(path.join(PUBLIC_DIR, u)) ? u : '';
}
// "Benim GIF'lerim"den birini sohbete gönderilecek dosyaya çevirir (kopyalar, böylece mesaj silinince
// benim koleksiyonum bozulmaz)
function copyMyGif(me, id, to) {
  const g = (db.mygifs[me] || []).find((x) => x.id === String(id));
  if (!g) return null;
  const nid = crypto.randomBytes(12).toString('hex');
  try {
    fs.copyFileSync(path.join(UP_DIR, g.id), path.join(UP_DIR, nid));
    const size = fs.statSync(path.join(UP_DIR, nid)).size;
    db.files[nid] = { from: me, to, mime: g.mime, name: g.name || 'GIF', size, ts: Date.now() };
    return { id: nid, mime: g.mime, name: g.name || 'GIF', size, w: g.w, h: g.h };
  } catch (e) { return null; }
}

// iletilen mesajın dosyasını yeni alıcı için çoğaltır (sabit bağlantı: büyük dosyada disk harcamaz).
// Her kopyanın kendi erişim izni olur, biri silinince diğeri kalır.
function forwardFile(me, file, to) {
  if (!file.id) return Object.assign({}, file);           // hazır paket / Giphy GIF'i
  const rec = db.files[file.id];
  if (!rec || !/^[a-f0-9]{24}$/.test(file.id)) return null;
  const nid = crypto.randomBytes(12).toString('hex');
  const src = path.join(UP_DIR, file.id), dst = path.join(UP_DIR, nid);
  try {
    try { fs.linkSync(src, dst); } catch (e) { fs.copyFileSync(src, dst); }
  } catch (e) { return null; }
  db.files[nid] = Object.assign({}, rec, { from: me, to, ts: Date.now() });
  return Object.assign({}, file, { id: nid });
}

// Geçmiş sayfalama: sondan başlayıp en fazla `limit` mesaj toplar (tüm sohbeti bellekte kopyalamaz)
function pageOf(arr, test, mk, url) {
  const limit = Math.min(400, Math.max(1, parseInt(url.searchParams.get('limit'), 10) || 120));
  const before = parseInt(url.searchParams.get('before'), 10) || Infinity;
  const out = [];
  let more = false;
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (!(m.ts < before) || !test(m)) continue;
    if (out.length >= limit) { more = true; break; }
    out.push(mk(m));
  }
  out.reverse();
  return { list: out, more };
}

/* ------------------------------------------ yanıtla / düzenle / sabitle */
const MAX_PINS = 3;                   // sohbet başına en fazla 3 sabit mesaj
function mkReply(m) {
  let k = '';
  if (m.file) {
    const mt = String(m.file.mime || '');
    k = mt === 'image/gif' ? 'gif' : mt.startsWith('image/') ? 'image' : mt.startsWith('video/') ? 'video' : mt.startsWith('audio/') ? 'audio' : 'file';
  }
  return { id: m.id, from: m.from, t: String(m.text || '').slice(0, 140), k };
}
// yanıtlanan mesaj gerçekten bu sohbette mi? (alıntı sunucuda oluşturulur, istemci uyduramaz)
function findReply(me, id, inChat) {
  id = String(id || '').slice(0, 40);
  if (!id) return null;
  for (let i = db.messages.length - 1; i >= 0; i--) {
    const m = db.messages[i];
    if (m.id !== id) continue;
    return inChat(m) && !m.deleted && m.kind !== 'sys' && m.kind !== 'call' && !hiddenFor(m, me) ? mkReply(m) : null;
  }
  return null;
}
const replyDM = (me, to, id) => findReply(me, id, (m) => (m.from === me && m.to === to) || (m.from === to && m.to === me));
function replyG(me, gid, id) {
  id = String(id || '').slice(0, 40);
  if (!id) return null;
  for (let i = db.gmsgs.length - 1; i >= 0; i--) {
    const m = db.gmsgs[i];
    if (m.id !== id) continue;
    return m.g === gid && !m.deleted && m.kind !== 'sys' && !hiddenFor(m, me) ? mkReply(m) : null;
  }
  return null;
}
function pinsOfDM(me, w) {
  const out = [];
  for (const x of db.messages) if (x.pin && !x.deleted && ((x.from === me && x.to === w) || (x.from === w && x.to === me)) && !hiddenFor(x, me)) out.push(pub(x));
  return out.sort((a, b) => b.pin - a.pin);
}
function pinsOfG(me, gid) {
  const out = [];
  for (const x of db.gmsgs) if (x.pin && !x.deleted && x.g === gid && !hiddenFor(x, me)) out.push(pubG(x));
  return out.sort((a, b) => b.pin - a.pin);
}
const avPath = (key) => path.join(UP_DIR, 'av_' + key);

function previewOf(m) {
  if (m.kind === 'call') return '📞 ' + m.text;
  if (m.file) {
    let p;
    if (m.file.mime === 'image/gif') p = '🖼️ GIF';
    else if (m.kind === 'image') p = '📷 Fotoğraf';
    else if (m.kind === 'video') p = '🎥 Video';
    else if (m.kind === 'audio') p = '🎤 Ses mesajı';
    else p = '📄 ' + (m.file.name || 'Dosya');
    return m.text ? p + ' ' + m.text : p;
  }
  return m.text;
}

function chatsFor(u) {
  const map = new Map();
  for (const m of db.messages) {
    if (m.from !== u && m.to !== u) continue;
    const o = m.from === u ? m.to : m.from;
    let c = map.get(o);
    if (!c) { c = { user: o, last: null, unread: 0 }; map.set(o, c); }
    if (hiddenFor(m, u)) continue;
    c.last = m;
    if (m.to === u && m.status !== 'read' && !m.deleted) c.unread++;
  }
  const fr = new Set(db.friends[u] || []);
  Object.keys(db.friends).forEach((x) => { if (db.friends[x].includes(u)) fr.add(x); });
  fr.forEach((f) => { if (!map.has(f) && db.users[f]) map.set(f, { user: f, last: null, unread: 0 }); });
  return [...map.values()].map((c) => {
    const usr = db.users[c.user];
    const p = presence(c.user);
    return {
      friend: fr.has(c.user),
      muted: isMuted(u, c.user),
      dis: disOf1(u, c.user),
      user: c.user,
      name: usr ? usr.name : c.user,
      online: p.online,
      lastSeen: p.lastSeen,
      mode: p.mode,
      text: p.text,
      last: c.last ? pub(c.last) : null,
      unread: c.unread,
      av: usr ? usr.av || 0 : 0,
    };
  }).concat(groupsFor(u));
}

function iceServers() {
  const list = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()).filter(Boolean),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  return list;
}

/* ------------------------------------- Web Push (VAPID, yük taşımadan) */
function initVapid() {
  let x, y, d;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    const pubBuf = Buffer.from(process.env.VAPID_PUBLIC_KEY, 'base64url');
    x = pubBuf.subarray(1, 33).toString('base64url');
    y = pubBuf.subarray(33, 65).toString('base64url');
    d = process.env.VAPID_PRIVATE_KEY;
  } else if (db.vapid) {
    x = db.vapid.x; y = db.vapid.y; d = db.vapid.d;
  } else {
    const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = kp.privateKey.export({ format: 'jwk' });
    x = jwk.x; y = jwk.y; d = jwk.d;
    db.vapid = { x, y, d };
    save();
  }
  const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x, y, d }, format: 'jwk' });
  const pubB64 = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url');
  return { key, pub: pubB64 };
}
const VAPID = initVapid();

const b64u = (s) => Buffer.from(s).toString('base64url');
const jwtCache = new Map();
function vapidAuth(endpoint) {
  const aud = new URL(endpoint).origin;
  let c = jwtCache.get(aud);
  if (!c || c.exp < Date.now() + 3600 * 1000) {
    const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
    const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const body = b64u(JSON.stringify({ aud, exp, sub: process.env.VAPID_SUBJECT || 'mailto:sohbet@example.com' }));
    const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: VAPID.key, dsaEncoding: 'ieee-p1363' });
    c = { jwt: head + '.' + body + '.' + sig.toString('base64url'), exp: exp * 1000 };
    jwtCache.set(aud, c);
  }
  return 'vapid t=' + c.jwt + ', k=' + VAPID.pub;
}

const pushLast = new Map();
function pushUser(user, kind, chat, force) {
  const subs = db.push[user];
  if (!subs || !subs.length) return;
  if (kind === 'msg' && chat && !force && isMuted(user, chat)) return;   // sohbet sessize alınmış
  if (kind === 'msg' && db.users[user] && db.users[user].pm === 'dnd') return;   // rahatsız etme
  const k = user + '|' + kind;
  const now = Date.now();
  if (now - (pushLast.get(k) || 0) < 1500) return;
  pushLast.set(k, now);
  subs.slice().forEach((sub) => {
    let authz;
    try { authz = vapidAuth(sub.endpoint); } catch (e) { return; }
    fetch(sub.endpoint, {
      method: 'POST',
      headers: { Authorization: authz, TTL: kind === 'call' ? '45' : '3600', Urgency: kind === 'call' ? 'high' : 'normal' },
    }).then((r) => {
      if (r.status === 404 || r.status === 410) {
        db.push[user] = (db.push[user] || []).filter((s) => s.endpoint !== sub.endpoint);
        save();
      }
    }).catch(() => { /* ağ hatası */ });
  });
}

/* --------------------------------------- bekleyen (cevapsız kalan) arama */
const pendingCalls = new Map(); // arayan -> alıcı eşlemesi: alıcı -> {from, callId, offer, ices, ts, type}
function freshPending(u) {
  const p = pendingCalls.get(u);
  if (!p) return null;
  if (Date.now() - p.ts > CALL_TTL) { pendingCalls.delete(u); return null; }
  return p;
}
setInterval(() => { for (const u of [...pendingCalls.keys()]) freshPending(u); }, 10000).unref();

/* ------------------------------------------------------- akış (SSE) */
function openStream(req, res, url, session) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  const me = session.user;
  const conn = { res, device: String(url.searchParams.get('device') || '').slice(0, 20), visible: true, busy: false };
  let set = conns.get(me);
  if (!set) { set = new Set(); conns.set(me, set); }
  set.add(conn);

  clearTimeout(offlineTimers.get(me));
  offlineTimers.delete(me);
  if (!announced.has(me)) {
    announced.add(me);
    broadcastPresence(me);
  }
  syncActive(me);

  res.write('event: hello\ndata: ' + JSON.stringify({ build: buildId() }) + '\n\n');

  // bekleyen mesajları "iletildi" yap
  const byFrom = new Map();
  for (const m of db.messages) {
    if (m.to === me && m.status === 'sent') {
      m.status = 'delivered';
      if (!byFrom.has(m.from)) byFrom.set(m.from, []);
      byFrom.get(m.from).push(m.id);
    }
  }
  if (byFrom.size) {
    save();
    for (const [from, ids] of byFrom) pushTo(from, 'status', { ids, status: 'delivered', with: me });
  }

  // uygulama kapalıyken başlayan arama hâlâ çalıyorsa bu cihaza ilet
  const pc = freshPending(me);
  if (pc) {
    writeTo(conn, 'signal', { from: pc.from, data: pc.offer });
    pc.ices.forEach((ice) => writeTo(conn, 'signal', { from: pc.from, data: ice }));
  }

  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* */ } }, 20000);
  req.on('close', () => {
    clearInterval(ping);
    set.delete(conn);
    if (set.size > 0) syncActive(me);
    if (set.size === 0) {
      clearTimeout(hideTimers.get(me)); hideTimers.delete(me);
      clearTimeout(offlineTimers.get(me));
      offlineTimers.set(me, setTimeout(() => {
        offlineTimers.delete(me);
        if (!isOnline(me)) {
          announced.delete(me);
          if (db.users[me]) db.users[me].lastSeen = Date.now();
          save();
          broadcastPresence(me);
        }
      }, 0));
    }
  });
}

/* ----------------------------------------------------- dosya türleri */
const INLINE = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/x-m4a', 'audio/aac',
]);
function kindOfMime(mime) {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

function serveUploaded(req, res, rec, id) {
  const fp = path.join(UP_DIR, id);
  fs.stat(fp, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, 'Dosya bulunamadı.');
    const inline = INLINE.has(rec.mime);
    let start = 0;
    let end = st.size - 1;
    let code = 200;
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (r && (r[1] || r[2])) {
      if (r[1] === '') {
        start = Math.max(0, st.size - parseInt(r[2], 10));
      } else {
        start = parseInt(r[1], 10);
        if (r[2]) end = Math.min(end, parseInt(r[2], 10));
      }
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
        return res.end();
      }
      code = 206;
    }
    const headers = {
      'Content-Type': inline ? rec.mime : 'application/octet-stream',
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(rec.name || 'dosya'),
    };
    if (code === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
    res.writeHead(code, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(fp, { start, end }).on('error', () => res.destroy()).pipe(res);
  });
}

function receiveUpload(req, res, me, url) {
  return new Promise((resolve) => {
    const gid = String(url.searchParams.get('g') || '');
    const grp = gid ? gOf(gid) : null;
    if (gid && !inGroup(grp, me)) { fail(res, 400, 'Grup bulunamadı.'); return resolve(); }
    const to = grp ? 'g:' + grp.id : String(url.searchParams.get('to') || '').toLowerCase();
    if (!grp && (!db.users[to] || to === me)) { fail(res, 400, 'Alıcı bulunamadı.'); return resolve(); }
    const len = parseInt(req.headers['content-length'] || '0', 10);
    if (!len) { fail(res, 411, 'Dosya boş.'); return resolve(); }
    if (len > MAX_UPLOAD) {
      res.setHeader('Connection', 'close');
      fail(res, 413, 'Dosya çok büyük (en fazla ' + MAX_LABEL + ').');
      res.on('finish', () => req.destroy());
      return resolve();
    }

    let mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!/^[a-z]+\/[a-z0-9.+-]+$/.test(mime) || !INLINE.has(mime)) mime = 'application/octet-stream';
    const kind = kindOfMime(mime);
    const id = crypto.randomBytes(12).toString('hex');
    const fp = path.join(UP_DIR, id);
    const ws = fs.createWriteStream(fp);
    let size = 0;
    let dead = false;

    const abort = (code, msg) => {
      if (dead) return;
      dead = true;
      try { ws.destroy(); } catch (e) { /* */ }
      fs.unlink(fp, () => {});
      if (!res.headersSent) fail(res, code, msg);
      resolve();
    };

    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_UPLOAD) { abort(413, 'Dosya çok büyük (en fazla ' + MAX_LABEL + ').'); req.destroy(); }
    });
    req.on('aborted', () => abort(400, 'Yükleme yarıda kesildi.'));
    req.on('error', () => abort(400, 'Yükleme hatası.'));
    ws.on('error', () => abort(500, 'Dosya kaydedilemedi.'));
    ws.on('finish', () => {
      if (dead) return;
      if (size === 0) { abort(400, 'Dosya boş.'); return; }
      const name = cleanText(url.searchParams.get('name'), 120) || 'dosya';
      const file = {
        id, mime, name, size,
        w: toInt(url.searchParams.get('w'), 20000),
        h: toInt(url.searchParams.get('h'), 20000),
        dur: toInt(url.searchParams.get('dur'), 86400),
      };
      db.files[id] = { from: me, to, mime, name, size, ts: Date.now() };
      if (grp) {
        const gm = { id: crypto.randomBytes(8).toString('hex'), cid: String(url.searchParams.get('cid') || '').slice(0, 40), g: grp.id, from: me,
          text: cleanText(url.searchParams.get('caption'), 1000), kind, file, ts: Date.now(), rb: [] };
        const rpg = replyG(me, grp.id, url.searchParams.get('reply')); if (rpg) gm.rp = rpg;
        addGmsg(grp, gm);
        json(res, 200, { msg: pubG(gm) });
        return resolve();
      }
      const m = {
        id: crypto.randomBytes(8).toString('hex'),
        cid: String(url.searchParams.get('cid') || '').slice(0, 40),
        from: me, to,
        text: cleanText(url.searchParams.get('caption'), 1000),
        kind, file,
        ts: Date.now(),
        status: isOnline(to) ? 'delivered' : 'sent',
      };
      const rpd = replyDM(me, to, url.searchParams.get('reply')); if (rpd) m.rp = rpd;
      deliver(m);
      json(res, 200, { msg: pub(m) });
      resolve();
    });
    req.pipe(ws);
  });
}

// mesajı kaydet, iki tarafa da ilet, gerekirse bildirim gönder
function isFriendOf(a, b) { return !!(db.friends[a] && db.friends[a].includes(b)) || !!(db.friends[b] && db.friends[b].includes(a)); }
function removeFriendship(a, b) {
  [[a, b], [b, a]].forEach(([x, y]) => {
    if (!db.friends[x]) return;
    db.friends[x] = db.friends[x].filter((v) => v !== y);
    if (!db.friends[x].length) delete db.friends[x];
  });
}
function acceptFriend(me, from) {
  db.freq = db.freq.filter((r) => !((r.from === from && r.to === me) || (r.from === me && r.to === from)));
  for (const [x, y] of [[me, from], [from, me]]) {
    const set = new Set(db.friends[x] || []); set.add(y); db.friends[x] = [...set];
  }
  link(me, from);
  save();
  pushTo(me, 'friend', { user: from, friend: true }); pushTo(me, 'freqdone', { user: from });
  pushTo(from, 'friend', { user: me, friend: true, accepted: true, name: db.users[me].name }); pushTo(from, 'freqdone', { user: me });
}
function deliver(m) {
  const d = disOf1(m.from, m.to);
  if (d && m.kind !== 'sys') m.exp = m.ts + d * 1000;
  db.messages.push(m);
  link(m.from, m.to);
  save();
  const payload = { msg: pub(m), name: db.users[m.from].name };
  pushTo(m.to, 'msg', payload);
  pushTo(m.from, 'msg', payload);
  if (!hasVisible(m.to)) pushUser(m.to, 'msg', m.from);
}

/* ------------------------------------------ süreli mesajların silinmesi */
function sweepExpired() {
  const now = Date.now();
  const dead = new Map();   // 'a|b' ya da 'g:id' -> id listesi
  db.messages = db.messages.filter((m) => {
    if (m.exp && m.exp <= now) { wipeFile(m); const k = m.from + '>' + m.to; (dead.get(k) || dead.set(k, []).get(k)).push(m.id); return false; }
    return true;
  });
  const deadG = new Map();
  db.gmsgs = db.gmsgs.filter((m) => {
    if (m.exp && m.exp <= now) { wipeFile(m); (deadG.get(m.g) || deadG.set(m.g, []).get(m.g)).push(m.id); return false; }
    return true;
  });
  if (!dead.size && !deadG.size) return;
  save();
  for (const [k, ids] of dead) {
    const [a, b] = k.split('>');
    pushTo(a, 'deleted', { ids, scope: 'me', with: b });
    pushTo(b, 'deleted', { ids, scope: 'me', with: a });
  }
  for (const [gid, ids] of deadG) { const g = db.groups[gid]; if (g) toGroup(g, 'gdeleted', { ids, scope: 'me', g: gid }); }
}
setInterval(sweepExpired, 15 * 1000);
setTimeout(sweepExpired, 2000);

/* ------------------------------------------------------ API işleyici */
async function handleApi(req, res, url) {
  const route = url.pathname;
  const method = req.method;

  // ---- kayıt
  if (route === '/api/register' && method === 'POST') {
    if (limited('reg|' + clientIp(req), 10, 3600 * 1000)) return fail(res, 429, 'Çok fazla deneme. Biraz sonra tekrar dene.');
    const b = await readBody(req);
    const username = String(b.username || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (process.env.INVITE_CODE && String(b.invite || '').trim() !== process.env.INVITE_CODE) return fail(res, 403, 'Davet kodu yanlış ya da eksik.');
    if (limited('reg-all', 40, 3600 * 1000)) return fail(res, 429, 'Çok fazla kayıt. Biraz sonra tekrar dene.');
    if (!USER_RE.test(username)) return fail(res, 400, 'Kullanıcı adı 3-20 karakter olmalı; sadece küçük harf (a-z), rakam ve _ kullan.');
    if (password.length < 8 || password.length > 100) return fail(res, 400, 'Şifre en az 8 karakter olmalı.');
    if (db.users[username]) return fail(res, 409, 'Bu kullanıcı adı alınmış, başka bir tane dene.');
    const salt = crypto.randomBytes(16).toString('hex');
    db.users[username] = {
      username,
      name: cleanText(b.name, 30) || username,
      salt,
      hash: hashPassword(password, salt),
      created: Date.now(),
      lastSeen: 0,
    };
    save();
    return json(res, 200, { token: newSession(username) });
  }

  // ---- giriş
  if (route === '/api/login' && method === 'POST') {
    const b = await readBody(req);
    const username = String(b.username || '').trim().toLowerCase();
    if (limited('login|' + clientIp(req) + '|' + username, 15, 600 * 1000)) return fail(res, 429, 'Çok fazla deneme. 10 dakika sonra tekrar dene.');
    if (limited('login-user|' + username, 40, 600 * 1000)) return fail(res, 429, 'Çok fazla deneme. 10 dakika sonra tekrar dene.');
    const user = db.users[username];
    if (!user || !verifyPassword(String(b.password || ''), user)) return fail(res, 401, 'Kullanıcı adı veya şifre hatalı.');
    return json(res, 200, { token: newSession(username) });
  }

  if (route === '/api/version' && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return json(res, 200, { build: buildId() });
  }

  // ---- genel ayar (kimlik gerekmez)
  if (route === '/api/config' && method === 'GET') {
    return json(res, 200, { iceServers: iceServers(), vapidKey: VAPID.pub, gifs: !!GIPHY_KEY, maxUpload: MAX_UPLOAD });
  }

  // ---- profil / grup fotoğrafı (herkese açık, adrese göre)
  if (route.startsWith('/api/avatar/') && (method === 'GET' || method === 'HEAD')) {
    const key = route.slice('/api/avatar/'.length);
    const ok = /^g_[a-f0-9]{10}$/.test(key) ? (db.groups[key.slice(2)] && db.groups[key.slice(2)].av) : (/^[a-z0-9_]{3,20}$/.test(key) && db.users[key] && db.users[key].av);
    if (!ok) { res.writeHead(404); return res.end(); }
    fs.readFile(avPath(key), (err, buf) => {
      if (err) { res.writeHead(404); return res.end(); }
      const t = buf[0] === 0x89 ? 'image/png' : (buf[0] === 0xff ? 'image/jpeg' : 'image/webp');
      res.writeHead(200, { 'Content-Type': t, 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Length': buf.length, 'X-Content-Type-Options': 'nosniff' });
      res.end(method === 'HEAD' ? undefined : buf);
    });
    return;
  }

  // ---- bundan sonrası giriş ister
  const s = auth(req, url);
  if (!s) return fail(res, 401, 'Oturum geçersiz.');
  const me = s.user;

  if (route === '/api/stream' && method === 'GET') return openStream(req, res, url, s);

  if (route === '/api/logout' && method === 'POST') {
    delete db.sessions[s.token];
    save();
    return json(res, 200, { ok: true });
  }

  if (route === '/api/me' && method === 'GET') {
    const u = db.users[me];
    return json(res, 200, { user: { username: me, name: u.name, av: u.av || 0, mode: u.pm || 'online', text: u.stx || '' }, chats: chatsFor(me), nicks: db.nicks[me] || {}, freqIn: db.freq.filter((r) => r.to === me && db.users[r.from]).map((r) => ({ user: r.from, name: db.users[r.from].name, av: db.users[r.from].av || 0, ts: r.ts })), freqOut: db.freq.filter((r) => r.from === me).map((r) => r.to) });
  }

  if (route === '/api/nick' && method === 'POST') {
    const b = await readBody(req);
    const target = String(b.user || '').toLowerCase();
    if (!db.users[target] || target === me) return fail(res, 400, 'Geçersiz kişi.');
    const nick = cleanText(b.nick, 30);
    if (!db.nicks[me]) db.nicks[me] = {};
    if (nick) db.nicks[me][target] = nick; else delete db.nicks[me][target];
    if (!Object.keys(db.nicks[me]).length) delete db.nicks[me];
    save();
    pushTo(me, 'nick', { user: target, nick: nick || '' });
    return json(res, 200, { ok: true, nick: nick || '' });
  }

  // süreli mesajlar: 1:1 için iki taraf da, grup için yalnızca yönetici değiştirir
  if (route === '/api/disappear' && method === 'POST') {
    const b = await readBody(req);
    const secs = DIS_OPTS.includes(Number(b.secs)) ? Number(b.secs) : 0;
    const chat = String(b.chat || '').toLowerCase();
    const myName = db.users[me].name;
    const text = secs ? myName + ' süreli mesajları ' + DIS_LABEL[secs] + ' olarak ayarladı. Bundan sonraki mesajlar bu süre sonunda silinir.' : myName + ' süreli mesajları kapattı.';
    if (chat.startsWith('g:')) {
      const g = gOf(chat.slice(2));
      if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
      if (g.owner !== me) return fail(res, 403, 'Süreli mesajları yalnızca grup yöneticisi ayarlayabilir.');
      if ((g.dis || 0) !== secs) {
        if (secs) g.dis = secs; else delete g.dis;
        save();
        toGroup(g, 'group', { group: pubGroup(g) });
        sysMsg(g, me, text);
      }
      return json(res, 200, { ok: true, secs });
    }
    if (!db.users[chat] || chat === me) return fail(res, 400, 'Geçersiz kişi.');
    const k = pairKey(me, chat);
    if ((db.dis[k] || 0) !== secs) {
      if (secs) db.dis[k] = secs; else delete db.dis[k];
      const m = { id: crypto.randomBytes(8).toString('hex'), cid: '', from: me, to: chat, text, kind: 'sys', ts: Date.now(), status: 'read' };
      db.messages.push(m);
      link(me, chat);
      save();
      const payload = { msg: pub(m), name: myName };
      pushTo(me, 'msg', payload); pushTo(chat, 'msg', payload);
      pushTo(me, 'dis', { chat, secs }); pushTo(chat, 'dis', { chat: me, secs });
    }
    return json(res, 200, { ok: true, secs });
  }

  // sohbeti sessize al / sesini aç
  if (route === '/api/mute' && method === 'POST') {
    const b = await readBody(req);
    const chat = String(b.chat || '').toLowerCase();
    const okChat = chat.startsWith('g:') ? inGroup(gOf(chat.slice(2)), me) : (db.users[chat] && chat !== me);
    if (!okChat) return fail(res, 400, 'Geçersiz sohbet.');
    const list = new Set(db.mutes[me] || []);
    if (b.mute) list.add(chat); else list.delete(chat);
    if (list.size) db.mutes[me] = [...list]; else delete db.mutes[me];
    save();
    pushTo(me, 'mute', { chat, mute: !!b.mute });
    return json(res, 200, { ok: true, mute: !!b.mute });
  }

  // bu kişiyle olan sohbeti benden sil
  if (route === '/api/chat/delete' && method === 'POST') {
    const b = await readBody(req);
    const other = String(b.user || '').toLowerCase();
    if (!db.users[other] || other === me) return fail(res, 400, 'Geçersiz kişi.');
    for (const m of db.messages) {
      if ((m.from === me && m.to === other) || (m.from === other && m.to === me)) {
        m.hid = m.hid || [];
        if (!m.hid.includes(me)) m.hid.push(me);
      }
    }
    db.messages = db.messages.filter((m) => {
      if (m.hid && m.hid.includes(m.from) && m.hid.includes(m.to)) { wipeFile(m); return false; }
      return true;
    });
    save();
    pushTo(me, 'chatdel', { user: other });
    return json(res, 200, { ok: true });
  }

  // arkadaşlık: istek gönder / iptal et / arkadaşlıktan çıkar (Discord gibi karşılıklı onaylı)
  if (route === '/api/friend' && method === 'POST') {
    if (limited('fr|' + me, 60, 60 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const b = await readBody(req);
    const target = String(b.user || '').toLowerCase();
    if (!db.users[target] || target === me) return fail(res, 400, 'Geçersiz kişi.');
    if (!b.add) {
      const had = isFriendOf(me, target);
      removeFriendship(me, target);
      db.freq = db.freq.filter((r) => !((r.from === me && r.to === target) || (r.from === target && r.to === me)));
      save();
      pushTo(me, 'friend', { user: target, friend: false }); pushTo(me, 'freqdone', { user: target });
      if (had) pushTo(target, 'friend', { user: me, friend: false });
      pushTo(target, 'freqdone', { user: me });
      return json(res, 200, { ok: true, state: 'none' });
    }
    if (isFriendOf(me, target)) return json(res, 200, { ok: true, state: 'friends' });
    // karşı taraf zaten bana istek göndermişse doğrudan kabul
    if (db.freq.some((r) => r.from === target && r.to === me)) { acceptFriend(me, target); return json(res, 200, { ok: true, state: 'friends' }); }
    if (db.freq.some((r) => r.from === me && r.to === target)) return json(res, 200, { ok: true, state: 'sent' });
    if (db.freq.filter((r) => r.from === me).length >= 50) return fail(res, 400, 'Bekleyen çok fazla isteğin var.');
    const r = { from: me, to: target, ts: Date.now(), n: false };
    db.freq.push(r);
    save();
    const mu = db.users[me];
    pushTo(me, 'freqout', { user: target });
    pushTo(target, 'freq', { user: me, name: mu.name, av: mu.av || 0, ts: r.ts });
    if (!hasVisible(target)) pushUser(target, 'msg');
    return json(res, 200, { ok: true, state: 'sent' });
  }

  if (route === '/api/friend/respond' && method === 'POST') {
    const b = await readBody(req);
    const from = String(b.user || '').toLowerCase();
    const idx = db.freq.findIndex((r) => r.from === from && r.to === me);
    if (idx < 0) return fail(res, 404, 'İstek bulunamadı.');
    if (b.accept) { acceptFriend(me, from); return json(res, 200, { ok: true, state: 'friends' }); }
    db.freq.splice(idx, 1);
    save();
    pushTo(me, 'freqdone', { user: from }); pushTo(from, 'freqdone', { user: me });
    return json(res, 200, { ok: true, state: 'none' });
  }

  if (route === '/api/user' && method === 'GET') {
    const name = String(url.searchParams.get('u') || '').toLowerCase();
    const u = db.users[name];
    if (!u) return fail(res, 404, 'Kullanıcı bulunamadı.');
    const p = presence(name);
    return json(res, 200, { username: name, name: u.name, av: u.av || 0, online: p.online, lastSeen: p.lastSeen, mode: p.mode, text: p.text });
  }

  if (route === '/api/search' && method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    if (q.length < 3) return json(res, 200, { users: [] });
    const out = [];
    for (const name of Object.keys(db.users)) {
      if (name === me || !name.startsWith(q)) continue;
      const p = presence(name);
      out.push({ username: name, name: db.users[name].name, av: db.users[name].av || 0, online: p.online, lastSeen: p.lastSeen, mode: p.mode, text: p.text });
      if (out.length >= 10) break;
    }
    return json(res, 200, { users: out });
  }

  if (route === '/api/history' && method === 'GET') {
    const w = String(url.searchParams.get('with') || '').toLowerCase();
    const pg = pageOf(db.messages, (m) => ((m.from === me && m.to === w) || (m.from === w && m.to === me)) && !hiddenFor(m, me), pub, url);
    return json(res, 200, { messages: pg.list, more: pg.more, pins: pinsOfDM(me, w) });
  }

  if (route === '/api/send' && method === 'POST') {
    if (limited('send|' + me, 120, 60 * 1000)) return fail(res, 429, 'Çok hızlı mesaj gönderiyorsun.');
    const b = await readBody(req);
    const to = String(b.to || '').toLowerCase();
    if (!db.users[to] || to === me) return fail(res, 400, 'Alıcı bulunamadı.');
    const text = String(b.text == null ? '' : b.text).replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    if (text.length > 4000) return fail(res, 400, 'Mesaj çok uzun.');

    let file = null;
    if (b.mygif) {
      file = copyMyGif(me, b.mygif, to);
      if (!file) return fail(res, 400, 'GIF bulunamadı.');
    } else if (b.gif && typeof b.gif.url === 'string') {
      const bp = builtinGif(b.gif.url);
      if (bp) file = { url: bp, mime: 'image/gif', name: 'GIF', size: 0, w: toInt(b.gif.w, 5000), h: toInt(b.gif.h, 5000) };
      else {
        try {
          const u = new URL(b.gif.url);
          if (u.protocol === 'https:' && /(^|\.)giphy\.com$/.test(u.hostname)) {
            file = { url: u.href, mime: 'image/gif', name: 'GIF', size: 0, w: toInt(b.gif.w, 5000), h: toInt(b.gif.h, 5000) };
          }
        } catch (e) { /* */ }
      }
      if (!file) return fail(res, 400, 'Geçersiz GIF.');
    }
    if (!text && !file) return fail(res, 400, 'Mesaj boş.');

    const m = {
      id: crypto.randomBytes(8).toString('hex'),
      cid: String(b.cid || '').slice(0, 40),
      from: me,
      to,
      text,
      kind: file ? 'image' : (b.kind === 'call' ? 'call' : 'text'),
      ts: Date.now(),
      status: isOnline(to) ? 'delivered' : 'sent',
    };
    if (file) m.file = file;
    const rp = replyDM(me, to, b.reply); if (rp) m.rp = rp;
    deliver(m);
    return json(res, 200, { msg: pub(m) });
  }

  // ---- mesaj iletme: gördüğün bir mesajı en fazla 5 sohbete gönder
  if (route === '/api/forward' && method === 'POST') {
    const b = await readBody(req);
    const id = String(b.id || '').slice(0, 40);
    let src = db.messages.find((x) => x.id === id && (x.from === me || x.to === me));
    if (!src) src = db.gmsgs.find((x) => x.id === id && inGroup(gOf(x.g), me));
    if (!src || hiddenFor(src, me) || src.deleted || src.kind === 'sys' || src.kind === 'call') return fail(res, 404, 'Mesaj iletilemiyor.');
    const targets = [...new Set((Array.isArray(b.to) ? b.to : []).map(String))].slice(0, 5);
    const valid = targets.filter((t) => t.startsWith('g:') ? inGroup(gOf(t.slice(2)), me) : (t !== me && !!db.users[t]));
    if (!valid.length) return fail(res, 400, 'Alıcı bulunamadı.');
    let sent = 0;
    for (const to of valid) {
      if (limited('send|' + me, 120, 60 * 1000)) break;
      const file = src.file ? forwardFile(me, src.file, to) : null;
      if (src.file && !file) continue;
      const m = { id: crypto.randomBytes(8).toString('hex'), cid: '', from: me, text: src.text || '', kind: src.kind, ts: Date.now(), fwd: 1 };
      if (file) m.file = file;
      if (to.startsWith('g:')) { const g = gOf(to.slice(2)); m.g = g.id; m.rb = []; addGmsg(g, m); }
      else { m.to = to; m.status = isOnline(to) ? 'delivered' : 'sent'; deliver(m); }
      sent++;
    }
    if (!sent) return fail(res, 400, 'İletilemedi.');
    return json(res, 200, { ok: true, count: sent });
  }

  if (route === '/api/upload' && method === 'POST') {
    if (limited('up|' + me, 30, 60 * 1000)) return fail(res, 429, 'Çok hızlı dosya gönderiyorsun.');
    return receiveUpload(req, res, me, url);
  }

  if (route.startsWith('/api/file/') && (method === 'GET' || method === 'HEAD')) {
    const id = route.slice('/api/file/'.length);
    const rec = /^[a-f0-9]{24}$/.test(id) ? db.files[id] : null;
    const gOk = rec && typeof rec.to === 'string' && rec.to.startsWith('g:') && inGroup(gOf(rec.to.slice(2)), me);
    if (!rec || (rec.from !== me && rec.to !== me && !gOk)) return fail(res, 404, 'Dosya bulunamadı.');
    return serveUploaded(req, res, rec, id);
  }

  // ---- kendi GIF'lerim (kişiye özel koleksiyon, her cihazdan görünür)
  if (route === '/api/mygifs' && method === 'GET') {
    const list = (db.mygifs[me] || []).filter((g) => fs.existsSync(path.join(UP_DIR, g.id)));
    return json(res, 200, { gifs: list.map((g) => ({ id: g.id, w: g.w, h: g.h, name: g.name })) });
  }
  if (route === '/api/mygif' && method === 'POST') {
    if (limited('mg|' + me, 30, 600 * 1000)) return fail(res, 429, 'Çok sık GIF ekliyorsun.');
    const list = db.mygifs[me] || (db.mygifs[me] = []);
    if (list.length >= MAX_MYGIF_COUNT) return fail(res, 400, 'En fazla ' + MAX_MYGIF_COUNT + ' GIF ekleyebilirsin. Birkaçını sil.');
    let buf;
    try { buf = await readRaw(req, MAX_MYGIF); } catch (e) { return fail(res, 413, 'GIF çok büyük (en fazla 5 MB).'); }
    const mime = gifMime(buf);
    if (!mime) return fail(res, 400, 'Sadece GIF, WebP, PNG ya da JPG eklenebilir.');
    const id = crypto.randomBytes(12).toString('hex');
    try { fs.mkdirSync(UP_DIR, { recursive: true }); fs.writeFileSync(path.join(UP_DIR, id), buf); } catch (e) { return fail(res, 500, 'Kaydedilemedi.'); }
    const g = { id, mime, name: cleanText(url.searchParams.get('name'), 60) || 'GIF', w: toInt(url.searchParams.get('w'), 5000), h: toInt(url.searchParams.get('h'), 5000), ts: Date.now() };
    list.push(g);
    save();
    return json(res, 200, { gif: { id: g.id, w: g.w, h: g.h, name: g.name } });
  }
  if (route.startsWith('/api/mygif/') && (method === 'GET' || method === 'HEAD')) {
    const id = route.slice('/api/mygif/'.length);
    const g = /^[a-f0-9]{24}$/.test(id) ? (db.mygifs[me] || []).find((x) => x.id === id) : null;
    if (!g) return fail(res, 404, 'GIF bulunamadı.');
    const fp = path.join(UP_DIR, id);
    return fs.stat(fp, (err, st) => {
      if (err || !st.isFile()) return fail(res, 404, 'GIF bulunamadı.');
      res.writeHead(200, { 'Content-Type': g.mime, 'Content-Length': st.size, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      if (method === 'HEAD') return res.end();
      fs.createReadStream(fp).on('error', () => res.destroy()).pipe(res);
    });
  }
  if (route === '/api/mygif/delete' && method === 'POST') {
    const b = await readBody(req);
    const list = db.mygifs[me] || [];
    const i = list.findIndex((x) => x.id === String(b.id));
    if (i < 0) return fail(res, 404, 'GIF bulunamadı.');
    const [g] = list.splice(i, 1);
    fs.unlink(path.join(UP_DIR, g.id), () => {});
    if (!list.length) delete db.mygifs[me];
    save();
    return json(res, 200, { ok: true });
  }

  if (route === '/api/gifs' && method === 'GET') {
    if (!GIPHY_KEY) return json(res, 200, { gifs: [], more: false, next: 0 });
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 60);
    const offset = Math.min(4000, Math.max(0, parseInt(url.searchParams.get('offset'), 10) || 0));
    const ep = q ? 'search' : 'trending';
    const api = 'https://api.giphy.com/v1/gifs/' + ep + '?api_key=' + encodeURIComponent(GIPHY_KEY) +
      '&limit=9&offset=' + offset + '&rating=pg-13' + (q ? '&q=' + encodeURIComponent(q) : '');
    try {
      const r = await fetch(api);
      const j = await r.json();
      const gifs = (j.data || []).map((g) => {
        const im = g.images || {};
        const big = im.fixed_height || im.original || {};
        const small = im.fixed_height_small || im.fixed_height || {};
        return { url: big.url, preview: small.url, w: parseInt(big.width, 10) || 0, h: parseInt(big.height, 10) || 0 };
      }).filter((g) => g.url && g.preview);
      const pg = j.pagination || {};
      const got = (j.data || []).length;
      const next = offset + got;
      return json(res, 200, { gifs, next, more: got > 0 && next < (pg.total_count || 0) && next < 4000 });
    } catch (e) {
      return json(res, 200, { gifs: [], more: false, next: offset });
    }
  }

  // ---- mesajı düzenle (sadece kendi metin mesajın, süre sınırı yok)
  if (route === '/api/edit' && method === 'POST') {
    if (limited('edit|' + me, 60, 60 * 1000)) return fail(res, 429, 'Çok sık düzenliyorsun.');
    const b = await readBody(req);
    const id = String(b.id || '').slice(0, 40);
    const text = String(b.text == null ? '' : b.text).replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    let m = null, g = null;
    for (let i = db.messages.length - 1; i >= 0; i--) if (db.messages[i].id === id) { m = db.messages[i]; break; }
    if (!m) { for (let i = db.gmsgs.length - 1; i >= 0; i--) if (db.gmsgs[i].id === id) { m = db.gmsgs[i]; g = gOf(m.g); break; } }
    if (!m || m.from !== me || (g && !inGroup(g, me))) return fail(res, 404, 'Mesaj bulunamadı.');
    if (m.deleted || m.kind !== 'text') return fail(res, 400, 'Bu mesaj düzenlenemez.');
    if (!text) return fail(res, 400, 'Mesaj boş olamaz.');
    if (text.length > 4000) return fail(res, 400, 'Mesaj çok uzun.');
    if (text === m.text) return json(res, 200, { ok: true, edited: m.edited || 0, text });
    m.text = text; m.edited = Date.now();
    save();
    if (g) toGroup(g, 'gedit', { g: g.id, id, text, edited: m.edited });
    else {
      pushTo(m.to, 'edit', { id, with: m.from, text, edited: m.edited });
      pushTo(me, 'edit', { id, with: m.to, text, edited: m.edited });
    }
    return json(res, 200, { ok: true, edited: m.edited, text });
  }

  // ---- mesajı sabitle / sabitten kaldır (sohbet başına en fazla 3)
  if (route === '/api/pin' && method === 'POST') {
    if (limited('pin|' + me, 60, 60 * 1000)) return fail(res, 429, 'Çok sık işlem yapıyorsun.');
    const b = await readBody(req);
    const id = String(b.id || '').slice(0, 40);
    const pin = !!b.pin;
    let m = null, g = null;
    for (let i = db.messages.length - 1; i >= 0; i--) { const x = db.messages[i]; if (x.id === id) { if (x.from === me || x.to === me) m = x; break; } }
    if (!m) { for (let i = db.gmsgs.length - 1; i >= 0; i--) { const x = db.gmsgs[i]; if (x.id === id) { g = gOf(x.g); if (inGroup(g, me)) m = x; break; } } }
    if (!m || hiddenFor(m, me)) return fail(res, 404, 'Mesaj bulunamadı.');
    if (m.deleted || m.kind === 'sys' || m.kind === 'call' || m.kind === 'deleted') return fail(res, 400, 'Bu mesaj sabitlenemez.');
    if (pin && !m.pin) {
      const arr = g ? db.gmsgs : db.messages;
      const same = g ? (x) => x.g === g.id : (x) => (x.from === m.from && x.to === m.to) || (x.from === m.to && x.to === m.from);
      let n = 0;
      for (const x of arr) if (x.pin && !x.deleted && same(x)) n++;
      if (n >= MAX_PINS) return fail(res, 400, 'En fazla ' + MAX_PINS + ' mesaj sabitleyebilirsin. Önce birinin sabitini kaldır.');
      m.pin = { by: me, ts: Date.now() };
    } else if (!pin) delete m.pin;
    save();
    const payload = { id, pin: m.pin ? m.pin.ts : 0, by: me };
    if (g) toGroup(g, 'gpinned', Object.assign({ g: g.id }, payload));
    else {
      pushTo(m.from, 'pinned', Object.assign({ with: m.to }, payload));
      pushTo(m.to, 'pinned', Object.assign({ with: m.from }, payload));
    }
    return json(res, 200, { ok: true, pin: payload.pin });
  }

  // ---- mesaj silme: scope "me" = sadece benden, "all" = herkesten (sadece gönderen)
  if (route === '/api/delete' && method === 'POST') {
    const b = await readBody(req);
    const ids = new Set((Array.isArray(b.ids) ? b.ids : []).slice(0, 100).map(String));
    const scope = b.scope === 'all' ? 'all' : 'me';
    const done = {};
    for (const m of db.messages) {
      if (!ids.has(m.id) || (m.from !== me && m.to !== me)) continue;
      const other = m.from === me ? m.to : m.from;
      if (scope === 'all') {
        if (m.from !== me || m.kind === 'call' || m.deleted) continue;
        wipeFile(m);
        m.deleted = true; delete m.pin; m.text = ''; m.kind = 'deleted'; delete m.file;
      } else {
        m.hid = m.hid || [];
        if (!m.hid.includes(me)) m.hid.push(me);
      }
      (done[other] = done[other] || []).push(m.id);
    }
    // iki taraf da sildiyse kaydı tamamen kaldır
    db.messages = db.messages.filter((m) => {
      if (m.hid && m.hid.includes(m.from) && m.hid.includes(m.to)) { wipeFile(m); return false; }
      return true;
    });
    save();
    for (const other of Object.keys(done)) {
      pushTo(me, 'deleted', { ids: done[other], scope, with: other });
      if (scope === 'all') pushTo(other, 'deleted', { ids: done[other], scope, with: me });
    }
    return json(res, 200, { ok: true, count: Object.values(done).reduce((n, a) => n + a.length, 0) });
  }


  // ---- profil: ad + fotoğraf
  // Destek: adres ve anahtar yalnızca sunucu ortam değişkenlerinde durur, istemciye hiç gitmez
  if (route === '/api/support' && method === 'POST') {
    if (limited('sup|' + me, 3, 3600 * 1000) || limited('sup-all', 80, 24 * 3600 * 1000)) return fail(res, 429, 'Çok fazla destek mesajı. Daha sonra tekrar dene.');
    const b = await readBody(req);
    const text = String(b.text || '').trim().slice(0, 2000);
    if (text.length < 5) return fail(res, 400, 'Mesaj çok kısa.');
    const { RESEND_API_KEY: key, SUPPORT_EMAIL: to } = process.env;
    if (!key || !to) return fail(res, 503, 'Destek şu an kurulu değil.');
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'Lafla Destek <onboarding@resend.dev>', to: [to], subject: 'Lafla destek: @' + me,
          text: text + '\n\nGönderen: @' + me + '\nİletişim: ' + (cleanText(b.contact, 100) || '-') }),
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) { console.error('Destek maili gönderilemedi:', r.status, await r.text()); throw new Error('mail'); }
    } catch (e) { return fail(res, 502, 'Mesaj gönderilemedi, biraz sonra tekrar dene.'); }
    return json(res, 200, { ok: true });
  }

  if (route === '/api/status' && method === 'POST') {
    if (limited('st|' + me, 30, 60 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const b = await readBody(req);
    const pm = ['online', 'dnd', 'off'].includes(b.mode) ? b.mode : 'online';
    const stx = cleanText(b.text, 60);
    const u = db.users[me];
    if (pm === 'online') delete u.pm; else u.pm = pm;
    if (stx) u.stx = stx; else delete u.stx;
    if (pm !== 'off' && isActive(me)) announced.add(me);
    save();
    broadcastPresence(me);
    pushTo(me, 'mystatus', { mode: pm, text: stx });
    return json(res, 200, { ok: true, mode: pm, text: stx });
  }

  if (route === '/api/profile' && method === 'POST') {
    const b = await readBody(req);
    const n = cleanText(b.name, 30);
    if (!n) return fail(res, 400, 'İsim boş olamaz.');
    db.users[me].name = n;
    save();
    announceProfile(me);
    return json(res, 200, { ok: true, name: n });
  }
  if (route === '/api/avatar' && (method === 'POST' || method === 'DELETE')) {
    if (limited('av|' + me, 20, 600 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const gid = String(url.searchParams.get('g') || '');
    const grp = gid ? gOf(gid) : null;
    if (gid && !inGroup(grp, me)) return fail(res, 403, 'Bu grupta değilsin.');
    const key = grp ? 'g_' + grp.id : me;
    const holder = grp || db.users[me];
    if (method === 'DELETE') {
      holder.av = 0; fs.unlink(avPath(key), () => {});
    } else {
      let buf;
      try { buf = await readRaw(req, 400 * 1024); } catch (e) { return fail(res, 413, 'Fotoğraf çok büyük.'); }
      if (buf.length < 100 || !AV_MAGIC(buf)) return fail(res, 400, 'Geçersiz fotoğraf.');
      try { fs.mkdirSync(UP_DIR, { recursive: true }); fs.writeFileSync(avPath(key), buf); } catch (e) { return fail(res, 500, 'Kaydedilemedi.'); }
      holder.av = Date.now();
    }
    save();
    if (grp) { toGroup(grp, 'group', { group: pubGroup(grp) }); }
    else announceProfile(me);
    return json(res, 200, { ok: true, av: holder.av });
  }

  // ---- gruplar
  if (route === '/api/group/create' && method === 'POST') {
    if (limited('gc|' + me, 10, 600 * 1000)) return fail(res, 429, 'Çok fazla grup oluşturdun.');
    const b = await readBody(req);
    const name = cleanText(b.name, 40);
    if (!name) return fail(res, 400, 'Grup adı yaz.');
    const set = new Set([me]);
    (Array.isArray(b.members) ? b.members : []).slice(0, 40).forEach((u) => { u = String(u).toLowerCase(); if (db.users[u]) set.add(u); });
    if (set.size < 2) return fail(res, 400, 'En az bir kişi seç.');
    if (set.size > 30) return fail(res, 400, 'Bir grupta en fazla 30 kişi olabilir.');
    const g = { id: crypto.randomBytes(5).toString('hex'), name, owner: me, members: [...set], created: Date.now(), av: 0 };
    db.groups[g.id] = g;
    save();
    toGroup(g, 'group', { group: pubGroup(g) });
    sysMsg(g, me, db.users[me].name + ' grubu oluşturdu');
    return json(res, 200, { group: pubGroup(g) });
  }
  if (route === '/api/group/update' && method === 'POST') {
    const b = await readBody(req);
    const g = gOf(b.g);
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const myName = db.users[me].name;
    if (b.leave) {
      gcallLeave(g, me);
      g.members = g.members.filter((u) => u !== me);
      pushTo(me, 'group', { removed: g.id });
      if (!g.members.length) { delete db.groups[g.id]; db.gmsgs = db.gmsgs.filter((m) => { if (m.g === g.id) { wipeFile(m); return false; } return true; }); fs.unlink(avPath('g_' + g.id), () => {}); save(); return json(res, 200, { ok: true }); }
      if (g.owner === me) g.owner = g.members[0];
      save();
      toGroup(g, 'group', { group: pubGroup(g) });
      sysMsg(g, me, myName + ' gruptan ayrıldı');
      return json(res, 200, { ok: true });
    }
    if (typeof b.name === 'string') {
      const n = cleanText(b.name, 40);
      if (n && n !== g.name) { g.name = n; sysMsg(g, me, myName + ' grup adını "' + n + '" yaptı'); }
    }
    const added = [];
    (Array.isArray(b.add) ? b.add : []).slice(0, 30).forEach((u) => {
      u = String(u).toLowerCase();
      if (db.users[u] && !g.members.includes(u) && g.members.length < 30) { g.members.push(u); added.push(u); }
    });
    const removed = [];
    if (g.owner === me) (Array.isArray(b.remove) ? b.remove : []).slice(0, 30).forEach((u) => {
      u = String(u).toLowerCase();
      if (u !== me && g.members.includes(u)) { g.members = g.members.filter((x) => x !== u); removed.push(u); }
    });
    save();
    removed.forEach((u) => gcallLeave(g, u));
    removed.forEach((u) => pushTo(u, 'group', { removed: g.id }));
    toGroup(g, 'group', { group: pubGroup(g) });
    if (added.length) sysMsg(g, me, myName + ' ekledi: ' + added.map((u) => db.users[u].name).join(', '));
    if (removed.length) sysMsg(g, me, myName + ' çıkardı: ' + removed.map((u) => (db.users[u] ? db.users[u].name : u)).join(', '));
    return json(res, 200, { group: pubGroup(g) });
  }
  // ---- grup araması (sesli / görüntülü / ekran paylaşma)
  if (route === '/api/gcall/join' && method === 'POST') {
    if (limited('gcj|' + me, 40, 60 * 1000)) return fail(res, 429, 'Çok fazla deneme.');
    const b = await readBody(req);
    const g = gOf(b.g);
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const device = String(b.device || '').slice(0, 20);
    let c = gcalls.get(g.id), fresh = false;
    if (!c) { c = { started: Date.now(), by: me, type: b.type === 'video' ? 'video' : 'audio', parts: new Map() }; gcalls.set(g.id, c); fresh = true; }
    const ex = c.parts.get(me);
    if (ex && ex.device !== device && Date.now() - ex.ts < 25000) return fail(res, 409, 'Bu aramaya zaten başka cihazından katılmışsın.');
    if (!ex && c.parts.size >= GCALL_MAX) return fail(res, 400, 'Arama dolu (en fazla ' + GCALL_MAX + ' kişi).');
    const peers = [...c.parts.keys()].filter((u) => u !== me);
    c.parts.set(me, { device, ts: Date.now() });
    if (fresh) {
      sysMsg(g, me, db.users[me].name + ' grup aramasını başlattı');
      const ring = { g: g.id, gname: g.name, by: me, byName: db.users[me].name, type: c.type, ts: Date.now() };
      for (const u of g.members) {
        if (u === me) continue;
        gring.set(u, ring);
        pushTo(u, 'gring', ring);
        if (!hasVisible(u)) pushUser(u, 'call');
      }
    } else if (!ex) {
      gring.delete(me);
    }
    gcallPush(g);
    return json(res, 200, { peers, call: gcallInfo(g.id), max: GCALL_MAX });
  }
  if (route === '/api/gcall/leave' && method === 'POST') {
    const b = await readBody(req);
    const g = gOf(b.g);
    if (g && inGroup(g, me)) gcallLeave(g, me);
    return json(res, 200, { ok: true });
  }
  if (route === '/api/gcall/ping' && method === 'POST') {
    const b = await readBody(req);
    const c = gcalls.get(String(b.g || ''));
    const p = c && c.parts.get(me);
    if (!p || p.device !== String(b.device || '').slice(0, 20)) return json(res, 200, { in: false });
    p.ts = Date.now();
    return json(res, 200, { in: true, users: [...c.parts.keys()] });
  }
  if (route === '/api/gcall/signal' && method === 'POST') {
    if (limited('gcs|' + me, 1500, 60 * 1000)) return fail(res, 429, 'Çok fazla istek.');
    const b = await readBody(req);
    const c = gcalls.get(String(b.g || ''));
    const to = String(b.to || '').toLowerCase();
    const d = b.data;
    if (!c || !c.parts.has(me) || !c.parts.has(to) || to === me) return fail(res, 400, 'Aramada değilsin.');
    if (!d || ['offer', 'answer', 'ice', 'media', 'watch'].indexOf(d.type) < 0) return fail(res, 400, 'Geçersiz sinyal.');
    if (JSON.stringify(d).length > 30000) return fail(res, 400, 'Sinyal çok büyük.');
    pushTo(to, 'gsignal', { g: String(b.g), from: me, data: d });
    return json(res, 200, { ok: true });
  }

  // grubu sil: sadece kuran kişi (yönetici)
  if (route === '/api/group/delete' && method === 'POST') {
    const b = await readBody(req);
    const g = gOf(b.g);
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    if (g.owner !== me) return fail(res, 403, 'Grubu sadece kuran kişi silebilir.');
    const members = g.members.slice();
    gcalls.delete(g.id);
    delete db.groups[g.id];
    db.gmsgs = db.gmsgs.filter((m) => { if (m.g === g.id) { wipeFile(m); return false; } return true; });
    fs.unlink(avPath('g_' + g.id), () => {});
    save();
    members.forEach((u) => pushTo(u, 'group', { removed: g.id }));
    return json(res, 200, { ok: true });
  }
  // davet bağlantısı kodu (üyeler görür, sadece yönetici yeniler)
  if (route === '/api/group/invite' && method === 'POST') {
    const b = await readBody(req);
    const g = gOf(b.g);
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    if (b.reset && g.owner !== me) return fail(res, 403, 'Bağlantıyı sadece yönetici yenileyebilir.');
    if (!g.invite || b.reset) { g.invite = crypto.randomBytes(9).toString('hex'); save(); }
    return json(res, 200, { code: g.invite });
  }
  // davet koduyla gruba katıl
  if (route === '/api/group/join' && method === 'POST') {
    if (limited('gj|' + me, 20, 600 * 1000)) return fail(res, 429, 'Çok fazla deneme.');
    const b = await readBody(req);
    const code = String(b.code || '');
    const g = /^[a-f0-9]{18}$/.test(code) ? Object.values(db.groups).find((x) => x.invite === code) : null;
    if (!g) return fail(res, 404, 'Davet bağlantısı geçersiz ya da yenilenmiş.');
    if (inGroup(g, me)) return json(res, 200, { group: pubGroup(g), already: true });
    if (g.members.length >= 30) return fail(res, 400, 'Bu grup dolu (en fazla 30 kişi).');
    g.members.push(me);
    save();
    toGroup(g, 'group', { group: pubGroup(g) });
    sysMsg(g, me, db.users[me].name + ' bağlantıyla katıldı');
    return json(res, 200, { group: pubGroup(g) });
  }
  // grup içinde mesaj ara
  if (route === '/api/gsearch' && method === 'GET') {
    const g = gOf(url.searchParams.get('g'));
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const q = String(url.searchParams.get('q') || '').trim().toLocaleLowerCase('tr');
    if (q.length < 2) return json(res, 200, { results: [] });
    const out = [];
    for (let i = db.gmsgs.length - 1; i >= 0 && out.length < 60; i--) {
      const m = db.gmsgs[i];
      if (m.g !== g.id || m.deleted || m.kind === 'sys' || hiddenFor(m, me) || !m.text) continue;
      if (m.text.toLocaleLowerCase('tr').includes(q)) out.push({ id: m.id, from: m.from, name: db.users[m.from] ? db.users[m.from].name : m.from, text: m.text.slice(0, 200), ts: m.ts });
    }
    return json(res, 200, { results: out });
  }
  if (route === '/api/ghistory' && method === 'GET') {
    const g = gOf(url.searchParams.get('g'));
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const pg = pageOf(db.gmsgs, (m) => m.g === g.id && !hiddenFor(m, me), pubG, url);
    return json(res, 200, { messages: pg.list, more: pg.more, pins: pinsOfG(me, g.id), group: pubGroup(g) });
  }
  if (route === '/api/gsend' && method === 'POST') {
    if (limited('send|' + me, 120, 60 * 1000)) return fail(res, 429, 'Çok hızlı mesaj gönderiyorsun.');
    const b = await readBody(req);
    const g = gOf(b.g);
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const text = String(b.text == null ? '' : b.text).replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    if (text.length > 4000) return fail(res, 400, 'Mesaj çok uzun.');
    let file = null;
    if (b.mygif) {
      file = copyMyGif(me, b.mygif, 'g:' + g.id);
      if (!file) return fail(res, 400, 'GIF bulunamadı.');
    } else if (b.gif && typeof b.gif.url === 'string') {
      const bp = builtinGif(b.gif.url);
      if (bp) file = { url: bp, mime: 'image/gif', name: 'GIF', size: 0, w: toInt(b.gif.w, 5000), h: toInt(b.gif.h, 5000) };
      else {
        try {
          const u = new URL(b.gif.url);
          if (u.protocol === 'https:' && /(^|\.)giphy\.com$/.test(u.hostname)) file = { url: u.href, mime: 'image/gif', name: 'GIF', size: 0, w: toInt(b.gif.w, 5000), h: toInt(b.gif.h, 5000) };
        } catch (e) { /* */ }
      }
      if (!file) return fail(res, 400, 'Geçersiz GIF.');
    }
    if (!text && !file) return fail(res, 400, 'Mesaj boş.');
    const m = { id: crypto.randomBytes(8).toString('hex'), cid: String(b.cid || '').slice(0, 40), g: g.id, from: me, text, kind: file ? 'image' : 'text', ts: Date.now(), rb: [] };
    if (file) m.file = file;
    const rp = replyG(me, g.id, b.reply); if (rp) m.rp = rp;
    addGmsg(g, m);
    return json(res, 200, { msg: pubG(m) });
  }
  if (route === '/api/gread' && method === 'POST') {
    const b = await readBody(req);
    const g = gOf(b.g);
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const ids = [];
    for (let i = db.gmsgs.length - 1; i >= 0; i--) {
      const m = db.gmsgs[i];
      if (m.g !== g.id || m.from === me || m.kind === 'sys') continue;
      m.rb = m.rb || [];
      if (!m.rb.includes(me)) { m.rb.push(me); ids.push(m.id); }
    }
    if (ids.length) { save(); toGroup(g, 'gread', { g: g.id, ids, user: me }, me); }
    pushTo(me, 'readsync', { with: 'g:' + g.id });
    return json(res, 200, { ok: true });
  }
  if (route === '/api/gdelete' && method === 'POST') {
    const b = await readBody(req);
    const g = gOf(b.g);
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const ids = new Set((Array.isArray(b.ids) ? b.ids : []).slice(0, 100).map(String));
    const scope = b.scope === 'all' ? 'all' : 'me';
    const done = [];
    for (const m of db.gmsgs) {
      if (m.g !== g.id || !ids.has(m.id) || m.kind === 'sys') continue;
      if (scope === 'all') {
        if (m.from !== me && g.owner !== me) continue;
        if (m.deleted) continue;
        wipeFile(m); m.deleted = true; delete m.pin; m.text = ''; m.kind = 'deleted'; delete m.file;
      } else { m.hid = m.hid || []; if (!m.hid.includes(me)) m.hid.push(me); }
      done.push(m.id);
    }
    save();
    if (done.length) {
      if (scope === 'all') toGroup(g, 'gdeleted', { g: g.id, ids: done, scope });
      else pushTo(me, 'gdeleted', { g: g.id, ids: done, scope });
    }
    return json(res, 200, { ok: true, count: done.length });
  }
  if (route === '/api/gtyping' && method === 'POST') {
    const b = await readBody(req);
    const g = gOf(b.g);
    if (inGroup(g, me)) toGroup(g, 'gtyping', { g: g.id, from: me, name: db.users[me].name }, me);
    return json(res, 200, { ok: true });
  }

  if (route === '/api/read' && method === 'POST') {
    const b = await readBody(req);
    const w = String(b.with || '').toLowerCase();
    const ids = [];
    for (let i = db.messages.length - 1; i >= 0; i--) {
      const m = db.messages[i];
      if (m.from === w && m.to === me && m.status !== 'read') { m.status = 'read'; ids.push(m.id); }
    }
    if (ids.length) { save(); pushTo(w, 'status', { ids, status: 'read', with: me }); }
    pushTo(me, 'readsync', { with: w });
    return json(res, 200, { ok: true });
  }

  if (route === '/api/typing' && method === 'POST') {
    const b = await readBody(req);
    const to = String(b.to || '').toLowerCase();
    if (db.users[to] && to !== me) pushTo(to, 'typing', { from: me });
    return json(res, 200, { ok: true });
  }

  // sayfa görünür mü (görünür değilse bildirim gönderilir)
  if (route === '/api/vis' && method === 'POST') {
    const b = await readBody(req);
    const dev = String(b.device || '').slice(0, 20);
    const set = conns.get(me);
    if (set) for (const c of [...set]) if (c.device === dev) {
      c.visible = !!b.visible; c.busy = !!b.busy;
      if (b.bye) { try { c.res.end(); } catch (e) { /* */ } }   // uygulama kapandı: bağlantıyı hemen düşür → anında çevrimdışı
    }
    syncActive(me);
    return json(res, 200, { ok: true });
  }

  // bildirim aboneliği
  if (route === '/api/push/subscribe' && method === 'POST') {
    const b = await readBody(req);
    const sub = b.subscription;
    if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1000 || !/^https:\/\//.test(sub.endpoint)) return fail(res, 400, 'Geçersiz abonelik.');
    for (const u of Object.keys(db.push)) {
      db.push[u] = db.push[u].filter((x) => x.endpoint !== sub.endpoint);
    }
    const list = db.push[me] || [];
    list.push({ endpoint: sub.endpoint, ts: Date.now() });
    db.push[me] = list.slice(-10);
    save();
    return json(res, 200, { ok: true });
  }
  if (route === '/api/push/unsubscribe' && method === 'POST') {
    const b = await readBody(req);
    db.push[me] = (db.push[me] || []).filter((x) => x.endpoint !== String(b.endpoint || ''));
    save();
    return json(res, 200, { ok: true });
  }

  // service worker bildirim gösterirken neyi göstereceğini buradan öğrenir
  if (route === '/api/peek' && method === 'GET') {
    const groups = new Map();
    for (const m of db.messages) {
      if (m.to !== me || m.status === 'read' || isMuted(me, m.from)) continue;
      let g = groups.get(m.from);
      if (!g) { g = { user: m.from, name: db.users[m.from] ? db.users[m.from].name : m.from, count: 0, text: '' }; groups.set(m.from, g); }
      g.count++;
      g.text = previewOf(m).slice(0, 140);
    }
    for (const r of db.freq) {
      if (r.to !== me || r.n || !db.users[r.from]) continue;
      r.n = true;
      groups.set('fr:' + r.from, { user: r.from, name: db.users[r.from].name, count: 1, text: 'seni arkadaş olarak eklemek istiyor' });
    }
    for (const g of Object.values(db.groups)) {
      if (!inGroup(g, me) || isMuted(me, 'g:' + g.id)) continue;
      let n = 0, last = null;
      for (const m of db.gmsgs) if (m.g === g.id && m.from !== me && m.kind !== 'sys' && !m.deleted && !(m.rb || []).includes(me) && !hiddenFor(m, me)) { n++; last = m; }
      if (n) groups.set('g:' + g.id, { user: 'g:' + g.id, name: g.name, count: n, text: ((db.users[last.from] ? db.users[last.from].name : last.from) + ': ' + previewOf(last)).slice(0, 140) });
    }
    const gr = gring.get(me);
    const grc = gr && Date.now() - gr.ts < 45000 && gcalls.has(gr.g) && !gcalls.get(gr.g).parts.has(me) ? gr : null;
    const pc = freshPending(me);
    if (!pc && grc) return json(res, 200, { items: [], call: { from: 'g:' + grc.g, name: grc.gname + ' · ' + grc.byName, type: grc.type } });
    const call = pc ? { from: pc.from, name: db.users[pc.from] ? db.users[pc.from].name : pc.from, type: pc.type } : null;
    return json(res, 200, { items: [...groups.values()].slice(0, 5), call });
  }

  if (route === '/api/signal' && method === 'POST') {
    if (limited('sig|' + me, 400, 60 * 1000)) return fail(res, 429, 'Çok fazla istek.');
    const b = await readBody(req);
    const to = String(b.to || '').toLowerCase();
    const d = b.data;
    const okTypes = ['offer', 'answer', 'ice', 'hangup', 'reject', 'busy', 'taken', 'media', 'watch'];
    if (!db.users[to] || !d || okTypes.indexOf(d.type) < 0) return fail(res, 400, 'Geçersiz sinyal.');
    if (JSON.stringify(d).length > 20000) return fail(res, 400, 'Sinyal çok büyük.');

    if (d.type === 'offer') {
      pendingCalls.set(to, { from: me, callId: String(d.callId || ''), offer: d, ices: [], ts: Date.now(), type: d.callType === 'video' ? 'video' : 'audio' });
      if (!hasVisible(to)) pushUser(to, 'call');
    } else if (d.type === 'ice') {
      const p = pendingCalls.get(to);
      if (p && p.from === me && p.callId === d.callId && p.ices.length < 80) p.ices.push(d);
    } else if (d.type === 'hangup') {
      const p = pendingCalls.get(to);
      if (p && p.from === me && p.callId === d.callId) pendingCalls.delete(to);
    }
    if (['answer', 'reject', 'busy', 'taken'].indexOf(d.type) >= 0) {
      const p = pendingCalls.get(me);
      if (p && p.callId === d.callId) pendingCalls.delete(me);
    }

    pushTo(to, 'signal', { from: me, data: d });
    return json(res, 200, { ok: true });
  }

  return fail(res, 404, 'Bulunamadı.');
}

/* ------------------------------------------------------ statik dosya */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};
// index.html içeriğinin özeti: istemci "yeni sürüm var mı" diye bununla karşılaştırır
let buildCache = { m: 0, id: '' };
function buildId() {
  try {
    const f = path.join(PUBLIC_DIR, 'index.html');
    const st = fs.statSync(f);
    if (st.mtimeMs !== buildCache.m) buildCache = { m: st.mtimeMs, id: crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex').slice(0, 12) };
    return buildCache.id;
  } catch (e) { return ''; }
}
// statik dosyalar bellekte tutulur (değişince yenilenir) ve metin dosyaları bir kez sıkıştırılır:
// her istekte diskten okuma, özet hesaplama ve sıkıştırma yapılmaz, işlemci boşa harcanmaz
const staticCache = new Map();
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);
function staticEntry(file, rel, cb) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return cb(null);
    const hit = staticCache.get(file);
    if (hit && hit.m === st.mtimeMs && hit.s === st.size) return cb(hit);
    fs.readFile(file, (err2, buf) => {
      if (err2) return cb(null);
      const ext = path.extname(file).toLowerCase();
      const ent = { m: st.mtimeMs, s: st.size, buf, gz: null, big: st.size > 2 * 1024 * 1024 };
      if (rel === '/index.html') {
        const id = buildId();
        if (id) ent.buf = Buffer.from(buf.toString('utf8').replace(/<head[^>]*>/i, (m) => m + '<meta name="build" content="' + id + '">'));
      }
      if (COMPRESSIBLE.has(ext) && ent.buf.length > 1024) { try { ent.gz = zlib.gzipSync(ent.buf, { level: 9 }); } catch (e) { ent.gz = null; } }
      if (!ent.big && staticCache.size < 200) staticCache.set(file, ent);
      cb(ent);
    });
  });
}
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  staticEntry(file, rel, (ent) => {
    if (!ent) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Bulunamadı'); }
    const ext = path.extname(file).toLowerCase();
    const longCache = (rel.startsWith('/gifpack/') && ext === '.gif') || (rel.startsWith('/bg/') && ext === '.webp') || rel.startsWith('/vendor/');
    const useGz = ent.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const body = useGz ? ent.gz : ent.buf;
    const h = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': longCache ? 'public, max-age=604800' : 'no-cache',   // hazır GIF, duvar kağıdı ve vendor dosyaları her açılışta tekrar inmesin
      'Content-Length': body.length,
      'Vary': 'Accept-Encoding',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'microphone=(self), camera=(self), display-capture=(self)',
    };
    if (useGz) h['Content-Encoding'] = 'gzip';
    res.writeHead(200, h);
    res.end(body);
  });
}


/* ------------------------------------------- kalıcı yedek (GitHub Gist) */
/* Ücretsiz sunucu uyuyup diski silince hesaplar/arkadaşlar/mesajlar kaybolmasın diye
 * data.json özel (secret) bir Gist'e yedeklenir, sunucu boş açılırsa oradan geri yüklenir.
 *   BACKUP_GITHUB_TOKEN = GitHub token (sadece "gist" izni)
 *   BACKUP_GIST_ID      = yedek Gist'in kimliği (yoksa ilk açılışta otomatik oluşturulur, loga yazılır)
 */
const BK_TOKEN = process.env.BACKUP_GITHUB_TOKEN || '';
let BK_ID = process.env.BACKUP_GIST_ID || '';
const BK_ON = !!BK_TOKEN;
const BK_API = process.env.BACKUP_API || 'https://api.github.com';
const BK_HEAD = { Authorization: 'Bearer ' + BK_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'sohbet-backup', 'Content-Type': 'application/json' };
let bkTimer = null, bkBusy = false, bkDirty = false, bkLastHash = '';
function scheduleBackup() {
  if (!BK_ON) return;
  bkDirty = true;
  if (bkTimer) return;
  bkTimer = setTimeout(() => { bkTimer = null; runBackup(); }, 30000); // en sık 30 sn'de bir
}
// profil / grup fotoğrafları da yedeğe girer (disk silinince kaybolmasın)
const AV_KEY_RE = /^(g_[a-f0-9]{10}|[a-z0-9_]{3,20})$/;
function avatarBundle() {
  const out = {};
  const add = (key) => { try { out[key] = fs.readFileSync(avPath(key)).toString('base64'); } catch (e) { /* dosya yok */ } };
  for (const u of Object.keys(db.users)) if (db.users[u].av) add(u);
  for (const g of Object.values(db.groups)) if (g.av) add('g_' + g.id);
  return JSON.stringify(out);
}
let bkAvHash = '';
async function runBackup() {
  if (!BK_ON || bkBusy || !bkDirty) return;
  bkBusy = true; bkDirty = false;
  try {
    const content = JSON.stringify(db);
    const h = crypto.createHash('sha1').update(content).digest('hex');
    if (h === bkLastHash) return;
    const files = { 'sohbet-data.json': { content } };
    let avContent = '', avHash = '';
    try {
      avContent = avatarBundle();
      avHash = crypto.createHash('sha1').update(avContent).digest('hex');
      if (avHash !== bkAvHash) files['sohbet-avatars.json'] = { content: avContent };
    } catch (e) { console.error('Fotoğraf yedeği hazırlanamadı:', e.message); }
    let r;
    if (BK_ID) r = await fetch(BK_API + '/gists/' + BK_ID, { method: 'PATCH', headers: BK_HEAD, body: JSON.stringify({ files }) });
    else r = await fetch(BK_API + '/gists', { method: 'POST', headers: BK_HEAD, body: JSON.stringify({ description: 'sohbet yedek', public: false, files }) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (!BK_ID) { BK_ID = j.id; console.log('Yedek Gist oluşturuldu. Ortam değişkeni olarak ekle: BACKUP_GIST_ID=' + BK_ID); }
    bkLastHash = h;
    if (files['sohbet-avatars.json']) bkAvHash = avHash;
  } catch (e) {
    bkDirty = true; console.error('Yedek hatası:', e.message);
  } finally { bkBusy = false; }
}
async function restoreBackup() {
  if (!BK_ON || !BK_ID) return false;
  try {
    const r = await fetch(BK_API + '/gists/' + BK_ID, { headers: BK_HEAD });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const f = j.files && j.files['sohbet-data.json'];
    if (!f) return false;
    let text = f.content;
    if (f.truncated || !text) { const rr = await fetch(f.raw_url, { headers: { Authorization: 'Bearer ' + BK_TOKEN } }); text = await rr.text(); }
    applyRaw(JSON.parse(text));
    try {
      const af = j.files['sohbet-avatars.json'];
      if (af) {
        let at = af.content;
        if (af.truncated || !at) { const ra = await fetch(af.raw_url, { headers: { Authorization: 'Bearer ' + BK_TOKEN } }); at = await ra.text(); }
        const bundle = JSON.parse(at);
        fs.mkdirSync(UP_DIR, { recursive: true });
        let n = 0;
        for (const key of Object.keys(bundle)) {
          if (!AV_KEY_RE.test(key)) continue;
          const buf = Buffer.from(String(bundle[key]), 'base64');
          if (buf.length < 100 || buf.length > 400 * 1024 || !AV_MAGIC(buf)) continue;
          if (!fs.existsSync(avPath(key))) { fs.writeFileSync(avPath(key), buf); n++; }
        }
        console.log('Yedekten ' + n + ' profil fotoğrafı geri yüklendi.');
      }
    } catch (e) { console.error('Fotoğraf geri yükleme hatası:', e.message); }
    contactIdx.clear();
    db.messages.forEach((m) => link(m.from, m.to));
    saveNow();
    console.log('Yedekten geri yüklendi: ' + Object.keys(db.users).length + ' kullanıcı, ' + db.messages.length + ' mesaj.');
    return true;
  } catch (e) { console.error('Geri yükleme hatası:', e.message); return false; }
}

/* ------------------------------------------- arka plan "uyanık tut" botu */
/* Sunucu kendi dış adresine düzenli istek atar; böylece boşta kalıp uyumaz.
 * Adres: KEEPALIVE_URL, yoksa Render'ın verdiği RENDER_EXTERNAL_URL, yoksa PUBLIC_URL. */
function startKeepAlive() {
  const target = (process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '').replace(/\/+$/, '');
  if (!target) return;
  const every = Math.max(1, parseInt(process.env.KEEPALIVE_MIN, 10) || 4) * 60 * 1000; // varsayılan 4 dk
  const tick = () => { fetch(target + '/healthz', { headers: { 'User-Agent': 'sohbet-keepalive' } }).catch(() => {}); };
  setTimeout(tick, 15000).unref();
  setInterval(tick, every).unref();
}

/* ------------------------------------------------------------ sunucu */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end('ok'); }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!res.headersSent) fail(res, e && e.message === 'too large' ? 413 : 400, 'Geçersiz istek.');
    else try { res.end(); } catch (x) { /* */ }
  }
});
server.keepAliveTimeout = 65000;

if (require.main === module) {
  (async () => {
    if (BK_ON && BK_ID && Object.keys(db.users).length === 0) await restoreBackup();
    else if (BK_ON) { bkDirty = true; runBackup(); }
  })().then(() => { server.requestTimeout = 0; /* büyük dosya yüklemesi 5 dk'da kesilmesin */ return server.listen(PORT, () => {
    startKeepAlive();
    console.log('Sohbet çalışıyor: http://localhost:' + PORT);
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const n of nets[name] || []) {
        if (n.family === 'IPv4' && !n.internal) console.log('Aynı Wi-Fi\'daki telefon/bilgisayar: http://' + n.address + ':' + PORT);
      }
    }
    if (!process.env.VAPID_PUBLIC_KEY) {
      console.log('Bildirim anahtarı (isteğe bağlı, sabitlemek için VAPID_PUBLIC_KEY ve VAPID_PRIVATE_KEY olarak ayarla):');
      console.log('  VAPID_PUBLIC_KEY=' + VAPID.pub);
      console.log('  VAPID_PRIVATE_KEY=' + (db.vapid ? db.vapid.d : '(ortam değişkeninden)'));
    }
  }); });
}
module.exports = { server, db, VAPID, vapidAuth };
