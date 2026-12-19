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
/* sunucu rolleri: yetki listesi (ayrıntı için aşağıdaki 'roller ve yetkiler' bölümüne bak) */
const PERMS = ['admin', 'server', 'roles', 'channels', 'kick', 'invite', 'messages', 'announce'];
const ROLE_MAX = 25;
const EVERYONE_DEFAULT = ['invite'];
const db = { users: {}, sessions: {}, messages: [], files: {}, push: {}, vapid: null, groups: {}, servers: {}, gmsgs: [], nicks: {}, friends: {}, freq: [], dis: {}, mutes: {}, nlv: {}, mygifs: {}, sounds: {}, sndTrash: [], vbk: '', vbkIds: {} };
function applyRaw(raw) {
  db.users = raw.users || {};
  db.sessions = raw.sessions || {};
  db.messages = raw.messages || [];
  db.files = raw.files || {};
  db.push = raw.push || {};
  db.vapid = raw.vapid || null;
  db.groups = raw.groups || {};
  db.servers = raw.servers || {};
  Object.values(db.servers).forEach((x) => { try { sRoles(x); } catch (e) { /* */ } });
  db.gmsgs = raw.gmsgs || [];
  db.nicks = raw.nicks || {};
  db.friends = raw.friends || {};
  db.freq = Array.isArray(raw.freq) ? raw.freq : [];
  db.dis = raw.dis || {};
  db.mutes = raw.mutes || {};
  db.nlv = raw.nlv || {};
  db.mygifs = raw.mygifs || {};
  db.sounds = raw.sounds || {};
  db.sndTrash = Array.isArray(raw.sndTrash) ? raw.sndTrash : [];
  db.vbk = raw.vbk || '';
  db.vbkIds = raw.vbkIds || {};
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
        announced.delete(u); acts.delete(u);
        if (db.users[u]) db.users[u].lastSeen = Date.now();
        save();
        broadcastPresence(u);
      }
    }, HIDE_GRACE_MS));
  }
}
const acts = new Map();   // kullanıcı -> { n: oyun adı, t: başlangıç zamanı (0 = süreyi gizle) }; kalıcı değil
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
    act: (!hide && announced.has(u) && acts.get(u)) || null,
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
  for (const other of set) pushTo(other, 'presence', { user: u, online: p.online, lastSeen: p.lastSeen, mode: p.mode, text: p.text, act: p.act });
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
/* bildirim seviyesi: 'all' bütün mesajlar (varsayılan) | 'men' sadece @bahsetmeler (eski "sessize al") | 'none' hiçbir şey.
 * db.nlv[kullanıcı][sohbet] = { l, until? }  until geçince kayıt yok sayılır (süreli sessize alma). */
function nlevel(u, chat) {
  const e = db.nlv[u] && db.nlv[u][chat];
  if (e && (!e.until || e.until > Date.now())) return e.l;
  return db.mutes[u] && db.mutes[u].includes(chat) ? 'men' : 'all';
}
function nlUntil(u, chat) {
  const e = db.nlv[u] && db.nlv[u][chat];
  return e && e.until && e.until > Date.now() ? e.until : 0;
}
const isMuted = (u, chat) => nlevel(u, chat) !== 'all';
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
    if (g.ctype !== 'voice') sysMsg(g, c.by, 'Grup araması bitti · ' + fmtMin(Date.now() - c.started));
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
    srv: g.server || '', sname: g.server && db.servers[g.server] ? db.servers[g.server].name : '',
    ctype: g.server ? (g.ctype === 'voice' ? 'voice' : 'text') : '', ro: g.ro ? 1 : 0, icon: g.icon || '', cat: g.cat || '',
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
  const payload = { msg: pubG(m), name: db.users[m.from] ? db.users[m.from].name : m.from, gname: chanLabel(g) };
  toGroup(g, 'gmsg', payload);
  if (m.kind !== 'sys') {
    const ment = mentionSet(m.text, g);
    for (const u of g.members) if (u !== m.from && !hasVisible(u)) pushUser(u, 'msg', 'g:' + g.id, ment.has(u));
  }
}
function sysMsg(g, from, text) {
  addGmsg(g, { id: crypto.randomBytes(8).toString('hex'), cid: '', g: g.id, from, text, kind: 'sys', ts: Date.now(), rb: [] });
}
/* ------------------------------------------------------------- sunucular
 * Bir sunucu = kategoriler + kanallar. Her kanal, sunucuya bağlı
 * bir grup kaydıdır (g.server, g.cat, g.ctype 'text'|'voice', g.ro, g.icon, g.ord).
 * Böylece mesaj, dosya, GIF, sabitleme, arama, @etiket, bildirim, okundu vb. hepsi
 * kanalda hazır çalışır. Sesli kanal = grup araması. */
