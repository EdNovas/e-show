'use strict';
// 🗂️ SEO 第二轮:入口页 —— 地区 × 类型 / 年份 × 地区 × 类型 / 类型(genre)/ 热播榜 / 演员页(lib/seo 用;自成一体,只读 index.js 的表)
//
// 数据(全部从片库派生,不请求资源站、不拉 m3u8、不花 TMDB 次数 —— 只有演员资料用自己的一小份额度):
//   · seo_meta    每部能播的片子一行(seo_title 里 gone = 0、没下架):分类 / 年份 / 地区(TMDB 产地码,合拍片按原语言挑,见 hubs-defs)/
//                 类型(genre id + 中文)/ 前 8 位演员(TMDB 人物 id + 名字 + 角色)/ TMDB 热度评分(详情或搜索缓存里有才有)/
//                 几个资源站有 / 资源站最近更新时刻 / 指纹。每天按主键分块(每块 chunk 行、块间让路)对一遍 seo_title:
//                 分类 / 年份 / 更新时刻 / 详情缓存时间 / 片源数都没变的跳过(不解析 JSON);每周整体重算一次
//   · seo_pcast   演员 → 作品(seo_meta 的演员表展开);按人物 id 分组数作品(分块,用主键顺序,不建临时表)
//   · seo_person  片库里 ≥ 3 部能播作品的演员 + TMDB 人物资料(中文名 / 简介 / 头像 / IMDb / Wikidata);
//                 自己的额度:北京时间每天 ≤ personDaily(300)次、两次之间 ≥ personGapMs(1.1 秒)、每 14 天刷新一次;
//                 有人打开还没资料的演员页 → 先用片库里的名字出页,排到最前面去拉
//   · 每个入口的片子列表在内存里(Int32Array:TMDB id × 2 + 是不是剧),重算完整个换掉;10 万部片子 ≈ 几 MB
//
// 页面(所有 UA 同一份 HTML,不跳转;canonical 用 getSiteUrl;每页 48 部 ?page=N,超出 → 404,自己的 canonical + rel prev / next):
//   /list/<地区>-<分类>         国产剧 / 韩剧 / 日本动漫 / 欧美电影 / 大陆综艺…(hubs-defs 的 REGION_HUBS),按资源站最近更新时间排
//   /list/<年份>-<地区>-<分类>  某年首播 / 上映的(「2025年国产剧」),按热播分排;最近 6 年的进索引,10 年内的地址都能打开,更早的 404
//   /genre/<类型>-<分类>        悬疑剧 / 科幻剧 / 动作电影 / 动画电影…(GENRE_HUBS),按最近更新排
//   /top、/top/<分类>、/top/<地区>-<分类>    热播榜(前 100):热播分 = ln(1 + TMDB 热度) × 新近度(每 21 天减半)× 片源数系数,页面上写明口径和日期
//   /person/:tmdbId             演员页(片库里 ≥ 3 部能播的作品,按年份倒序;不够 / TMDB 说没这个人 / 下架 → 404)
//   不足 12 部的入口:200 + noindex,follow、不进站点地图、别的页面也不链它;不认得的地址 404
//   重启后整理一轮要一分多钟:这期间入口页先用上一轮存在库里的 seo_meta 现排一份(warm,一两秒),演员页直接查库;
//   从来没整理过(seo_meta 是空的)才 503 + Retry-After
//
// createHubs({ db, tmdbGet, getSiteUrl, escapeHtml, log, now?, opts? })
//   db          () → better-sqlite3 连接或 null(cache.db,和 lib/seo 同一个库)
//   tmdbGet     async (path, params) → TMDB JSON 或 null(只用来拉演员资料)
// → { install(app), sitemapEntries(), linksForTitle({type, id}), navLinks(), start(), stop(), tick(), rebuild(full?), personRun(),
//     invalidate(), status() }
//   sitemapEntries()   [{ loc: '/list/cn-tv', lastmod: '2026-11-28T04:00:00+00:00' }]:只有能被收录的入口 / 演员页(相对路径);lastmod = 列表里最近一次更新
//   linksForTitle(t)   落地页信息行 / 演员名能链到的入口(只给能被收录的):
//                      { regions: [{label:'国产剧', text:'中国大陆', href}], years: [{label:'2025年国产剧', text:'2025', href}],
//                        genres: [{label:'悬疑剧', text:'悬疑', href, match:['悬疑']}], cast: [{id, name, href:'/person/123'}] }
//   navLinks()         首页 / 页脚用:[{label, href}](热播榜 + 主要的地区入口,只给能被收录的)
const D = require('./hubs-defs');
const { createHubRenderer } = require('./hubs-render');
const F = require('./facts');

let M = null;
try { M = require('./match'); } catch (e) { M = null; }
// 和 lib/title-index、lib/update-calendar 的 nk 同一套归一化(match.js 拿不到时的兜底一模一样)
const norm = M && typeof M.norm === 'function' ? M.norm : (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 120);
function baseNkOf(name) {
    try { if (M && typeof M.splitName === 'function') return M.splitName(name).baseNk; } catch (e) { /* 兜底 */ }
    return norm(name);
}

const DEF = Object.freeze({
    brand: 'E视界',
    // 入口页对 SEO 一天一变足够;以前每 30 分钟一轮,和爬虫高峰叠在一起把主线程占满(后台要等几十秒)。重启后照样马上算一轮
    everyMs: 24 * 3600e3, firstDelayMs: 10e3, fullEveryMs: 7 * 24 * 3600e3,
    chunk: 500, writeChunk: 25, gapMs: 15, writeGapMs: 40, sliceMs: 25, maxPaceMs: 1500, titlesMax: 300000,
    pageSize: 48, maxPages: 100, topMax: 100, thinMin: 12, personMin: 3, castTop: 8,
    yearsIndex: 6, yearsServe: 10,
    // 演员资料:每天 / 每次 / 间隔 / 多久刷新 / 出错多久重试 / TMDB 说没这个人多久再问
    personDaily: 300, personGapMs: 1100, personPerRun: 20, personEveryMs: 5 * 60e3, personTtlMs: 14 * 86400e3,
    personRetryMs: 6 * 3600e3, personGoneTtlMs: 30 * 86400e3, personKeepMs: 60 * 86400e3,
    personsMax: 60000, personsSitemapMax: 40000, personWorksMax: 200, wantMax: 200,
    warmWaitMs: 8000,   // 刚重启时打开入口页:最多等这么久,等先排的那一份(warm)
    coreMax: 1000,   // 「精选」:热播分最高的这么多部(大站的 /sitemap.xml 只报它们,见 lib/seo 的 sitemaps)
    htmlCacheMs: 10 * 60e3, htmlCacheMax: 300, blockMs: 60e3, recentUpdMs: 45 * 86400e3,
});
const META_VER = 1;   // 派生规则改了就加一(下一轮全部重算)

const SCHEMA = `
CREATE TABLE IF NOT EXISTS seo_meta (
    type    TEXT NOT NULL,
    id      INTEGER NOT NULL,
    cat     TEXT NOT NULL DEFAULT '',
    year    INTEGER NOT NULL DEFAULT 0,
    regions TEXT NOT NULL DEFAULT '',
    gids    TEXT NOT NULL DEFAULT '',
    genres  TEXT NOT NULL DEFAULT '',
    actors  TEXT NOT NULL DEFAULT '[]',
    pop     REAL NOT NULL DEFAULT 0,
    vote    REAL NOT NULL DEFAULT 0,
    votes   INTEGER NOT NULL DEFAULT 0,
    sites   INTEGER NOT NULL DEFAULT 0,
    t       INTEGER NOT NULL DEFAULT 0,
    h       TEXT NOT NULL DEFAULT '',
    at      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (type, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS seo_pcast (
    pid   INTEGER NOT NULL,
    type  TEXT NOT NULL,
    id    INTEGER NOT NULL,
    ord   INTEGER NOT NULL DEFAULT 0,
    name  TEXT NOT NULL DEFAULT '',
    role  TEXT NOT NULL DEFAULT '',
    t     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (pid, type, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS seo_person (
    pid   INTEGER PRIMARY KEY,
    name  TEXT NOT NULL DEFAULT '',
    n     INTEGER NOT NULL DEFAULT 0,
    mt    INTEGER NOT NULL DEFAULT 0,
    v     TEXT NOT NULL DEFAULT '',
    at    INTEGER NOT NULL DEFAULT 0,
    tried INTEGER NOT NULL DEFAULT 0,
    gone  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS seo_person_q ON seo_person (n, at);
CREATE TABLE IF NOT EXISTS seo_person_new (pid INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS seo_hstate (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;`;
// seo_meta.regions 'CN,HK'(算进地区入口的产地码)/ gids '18,9648' / genres '剧情,悬疑' / actors '[[pid, 名字, 角色], …]'(前 8 位里有人物 id 的)
// seo_person.v = TMDB 人物资料(裁剪过的 JSON,'' = 还没拉过);n = 上一轮数到的能播作品数;mt = 这些作品最近一次更新;gone = TMDB 404
// seo_person_new = 新够格、还没通知过搜索引擎的演员(拿走一个删一个,见 takeNewPersons)

