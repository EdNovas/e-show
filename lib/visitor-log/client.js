/*dg-visit*/(function () {
// 没登录访客的来访记录:整份会话快照 POST /api/stats/visit(服务器按 max / 并集合并,丢一次、重发都没事)。
// 唯一源文件就是这里:SEO 页内联;index.html / tv/index.html 里的副本改完要跑 node scripts/sync-visit-client.mjs。
// 电视老 WebView(≈Chrome 52)也跑:只写 ES5;异常一律吞掉;登录用户不记(只报一次「这个匿名会话登录了」)。
var W = window, D = document, N = navigator, L = null, S = null, on = false;
if (W.dgVisit && W.dgVisit.v === 1) return;
function g(f) { return function (a, b, c, d) { if (on) try { f(a, b, c, d); } catch (e) {} }; }
W.dgVisit = { v: 1, open: g(opened), tick: g(ticked), prompt: g(prompted), buy: g(bought), flush: g(function () { send(1); }), active: function () { return on; } };
var K = 'donggua_vs', IDLE = 1800000, U = '/api/stats/visit', ID = /^[a-z0-9]{16}$/;
var st = null, vid = '', me = -1, here = false, frac = {}, vis0 = 0, sent = 0, saved = 0, dirty = false, lastBuy = 0, timer = 0, TZ = '';
var P = location.pathname, SRC = P === '/' || P === '/index.html' ? 'spa' : /^\/tv(\/|\/index\.html)?$/.test(P) ? 'tv' : 'seo';
try { L = W.localStorage; } catch (e) {}
try { S = W.sessionStorage; } catch (e) {}
try { TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}

function now() { return Date.now(); }
function get(o, k) { try { return o ? o.getItem(k) : null; } catch (e) { return null; } }
function put(o, k, v) { try { if (o) o.setItem(k, v); } catch (e) {} }
function cut(s, n) {
    s = s == null ? '' : String(s);
    if (s.length > n) { s = s.slice(0, n); var c = s.charCodeAt(n - 1); if (c > 55295 && c < 56320) s = s.slice(0, -1); }
    return s;
}
function rid() { var s = ''; while (s.length < 16) s += Math.random().toString(36).slice(2); return s.slice(0, 16); }
function visible() { return D.visibilityState !== 'hidden'; }
// 和 index.html 的 isAuthenticated 同一口径
function authed() { var h = get(L, 'emax_auth_hash'), x = get(L, 'emax_auth_expiry'); return !!(h && x && !(now() > parseInt(x, 10))); }
function load() {
    try {
        var o = JSON.parse(get(S, K) || 'null');
        if (!o || o.v !== 1 || !ID.test(o.sid)) return null;
        o.pv = Array.isArray(o.pv) ? o.pv : []; o.op = Array.isArray(o.op) ? o.op : []; o.pl = Array.isArray(o.pl) ? o.pl : [];
        if (!o.pr || typeof o.pr !== 'object' || Array.isArray(o.pr)) o.pr = {};
        return o;
    } catch (e) { return null; }
}
function save() { saved = now(); put(S, K, JSON.stringify(st)); }
// 外站来的才算来源(本站页面之间跳转不算)
function refOf() {
    var r = D.referrer || '', m = /^[a-z][a-z0-9+.\-]*:\/\/(?:[^\/?#@]*@)?([^\/?#]*)/i.exec(r);
    return r && !(m && m[1].toLowerCase() === String(location.host).toLowerCase()) ? r : '';
}
function appKind() {
    try { var C = W.Capacitor; if (C && C.isNativePlatform && C.isNativePlatform()) return 'app'; } catch (e) {}
    if (SRC === 'tv') return 'tv';
    try { if (W.matchMedia && W.matchMedia('(display-mode: standalone)').matches) return 'pwa'; } catch (e) {}
    return N.standalone === true ? 'pwa' : '';
}
function fresh(t, ref) {
    st = { v: 1, sid: rid(), vid: vid, t0: t, la: t, ref: cut(ref, 500), land: cut(location.pathname + location.search, 500), lt: cut(D.title, 120),
        pg: 0, ms: 0, pv: [], op: [], pl: [], bu: 0, bw: '', pr: {}, app: '', anon: 1, lg: 0 };
    here = true; frac = {}; me = -1;
}
function page(t) {
    st.pg = (+st.pg || 0) + 1; st.la = t; st.app = st.app || appKind(); dirty = true;
    me = st.pv.length < 30 ? st.pv.push([cut(location.pathname + location.search, 200), cut(D.title, 80), t]) - 1 : -1;
}
// 停留时间:只算页面在前台、且 30 分钟内有过操作 / 播放的那些
function acc() {
    var t = now(), d = t - vis0;
    if (vis0 && d > 0 && t - st.la < IDLE) { st.ms = (+st.ms || 0) + Math.min(d, 60000); dirty = true; }
    vis0 = visible() ? t : 0;
}
// <head> 里跑的时候 <title> 可能还没解析到:发送前补上
function fix() {
    var t = D.title || '';
    if (me >= 0 && st.pv[me] && !st.pv[me][1]) st.pv[me][1] = cut(t, 80);
    if (here && !st.lt) st.lt = cut(t, 120);
}
function body(x, lite) {
    var sc = W.screen || {}, b = { v: 1, sid: st.sid, vid: st.vid, src: SRC, t0: st.t0, ref: st.ref, land: st.land, lt: st.lt, pg: st.pg, ms: Math.round(+st.ms || 0),
        pv: lite ? [] : st.pv, op: lite ? [] : st.op, pl: st.pl, bu: st.bu, bw: st.bw, pr: st.pr, app: st.app, sw: sc.width || 0, sh: sc.height || 0, tz: TZ, lang: N.language || '' };
    if (x) b.lg = x;
    return JSON.stringify(b);
}
function big(j) { try { return encodeURIComponent(j).replace(/%[0-9A-F]{2}/g, '.').length > 16000; } catch (e) { return true; } }
function post(x) {
    var j = body(x);
    // 超过服务器 16KB 上限:这次不带页面 / 打开过的列表(之前报过的服务器留着)
    if (j.length > 5000 && big(j)) j = body(x, 1);
    try { if (N.sendBeacon && N.sendBeacon(U, new Blob([j], { type: 'text/plain;charset=UTF-8' }))) return; } catch (e) {}
    try { var r = new XMLHttpRequest(); r.open('POST', U, true); r.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8'); r.send(j); } catch (e) {}
}
function send(force) {
    acc();
    if (!dirty && !force) return;
    fix(); post(); dirty = false; sent = now();
}
// 闲置超过 30 分钟又回来:算新会话(来源记成直接打开)
function roll(t) { send(); fresh(t, ''); page(t); save(); send(); }
function poke() {
    try {
        if (!on) return;
        var t = now();
        if (t - st.la > IDLE) roll(t);
        st.la = t;
    } catch (e) {}
}
function stop() { on = false; if (timer) clearInterval(timer); timer = 0; }
// 匿名会话里登录了:带上令牌报一次,之后这个标签页不再记
function conv() {
    acc();
    post({ token: get(L, 'emax_auth_hash') || '', type: get(L, 'emax_auth_type') || '' });
    st.lg = 1; save(); stop();
}
function beat() {
    try {
        if (!on) return;
        if (authed()) return conv();
        acc(); save();
        if (dirty && now() - sent >= 60000) send();
    } catch (e) {}
}
function opened(title) {
    title = cut(title, 80);
    if (!title) return;
    for (var i = 0; i < st.op.length; i++) if (st.op[i] && st.op[i][0] === title) return;
    if (st.op.length < 40) { st.op.push([title, now()]); dirty = true; save(); }
}
function ticked(title, ep, sec, live) {
    sec = +sec; title = cut(title, 80); ep = cut(ep, 40);
    if (!(sec > 0 && sec <= 3) || !title) return;
    var t = now(), p = null, i, f;
    st.la = t;
    for (i = 0; i < st.pl.length; i++) if (st.pl[i] && st.pl[i][0] === title && st.pl[i][1] === ep) { p = st.pl[i]; break; }
    if (!p) { if (st.pl.length >= 40) return; i = st.pl.push(p = [title, ep, 0, live ? 1 : 0]) - 1; }
    if (live) p[3] = 1;
    f = (frac[i] || 0) + sec; frac[i] = f - Math.floor(f); f = Math.floor(f);
    if (f) { p[2] = (+p[2] || 0) + f; dirty = true; }
    if (t - saved >= 5000) save();
}
function prompted(kind) {
    var k = cut(kind, 20) || 'other', n = 0, x, H = Object.prototype.hasOwnProperty;
    if (k === '__proto__') return;
    if (!H.call(st.pr, k)) { for (x in st.pr) if (H.call(st.pr, x)) n++; if (n >= 20) return; }
    st.pr[k] = (+st.pr[k] || 0) + 1; dirty = true; save();
}
// 点了开通 / 续费链接:马上发(页面可能就此跳走)。自动识别的 'link' 和调用方同一下点击报的位置只算一次,位置用调用方的
function bought(where) {
    var t = now(), w = cut(where, 20) || 'link';
    if (t - lastBuy < 1500) { if (w !== 'link' && st.bw === 'link') st.bw = w; }
    else { st.bu = (+st.bu || 0) + 1; if (!st.bw) st.bw = w; }
    lastBuy = t; st.la = t; dirty = true; save(); send(1);
}
// 起步(back = 从往返缓存回来):先看登录,再决定接着原会话还是开新会话
function boot(back) {
    var t = now(), o = load(), old = st && st.sid, v = get(L, 'donggua_vid');
    stop();
    if (authed()) { if (o && o.anon === 1 && o.lg !== 1) { st = o; conv(); } return; }
    vid = ID.test(v || '') ? v : o && ID.test(o.vid || '') ? o.vid : rid();
    put(L, 'donggua_vid', vid);
    if (!o || o.lg === 1 || !(t - o.la <= IDLE)) { fresh(t, back ? '' : refOf()); page(t); }
    else {
        if (o.sid !== old) { here = false; frac = {}; me = -1; }
        st = o;
        if (!ID.test(st.vid || '')) st.vid = vid;
        if (back) st.la = t; else page(t);
    }
    on = true; vis0 = visible() ? t : 0; timer = setInterval(beat, 15000); save();
}

if (N.webdriver || /bot\b|spider|crawl|headless|lighthouse/i.test(String(N.userAgent || '').replace(/cubot/ig, ''))) return;
try { boot(0); } catch (e) { on = false; }
try {
    D.addEventListener('visibilitychange', function () {
        try { if (!on) return; if (visible()) { poke(); vis0 = now(); } else { send(); save(); } } catch (e) {}
    });
    W.addEventListener('pagehide', function () { try { if (on) { send(); save(); } } catch (e) {} });
    W.addEventListener('pageshow', function (e) { try { if (e && e.persisted && st) { boot(1); if (on) send(); } } catch (x) {} });
    // 开通 VPN / 续费链接(ednovas.me、*.ednovas.me、domain.ednovas.xyz)。链接上写了 data-buy="位置" 的记成那个位置(如播放页卡顿提示 stall):
    //   这里在捕获阶段最先跑、服务器又只认第一次报的位置,元素自己的 @click 里再报就晚了
    D.addEventListener('click', function (e) {
        try {
            if (!on) return;
            var a = e.target, h;
            while (a && !(a.nodeName && /^a$/i.test(a.nodeName) && a.href)) a = a.parentNode;
            h = a ? String(a.hostname || '').toLowerCase() : '';
            if (h === 'ednovas.me' || /\.ednovas\.me$/.test(h) || h === 'domain.ednovas.xyz') bought((a.getAttribute && a.getAttribute('data-buy')) || 'link');
        } catch (x) {}
    }, true);
    var ev = ['mousedown', 'mousemove', 'keydown', 'touchstart', 'scroll', 'wheel'];
    for (var i = 0; i < ev.length; i++) D.addEventListener(ev[i], poke, { capture: true, passive: true });
    if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', function () { try { if (on) send(); } catch (e) {} });
    else if (on) send();
} catch (e) {}
})();
