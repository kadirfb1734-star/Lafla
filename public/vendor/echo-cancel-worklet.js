/* Ekran paylaşım sesinden SADECE aramadaki kişilerin seslerini çıkarır (referans tabanlı yankı silici).
   Girişler: [0] yakalanan sistem sesi (stereo), [1] aramadaki uzak seslerin toplamı (mono, referans).
   Müzik/oyun sesine dokunulmaz: yalnızca referansla ilişkili (kısa bir gecikmeyle geri gelen) bileşen çıkarılır.
   Adımlar: 1) çapraz ilişkiyle gecikmeyi bul (8 kHz, parça parça) 2) bu gecikme etrafında kısa süzgeci en küçük kareler
   (Wiener) çözümüyle, uzun süreli istatistikten kestirip çıkar. (NLMS denendi: yüksek sesli müzik varken ağırlıkları
   gürültülü bırakıp yankıdan daha kötü sonuç verdi; birikimli istatistik bu gürültüyü ortalama ile eler.)
   Yankı yoksa (ilişki düşükse) ses olduğu gibi geçer. */
'use strict';
var DEL = 960;          // yakalanan sese 20 ms ön gecikme: referans yakalamadan biraz geç kalırsa da yetişsin
var T = 48, HALF = 24;  // süzgeç uzunluğu
var RN = 1 << 16, RM = RN - 1;
var DEC = 6;            // 48 kHz -> 8 kHz
var DN = 1 << 14, DM = DN - 1;
var W = 4000;           // ilişki penceresi (8 kHz'de 0.5 sn)
var MAXD = 3000;        // en fazla ~375 ms gecikme
var MIND = Math.ceil(HALF / DEC) + 1;
var SEARCH_EVERY = 24000;
var PER_CALL = 40;      // her 128'lik blokta bakılacak gecikme sayısı
var SOLVE = 6144;       // süzgeç ağırlıkları bu kadar örnekte bir yeniden hesaplanır
var FORGET = 1 - 128 / (48000 * 8);   // istatistiğin hafızası ~8 sn (yankı yolu sabit olduğundan uzun)
var MINACT = 96000;     // en az 2 sn aktif konuşma biriktirmeden çıkarma yapma

