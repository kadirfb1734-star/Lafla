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

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const UP_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL = 60 * 24 * 3600 * 1000; // 60 gün
const MAX_UPLOAD = 25 * 1024 * 1024;       // 25 MB
const GIPHY_KEY = process.env.GIPHY_API_KEY || '';
const CALL_TTL = 45 * 1000;

try { fs.mkdirSync(UP_DIR, { recursive: true }); } catch (e) { /* */ }

/* ------------------------------------------------------------ veri */
const db = { users: {}, sessions: {}, messages: [], files: {}, push: {}, vapid: null, groups: {}, friends: {} };
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  db.users = raw.users || {};
  db.sessions = raw.sessions || {};
  db.messages = raw.messages || [];
  db.files = raw.files || {};
  db.push = raw.push || {};
  db.vapid = raw.vapid || null;
  db.groups = raw.groups || {};
  db.friends = raw.friends || {};
  // migrate old users: ensure new fields
  for (const u of Object.keys(db.users)) {
    const usr = db.users[u];
    if (usr.status == null) usr.status = '';
    if (usr.avatar == null) usr.avatar = '';
    if (usr.created == null) usr.created = Date.now();
  }
} catch (e) { /* ilk çalıştırma */ }

let saveTimer = null;
function saveNow() {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('Kayıt hatası:', e.message);
  }
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 400);
}
process.on('SIGTERM', () => { saveNow(); process.exit(0); });
process.on('SIGINT', () => { saveNow(); process.exit(0); });

// kullanıcı -> sohbet ettiği kişiler
const contactIdx = new Map();
function link(a, b) {
  if (!contactIdx.has(a)) contactIdx.set(a, new Set());
  if (!contactIdx.has(b)) contactIdx.set(b, new Set());
  contactIdx.get(a).add(b);
  contactIdx.get(b).add(a);
}
db.messages.forEach((m) => link(m.from, m.to));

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
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return req.socket.remoteAddress || '';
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

function isOnline(u) { const s = conns.get(u); return !!s && s.size > 0; }
function hasVisible(u) {
  const s = conns.get(u);
  if (!s) return false;
  for (const c of s) if (c.visible) return true;
  return false;
}
function presence(u) {
  const usr = db.users[u];
  return { online: announced.has(u), lastSeen: usr ? usr.lastSeen || 0 : 0 };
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
  for (const other of set) pushTo(other, 'presence', { user: u, online: p.online, lastSeen: p.lastSeen });
}

