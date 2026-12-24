'use strict';
// 🏠 首页的轮播和榜单用豆瓣的(默认用 TMDB;HOME_SOURCE=douban 或站长后台切换;没配 TMDB_API_KEY 的站直接用这个)。
//   只有 server.js 用;Vercel 版没有常驻进程,不提供。
//
// 怎么拿:豆瓣官方接口(api.douban.com)只给签了约的合作方(个人用回 403 invalid_apikey),这里用的是豆瓣手机网页自己的接口,
//   限速很紧(见 lib/douban-gate,和「相关推荐」共用)→ 由服务器定时拉好,存起来给所有人用,访客打开首页不会碰豆瓣:
//   20 个榜单一次要 100 部,6 小时一轮,一天 100 次左右;24 小时没人看首页就不拉。
//   被拒 / 连不上 → 接着用上次拿到的(存在缓存里,重启还在),过一会儿再从没拉到的地方接着拉。
// 给前端的条目写成 TMDB 的样子,首页和电视版原样能画:
//   id = 'db' + 豆瓣编号(故意不是数字,不会被当成 TMDB 编号);poster_path = '/dbp<图片编号>.jpg',
//   /api/tmdb-image/<尺寸>/dbp….jpg 认出来就去豆瓣图床拿(见 image);db_score = 豆瓣分。
//
// createHomeDouban({ http, gate, hasTmdb(), env(), db()?, cacheGet, cacheSet, log?, now?, opts? })
//   http = axios(只拿图用);gate = createDoubanGate(…);db() → better-sqlite3 | null(存后台的选择);dbWhy() → db 是 null 的原因(给站长看)
// → { source() → 'douban' | 'tmdb'(这会儿首页该用哪个), row(key, page), image(size, file), isImage(file),
//     registerRoutes(app, { adminOk }), start() }

const { UA, REFERER } = require('../douban-gate');
const { race } = require('../tmdb-host');

const DEF = Object.freeze({
    everyMs: 6 * 3600e3, idleMs: 24 * 3600e3, tickMs: 60e3,
    oldMs: 7 * 86400e3,                              // 这么久没拿到新的:有 TMDB 的站改回用 TMDB(没有的继续用旧的)
    refusedMs: 30 * 60e3, netMs: 5 * 60e3,           // 被拒 / 连不上之后,多久再接着拉
    pageSize: 20, randomSize: 60, minRow: 4, keepSec: 90 * 86400,
    heroMax: 5, heroTry: 14, leadTry: 4, heroMs: 60 * 86400e3, heroMissMs: 3 * 86400e3,
    imgHedgeMs: 3000, imgTimeoutMs: 10000,
});

const enc = encodeURIComponent;
const hot = (media, category, type) => 'subject/recent_hot/' + media + '?start=0&limit=100&category=' + enc(category) + '&type=' + enc(type);
const film = (g) => 'movie/recommend?refresh=0&start=0&count=100&selected_categories=' + enc(JSON.stringify({ 类型: g })) + '&uncollect=false&sort=U&tags=' + enc(g);
const byGenre = (g) => ({ q: [film(g)], from: 'movieRow', st: (x) => x.g.includes(g) });

