'use strict';
// 🌐 SEO(只做简体中文的 Google 用户):服务器直出的落地页 / 分集页 / 列表页 + 站点地图。
//   旧版 /movie/:id、/tv/:id 是 TMDB 薄页(「立即观看」点了是死链),/sitemap.xml 只有 80 部欧美热门片 → 几乎什么都收录不了。
//   这里改成只给「我们的资源站真能播」的片子出页面:
//
// 片库(后台预计算,存 cache.db 里 seo_ 开头的表):
//   · 候选片名:追剧日历的 cal_items(资源站最近 9 周更新过的,带年份)+ 片名索引 ti_titles(每天扫一遍,只要近两年更新过的
//     电视剧 / 电影 / 动漫 / 综艺,伦理 / 体育 / 短剧 / 纪录片不要)+ 追剧日历 TMDB 排期 cal_sched(自带 TMDB id,不用再搜)
//   · 片名 → TMDB 用 /search/multi + 严格匹配(见 ./match.js):归一化后同名、知道年份就差 ≤ 1 年;同名多部只留最像的一部,
//     分不清的不认。每天最多 1500 次、每秒最多 2 次;认过的不再搜(没认出来的 30 天后资源站又更新了才重试)
//   · 绝不请求资源站(不做搜索扇出)、绝不拉 m3u8
//   · TMDB 详情 / 演职员 / 每一季存 seo_tmdb(详情 2 天、在播的季 1 天、播完的季 3 天;过期的最多再用 30 天,后台刷新)+ 内存 LRU:
//     一次页面访问冷的时候最多 1 次 TMDB 请求,热的时候 0 次
//
// 页面(所有 UA 同一份 HTML,不跳转;canonical 用 getSiteUrl(req),线上 SITE_URL=https://ednovas.video):
//   /movie/:id、/tv/:id               落地页(片库里没有 → 404;TMDB 连不上 → 503 + Retry-After)
//   /tv/:id/:season/:ep               分集页(只有 TMDB 有中文分集简介、已播出、这一季有片源对上的集才有,否则 404)
//   /today、/category/(tv|movie|anime|variety)?page=N    今日更新 / 分类列表
//   /sitemap.xml(索引)→ /sitemaps/hubs.xml、/sitemaps/titles-N.xml、/sitemaps/episodes-N.xml(每个 ≤ 45000 条,最多 1 小时重算一次)
//
// createSeo({ db, tmdbGet, getSiteUrl, escapeHtml, updateCalendar, titleIndex, log, now?, opts? })
//   db             () → better-sqlite3 连接或 null(cache.db;追剧日历的表也在这个库里)
//   tmdbGet        async (path, params) → TMDB JSON(没配 TMDB_API_KEY 时传 null)
//   getSiteUrl     (req) → 'https://站点'
//   updateCalendar 追剧日历实例或 null(null = 不读 cal_ 表)
//   titleIndex     片名索引实例或 null(用它的 _db() 只读扫 ti_titles)
// → { install(app), canonicalForPlaySync(name, siteUrl?), footerHtml(siteUrl), start(), stop(), tick(), status() }
//
// 没有 sqlite(Vercel)或片库还是空的:落地页退回「任意 TMDB id 都出页」(和旧版一样能打开),播放按钮用 TMDB 片名;
//   片库里有了第一部之后就只认片库里的。没有 TMDB 也没有片库 → 落地页 404。
const { norm, hasHan, splitName, pickMatch, catFor, catOfType, yearOf, NSFW_RE, CATS } = require('./match');
const { createRenderer, HUB_ORDER } = require('./render');