function pub(m) {
  if (m.deleted) return { id: m.id, cid: m.cid, from: m.from, to: m.to, text: '', kind: 'deleted', ts: m.ts, status: m.status };
  const o = { id: m.id, cid: m.cid, from: m.from, to: m.to, text: m.text, kind: m.kind, ts: m.ts, status: m.status };
  if (m.file) o.file = m.file;
  return o;
}
const hiddenFor = (m, u) => !!(m.hid && m.hid.includes(u));
function wipeFile(m) {
  if (m.file && m.file.id && /^[a-f0-9]{24}$/.test(m.file.id)) {
    delete db.files[m.file.id];
    fs.unlink(path.join(UP_DIR, m.file.id), () => {});
  }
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
    // normal 1:1
    if (m.from === u || m.to === u) {
      const o = m.from === u ? m.to : m.from;
      if (o.startsWith('g') && db.groups[o]) {
        // group message — handled below via members
      } else {
        let c = map.get(o);
        if (!c) { c = { user: o, last: null, unread: 0, isGroup: false }; map.set(o, c); }
        if (hiddenFor(m, u)) continue;
        c.last = m;
        if (m.to === u && m.status !== 'read' && !m.deleted) c.unread++;
      }
    }
    // group messages
    if (m.to && m.to.startsWith('g') && db.groups[m.to] && db.groups[m.to].members.includes(u)) {
      const o = m.to;
      let c = map.get(o);
      if (!c) { c = { user: o, last: null, unread: 0, isGroup: true }; map.set(o, c); }
      if (hiddenFor(m, u)) continue;
      c.last = m;
      if (m.from !== u && m.status !== 'read' && !m.deleted) c.unread++;
    }
  }
  // also include empty groups the user is in
  for (const gid of Object.keys(db.groups)) {
    const g = db.groups[gid];
    if (g.members.includes(u) && !map.has(gid)) {
      map.set(gid, { user: gid, last: null, unread: 0, isGroup: true });
    }
  }
  return [...map.values()].map((c) => {
    if (c.isGroup || (c.user.startsWith('g') && db.groups[c.user])) {
      const g = db.groups[c.user];
      return {
        user: c.user,
        name: g ? g.title : c.user,
        online: false,
        lastSeen: 0,
        last: c.last ? pub(c.last) : null,
        unread: c.unread,
        isGroup: true,
        members: g ? g.members.length : 0,
      };
    }
    const usr = db.users[c.user];
    const p = presence(c.user);
    return {
      user: c.user,
      name: usr ? usr.name : c.user,
      status: usr ? (usr.status || '') : '',
      avatar: usr ? (usr.avatar || '') : '',
      online: p.online,
      lastSeen: p.lastSeen,
      last: c.last ? pub(c.last) : null,
      unread: c.unread,
      isGroup: false,
    };
  });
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
function pushUser(user, kind) {
  const subs = db.push[user];
  if (!subs || !subs.length) return;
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
  const conn = { res, device: String(url.searchParams.get('device') || '').slice(0, 20), visible: true };
  let set = conns.get(me);
  if (!set) { set = new Set(); conns.set(me, set); }
  set.add(conn);

  clearTimeout(offlineTimers.get(me));
  offlineTimers.delete(me);
  if (!announced.has(me)) {
    announced.add(me);
    broadcastPresence(me);
  }

  res.write('event: hello\ndata: {}\n\n');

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
    if (set.size === 0) {
      clearTimeout(offlineTimers.get(me));
      offlineTimers.set(me, setTimeout(() => {
        offlineTimers.delete(me);
        if (!isOnline(me)) {
          announced.delete(me);
          if (db.users[me]) db.users[me].lastSeen = Date.now();
          save();
          broadcastPresence(me);
        }
      }, 5000));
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
    const to = String(url.searchParams.get('to') || '').toLowerCase();
    if (!db.users[to] || to === me) { fail(res, 400, 'Alıcı bulunamadı.'); return resolve(); }
    const len = parseInt(req.headers['content-length'] || '0', 10);
    if (!len) { fail(res, 411, 'Dosya boş.'); return resolve(); }
    if (len > MAX_UPLOAD) {
      res.setHeader('Connection', 'close');
      fail(res, 413, 'Dosya çok büyük (en fazla 25 MB).');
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
      if (size > MAX_UPLOAD) { abort(413, 'Dosya çok büyük (en fazla 25 MB).'); req.destroy(); }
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
      const m = {
        id: crypto.randomBytes(8).toString('hex'),
        cid: String(url.searchParams.get('cid') || '').slice(0, 40),
        from: me, to,
        text: cleanText(url.searchParams.get('caption'), 1000),
        kind, file,
        ts: Date.now(),
        status: isOnline(to) ? 'delivered' : 'sent',
      };
      deliver(m);
      json(res, 200, { msg: pub(m) });
      resolve();
    });
    req.pipe(ws);
  });
}

