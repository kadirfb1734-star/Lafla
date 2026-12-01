'use strict';
/* Sohbet dil sistemi.
 * Uygulamadaki Türkçe metinler "anahtar" olarak kalır; seçilen dile göre ekranda çevrilir.
 * Çeviri tablosu: public/i18n-data.js  (window.I18N_DICT = { en: {...}, de: {...} })
 * Yeni dil eklemek: i18n-data.js içine dil kodunu ekle, aşağıdaki LANGS listesine bir satır yaz.
 * Çevirisi olmayan metin önce İngilizce, o da yoksa Türkçe görünür. */
(function () {
  var LANGS = [
    { c: 'tr', n: 'Türkçe', loc: 'tr-TR' },
    { c: 'en', n: 'English', loc: 'en-US' },
    { c: 'de', n: 'Deutsch', loc: 'de-DE' },
    { c: 'fr', n: 'Français', loc: 'fr-FR' },
    { c: 'es', n: 'Español', loc: 'es-ES' },
    { c: 'it', n: 'Italiano', loc: 'it-IT' },
    { c: 'pt', n: 'Português', loc: 'pt-BR' },
    { c: 'ru', n: 'Русский', loc: 'ru-RU' },
    { c: 'ar', n: 'العربية', loc: 'ar', rtl: true },
    { c: 'zh', n: '中文', loc: 'zh-CN' },
    { c: 'ja', n: '日本語', loc: 'ja-JP' },
    { c: 'ko', n: '한국어', loc: 'ko-KR' },
    { c: 'hi', n: 'हिन्दी', loc: 'hi-IN' }
  ];
  var KEY = 'sohbet_lang';
  var D = window.I18N_DICT || {};
  var lang = 'tr';
  var recs = new WeakMap();      // düğüm -> {o: özgün Türkçe, s: en son yazdığımız}
  var sorted = {};               // dil -> uzunluğa göre sıralı anahtarlar (önek/sonek eşleşmesi için)
  var busy = false, obs = null, listeners = [];
  var ATTRS = ['placeholder', 'title', 'aria-label'];
  var SKIP = 'script,style,textarea,[data-notr],.b>.t,.t[data-mid]';

  function info(c) { for (var i = 0; i < LANGS.length; i++) if (LANGS[i].c === c) return LANGS[i]; return null; }
  function has(c) { return c === 'tr' || !!D[c]; }

  function detect() {
    var saved = null;
    var um = /[?&]lang=([a-zA-Z]{2})/.exec(location.search);
    if (um && info(um[1].toLowerCase()) && has(um[1].toLowerCase())) {
      try { localStorage.setItem(KEY, um[1].toLowerCase()); } catch (e) {}
      return um[1].toLowerCase();
    }
    try { saved = localStorage.getItem(KEY); } catch (e) {}
    if (saved && info(saved) && has(saved)) return saved;
    var list = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language || 'tr'];
    for (var i = 0; i < list.length; i++) {
      var c = String(list[i]).toLowerCase().split('-')[0];
      if (info(c) && has(c)) return c;
    }
    return 'en';
  }

  function keysFor(c) {
    if (sorted[c]) return sorted[c];
    var ks = Object.keys(D[c] || {}).filter(function (k) { return k.length >= 4; });
    ks.sort(function (a, b) { return b.length - a.length; });
    return (sorted[c] = ks);
  }

  function isL(ch) { return !!ch && /[A-Za-z\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(ch); }
  // k anahtarı core'un başında/sonunda, kelime sınırında mı? (Türkçe ekler kelimeyi bölmesin)
  function okStart(core, k) { return !isL(k.charAt(k.length - 1)) || !isL(core.charAt(k.length)); }
  function okEnd(core, k) { return !isL(k.charAt(0)) || !isL(core.charAt(core.length - k.length - 1)); }

  function lookup(core, c) {
    var d = D[c];
    if (d && Object.prototype.hasOwnProperty.call(d, core)) return d[core];
    return null;
  }

  // Türkçe metni seçili dile çevirir. Dinamik metinler ("Aramadasın · 02:11") için önek/sonek de denenir.
  function tr1(core, depth) {
    if (lang === 'tr' || !core) return core;
    var r = lookup(core, lang);
    if (r === null && lang !== 'en') r = lookup(core, 'en');
    if (r !== null) return r;
    if ((depth || 0) > 2) return core;
    var ks = keysFor(D[lang] ? lang : 'en'), i, k;
    for (i = 0; i < ks.length; i++) {
      k = ks[i];
      if (core.length > k.length && core.indexOf(k) === 0 && okStart(core, k)) return tr1(k, 3) + tr1(core.slice(k.length), (depth || 0) + 1);
    }
    for (i = 0; i < ks.length; i++) {
      k = ks[i];
      if (core.length > k.length && core.slice(-k.length) === k && okEnd(core, k)) return tr1(core.slice(0, -k.length), (depth || 0) + 1) + tr1(k, 3);
    }
    return core;
  }
  function t(s) {
    if (lang === 'tr' || typeof s !== 'string') return s;
    var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
    if (!m[2]) return s;
    return m[1] + tr1(m[2], 0) + m[3];
  }

  function skipAttr(el) { return !el || !el.closest || !!el.closest('[data-notr]'); }
  function skipNode(n) {
    var el = n.nodeType === 3 ? n.parentNode : n;
    return !el || !el.closest || !!el.closest(SKIP);
  }

  function doText(n) {
    var cur = n.nodeValue, r = recs.get(n), src;
    if (r && cur === r.s) src = r.o; else src = cur;
    if (!src || !src.trim() || skipNode(n)) return;
    var out = t(src);
    if (out !== cur) n.nodeValue = out;
    recs.set(n, { o: src, s: out });
  }
  function doAttrs(el) {
    if (!el.getAttribute || skipAttr(el)) return;
    for (var i = 0; i < ATTRS.length; i++) {
      var a = ATTRS[i], v = el.getAttribute(a);
      if (v === null) continue;
      var key = '\u0001' + a, rr = recs.get(el) || {}, r = rr[key], src = (r && v === r.s) ? r.o : v;
      var out = t(src);
      if (out !== v) el.setAttribute(a, out);
      rr[key] = { o: src, s: out };
      recs.set(el, rr);
    }
  }
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { doText(root); return; }
    if (root.nodeType !== 1) return;
    busy = true;
    try {
      doAttrs(root);
      var els = root.querySelectorAll('[placeholder],[title],[aria-label]');
      for (var i = 0; i < els.length; i++) doAttrs(els[i]);
      var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null), n;
      while ((n = w.nextNode())) doText(n);
    } finally { busy = false; }
    if (obs) obs.takeRecords();
  }

  function onMut(list) {
    if (busy || lang === 'tr') return;
    busy = true;
    try {
      for (var i = 0; i < list.length; i++) {
        var m = list[i];
        if (m.type === 'characterData') doText(m.target);
        else if (m.type === 'attributes') doAttrs(m.target);
        else if (m.type === 'childList') {
          for (var j = 0; j < m.addedNodes.length; j++) {
            var a = m.addedNodes[j];
            if (a.nodeType === 3) doText(a);
            else if (a.nodeType === 1) {
              doAttrs(a);
              var els = a.querySelectorAll ? a.querySelectorAll('[placeholder],[title],[aria-label]') : [];
              for (var k = 0; k < els.length; k++) doAttrs(els[k]);
              var w = document.createTreeWalker(a, NodeFilter.SHOW_TEXT, null), n;
              while ((n = w.nextNode())) doText(n);
            }
          }
        }
      }
    } finally { busy = false; }
    obs.takeRecords();
  }

  function apply() {
    var li = info(lang) || LANGS[0];
    document.documentElement.lang = lang;
    document.documentElement.dir = li.rtl ? 'rtl' : 'ltr';
    document.title = t('Sohbet');
    // Önce tüm metinleri Türkçe kaynağa göre yeniden yaz (dil değişirken geri dönüş için)
    walk(document.body);
    listeners.forEach(function (f) { try { f(lang); } catch (e) {} });
  }

  function setLang(c) {
    if (!info(c) || !has(c)) c = 'en';
    lang = c;
    try { localStorage.setItem(KEY, c); } catch (e) {}
    apply();
  }

  // Dil seçici (<select>). Giriş ekranında ve Ayarlar'da kullanılır.
  function picker() {
    var s = document.createElement('select');
    s.className = 'langsel';
    s.setAttribute('data-notr', '1');
    s.setAttribute('aria-label', 'Language');
    LANGS.forEach(function (l) {
      if (!has(l.c)) return;
      var o = document.createElement('option');
      o.value = l.c; o.textContent = l.n;
      s.appendChild(o);
    });
    s.value = lang;
    s.addEventListener('change', function () { setLang(s.value); });
    listeners.push(function (c) { s.value = c; });
    return s;
  }

  // Alert / confirm / prompt metinleri de çevrilsin
  ['alert', 'confirm', 'prompt'].forEach(function (fn) {
    var orig = window[fn];
    if (!orig) return;
    window[fn] = function (msg) {
      var a = Array.prototype.slice.call(arguments);
      a[0] = t(String(msg));
      return orig.apply(window, a);
    };
  });

  lang = detect();
  window.I18N = {
    t: t,
    langs: LANGS,
    get lang() { return lang; },
    locale: function () { return (info(lang) || LANGS[0]).loc; },
    set: setLang,
    picker: picker,
    onChange: function (f) { listeners.push(f); },
    refresh: function () { walk(document.body); }
  };

  function start() {
    obs = new MutationObserver(onMut);
    obs.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    apply();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