const DEF = Object.freeze({
    brand: 'E视界',
    tickMs: 5 * 60e3, firstDelayMs: 3 * 60e3,
    // TMDB:后台每天最多 dailyBudget 次、两次之间 ≥ gapMs(≤ 2 次/秒)、每轮最多 perTick 次;页面现查另算(每分钟 / 每天 / 同时几个)
    dailyBudget: 1500, perTick: 10, gapMs: 550, fgPerMin: 60, fgConcurrent: 4, fgDaily: 6000,
    detailTtlMs: 2 * 86400e3, seasonTtlMs: 86400e3, seasonDoneTtlMs: 3 * 86400e3, goneTtlMs: 7 * 86400e3, staleMaxMs: 30 * 86400e3,
    // 片名索引:每天扫一遍(每块 2000 行,块间让路),只要近两年更新过的,留前 6 万个(几个站都有的、最近更新的排前面)
    tiEveryMs: 24 * 3600e3, tiChunk: 2000, tiGapMs: 15, tiMaxAgeMs: 2 * 365 * 86400e3, tiKeep: 60000, upsertChunk: 1000,
    retryErrMs: 6 * 3600e3, retryNoneMs: 30 * 86400e3, searchTtlMs: 20 * 86400e3, prefetchTop: 300,
    sitemapEveryMs: 3600e3, sitemapMax: 45000, titlesMax: 200000, episodesMax: 100000,
    pageSize: 48, maxPages: 100, todayMax: 100,
    footerMs: 10 * 60e3, footerTitles: 20, htmlCacheMs: 10 * 60e3, htmlCacheMax: 300, lruMax: 300, lruBytes: 24e6, xmlCacheBytes: 16e6,
    canonPosMs: 3600e3, canonNegMs: 10 * 60e3, canonMax: 5000,
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS seo_cand (
    nk      TEXT PRIMARY KEY,
    name    TEXT NOT NULL,
    cat     TEXT NOT NULL DEFAULT '',
    year    INTEGER NOT NULL DEFAULT 0,
    t       INTEGER NOT NULL DEFAULT 0,
    n       INTEGER NOT NULL DEFAULT 0,
    src     TEXT NOT NULL DEFAULT '',
    play    INTEGER NOT NULL DEFAULT 0,
    pri     INTEGER NOT NULL DEFAULT 0,
    hint    INTEGER NOT NULL DEFAULT 0,
    st      TEXT NOT NULL DEFAULT '',
    tried   INTEGER NOT NULL DEFAULT 0,
    mtype   TEXT NOT NULL DEFAULT '',
    mid     INTEGER NOT NULL DEFAULT 0,
    season  INTEGER NOT NULL DEFAULT 0,
    mname   TEXT NOT NULL DEFAULT '',
    myear   INTEGER NOT NULL DEFAULT 0,
    mposter TEXT NOT NULL DEFAULT '',
    mcat    TEXT NOT NULL DEFAULT '',
    at      INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS seo_cand_m ON seo_cand (mtype, mid);
CREATE INDEX IF NOT EXISTS seo_cand_q ON seo_cand (st, pri);
CREATE INDEX IF NOT EXISTS seo_cand_r ON seo_cand (st, tried);
CREATE INDEX IF NOT EXISTS seo_cand_h ON seo_cand (hint) WHERE hint > 0;
CREATE TABLE IF NOT EXISTS seo_title (
    type   TEXT NOT NULL,
    id     INTEGER NOT NULL,
    nk     TEXT NOT NULL DEFAULT '',
    name   TEXT NOT NULL,
    year   INTEGER NOT NULL DEFAULT 0,
    cat    TEXT NOT NULL,
    play   TEXT NOT NULL,
    poster TEXT NOT NULL DEFAULT '',
    t      INTEGER NOT NULL DEFAULT 0,
    gone   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (type, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS seo_title_cat ON seo_title (cat, gone, t);
CREATE INDEX IF NOT EXISTS seo_title_t ON seo_title (gone, t);
CREATE INDEX IF NOT EXISTS seo_title_nk ON seo_title (nk);
CREATE TABLE IF NOT EXISTS seo_tmdb (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS seo_ep (id INTEGER NOT NULL, season INTEGER NOT NULL, ep INTEGER NOT NULL, t INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (id, season, ep)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS seo_ep_t ON seo_ep (t);
CREATE TABLE IF NOT EXISTS seo_state (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;`;

const DONE_RE = /全\s*\d+\s*[集话話期]|\d+\s*[集话話期]\s*全|完结|大结局|已完/;
const AREA = { CN: '中国大陆', HK: '中国香港', TW: '中国台湾', MO: '中国澳门', KR: '韩国', JP: '日本', US: '美国', GB: '英国', TH: '泰国', IN: '印度', FR: '法国',
    DE: '德国', CA: '加拿大', AU: '澳大利亚', ES: '西班牙', IT: '意大利', SG: '新加坡', MY: '马来西亚', RU: '俄罗斯', NZ: '新西兰', IE: '爱尔兰', SE: '瑞典', DK: '丹麦', BR: '巴西', MX: '墨西哥', TR: '土耳其', PH: '菲律宾', VN: '越南', ID: '印度尼西亚' };
const TODAY_CATS = [['tv', '电视剧'], ['anime', '动漫'], ['variety', '综艺'], ['movie', '电影'], ['doc', '纪录片']];
const CC_PAGE = 'public, max-age=600, s-maxage=86400, stale-while-revalidate=86400';
const CC_HUB = 'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400';
const CC_404 = 'public, max-age=300';
const CC_XML = 'public, max-age=3600';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
const DEFAULT_SITE = 'https://ednovas.video';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cnDay = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
const dateOk = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : '');
const posterOk = (p) => (/^\/[A-Za-z0-9]+\.(?:jpg|jpeg|png|webp)$/i.test(String(p || '')) ? String(p) : '');
const str = (x, n) => String(x == null ? '' : x).slice(0, n || 200);
const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const lastmod = (t) => (t > 0 ? new Date(t).toISOString().replace(/\.\d{3}Z$/, '+00:00') : '');
const GENERIC_EP = /^(?:第\s*\d+\s*[集话話]|episode\s*\d+|ep\.?\s*\d+|\d+)$/i;
function escDefault(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function cleanSite(s) {
    const v = String(s || '').trim().replace(/\/+$/, '');
    return /^https?:\/\/(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/.test(v) ? v : '';
}
// 能出分集页的集:已播出、TMDB 有像样的中文简介
function epPageOk(e, today) {
    return !!e && e.e >= 1 && !!e.air && e.air <= today && hasHan(e.overview) && String(e.overview).replace(/\s+/g, '').length >= 12;
}
// 剧集很长(上千集的动漫)只列开头 10 集 + 最新 150 集
function epRange(cap) {
    const out = [];
    if (!(cap > 0)) return out;
    if (cap <= 200) { for (let i = 1; i <= cap; i++) out.push(i); return out; }
    for (let i = 1; i <= 10; i++) out.push(i);
    out.push(null);
    for (let i = cap - 149; i <= cap; i++) out.push(i);
    return out;
}
function displayName(d, fallback) {
    if (d && hasHan(d.name)) return d.name;
    if (d && hasHan(d.orig)) return d.orig;
    return fallback || (d && (d.name || d.orig)) || '';
}

function trimDetail(type, d) {
    const credits = d.credits || {};
    const crew = Array.isArray(credits.crew) ? credits.crew : [];
    const dirs = type === 'movie' ? crew.filter((c) => c && c.job === 'Director').map((c) => str(c.name, 60))
        : (Array.isArray(d.created_by) ? d.created_by : []).map((c) => str(c && c.name, 60));
    const countries = type === 'tv' && Array.isArray(d.origin_country) && d.origin_country.length ? d.origin_country
        : (Array.isArray(d.production_countries) ? d.production_countries.map((c) => c && c.iso_3166_1) : []);
    const ep = (x) => (x && Number(x.season_number) >= 0 ? { s: Number(x.season_number) || 0, e: Number(x.episode_number) || 0, air: dateOk(x.air_date) } : null);
    return {
        type, id: Number(d.id), name: str(d.name || d.title, 120).trim(), orig: str(d.original_name || d.original_title, 120).trim(),
        overview: str(d.overview, 2000).trim(), date: dateOk(d.first_air_date || d.release_date), poster: posterOk(d.poster_path),
        genres: (Array.isArray(d.genres) ? d.genres : []).filter((g) => g && g.name).slice(0, 6).map((g) => ({ id: Number(g.id) || 0, name: str(g.name, 20) })),
        runtime: Number(d.runtime) || (Array.isArray(d.episode_run_time) && Number(d.episode_run_time[0])) || 0,
        nSeasons: Number(d.number_of_seasons) || 0, nEpisodes: Number(d.number_of_episodes) || 0,
        seasons: (Array.isArray(d.seasons) ? d.seasons : []).filter((x) => x && Number(x.season_number) >= 1).slice(0, 80)
            .map((x) => ({ n: Number(x.season_number), count: Number(x.episode_count) || 0, air: dateOk(x.air_date) })),
        countries: countries.filter((c) => typeof c === 'string' && /^[A-Z]{2}$/.test(c)).slice(0, 4),
        cast: (Array.isArray(credits.cast) ? credits.cast : []).filter((c) => c && c.name).slice(0, 12).map((c) => ({ name: str(c.name, 60), role: str(c.character, 40) })),
        directors: dirs.filter(Boolean).slice(0, 4),
        recs: (d.recommendations && Array.isArray(d.recommendations.results) ? d.recommendations.results : []).filter((r) => r && Number(r.id) > 0).slice(0, 20)
            .map((r) => ({ type: r.media_type === 'movie' ? 'movie' : r.media_type === 'tv' ? 'tv' : type, id: Number(r.id) })),
        status: str(d.status, 40), last: ep(d.last_episode_to_air), next: ep(d.next_episode_to_air),
    };
}
function trimSeason(d, s) {
    return {
        n: s,
        eps: (d && Array.isArray(d.episodes) ? d.episodes : []).filter((e) => e && Number(e.episode_number) >= 1).slice(0, 3000).map((e) => ({
            e: Number(e.episode_number), name: str(e.name, 80).trim(), overview: str(e.overview, 600).trim(), air: dateOk(e.air_date), runtime: Number(e.runtime) || 0,
        })),
    };
}

function createSeo(o) {
    o = o || {};
    const opts = Object.assign({}, DEF, o.opts || {});
    const log = typeof o.log === 'function' ? o.log : () => { };
    const now = typeof o.now === 'function' ? o.now : Date.now;
    const esc = typeof o.escapeHtml === 'function' ? o.escapeHtml : escDefault;
    const getDbFn = typeof o.db === 'function' ? o.db : () => o.db || null;
    const tmdbGet = typeof o.tmdbGet === 'function' ? o.tmdbGet : null;
    const getSiteUrl = typeof o.getSiteUrl === 'function' ? o.getSiteUrl : null;
    const titleIndex = o.titleIndex || null;
    const updateCalendar = o.updateCalendar || null;   // 只用来判断追剧日历开没开;数据直接读同库的 cal_items / cal_sched
    const R = createRenderer({ esc, brand: opts.brand });

    let ready = null, stmts = new Map(), tables = { at: 0, set: new Set() }, catalog = { at: 0, ok: false };
    let timer = null, first = null, running = false, stopped = false, lastClean = 0;
    const lru = new Map();                       // TMDB 详情 / 季:k → {v, at, sz}
    let lruBytes = 0;
    const pages = new Map();                     // 渲染好的页面:k → {status, body, cc, at}
    const inflight = new Map();
    const canon = new Map();                     // nk → {p, at}
    const canonPend = new Set();
    let canonTimer = null;
    const foot = new Map();
    let smap = null;
    const wantSeason = new Set(), wantDetail = new Set();
    let budget = { day: '', bg: 0, fg: 0 };
    let fgActive = 0, fgWin = { at: 0, n: 0 }, bgLast = 0, bgChain = Promise.resolve();

    const E = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };

    // ---------- 数据库 ----------
    function dbOk() {
        let db = null;
        try { db = getDbFn(); } catch (e) { db = null; }   // server.js 里 REQ_DB_OK 有 TDZ:启动早期调到会抛,当作没库
        if (!db) return null;
        if (ready !== db) {
            try { db.exec(SCHEMA); } catch (e) { log('建表失败:', e.message); return null; }
            ready = db; stmts = new Map(); tables = { at: 0, set: new Set() }; catalog = { at: 0, ok: false };
        }
        return db;
    }
    function q(sql) {
        let s = stmts.get(sql);
        if (!s) { s = ready.prepare(sql); stmts.set(sql, s); }
        return s;
    }
    function hasTable(name) {
        if (tables.set.has(name)) return true;
        if (tables.at && Date.now() - tables.at < 30e3) return false;
        tables = { at: Date.now(), set: new Set(q("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)) };
        return tables.set.has(name);
    }
    const calOn = () => !!updateCalendar && !!dbOk() && hasTable('cal_items');
    const schedOn = () => !!updateCalendar && !!dbOk() && hasTable('cal_sched');
    function stGet(k) { try { const r = q('SELECT v FROM seo_state WHERE k = ?').get(k); return r ? r.v : null; } catch (e) { return null; } }
    function stSet(k, v) { try { q('INSERT INTO seo_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v)); } catch (e) { /* 只是记账 */ } }

    // ---------- TMDB:额度 / 节流 ----------
    function budgetTake(kind) {
        const day = cnDay(now());
        if (budget.day !== day) {
            budget = { day, bg: 0, fg: 0 };
            if (dbOk()) { try { const j = JSON.parse(stGet('budget') || '{}'); if (j.day === day) budget = { day, bg: +j.bg || 0, fg: +j.fg || 0 }; } catch (e) { /* 重新记 */ } }
        }
        if (budget[kind] >= (kind === 'bg' ? opts.dailyBudget : opts.fgDaily)) return false;
        budget[kind]++;
        if (dbOk()) stSet('budget', JSON.stringify(budget));
        return true;
    }
    function fgRateOk() {
        const t = now();
        if (t - fgWin.at >= 60e3 || t < fgWin.at) fgWin = { at: t, n: 0 };
        if (fgWin.n >= opts.fgPerMin) return false;
        fgWin.n++;
        return true;
    }
    function bgSlot() {   // 后台请求排队,两次之间至少 gapMs
        const p = bgChain.then(async () => {
            const w = bgLast + opts.gapMs - Date.now();
            if (w > 0) await sleep(w);
            bgLast = Date.now();
        });
        bgChain = p.catch(() => { });
        return p;
    }
    // kind: 'fg' 页面现查(不排队,超了就算忙)/ 'bg' 后台(排队 + 每天额度)
    async function tmdbCall(kind, p, params) {
        if (!tmdbGet) throw E('notmdb');
        if (kind === 'bg') {
            await bgSlot();
            if (stopped) throw E('budget', 'stopped');
            if (!budgetTake('bg')) throw E('budget');
        } else {
            if (fgActive >= opts.fgConcurrent || !fgRateOk() || !budgetTake('fg')) throw E('busy');
            fgActive++;
        }
        try {
            const d = await tmdbGet(p, params);
            if (d == null || typeof d !== 'object') throw E('notmdb');
            return d;
        } catch (e) {
            if (e && e.code === 'notmdb') throw e;
            if (e && e.response && e.response.status === 404) throw E('notfound');
            throw E('fail', (e && e.message) || 'tmdb');
        } finally { if (kind === 'fg') fgActive--; }
    }
    function once(k, fn) {
        if (inflight.has(k)) return inflight.get(k);
        const p = Promise.resolve().then(fn).finally(() => inflight.delete(k));
        inflight.set(k, p);
        return p;
    }

    // ---------- TMDB:缓存 ----------
    // LRU 按条数 + 大致字节数两头限(上千集的动漫一季就几百 KB)
    function lruPut(k, x) {
        const old = lru.get(k);
        if (old) { lruBytes -= old.sz || 0; lru.delete(k); }
        lru.set(k, x);
        lruBytes += x.sz || 0;
        while (lru.size > 1 && (lru.size > opts.lruMax || lruBytes > opts.lruBytes)) {
            const k0 = lru.keys().next().value;
            const o0 = lru.get(k0);
            lru.delete(k0);
            lruBytes -= (o0 && o0.sz) || 0;
        }
    }
    function peek(k) {   // 读缓存但不进 LRU(后台批量用,别把页面常用的挤掉)
        const m = lru.get(k);
        if (m) return m;
        if (!dbOk()) return null;
        try { const r = q('SELECT v, at FROM seo_tmdb WHERE k = ?').get(k); return r ? { v: JSON.parse(r.v), at: r.at, sz: r.v.length } : null; } catch (e) { return null; }
    }
    function cacheGet(k) {
        const m = lru.get(k);
        if (m) { lru.delete(k); lru.set(k, m); return m; }
        const x = peek(k);
        if (x) lruPut(k, x);
        return x;
    }
    function cachePut(k, v) {
        const s = JSON.stringify(v);
        const x = { v, at: now(), sz: s.length };
        lruPut(k, x);
        if (dbOk()) { try { q('INSERT INTO seo_tmdb (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at').run(k, s, x.at); } catch (e) { /* 只是缓存 */ } }
        return x;
    }
    const dKey = (type, id) => type + ':' + id;
    const sKey = (id, s) => 'tv:' + id + ':s' + s;
    const fresh = (x, ttl) => !!x && now() - x.at < ttl && now() >= x.at - 60e3;
    const usable = (x) => !!x && now() - x.at < opts.staleMaxMs;
    function seasonTtl(v) {   // 还在播(最近 30 天有新集或有没定日子的集)1 天,播完了 3 天
        const eps = (v && v.eps) || [];
        const cut = addDays(cnDay(now()), -30);
        return !eps.length || eps.some((e) => !e.air || e.air > cut) ? opts.seasonTtlMs : opts.seasonDoneTtlMs;
    }
    function queueDetail(type, id) { if (wantDetail.size < 500) wantDetail.add(type + ':' + id); }
    function queueSeason(id, s) { if (wantSeason.size < 500) wantSeason.add(id + ':' + s); }

    async function detail(type, id, kind) {
        const k = dKey(type, id);
        const c = cacheGet(k);
        if (c && fresh(c, c.v && c.v.gone ? opts.goneTtlMs : opts.detailTtlMs)) return c.v;
        if (c && kind === 'fg' && usable(c) && !(c.v && c.v.gone)) { queueDetail(type, id); return c.v; }   // 过期的先用着,后台刷新
        return once(k, async () => {
            try {
                const d = await tmdbCall(kind, '/' + type + '/' + id, { language: 'zh-CN', append_to_response: 'credits,recommendations' });
                if (Number(d.id) !== id) throw E('fail', 'bad detail');
                const v = trimDetail(type, d);
                cachePut(k, v);
                syncTitleFromDetail(type, id, v);
                return v;
            } catch (e) {
                if (e.code === 'notfound') { const v = { gone: 1 }; cachePut(k, v); setGone(type, id, 1); return v; }
                if (kind === 'bg' && (e.code === 'budget' || e.code === 'notmdb')) throw e;
                if (usable(c) && !(c.v && c.v.gone)) return c.v;   // 刷新失败:旧的接着用
                throw e;
            }
        });
    }
    async function season(id, s, kind) {
        const k = sKey(id, s);
        const c = cacheGet(k);
        if (c && fresh(c, seasonTtl(c.v))) return c.v;
        if (c && kind === 'fg' && usable(c)) { queueSeason(id, s); return c.v; }
        return once(k, async () => {
            try {
                const d = await tmdbCall(kind, '/tv/' + id + '/season/' + s, { language: 'zh-CN' });
                const v = trimSeason(d, s);
                cachePut(k, v);
                syncEpisodes(id, s, v);
                return v;
            } catch (e) {
                if (e.code === 'notfound') { const v = { n: s, eps: [], gone: 1 }; cachePut(k, v); syncEpisodes(id, s, v); return v; }
                if (kind === 'bg' && (e.code === 'budget' || e.code === 'notmdb')) throw e;
                if (usable(c)) return c.v;
                throw e;
            }
        });
    }

    // ---------- 片库 ----------
    function titleRow(type, id) {
        if (!dbOk()) return null;
        try { return q('SELECT * FROM seo_title WHERE type = ? AND id = ?').get(type, id) || null; } catch (e) { return null; }
    }
    // 片库里有没有片子(有了就只认片库里的;没有 = 刚部署 / 没 sqlite → 任意 TMDB id 都出页)
    function catalogReady() {
        if (!dbOk()) return false;
        if (catalog.ok) return true;
        if (catalog.at && Date.now() - catalog.at < 30e3) return false;
        catalog.at = Date.now();
        try { catalog.ok = !!q('SELECT 1 AS x FROM seo_title WHERE gone = 0 LIMIT 1').get(); } catch (e) { catalog.ok = false; }
        return catalog.ok;
    }
    function setGone(type, id, g) {
        if (!dbOk()) return;
        try { q('UPDATE seo_title SET gone = ? WHERE type = ? AND id = ?').run(g, type, id); } catch (e) { /* ignore */ }
    }
    function syncTitleFromDetail(type, id, v) {
        const r = titleRow(type, id);
        if (!r || !v || v.gone) return;
        const name = displayName(v, r.name), year = yearOf(v.date) || r.year, poster = v.poster || r.poster;
        try {
            if (name !== r.name || year !== r.year || poster !== r.poster || r.gone) {
                q('UPDATE seo_title SET name = ?, nk = ?, year = ?, poster = ?, gone = 0 WHERE type = ? AND id = ?').run(name, norm(name), year, poster, type, id);
            }
        } catch (e) { /* ignore */ }
    }
    function syncEpisodes(id, s, v) {
        const db = dbOk();
        if (!db) return;
        const today = cnDay(now());
        try {
            db.transaction(() => {
                q('DELETE FROM seo_ep WHERE id = ? AND season = ?').run(id, s);
                for (const e of (v && v.eps) || []) {
                    if (epPageOk(e, today)) q('INSERT OR REPLACE INTO seo_ep (id, season, ep, t) VALUES (?, ?, ?, ?)').run(id, s, e.e, Date.parse(e.air + 'T12:00:00Z') || now());
                }
            })();
        } catch (e) { /* ignore */ }
    }
    // 这一部(tv id)每一季对上的资源站片名:season → 片名(同一季几个叫法取最近更新的;0 = 片名里没写第几季)
    function playMap(id) {
        const m = new Map();
        if (!dbOk()) return m;
        try {
            for (const r of q("SELECT name, season FROM seo_cand WHERE mtype = 'tv' AND mid = ? AND st = 'ok' AND play = 1 ORDER BY t DESC").all(id)) {
                const s = r.season || 0;
                if (!m.has(s)) m.set(s, r.name);
            }
        } catch (e) { /* ignore */ }
        return m;
    }
    // 第 s 季用哪个片名去播:有写明第 s 季的用它;第 1 季也认没写季号的
    const playFor = (pm, s) => pm.get(s) || (s === 1 ? pm.get(0) : null) || null;
    function latestOf(playName) {
        if (!playName || !calOn()) return null;
        try {
            const r = q('SELECT remarks, ep, t FROM cal_items WHERE nk = ? ORDER BY t DESC LIMIT 1').get(norm(playName));
            if (!r) return null;
            return { ep: Number(r.ep) || 0, remarks: String(r.remarks || ''), done: DONE_RE.test(String(r.remarks || '')), t: r.t };
        } catch (e) { return null; }
    }
    // 资源站片名 → 落地页路径(没认出来 / 片子没了 → null)
    function pathForNk(nk) {
        if (!nk || !dbOk()) return null;
        try {
            let r = q(`SELECT c.mtype AS type, c.mid AS id FROM seo_cand c JOIN seo_title s ON s.type = c.mtype AND s.id = c.mid AND s.gone = 0
                WHERE c.nk = ? AND c.st = 'ok' AND c.play = 1`).get(nk);
            if (!r) r = q('SELECT type, id FROM seo_title WHERE nk = ? AND gone = 0 ORDER BY t DESC LIMIT 1').get(nk);
            return r ? '/' + r.type + '/' + r.id : null;
        } catch (e) { return null; }
    }
    // 用这一部所有对上的资源站片名重算 seo_title(主播放名 = 最近更新的那条;lastmod = 资源站最近更新时刻)
    function refreshTitle(type, id) {
        if (!type || !id || !dbOk()) return;
        try {
            const rows = q("SELECT * FROM seo_cand WHERE mtype = ? AND mid = ? AND st = 'ok' AND play = 1 ORDER BY t DESC").all(type, id);
            if (!rows.length) { q('DELETE FROM seo_title WHERE type = ? AND id = ?').run(type, id); return; }
            const top = rows[0];
            const named = rows.find((r) => r.mname && hasHan(r.mname)) || rows.find((r) => r.mname) || top;
            const dc = peek(dKey(type, id));
            const dv = dc && dc.v && !dc.v.gone ? dc.v : null;
            const name = dv ? displayName(dv, named.mname || splitName(top.name).base) : (named.mname || splitName(top.name).base);
            const year = (dv && yearOf(dv.date)) || named.myear || 0;
            const poster = (dv && dv.poster) || (rows.find((r) => r.mposter) || {}).mposter || '';
            const cat = CATS.indexOf(named.mcat) >= 0 ? named.mcat : catFor(type, [], top.cat);
            let t = 0;
            for (const r of rows) t = Math.max(t, r.t || 0);
            q(`INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(type, id) DO UPDATE SET nk = excluded.nk, name = excluded.name, year = excluded.year, cat = excluded.cat,
                    play = excluded.play, poster = excluded.poster, t = excluded.t`).run(type, id, norm(name), name, year, cat, top.name, poster, t || top.at || now());
            catalog.ok = true;
        } catch (e) { log('更新片库条目失败:', e.message); }
    }

    // ---------- 候选片名 ----------
    const UPSERT = `INSERT INTO seo_cand (nk, name, cat, year, t, n, src, play, pri) VALUES (@nk, @name, @cat, @year, @t, @n, @src, 1, @pri)
        ON CONFLICT(nk) DO UPDATE SET
            name = CASE WHEN excluded.t >= seo_cand.t OR seo_cand.play = 0 THEN excluded.name ELSE seo_cand.name END,
            cat = CASE WHEN excluded.src = 'cal' OR seo_cand.cat = '' THEN excluded.cat ELSE seo_cand.cat END,
            year = CASE WHEN excluded.year > 0 THEN excluded.year ELSE seo_cand.year END,
            st = CASE WHEN seo_cand.st IN ('none', 'amb') AND ((excluded.year > 0 AND seo_cand.year = 0)
                    OR (seo_cand.tried < @retry AND excluded.t > seo_cand.t + 86400000)) THEN '' ELSE seo_cand.st END,
            t = max(seo_cand.t, excluded.t), n = max(seo_cand.n, excluded.n),
            src = CASE WHEN seo_cand.src = 'cal' THEN 'cal' ELSE excluded.src END,
            play = 1, pri = max(seo_cand.pri, excluded.pri)`;
    const priOf = (src, n, t) => (src === 'cal' ? 2 : 1) * 1e15 + Math.min(50, n || 0) * 1e13 + Math.min(t || 0, 9e12);
    // 一批候选写进 seo_cand;返回其中已经认出来的(type:id),它们的 lastmod / 主播放名要重算
    function upsertCands(list, src) {
        const db = dbOk();
        const hit = new Set();
        if (!db || !list.length) return hit;
        const retry = now() - opts.retryNoneMs;
        db.transaction(() => {
            for (const c of list) {
                q(UPSERT).run({ nk: c.nk, name: c.name, cat: c.cat, year: c.year || 0, t: c.t || 0, n: c.n || 1, src, pri: priOf(src, c.n, c.t), retry });
                const m = q('SELECT st, mtype, mid FROM seo_cand WHERE nk = ?').get(c.nk);
                if (m && m.st === 'ok' && m.mid) hit.add(m.mtype + ':' + m.mid);
            }
        })();
        return hit;
    }
    function refreshSet(set) { let n = 0; for (const k of set) { const i = k.indexOf(':'); refreshTitle(k.slice(0, i), Number(k.slice(i + 1))); n++; } return n; }
    // 追剧日历(资源站最近更新的,带年份):按水位线只读新增的
    function ingestCal() {
        if (!calOn()) return 0;
        const wm = Number(stGet('calT')) || 0;
        const rows = q('SELECT nk, title, cat, year, t, n FROM cal_items WHERE t > ? ORDER BY t').all(Math.max(0, wm - 3600e3));
        if (!rows.length) return 0;
        const by = new Map();
        let maxT = wm;
        for (const r of rows) {
            maxT = Math.max(maxT, r.t || 0);
            if (CATS.indexOf(r.cat) < 0 || !r.nk || NSFW_RE.test(r.title)) continue;
            const a = by.get(r.nk);
            if (!a) by.set(r.nk, { nk: String(r.nk).slice(0, 120), name: String(r.title).slice(0, 80), cat: r.cat, year: Number(r.year) || 0, t: r.t || 0, n: r.n || 1 });
            else { if (r.t >= a.t) { a.t = r.t; a.name = String(r.title).slice(0, 80); a.cat = r.cat; } a.year = Math.max(a.year, Number(r.year) || 0); a.n = Math.max(a.n, r.n || 1); }
        }
        const hit = upsertCands([...by.values()], 'cal');
        stSet('calT', maxT);
        return refreshSet(hit) + promoteHints() + (by.size ? 1 : 0);
    }
    // 追剧日历的 TMDB 排期:自带 tv id(片名就是 TMDB 中文名)。资源站也有这个片名时直接认,不用搜
    function ingestSched() {
        if (!schedOn()) return 0;
        const rows = q('SELECT nk, title, cat, year, pic, tmdb FROM cal_sched WHERE tmdb > 0').all();
        if (!rows.length) return 0;
        const db = dbOk();
        const seen = new Set();
        db.transaction(() => {
            for (const r of rows) {
                if (seen.has(r.nk) || !r.nk || NSFW_RE.test(r.title)) continue;
                seen.add(r.nk);
                const m = /\/w\d+(\/[A-Za-z0-9]+\.(?:jpg|jpeg|png|webp))$/i.exec(String(r.pic || ''));
                const mcat = r.cat === 'anime' || r.cat === 'variety' ? r.cat : 'tv';
                q(`INSERT INTO seo_cand (nk, name, cat, year, src, hint, mname, myear, mposter, mcat) VALUES (?, ?, ?, ?, 'sched', ?, ?, ?, ?, ?)
                    ON CONFLICT(nk) DO UPDATE SET hint = excluded.hint,
                        mname = CASE WHEN seo_cand.st = 'ok' THEN seo_cand.mname ELSE excluded.mname END,
                        myear = CASE WHEN seo_cand.st = 'ok' THEN seo_cand.myear ELSE excluded.myear END,
                        mposter = CASE WHEN seo_cand.st = 'ok' THEN seo_cand.mposter ELSE excluded.mposter END,
                        mcat = CASE WHEN seo_cand.st = 'ok' THEN seo_cand.mcat ELSE excluded.mcat END`)
                    .run(String(r.nk).slice(0, 120), String(r.title).slice(0, 80), mcat, Number(r.year) || 0, Number(r.tmdb), String(r.title).slice(0, 80), Number(r.year) || 0, m ? m[1] : '', mcat);
            }
        })();
        return promoteHints();
    }
    function promoteHints() {
        let n = 0;
        try {
            for (const r of q("SELECT nk, hint FROM seo_cand WHERE hint > 0 AND play = 1 AND st != 'ok'").all()) {
                q("UPDATE seo_cand SET st = 'ok', tried = ?, at = ?, mtype = 'tv', mid = ?, season = 0 WHERE nk = ?").run(now(), now(), r.hint, r.nk);
                refreshTitle('tv', r.hint);
                canon.delete(r.nk);
                n++;
            }
        } catch (e) { log('排期直认失败:', e.message); }
        return n;
    }
    // 片名索引(没有年份):每天按主键分块扫一遍(每块几毫秒,块间让路,不卡主线程)
    async function tiScan() {
        let tdb = null;
        try { tdb = titleIndex && typeof titleIndex._db === 'function' ? titleIndex._db() : null; } catch (e) { tdb = null; }
        if (!tdb) return 0;
        let stmt;
        try { stmt = tdb.prepare('SELECT site, vod_id, name, norm, tname, t FROM ti_titles WHERE (site, vod_id) > (?, ?) ORDER BY site, vod_id LIMIT ?'); }
        catch (e) { return 0; }
        const minT = now() - opts.tiMaxAgeMs;
        // 几十万个片名都要过一遍:每个只存一个小整数(哪天更新 × 上一个站 × 几个站 × 分类),片名和 nk 不一样时才另存片名
        //   (十几万条 ≈ 10MB;存成对象数组要三四倍)
        const agg = new Map();   // nk → packed | [name, packed]
        const pack = (day, si, n, cc) => ((day * 256 + si) * 16 + n) * 4 + cc;
        const unpack = (p) => { const cc = p % 4; p = (p - cc) / 4; const n = p % 16; p = (p - n) / 16; const si = p % 256; return { day: (p - si) / 256, si, n, cc }; };
        const siteIdx = new Map();
        const catMemo = new Map();   // 资源站分类名只有几百种,别每行都跑一遍正则
        const catOfT = (tn) => { const k = String(tn || ''); if (!catMemo.has(k)) catMemo.set(k, catOfType(k)); return catMemo.get(k); };
        let site = '', vid = '';
        for (;;) {
            if (stopped) return 0;
            let rows;
            try { rows = stmt.all(site, vid, opts.tiChunk); } catch (e) { log('扫片名索引失败:', e.message); return 0; }
            for (const r of rows) {
                if (!(r.t >= minT)) continue;
                const cat = catOfT(r.tname);
                if (!cat) continue;
                const nk = String(r.norm || '').slice(0, 120);
                if (nk.length < 2 || nk.length > 60 || !hasHan(nk) || NSFW_RE.test(r.name)) continue;
                const name = String(r.name).slice(0, 80);
                const day = Math.floor(r.t / 86400e3), cc = CATS.indexOf(cat);
                let si = siteIdx.get(r.site);
                if (si === undefined) { si = Math.min(255, siteIdx.size); siteIdx.set(r.site, si); }
                const v = agg.get(nk);
                if (v === undefined) { const p = pack(day, si, 1, cc); agg.set(nk, name === nk ? p : [name, p]); continue; }
                const u = unpack(typeof v === 'number' ? v : v[1]);
                if (u.si !== si) { u.n = Math.min(15, u.n + 1); u.si = si; }   // 按站排序扫的:换了站才算多一个站
                const newer = day > u.day;
                if (newer) { u.day = day; u.cc = cc; }
                const p = pack(u.day, u.si, u.n, u.cc);
                if (newer) agg.set(nk, name === nk ? p : [name, p]);
                else if (typeof v === 'number') agg.set(nk, p);
                else v[1] = p;
            }
            if (rows.length < opts.tiChunk) break;
            const last = rows[rows.length - 1];
            site = last.site; vid = last.vod_id;
            await sleep(opts.tiGapMs);
        }
        // 排名:几个站有 > 最近更新;rank × 2^21 + 下标 拼成一个数,原生数字排序(不用比较函数,十几万条十几毫秒)
        const keys = [...agg.keys()];
        const order = new Float64Array(Math.min(keys.length, 2097152));
        for (let i = 0; i < order.length; i++) { const v = agg.get(keys[i]); const u = unpack(typeof v === 'number' ? v : v[1]); order[i] = (u.n * 1e5 + u.day) * 2097152 + i; }
        order.sort();
        const top = [];
        for (let j = order.length - 1; j >= 0 && top.length < opts.tiKeep; j--) {
            const nk = keys[order[j] % 2097152];
            const v = agg.get(nk);
            const u = unpack(typeof v === 'number' ? v : v[1]);
            top.push({ nk, name: typeof v === 'number' ? nk : v[0], cat: CATS[u.cc], year: 0, t: Math.min(u.day * 86400e3 + 12 * 3600e3, now()), n: u.n });
        }
        agg.clear();
        const hit = new Set();
        for (let i = 0; i < top.length; i += opts.upsertChunk) {
            if (stopped) return 0;
            const part = top.slice(i, i + opts.upsertChunk);
            try { for (const k of upsertCands(part, 'ti')) hit.add(k); } catch (e) { log('片名索引候选写入失败:', e.message); return 0; }
            await sleep(opts.tiGapMs);
        }
        let n = 0;
        for (const k of hit) {
            const i = k.indexOf(':');
            refreshTitle(k.slice(0, i), Number(k.slice(i + 1)));
            if (++n % 200 === 0) await sleep(opts.tiGapMs);
        }
        log(`片名索引候选 ${top.length} 个`);
        return top.length + promoteHints();
    }

    // ---------- 片名 → TMDB ----------
    function setSt(nk, st) { try { q('UPDATE seo_cand SET st = ?, tried = ? WHERE nk = ?').run(st, now(), nk); } catch (e) { /* ignore */ } }
    function setMap(c, m, season) {
        const cat = CATS.indexOf(m.cat) >= 0 ? m.cat : catFor(m.type, [], c.cat);
        q(`UPDATE seo_cand SET st = 'ok', tried = @t, at = @t, mtype = @type, mid = @id, season = @season, mname = @name, myear = @year, mposter = @poster, mcat = @cat WHERE nk = @nk`)
            .run({ t: now(), type: m.type, id: m.id, season: season || 0, name: str(m.name, 120), year: m.year || 0, poster: posterOk(m.poster), cat, nk: c.nk });
        if (c.st === 'ok' && c.mid && (c.mtype !== m.type || c.mid !== m.id)) refreshTitle(c.mtype, c.mid);   // 以前认成了别的
        refreshTitle(m.type, m.id);
        canon.delete(c.nk);
    }
    const typeFits = (t, cat) => (cat === 'movie' ? t === 'movie' : cat === 'anime' ? true : t === 'tv');
    const yearFits = (cy, by, season) => (!cy || !by ? true : season > 1 ? by <= cy + 1 : Math.abs(cy - by) <= 1);
    async function mapOne(c) {
        const sp = splitName(c.name);
        const cat = CATS.indexOf(c.cat) >= 0 ? c.cat : null;
        if (!cat || !sp.baseNk || Array.from(sp.baseNk).length < 2 || !hasHan(sp.base) || NSFW_RE.test(c.name)) { setSt(c.nk, 'none'); return { calls: 0 }; }
        // 同一部的别的叫法已经认出来了:「庆余年第二季」← 「庆余年」;「名侦探柯南(国语)」← 「名侦探柯南」(不花 TMDB 次数)
        if (sp.baseNk !== c.nk) {
            const b = q('SELECT * FROM seo_cand WHERE nk = ?').get(sp.baseNk);
            const bt = b ? (b.st === 'ok' ? b.mtype : b.hint ? 'tv' : '') : '';
            const bid = b ? (b.st === 'ok' ? b.mid : b.hint) : 0;
            if (bt && bid && (sp.season > 0 ? bt === 'tv' : typeFits(bt, cat)) && yearFits(c.year, b.myear, sp.season)) {
                setMap(c, { type: bt, id: bid, name: b.mname || sp.base, year: b.myear, poster: b.mposter, cat: b.mcat || catFor(bt, [], cat) }, sp.season);
                return { calls: 0, mapped: true };
            }
        }
        if (c.hint) { setMap(c, { type: 'tv', id: c.hint, name: c.mname || sp.base, year: c.myear, poster: c.mposter, cat: c.mcat || cat }, sp.season); return { calls: 0, mapped: true }; }
        // 同一个基础片名的搜索结果存起来(「庆余年」「庆余年第二季」「庆余年(国语)」只搜一次),每个候选各自按自己的年份 / 季号严格匹配
        let results = searchCached(sp.baseNk), calls = 0;
        if (!results) {
            let d;
            try { d = await tmdbCall('bg', '/search/multi', { query: sp.base, language: 'zh-CN', include_adult: false, page: 1 }); }
            catch (e) {
                if (e.code === 'budget' || e.code === 'notmdb') return { calls: 0, stop: true };
                setSt(c.nk, 'err');
                return { calls: 1 };
            }
            calls = 1;
            results = trimResults(d.results);
            searchPut(sp.baseNk, results);
        }
        const m = pickMatch(results, { baseNk: sp.baseNk, season: sp.season, cat, year: c.year });
        if (!m.hit) { setSt(c.nk, m.reason || 'none'); return { calls }; }
        const h = m.hit;
        setMap(c, { type: h.type, id: h.id, name: hasHan(h.name) ? h.name : hasHan(h.orig) ? h.orig : sp.base, year: h.year, poster: h.poster, cat: catFor(h.type, h.genres, cat) }, sp.season);
        return { calls, mapped: true };
    }
    function trimResults(list) {
        return (Array.isArray(list) ? list : []).filter((r) => r && typeof r === 'object').slice(0, 20).map((r) => ({
            media_type: r.media_type, id: r.id, adult: !!r.adult, name: r.name, title: r.title, original_name: r.original_name, original_title: r.original_title,
            first_air_date: r.first_air_date, release_date: r.release_date, poster_path: r.poster_path, genre_ids: r.genre_ids, popularity: r.popularity,
        }));
    }
    function searchCached(baseNk) {
        const x = peek('q:' + baseNk);
        return x && Array.isArray(x.v) && now() - x.at < opts.searchTtlMs && now() >= x.at - 60e3 ? x.v : null;
    }
    function searchPut(baseNk, results) {   // 只进 SQLite,不进 LRU(别把页面用的详情挤掉)
        try { q('INSERT INTO seo_tmdb (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at').run('q:' + baseNk, JSON.stringify(results), now()); } catch (e) { /* 只是缓存 */ }
    }
    async function searchPhase(allow) {
        let calls = 0, mapped = 0;
        if (allow <= 0) return { calls, mapped };
        const pend = q("SELECT * FROM seo_cand WHERE st = '' AND play = 1 ORDER BY pri DESC LIMIT ?").all(allow * 4 + 10);
        const errs = q("SELECT * FROM seo_cand WHERE st = 'err' AND tried < ? AND play = 1 LIMIT ?").all(now() - opts.retryErrMs, allow);
        for (const c of pend.concat(errs)) {
            if (stopped || calls >= allow) break;
            let r;
            try { r = await mapOne(c); } catch (e) { log('认片出错:', e.message); r = { calls: 0 }; }
            calls += r.calls || 0;
            if (r.mapped) mapped++;
            if (r.stop) break;
        }
        return { calls, mapped };
    }
    // 剩下的额度:先刷页面访问时发现过期的,再给最近更新的片子预热详情 + 最新两季(分集页靠它)
    async function prefetchPhase(allow) {
        let used = 0;
        const doDetail = async (type, id) => {
            const c = peek(dKey(type, id));
            if (c && fresh(c, c.v && c.v.gone ? opts.goneTtlMs : opts.detailTtlMs)) return c.v;
            used++;
            return detail(type, id, 'bg');
        };
        const doSeason = async (id, s) => {
            const c = peek(sKey(id, s));
            if (c && fresh(c, seasonTtl(c.v))) return;
            used++;
            await season(id, s, 'bg');
        };
        try {
            for (const k of [...wantDetail]) {
                if (used >= allow) return used;
                wantDetail.delete(k);
                const i = k.indexOf(':');
                await doDetail(k.slice(0, i), Number(k.slice(i + 1))).catch((e) => { if (e.code === 'budget' || e.code === 'notmdb') throw e; });
            }
            for (const k of [...wantSeason]) {
                if (used >= allow) return used;
                wantSeason.delete(k);
                const [id, s] = k.split(':').map(Number);
                await doSeason(id, s).catch((e) => { if (e.code === 'budget' || e.code === 'notmdb') throw e; });
            }
            const tops = q('SELECT type, id, cat FROM seo_title WHERE gone = 0 ORDER BY t DESC LIMIT ?').all(opts.prefetchTop);
            for (const t of tops) {
                if (used >= allow || stopped) return used;
                let d;
                try { d = await doDetail(t.type, t.id); } catch (e) { if (e.code === 'budget' || e.code === 'notmdb') throw e; continue; }
                if (t.type !== 'tv' || t.cat === 'variety' || !d || d.gone) continue;
                const have = new Set((d.seasons || []).filter((x) => !(d.last && x.n > d.last.s)).map((x) => x.n));
                const pm = playMap(t.id);
                const ss = [...new Set([...pm.keys()].map((s) => s || 1))].filter((s) => have.has(s)).sort((a, b) => b - a).slice(0, 2);
                for (const s of ss) {
                    if (used >= allow) return used;
                    await doSeason(t.id, s).catch((e) => { if (e.code === 'budget' || e.code === 'notmdb') throw e; });
                }
            }
        } catch (e) { /* 额度用完 / 没 TMDB:下一轮再说 */ }
        return used;
    }

    async function tick() {
        if (running || stopped) return;
        if (!dbOk()) return;
        running = true;
        let changed = 0;
        try {
            try { changed += ingestCal(); } catch (e) { log('读追剧日历失败:', e.message); }
            try { changed += ingestSched(); } catch (e) { log('读 TMDB 排期失败:', e.message); }
            if (titleIndex && now() - (Number(stGet('tiScanAt')) || 0) > opts.tiEveryMs) {
                stSet('tiScanAt', now());
                try { changed += await tiScan(); } catch (e) { log('片名索引候选失败:', e.message); }
            }
            if (tmdbGet && !stopped) {
                const r = await searchPhase(Math.max(1, Math.round(opts.perTick * 0.7)));
                changed += r.mapped;
                const used = await prefetchPhase(opts.perTick - r.calls);
                if (used) changed++;
            }
            if (Date.now() - lastClean > 24 * 3600e3) {
                lastClean = Date.now();
                try { q('DELETE FROM seo_tmdb WHERE at < ?').run(now() - opts.staleMaxMs); } catch (e) { /* ignore */ }
            }
        } catch (e) {
            log('本轮出错:', e && e.message ? e.message : e);
        } finally { running = false; }
        if (changed) { pages.clear(); foot.clear(); for (const [k, v] of canon) if (!v.p) canon.delete(k); }
        return changed;
    }

    // ---------- 页面 ----------
    function siteOf(req) {
        let s = '';
        try { s = getSiteUrl ? getSiteUrl(req) : ''; } catch (e) { s = ''; }
        return cleanSite(s) || defaultSite();
    }
    function defaultSite() {
        let s = '';
        try { s = getSiteUrl ? getSiteUrl({ headers: {}, get: () => undefined, protocol: 'https' }) : ''; } catch (e) { s = ''; }
        return cleanSite(s) || DEFAULT_SITE;
    }
    function pageGet(k) {
        const x = pages.get(k);
        if (!x) return null;
        if (now() - x.at > opts.htmlCacheMs || now() < x.at) { pages.delete(k); return null; }
        return x;
    }
    function pagePut(k, x) {
        x.at = now();
        pages.delete(k); pages.set(k, x);
        while (pages.size > opts.htmlCacheMax) pages.delete(pages.keys().next().value);
        return x;
    }
    function send(res, x) {
        res.status(x.status);
        res.set('Cache-Control', x.cc);
        if (x.retry) res.set('Retry-After', String(x.retry));
        res.type(x.xml ? 'application/xml' : 'html');
        res.send(x.body);
    }
    const notFound = (res, site) => send(res, { status: 404, cc: CC_404, body: R.notFound(site) });
    const unavailable = (res, site) => send(res, { status: 503, cc: 'no-store', retry: 120, body: R.unavailable(site) });
    const parseId = (v) => (/^[1-9]\d{0,8}$/.test(String(v || '')) ? Number(v) : 0);
    const parseSmall = (v) => (/^[1-9]\d{0,3}$/.test(String(v || '')) ? Number(v) : 0);
    function parsePage(v) {
        if (v === undefined) return 1;
        return /^[1-9]\d{0,3}$/.test(typeof v === 'string' ? v : '') ? Number(v) : 0;
    }
    const card = (t) => ({ href: '/' + t.type + '/' + t.id, name: t.name, year: t.year, poster: t.poster });

    async function landingRoute(req, res, type) {
        const site = siteOf(req);
        const id = parseId(req.params.id);
        if (!id) return notFound(res, site);
        const ck = 'L|' + site + '|' + type + '|' + id;
        const hit = pageGet(ck);
        if (hit) return send(res, hit);
        const strict = catalogReady();
        const row = strict ? titleRow(type, id) : null;
        if (strict && (!row || row.gone)) return notFound(res, site);
        if (!strict && !tmdbGet) return notFound(res, site);
        let d;
        try { d = await detail(type, id, 'fg'); } catch (e) { return unavailable(res, site); }
        if (!d || d.gone) return notFound(res, site);
        const body = buildLanding(site, type, id, d, row);
        send(res, pagePut(ck, { status: 200, cc: CC_PAGE, body }));
    }
    function buildLanding(site, type, id, d, row) {
        const name = displayName(d, row && row.name);
        const year = yearOf(d.date) || (row && row.year) || 0;
        const cat = row ? row.cat : catFor(type, (d.genres || []).map((g) => g.id), '');
        const play = row ? row.play : name;
        const lt0 = type === 'movie' ? null : latestOf(play);
        const latest = lt0 ? Object.assign({}, lt0, { season: splitName(play).season }) : null;
        const seasons = type === 'tv' && cat !== 'variety' ? seasonBlocks(id, d, row, play, lt0) : [];
        const p = '/' + type + '/' + id;
        const orig = d.orig && norm(d.orig) !== norm(name) ? d.orig : '';
        return R.landing({
            site, canonical: site + p, path: p, type, cat, id, name, orig, year, date: d.date, overview: d.overview,
            poster: d.poster || (row && row.poster) || '', genres: (d.genres || []).map((g) => g.name), countries: (d.countries || []).map((c) => AREA[c]).filter(Boolean),
            runtime: d.runtime, nSeasons: d.nSeasons, nEpisodes: d.nEpisodes, cast: d.cast || [], directors: d.directors || [],
            latest, play, seasons, related: relatedOf(type, id, d, cat),
        });
    }
    function seasonBlocks(id, d, row, mainPlay, latest) {
        const list = (d.seasons || []).filter((s) => s.n >= 1 && s.count > 0).sort((a, b) => a.n - b.n);
        if (!list.length) return [];
        const pm = row ? playMap(id) : new Map([[0, mainPlay]]);
        const today = cnDay(now());
        const single = list.length === 1;
        const out = [];
        for (const s of list) {
            const label = '第' + s.n + '季（' + s.count + '集）';
            if (d.last && s.n > d.last.s) { out.push({ n: s.n, label, note: '尚未开播', eps: [] }); continue; }
            const pn = playFor(pm, s.n);
            if (!pn) { out.push({ n: s.n, label, eps: [] }); continue; }   // 这一季没有对上的片源:只列季,不给集数链接(免得播错季)
            const sc = row ? cacheGet(sKey(id, s.n)) : null;
            const sd = usable(sc) ? sc.v : null;
            if (row && !(sc && fresh(sc, seasonTtl(sc.v)))) queueSeason(id, s.n);   // 后台拉这一季(有中文简介的集才出分集页)
            let cap = s.count;
            if (sd && sd.eps && sd.eps.length) cap = sd.eps.reduce((m, e) => (e.air && e.air <= today ? Math.max(m, e.e) : m), 0);
            else if (d.last && d.last.s === s.n && d.last.e > 0) cap = Math.min(s.count, d.last.e);
            const lt = pn === mainPlay ? latest : latestOf(pn);
            if (lt && lt.ep > cap && lt.ep < 5000 && lt.ep <= Math.max(s.count, cap) + 20) cap = lt.ep;
            const pageSet = sd ? new Set(sd.eps.filter((e) => epPageOk(e, today)).map((e) => e.e)) : new Set();
            const eps = epRange(cap).map((n) => (n === null ? { gap: true }
                : pageSet.has(n) ? { e: n, page: true, href: '/tv/' + id + '/' + s.n + '/' + n } : { e: n, href: R.playHref(pn, '第' + n + '集') }));
            out.push({ n: s.n, label: single ? '分集' : label, eps });
        }
        return out;
    }
    function relatedOf(type, id, d, cat) {
        if (!catalogReady()) return [];
        const out = [], seen = new Set([type + ':' + id]);
        for (const r of d.recs || []) {
            if (out.length >= 12) break;
            const k = r.type + ':' + r.id;
            if (seen.has(k)) continue;
            seen.add(k);
            const t = titleRow(r.type, r.id);
            if (t && !t.gone) out.push(card(t));
        }
        if (out.length < 6) {
            try {
                for (const t of q('SELECT * FROM seo_title WHERE cat = ? AND gone = 0 ORDER BY t DESC LIMIT 24').all(cat)) {
                    if (out.length >= 12) break;
                    const k = t.type + ':' + t.id;
                    if (seen.has(k)) continue;
                    seen.add(k);
                    out.push(card(t));
                }
            } catch (e) { /* ignore */ }
        }
        return out;
    }

    async function episodeRoute(req, res) {
        const site = siteOf(req);
        const id = parseId(req.params.id), s = parseSmall(req.params.season), n = parseSmall(req.params.ep);
        if (!id || !s || !n || !catalogReady()) return notFound(res, site);
        const row = titleRow('tv', id);
        if (!row || row.gone || row.cat === 'variety') return notFound(res, site);
        const ck = 'E|' + site + '|' + id + '|' + s + '|' + n;
        const hit = pageGet(ck);
        if (hit) return send(res, hit);
        const pn = playFor(playMap(id), s);
        if (!pn) return notFound(res, site);
        let sd;
        try { sd = await season(id, s, 'fg'); } catch (e) { return unavailable(res, site); }
        if (!sd || sd.gone) return notFound(res, site);
        const today = cnDay(now());
        const eps = (sd.eps || []).filter((e) => epPageOk(e, today)).sort((a, b) => a.e - b.e);
        const i = eps.findIndex((e) => e.e === n);
        if (i < 0) return notFound(res, site);
        const e = eps[i];
        const dc = cacheGet(dKey('tv', id));
        const dv = usable(dc) && dc.v && !dc.v.gone ? dc.v : null;
        const name = dv ? displayName(dv, row.name) : row.name;
        const href = (x) => ({ e: x.e, href: '/tv/' + id + '/' + s + '/' + x.e });
        const p = '/tv/' + id + '/' + s + '/' + n;
        const body = R.episode({
            site, canonical: site + p, path: p, seriesPath: '/tv/' + id, cat: row.cat, name, year: (dv && yearOf(dv.date)) || row.year,
            season: s, ep: n, epName: e.name && !GENERIC_EP.test(e.name.replace(/\s+/g, ' ').trim()) ? e.name : '', overview: e.overview, air: e.air,
            poster: (dv && dv.poster) || row.poster, play: pn, prev: i > 0 ? href(eps[i - 1]) : null, next: i < eps.length - 1 ? href(eps[i + 1]) : null,
        });
        send(res, pagePut(ck, { status: 200, cc: CC_PAGE, body }));
    }

    function categoryRoute(req, res) {
        const site = siteOf(req);
        const slug = String(req.params.slug || '');
        if (CATS.indexOf(slug) < 0) return notFound(res, site);
        const page = parsePage(req.query && req.query.page);
        if (!page) return notFound(res, site);
        const ck = 'C|' + site + '|' + slug + '|' + page;
        const hit = pageGet(ck);
        if (hit) return send(res, hit);
        let total = 0, items = [];
        if (dbOk()) {
            try {
                total = q('SELECT count(*) AS n FROM seo_title WHERE cat = ? AND gone = 0').get(slug).n;
                const rows = q('SELECT * FROM seo_title WHERE cat = ? AND gone = 0 ORDER BY t DESC LIMIT ? OFFSET ?').all(slug, opts.pageSize, (page - 1) * opts.pageSize);
                items = rows.map((t) => {
                    const lt = t.type === 'movie' ? null : latestOf(t.play);
                    const s = lt && t.cat !== 'variety' ? splitName(t.play).season : 0;
                    return Object.assign(card(t), { remarks: lt ? (s > 1 ? '第' + s + '季 ' : '') + lt.remarks : '' });
                });
            } catch (e) { total = 0; items = []; }
        }
        const pagesN = Math.min(opts.maxPages, Math.max(1, Math.ceil(total / opts.pageSize)));
        if (page > pagesN) return notFound(res, site);
        const body = R.category({ site, cat: slug, page, pages: pagesN, total, items });
        send(res, pagePut(ck, { status: 200, cc: CC_HUB, body }));
    }

    // 今日更新(北京时间的今天;今天还很少就把昨天的也列上)
    function todayItems(day) {
        if (!calOn()) return [];
        const rows = q("SELECT nk, title, cat, remarks, n, t FROM cal_items WHERE day = ? AND cat IN ('tv', 'anime', 'variety', 'movie', 'doc') ORDER BY t DESC").all(day);
        const by = new Map();
        for (const r of rows) {
            if (NSFW_RE.test(r.title)) continue;
            const a = by.get(r.nk);
            if (!a) by.set(r.nk, { nk: r.nk, title: r.title, cat: r.cat, remarks: r.remarks, n: r.n, t: r.t });
            else a.n = Math.max(a.n, r.n);
        }
        return [...by.values()].sort((x, y) => y.n - x.n || y.t - x.t);
    }
    function todayRoute(req, res) {
        const site = siteOf(req);
        const ck = 'T|' + site;
        const hit = pageGet(ck);
        if (hit) return send(res, hit);
        const day = cnDay(now());
        const blocks = [];
        let total = 0;
        try {
            const mk = (list, prefix) => {
                for (const [c, label] of TODAY_CATS) {
                    const items = list.filter((x) => x.cat === c).slice(0, opts.todayMax).map((x) => {
                        const p = pathForNk(x.nk);
                        return p ? { href: p, name: x.title, remarks: x.remarks } : { href: R.playHref(x.title), name: x.title, remarks: x.remarks, nofollow: true };
                    });
                    if (items.length) blocks.push({ title: prefix + label, items });
                }
            };
            const list = todayItems(day);
            total = list.length;
            mk(list, '');
            if (list.length < 20) {
                const y = todayItems(addDays(day, -1));
                total += y.length;
                mk(y, '昨天更新 · ');
            }
        } catch (e) { /* 没有追剧日历:空页(noindex) */ }
        const body = R.today({ site, day, blocks, total });
        send(res, pagePut(ck, { status: 200, cc: CC_HUB, body }));
    }

    // ---------- 站点地图 ----------
    function sitemaps() {
        if (smap && now() - smap.at < opts.sitemapEveryMs && now() >= smap.at) return smap;
        const sm = { at: now(), titles: [], episodes: [], hubs: [], xml: new Map() };
        const chunk = (arr) => { const out = []; for (let i = 0; i < arr.length; i += opts.sitemapMax) out.push(arr.slice(i, i + opts.sitemapMax)); return out; };
        const db = dbOk();
        let lastAny = 0;
        if (db) {
            try {
                const rows = q('SELECT type, id, t FROM seo_title WHERE gone = 0 ORDER BY t DESC LIMIT ?').all(opts.titlesMax);
                sm.titles = chunk(rows.map((r) => ['/' + r.type + '/' + r.id, r.t]));
                lastAny = rows.length ? rows[0].t : 0;
                const ok = new Map();   // tv id → 有片源对上的季
                for (const r of q("SELECT mid, season FROM seo_cand WHERE mtype = 'tv' AND st = 'ok' AND play = 1").all()) {
                    let s = ok.get(r.mid);
                    if (!s) { s = new Set(); ok.set(r.mid, s); }
                    s.add(r.season || 1);
                }
                const eps = [];
                for (const r of q(`SELECT e.id, e.season, e.ep, e.t FROM seo_ep e JOIN seo_title s ON s.type = 'tv' AND s.id = e.id
                    WHERE s.gone = 0 AND s.cat != 'variety' ORDER BY e.t DESC LIMIT ?`).all(opts.episodesMax * 2)) {
                    if (eps.length >= opts.episodesMax) break;
                    const s = ok.get(r.id);
                    if (s && s.has(r.season)) eps.push(['/tv/' + r.id + '/' + r.season + '/' + r.ep, Math.min(r.t, now())]);
                }
                sm.episodes = chunk(eps);
                const hubs = [['/', lastAny]];
                let calT = 0;
                if (calOn()) { calT = (q('SELECT max(t) AS t FROM cal_items').get() || {}).t || 0; hubs.push(['/today', calT]); }
                for (const c of HUB_ORDER) {
                    const r = q('SELECT max(t) AS t, count(*) AS n FROM seo_title WHERE cat = ? AND gone = 0').get(c);
                    if (r && r.n) hubs.push(['/category/' + c, r.t || 0]);
                }
                hubs[0][1] = Math.max(lastAny, calT);
                sm.hubs = hubs;
            } catch (e) { log('生成站点地图失败:', e.message); }
        }
        if (!sm.hubs.length) sm.hubs = [['/', 0]];
        smap = sm;
        return sm;
    }
    const maxT = (list) => list.reduce((m, x) => Math.max(m, x[1] || 0), 0);
    // 生成好的 XML 留到下次重算(一个子图 4 万多条 ≈ 4MB):按总字节数限,没配 SITE_URL 时乱填 Host 也撑不爆内存
    function xmlKeep(sm, k, body) {
        if ((sm.xmlBytes || 0) + body.length > opts.xmlCacheBytes) { sm.xml.clear(); sm.xmlBytes = 0; }
        if (body.length > opts.xmlCacheBytes) return;
        sm.xml.set(k, body);
        sm.xmlBytes = (sm.xmlBytes || 0) + body.length;
    }
    function urlset(site, list) {
        let x = XML_HEAD + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
        for (const [p, t] of list) x += '<url><loc>' + escXml(site + p) + '</loc>' + (t > 0 ? '<lastmod>' + lastmod(t) + '</lastmod>' : '') + '</url>\n';
        return x + '</urlset>\n';
    }
    function sitemapIndexRoute(req, res) {
        const site = siteOf(req);
        const sm = sitemaps();
        const k = site + '|index';
        let body = sm.xml.get(k);
        if (!body) {
            const ent = (p, t) => '<sitemap><loc>' + escXml(site + p) + '</loc>' + (t > 0 ? '<lastmod>' + lastmod(t) + '</lastmod>' : '') + '</sitemap>\n';
            body = XML_HEAD + '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + ent('/sitemaps/hubs.xml', maxT(sm.hubs));
            sm.titles.forEach((ch, i) => { body += ent('/sitemaps/titles-' + (i + 1) + '.xml', maxT(ch)); });
            sm.episodes.forEach((ch, i) => { body += ent('/sitemaps/episodes-' + (i + 1) + '.xml', maxT(ch)); });
            body += '</sitemapindex>\n';
            xmlKeep(sm, k, body);
        }
        send(res, { status: 200, cc: CC_XML, xml: true, body });
    }
    function sitemapChildRoute(req, res) {
        const site = siteOf(req);
        const m = /^(?:(hubs)|titles-([1-9]\d{0,2})|episodes-([1-9]\d{0,2}))\.xml$/.exec(String(req.params.file || ''));
        const sm = sitemaps();
        const list = !m ? null : m[1] ? sm.hubs : m[2] ? sm.titles[Number(m[2]) - 1] : sm.episodes[Number(m[3]) - 1];
        if (!list) return send(res, { status: 404, cc: CC_404, xml: true, body: XML_HEAD + '<error>not found</error>\n' });
        const k = site + '|' + m[0];
        let body = sm.xml.get(k);
        if (!body) { body = urlset(site, list); xmlKeep(sm, k, body); }
        send(res, { status: 200, cc: CC_XML, xml: true, body });
    }

    // ---------- 给 server.js 的两个同步小工具 ----------
    // ?play=<片名> → 落地页绝对地址。只查内存;没查过的排到下一轮事件循环查库,这次先回 null
    function canonicalForPlaySync(name, siteUrl) {
        const nk = norm(String(name == null ? '' : name).slice(0, 200));
        if (!nk) return null;
        const hit = canon.get(nk);
        const base = () => cleanSite(siteUrl) || defaultSite();
        if (hit && now() - hit.at < (hit.p ? opts.canonPosMs : opts.canonNegMs) && now() >= hit.at) {
            canon.delete(nk); canon.set(nk, hit);
            return hit.p ? base() + hit.p : null;
        }
        if (canonPend.size < 500) canonPend.add(nk);
        if (!canonTimer) canonTimer = setImmediate(flushCanon);
        return hit && hit.p ? base() + hit.p : null;
    }
    function flushCanon() {
        canonTimer = null;
        const list = [...canonPend];
        canonPend.clear();
        for (const nk of list) {
            canon.delete(nk);
            canon.set(nk, { p: pathForNk(nk), at: now() });
        }
        while (canon.size > opts.canonMax) canon.delete(canon.keys().next().value);
    }
    // SPA 页面 #app 后面的一小段可爬的链接(列表页 + 今天更新了的片子),10 分钟一换;什么都没有 → ''
    function footerHtml(siteUrl) {
        const k = cleanSite(siteUrl) || '-';
        const hit = foot.get(k);
        if (hit && now() - hit.at < opts.footerMs && now() >= hit.at) return hit.html;
        let h = '';
        try { h = buildFooter(); } catch (e) { h = ''; }
        if (foot.size > 20) foot.clear();
        foot.set(k, { html: h, at: now() });
        return h;
    }
    function buildFooter() {
        if (!dbOk()) return '';
        const day = cnDay(now());
        const cats = catalogReady() ? HUB_ORDER.filter((c) => { try { return !!q('SELECT 1 AS x FROM seo_title WHERE cat = ? AND gone = 0 LIMIT 1').get(c); } catch (e) { return false; } }) : [];
        const calToday = calOn() && !!q('SELECT 1 AS x FROM cal_items WHERE day = ? LIMIT 1').get(day);
        if (!cats.length && !calToday) return '';
        const LABEL = { tv: '电视剧', movie: '电影', anime: '动漫', variety: '综艺' };
        let h = '<style>.dg-seo-foot{max-width:1100px;margin:24px auto 0;padding:12px 16px 20px;font-size:12px;line-height:1.9;color:var(--text-6,#8c8c8c);background:var(--bg,transparent)}'
            + '.dg-seo-foot p{margin:0}.dg-seo-foot a{color:var(--text-9,#a8a8a8);text-decoration:none;margin-right:12px;white-space:nowrap}.dg-seo-foot a:hover{text-decoration:underline}</style>'
            + '<nav class="dg-seo-foot" aria-label="影视导航"><p>';
        if (calToday) h += '<a href="/today">今日更新</a>';
        for (const c of cats) h += '<a href="/category/' + c + '">最新' + LABEL[c] + '</a>';
        h += '</p>';
        if (calToday && cats.length) {
            let rows = [];
            try {
                rows = q(`SELECT s.type, s.id, s.name, max(i.n) AS n, max(i.t) AS t FROM cal_items i
                    JOIN seo_cand c ON c.nk = i.nk AND c.st = 'ok' AND c.play = 1
                    JOIN seo_title s ON s.type = c.mtype AND s.id = c.mid AND s.gone = 0
                    WHERE i.day = ? GROUP BY s.type, s.id ORDER BY n DESC, t DESC LIMIT ?`).all(day, opts.footerTitles);
            } catch (e) { rows = []; }
            if (rows.length) h += '<p><span>今日更新：</span>' + rows.map((r) => '<a href="/' + r.type + '/' + r.id + '">' + esc(r.name) + '</a>').join('') + '</p>';
        }
        return h + '</nav>';
    }

    // ---------- 注册路由 / 定时 ----------
    const wrap = (fn) => (req, res) => {
        Promise.resolve().then(() => fn(req, res)).catch((e) => {
            log('页面出错:', e && e.message ? e.message : e);
            if (!res.headersSent) { try { unavailable(res, siteOf(req)); } catch (e2) { /* ignore */ } }
        });
    };
    function install(app) {
        app.get('/movie/:id(\\d+)', wrap((req, res) => landingRoute(req, res, 'movie')));
        app.get('/tv/:id(\\d+)', wrap((req, res) => landingRoute(req, res, 'tv')));
        app.get('/tv/:id(\\d+)/:season(\\d+)/:ep(\\d+)', wrap(episodeRoute));
        app.get('/sitemap.xml', wrap(sitemapIndexRoute));
        app.get('/sitemaps/:file', wrap(sitemapChildRoute));
        app.get('/today', wrap(todayRoute));
        app.get('/category/:slug', wrap(categoryRoute));
    }
    function start() {
        if (timer || stopped) return;
        first = setTimeout(() => { tick(); }, opts.firstDelayMs);
        if (first.unref) first.unref();
        timer = setInterval(() => { tick(); }, opts.tickMs);
        if (timer.unref) timer.unref();
    }
    function stop() {
        stopped = true;
        clearInterval(timer); clearTimeout(first); timer = null;
        if (canonTimer) { clearImmediate(canonTimer); canonTimer = null; }
    }
    function status() {
        const out = { enabled: !!dbOk(), tmdb: !!tmdbGet, running, budget: Object.assign({}, budget), catalog: catalogReady() };
        if (!out.enabled) return out;
        try {
            out.cands = q('SELECT st, count(*) AS n FROM seo_cand GROUP BY st').all();
            out.titles = q('SELECT cat, count(*) AS n FROM seo_title WHERE gone = 0 GROUP BY cat').all();
            out.episodes = (q('SELECT count(*) AS n FROM seo_ep').get() || {}).n || 0;
        } catch (e) { out.error = e.message; }
        return out;
    }
    function _clearCaches() { pages.clear(); foot.clear(); canon.clear(); lru.clear(); lruBytes = 0; smap = null; tables = { at: 0, set: new Set() }; catalog = { at: 0, ok: false }; }

    return { install, canonicalForPlaySync, footerHtml, start, stop, tick, status, _clearCaches, _flushCanon: flushCanon, _detail: detail, _season: season };
}

module.exports = createSeo;
module.exports.createSeo = createSeo;
module.exports.epRange = epRange;
module.exports.epPageOk = epPageOk;