// 首页的行(键 = index.html rowConfigs / tv/api.js HOME_ROWS 的键)→ 豆瓣的哪个榜单。顺序 = 第一次拉的先后
//   from + st:自己的榜单还没拿到时,先从总榜里挑出来顶着(刚装好那几分钟首页就有东西)
const ROWS = Object.freeze({
    tvRow: { q: [hot('tv', 'tv', 'tv')] },
    movieRow: { q: [hot('movie', '热门', '全部')] },
    cnRow: { q: [hot('tv', 'tv', 'tv_domestic')], from: 'tvRow', st: (x) => /^中国/.test(x.r) },
    usRow: { q: [hot('tv', 'tv', 'tv_american')], from: 'tvRow', st: (x) => /美国|英国/.test(x.r) },
    krjpRow: { q: [hot('tv', 'tv', 'tv_korean'), hot('tv', 'tv', 'tv_japanese')], from: 'tvRow', st: (x) => /韩国|日本/.test(x.r) },
    animeRow: { q: [hot('tv', 'tv', 'tv_animation')], from: 'tvRow', st: (x) => x.g.includes('动画') },
    varietyRow: { q: [hot('tv', 'show', 'show')], from: 'tvRow', st: (x) => /真人秀|脱口秀/.test(x.g) },
    scifiRow: byGenre('科幻'), actionRow: byGenre('动作'), comedyRow: byGenre('喜剧'), crimeRow: byGenre('犯罪'),
    romanceRow: byGenre('爱情'), familyRow: byGenre('动画'),
    docRow: { q: [hot('tv', 'tv', 'tv_documentary')], from: 'tvRow', st: (x) => x.g.includes('纪录片') },
    warRow: byGenre('战争'), horrorRow: byGenre('恐怖'), mysteryRow: byGenre('悬疑'), fantasyRow: byGenre('奇幻'), historyRow: byGenre('历史'),
});
const KEYS = Object.keys(ROWS);

const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const photoId = (u) => { const m = /\/(p\d{4,12})\.\w+/.exec(String(u || '')); return m ? m[1] : ''; };

// 豆瓣榜单里的一条 → { i 编号, k 类型, t 片名, p 海报, y 年份, r 地区, g 类型, s 分, c 多少人评 };不是影视 / 没海报 → null
function itemOf(x) {
    const k = x && (x.type === 'movie' || x.type === 'tv') ? x.type : '';
    const i = String((x && x.id) || ''), t = clean(x && x.title, 80), p = photoId(x && x.pic && (x.pic.normal || x.pic.large));
    if (!k || !/^\d{4,12}$/.test(i) || !t || !p) return null;
    const s = Number(x.rating && x.rating.value) || 0;
    if (k === 'movie' && !s) return null;   // 没分的电影基本还没上映,点了也没有
    const sub = String(x.card_subtitle || '').split(' / ').map((v) => v.trim()), y = /^(19|20)\d{2}$/.test(sub[0]) ? sub[0] : '';
    return { i, k, t, p, y, r: y ? sub[1] || '' : '', g: y ? sub[2] || '' : '', s: Math.round(s * 10) / 10, c: Number(x.rating && x.rating.count) || 0 };
}
function toTmdb(x) {
    const o = { id: 'db' + x.i, media_type: x.k, poster_path: '/db' + x.p + '.jpg', vote_average: x.s, vote_count: x.c, db_score: x.s, overview: '' };
    if (x.k === 'movie') { o.title = x.t; o.release_date = x.y; } else { o.name = x.t; o.first_air_date = x.y; }
    return o;
}
// 剧照里挑一张当轮播大图:横的、够大的,豆瓣按点赞排好了 → 要第一张
function pickStill(photos) {
    for (const p of Array.isArray(photos) ? photos : []) {
        const l = p && p.image && p.image.large, w = Number(l && l.width), h = Number(l && l.height);
        if (w >= 1200 && w / h >= 1.4 && w / h <= 2.6 && photoId(l.url)) return photoId(l.url);
    }
    return '';
}
const zip = (lists) => { const out = []; for (let n = 0; lists.some((l) => n < l.length); n++) for (const l of lists) if (n < l.length) out.push(l[n]); return out; };
const uniq = (list) => { const seen = new Set(); return list.filter((x) => !seen.has(x.i) && seen.add(x.i)); };

// 豆瓣图床:同一张图放在哪个主机上都有,只认豆瓣自己的来路(没有回 418)
const IMG_RE = /^db(p\d{4,12})\.jpg$/;
const isImage = (file) => IMG_RE.test(String(file || ''));
const imgSize = (size) => (/^w(185|300|342)$/.test(size) ? 's_ratio_poster' : size === 'w500' ? 'm_ratio_poster' : 'l');   // 宽 270 / 540 / 原图(最宽 1920)

const SOURCES = ['tmdb', 'douban'];
const CACHE_KEY = 'homedb:1';