const CC_HUB = 'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400';
const CC_404 = 'public, max-age=300';
const DEFAULT_SITE = 'https://ednovas.video';
const PACK_SHIFT = 1048576;   // 排序键 = 更新时刻(分钟)× 2^20 + 下标(片库最多 titlesMax 部,< 2^20)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cnDay = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
const cnDate = (ms) => { const d = cnDay(ms); return +d.slice(0, 4) + '年' + (+d.slice(5, 7)) + '月' + (+d.slice(8, 10)) + '日'; };
const cnMd = (ms) => { const d = cnDay(ms); return (+d.slice(5, 7)) + '月' + (+d.slice(8, 10)) + '日'; };
const iso = (t) => (t > 0 ? new Date(t).toISOString().replace(/\.\d{3}Z$/, '+00:00') : '');
const str = (x, n) => String(x == null ? '' : x).slice(0, n || 200);
const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const hasHan = (s) => /\p{Script=Han}/u.test(String(s || ''));
const posterOk = (p) => (/^\/[A-Za-z0-9]+\.(?:jpg|jpeg|png|webp)$/i.test(String(p || '')) ? String(p) : '');
const dateOk = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : '');
const yearOf = (d) => { const m = /^(\d{4})-\d{2}-\d{2}/.exec(String(d || '')); return m ? +m[1] : 0; };
const unpack = (p) => ({ type: (p & 1) ? 'tv' : 'movie', id: Math.floor(p / 2) });
function escDefault(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function cleanSite(s) {
    const v = String(s || '').trim().replace(/\/+$/, '');
    return /^https?:\/\/(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/.test(v) ? v : '';
}
// 资源站备注整理:第03集 → 第3集;第20261128期 → 2026-11-28期;HD / 正片这类不算更新信息
function remarkText(s) {
    let r = String(s || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (!r) return '';
    const d = /第?\s*(20\d{2})(\d{2})(\d{2})\s*期/.exec(r);
    if (d) return r.replace(d[0], d[1] + '-' + d[2] + '-' + d[3] + '期');
    r = r.replace(/第0+(\d)/g, '第$1');
    if (/^(?:HD|BD|TC|TS|HC|DVD|高清|超清|蓝光|正片|中字|国语|粤语|\d{3,4}P|[\s\w])+$/i.test(r)) return '';
    return r;
}
const DEPT = { Acting: '演员', Directing: '导演', Writing: '编剧', Production: '制片', Sound: '音乐', Creator: '主创' };

function createHubs(o) {
    o = o || {};
    const opts = Object.assign({}, DEF, o.opts || {});
    opts.titlesMax = Math.min(opts.titlesMax, PACK_SHIFT - 1);
    const log = typeof o.log === 'function' ? o.log : () => { };
    const now = typeof o.now === 'function' ? o.now : Date.now;
    const esc = typeof o.escapeHtml === 'function' ? o.escapeHtml : escDefault;
    const getDbFn = typeof o.db === 'function' ? o.db : () => o.db || null;
    const tmdbGet = typeof o.tmdbGet === 'function' ? o.tmdbGet : null;
    const getSiteUrl = typeof o.getSiteUrl === 'function' ? o.getSiteUrl : null;
    const R = createHubRenderer({ esc, brand: opts.brand });

    let ready = null, stmts = new Map(), tables = { at: 0, set: new Set() }, colMemo = new Map();
    let idx = null;                     // 当前在用的入口索引(重算完整个换掉)
    let warm = null, warming = null;    // 刚重启、idx 还没有时先顶着的那一份(只有入口页的片子列表,没有演员)/ 正在排它的 Promise
    let building = false, stopped = false, timer = null, first = null, ptimer = null, pbusy = false, pkick = null;
    let lastBuild = null, smCache = null, blocks = { at: 0, set: new Set() };
    let pb = { day: '', n: 0 }, pLast = 0;
    const pages = new Map();            // 渲染好的页面:k → {status, body, cc, at}
    const want = new Set();             // 有人打开了、还没资料的演员(先拉)
    const E = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };

    // ---------- 数据库 ----------
    function dbOk() {
        let db = null;
        try { db = getDbFn(); } catch (e) { db = null; }
        if (!db) return null;
        if (ready !== db) {
            try { db.exec(SCHEMA); } catch (e) { log('入口页建表失败:', e.message); return null; }
            ready = db; stmts = new Map(); tables = { at: 0, set: new Set() }; colMemo = new Map(); idx = null; warm = null; warming = null; smCache = null; pages.clear();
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
        try { tables = { at: Date.now(), set: new Set(q("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)) }; } catch (e) { return false; }
        return tables.set.has(name);
    }
    // 别的模块的表后来加的列(老库没有):用到前先看一眼
    function colsOf(table) {
        const m = colMemo.get(table);
        if (m && Date.now() - m.at < 60e3) return m.set;
        let set = new Set();
        try { if (hasTable(table)) set = new Set(ready.prepare('PRAGMA table_info(' + table + ')').all().map((r) => r.name)); } catch (e) { set = new Set(); }
        colMemo.set(table, { at: Date.now(), set });
        return set;
    }
    function stGet(k) { try { const r = q('SELECT v FROM seo_hstate WHERE k = ?').get(k); return r ? r.v : null; } catch (e) { return null; } }
    function stSet(k, v) { try { q('INSERT INTO seo_hstate (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v)); } catch (e) { /* 只是记账 */ } }
    // 下架名单(lib/seo 的 seo_block,可能还没有这张表):'type:id',演员按 'person:id'
    function blockSet(force) {
        if (!force && blocks.at && Date.now() - blocks.at < opts.blockMs) return blocks.set;
        const s = new Set();
        try {
            const c = colsOf('seo_block');
            if (c.has('type') && c.has('id')) for (const r of q('SELECT type, id FROM seo_block LIMIT 200000').all()) s.add(r.type + ':' + r.id);
        } catch (e) { /* 没有就是没下架的 */ }
        blocks = { at: Date.now(), set: s };
        return s;
    }

    // ---------- ① 派生 seo_meta(不花 TMDB 次数) ----------
    function actorsOf(list) {
        const out = [], seen = new Set();
        for (const c of (Array.isArray(list) ? list : []).slice(0, opts.castTop)) {
            if (!c) continue;
            const pid = Number(c.id != null ? c.id : c.pid) || 0;
            const name = str(c.name, 60).trim();
            if (!(pid > 0) || pid > 2e9 || !Number.isInteger(pid) || !name || seen.has(pid)) continue;
            seen.add(pid);
            out.push([pid, name, str(c.role != null ? c.role : c.character, 40)]);
        }
        return out;
    }
    // 详情缓存没存热度:后台搜片名时的搜索结果里有(同一部的 popularity)
    function searchPop(type, id, cands) {
        const seen = new Set();
        for (const c of cands) {
            const b = baseNkOf(c.name);
            if (!b || seen.has(b)) continue;
            seen.add(b);
            if (seen.size > 5) break;
            try {
                const x = q('SELECT v FROM seo_tmdb WHERE k = ?').get('q:' + b);
                if (!x) continue;
                const hit = (JSON.parse(x.v) || []).find((r) => r && r.media_type === type && Number(r.id) === id);
                if (hit && num(hit.popularity) > 0) return num(hit.popularity);
            } catch (e) { /* 坏缓存跳过 */ }
        }
        return 0;
    }
    function derive(r, h, has) {
        let dv = null;
        if (has.det && r.dat) {
            try { const x = q('SELECT v FROM seo_tmdb WHERE k = ?').get(r.type + ':' + r.id); const v = x ? JSON.parse(x.v) : null; if (v && !v.gone) dv = v; } catch (e) { dv = null; }
        }
        let sites = num(r.lines), pop = dv ? num(dv.pop) || num(dv.popularity) : 0;
        if (has.cand && (!sites || !pop)) {
            let cs = [];
            try { cs = q("SELECT name, n FROM seo_cand WHERE mtype = ? AND mid = ? AND st = 'ok' AND play = 1 LIMIT 20").all(r.type, r.id); } catch (e) { cs = []; }
            if (!sites) for (const c of cs) sites = Math.max(sites, num(c.n));
            if (!pop && has.det) pop = searchPop(r.type, r.id, cs);
        }
        const gids = D.genreIds(dv && dv.genres);
        return {
            type: r.type, id: r.id, cat: r.cat, year: num(r.year) || (dv ? yearOf(dv.date) : 0),
            regions: D.regionsOf(dv && dv.countries, dv && dv.orig, dv && dv.lang).join(','), gids: gids.join(','), genres: D.genreNames(gids).join(','),
            actors: JSON.stringify(dv ? actorsOf(dv.cast) : []), pop: Math.round(pop * 1000) / 1000,
            vote: dv ? num(dv.vote != null ? dv.vote : dv.vote_average) : 0, votes: dv ? Math.round(num(dv.votes != null ? dv.votes : dv.vote_count)) : 0,
            sites: Math.max(1, Math.min(99, Math.round(sites) || 1)), t: num(r.t), h, old: r.mact, oldT: num(r.mt), hadMeta: r.mh != null,
        };
    }
    // 磁盘 / 主线程自适应退避：事务越慢歇得越久（3 倍耗时、封顶 maxPaceMs），防止机械盘 WAL checkpoint 把主线程和 HTTP 队列拖死；
    // 单测传 gapMs = 0 时退回 sleep(0)，保持测试毫秒级跑完
    function pace(dt, base) {
        if (!(opts.gapMs > 0)) return sleep(0);
        const b = base > 0 ? base : opts.gapMs;
        return sleep(Math.min(opts.maxPaceMs, Math.max(b, Math.round((dt || 0) * 3))));
    }
    const oldPids = (s) => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a.map((x) => Number(x && x[0])).filter((x) => x > 0) : []; } catch (e) { return []; } };
    function delMeta(type, id, mact) {
        for (const pid of oldPids(mact)) q('DELETE FROM seo_pcast WHERE pid = ? AND type = ? AND id = ?').run(pid, type, id);
        q('DELETE FROM seo_meta WHERE type = ? AND id = ?').run(type, id);
    }
    function putMeta(m) {
        q(`INSERT INTO seo_meta (type, id, cat, year, regions, gids, genres, actors, pop, vote, votes, sites, t, h, at)
            VALUES (@type, @id, @cat, @year, @regions, @gids, @genres, @actors, @pop, @vote, @votes, @sites, @t, @h, @at)
            ON CONFLICT(type, id) DO UPDATE SET cat = excluded.cat, year = excluded.year, regions = excluded.regions, gids = excluded.gids, genres = excluded.genres,
                actors = excluded.actors, pop = excluded.pop, vote = excluded.vote, votes = excluded.votes, sites = excluded.sites, t = excluded.t, h = excluded.h, at = excluded.at`)
            .run({ type: m.type, id: m.id, cat: m.cat, year: m.year, regions: m.regions, gids: m.gids, genres: m.genres, actors: m.actors, pop: m.pop, vote: m.vote, votes: m.votes, sites: m.sites, t: m.t, h: m.h, at: now() });
        // 演员列表没变时不要拆重建 seo_pcast（以前每次更新都删 8 行再插 8 行随机 B-tree 页，机械盘写放大严重）：
        // 只有 t 变了就原地 UPDATE t；演员和 t 都没变直接 0 写入
        if (m.hadMeta && m.old === m.actors) {
            if (m.oldT !== m.t) {
                for (const pid of oldPids(m.old)) q('UPDATE seo_pcast SET t = ? WHERE pid = ? AND type = ? AND id = ?').run(m.t, pid, m.type, m.id);
            }
            return;
        }
        const nextActors = JSON.parse(m.actors);
        const nextSet = new Set(nextActors.map((a) => a[0]));
        for (const pid of oldPids(m.old)) {
            if (!nextSet.has(pid)) q('DELETE FROM seo_pcast WHERE pid = ? AND type = ? AND id = ?').run(pid, m.type, m.id);
        }
        nextActors.forEach((a, i) => {
            q('INSERT OR REPLACE INTO seo_pcast (pid, type, id, ord, name, role, t) VALUES (?, ?, ?, ?, ?, ?, ?)').run(a[0], m.type, m.id, i, a[1], a[2], m.t);
        });
    }
    // 对一遍 seo_title(按主键分块):没变的跳过;gone / 下架 / 分类不认得的删掉
    async function syncMeta(full, bl, stat) {
        const tc = colsOf('seo_title');
        const has = { det: hasTable('seo_tmdb'), cand: hasTable('seo_cand'), lines: tc.has('lines') };
        // d.at 排在几 KB 的 v 后面,按主键取等于每部都把详情读一遍 → 有 (k, at) 小索引(lib/seo 建的)就只翻它
        let ka = '';
        try { if (has.det && q("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = 'seo_tmdb_ka'").get()) ka = ' INDEXED BY seo_tmdb_ka'; } catch (e) { ka = ''; }
        const sql = 'SELECT s.type, s.id, s.year, s.cat, s.t, s.gone' + (has.lines ? ', s.lines' : ', 0 AS lines')
            + ', m.h AS mh, m.cat AS mcat, m.year AS myear, m.regions AS mreg, m.gids AS mgids, m.genres AS mgen'
            + ', m.actors AS mact, m.pop AS mpop, m.vote AS mvote, m.votes AS mvotes, m.sites AS msites, m.t AS mt'
            + (has.det ? ', d.at AS dat' : ', 0 AS dat') + ' FROM seo_title s LEFT JOIN seo_meta m ON m.type = s.type AND m.id = s.id'
            + (has.det ? ' LEFT JOIN seo_tmdb d' + ka + " ON d.k = s.type || ':' || s.id" : '')
            + ' WHERE (s.type, s.id) > (?, ?) ORDER BY s.type, s.id LIMIT ?';
        let kt = '', ki = 0;
        let dels = [], ups = [];
        // 攒够 writeChunk 部就写一次、按事务耗时让路（避免连续 fsync 把机械盘和主线程拖死）
        const flush = async () => {
            if (!dels.length && !ups.length) return;
            const a = dels, b = ups;
            dels = []; ups = [];
            const wt0 = Date.now();
            ready.transaction(() => { for (const r of a) delMeta(r.type, r.id, r.mact); for (const m of b) putMeta(m); })();
            const wdt = Date.now() - wt0;
            stat.del += a.length; stat.up += b.length;
            await pace(wdt, opts.writeGapMs);
        };
        for (;;) {
            if (stopped) throw E('stopped');
            const rt0 = Date.now();
            const rows = q(sql).all(kt, ki, opts.chunk);
            let sliceT0 = rt0;
            for (const r of rows) {
                const bad = Number(r.gone) !== 0 || bl.has(r.type + ':' + r.id) || D.CATS.indexOf(r.cat) < 0 || (r.type !== 'tv' && r.type !== 'movie') || !(r.id > 0);
                if (bad) {
                    if (r.mh != null) dels.push(r);
                    if (dels.length + ups.length >= opts.writeChunk) { await flush(); sliceT0 = Date.now(); }
                    continue;
                }
                const h = META_VER + '|' + r.cat + '|' + r.year + '|' + r.t + '|' + (r.dat || 0) + '|' + (r.lines || 0);
                if (!full && r.mh === h) continue;
                const m = derive(r, h, has);
                // 每周全量对账时，派生字段全部未变就跳过写入（不无谓重写 6 万行 seo_meta + 40 万行 seo_pcast）
                const sameMeta = r.mh != null && r.mh === m.h && r.mcat === m.cat && num(r.myear) === m.year
                    && r.mreg === m.regions && r.mgids === m.gids && r.mgen === m.genres && r.mact === m.actors
                    && num(r.mpop) === m.pop && num(r.mvote) === m.vote && num(r.mvotes) === m.votes
                    && num(r.msites) === m.sites && num(r.mt) === m.t;
                if (!sameMeta) ups.push(m);
                if (dels.length + ups.length >= opts.writeChunk) { await flush(); sliceT0 = Date.now(); }
                else if (opts.gapMs > 0 && Date.now() - sliceT0 >= opts.sliceMs) { await pace(Date.now() - sliceT0, opts.gapMs); sliceT0 = Date.now(); }
            }
            await flush();
            stat.seen += rows.length;
            if (rows.length < opts.chunk) break;
            kt = rows[rows.length - 1].type; ki = rows[rows.length - 1].id;
            await pace(Date.now() - sliceT0, opts.gapMs);
        }
        if (!full) return;
        // 整体重算时顺便清掉 seo_title 里已经没有了的(资源站都不播了,index.js 删了那一行)
        kt = ''; ki = 0;
        for (;;) {
            if (stopped) throw E('stopped');
            const rt0 = Date.now();
            const rows = q('SELECT m.type, m.id, m.actors AS mact, s.id AS sid FROM seo_meta m LEFT JOIN seo_title s ON s.type = m.type AND s.id = m.id WHERE (m.type, m.id) > (?, ?) ORDER BY m.type, m.id LIMIT ?').all(kt, ki, opts.chunk);
            const readDt = Date.now() - rt0;
            const gone = rows.filter((r) => r.sid == null);
            for (let i = 0; i < gone.length; i += opts.writeChunk) {
                const part = gone.slice(i, i + opts.writeChunk);
                const wt0 = Date.now();
                ready.transaction(() => { for (const r of part) delMeta(r.type, r.id, r.mact); })();
                stat.del += part.length;
                await pace(Date.now() - wt0, opts.writeGapMs);
            }
            if (rows.length < opts.chunk) break;
            kt = rows[rows.length - 1].type; ki = rows[rows.length - 1].id;
            if (!gone.length) await pace(readDt, opts.gapMs);
        }
    }

    // ---------- ② 入口索引(内存) ----------
    // quick:刚重启先排的那一份(warmUp),段间只歇一下就接着读(磁盘慢的时候照样按耗时退避)
    async function buildIndex(bl, empty, quick) {
        const nowMs = now();
        const yNow = Number(cnDay(nowMs).slice(0, 4));
        const yMin = yNow - opts.yearsServe + 1, yIdx = yNow - opts.yearsIndex + 1, NY = yNow - yMin + 1;
        let cap = 1024, n = 0;
        let PK = new Int32Array(cap), TT = new Float64Array(cap), SC = new Float64Array(cap), RM = new Uint32Array(cap), GM = new Uint32Array(cap), YR = new Int16Array(cap), CT = new Uint8Array(cap);
        const grow = () => {
            cap *= 2;
            const g = (A, a) => { const b = new A(cap); b.set(a); return b; };
            PK = g(Int32Array, PK); TT = g(Float64Array, TT); SC = g(Float64Array, SC); RM = g(Uint32Array, RM); GM = g(Uint32Array, GM); YR = g(Int16Array, YR); CT = g(Uint8Array, CT);
        };
        const sql = 'SELECT m.type, m.id, m.cat, m.year, m.regions, m.gids, m.pop, m.sites, s.t, s.gone FROM seo_meta m LEFT JOIN seo_title s ON s.type = m.type AND s.id = m.id'
            + ' WHERE (m.type, m.id) > (?, ?) ORDER BY m.type, m.id LIMIT ?';
        let kt = '', ki = 0, metaN = 0;
        for (;;) {
            if (stopped) throw E('stopped');
            if (empty) break;
            const rt0 = Date.now();
            const rows = q(sql).all(kt, ki, opts.chunk);
            metaN += rows.length;
            for (const r of rows) {
                if (r.gone == null || Number(r.gone) !== 0 || bl.has(r.type + ':' + r.id)) continue;
                const ci = D.CATS.indexOf(r.cat);
                if (ci < 0 || n >= opts.titlesMax) continue;
                if (n >= cap) grow();
                const t = Math.max(0, Math.min(num(r.t), nowMs));
                PK[n] = r.id * 2 + (r.type === 'tv' ? 1 : 0);
                TT[n] = t;
                SC[n] = D.hotScore(r.pop, t, r.sites, nowMs);
                RM[n] = D.regionMask(r.type, r.cat, r.regions);
                GM[n] = D.genreMask(r.type, r.cat, r.gids);
                YR[n] = r.year > 0 && r.year < 32767 ? r.year : 0;
                CT[n] = ci;
                n++;
            }
            if (rows.length < opts.chunk) break;
            kt = rows[rows.length - 1].type; ki = rows[rows.length - 1].id;
            await pace(Date.now() - rt0, quick ? 1 : opts.gapMs);
        }
        // 按更新时刻倒序(同一分钟按主键):Float64Array 原生排序,不用比较函数
        const keys = new Float64Array(n);
        for (let i = 0; i < n; i++) keys[i] = Math.floor(TT[i] / 60000) * PACK_SHIFT + i;
        keys.sort();
        await sleep(0);
        const RN = D.REGION_HUBS.length, GN = D.GENRE_HUBS.length, K = opts.topMax;
        const rl = Array.from({ length: RN }, () => []), gl = Array.from({ length: GN }, () => []), yl = Array.from({ length: RN * NY }, () => []);
        const tops = new Map([['', []]]), pool = new Map([['', 0]]);
        for (const c of D.TOP_CATS) { tops.set(c, []); pool.set(c, 0); }
        for (const h of D.REGION_HUBS) { tops.set(h.slug, []); pool.set(h.slug, 0); }
        // 热播榜:每个榜只留前 K 名(插入排序;分数一样的先来先排 = 更新得近的在前)
        const topPush = (k, i) => {
            pool.set(k, pool.get(k) + 1);
            const a = tops.get(k), s = SC[i];
            if (a.length >= K && s <= SC[a[a.length - 1]]) return;
            let lo = 0, hi = a.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (SC[a[mid]] >= s) lo = mid + 1; else hi = mid; }
            a.splice(lo, 0, i);
            if (a.length > K) a.pop();
        };
        for (let j = 0; j < n; j++) {
            const i = keys[n - 1 - j] % PACK_SHIFT;
            const rm = RM[i], gm = GM[i], y = YR[i];
            for (let b = 0; b < RN; b++) {
                if (!((rm >>> b) & 1)) continue;
                rl[b].push(i);
                if (y >= yMin && y <= yNow) yl[b * NY + (y - yMin)].push(i);
                topPush(D.REGION_HUBS[b].slug, i);
            }
            for (let b = 0; b < GN; b++) if ((gm >>> b) & 1) gl[b].push(i);
            topPush('', i);
            topPush(D.CATS[CT[i]], i);
            if (j % 20000 === 19999) await sleep(0);
        }
        const pack = (list) => { const a = new Int32Array(list.length); for (let k = 0; k < list.length; k++) a[k] = PK[list[k]]; return a; };
        const core = pack(Array.from({ length: n }, (_, i) => i).sort((a, b) => SC[b] - SC[a] || TT[b] - TT[a]).slice(0, opts.coreMax));
        const maxT = (list) => { let m = 0; for (const i of list) if (TT[i] > m) m = TT[i]; return m; };
        const hubs = new Map();
        const add = (path, rec) => { rec.path = path; rec.indexable = rec.n >= opts.thinMin && rec.inWindow !== false; hubs.set(path, rec); };
        D.REGION_HUBS.forEach((h, b) => {
            add('/list/' + h.slug, { kind: 'region', def: h, list: pack(rl[b]), n: rl[b].length, maxT: rl[b].length ? TT[rl[b][0]] : 0 });
            for (let y = yMin; y <= yNow; y++) {
                const L = yl[b * NY + (y - yMin)];
                const mt = L.length ? TT[L[0]] : 0;
                L.sort((a, c) => SC[c] - SC[a]);   // 稳定排序:分数一样的保持「更新得近的在前」
                add('/list/' + y + '-' + h.slug, { kind: 'year', def: h, year: y, list: pack(L), n: L.length, maxT: mt, inWindow: y >= yIdx });
            }
            const T = tops.get(h.slug);
            add('/top/' + h.slug, { kind: 'top', def: h, label: h.name, cat: h.cat, list: pack(T), n: T.length, pool: pool.get(h.slug), maxT: maxT(T) });
        });
        D.GENRE_HUBS.forEach((h, b) => add('/genre/' + h.slug, { kind: 'genre', def: h, list: pack(gl[b]), n: gl[b].length, maxT: gl[b].length ? TT[gl[b][0]] : 0 }));
        const T0 = tops.get('');
        add('/top', { kind: 'top', def: null, label: '', cat: '', list: pack(T0), n: T0.length, pool: pool.get(''), maxT: maxT(T0) });
        for (const c of D.TOP_CATS) { const T = tops.get(c); add('/top/' + c, { kind: 'top', def: null, label: D.CAT_LABEL[c], cat: c, list: pack(T), n: T.length, pool: pool.get(c), maxT: maxT(T) }); }
        return { at: nowMs, yNow, yMin, yIdx, hubs, core, persons: new Map(), titles: n, metaN };
    }

    // ---------- ③ 演员(片库里 ≥ personMin 部能播的) ----------
    async function buildPersons(next, bl, full) {
        const elig = next.persons;
        let k = 0, capped = 0;
        for (;;) {
            if (stopped) throw E('stopped');
            const rt0 = Date.now();
            const rows = q('SELECT pid, count(*) AS n, max(t) AS mt, max(name) AS name FROM seo_pcast WHERE pid > ? GROUP BY pid ORDER BY pid LIMIT ?').all(k, opts.chunk);
            const diff = [];
            for (const r of rows) {
                if (r.n < opts.personMin || bl.has('person:' + r.pid)) continue;
                if (elig.size >= opts.personsMax) { capped++; continue; }
                elig.set(r.pid, { n: r.n, mt: Math.min(num(r.mt), now()), name: r.name, at: 0, gone: 0, has: false });
                const nm = str(r.name, 60), mt = num(r.mt);
                const cur = q('SELECT name, n, mt FROM seo_person WHERE pid = ?').get(r.pid);
                if (!cur || cur.name !== nm || num(cur.n) !== r.n || num(cur.mt) !== mt) {
                    diff.push({ pid: r.pid, name: nm, n: r.n, mt, isNew: !cur });
                }
            }
            const readDt = Date.now() - rt0;
            // 只为真正新增或有变化的演员开写事务，并按 writeChunk 分批退避
            for (let i = 0; i < diff.length; i += opts.writeChunk) {
                const part = diff.slice(i, i + opts.writeChunk);
                const wt0 = Date.now();
                ready.transaction(() => {
                    for (const r of part) {
                        if (r.isNew) q('INSERT OR IGNORE INTO seo_person_new (pid) VALUES (?)').run(r.pid);
                        q(`INSERT INTO seo_person (pid, name, n, mt) VALUES (?, ?, ?, ?) ON CONFLICT(pid) DO UPDATE SET name = excluded.name, n = excluded.n, mt = excluded.mt
                            WHERE seo_person.name != excluded.name OR seo_person.n != excluded.n OR seo_person.mt != excluded.mt`).run(r.pid, r.name, r.n, r.mt);
                    }
                })();
                await pace(Date.now() - wt0, opts.writeGapMs);
            }
            if (rows.length < opts.chunk) break;
            k = rows[rows.length - 1].pid;
            if (!diff.length) await pace(readDt, opts.gapMs);
        }
        if (capped) log(`够格的演员超过 ${opts.personsMax} 个,后面 ${capped} 个这一轮不出页`);
        // 不够格了的清零;够格的顺便读出拉没拉过资料、TMDB 说没说没这个人
        k = 0;
        for (;;) {
            if (stopped) throw E('stopped');
            const rt0 = Date.now();
            const rows = q("SELECT pid, n, at, gone, v != '' AS has FROM seo_person WHERE pid > ? ORDER BY pid LIMIT ?").all(k, opts.chunk);
            const zero = [];
            for (const r of rows) {
                const e = elig.get(r.pid);
                if (!e) { if (r.n > 0) zero.push(r.pid); continue; }
                e.at = num(r.at); e.gone = num(r.gone); e.has = !!r.has;
            }
            const readDt = Date.now() - rt0;
            for (let i = 0; i < zero.length; i += opts.writeChunk) {
                const part = zero.slice(i, i + opts.writeChunk);
                const wt0 = Date.now();
                ready.transaction(() => { for (const pid of part) q('UPDATE seo_person SET n = 0 WHERE pid = ?').run(pid); })();
                await pace(Date.now() - wt0, opts.writeGapMs);
            }
            if (rows.length < opts.chunk) break;
            k = rows[rows.length - 1].pid;
            if (!zero.length) await pace(readDt, opts.gapMs);
        }
        if (full) {
            const cut = now() - opts.personKeepMs;
            for (;;) {
                if (stopped) throw E('stopped');
                let n = 0;
                const wt0 = Date.now();
                try {
                    n = q('DELETE FROM seo_person WHERE pid IN (SELECT pid FROM seo_person WHERE n = 0 AND (at = 0 OR at < ?) LIMIT ?)').run(cut, opts.writeChunk).changes;
                } catch (e) { break; }
                if (n < opts.writeChunk) break;
                await pace(Date.now() - wt0, opts.writeGapMs);
            }
        }
    }

    // 刚重启:用上一轮存下来的 seo_meta 先排一份入口页的片子列表(不对账、不碰演员,一两秒)。→ Promise(索引 / null = 从来没整理过、出错了)
    //   以前要等整轮重算完(一分多钟),这期间 /list /genre /top /person 全回 503,每次部署都有,谷歌必应抓到就记一笔服务器错误
    function warmUp() {
        if (idx || warm || stopped || !dbOk()) return Promise.resolve(idx || warm);
        if (!warming) {
            const job = (async () => {
                try {
                    if (!hasTable('seo_title') || !q('SELECT 1 AS x FROM seo_meta LIMIT 1').get()) return null;
                    const w = await buildIndex(blockSet(true), false, true);
                    if (!idx && warming === job) warm = w;
                } catch (e) { if (e.code !== 'stopped') log('先排入口页失败:', e && e.message ? e.message : e); }
                return idx || warm;
            })();
            warming = job;
            job.finally(() => { if (warming === job) warming = null; });
        }
        return warming;
    }

    // 重算一轮:① seo_meta → ② 入口索引 → ③ 演员;全部做完才换掉旧索引(中途出错旧的接着用)
    async function rebuild(force) {
        if (building || stopped) return false;
        if (!dbOk()) return false;
        if (!hasTable('seo_title')) {   // lib/seo 还没建片库:先给一个空的(入口页都是 noindex 的空列表),别一直 503
            if (!idx) { try { idx = await buildIndex(new Set(), true); } catch (e) { /* 下一轮再说 */ } }
            return false;
        }
        building = true;
        const t0 = Date.now();
        const stat = { seen: 0, up: 0, del: 0, full: false };
        try {
            const full = !!force || now() - (Number(stGet('fullAt')) || 0) > opts.fullEveryMs || stGet('metaVer') !== String(META_VER);
            stat.full = full;
            const bl = blockSet(true);
            await syncMeta(full, bl, stat);
            if (full) { stSet('fullAt', now()); stSet('metaVer', META_VER); }
            const next = await buildIndex(bl);
            await buildPersons(next, bl, full);
            idx = next; warm = null; smCache = null; pages.clear();
            await sleep(0);
            sitemapEntries();   // 先算好(几万个演员要排一次序),别让爬虫请求站点地图时现算
            lastBuild = Object.assign(stat, { at: now(), ms: Date.now() - t0 });
            return true;
        } catch (e) {
            if (e.code !== 'stopped') log('入口页重算失败:', e && e.message ? e.message : e);
            return false;
        } finally { building = false; }
    }

    // ---------- 演员资料(TMDB,自己的额度) ----------
    function budgetTake() {
        const day = cnDay(now());
        if (pb.day !== day) {
            pb = { day, n: 0 };
            try { const j = JSON.parse(stGet('pbudget') || '{}'); if (j.day === day) pb.n = Number(j.n) || 0; } catch (e) { /* 重新记 */ }
        }
        if (pb.n >= opts.personDaily) return false;
        pb.n++;
        stSet('pbudget', JSON.stringify(pb));
        return true;
    }
    function trimPerson(d) {
        const tr = d.translations && Array.isArray(d.translations.translations) ? d.translations.translations : [];
        const zt = tr.find((x) => x && x.iso_639_1 === 'zh' && x.iso_3166_1 === 'CN') || tr.find((x) => x && x.iso_639_1 === 'zh' && x.iso_3166_1 === 'SG');
        const zd = (zt && zt.data) || {};
        const ext = d.external_ids || {};
        const bio = hasHan(d.biography) ? d.biography : hasHan(zd.biography) ? zd.biography : '';
        return {
            name: str(d.name, 80).trim(), zh: hasHan(zd.name) ? str(zd.name, 80).trim() : '',
            aka: (Array.isArray(d.also_known_as) ? d.also_known_as : []).map((s) => str(s, 60).trim()).filter(Boolean).slice(0, 12),
            bio: str(bio, 1500).trim(), profile: posterOk(d.profile_path), birthday: dateOk(d.birthday),
            place: hasHan(d.place_of_birth) ? str(d.place_of_birth, 80).trim() : '', dept: str(d.known_for_department, 30),
            imdb: /^nm\d{5,10}$/.test(String(ext.imdb_id || '')) ? ext.imdb_id : '', wikidata: /^Q\d{1,12}$/.test(String(ext.wikidata_id || '')) ? ext.wikidata_id : '',
            pop: num(d.popularity),
        };
    }
    function nextPerson() {
        const e0 = (pid) => idx && idx.persons.get(pid);
        for (const pid of want) {
            want.delete(pid);
            const e = e0(pid);
            if (e && !e.gone && (!e.has || now() - e.at > opts.personTtlMs)) return pid;
        }
        try {
            const t = now();
            let r = q("SELECT pid FROM seo_person WHERE n >= ? AND gone = 0 AND v = '' AND tried < ? ORDER BY n DESC, pid LIMIT 1").get(opts.personMin, t - opts.personRetryMs);
            if (!r) r = q('SELECT pid FROM seo_person WHERE n >= ? AND gone = 0 AND at > 0 AND at < ? AND tried < ? ORDER BY at LIMIT 1').get(opts.personMin, t - opts.personTtlMs, t - opts.personRetryMs);
            if (!r) r = q('SELECT pid FROM seo_person WHERE n >= ? AND gone = 1 AND tried < ? ORDER BY tried LIMIT 1').get(opts.personMin, t - opts.personGoneTtlMs);
            return r ? r.pid : 0;
        } catch (e) { return 0; }
    }
    // 拉到 / 拉不到资料之后:这个人的页面缓存作废;站点地图里改它那一条的 lastmod(TMDB 说没这个人 → 整个重排)
    function dropPersonPages(pid) {
        for (const k of [...pages.keys()]) if (k.startsWith('P|') && k.endsWith('|' + pid)) pages.delete(k);
        const e = idx && idx.persons.get(pid);
        const x = smCache && smCache.byLoc.get('/person/' + pid);
        if (!e || e.gone || !x) { if (!e || e.gone) smCache = null; return; }
        const t = Math.max(e.mt || 0, e.at || 0);
        if (t > 0) x.lastmod = iso(t);
    }
    async function fetchPerson(pid) {
        const w = pLast + opts.personGapMs - Date.now();
        if (w > 0) await sleep(w);
        pLast = Date.now();
        try { q('UPDATE seo_person SET tried = ? WHERE pid = ?').run(now(), pid); } catch (e) { /* ignore */ }
        const e = idx && idx.persons.get(pid);
        try {
            const d = await tmdbGet('/person/' + pid, { language: 'zh-CN', append_to_response: 'external_ids,translations' });
            if (!d || typeof d !== 'object' || Number(d.id) !== pid) throw new Error('bad person');
            const v = trimPerson(d);
            q('UPDATE seo_person SET v = ?, at = ?, gone = 0 WHERE pid = ?').run(JSON.stringify(v), now(), pid);
            if (e) { e.at = now(); e.has = true; e.gone = 0; }
        } catch (err) {
            if (err && err.response && err.response.status === 404) {
                try { q('UPDATE seo_person SET gone = 1, at = ? WHERE pid = ?').run(now(), pid); } catch (e2) { /* ignore */ }
                if (e) { e.gone = 1; e.at = now(); }
            } else log('拉演员资料失败:', pid, err && err.message ? err.message : err);
        }
        dropPersonPages(pid);
    }
    // 拉一批演员资料(每天 ≤ personDaily、两次之间 ≥ personGapMs、一次最多 personPerRun 个)
    async function personRun() {
        if (pbusy || stopped || !tmdbGet || !idx || !dbOk()) return 0;
        pbusy = true;
        let done = 0;
        try {
            while (done < opts.personPerRun && !stopped) {
                const pid = nextPerson();
                if (!pid || !budgetTake()) break;
                await fetchPerson(pid);
                done++;
            }
        } catch (e) { log('拉演员资料出错:', e && e.message ? e.message : e); } finally { pbusy = false; }
        return done;
    }
    function kickPersons() {
        if (!tmdbGet || pkick || pbusy || stopped) return;
        pkick = setTimeout(() => { pkick = null; personRun(); }, 0);
        if (pkick.unref) pkick.unref();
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
        res.type('html');
        res.send(x.body);
    }
    const notFound = (res) => send(res, { status: 404, cc: CC_404, body: R.notFound(navLinks()) });
    const unavailable = (res) => send(res, { status: 503, cc: 'no-store', retry: 120, body: R.unavailable([]) });
    const parseId = (v) => (/^[1-9]\d{0,8}$/.test(String(v || '')) ? Number(v) : 0);
    function parsePage(v) {
        if (v === undefined) return 1;
        return /^[1-9]\d{0,3}$/.test(typeof v === 'string' ? v : '') ? Number(v) : 0;
    }
    const cur = () => idx || warm;   // 入口页用的那一份
    const ok = (p) => { const x = cur(), r = x && x.hubs.get(p); return r && r.indexable ? r : null; };
    // 这个演员:索引里有就用;刚重启索引还没好 → 直接查库里上一轮数好的(够 personMin 部才算)
    function personOf(pid) {
        if (idx) return idx.persons.get(pid) || null;
        try {
            const r = q("SELECT name, n, mt, at, gone, v != '' AS has FROM seo_person WHERE pid = ?").get(pid);
            return r && r.n >= opts.personMin ? { n: r.n, mt: num(r.mt), name: r.name, at: num(r.at), gone: num(r.gone), has: !!r.has } : null;
        } catch (e) { return null; }
    }
    const yearsServed = () => { const y = Number(cnDay(now()).slice(0, 4)); return [y - opts.yearsServe + 1, y]; };

    // 卡片(48 个按主键现读:名字 / 海报 / 年份是最新的;这期间下架 / 没了的跳过)
    function cards(packed, bl) {
        const out = [];
        const cal = hasTable('cal_items');
        for (const p of packed) {
            const { type, id } = unpack(p);
            if (bl.has(type + ':' + id)) continue;
            let r = null;
            try { r = q('SELECT s.type, s.id, s.name, s.year, s.cat, s.poster, s.play, s.t, s.gone, m.regions FROM seo_title s LEFT JOIN seo_meta m ON m.type = s.type AND m.id = s.id WHERE s.type = ? AND s.id = ?').get(type, id); } catch (e) { r = null; }
            if (!r || Number(r.gone) !== 0) continue;
            out.push(cardOf(r, cal));
        }
        return out;
    }
    function cardOf(r, cal, extra) {
        const cc = D.parseList(r.regions)[0];
        let upd = '';
        if (r.type === 'tv' && cal && r.play) {
            try { const x = q('SELECT remarks FROM cal_items WHERE nk = ? ORDER BY day DESC LIMIT 1').get(norm(r.play)); upd = x ? remarkText(x.remarks) : ''; } catch (e) { upd = ''; }
        }
        const t = num(r.t);
        if (!upd && t > 0 && now() - t < opts.recentUpdMs && t <= now() + 3600e3) upd = cnMd(t) + '更新';
        const sub = [r.year > 0 ? String(r.year) : '', extra || '', D.AREA[cc] || '', upd].filter(Boolean).join(' · ');
        return { href: '/' + r.type + '/' + r.id, name: r.name, year: r.year, poster: posterOk(r.poster), sub };
    }
    const link = (rec, label, cur) => ({ label, href: rec.path, on: rec.path === cur });
    // 兄弟入口(只放能被收录的;当前页总是放上、高亮)
    function siblingRows(rec, ix) {
        const out = [], cur = rec.path;
        const keep = (r) => r && (r.indexable || r.path === cur);
        const catOf = (h) => (h.type === 'movie' ? 'movie' : h.cat);
        if (rec.kind === 'region' || rec.kind === 'year') {
            const h = rec.def, y = rec.year;
            if (rec.kind === 'year') {
                const ys = [];
                for (let yy = ix.yNow; yy >= ix.yIdx; yy--) { const r = ix.hubs.get('/list/' + yy + '-' + h.slug); if (keep(r)) ys.push(link(r, yy + '年', cur)); }
                const all = ok('/list/' + h.slug);
                if (all) ys.unshift(link(all, '全部' + h.name, cur));
                out.push({ label: '年份', links: ys });
                out.push({ label: '地区', links: D.REGION_HUBS.filter((x) => x.cat === h.cat).map((x) => ix.hubs.get('/list/' + y + '-' + x.slug)).filter(keep).map((r) => link(r, r.def.name, cur)) });
            } else {
                out.push({ label: '地区', links: D.REGION_HUBS.filter((x) => x.cat === h.cat).map((x) => ix.hubs.get('/list/' + x.slug)).filter(keep).map((r) => link(r, r.def.name, cur)) });
                const ys = [];
                for (let yy = ix.yNow; yy >= ix.yIdx; yy--) { const r = ix.hubs.get('/list/' + yy + '-' + h.slug); if (r && r.indexable) ys.push(link(r, yy + '年', cur)); }
                out.push({ label: '年份', links: ys });
            }
            out.push({ label: '类型', links: D.GENRE_HUBS.filter((g) => catOf(g) === (h.cat === 'anime' ? 'movie' : h.cat) && (h.cat !== 'anime' || g.type === 'movie')).map((g) => ok('/genre/' + g.slug)).filter(Boolean).map((r) => link(r, r.def.name, cur)) });
            const tl = [ok('/top/' + h.slug), ok('/top/' + h.cat)].filter(Boolean).map((r) => link(r, (r.def ? r.def.name : r.label) + '热播榜', cur));
            out.push({ label: '榜单', links: tl });
        } else if (rec.kind === 'genre') {
            const g = rec.def, c = catOf(g);
            out.push({ label: '类型', links: D.GENRE_HUBS.filter((x) => catOf(x) === c).map((x) => ix.hubs.get('/genre/' + x.slug)).filter(keep).map((r) => link(r, r.def.name, cur)) });
            out.push({ label: '地区', links: D.REGION_HUBS.filter((x) => x.cat === g.cat).map((x) => ok('/list/' + x.slug)).filter(Boolean).map((r) => link(r, r.def.name, cur)) });
            const t = ok('/top/' + (g.type === 'movie' && g.cat !== 'anime' ? 'movie' : g.cat));
            if (t) out.push({ label: '榜单', links: [link(t, t.label + '热播榜', cur)] });
        } else if (rec.kind === 'top') {
            const ls = [ix.hubs.get('/top')].concat(D.TOP_CATS.map((c) => ix.hubs.get('/top/' + c))).filter(keep).map((r) => link(r, r.label ? r.label + '热播榜' : '总榜', cur));
            out.push({ label: '榜单', links: ls });
            const c = rec.cat;
            if (c) {
                out.push({ label: '地区', links: D.REGION_HUBS.filter((x) => x.cat === c).map((x) => ix.hubs.get('/top/' + x.slug)).filter(keep).map((r) => link(r, r.def.name + '热播榜', cur)) });
                const all = rec.def ? ok('/list/' + rec.def.slug) : null;
                if (all) out.push({ label: '全部', links: [link(all, '全部' + all.def.name, cur)] });
            } else {
                out.push({ label: '地区', links: D.NAV_ORDER.map((s) => ok('/list/' + s)).filter(Boolean).slice(0, 10).map((r) => link(r, r.def.name, cur)) });
            }
        }
        return out.filter((r) => r.links.length);
    }
    const crumbCat = (cat) => ({ name: D.CAT_LABEL[cat] || '电视剧', href: '/category/' + (D.CAT_LABEL[cat] ? cat : 'tv') });
    // 标题 / H1 / 简介 / 描述(简介 60~120 字:这是什么、怎么排的、哪天更新的;描述末尾列这一页前几部的片名,shown = 片名,按页上的顺序)
    function hubText(rec, page, shown, ix) {
        const yNow = ix.yNow, n = rec.n, date = rec.maxT > 0 ? '更新于 ' + cnDate(rec.maxT) + '。' : '';
        const pg = page > 1 ? '（第' + page + '页）' : '';
        const h = rec.def;
        if (rec.kind === 'region') {
            return {
                h1: h.name, active: h.cat,
                title: h.name + '在线观看 - ' + yNow + '最新' + h.long + '大全' + pg + ' | ' + opts.brand,
                desc: F.listDesc('免费在线观看' + yNow + '最新' + h.name + pg + '：共' + n + '部' + h.long + '，按最近更新时间排列，每部都有剧情简介、演员表和分集，多条线路可选。', page > 1 ? '这一页有' : '刚更新的有', shown),
                intro: opts.brand + '片库里能在线播放的' + h.long + '（按 TMDB 登记的出品地区归类），共 ' + n + ' 部，按资源站最近更新时间排列，刚更新的在前。点开可以看剧情简介、演员表和分集。' + date,
                crumbs: [{ name: '首页', href: '/' }, crumbCat(h.cat)],
            };
        }
        if (rec.kind === 'year') {
            const y = rec.year, verb = h.cat === 'movie' ? '上映' : '首播';
            return {
                h1: y + '年' + h.name, active: h.cat,
                title: y + '年' + h.name + '在线观看 - ' + y + h.long + (h.cat === 'movie' ? '大全' : '全集') + pg + ' | ' + opts.brand,
                desc: F.listDesc('免费在线观看' + y + '年' + h.name + pg + '：共' + n + '部' + y + '年' + verb + '的' + h.long + '，按热度排列，含剧情简介、演员表和分集，多条线路可选。', page > 1 ? '这一页有' : '热度最高的有', shown),
                intro: y + '年' + verb + '的' + h.long + '，共 ' + n + ' 部，都能在' + opts.brand + '在线观看。按热度排列（TMDB 热度、最近更新时间和片源数量综合计算）。点开可以看剧情简介、演员表和分集。' + date,
                crumbs: [{ name: '首页', href: '/' }, crumbCat(h.cat), { name: h.name, href: '/list/' + h.slug }],
            };
        }
        if (rec.kind === 'genre') {
            const names = h.ids.map((x) => '「' + D.GENRE_ZH[x] + '」').join('');
            const cat = h.type === 'movie' && h.cat === 'anime' ? 'anime' : h.cat;
            return {
                h1: h.name, active: cat,
                title: h.name + '在线观看 - ' + yNow + '最新' + h.long + '大全' + pg + ' | ' + opts.brand,
                desc: F.listDesc('免费在线观看' + yNow + '最新' + h.name + pg + '：共' + n + '部' + h.long + '，按最近更新时间排列，含剧情简介、演员表和分集，多条线路可选。', page > 1 ? '这一页有' : '刚更新的有', shown),
                intro: opts.brand + '片库里能在线播放的' + h.long + '（TMDB 类型标为' + names + '），共 ' + n + ' 部，按资源站最近更新时间排列，刚更新的在前。点开可以看剧情简介、演员表和分集。' + date,
                crumbs: [{ name: '首页', href: '/' }, crumbCat(cat)],
            };
        }
        // 热播榜
        const label = rec.def ? rec.def.name : rec.label;
        const what = label || '电视剧、电影、动漫和综艺';
        const cr = [{ name: '首页', href: '/' }];
        if (rec.path !== '/top') cr.push({ name: '热播榜', href: '/top' });
        if (rec.def) { const c = ix.hubs.get('/top/' + rec.def.cat); if (c) cr.push({ name: c.label + '热播榜', href: c.path }); }
        return {
            h1: (label || '') + '热播榜', active: 'top',
            title: (label ? F.fit(['在线观看', ''].map((x) => label + '热播榜 - ' + yNow + '最新' + (rec.def ? label : '热门' + label) + '排行前' + n + '名' + x), 30) : '热播榜 - ' + yNow + '最新热门电视剧、电影、动漫、综艺排行') + ' | ' + opts.brand,
            desc: F.listDesc('免费在线观看最近热播的' + what + '：按 TMDB 热度、最近更新时间和片源数量综合排序的前' + n + '部，每天更新。', '现在排在前面的是', shown),
            intro: '从' + opts.brand + '片库里能播的 ' + (rec.pool || 0) + ' 部' + (label || '影视') + '中，' + D.HOT_BASIS + '，取前 ' + n + ' 名，每天重算。' + date,
            crumbs: cr,
        };
    }
    async function hubRoute(req, res, path) {
        const site = siteOf(req);
        if (!dbOk()) return notFound(res);
        const page = parsePage(req.query && req.query.page);
        if (!page) return notFound(res);
        let ix = cur();
        if (!ix) {   // 刚重启:等先排的那一份(一般一两秒),等不到才 503
            let to = null;
            await Promise.race([warmUp(), new Promise((r) => { to = setTimeout(r, opts.warmWaitMs); })]);
            clearTimeout(to);
            ix = cur();
        }
        if (!ix) return unavailable(res);
        const rec = ix.hubs.get(path);
        if (!rec) return notFound(res);
        const ck = 'H|' + site + '|' + path + '|' + page;
        const hit = pageGet(ck);
        if (hit) return send(res, hit);
        const size = rec.kind === 'top' ? opts.topMax : opts.pageSize;   // 热播榜一页放完(≤ 100)
        const pagesN = rec.kind === 'top' ? 1 : Math.max(1, Math.min(opts.maxPages, Math.ceil(rec.n / size)));
        if (page > pagesN) return notFound(res);
        const from = (page - 1) * size;
        const items = cards(rec.list.subarray(from, from + size), blockSet());
        const tx = hubText(rec, page, items.map((x) => x.name), ix);
        const body = R.hub(Object.assign(tx, {
            site, path, page, pages: pagesN, pageSize: size, total: rec.n, items, rank: rec.kind === 'top',
            robots: rec.indexable ? '' : 'noindex,follow', rows: siblingRows(rec, ix),
        }));
        send(res, pagePut(ck, { status: 200, cc: CC_HUB, body }));
    }
    function listRoute(req, res) {
        const m = /^(?:(\d{4})-)?([a-z]{2}-(?:tv|movie|anime|variety))$/.exec(String(req.params.slug || ''));
        if (!m || !D.REGION_BY_SLUG.has(m[2])) return notFound(res);
        if (m[1]) { const [a, b] = yearsServed(); if (+m[1] < a || +m[1] > b) return notFound(res); }
        return hubRoute(req, res, '/list/' + m[0]);
    }
    function genreRoute(req, res) {
        const s = String(req.params.slug || '');
        if (!D.GENRE_BY_SLUG.has(s)) return notFound(res);
        return hubRoute(req, res, '/genre/' + s);
    }
    function topRoute(req, res, slug) {
        if (slug && D.TOP_CATS.indexOf(slug) < 0 && !D.REGION_BY_SLUG.has(slug)) return notFound(res);
        return hubRoute(req, res, slug ? '/top/' + slug : '/top');
    }

    // 演员页
    function personRoute(req, res) {
        const site = siteOf(req);
        const pid = parseId(req.params.id);
        if (!pid || !dbOk()) return notFound(res);
        const e = personOf(pid);
        if (!e && !idx && !stGet('fullAt')) return unavailable(res);   // 从来没整理过一轮:还不知道有没有这个人
        const bl = blockSet();
        if (!e || e.gone || bl.has('person:' + pid)) return notFound(res);
        const ck = 'P|' + site + '|' + pid;
        const hit = pageGet(ck);
        if (hit) return send(res, hit);
        let prow = null, rows = [];
        try {
            prow = q('SELECT name, v, at, gone FROM seo_person WHERE pid = ?').get(pid) || null;
            rows = q(`SELECT c.type, c.id, c.ord, c.role, c.name AS cname, s.name, s.year, s.cat, s.poster, s.play, s.t, s.gone, m.regions
                FROM seo_pcast c JOIN seo_title s ON s.type = c.type AND s.id = c.id LEFT JOIN seo_meta m ON m.type = c.type AND m.id = c.id
                WHERE c.pid = ? LIMIT ?`).all(pid, opts.personWorksMax);
        } catch (err) { rows = []; }
        if (prow && prow.gone) return notFound(res);
        const works = rows.filter((r) => Number(r.gone) === 0 && !bl.has(r.type + ':' + r.id) && D.CATS.indexOf(r.cat) >= 0);
        if (works.length < opts.personMin) return notFound(res);
        let v = null;
        try { v = prow && prow.v ? JSON.parse(prow.v) : null; } catch (err) { v = null; }
        if ((!v || now() - (prow.at || 0) > opts.personTtlMs) && tmdbGet) { if (want.size < opts.wantMax) want.add(pid); kickPersons(); }
        const castName = works.map((w) => w.cname).filter(hasHan).sort((a, b) => works.filter((w) => w.cname === b).length - works.filter((w) => w.cname === a).length)[0] || (prow && prow.name) || e.name || '';
        const name = D.personName(v, castName) || castName || ('TMDB ' + pid);
        const cal = hasTable('cal_items');
        works.sort((a, b) => (b.year || 0) - (a.year || 0) || (b.t || 0) - (a.t || 0) || a.ord - b.ord);
        const kinds = [], groups = [];
        for (const c of D.CATS) {
            const ws = works.filter((w) => w.cat === c);
            if (!ws.length) continue;
            kinds.push(D.CAT_LABEL[c]);
            groups.push({ cat: c, n: ws.length, h2: name + (c === 'variety' ? '参加的综艺' : '主演的' + D.CAT_LABEL[c]), items: ws.map((w) => cardOf(w, cal, D.roleText(w.role))) });
        }
        const onlyVariety = kinds.length === 1 && kinds[0] === '综艺';
        const kindTxt = onlyVariety ? '综艺节目' : kinds.slice(0, 2).join('和');
        const verb = onlyVariety ? '参加的' : '主演的';
        const lm = Math.max(e.mt || 0, (prow && prow.at) || 0);
        const alt = [];
        if (v) for (const x of [v.zh, v.name].concat((v.aka || []).filter(hasHan).slice(0, 3))) if (x && x !== name && alt.indexOf(x) < 0 && alt.length < 4) alt.push(x);
        const top3 = works.slice(0, 3).map((w) => '《' + R.clean(w.name) + '》').join('');
        const meta = [];
        if (v && DEPT[v.dept]) meta.push(DEPT[v.dept]);
        if (v && v.birthday) meta.push(+v.birthday.slice(0, 4) + '年' + (+v.birthday.slice(5, 7)) + '月' + (+v.birthday.slice(8, 10)) + '日出生');
        if (v && v.place) meta.push(v.place);
        const sameAs = ['https://www.themoviedb.org/person/' + pid];
        if (v && v.imdb) sameAs.push('https://www.imdb.com/name/' + v.imdb + '/');
        if (v && v.wikidata) sameAs.push('https://www.wikidata.org/wiki/' + v.wikidata);
        const top = ok('/top');
        const body = R.person({
            site, path: '/person/' + pid, name, h1: name, alt, bio: v && v.bio ? v.bio : '', profile: v && v.profile ? v.profile : '', meta, groups, sameAs,
            birthday: v && v.birthday ? v.birthday : '',
            title: name + verb + kindTxt + ' - 作品全集在线观看 | ' + opts.brand,
            // 前三部 + 中文简介(放不下就截断);简介短 / 没有的再写职业 / 生日 / 出生地,再列几部
            desc: F.listDesc(F.descText('免费在线观看' + R.clean(name) + verb + kindTxt + '，共' + works.length + '部：' + top3 + (works.length > 3 ? '等' : '') + '，按年份排列，含剧情简介、演员表和分集。',
                v && v.bio ? v.bio : '', [meta.length ? name + '：' + meta.join('，') + '。' : '']), '作品还有', works.slice(3).map((w) => w.name)),
            intro: name + '在' + opts.brand + '片库里有 ' + works.length + ' 部能在线观看的作品（' + groups.map((g) => D.CAT_LABEL[g.cat] + ' ' + g.n + ' 部').join('、') + '），按年份从新到旧排列，点开可以看剧情简介和分集。' + (lm > 0 ? '资料更新于 ' + cnDate(lm) + '。' : ''),
            rows: top ? [{ label: '榜单', links: [{ label: '热播榜', href: '/top' }] }] : [],
        });
        const x = { status: 200, cc: CC_HUB, body };
        send(res, cur() ? pagePut(ck, x) : x);   // 刚重启、入口页还没排好时出的少一行「热播榜」,不留着
    }

    // ---------- 给 lib/seo 的小工具 ----------
    function sitemapEntries() {
        if (!idx || !dbOk()) return [];
        if (smCache && smCache.idx === idx) return smCache.list;
        const out = [];
        const put = (loc, t) => out.push(t > 0 ? { loc, lastmod: iso(t) } : { loc });
        // 顺序:总榜 → 分类榜 → 地区榜 → 地区入口 → 类型入口 → 年份入口(同一类按定义表的顺序)
        const rank = (r) => (r.kind === 'top' ? (r.path === '/top' ? 0 : r.def ? 2 : 1) : r.kind === 'region' ? 3 : r.kind === 'genre' ? 4 : 5);
        [...idx.hubs.values()].filter((r) => r.indexable).sort((a, b) => rank(a) - rank(b)).forEach((r) => put(r.path, r.maxT));
        const bl = blockSet();
        const ps = [...idx.persons.entries()].filter(([pid, e]) => !e.gone && !bl.has('person:' + pid)).sort((a, b) => b[1].n - a[1].n || a[0] - b[0]).slice(0, opts.personsSitemapMax);
        for (const [pid, e] of ps) put('/person/' + pid, Math.max(e.mt || 0, e.at || 0));
        smCache = { idx, list: out, byLoc: new Map(out.map((x) => [x.loc, x])) };
        return out;
    }
    // 新够格、还没通知过搜索引擎的演员页 → 路径,最多 max 个,拿走就从名单里删。剩下的下次再拿(名单在库里,重启不丢)
    function takeNewPersons(max) {
        if (!idx || building || !dbOk()) return [];
        const out = [], done = [], bl = blockSet();
        for (const r of q('SELECT pid FROM seo_person_new ORDER BY pid LIMIT 2000').all()) {
            if (out.length >= max) break;
            const e = idx.persons.get(r.pid);
            if (!e) continue;   // 这一轮索引里没有(作品又不够 3 部了 / 上一轮重算没做完):先留着
            done.push(r.pid);
            if (!e.gone && !bl.has('person:' + r.pid)) out.push('/person/' + r.pid);
        }
        if (done.length) ready.transaction(() => { for (const pid of done) q('DELETE FROM seo_person_new WHERE pid = ?').run(pid); })();
        return out;
    }
    // 热播分最高的 coreMax 部 → [{type, id}],高的在前;还没整理好 → []
    function coreTitles() { const x = cur(); return x ? Array.from(x.core, unpack) : []; }
    function linksForTitle(x) {
        const out = { regions: [], years: [], genres: [], cast: [] };
        const type = x && x.type, id = Number(x && x.id);
        if (!cur() || (type !== 'tv' && type !== 'movie') || !(id > 0) || !dbOk()) return out;
        let m = null;
        try { m = q('SELECT cat, year, regions, gids, actors FROM seo_meta WHERE type = ? AND id = ?').get(type, id) || null; } catch (e) { m = null; }
        if (!m) return out;
        const rs = D.parseList(m.regions);
        const rm = D.regionMask(type, m.cat, rs);
        D.REGION_HUBS.forEach((h, b) => {
            if (!((rm >>> b) & 1)) return;
            const cc = rs.find((c) => h.cc.indexOf(c) >= 0);
            const r = ok('/list/' + h.slug);
            if (r) out.regions.push({ label: h.name, text: D.AREA[cc] || h.name, href: r.path });
            const y = m.year > 0 ? ok('/list/' + m.year + '-' + h.slug) : null;
            if (y) out.years.push({ label: m.year + '年' + h.name, text: String(m.year), href: y.path });
        });
        const gm = D.genreMask(type, m.cat, m.gids);
        const gids = D.parseList(m.gids).map(Number);
        D.GENRE_HUBS.forEach((h, b) => {
            if (!((gm >>> b) & 1)) return;
            const r = ok('/genre/' + h.slug);
            // match = 这部自己的、让它进这个入口的中文类型名(落地页信息行印的就是这些字,拿来对上再加链接)
            if (r) out.genres.push({ label: h.name, text: h.short, href: r.path, match: D.genreNames(gids.filter((x) => h.ids.indexOf(x) >= 0)) });
        });
        const bl = blockSet();
        let acts = [];
        try { acts = JSON.parse(m.actors || '[]'); } catch (e) { acts = []; }
        for (const a of Array.isArray(acts) ? acts : []) {
            const pid = Number(a && a[0]);
            const e = personOf(pid);
            if (e && !e.gone && !bl.has('person:' + pid)) out.cast.push({ id: pid, name: String(a[1] || ''), href: '/person/' + pid });
        }
        return out;
    }
    function navLinks() {
        if (!cur()) return [];
        const out = [];
        const t = ok('/top');
        if (t) out.push({ label: '热播榜', href: '/top' });
        for (const s of D.NAV_ORDER) { const r = ok('/list/' + s); if (r) out.push({ label: r.def.name, href: r.path }); }
        return out;
    }

    // ---------- 注册路由 / 定时 ----------
    const wrap = (fn) => (req, res) => {
        Promise.resolve().then(() => fn(req, res)).catch((e) => {
            log('入口页出错:', e && e.message ? e.message : e);
            if (!res.headersSent) { try { unavailable(res); } catch (e2) { /* ignore */ } }
        });
    };
    function install(app) {
        app.get('/list/:slug', wrap(listRoute));
        app.get('/genre/:slug', wrap(genreRoute));
        app.get('/top', wrap((req, res) => topRoute(req, res, '')));
        app.get('/top/:slug', wrap((req, res) => topRoute(req, res, String(req.params.slug || ''))));
        app.get('/person/:id', wrap(personRoute));
    }
    async function tick() { const r = await rebuild(false); await personRun(); return r; }
    function start() {
        if (timer || stopped) return;
        warmUp();
        first = setTimeout(() => { tick(); }, opts.firstDelayMs);
        if (first.unref) first.unref();
        timer = setInterval(() => { rebuild(false); }, opts.everyMs);
        if (timer.unref) timer.unref();
        ptimer = setInterval(() => { personRun(); }, opts.personEveryMs);
        if (ptimer.unref) ptimer.unref();
    }
    function stop() {
        stopped = true;
        clearTimeout(first); clearInterval(timer); clearInterval(ptimer); clearTimeout(pkick);
        timer = null; ptimer = null; pkick = null;
    }
    // 下架 / 恢复之后叫一下:名单和页面缓存马上换(列表下一轮重算才变,这期间卡片现读时跳过下架的)
    function invalidate() { blocks = { at: 0, set: new Set() }; pages.clear(); smCache = null; }
    function status() {
        const out = { enabled: !!dbOk(), ready: !!idx, warm: !!warm, building, personBusy: pbusy, tmdb: !!tmdbGet, lastBuild: lastBuild ? Object.assign({}, lastBuild, { at: iso(lastBuild.at) }) : null };
        if (!out.enabled) return out;
        const day = cnDay(now());
        out.budget = { day, used: pb.day === day ? pb.n : (() => { try { const j = JSON.parse(stGet('pbudget') || '{}'); return j.day === day ? Number(j.n) || 0 : 0; } catch (e) { return 0; } })(), max: opts.personDaily };
        if (!idx) return out;
        let hubsIndexable = 0;
        for (const r of idx.hubs.values()) if (r.indexable) hubsIndexable++;
        let fetched = 0, persons = 0;
        for (const e of idx.persons.values()) { if (!e.gone) persons++; if (e.has) fetched++; }
        Object.assign(out, { meta: idx.metaN, titles: idx.titles, hubs: idx.hubs.size, hubsIndexable, persons, personsFetched: fetched, personsQueued: want.size });
        try { out.castIds = !!q("SELECT 1 AS x FROM seo_meta WHERE actors != '[]' LIMIT 1").get(); } catch (e) { out.castIds = false; }
        return out;
    }

    return { install, warmUp, sitemapEntries, takeNewPersons, coreTitles, linksForTitle, navLinks, start, stop, tick, rebuild, personRun, invalidate, status, _pages: pages };
}

module.exports = { createHubs, remarkText, DEF };