class EchoCancel extends AudioWorkletProcessor {
  constructor(){
    super();
    this.n = 0;
    this.ref = new Float32Array(RN);
    this.xl = new Float32Array(RN); this.xr = new Float32Array(RN);
    this.wl = new Float32Array(T); this.wr = new Float32Array(T);
    this.lag = 0; this.hasLag = false; this.miss = 0; this.cand = -999; this.candN = 0;
    this.E = 0;
    this.rr = new Float64Array(T); this.pl = new Float64Array(T); this.pr = new Float64Array(T);
    this.act = 0; this.nextSolve = SOLVE; this.u = new Float32Array(T);
    this.use = false;
    // 8 kHz halkalar
    this.xD = new Float32Array(DN); this.rD = new Float32Array(DN);
    this.dn = 0; this.accX = 0; this.accR = 0; this.accC = 0;
    // arama durumu
    this.sBusy = false; this.sNext = SEARCH_EVERY;
    this.xs = new Float32Array(W); this.rs = new Float32Array(W + MAXD + 2);
    this.sd = 0; this.Ex = 0; this.Er = 0; this.best = 0; this.bestD = 0; this.sum = 0; this.cnt = 0;
    // güvenlik: süzgeç sesi kötüleştirirse sıfırla
    this.eE = 0; this.cE = 0;
  }
  recalcE(){
    var s = 0, n = this.n;
    for(var j = 0; j < T; j++){ var v = this.ref[(n - this.lag + HALF - j) & RM]; s += v * v; }
    this.E = s;
  }
  shiftW(delta){
    var wl = this.wl, wr = this.wr, a = new Float32Array(T), b = new Float32Array(T);
    for(var j = 0; j < T; j++){ var k = j + delta; if(k >= 0 && k < T){ a[j] = wl[k]; b[j] = wr[k]; } }
    this.wl = a; this.wr = b;
    var pa = new Float64Array(T), pb = new Float64Array(T);
    for(var j2 = 0; j2 < T; j2++){ var k2 = j2 + delta; if(k2 >= 0 && k2 < T){ pa[j2] = this.pl[k2]; pb[j2] = this.pr[k2]; } }
    this.pl = pa; this.pr = pb;
  }
  resetW(){
    this.wl.fill(0); this.wr.fill(0); this.rr.fill(0); this.pl.fill(0); this.pr.fill(0);
    this.act = 0; this.use = false; this.hasLag = false; this.miss = 0; this.E = 0;
  }
  /* R w = p  (R = Toeplitz(rr) + küçük köşegen yükü), Cholesky ile */
  solve(){
    var rr = this.rr, L = new Float64Array(T * T), reg = rr[0] * 1e-3 + 1e-12, i, j, k, s;
    for(i = 0; i < T; i++){
      for(j = 0; j <= i; j++){
        s = rr[i - j] + (i === j ? reg : 0);
        for(k = 0; k < j; k++) s -= L[i * T + k] * L[j * T + k];
        if(i === j){ if(s <= 1e-20) return; L[i * T + i] = Math.sqrt(s); }
        else L[i * T + j] = s / L[j * T + j];
      }
    }
    var self = this;
    function sol(p, w){
      var y = new Float64Array(T), a, b, v;
      for(a = 0; a < T; a++){ v = p[a]; for(b = 0; b < a; b++) v -= L[a * T + b] * y[b]; y[a] = v / L[a * T + a]; }
      for(a = T - 1; a >= 0; a--){ v = y[a]; for(b = a + 1; b < T; b++) v -= L[b * T + a] * w[b]; w[a] = v / L[a * T + a]; }
    }
    var nl = new Float64Array(T), nr = new Float64Array(T);
    sol(this.pl, nl); sol(this.pr, nr);
    for(i = 0; i < T; i++){ if(!isFinite(nl[i]) || !isFinite(nr[i])) return; }
    for(i = 0; i < T; i++){ this.wl[i] = nl[i]; this.wr[i] = nr[i]; }
  }
  startSearch(){
    var dn = this.dn, i;
    // pencere anlık görüntüsü
    var ex = 0, er = 0;
    for(i = 0; i < W; i++){ var xv = this.xD[(dn - W + i) & DM]; this.xs[i] = xv; ex += xv * xv; }
    var rl = W + MAXD + 2;
    for(i = 0; i < rl; i++){ this.rs[i] = this.rD[(dn - rl + i) & DM]; }
    // referans bu pencerede sessizse arama yapma
    for(i = rl - W; i < rl; i++) er += this.rs[i] * this.rs[i];
    if(ex < 1e-6 * W || er < 1e-4 * W){ return; }
    this.Ex = ex; this.sd = MIND; this.cur = 0; this.best = 0; this.bestD = 0; this.sum = 0; this.cnt = 0;
    this.sBusy = true;
  }
  stepSearch(){
    var xs = this.xs, rs = this.rs, rl = W + MAXD + 2;
    var end = Math.min(this.sd + PER_CALL, MAXD);
    for(var d = this.sd; d < end; d++){
      // xs[k] ile rs[rl - W + k - d] ilişkisi
      var base = rl - W - d, c = 0, e = 0;
      for(var k = 0; k < W; k++){ var r = rs[base + k]; c += xs[k] * r; e += r * r; }
      var score = e > 1e-9 ? (c * c) / (e * this.Ex) : 0;
      this.sum += score; this.cnt++;
      if(this.hasLag && Math.abs(d * DEC - this.lag) <= DEC && score > this.cur) this.cur = score;
      if(score > this.best){ this.best = score; this.bestD = d; }
    }
    this.sd = end;
    if(end >= MAXD){
      this.sBusy = false;
      var mean = this.cnt ? this.sum / this.cnt : 0;
      var ok = this.best > 0.01 && this.best > 6 * mean;
      if(ok){
        this.miss = 0;
        var nl = this.bestD * DEC;
        if(nl < HALF) nl = HALF;
        // aynı tepe art arda tekrar etmeden gecikmeyi kilitleme/değiştirme (tek seferlik sahte tepeleri ele)
        var want = !this.hasLag || (Math.abs(nl - this.lag) > 10 && this.best > 3 * this.cur && this.best > 0.02);
        if(want){
          if(Math.abs(nl - this.cand) <= 10) this.candN++; else { this.cand = nl; this.candN = 1; }
        } else this.candN = 0;
        if(want && this.candN >= (this.hasLag ? 3 : 2)){
          this.candN = 0;
          if(!this.hasLag){ this.lag = nl; this.hasLag = true; this.recalcE(); }
          else {
            var delta = nl - this.lag;
            if(Math.abs(delta) < T / 2) this.shiftW(delta);
            else { this.wl.fill(0); this.wr.fill(0); this.rr.fill(0); this.pl.fill(0); this.pr.fill(0); this.act = 0; this.use = false; }
            this.lag = nl; this.recalcE();
          }
        }
      } else if(this.hasLag && ++this.miss >= 12){ this.resetW(); }
      // süzgeç kötüleştiriyorsa (artık > giriş) sıfırla
      if(this.cE > 0 && this.eE > 1.5 * this.cE){ this.resetW(); }
      this.eE = 0; this.cE = 0;
    }
  }
  process(inputs, outputs){
    var inp = inputs[0], rin = inputs[1], out = outputs[0];
    var oL = out[0], oR = out[1] || out[0];
    var iL = inp && inp[0], iR = (inp && (inp[1] || inp[0])) || null;
    var r0 = rin && rin[0], r1 = rin && rin[1];
    var len = oL.length;
    var ref = this.ref, xl = this.xl, xr = this.xr, wl = this.wl, wr = this.wr;
    var n = this.n, lag = this.lag, E = this.E, has = this.hasLag;
    for(var i = 0; i < len; i++, n++){
      var r = r0 ? (r1 ? (r0[i] + r1[i]) * 0.5 : r0[i]) : 0;
      ref[n & RM] = r;
      var cl = iL ? iL[i] : 0, cr = iR ? iR[i] : 0;
      xl[n & RM] = cl; xr[n & RM] = cr;
      var dl = xl[(n - DEL) & RM], dr = xr[(n - DEL) & RM];
      // 8 kHz halkaları (yalnızca arama için)
      this.accX += (dl + dr) * 0.5; this.accR += r;
      if(++this.accC === DEC){
        this.xD[this.dn & DM] = this.accX / DEC; this.rD[this.dn & DM] = this.accR / DEC;
        this.dn++; this.accX = 0; this.accR = 0; this.accC = 0;
      }
      if(has){
        var base = n - lag + HALF, yl = 0, yr = 0, u = this.u, j;
        for(j = 0; j < T; j++) u[j] = ref[(base - j) & RM];
        var nv = u[0], ov = ref[(base - T) & RM];
        E += nv * nv - ov * ov; if(E < 0) E = 0;
        if(this.use){ for(j = 0; j < T; j++){ yl += wl[j] * u[j]; yr += wr[j] * u[j]; } }
        var el = dl - yl, er = dr - yr;
        if(E > 1e-3){
          // istatistik: referansın öz-ilişkisi ve referansla yakalanan ses arasındaki ilişki
          var rr = this.rr, pl = this.pl, pr = this.pr, u0 = u[0];
          for(j = 0; j < T; j++){ var uj = u[j]; rr[j] += u0 * uj; pl[j] += dl * uj; pr[j] += dr * uj; }
          this.act++;
          this.eE += el * el + er * er; this.cE += dl * dl + dr * dr;
        }
        oL[i] = el; oR[i] = er;
      } else { oL[i] = dl; oR[i] = dr; }
    }
    this.n = n; this.E = E;
    if(this.hasLag){
      var rr2 = this.rr, pl2 = this.pl, pr2 = this.pr;
      for(var q = 0; q < T; q++){ rr2[q] *= FORGET; pl2[q] *= FORGET; pr2[q] *= FORGET; }
      this.act *= FORGET;
      if(n >= this.nextSolve){
        this.nextSolve = n + SOLVE;
        if(this.act >= MINACT){ this.solve(); this.use = true; }
      }
    }
    if(this.sBusy) this.stepSearch();
    else if(n >= this.sNext){ this.sNext = n + SEARCH_EVERY; this.startSearch(); }
    return true;
  }
}
registerProcessor('echo-cancel', EchoCancel);