// mesajı kaydet, ilgili taraflara ilet, gerekirse bildirim gönder
function deliver(m) {
  db.messages.push(m);
  link(m.from, m.to);
  save();
  const fromName = db.users[m.from] ? db.users[m.from].name : m.from;
  const payload = { msg: pub(m), name: fromName };
  if (m.to && m.to.startsWith('g') && db.groups[m.to]) {
    const g = db.groups[m.to];
    for (const mem of g.members) {
      pushTo(mem, 'msg', payload);
      if (mem !== m.from && !hasVisible(mem)) pushUser(mem, 'msg');
    }
  } else {
    pushTo(m.to, 'msg', payload);
    pushTo(m.from, 'msg', payload);
    if (!hasVisible(m.to)) pushUser(m.to, 'msg');
  }
}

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
    if (!USER_RE.test(username)) return fail(res, 400, 'Kullanıcı adı 3-20 karakter olmalı; sadece küçük harf (a-z), rakam ve _ kullan.');
    if (password.length < 6 || password.length > 100) return fail(res, 400, 'Şifre en az 6 karakter olmalı.');
    if (db.users[username]) return fail(res, 409, 'Bu kullanıcı adı alınmış, başka bir tane dene.');
    const salt = crypto.randomBytes(16).toString('hex');
    db.users[username] = {
      username,
      name: cleanText(b.name, 30) || username,
      salt,
      hash: hashPassword(password, salt),
      created: Date.now(),
      lastSeen: 0,
      status: '',
      avatar: '',
    };
    if (!db.friends[username]) db.friends[username] = [];
    save();
    return json(res, 200, { token: newSession(username) });
  }

  // ---- giriş
  if (route === '/api/login' && method === 'POST') {
    const b = await readBody(req);
    const username = String(b.username || '').trim().toLowerCase();
    if (limited('login|' + clientIp(req) + '|' + username, 15, 600 * 1000)) return fail(res, 429, 'Çok fazla deneme. 10 dakika sonra tekrar dene.');
    const user = db.users[username];
    if (!user || !verifyPassword(String(b.password || ''), user)) return fail(res, 401, 'Kullanıcı adı veya şifre hatalı.');
    return json(res, 200, { token: newSession(username) });
  }

  // ---- genel ayar (kimlik gerekmez)
  if (route === '/api/config' && method === 'GET') {
    return json(res, 200, { iceServers: iceServers(), vapidKey: VAPID.pub, gifs: !!GIPHY_KEY });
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
    return json(res, 200, {
      user: {
        username: me,
        name: u.name,
        status: u.status || '',
        avatar: u.avatar || '',
        created: u.created || 0,
      },
      chats: chatsFor(me),
      friends: db.friends[me] || [],
    });
  }

  if (route === '/api/user' && method === 'GET') {
    const name = String(url.searchParams.get('u') || '').toLowerCase();
    const u = db.users[name];
    if (!u) return fail(res, 404, 'Kullanıcı bulunamadı.');
    const p = presence(name);
    return json(res, 200, {
      username: name,
      name: u.name,
      status: u.status || '',
      avatar: u.avatar || '',
      created: u.created || 0,
      online: p.online,
      lastSeen: p.lastSeen,
    });
  }

  // ---- profil güncelle (takma ad, durum, avatar)
  if (route === '/api/profile' && method === 'POST') {
    const b = await readBody(req);
    const u = db.users[me];
    if (b.name != null) {
      const n = cleanText(b.name, 30);
      if (n) u.name = n;
    }
    if (b.status != null) {
      u.status = cleanText(b.status, 80);
    }
    // küçük avatar: data:image/...;base64,... (max ~80KB)
    if (b.avatar != null) {
      const av = String(b.avatar || '');
      if (av === '') {
        u.avatar = '';
      } else if (/^data:image\/(jpeg|jpg|png|webp|gif);base64,/.test(av) && av.length < 120000) {
        u.avatar = av;
      }
    }
    save();
    // diğer cihazlara bildir
    pushTo(me, 'profile', { username: me, name: u.name, status: u.status, avatar: u.avatar || '' });
    return json(res, 200, { user: { username: me, name: u.name, status: u.status || '', avatar: u.avatar || '', created: u.created || 0 } });
  }

  // ---- arkadaş ekle / çıkar
  if (route === '/api/friend' && method === 'POST') {
    const b = await readBody(req);
    const other = String(b.user || '').trim().toLowerCase();
    if (!db.users[other] || other === me) return fail(res, 400, 'Kullanıcı bulunamadı.');
    if (!db.friends[me]) db.friends[me] = [];
    if (!db.friends[other]) db.friends[other] = [];
    const act = b.action === 'remove' ? 'remove' : 'add';
    if (act === 'add') {
      if (!db.friends[me].includes(other)) db.friends[me].push(other);
      if (!db.friends[other].includes(me)) db.friends[other].push(me);
    } else {
      db.friends[me] = db.friends[me].filter((x) => x !== other);
      db.friends[other] = db.friends[other].filter((x) => x !== me);
    }
    save();
    return json(res, 200, { friends: db.friends[me] });
  }

  // ---- grup oluştur
  if (route === '/api/group' && method === 'POST') {
    const b = await readBody(req);
    const title = cleanText(b.title, 40) || 'Grup';
    const members = Array.isArray(b.members) ? b.members.map((x) => String(x).toLowerCase()).filter((x) => db.users[x] && x !== me) : [];
    if (members.length < 1) return fail(res, 400, 'En az bir kişi seç.');
    const id = 'g' + crypto.randomBytes(8).toString('hex');
    const all = [me, ...members];
    db.groups[id] = { id, title, members: all, owner: me, created: Date.now() };
    // her üyeyi birbirine bağla (sohbet listesi için)
    for (const a of all) for (const b of all) if (a !== b) link(a, id);
    // sistem mesajı
    const m = {
      id: crypto.randomBytes(12).toString('hex'),
      from: me,
      to: id,
      text: me + ' grubu oluşturdu: ' + title,
      kind: 'system',
      ts: Date.now(),
      status: 'delivered',
    };
    db.messages.push(m);
    save();
    for (const mem of all) {
      pushTo(mem, 'message', { msg: pub(m), name: title });
      pushTo(mem, 'chats', {});
    }
    return json(res, 200, { group: db.groups[id] });
  }

  // ---- grup bilgisi
  if (route === '/api/group' && method === 'GET') {
    const id = String(url.searchParams.get('id') || '');
    const g = db.groups[id];
    if (!g || !g.members.includes(me)) return fail(res, 404, 'Grup bulunamadı.');
    return json(res, 200, {
      id: g.id,
      title: g.title,
      members: g.members.map((u) => {
        const usr = db.users[u];
        return { username: u, name: usr ? usr.name : u, avatar: usr ? (usr.avatar || '') : '' };
      }),
      owner: g.owner,
      created: g.created,
    });
  }

  if (route === '/api/search' && method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    if (q.length < 3) return json(res, 200, { users: [] });
    const out = [];
    for (const name of Object.keys(db.users)) {
      if (name === me || !name.startsWith(q)) continue;
      const p = presence(name);
      out.push({ username: name, name: db.users[name].name, online: p.online, lastSeen: p.lastSeen });
      if (out.length >= 10) break;
    }
    return json(res, 200, { users: out });
  }

  if (route === '/api/history' && method === 'GET') {
    const w = String(url.searchParams.get('with') || '').toLowerCase();
    const list = [];
    const isGroup = !!(w.startsWith('g') && db.groups[w] && db.groups[w].members.includes(me));
    for (const m of db.messages) {
      if (isGroup) {
        if (m.to === w && !hiddenFor(m, me)) list.push(pub(m));
      } else if (((m.from === me && m.to === w) || (m.from === w && m.to === me)) && !hiddenFor(m, me)) {
        list.push(pub(m));
      }
    }
    return json(res, 200, { messages: list.slice(-400) });
  }

  if (route === '/api/send' && method === 'POST') {
    if (limited('send|' + me, 120, 60 * 1000)) return fail(res, 429, 'Çok hızlı mesaj gönderiyorsun.');
    const b = await readBody(req);
    const to = String(b.to || '').toLowerCase();
    const isGroup = !!(to.startsWith('g') && db.groups[to]);
    if (isGroup) {
      if (!db.groups[to].members.includes(me)) return fail(res, 403, 'Bu gruba üye değilsin.');
    } else if (!db.users[to] || to === me) {
      return fail(res, 400, 'Alıcı bulunamadı.');
    }
    const text = String(b.text == null ? '' : b.text).replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    if (text.length > 4000) return fail(res, 400, 'Mesaj çok uzun.');

    let file = null;
    if (b.gif && typeof b.gif.url === 'string') {
      try {
        const u = new URL(b.gif.url);
        if (u.protocol === 'https:' && /(^|\.)giphy\.com$/.test(u.hostname)) {
          file = { url: u.href, mime: 'image/gif', name: 'GIF', size: 0, w: toInt(b.gif.w, 5000), h: toInt(b.gif.h, 5000) };
        }
      } catch (e) { /* */ }
      if (!file) return fail(res, 400, 'Geçersiz GIF.');
    }
    if (!text && !file) return fail(res, 400, 'Mesaj boş.');

    let status = 'sent';
    if (isGroup) {
      status = db.groups[to].members.some((mem) => mem !== me && isOnline(mem)) ? 'delivered' : 'sent';
    } else {
      status = isOnline(to) ? 'delivered' : 'sent';
    }

    const m = {
      id: crypto.randomBytes(8).toString('hex'),
      cid: String(b.cid || '').slice(0, 40),
      from: me,
      to,
      text,
      kind: file ? 'image' : (b.kind === 'call' ? 'call' : 'text'),
      ts: Date.now(),
      status,
    };
    if (file) m.file = file;
    deliver(m);
    return json(res, 200, { msg: pub(m) });
  }

  if (route === '/api/upload' && method === 'POST') {
    if (limited('up|' + me, 30, 60 * 1000)) return fail(res, 429, 'Çok hızlı dosya gönderiyorsun.');
    return receiveUpload(req, res, me, url);
  }

  if (route.startsWith('/api/file/') && (method === 'GET' || method === 'HEAD')) {
    const id = route.slice('/api/file/'.length);
    const rec = /^[a-f0-9]{24}$/.test(id) ? db.files[id] : null;
    if (!rec) return fail(res, 404, 'Dosya bulunamadı.');
    const allowed = rec.from === me || rec.to === me ||
      (rec.to && rec.to.startsWith('g') && db.groups[rec.to] && db.groups[rec.to].members.includes(me));
    if (!allowed) return fail(res, 404, 'Dosya bulunamadı.');
    return serveUploaded(req, res, rec, id);
  }

  if (route === '/api/gifs' && method === 'GET') {
    if (!GIPHY_KEY) return json(res, 200, { gifs: [] });
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 60);
    const ep = q ? 'search' : 'trending';
    const api = 'https://api.giphy.com/v1/gifs/' + ep + '?api_key=' + encodeURIComponent(GIPHY_KEY) +
      '&limit=24&rating=pg-13' + (q ? '&q=' + encodeURIComponent(q) : '');
    try {
      const r = await fetch(api);
      const j = await r.json();
      const gifs = (j.data || []).map((g) => {
        const im = g.images || {};
        const big = im.fixed_height || im.original || {};
        const small = im.fixed_height_small || im.fixed_height || {};
        return { url: big.url, preview: small.url, w: parseInt(big.width, 10) || 0, h: parseInt(big.height, 10) || 0 };
      }).filter((g) => g.url && g.preview);
      return json(res, 200, { gifs });
    } catch (e) {
      return json(res, 200, { gifs: [] });
    }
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
        m.deleted = true; m.text = ''; m.kind = 'deleted'; delete m.file;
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
    if (set) for (const c of set) if (c.device === dev) c.visible = !!b.visible;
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
      if (m.to !== me || m.status === 'read') continue;
      let g = groups.get(m.from);
      if (!g) { g = { user: m.from, name: db.users[m.from] ? db.users[m.from].name : m.from, count: 0, text: '' }; groups.set(m.from, g); }
      g.count++;
      g.text = previewOf(m).slice(0, 140);
    }
    const pc = freshPending(me);
    const call = pc ? { from: pc.from, name: db.users[pc.from] ? db.users[pc.from].name : pc.from, type: pc.type } : null;
    return json(res, 200, { items: [...groups.values()].slice(0, 5), call });
  }

  if (route === '/api/signal' && method === 'POST') {
    if (limited('sig|' + me, 400, 60 * 1000)) return fail(res, 429, 'Çok fazla istek.');
    const b = await readBody(req);
    const to = String(b.to || '').toLowerCase();
    const d = b.data;
    const okTypes = ['offer', 'answer', 'ice', 'hangup', 'reject', 'busy', 'taken', 'media'];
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
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Bulunamadı'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'microphone=(self), camera=(self), display-capture=(self)',
    });
    res.end(buf);
  });
}

/* ------------------------------------------------------------ sunucu */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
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
  server.listen(PORT, () => {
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
  });
}
module.exports = { server, db, VAPID, vapidAuth };