function createHomeDouban(o) {
    const opts = Object.assign({}, DEF, (o && o.opts) || {});
    const now = o.now || Date.now;
    const log = o.log || (() => { });

    // ---------- 用哪个:后台选的 > 环境变量 HOME_SOURCE > 默认(配了 TMDB 用 TMDB,没配用豆瓣) ----------
    let choice = null, choiceAt = 0, table = null;
    const settingsDb = () => {
        const d = o.db && o.db();
        if (d && table !== d) { d.exec('CREATE TABLE IF NOT EXISTS app_settings (k TEXT PRIMARY KEY, v TEXT)'); table = d; }
        return d || null;
    };
    function saved() {
        if (choiceAt && now() - choiceAt < 30e3) return choice;
        choice = null; choiceAt = now();
        try { const d = settingsDb(), r = d && d.prepare("SELECT v FROM app_settings WHERE k = 'home_source'").get(); if (r && SOURCES.includes(r.v)) choice = r.v; }
        catch (e) { log('读首页来源失败: ' + e.message); }
        return choice;
    }
    const envChoice = () => { const v = String((o.env && o.env()) || '').trim().toLowerCase(); return SOURCES.includes(v) ? v : null; };
    const want = () => (!o.hasTmdb() ? 'douban' : saved() || envChoice() || 'tmdb');

    // ---------- 拿到的数据 ----------
    let data = null, lastUsed = now(), tried = {}, busy = false, retryAt = 0, lastErr = '';
    function load() {
        if (data) return data;
        let c = null;
        try { c = o.cacheGet(CACHE_KEY); } catch (e) { /* 当没存过 */ }
        data = c && c.rows && c.hero ? { rows: c.rows, hero: c.hero } : { rows: {}, hero: {} };
        return data;
    }
    const save = () => { try { o.cacheSet(CACHE_KEY, data, opts.keepSec); } catch (e) { log('存不下来: ' + e.message); } };
    const own = (key) => { const r = load().rows[key]; return r && r.items.length >= opts.minRow ? r.items : null; };
    function listOf(key) {
        const r = ROWS[key], mine = own(key);
        if (mine || !r.st) return mine;
        const l = (own(r.from) || []).filter(r.st);
        return l.length >= opts.minRow ? l : null;
    }
    const ready = () => !!own('tvRow') && !!own('movieRow') && now() - Math.min(data.rows.tvRow.at, data.rows.movieRow.at) < opts.oldMs;

    // ---------- 轮播:两个总榜交替着挑有分的新片;每部问两次(简介、剧照),记 60 天 → 平时一天只多问几次 ----------
    function heroPicks() {
        const y = new Date(now()).getFullYear() - 1, good = (k) => (own(k) || []).filter((x) => x.s >= 6 && +x.y >= y);
        return uniq(zip([good('tvRow'), good('movieRow')])).slice(0, opts.heroTry);
    }
    const heroOf = (i) => { const h = load().hero[i]; return h && now() - h.at < (h.b ? opts.heroMs : opts.heroMissMs) ? h : null; };
    const heroList = () => heroPicks().filter((x) => { const h = heroOf(x.i); return h && h.b; }).slice(0, opts.heroMax);
    // 有剧照、简介的带上
    function full(x) {
        const r = toTmdb(x), h = heroOf(x.i);
        return h && h.b ? Object.assign(r, { backdrop_path: '/db' + h.b + '.jpg', overview: h.o }) : r;
    }
    // 要凑够前 n 张,下一个该问的是谁(排在前面的先问)
    function heroNext(n) {
        let got = 0;
        for (const x of heroPicks()) { const h = heroOf(x.i); if (!h) return x; if (h.b && ++got >= n) return null; }
        return null;
    }
    // 每个榜单再配一部有剧照有简介的:杂志风主题一个榜单是一篇专题,要一部当主角(index.html magBlocks:不和轮播、别的专题重复)
    function leadNext() {
        const used = new Set(heroList().map((x) => x.i));
        for (const key of KEYS) for (const x of (own(key) || []).filter((v) => !used.has(v.i)).slice(0, opts.leadTry)) {
            const h = heroOf(x.i);
            if (!h) return x;
            if (h.b) { used.add(x.i); break; }
        }
        return null;
    }
    async function loadHero(x) {
        const at = x.k + '/' + x.i;
        let b = '', intro = '';
        try {
            b = pickStill((await o.gate.get(at + '/photos?start=0&count=30')).photos);
            if (b) intro = clean((await o.gate.get(at)).intro, 400);
        } catch (e) { if (e.code !== 'notfound') throw e; }
        data.hero[x.i] = { b, o: intro, at: now() };
        for (const [i, h] of Object.entries(data.hero)) if (now() - h.at > opts.heroMs) delete data.hero[i];
    }

    async function loadRow(key) {
        const lists = [];
        for (const q of ROWS[key].q) {
            let d = null;
            try { d = await o.gate.get(q); } catch (e) { if (e.code !== 'notfound') throw e; }
            lists.push(((d && d.items) || []).map(itemOf).filter(Boolean));
        }
        tried[key] = now();
        const items = uniq(zip(lists));
        if (items.length < opts.minRow) return log(key + ' 这次只拿到 ' + items.length + ' 部,接着用上次的');
        data.rows[key] = { at: now(), items };
    }

    // ---------- 后台慢慢拉 ----------
    function nextJob() {
        const stale = (k) => now() - Math.max((load().rows[k] || {}).at || 0, tried[k] || 0) >= opts.everyMs;
        const row = (l) => { const k = l.find(stale); return k && (() => loadRow(k)); };
        const hero = (x) => x && (() => loadHero(x));
        return row(KEYS.slice(0, 2)) || hero(heroNext(3)) || row(KEYS) || hero(heroNext(opts.heroMax)) || hero(leadNext()) || null;
    }
    async function work() {
        if (busy || want() !== 'douban' || now() < retryAt || now() - lastUsed > opts.idleMs) return;
        busy = true;
        try {
            for (let job = nextJob(), n = 0; job && n < 80 && want() === 'douban'; job = nextJob(), n++) {
                await job();
                lastErr = '';
                save();
            }
        } catch (e) {
            lastErr = e.code || e.message;
            retryAt = now() + (lastErr === 'refused' || lastErr === 'paused' ? opts.refusedMs : opts.netMs);
            log('没拉完(' + lastErr + '),' + Math.round((retryAt - now()) / 60e3) + ' 分钟后接着拉;这期间用已经拿到的');
        } finally { busy = false; }
    }
    const kick = () => { if (!busy) setImmediate(() => { work().catch((e) => log(e.message)); }); };

    // 这会儿首页该用哪个。选了豆瓣但还没拿到(刚打开)/ 太久没拿到新的:有 TMDB 的站先用 TMDB
    function current() { return want() === 'douban' && (!o.hasTmdb() || ready()) ? 'douban' : 'tmdb'; }
    function source() {
        if (want() === 'douban') { lastUsed = now(); if (!ready()) kick(); }
        return current();
    }

    // 随机盲盒:所有榜单混在一起,一小时换一次顺序(同一小时里翻页不会重复)
    let rnd = { h: 0, list: [] };
    function randomList() {
        const h = Math.floor(now() / 3600e3);
        if (rnd.h === h && rnd.list.length) return rnd.list;
        const all = uniq(KEYS.flatMap((k) => own(k) || [])).filter((x) => x.s >= 6);
        const r = (n) => { const v = Math.sin(h * 9999 + n * 7777) * 10000; return v - Math.floor(v); };
        for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(r(i) * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
        rnd = { h, list: all };
        return all;
    }
    // 一行的一页;null = 没有这一行;pending = 还没拿到,过几秒再来
    function row(key, page) {
        if (key !== 'hero' && key !== 'randomRow' && !Object.prototype.hasOwnProperty.call(ROWS, key)) return null;
        if (want() === 'douban') { lastUsed = now(); kick(); }
        const size = key === 'randomRow' ? opts.randomSize : opts.pageSize, n = Math.min(Math.max(1, parseInt(page, 10) || 1), 500);
        const list = key === 'hero' ? heroList() : key === 'randomRow' ? randomList() : listOf(key) || [];
        if (!list.length) return { results: [], pending: want() === 'douban' };
        const part = list.slice((n - 1) * size, n * size);
        return { page: n, results: part.map(full), total_pages: Math.ceil(list.length / size), total_results: list.length };
    }

    // 海报 / 剧照 → 流式响应(和 lib/tmdb-host 的 image 一样)。慢了就同时再问另一个主机
    async function image(size, file) {
        const p = IMG_RE.exec(file)[1], first = Number(p.slice(-1)) % 4, hosts = ['img1', 'img2', 'img3', 'img9'];
        const { r } = await race([hosts[first], hosts[(first + 1) % 4]], (h, signal) => o.http({
            url: 'https://' + h + '.doubanio.com/view/photo/' + imgSize(size) + '/public/' + p + '.jpg', method: 'GET', responseType: 'stream',
            headers: { 'User-Agent': UA, Referer: REFERER }, timeout: opts.imgTimeoutMs, signal,
        }), opts.imgHedgeMs, opts.imgTimeoutMs, (e) => !!(e && e.response && e.response.status === 404));
        return r;
    }

    // ---------- 站长后台 ----------
    const why = () => (o.dbWhy && o.dbWhy()) || '数据库没启用';
    function adminState() {
        const rows = KEYS.map((k) => load().rows[k]).filter(Boolean);
        return {
            saved: saved(), env: envChoice(), want: want(), current: current(), hasTmdb: !!o.hasTmdb(), dbOk: !!settingsDb(), dbWhy: settingsDb() ? '' : why(),
            rows: rows.length, total: KEYS.length, hero: heroList().length, at: rows.length ? Math.max(...rows.map((r) => r.at)) : 0,
            busy, err: now() < retryAt ? lastErr : '', retryAt: now() < retryAt ? retryAt : 0,
        };
    }
    function setChoice(v) {
        const bad = (status, msg) => Object.assign(new Error(msg), { status });
        if (v !== null && !SOURCES.includes(v)) throw bad(400, 'source 只能是 tmdb / douban / null');
        if (v === 'tmdb' && !o.hasTmdb()) throw bad(400, '没配 TMDB_API_KEY,选不了 TMDB');
        const d = settingsDb();
        if (!d) throw bad(503, '存不了：' + why());
        if (v === null) d.prepare("DELETE FROM app_settings WHERE k = 'home_source'").run();
        else d.prepare("INSERT INTO app_settings (k, v) VALUES ('home_source', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(v);
        choiceAt = 0; lastUsed = now();
        kick();
        return adminState();
    }

    function registerRoutes(app, { adminOk }) {
        // GET /api/home/douban?row=<行>&page=<页>(row=hero 轮播、randomRow 随机盲盒)→ TMDB 列表的样子;还没拿到 → 202 { pending: true }
        app.get('/api/home/douban', (req, res) => {
            const r = row(String(req.query.row || ''), req.query.page);
            if (!r) return res.status(400).json({ error: '没有这一行' });
            if (!r.results.length && r.pending) return res.status(202).set('Cache-Control', 'no-store').json(r);
            res.set('Cache-Control', 'public, max-age=600').json(r);
        });
        const adm = (fn) => (req, res) => {
            res.set('Cache-Control', 'no-store');
            if (!adminOk(req)) return res.status(403).json({ error: 'Forbidden' });
            try { res.json(fn(req)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
        };
        app.get('/api/admin/home-source', adm(() => adminState()));
        app.post('/api/admin/home-source', adm((req) => setChoice(req.body && req.body.source !== undefined ? req.body.source : '')));
    }
    function start() {
        const t = setInterval(() => { work().catch((e) => log(e.message)); }, opts.tickMs);
        if (t.unref) t.unref();
        kick();
    }
    return { source, row, image, isImage, registerRoutes, start, _work: work, _state: adminState, _set: setChoice };
}

module.exports = { createHomeDouban, isImage, itemOf, pickStill, ROWS };