const SERVER_MAX = 50, SERVER_CHANS = 40, SERVER_CATS = 15;
function sOf(id) { return /^[a-f0-9]{10}$/.test(String(id)) ? db.servers[id] || null : null; }
function inServer(s, u) { return !!s && s.members.includes(u); }
function chansOf(s) { return Object.values(db.groups).filter((g) => g.server === s.id).sort((a, b) => (a.ord || 0) - (b.ord || 0)); }
function chanLabel(g) { return g.server && db.servers[g.server] ? db.servers[g.server].name + ' › ' + (g.ctype === 'voice' ? '' : '#') + g.name : g.name; }
function cleanIcon(v) {
  const t = String(v == null ? '' : v).replace(/\s/g, '');
  const cp = Array.from(t);
  if (!cp.length || cp.length > 8 || /[\p{L}\p{N}<>&"'\\]/u.test(t) || t.length > 24) return '';
  return t;
}
function pubChan(g) { return { g: g.id, name: g.name, icon: g.icon || '', type: g.ctype === 'voice' ? 'voice' : 'text', ro: g.ro ? 1 : 0, cat: g.cat || '', ord: g.ord || 0 }; }
/* ---- roller ve yetkiler 
 * s.owner = Kurucu: her şeye yetkisi var, sunucuyu silebilir, sahipliği devredebilir.
 * s.roles = roller, EN YÜKSEKTEN EN DÜŞÜĞE sıralı: { id, name, color, perms[], hoist }.
 * s.mr    = { kullanıcı: [rolId, ...] }, s.ev = @everyone (herkesin) yetkileri.
 * Sıra (hiyerarşi): kimse kendi en yüksek rolünden yüksek ya da eşit bir rolü / üyeyi yönetemez.
 * Kurucu hiyerarşinin üstündedir. 'admin' yetkisi (Yönetici) tüm yetkileri verir ama
 * sunucuyu silmeyi ve sahipliği devretmeyi vermez (sadece Kurucu). */
function sRoles(s) {
  if (!Array.isArray(s.roles)) s.roles = [];
  if (!s.mr || typeof s.mr !== 'object' || Array.isArray(s.mr)) s.mr = {};
  if (!Array.isArray(s.ev)) s.ev = EVERYONE_DEFAULT.slice();
  return s;
}
function cleanPerms(v) {
  const out = [];
  (Array.isArray(v) ? v : []).forEach((p) => { p = String(p); if (PERMS.includes(p) && !out.includes(p)) out.push(p); });
  return out;
}
function cleanColor(v) { v = String(v == null ? '' : v).trim(); return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : ''; }
function roleOf(s, id) { return s.roles.find((r) => r.id === id) || null; }
function userRoleIds(s, u) {
  sRoles(s);
  const have = s.mr[u];
  return Array.isArray(have) ? s.roles.filter((r) => have.includes(r.id)).map((r) => r.id) : [];
}
function roleRank(s, u) {   // küçük sayı = yüksek. Kurucu -1, rolü olmayan Infinity
  if (s.owner === u) return -1;
  sRoles(s);
  const have = s.mr[u] || [];
  let best = Infinity;
  s.roles.forEach((r, i) => { if (have.includes(r.id) && i < best) best = i; });
  return best;
}
function can(s, u, perm) {
  if (!s || !inServer(s, u)) return false;
  if (s.owner === u) return true;
  sRoles(s);
  if (s.ev.includes(perm)) return true;
  const have = s.mr[u] || [];
  for (const r of s.roles) if (have.includes(r.id) && (r.perms.includes('admin') || r.perms.includes(perm))) return true;
  return false;
}
function outranks(s, me, target) { return roleRank(s, me) < roleRank(s, target); }
function chanCan(g, u, perm) {
  if (g.server) return can(db.servers[g.server], u, perm);
  return g.owner === u;
}
function nextOwner(s) {
  let best = null, br = Infinity;
  for (const u of s.members) { const r = roleRank(s, u); if (best === null || r < br) { best = u; br = r; } }
  return best;
}
function pubRole(r) { return { id: r.id, name: r.name, color: r.color || '', perms: r.perms.slice(), hoist: r.hoist ? 1 : 0 }; }
function pubServer(s) {
  sRoles(s);
  return {
    s: s.id, name: s.name, icon: s.icon || '', owner: s.owner, created: s.created,
    cats: s.cats.map((c) => ({ id: c.id, name: c.name })),
    chans: chansOf(s).map(pubChan),
    roles: s.roles.map(pubRole), ev: s.ev.slice(),
    members: s.members.map((u) => ({ u, name: db.users[u] ? db.users[u].name : u, av: db.users[u] ? db.users[u].av || 0 : 0, r: userRoleIds(s, u) })),
  };
}
function toServer(s, event, data, except) { for (const u of s.members) if (u !== except) pushTo(u, event, data); }
function serverPush(s) { toServer(s, 'server', { server: pubServer(s) }); }
function serversFor(u) { return Object.values(db.servers).filter((s) => inServer(s, u)).map(pubServer); }
function newChan(s, o) {
  const g = {
    id: crypto.randomBytes(5).toString('hex'), name: cleanText(o.name, 40) || 'kanal', owner: s.owner,
    members: s.members.slice(), created: Date.now(), av: 0, server: s.id,
    cat: s.cats.some((c) => c.id === o.cat) ? o.cat : '', ctype: o.type === 'voice' ? 'voice' : 'text',
    ro: o.ro && o.type !== 'voice' ? 1 : 0, icon: cleanIcon(o.icon), ord: ++s.seq,
  };
  db.groups[g.id] = g;
  return g;
}
function newCat(s, name) {
  const c = { id: crypto.randomBytes(3).toString('hex'), name: cleanText(name, 30) || 'Kategori' };
  s.cats.push(c);
  return c;
}
function buildServer(s, template) {
  if (template === 'empty') {
    const c1 = newCat(s, 'GENEL'), c2 = newCat(s, 'SESLİ');
    newChan(s, { name: 'sohbet', icon: '💬', cat: c1.id });
    newChan(s, { name: 'Genel', icon: '🔊', type: 'voice', cat: c2.id });
    return;
  }
  const c1 = newCat(s, 'ÖNEMLİ'), c2 = newCat(s, 'GENEL'), c3 = newCat(s, 'SESLİ');
  newChan(s, { name: 'kurallar', icon: '📜', cat: c1.id, ro: 1 });
  newChan(s, { name: 'duyurular', icon: '📣', cat: c1.id, ro: 1 });
  newChan(s, { name: 'sohbet', icon: '💬', cat: c2.id });
  newChan(s, { name: 'galeri-chat', icon: '📷', cat: c2.id });
  newChan(s, { name: 'bot-komut', icon: '💻', cat: c2.id });
  newChan(s, { name: 'Genel', icon: '🔊', type: 'voice', cat: c3.id });
  newChan(s, { name: 'Müzik', icon: '🎵', type: 'voice', cat: c3.id });
}
function wipeGroup(g) {
  wipeSounds(g.id);
  gcalls.delete(g.id);
  db.gmsgs = db.gmsgs.filter((m) => { if (m.g === g.id) { wipeFile(m); return false; } return true; });
  delete db.groups[g.id];
}
function serverWipe(s) {
  const members = s.members.slice();
  for (const g of chansOf(s)) { wipeGroup(g); members.forEach((u) => pushTo(u, 'group', { removed: g.id })); }
  delete db.servers[s.id];
  wipeSounds(s.id);
  members.forEach((u) => pushTo(u, 'server', { removed: s.id }));
  save();
}
function firstTextChan(s) { return chansOf(s).find((g) => g.ctype !== 'voice') || null; }
function serverAddMember(s, u, announce) {
  if (s.members.includes(u)) return false;
  s.members.push(u);
  const chans = chansOf(s);
  chans.forEach((g) => { if (!g.members.includes(u)) g.members.push(u); });
  save();
  serverPush(s);
  chans.forEach((g) => pushTo(u, 'group', { group: pubGroup(g) }));
  const ft = firstTextChan(s);
  if (announce && ft) sysMsg(ft, u, db.users[u].name + ' ' + announce);
  return true;
}
function serverDropMember(s, u) {
  for (const g of chansOf(s)) {
    gcallLeave(g, u);
    g.members = g.members.filter((x) => x !== u);
    pushTo(u, 'group', { removed: g.id });
  }
  s.members = s.members.filter((x) => x !== u);
  if (s.mr) delete s.mr[u];
  pushTo(u, 'server', { removed: s.id });
  if (!s.members.length) { serverWipe(s); return; }
  if (s.owner === u) { s.owner = nextOwner(s) || s.members[0]; chansOf(s).forEach((g) => { g.owner = s.owner; }); }
  save();
  serverPush(s);
}
function moveIn(list, id, dir) {
  const i = list.findIndex((x) => x.id === id);
  const j = i + (dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= list.length) return false;
  return [i, j];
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
      muted: isMuted(u, 'g:' + g.id), nl: nlevel(u, 'g:' + g.id), nlu: nlUntil(u, 'g:' + g.id), user: 'g:' + g.id, group: pg, name: chanLabel(g), av: g.av || 0, online: false, lastSeen: 0,
      last: last ? Object.assign(pubG(last), { fromName: db.users[last.from] ? db.users[last.from].name : last.from }) : { id: 'g0', g: g.id, from: g.owner, text: '', kind: 'sys', ts: g.created },
      unread,
    });
  }
  return out;
}
// kişinin adı/fotoğrafı değişince ilgili herkese bildir
/* Lafla Nitro (ücretsiz): avatar çerçevesi f, profil arka planı b (+ özel renkler g1/g2), isim stili c, profil efekti e, rozet x, Nitro Plus p (+ imza sesi s) */
function cleanNx(b) {
  const id = (v) => (typeof v === 'string' && /^[a-z0-9_]{1,16}$/.test(v) ? v : '');
  const hex = (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : '');
  b = b && typeof b === 'object' ? b : {};
  const o = {};
  const f = id(b.f), bg = id(b.b), c = id(b.c), e = id(b.e);
  if (f) o.f = f; if (bg) o.b = bg; if (c) o.c = c; if (e) o.e = e;
  if (bg === 'custom') { const g1 = hex(b.g1), g2 = hex(b.g2); if (g1 && g2) { o.g1 = g1; o.g2 = g2; } else delete o.b; }
  const fn = id(b.fn); if (fn) o.fn = fn;
  if (c === 'ozel') { const nc = hex(b.nc); if (nc) o.nc = nc; else delete o.c; }
  if (b.x) o.x = 1;
  if (b.p) { o.p = 1; const snd = id(b.s); if (snd) o.s = snd; const be = id(b.be); if (be) o.be = be; }   // Nitro Plus: imza sesi
  return Object.keys(o).length ? o : null;
}
/* herkese gösterilen Nitro verisi: ayarlar + (varsa) yüklenen arka plan resminin sürümü */
function nxOf(u) {
  const usr = db.users[u];
  if (!usr || (!usr.nx && !usr.bn)) return null;
  const o = Object.assign({}, usr.nx || {});
  if (usr.bn) o.bn = usr.bn;
  return o;
}
function nxAll() {
  const out = {};
  for (const u of Object.keys(db.users)) { const o = nxOf(u); if (o) out[u] = o; }
  return out;
}
function announceProfile(u) {
  const usr = db.users[u];
  const data = { user: u, name: usr.name, av: usr.av || 0, nx: nxOf(u) };
  const targets = new Set([u]);
  (contactIdx.get(u) || new Set()).forEach((x) => targets.add(x));
  for (const g of Object.values(db.groups)) if (inGroup(g, u)) g.members.forEach((x) => targets.add(x));
  for (const s of Object.values(db.servers)) if (inServer(s, u)) s.members.forEach((x) => targets.add(x));
  targets.forEach((x) => pushTo(x, 'profile', data));
}
const AV_MAGIC = (b) => (b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && b[1] === 0x50) || b.slice(0, 4).toString() === 'GIF8' || (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP');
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
const MAX_BANNER = 2 * 1024 * 1024;       // profil arka planı resmi / GIF'i
/* ------------------------------------------------ ses paneli (grup ve sunucu aramaları) */
const MAX_SOUND = 7 * 1024 * 1024;        // tek ses en fazla 7 MB
const MAX_SOUND_COUNT = 30;               // grup / sunucu başına
const LAFLA_SOUNDS = { quack: 'quack', airhorn: 'airhorn', cricket: 'cricket', clap: 'golf clap', sadhorn: 'sad horn', badum: 'ba dum tss' };
const PLUS_SOUNDS = { ejder: 'Ejderha kükremesi', kral: 'Kral fanfarı', gok: 'Gök gürültüsü', warp: 'Işık hızı', koro: 'Göksel koro', efsane: 'Efsane vuruşu', anka: 'Anka çığlığı', seviye: 'Seviye atlama', gong: 'Savaş gongu', lazer: 'Lazer', zafer: 'Zafer', robot: 'Robot' };
const soundKey = (g) => g.server || g.id;  // sunucunun tüm sesli kanalları aynı sesleri görür
function soundMime(b) {
  if (b.length < 12) return '';
  const a4 = b.slice(0, 4).toString('latin1');
  if (a4.startsWith('ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && b[1] !== 0xfe)) return (b[1] & 0xf6) === 0xf0 ? 'audio/aac' : 'audio/mpeg';
  if (a4 === 'OggS') return 'audio/ogg';
  if (a4 === 'fLaC') return 'audio/flac';
  if (a4 === 'RIFF' && b.slice(8, 12).toString() === 'WAVE') return 'audio/wav';
  if (b.slice(4, 8).toString() === 'ftyp') return 'audio/mp4';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
  return '';
}
function dropSound(x) {
  fs.unlink(path.join(UP_DIR, 'snd_' + x.id), () => {});
  if (x.bk) db.sndTrash.push(x.bk);        // yedeği de silinsin
}
function wipeSounds(key) {
  for (const x of db.sounds[key] || []) dropSound(x);
  delete db.sounds[key];
  setImmediate(() => soundBackup());
}
/* id'den sesi ve ait olduğu grup/sunucuyu bul; yalnızca üyeye döner */
function findSound(id, me) {
  for (const [key, list] of Object.entries(db.sounds)) {
    const x = list.find((y) => y.id === id);
    if (!x) continue;
    const owner = db.servers[key] || db.groups[key];
    return owner && owner.members.includes(me) ? { key, x, list, owner } : null;
  }
  return null;
}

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
      muted: isMuted(u, c.user), nl: nlevel(u, c.user), nlu: nlUntil(u, c.user),
      dis: disOf1(u, c.user),
      user: c.user,
      name: usr ? usr.name : c.user,
      online: p.online,
      lastSeen: p.lastSeen,
      mode: p.mode,
      text: p.text,
      act: p.act,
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
  if (kind === 'msg' && chat && nlevel(user, chat) === 'none') return;   // bildirimler tamamen kapalı (etiket dahil)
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
          announced.delete(me); acts.delete(me);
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
    if (grp && grp.ro && !chanCan(grp, me, 'announce')) { fail(res, 403, 'Bu kanala sadece yetkili kişiler yazabilir.'); return resolve(); }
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
// açılışta tanı: dosyası diskte olmayan sesli mesaj var mı?
setTimeout(() => {
  const voice = db.messages.concat(db.gmsgs).filter((m) => m.kind === 'audio' && m.file && m.file.id);
  const lost = voice.filter((m) => !db.files[m.file.id] || (!db.vbkIds[m.file.id] && !fs.existsSync(path.join(UP_DIR, m.file.id)))).length;
  if (lost) console.log('UYARI: ' + voice.length + ' sesli mesajdan ' + lost + ' tanesinin dosyası yok. Klasör: ' + UP_DIR);
}, 3000);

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
      const t = buf[0] === 0x89 ? 'image/png' : (buf[0] === 0xff ? 'image/jpeg' : (buf[0] === 0x47 ? 'image/gif' : 'image/webp'));
      res.writeHead(200, { 'Content-Type': t, 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Length': buf.length, 'X-Content-Type-Options': 'nosniff' });
      res.end(method === 'HEAD' ? undefined : buf);
    });
    return;
  }
  // ---- profil arka plan resmi / GIF'i (Nitro, herkese açık)
  if (route.startsWith('/api/banner/') && (method === 'GET' || method === 'HEAD')) {
    const key = route.slice('/api/banner/'.length);
    if (!/^[a-z0-9_]{3,20}$/.test(key) || !db.users[key] || !db.users[key].bn) { res.writeHead(404); return res.end(); }
    fs.readFile(avPath('bn-' + key), (err, buf) => {
      if (err) { res.writeHead(404); return res.end(); }
      const t = buf[0] === 0x89 ? 'image/png' : (buf[0] === 0xff ? 'image/jpeg' : (buf[0] === 0x47 ? 'image/gif' : 'image/webp'));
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
    return json(res, 200, { user: { username: me, name: u.name, av: u.av || 0, mode: u.pm || 'online', text: u.stx || '' }, nx: nxAll(), chats: chatsFor(me), servers: serversFor(me), nicks: db.nicks[me] || {}, freqIn: db.freq.filter((r) => r.to === me && db.users[r.from]).map((r) => ({ user: r.from, name: db.users[r.from].name, av: db.users[r.from].av || 0, ts: r.ts })), freqOut: db.freq.filter((r) => r.from === me).map((r) => r.to) });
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
      if (!chanCan(g, me, 'channels')) return fail(res, 403, 'Süreli mesajları yalnızca yetkili kişiler ayarlayabilir.');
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
    if (db.nlv[me]) { delete db.nlv[me][chat]; if (!Object.keys(db.nlv[me]).length) delete db.nlv[me]; }
    save();
    pushTo(me, 'mute', { chat, mute: !!b.mute });
    pushTo(me, 'notif', { chat, nl: b.mute ? 'men' : 'all', nlu: 0 });
    return json(res, 200, { ok: true, mute: !!b.mute });
  }
  // bildirim ayarı: lvl = 'def' | 'all' | 'men' | 'none'; mins = süreli sessize alma (dakika, 0 = ben açana kadar)
  if (route === '/api/notif' && method === 'POST') {
    const b = await readBody(req);
    const chat = String(b.chat || '').toLowerCase();
    const okChat = chat.startsWith('g:') ? inGroup(gOf(chat.slice(2)), me) : (db.users[chat] && chat !== me);
    if (!okChat) return fail(res, 400, 'Geçersiz sohbet.');
    const lvl = ['def', 'all', 'men', 'none'].includes(b.lvl) ? b.lvl : 'def';
    const mins = Math.max(0, Math.min(parseInt(b.mins, 10) || 0, 60 * 24 * 365));
    const list = new Set(db.mutes[me] || []);
    list.delete(chat);
    if (list.size) db.mutes[me] = [...list]; else delete db.mutes[me];
    db.nlv[me] = db.nlv[me] || {};
    if (lvl === 'def' || lvl === 'all') delete db.nlv[me][chat];
    else db.nlv[me][chat] = mins && lvl === 'none' ? { l: lvl, until: Date.now() + mins * 60000 } : { l: lvl };
    if (!Object.keys(db.nlv[me]).length) delete db.nlv[me];
    save();
    const out = { chat, nl: nlevel(me, chat), nlu: nlUntil(me, chat) };
    pushTo(me, 'notif', out);
    pushTo(me, 'mute', { chat, mute: out.nl !== 'all' });
    return json(res, 200, out);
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

  // arkadaşlık: istek gönder / iptal et / arkadaşlıktan çıkar (karşılıklı onaylı)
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
    return json(res, 200, { username: name, name: u.name, av: u.av || 0, online: p.online, lastSeen: p.lastSeen, mode: p.mode, text: p.text, act: p.act });
  }

  if (route === '/api/search' && method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    if (q.length < 3) return json(res, 200, { users: [] });
    const out = [];
    for (const name of Object.keys(db.users)) {
      if (name === me || !name.startsWith(q)) continue;
      const p = presence(name);
      out.push({ username: name, name: db.users[name].name, av: db.users[name].av || 0, online: p.online, lastSeen: p.lastSeen, mode: p.mode, text: p.text, act: p.act });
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
    const valid = targets.filter((t) => { if (t.startsWith('g:')) { const tg = gOf(t.slice(2)); return inGroup(tg, me) && !(tg.ro && !chanCan(tg, me, 'announce')); } return t !== me && !!db.users[t]; });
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
    if (BK_ON && db.vbk && db.vbkIds[id] && !fs.existsSync(path.join(UP_DIR, id))) await restoreVoice(id);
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

  if (route === '/api/activity' && method === 'POST') {
    if (limited('act|' + me, 40, 60 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const b = await readBody(req);
    const n = cleanText(b.name, 40);
    if (!n) acts.delete(me);
    else { const t = Number(b.t) || 0; acts.set(me, { n, t: t > 0 ? Math.min(t, Date.now()) : 0 }); }
    broadcastPresence(me);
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
  if (route === '/api/nx' && method === 'POST') {
    if (limited('nx|' + me, 60, 600 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const b = await readBody(req);
    const nx = cleanNx(b.nx);
    if (nx) db.users[me].nx = nx; else delete db.users[me].nx;
    save();
    announceProfile(me);
    return json(res, 200, { ok: true, nx: nxOf(me) });
  }
  if (route === '/api/banner' && (method === 'POST' || method === 'DELETE')) {
    if (limited('bn|' + me, 20, 600 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const usr = db.users[me];
    if (method === 'DELETE') { usr.bn = 0; fs.unlink(avPath('bn-' + me), () => {}); }
    else {
      let buf;
      try { buf = await readRaw(req, MAX_BANNER); } catch (e) { return fail(res, 413, 'Resim çok büyük (en fazla 2 MB).'); }
      if (buf.length < 100 || !AV_MAGIC(buf)) return fail(res, 400, 'Geçersiz resim.');
      try { fs.mkdirSync(UP_DIR, { recursive: true }); fs.writeFileSync(avPath('bn-' + me), buf); } catch (e) { return fail(res, 500, 'Kaydedilemedi.'); }
      usr.bn = Date.now();
    }
    save(); announceProfile(me);
    return json(res, 200, { ok: true, bn: usr.bn || 0 });
  }
  if (route === '/api/avatar' && (method === 'POST' || method === 'DELETE')) {
    if (limited('av|' + me, 20, 600 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const gid = String(url.searchParams.get('g') || '');
    const grp = gid ? gOf(gid) : null;
    if (gid && !inGroup(grp, me)) return fail(res, 403, 'Bu grupta değilsin.');
    if (grp && grp.server) return fail(res, 400, 'Kanalların fotoğrafı olmaz.');
    const key = grp ? 'g_' + grp.id : me;
    const holder = grp || db.users[me];
    if (method === 'DELETE') {
      holder.av = 0; fs.unlink(avPath(key), () => {});
    } else {
      let buf;
      try { buf = await readRaw(req, 5 * 1024 * 1024); } catch (e) { return fail(res, 413, 'Fotoğraf çok büyük.'); }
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
    if (g.server) return fail(res, 400, 'Bu bir sunucu kanalı. Üyeleri ve adı sunucu ayarlarından yönet.');
    const myName = db.users[me].name;
    if (b.leave) {
      gcallLeave(g, me);
      g.members = g.members.filter((u) => u !== me);
      pushTo(me, 'group', { removed: g.id });
      if (!g.members.length) { wipeSounds(g.id); delete db.groups[g.id]; db.gmsgs = db.gmsgs.filter((m) => { if (m.g === g.id) { wipeFile(m); return false; } return true; }); fs.unlink(avPath('g_' + g.id), () => {}); save(); return json(res, 200, { ok: true }); }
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
  // ---- ses paneli
  if (route === '/api/sounds' && method === 'GET') {
    const g = gOf(url.searchParams.get('g'));
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const own = g.server ? db.servers[g.server] : g;
    const list = (db.sounds[soundKey(g)] || []).filter((x) => (BK_ON && x.bk) || fs.existsSync(path.join(UP_DIR, 'snd_' + x.id)));
    return json(res, 200, { sounds: list.map((x) => ({ id: x.id, name: x.name, emoji: x.emoji, by: x.by, canDel: x.by === me || own.owner === me })) });
  }
  if (route === '/api/sound' && method === 'POST') {
    if (limited('snd|' + me, 20, 600 * 1000)) return fail(res, 429, 'Çok sık ses ekliyorsun.');
    const g = gOf(url.searchParams.get('g'));
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    const full = () => (db.sounds[soundKey(g)] || []).length >= MAX_SOUND_COUNT;
    if (full()) return fail(res, 400, 'En fazla ' + MAX_SOUND_COUNT + ' ses eklenebilir. Birkaçını sil.');
    let buf;
    try { buf = await readRaw(req, MAX_SOUND); } catch (e) { return fail(res, 413, 'Ses çok büyük (en fazla 7 MB).'); }
    const mime = soundMime(buf);
    if (!mime) return fail(res, 400, 'Sadece ses dosyası eklenebilir (MP3, WAV, OGG, M4A, AAC, FLAC, WebM).');
    if (full()) return fail(res, 400, 'Ses listesi doldu.');
    const id = crypto.randomBytes(12).toString('hex');
    try { fs.mkdirSync(UP_DIR, { recursive: true }); fs.writeFileSync(path.join(UP_DIR, 'snd_' + id), buf); } catch (e) { return fail(res, 500, 'Kaydedilemedi.'); }
    const key = soundKey(g);
    (db.sounds[key] || (db.sounds[key] = [])).push({ id, mime, by: me, name: cleanText(url.searchParams.get('name'), 30) || 'ses', emoji: cleanText(url.searchParams.get('emoji'), 8) || '🎵', ts: Date.now() });
    save();
    await soundBackup();   // yanıt dönmeden yedeklensin
    const added = allSounds().find((y) => y.id === id);
    return json(res, 200, { ok: true, id, kalici: !!(added && added.bk) });
  }
  if (route.startsWith('/api/sound/') && method === 'GET') {
    const f = findSound(route.slice('/api/sound/'.length), me);
    if (!f) return fail(res, 404, 'Ses bulunamadı.');
    const fp = path.join(UP_DIR, 'snd_' + f.x.id);
    if (!fs.existsSync(fp)) await restoreSound(f.x);
    return fs.stat(fp, (err, st) => {
      if (err || !st.isFile()) return fail(res, 404, 'Ses bulunamadı.');
      res.writeHead(200, { 'Content-Type': f.x.mime, 'Content-Length': st.size, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      fs.createReadStream(fp).on('error', () => res.destroy()).pipe(res);
    });
  }
  if (route === '/api/sound/delete' && method === 'POST') {
    const b = await readBody(req);
    const f = findSound(String(b.id || ''), me);
    if (!f) return fail(res, 404, 'Ses bulunamadı.');
    if (f.x.by !== me && f.owner.owner !== me) return fail(res, 403, 'Bu sesi sadece ekleyen ya da yönetici silebilir.');
    f.list.splice(f.list.indexOf(f.x), 1);
    dropSound(f.x);
    if (!f.list.length) delete db.sounds[f.key];
    save();
    soundBackup();
    return json(res, 200, { ok: true });
  }
  if (route === '/api/gcall/sound' && method === 'POST') {
    if (limited('gsnd|' + me, 8, 10 * 1000)) return fail(res, 429, 'Biraz yavaş, çok sık ses çalıyorsun.');
    const b = await readBody(req);
    const g = gOf(b.g);
    const c = g && inGroup(g, me) ? gcalls.get(g.id) : null;
    if (!c || !c.parts.has(me)) return fail(res, 400, 'Ses paneli için aramada olmalısın.');
    const sound = String(b.sound || ''), kind = sound.slice(0, 2), sid = sound.slice(2);
    let name = '';
    if (kind === 'l:' && Object.prototype.hasOwnProperty.call(LAFLA_SOUNDS, sid)) name = LAFLA_SOUNDS[sid];
    else if (kind === 'p:' && Object.prototype.hasOwnProperty.call(PLUS_SOUNDS, sid) && db.users[me].nx && db.users[me].nx.p) name = PLUS_SOUNDS[sid];
    else if (kind === 'c:') { const x = (db.sounds[soundKey(g)] || []).find((y) => y.id === sid); if (x) name = x.emoji + ' ' + x.name; }
    if (!name) return fail(res, 404, 'Ses bulunamadı.');
    for (const u of c.parts.keys()) if (u !== me) pushTo(u, 'gsound', { g: g.id, from: me, sound, name });
    return json(res, 200, { ok: true });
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
    if (fresh && g.ctype === 'voice') {
      // sesli kanal: kimseyi çaldırma, sadece kanal listesinde kimlerin olduğu görünür
    } else if (fresh) {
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

  // ---- sunucular (kategoriler + metin / sesli kanallar)
  if (route === '/api/server/create' && method === 'POST') {
    if (limited('sc|' + me, 6, 600 * 1000)) return fail(res, 429, 'Çok fazla sunucu oluşturdun.');
    const b = await readBody(req);
    const name = cleanText(b.name, 40);
    if (!name) return fail(res, 400, 'Sunucu adı yaz.');
    if (Object.values(db.servers).filter((x) => x.owner === me).length >= 10) return fail(res, 400, 'En fazla 10 sunucu kurabilirsin.');
    const set = new Set([me]);
    (Array.isArray(b.members) ? b.members : []).slice(0, SERVER_MAX).forEach((u) => { u = String(u).toLowerCase(); if (db.users[u]) set.add(u); });
    if (set.size > SERVER_MAX) return fail(res, 400, 'Bir sunucuda en fazla ' + SERVER_MAX + ' kişi olabilir.');
    const s = { id: crypto.randomBytes(5).toString('hex'), name, icon: cleanIcon(b.icon), owner: me, members: [...set], created: Date.now(), cats: [], seq: 0, roles: [], mr: {}, ev: EVERYONE_DEFAULT.slice() };
    db.servers[s.id] = s;
    buildServer(s, b.template === 'empty' ? 'empty' : 'default');
    s.roles.push({ id: crypto.randomBytes(3).toString('hex'), name: 'Yönetici', color: '#ef4444', perms: ['admin'], hoist: 1 });
    if (b.template !== 'empty') s.roles.push({ id: crypto.randomBytes(3).toString('hex'), name: 'Moderatör', color: '#22c55e', perms: ['kick', 'messages', 'announce', 'invite'], hoist: 1 });
    save();
    serverPush(s);
    for (const g of chansOf(s)) toServer(s, 'group', { group: pubGroup(g) });
    return json(res, 200, { server: pubServer(s) });
  }
  if (route === '/api/server/update' && method === 'POST') {
    const b = await readBody(req);
    const s = sOf(b.s);
    if (!inServer(s, me)) return fail(res, 404, 'Sunucu bulunamadı.');
    sRoles(s);
    const owner = s.owner === me;
    if (b.leave) { serverDropMember(s, me); return json(res, 200, { ok: true }); }
    if (typeof b.name === 'string' || typeof b.icon === 'string') {
      if (!can(s, me, 'server')) return fail(res, 403, 'Sunucuyu düzenleme yetkin yok.');
      if (typeof b.name === 'string') { const n = cleanText(b.name, 40); if (n) s.name = n; }
      if (typeof b.icon === 'string') s.icon = cleanIcon(b.icon);
    }
    if (typeof b.transfer === 'string') {
      const t = b.transfer.toLowerCase();
      if (!owner) return fail(res, 403, 'Sahipliği sadece sunucunun kurucusu devredebilir.');
      if (t === me || !s.members.includes(t)) return fail(res, 400, 'Üye bulunamadı.');
      s.owner = t;
      delete s.mr[t];
      chansOf(s).forEach((g) => { g.owner = t; });
      const ft = firstTextChan(s);
      if (ft) sysMsg(ft, me, db.users[me].name + ' sunucunun kurucusunu ' + db.users[t].name + ' yaptı');
    }
    const addList = Array.isArray(b.add) ? b.add : [];
    if (addList.length && !can(s, me, 'invite')) return fail(res, 403, 'Kişi ekleme yetkin yok.');
    addList.slice(0, 30).forEach((u) => {
      u = String(u).toLowerCase();
      if (db.users[u] && s.members.length < SERVER_MAX) serverAddMember(s, u, 'sunucuya eklendi');
    });
    const rmList = Array.isArray(b.remove) ? b.remove : [];
    if (rmList.length && !can(s, me, 'kick')) return fail(res, 403, 'Üye çıkarma yetkin yok.');
    rmList.slice(0, 30).forEach((u) => {
      u = String(u).toLowerCase();
      if (u !== me && s.members.includes(u) && outranks(s, me, u)) serverDropMember(s, u);
    });
    save();
    serverPush(s);
    return json(res, 200, { server: pubServer(s) });
  }
  if (route === '/api/server/delete' && method === 'POST') {
    const b = await readBody(req);
    const s = sOf(b.s);
    if (!inServer(s, me)) return fail(res, 404, 'Sunucu bulunamadı.');
    if (s.owner !== me) return fail(res, 403, 'Sunucuyu sadece kuran kişi silebilir.');
    serverWipe(s);
    return json(res, 200, { ok: true });
  }
  if (route === '/api/server/invite' && method === 'POST') {
    const b = await readBody(req);
    const s = sOf(b.s);
    if (!inServer(s, me)) return fail(res, 404, 'Sunucu bulunamadı.');
    if (b.reset && !can(s, me, 'server')) return fail(res, 403, 'Bağlantıyı yenileme yetkin yok.');
    if (!s.invite || b.reset) { s.invite = crypto.randomBytes(9).toString('hex'); save(); }
    return json(res, 200, { code: s.invite });
  }
  if (route === '/api/server/join' && method === 'POST') {
    if (limited('sj|' + me, 20, 600 * 1000)) return fail(res, 429, 'Çok fazla deneme.');
    const b = await readBody(req);
    const code = String(b.code || '');
    const s = /^[a-f0-9]{18}$/.test(code) ? Object.values(db.servers).find((x) => x.invite === code) : null;
    if (!s) return fail(res, 404, 'Davet bağlantısı geçersiz ya da yenilenmiş.');
    if (inServer(s, me)) return json(res, 200, { server: pubServer(s), already: true });
    if (s.members.length >= SERVER_MAX) return fail(res, 400, 'Bu sunucu dolu (en fazla ' + SERVER_MAX + ' kişi).');
    serverAddMember(s, me, 'bağlantıyla katıldı');
    return json(res, 200, { server: pubServer(s) });
  }
  if (route === '/api/server/cat' && method === 'POST') {
    if (limited('scat|' + me, 60, 60 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const b = await readBody(req);
    const s = sOf(b.s);
    if (!inServer(s, me)) return fail(res, 404, 'Sunucu bulunamadı.');
    if (!can(s, me, 'channels')) return fail(res, 403, 'Kanalları düzenleme yetkin yok.');
    const id = String(b.id || '');
    if (b.op === 'add') {
      if (s.cats.length >= SERVER_CATS) return fail(res, 400, 'En fazla ' + SERVER_CATS + ' kategori olabilir.');
      const n = cleanText(b.name, 30);
      if (!n) return fail(res, 400, 'Kategori adı yaz.');
      newCat(s, n);
    } else if (b.op === 'rename') {
      const c = s.cats.find((x) => x.id === id); const n = cleanText(b.name, 30);
      if (!c || !n) return fail(res, 400, 'Kategori bulunamadı.');
      c.name = n;
    } else if (b.op === 'delete') {
      if (!s.cats.some((x) => x.id === id)) return fail(res, 400, 'Kategori bulunamadı.');
      s.cats = s.cats.filter((x) => x.id !== id);
      chansOf(s).forEach((g) => { if (g.cat === id) g.cat = ''; });
    } else if (b.op === 'move') {
      const ij = moveIn(s.cats, id, parseInt(b.dir, 10));
      if (!ij) return json(res, 200, { server: pubServer(s) });
      const t = s.cats[ij[0]]; s.cats[ij[0]] = s.cats[ij[1]]; s.cats[ij[1]] = t;
    } else return fail(res, 400, 'Geçersiz işlem.');
    save();
    serverPush(s);
    return json(res, 200, { server: pubServer(s) });
  }
  // sunucu üyelerinin çevrimiçi durumu (üye listesi için)
  if (route === '/api/server/presence' && method === 'GET') {
    const s = sOf(url.searchParams.get('s'));
    if (!inServer(s, me)) return fail(res, 404, 'Sunucu bulunamadı.');
    const out = {};
    for (const u of s.members) {
      const p = presence(u);
      if (p.online || u === me) out[u] = { on: 1, mode: p.mode, text: p.text || '', act: p.act };
      else out[u] = { on: 0, mode: 'online', text: '' };
    }
    out[me] = { on: 1, mode: presence(me).mode, text: (db.users[me] && db.users[me].stx) || '', act: presence(me).act };
    return json(res, 200, { p: out });
  }
  // sunucudaki tüm kanallarda mesaj ara
  if (route === '/api/server/search' && method === 'GET') {
    if (limited('ssr|' + me, 90, 60 * 1000)) return fail(res, 429, 'Çok sık arıyorsun.');
    const s = sOf(url.searchParams.get('s'));
    if (!inServer(s, me)) return fail(res, 404, 'Sunucu bulunamadı.');
    const q = String(url.searchParams.get('q') || '').trim().toLocaleLowerCase('tr');
    if (q.length < 2) return json(res, 200, { results: [] });
    const chans = new Map(chansOf(s).map((g) => [g.id, g]));
    const out = [];
    for (let i = db.gmsgs.length - 1; i >= 0 && out.length < 60; i--) {
      const m = db.gmsgs[i], g = chans.get(m.g);
      if (!g || m.deleted || m.kind === 'sys' || hiddenFor(m, me) || !m.text) continue;
      if (m.text.toLocaleLowerCase('tr').includes(q)) out.push({ id: m.id, g: g.id, gname: (g.ctype === 'voice' ? '' : '#') + g.name, from: m.from, name: db.users[m.from] ? db.users[m.from].name : m.from, text: m.text.slice(0, 200), ts: m.ts });
    }
    return json(res, 200, { results: out });
  }
  if (route === '/api/server/role' && method === 'POST') {
    if (limited('srole|' + me, 80, 60 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const b = await readBody(req);
    const s = sOf(b.s);
    if (!inServer(s, me)) return fail(res, 404, 'Sunucu bulunamadı.');
    sRoles(s);
    const owner = s.owner === me;
    const op = String(b.op || '');
    // 'Üyeleri ve rolleri yönet' yetkisi: Kurucu, Yönetici ya da rolleri yönet yetkisi olanlar
    if (!can(s, me, 'roles')) return fail(res, 403, 'Rolleri yönetme yetkin yok.');
    const mine = roleRank(s, me);
    // kendi en yüksek rolünden yüksek/eşit bir rolü yönetemezsin (Kurucu hariç)
    const below = (i) => owner || i > mine;
    // sahip olmadığın bir yetkiyi veremez ya da alamazsın
    const permsOk = (list) => list.every((p) => can(s, me, p));
    const done = () => { save(); serverPush(s); return json(res, 200, { server: pubServer(s) }); };
    if (op === 'add') {
      if (s.roles.length >= ROLE_MAX) return fail(res, 400, 'En fazla ' + ROLE_MAX + ' rol olabilir.');
      const n = cleanText(b.name, 30);
      if (!n) return fail(res, 400, 'Rol adı yaz.');
      const perms = cleanPerms(b.perms);
      if (!permsOk(perms)) return fail(res, 403, 'Sahip olmadığın bir yetkiyi veremezsin.');
      const r = { id: crypto.randomBytes(3).toString('hex'), name: n, color: cleanColor(b.color), perms, hoist: b.hoist ? 1 : 0 };
      s.roles.push(r);   // yeni rol hep en alta eklenir; yukarı taşımak için sıra değiştirilir
      return done();
    }
    if (op === 'everyone') {
      const want = cleanPerms(b.perms).filter((p) => p !== 'admin');
      const changed = PERMS.filter((p) => want.includes(p) !== s.ev.includes(p));
      if (!permsOk(changed)) return fail(res, 403, 'Sahip olmadığın bir yetkiyi değiştiremezsin.');
      s.ev = want;
      return done();
    }
    if (op === 'assign') {
      const u = String(b.u || '').toLowerCase();
      const r = roleOf(s, String(b.id || ''));
      if (!r || !s.members.includes(u)) return fail(res, 404, 'Rol ya da üye bulunamadı.');
      const ri = s.roles.indexOf(r);
      if (!below(ri)) return fail(res, 403, 'Kendi rolünden yüksek ya da eşit bir rolü veremezsin.');
      if (u === s.owner) return fail(res, 403, 'Kurucuya rol verilmez, zaten tüm yetkileri var.');
      if (u !== me && !outranks(s, me, u)) return fail(res, 403, 'Kendinle aynı ya da daha yüksek roldeki birini yönetemezsin.');
      const have = userRoleIds(s, u);
      const on = b.on === undefined ? !have.includes(r.id) : !!b.on;
      if (on && !have.includes(r.id)) have.push(r.id);
      if (!on) { const k = have.indexOf(r.id); if (k >= 0) have.splice(k, 1); }
      if (have.length) s.mr[u] = have; else delete s.mr[u];
      return done();
    }
    const r = roleOf(s, String(b.id || ''));
    if (!r) return fail(res, 404, 'Rol bulunamadı.');
    const ri = s.roles.indexOf(r);
    if (!below(ri)) return fail(res, 403, 'Kendi rolünden yüksek ya da eşit bir rolü yönetemezsin.');
    if (op === 'edit') {
      if (typeof b.name === 'string') { const n = cleanText(b.name, 30); if (n) r.name = n; }
      if (b.color !== undefined) r.color = cleanColor(b.color);
      if (b.hoist !== undefined) r.hoist = b.hoist ? 1 : 0;
      if (b.perms !== undefined) {
        const want = cleanPerms(b.perms);
        const changed = PERMS.filter((p) => want.includes(p) !== r.perms.includes(p));
        if (!permsOk(changed)) return fail(res, 403, 'Sahip olmadığın bir yetkiyi değiştiremezsin.');
        r.perms = want;
      }
      return done();
    }
    if (op === 'move') {
      const j = ri + (parseInt(b.dir, 10) < 0 ? -1 : 1);
      if (j < 0 || j >= s.roles.length || !below(j)) return done();
      const t = s.roles[ri]; s.roles[ri] = s.roles[j]; s.roles[j] = t;
      return done();
    }
    if (op === 'delete') {
      s.roles.splice(ri, 1);
      Object.keys(s.mr).forEach((u) => { s.mr[u] = s.mr[u].filter((x) => x !== r.id); if (!s.mr[u].length) delete s.mr[u]; });
      return done();
    }
    return fail(res, 400, 'Geçersiz işlem.');
  }
  if (route === '/api/server/chan' && method === 'POST') {
    if (limited('schan|' + me, 80, 60 * 1000)) return fail(res, 429, 'Çok sık değiştiriyorsun.');
    const b = await readBody(req);
    const s = sOf(b.s);
    if (!inServer(s, me)) return fail(res, 404, 'Sunucu bulunamadı.');
    if (!can(s, me, 'channels')) return fail(res, 403, 'Kanalları düzenleme yetkin yok.');
    if (b.op === 'add') {
      if (chansOf(s).length >= SERVER_CHANS) return fail(res, 400, 'En fazla ' + SERVER_CHANS + ' kanal olabilir.');
      const n = cleanText(b.name, 40);
      if (!n) return fail(res, 400, 'Kanal adı yaz.');
      const g = newChan(s, { name: n, icon: b.icon, type: b.type, cat: b.cat, ro: b.ro });
      save();
      serverPush(s);
      toServer(s, 'group', { group: pubGroup(g) });
      return json(res, 200, { server: pubServer(s), g: g.id });
    }
    const g = gOf(b.g);
    if (!g || g.server !== s.id) return fail(res, 404, 'Kanal bulunamadı.');
    if (b.op === 'edit') {
      if (typeof b.name === 'string') { const n = cleanText(b.name, 40); if (n) g.name = n; }
      if (typeof b.icon === 'string') g.icon = cleanIcon(b.icon);
      if (b.ro !== undefined && g.ctype !== 'voice') g.ro = b.ro ? 1 : 0;
      if (typeof b.cat === 'string' && (b.cat === '' || s.cats.some((c) => c.id === b.cat)) && b.cat !== g.cat) { g.cat = b.cat; g.ord = ++s.seq; }
    } else if (b.op === 'move') {
      const sib = chansOf(s).filter((x) => (x.cat || '') === (g.cat || '')).map((x) => ({ id: x.id, x }));
      const ij = moveIn(sib, g.id, parseInt(b.dir, 10));
      if (ij) { const a = sib[ij[0]].x, c = sib[ij[1]].x; const t = a.ord; a.ord = c.ord; c.ord = t; }
    } else if (b.op === 'delete') {
      const mem = s.members.slice();
      wipeGroup(g);
      mem.forEach((u) => pushTo(u, 'group', { removed: g.id }));
      save();
      serverPush(s);
      return json(res, 200, { server: pubServer(s) });
    } else return fail(res, 400, 'Geçersiz işlem.');
    save();
    toServer(s, 'group', { group: pubGroup(g) });
    serverPush(s);
    return json(res, 200, { server: pubServer(s) });
  }

  // grubu sil: sadece kuran kişi (yönetici)
  if (route === '/api/group/delete' && method === 'POST') {
    const b = await readBody(req);
    const g = gOf(b.g);
    if (!inGroup(g, me)) return fail(res, 404, 'Grup bulunamadı.');
    if (g.server) return fail(res, 400, 'Kanalı sunucu ayarlarından sil.');
    if (g.owner !== me) return fail(res, 403, 'Grubu sadece kuran kişi silebilir.');
    const members = g.members.slice();
    gcalls.delete(g.id);
    wipeSounds(g.id);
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
    if (g.server) return fail(res, 400, 'Sunucunun davet bağlantısını sunucu ayarlarından al.');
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
    if (g.ro && !chanCan(g, me, 'announce')) return fail(res, 403, 'Bu kanala sadece yetkili kişiler yazabilir.');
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
        if (m.from !== me && !chanCan(g, me, 'messages')) continue;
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
      if (n) groups.set('g:' + g.id, { user: 'g:' + g.id, name: chanLabel(g), count: n, text: ((db.users[last.from] ? db.users[last.from].name : last.from) + ': ' + previewOf(last)).slice(0, 140) });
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
  bkTimer = setTimeout(() => { bkTimer = null; runBackup().then(voiceBackup); }, 30000); // en sık 30 sn'de bir
}
// profil / grup fotoğrafları da yedeğe girer (disk silinince kaybolmasın)
const AV_KEY_RE = /^(g_[a-f0-9]{10}|bn-[a-z0-9_]{3,20}|[a-z0-9_]{3,20})$/;
function avatarBundle() {
  const out = {};
  const add = (key) => { try { out[key] = fs.readFileSync(avPath(key)).toString('base64'); } catch (e) { /* dosya yok */ } };
  for (const u of Object.keys(db.users)) if (db.users[u].av) add(u);
  for (const g of Object.values(db.groups)) if (g.av) add('g_' + g.id);
  let size = JSON.stringify(out).length;   // arka planlar en son ve 9 MB sınırına sığdığı kadar
  for (const u of Object.keys(db.users)) {
    if (!db.users[u].bn) continue;
    add('bn-' + u);
    const k = 'bn-' + u, n = out[k] ? out[k].length : 0;
    if (size + n > 9 * 1024 * 1024) delete out[k]; else size += n;
  }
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
          if (buf.length < 100 || buf.length > (key.startsWith('bn-') ? MAX_BANNER : 400 * 1024) || !AV_MAGIC(buf)) continue;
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

/* ------------------------------------------- ses paneli yedeği
 * Her ses kendi gizli Gist'ine yedeklenir (7 MB'lık dosya base64 ile Gist'in 10 MB sınırına sığar).
 * Gist kimliği sesin kaydında (ana yedekte) durur. Disk silinirse ses ilk çalındığında geri indirilir. */
let sbkChain = Promise.resolve();
const sbkRestores = new Map();
const soundPath = (id) => path.join(UP_DIR, 'snd_' + id);
const allSounds = () => [].concat(...Object.values(db.sounds));
async function soundBackupNow() {
  for (const x of allSounds()) {
    if (x.bk || !fs.existsSync(soundPath(x.id))) continue;
    try {
      const content = fs.readFileSync(soundPath(x.id)).toString('base64');
      const r = await fetch(BK_API + '/gists', { method: 'POST', headers: BK_HEAD, body: JSON.stringify({ description: 'lafla ses ' + x.id, public: false, files: { 'ses.txt': { content } } }) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const gist = (await r.json()).id;
      if (allSounds().includes(x)) x.bk = gist; else db.sndTrash.push(gist);   // yüklenirken silinmiş olabilir
      save();
    } catch (e) { console.error('Ses yedeği hatası:', e.message); }
  }
  for (const gist of db.sndTrash.slice()) {
    try {
      const r = await fetch(BK_API + '/gists/' + gist, { method: 'DELETE', headers: BK_HEAD });
      if (!r.ok && r.status !== 404) throw new Error('HTTP ' + r.status);
      db.sndTrash.splice(db.sndTrash.indexOf(gist), 1);
      save();
    } catch (e) { console.error('Ses yedeği silinemedi:', e.message); }
  }
}
// işler sırayla yürür: aynı ses iki kez yüklenmez
function soundBackup() {
  if (!BK_ON) return Promise.resolve();
  sbkChain = sbkChain.then(soundBackupNow).catch((e) => console.error('Ses yedeği hatası:', e.message));
  return sbkChain;
}
function restoreSound(x) {
  if (!BK_ON || !x.bk) return Promise.resolve();
  if (sbkRestores.has(x.id)) return sbkRestores.get(x.id);
  const job = (async () => {
    const r = await fetch(BK_API + '/gists/' + x.bk, { headers: BK_HEAD });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const f = (await r.json()).files['ses.txt'];
    let text = f.content;
    if (f.truncated || !text) {
      const raw = await fetch(f.raw_url, { headers: { Authorization: 'Bearer ' + BK_TOKEN } });
      if (!raw.ok) throw new Error('HTTP ' + raw.status);
      text = await raw.text();
    }
    const buf = Buffer.from(text, 'base64');
    if (buf.length > MAX_SOUND || !soundMime(buf)) throw new Error('bozuk yedek');
    fs.mkdirSync(UP_DIR, { recursive: true });
    fs.writeFileSync(soundPath(x.id), buf);
  })().catch((e) => console.error('Ses geri yüklenemedi:', e.message)).finally(() => sbkRestores.delete(x.id));
  sbkRestores.set(x.id, job);
  return job;
}

/* ------------------------------------------- sesli mesaj yedeği
 * Sesli mesajlar ayrı bir gizli Gist'e yedeklenir (her biri bir dosya). Sunucu diski silinirse
 * dinlenmek istendiğinde oradan geri indirilir. Süreli mesajlar yedeklenmez, silinen mesaj Gist'ten de kaldırılır. */
const VB_MAX = 250;                 // en yeni bu kadar sesli mesaj (bir Gist en çok 300 dosya listeler)
const VB_SIZE = 1500 * 1024;        // bundan büyük kayıt yedeğe girmez
const VB_BATCH = 8;                 // tek seferde yüklenen kayıt
const vbName = (id) => 'ses-' + id + '.txt';
let vbBusy = false, vbUrls = null;
async function voiceBackup() {
  if (!BK_ON || vbBusy) return;
  vbBusy = true;
  try {
    const want = db.messages.concat(db.gmsgs)
      .filter((m) => m.kind === 'audio' && !m.exp && m.file && db.files[m.file.id])
      .sort((a, b) => b.ts - a.ts).slice(0, VB_MAX).map((m) => m.file.id);
    const keep = new Set(want);
    const files = {}, added = [], removed = [];
    for (const id of Object.keys(db.vbkIds)) if (!keep.has(id)) { files[vbName(id)] = null; removed.push(id); }
    let more = false;
    for (const id of want) {
      if (db.vbkIds[id]) continue;
      let buf;
      try {
        if (fs.statSync(path.join(UP_DIR, id)).size > VB_SIZE) continue;
        buf = fs.readFileSync(path.join(UP_DIR, id));
      } catch (e) { continue; }   // dosya zaten kaybolmuş
      if (!buf.length) continue;
      if (added.length >= VB_BATCH) { more = true; break; }
      files[vbName(id)] = { content: buf.toString('base64') };
      added.push(id);
    }
    if (!added.length && !removed.length) return;
    if (!db.vbk && !added.length) return;
    let res;
    if (db.vbk) res = await fetch(BK_API + '/gists/' + db.vbk, { method: 'PATCH', headers: BK_HEAD, body: JSON.stringify({ files }) });
    else {
      files['oku.txt'] = { content: 'sohbet sesli mesaj yedeği' };
      res = await fetch(BK_API + '/gists', { method: 'POST', headers: BK_HEAD, body: JSON.stringify({ description: 'sohbet ses yedeği', public: false, files }) });
    }
    if (res.status === 404 && db.vbk) { db.vbk = ''; db.vbkIds = {}; save(); return; }   // Gist elle silinmiş: baştan
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (!db.vbk) db.vbk = (await res.json()).id;
    for (const id of removed) delete db.vbkIds[id];
    for (const id of added) db.vbkIds[id] = 1;
    vbUrls = null;
    save();                                  // kimlik listesi ana yedeğe de girsin
    if (more) scheduleBackup();
  } catch (e) { console.error('Ses yedeği hatası:', e.message); }
  finally { vbBusy = false; }
}
/* diskte olmayan sesli mesajı yedekten geri getirir; aynı anda gelen istekler tek indirmeyi bekler */
const vbLoading = new Map();
function restoreVoice(id) {
  if (vbLoading.has(id)) return vbLoading.get(id);
  const job = (async () => {
    const head = { Authorization: 'Bearer ' + BK_TOKEN };
    if (!vbUrls) {
      vbUrls = fetch(BK_API + '/gists/' + db.vbk, { headers: BK_HEAD }).then(async (r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const out = {};
        for (const [name, f] of Object.entries((await r.json()).files || {})) out[name] = f.raw_url;
        return out;
      });
      vbUrls.catch(() => { vbUrls = null; });
    }
    const url = (await vbUrls)[vbName(id)];
    if (!url) return;
    const r = await fetch(url, { headers: head });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.text(), 'base64');
    if (!buf.length) return;
    fs.mkdirSync(UP_DIR, { recursive: true });
    const fp = path.join(UP_DIR, id);
    fs.writeFileSync(fp + '.tmp', buf);
    fs.renameSync(fp + '.tmp', fp);
  })().catch((e) => console.error('Ses geri yükleme hatası:', e.message)).finally(() => vbLoading.delete(id));
  vbLoading.set(id, job);
  return job;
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
    else if (BK_ON) { bkDirty = true; runBackup().then(voiceBackup); }
    if (BK_ON) { soundBackup(); setInterval(soundBackup, 5 * 60 * 1000).unref(); }   // yarım kalanları tekrar dene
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
