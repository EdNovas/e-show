'use strict';
// 🌐 SEO(只做简体中文的 Google 用户):服务器直出的落地页 / 分集页 / 列表页 + 站点地图。
//   旧版 /movie/:id、/tv/:id 是 TMDB 薄页(「立即观看」点了是死链),/sitemap.xml 只有 80 部欧美热门片 → 几乎什么都收录不了。
//   这里改成只给「我们的资源站真能播」的片子出页面:
//
// 片库(后台预计算,存 cache.db 里 seo_ 开头的表):
//   · 候选片名:追剧日历的 cal_items(资源站最近 9 周更新过的,带年份)+ 片名索引 ti_titles(每天扫一遍,不论多老 ——
//     《陈情令》这种播完好几年的热门老剧资源站一直有;电视剧 / 电影 / 动漫 / 综艺,伦理 / 体育 / 短剧 / 纪录片不要;
//     几个站都有的排前面、再按最近更新,留前 12 万个)+ 追剧日历 TMDB 排期 cal_sched(自带 TMDB id,不用再搜)。追剧日历的永远先认
//   · 片名 → TMDB 用 /search/multi + 严格匹配(见 ./match.js):归一化后同名、知道年份就差 ≤ 1 年;同名多部只留最像的一部,
//     分不清的不认。每天最多 12000 次、每秒最多 2 次、每轮(5 分钟)最多 60 次(另外还受 server.js 全进程 TMDB 令牌桶管);
//     认过的不再搜(没认出来的 30 天后资源站又更新了才重试)
//     资源站片名先按 splitName 切(和以前一样),认不出再按 splitWide 多切一层尾巴(片名尾年份 / 不带括号的「粤语」/ 4K / 剧场版 / 尾数字季);
//     还是同名分不清 / 名字对不上、又不知道年份的(片名索引没有年份):按片名索引里的 vod_id 取一次资源站详情看 vod_year / vod_area
//     (?ac=detail&ids=,一次一个、间隔 ≥ resGapMs、每轮最多 resPerTick 次;结果记在 seo_cand.ry / rarea,不再取第二次)。
//     有了年份:同名几部按年份(+ 产地)挑;名字对不上的,年份对得上的前 aliasMax 部看 TMDB 别名 / 中文译名里有没有这个名字。
//     动态漫画不搜(TMDB 本来就没有)
//   · 后台排不到的(片库里还没有的 id)访问时现查,见下面「现查」
//   · 资源站只按上面那样取单部详情(不做搜索扇出)、绝不拉 m3u8
//   · TMDB 详情 / 演职员 / 每一季存 seo_tmdb(详情 2 天、在播的季 1 天、播完的季 3 天;过期的最多再用 30 天,后台刷新)+ 内存 LRU:
//     一次页面访问冷的时候最多 1 次 TMDB 请求(片库里没有、现查的最多 2 次:详情 + 搜同名),热的时候 0 次
//
// 页面(所有 UA 同一份 HTML,不跳转;canonical 用 getSiteUrl(req),线上 SITE_URL=https://ednovas.video):
//   /movie/:id、/tv/:id               落地页(片库里没有 → 现查;TMDB 连不上 / 额度用完 → 503 + Retry-After)
//     现查:TMDB 详情(和页面访问同一份额度,另有每分钟 / 每天的小份额,爬虫刷不完页面的额度)→ 中文名 / 原名归一化后
//       在片库候选 seo_cand、追剧日历 cal_items 里按前缀找,都没有再分段翻片名索引 ti_titles;资源站片名按 match.js 的规则拆掉
//       语言 / 季号尾巴后必须和它完全相等;资源站写了年份的按年份认,没写年份的按资源站分类能对上的类型里同名只能有这一部
//       (要搜 TMDB 才知道有几部同名:后台搜过的直接用,没搜过现搜一次)。认出来 → 和后台认片一样写进 seo_cand(src = 'ondemand')
//       + seo_title,下一次重算站点地图就带上;认不出 → 真 404,记进 seo_miss 一天(再来不花 TMDB 次数、不翻索引)
//     片库里的片子 TMDB 额度用完 / 连不上:不回 503,用片库里有的(名字 / 年份 / 海报 / 播放名)出一个轻量页,后台补详情
//   /tv/:id/season/:n                 季页(只有好几季、这一季有片源对上的剧才有;没有自己的简介、有简介的集不到 3 集 → noindex、不进站点地图、别的页面不链它,落地页上改放这一季的播放键;综艺没有季页 → 301 到落地页)
//   /tv/:id/:season/:ep               分集页(只有 TMDB 有中文分集简介、已播出、这一季有片源对上的集才有,否则 404)
//   /today、/category/(tv|movie|anime|variety)?page=N    今日更新 / 分类列表
//   /list/…、/genre/…、/top、/top/…、/person/:id   入口页 / 热播榜 / 演员页(见 ./hubs,自己每天重算一次;加载不了就只是没有这些页)
//     落地页信息行的年份 / 地区 / 类型、演员表里的名字链到能被收录的入口 / 演员页,面包屑多一级「国产剧」这种地区入口(季页 / 分集页也是);
//     首页目录 / 页脚带「热播榜」和主要的地区入口
//   /sitemap.xml(索引,robots.txt 里写的这份)→ 片库 ≤ coreMax 部时就是下面的全部;多了只报精选:/sitemaps/hubs.xml、lists-N.xml(入口页)、
//     core.xml(热播分最高的 coreMax 部)—— 新站一次报 20 万个网址,谷歌全记成「已发现、未编入索引」几乎不抓(2026-12-21 线上)
//   /sitemap-all.xml(索引,全部)→ /sitemaps/hubs.xml、titles-N.xml(带海报 image:loc)、seasons-N.xml、episodes-N.xml、lists-N.xml、persons-N.xml(演员页):
//     哪儿都不链它,给必应站长平台这类手动提交
//     (每个 ≤ 45000 条;lastmod = 页面内容真变了的时刻(seo_title.mt / seo_season.mt;入口 / 演员页 = 列表里最近一次更新),最多 1 小时重算一次,片库变了 15 分钟后就重算)
//   下架(seo.block):落地页 / 季页 / 分集页回 410,站点地图 / 列表页 / 入口页 / 首页 / 页脚 / canonical 里都没有它,现查也不会再认回来
//
// createSeo({ db, tmdbGet, getSiteUrl, escapeHtml, updateCalendar, titleIndex, log, now?, opts?, hubsOpts? })
//   db             () → better-sqlite3 连接或 null(cache.db;追剧日历的表也在这个库里)
//   tmdbGet        async (path, params) → TMDB JSON(没配 TMDB_API_KEY 时传 null)
//   getSiteUrl     (req) → 'https://站点'
//   updateCalendar 追剧日历实例或 null(null = 不读 cal_ 表)
//   titleIndex     片名索引实例或 null(用它的 _db() 只读:每天扫一遍 ti_titles;现查时按主键分段、按片名前缀查)
//   resGet         async (url, timeoutMs) → 响应体(字符串或已解析对象),直连资源站取单部详情用(不传 = 不取,同名分不清的照旧不认)
//   hubsOpts       传给 ./hubs 的 opts(测试用)
// → { install(app), canonicalForPlaySync(name, siteUrl?), footerHtml(siteUrl), homeHtml(siteUrl), onUrls(fn),
//     block({type, id, reason}), unblock({type, id}), blocked(), start(), stop(), tick(), status(), hubs }
//   homeHtml       首页 SPA 下面那一块可抓取的目录(真 H1 + 四个分类各 30 部最近更新的片子 + 列表页 / 热播榜 / 地区入口链接),10 分钟一换;没有 → ''
//   onUrls(fn)     落地页 / 季页 / 分集页新出现或内容真变了(新认出一部、更新到第几集变了、多了分集页、下架 / 恢复)、
//                  入口页 / 演员页新变成能被收录的时候 fn(绝对地址数组,SITE_URL 主机):攒一分钟一批、去重、每次最多 2000 个
//   hubs           ./hubs 的实例(加载失败 = null):status() 里也有一份 hubs
//
// 没有 sqlite(Vercel)或片库还是空的:落地页退回「任意 TMDB id 都出页」(和旧版一样能打开),播放按钮用 TMDB 片名;
//   片库里有了第一部之后只认片库里的 + 现查认得出来的。没有 TMDB 也没有片库 → 落地页 404。
const { norm, hasHan, splitName, splitWide, areaCc, wantTypes, yearFits, MOTION_RE, pickMatch, catFor, catOfType, yearOf, NSFW_RE, CATS } = require('./match');
const { seriesFor } = require('./series');
const { createRenderer, HUB_ORDER } = require('./render');
const F = require('./facts');

const DEF = Object.freeze({
    brand: 'E视界',
    tickMs: 5 * 60e3, firstDelayMs: 3 * 60e3,
    // TMDB:后台每天最多 dailyBudget 次、两次之间 ≥ gapMs(≤ 2 次/秒)、每轮最多 perTick 次;页面现查另算(每分钟 / 每天 / 同时几个)
    dailyBudget: 12000, perTick: 60, gapMs: 550, fgPerMin: 60, fgConcurrent: 4, fgDaily: 6000,
    // 片库里没有的 id 现查:算在页面额度里,另外自己最多每分钟 odPerMin / 每天 odDaily 次(给片库里的页面留够);
    //   认不出的记 missTtlMs(表里最多 missMax 条);翻片名索引每段约 odWindow 行(段的边界 odEdgesMs 重算一次)、同时最多 odScanMax 个
    odPerMin: 30, odDaily: 4000, missTtlMs: 86400e3, missMax: 100000, odWindow: 50000, odEdgesMs: 3600e3, odScanMax: 2, odNameMax: 500, odNameMs: 3600e3,
    detailTtlMs: 2 * 86400e3, seasonTtlMs: 86400e3, seasonDoneTtlMs: 3 * 86400e3, goneTtlMs: 7 * 86400e3, staleMaxMs: 30 * 86400e3,
    // 片名索引:每天扫一遍(每块 2000 行,块间让路),不看多老(tiMaxAgeMs > 0 才只要这么近更新过的),
    //   留前 tiKeep 个(几个站都有的排前面,同样多再按最近更新)
    tiEveryMs: 24 * 3600e3, tiChunk: 2000, tiGapMs: 15, tiMaxAgeMs: 0, tiKeep: 120000, upsertChunk: 200,
    retryErrMs: 6 * 3600e3, retryNoneMs: 30 * 86400e3, searchTtlMs: 20 * 86400e3, prefetchTop: 300,
    // 资源站单部详情(看年份 / 地区):两次之间 ≥ resGapMs、每轮最多 resPerTick 次;名字对不上时最多看几部的 TMDB 别名
    resGapMs: 800, resPerTick: 40, resTimeoutMs: 10000, aliasMax: 3,
    // coreMax:片库比这多时 /sitemap.xml 只报热播分最高的这么多部(谷歌收录上来了再往上调);全部的那份大站 sitemapAllEveryMs 才重算一次(要一秒多)
    sitemapEveryMs: 3600e3, sitemapAllEveryMs: 6 * 3600e3, coreMax: 1000, sitemapMax: 45000, titlesMax: 200000, episodesMax: 100000,
    smapChunk: 1000, smapGapMs: 5,   // 算站点地图时每段读几行、段间歇多久
    pageSize: 48, maxPages: 100, todayMax: 100,
    footerMs: 10 * 60e3, footerTitles: 20, htmlCacheMs: 10 * 60e3, htmlCacheMax: 300, lruMax: 300, lruBytes: 24e6, xmlCacheBytes: 16e6,
    canonPosMs: 3600e3, canonNegMs: 10 * 60e3, canonMax: 5000,
    // 首页目录:每个分类 homePerCat 部(20~40),homeMs 一换;相关推荐 relatedMin ~ relatedMax 部
    homeMs: 10 * 60e3, homePerCat: 30, relatedMin: 12, relatedMax: 15,
    // onUrls:攒 urlsDelayMs 一批、每次最多 urlsBatch 个、最多攒 urlsPendMax 个(没人听的时候也不会无限涨)
    urlsDelayMs: 60e3, urlsBatch: 2000, urlsPendMax: 20000,
    // 入口页 / 演员页新变成能被收录的:每轮(5 分钟)最多通知这么多个。演员页剩下的下一轮接着给(hubs 记在库里,重启不丢):
    //   一天最多 2880 个,别把 IndexNow 每天 1 万条的额度都占了 —— 落地页的「更新至第N集」更要紧
    hubUrlsMax: 500, hubPersonUrlsMax: 10,
    // 片库里详情缓存快过期(refreshAgeMs)的按主键轮着刷(每轮最多看 refreshScan 部),免得 30 天后被清掉、页面只能出轻量版
    refreshAgeMs: 20 * 86400e3, refreshScan: 300, smapDirtyMs: 15 * 60e3,
    // 清放太久的 TMDB 缓存:每段翻 trimScan 条(只翻小索引)、每批删 trimBatch 条、批间至少歇 trimGapMs(删得慢就歇得更久)
    trimScan: 2000, trimBatch: 20, trimGapMs: 50,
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
    ns     INTEGER NOT NULL DEFAULT 0,
    lines  INTEGER NOT NULL DEFAULT 0,
    area   TEXT NOT NULL DEFAULT '',
    g      TEXT NOT NULL DEFAULT '',
    mh     TEXT NOT NULL DEFAULT '',
    mt     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (type, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS seo_title_cat ON seo_title (cat, gone, t);
CREATE INDEX IF NOT EXISTS seo_title_t ON seo_title (gone, t);
CREATE INDEX IF NOT EXISTS seo_title_nk ON seo_title (nk);
CREATE TABLE IF NOT EXISTS seo_tmdb (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS seo_ep (id INTEGER NOT NULL, season INTEGER NOT NULL, ep INTEGER NOT NULL, t INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (id, season, ep)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS seo_ep_t ON seo_ep (t);
CREATE TABLE IF NOT EXISTS seo_state (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS seo_miss (k TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS seo_miss_at ON seo_miss (at);
CREATE TABLE IF NOT EXISTS seo_season (id INTEGER NOT NULL, season INTEGER NOT NULL, ok INTEGER NOT NULL DEFAULT 0, mh TEXT NOT NULL DEFAULT '',
    mt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (id, season)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS seo_block (type TEXT NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (type, id)) WITHOUT ROWID;`;
// seo_title 后来加的列(老库没有,启动时补):ns 几季 / lines 几个资源站 / area 第一个产地 / g 类型 id / mh 页面内容指纹 / mt 内容真变了的时刻
//   gone:0 正常、1 TMDB 说没这部(404)、2 下架(410,见 seo_block)
const TMDB_KA = 'seo_tmdb_ka';   // seo_tmdb (k, at) 小索引(hubs.js 也用)
const TITLE_COLS = [['ns', 'INTEGER NOT NULL DEFAULT 0'], ['lines', 'INTEGER NOT NULL DEFAULT 0'], ['area', "TEXT NOT NULL DEFAULT ''"], ['g', "TEXT NOT NULL DEFAULT ''"],
    ['mh', "TEXT NOT NULL DEFAULT ''"], ['mt', 'INTEGER NOT NULL DEFAULT 0']];
// seo_cand 后加的列:rref = 片名索引里最近更新的那条「站\tvod_id」;ry = 资源站详情里的年份(0 没取过、-1 取过没有);rarea = 资源站地区
const CAND_COLS = [['rref', "TEXT NOT NULL DEFAULT ''"], ['ry', 'INTEGER NOT NULL DEFAULT 0'], ['rarea', "TEXT NOT NULL DEFAULT ''"]];

const DONE_RE = /全\s*\d+\s*[集话話期]|\d+\s*[集话話期]\s*全|完结|大结局|已完/;
const AREA = F.AREA;
const TODAY_CATS = [['tv', '电视剧'], ['anime', '动漫'], ['variety', '综艺'], ['movie', '电影'], ['doc', '纪录片']];
// CDN 上最多放 1 小时(放一天的话「更新至第N集」会晚一天);轻量页(TMDB 暂时拿不到详情)只放 5 分钟
const CC_PAGE = 'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400';
const CC_LITE = 'public, max-age=300';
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
// 404 页「站内搜」用的词:去掉副标题(「：」后面)和续集号(尾巴上的 2~9 / II / III / IV / 第N部),好搜到同系列 / 别的版本;
//   「零女特警2」→ 零女特警、「复仇者联盟4：终局之战」→ 复仇者联盟。剩下不到 2 个汉字就退一步,最后用全名(「门2：东京日记」照原样)
const hanCount = (s) => (String(s || '').match(/\p{Script=Han}/gu) || []).length;
function searchKw(name) {
    const full = String(name || '').replace(/\s+/g, ' ').trim();
    const head = full.replace(/\s*[:：].*$/, '').trim();
    const base = head.replace(/(\p{Script=Han})\s*(?:[2-9]|II|III|IV|第[0-9一二三四五六七八九十]+部)$/u, '$1').trim();
    for (const s of [base, head]) if (hanCount(s) >= 2) return s;
    return full;
}

function trimDetail(type, d) {
    const credits = d.credits || {};
    const ext = d.external_ids || {};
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
        // 演员带 TMDB 人物 id(入口页模块按它出演员页;老缓存没有 id,刷新详情后补上)
        cast: (Array.isArray(credits.cast) ? credits.cast : []).filter((c) => c && c.name).slice(0, 12)
            .map((c) => ({ id: Number.isInteger(Number(c.id)) && Number(c.id) > 0 ? Number(c.id) : 0, name: str(c.name, 60), role: str(c.character, 40) })),
        directors: dirs.filter(Boolean).slice(0, 4),
        recs: (d.recommendations && Array.isArray(d.recommendations.results) ? d.recommendations.results : []).filter((r) => r && Number(r.id) > 0).slice(0, 20)
            .map((r) => ({ type: r.media_type === 'movie' ? 'movie' : r.media_type === 'tv' ? 'tv' : type, id: Number(r.id) })),
        status: str(d.status, 40), last: ep(d.last_episode_to_air), next: ep(d.next_episode_to_air),
        alt: altList(type, d), imdb: /^tt\d{5,10}$/.test(String(ext.imdb_id || '')) ? ext.imdb_id : '',
        wikidata: /^Q\d{1,12}$/.test(String(ext.wikidata_id || '')) ? ext.wikidata_id : '', lang: /^[a-z]{2}$/.test(String(d.original_language || '')) ? d.original_language : '',
        // TMDB 热度 / 评分(只给热播榜排序用,页面上不显示评分)
        pop: Math.round((Number(d.popularity) || 0) * 1000) / 1000, vote: Number(d.vote_average) || 0, votes: Math.round(Number(d.vote_count) || 0),
        adult: d.adult === true ? 1 : undefined,   // 只有成人条目才存这个字段(现查时不认)
    };
}
// 又名的原料(和详情一起拿的 translations / alternative_titles,不多花 TMDB 次数):原名 → 中文译名(大陆 / 新加坡 / 台湾 / 香港)→ 英文名 → 别名
//   去重 / 和片名相同的去掉在页面上做(facts.altNames);繁体原样留着
function altList(type, d) {
    const key = type === 'movie' ? 'title' : 'name';
    const tr = d.translations && Array.isArray(d.translations.translations) ? d.translations.translations : [];
    const trName = (lang, cc) => { const x = tr.find((t) => t && t.iso_639_1 === lang && t.iso_3166_1 === cc && t.data); return x ? str(x.data[key], 80).trim() : ''; };
    const at = d.alternative_titles || {};
    const alts = (Array.isArray(at.results) ? at.results : Array.isArray(at.titles) ? at.titles : []).filter((x) => x && x.title);
    const altOf = (ccs) => alts.filter((x) => ccs.indexOf(x.iso_3166_1) >= 0).map((x) => str(x.title, 80).trim());
    const list = [str(d.original_name || d.original_title, 120).trim(), trName('zh', 'CN'), trName('zh', 'SG'), trName('zh', 'TW'), trName('zh', 'HK'),
        trName('en', 'US') || trName('en', 'GB'), ...altOf(['CN', 'SG', 'TW', 'HK']), ...altOf(['US', 'GB'])];
    const out = [];
    for (const s of list) if (s && out.indexOf(s) < 0 && !NSFW_RE.test(s)) out.push(s);
    return out.slice(0, 12);
}
function trimSeason(d, s) {
    return {
        n: s, name: str(d && d.name, 60).trim(), overview: str(d && d.overview, 1000).trim(), air: dateOk(d && d.air_date), poster: posterOk(d && d.poster_path),
        eps: (d && Array.isArray(d.episodes) ? d.episodes : []).filter((e) => e && Number(e.episode_number) >= 1).slice(0, 3000).map((e) => ({
            e: Number(e.episode_number), name: str(e.name, 80).trim(), overview: str(e.overview, 600).trim(), air: dateOk(e.air_date), runtime: Number(e.runtime) || 0,
            still: posterOk(e.still_path) || undefined,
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
    const resGet = typeof o.resGet === 'function' ? o.resGet : null;
    let resLast = 0, resLeft = 0;                // 资源站单部详情:上一次的时刻 / 这一轮还能取几次
    const updateCalendar = o.updateCalendar || null;   // 只用来判断追剧日历开没开;数据直接读同库的 cal_items / cal_sched
    const R = createRenderer({ esc, brand: opts.brand });
    // 入口页 / 热播榜 / 演员页(./hubs,同一个库、只读这里的表):加载 / 创建失败就当没有(落地页 / 站点地图照常,只是少了这些链接)
    let hubs = null;
    try {
        hubs = require('./hubs').createHubs({ db: getDbFn, tmdbGet, getSiteUrl, escapeHtml: esc, now, log: (...a) => log('[入口页]', ...a), opts: Object.assign({ brand: opts.brand, coreMax: opts.coreMax }, o.hubsOpts || {}) });
    } catch (e) { hubs = null; log('入口页模块加载失败:', e && e.message); }
    // 调 hubs 的方法:没有 / 抛错 → dflt(入口页出问题不能拖垮落地页)
    const hub = (fn, dflt) => { if (!hubs) return dflt; try { const v = fn(hubs); return v == null ? dflt : v; } catch (e) { return dflt; } };
    const hubLinks = (type, id) => hub((h) => h.linksForTitle({ type, id }), null);
    // 面包屑里那一级地区入口(「国产剧」);没有能被收录的 → null
    const regionCrumb = (L) => (L && Array.isArray(L.regions) && L.regions[0] && L.regions[0].href ? { name: L.regions[0].label, href: L.regions[0].href } : null);

    let ready = null, stmts = new Map(), tables = { at: 0, set: new Set() }, catalog = { at: 0, ok: false };
    let timer = null, first = null, running = false, stopped = false, lastClean = 0;
    const lru = new Map();                       // TMDB 详情 / 季:k → {v, at, sz}
    let lruBytes = 0;
    const pages = new Map();                     // 渲染好的页面:k → {status, body, cc, at}
    const inflight = new Map();
    const canon = new Map();                     // nk → {p, at}
    const foot = new Map(), homeC = new Map();
    let smapGen = 0;                             // 站点地图的缓存作废过几次(见 smapGet)
    const urlFns = [], urlPend = new Set();     // onUrls 的听众 / 攒着还没发的路径
    let urlTimer = null;
    const blockMem = new Map();                  // 'type:id' → 下架记录(有 sqlite 时是 seo_block 的缓存,没有时只在内存里)
    let blockDb = null;
    const wantSeason = new Set(), wantDetail = new Set();
    let budget = { day: '', bg: 0, fg: 0, od: 0 };
    let fgActive = 0, fgWin = { at: 0, n: 0 }, odWin = { at: 0, n: 0 }, bgLast = 0, bgChain = Promise.resolve();
    let tiEdge = null, tiActive = 0, missN = 0;
    const tiMemo = new Map();                    // 现查翻过的片名 → 片名索引里的行(odNameMs)
    const catMemo = new Map();                   // 资源站分类名 → tv / movie / anime / variety(只有几百种,别每行都跑一遍正则)
    const catOfT = (tn) => { const k = String(tn || ''); if (!catMemo.has(k)) { if (catMemo.size > 5000) catMemo.clear(); catMemo.set(k, catOfType(k)); } return catMemo.get(k); };

    const E = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };

    // ---------- 数据库 ----------
    function dbOk() {
        let db = null;
        try { db = getDbFn(); } catch (e) { db = null; }   // server.js 里 REQ_DB_OK 有 TDZ:启动早期调到会抛,当作没库
        if (!db) return null;
        if (ready !== db) {
            try {
                db.exec(SCHEMA);
                const have = new Set(db.prepare('PRAGMA table_info(seo_title)').all().map((c) => c.name));
                for (const [c, def] of TITLE_COLS) if (!have.has(c)) db.exec('ALTER TABLE seo_title ADD COLUMN ' + c + ' ' + def);
                const haveC = new Set(db.prepare('PRAGMA table_info(seo_cand)').all().map((c) => c.name));
                for (const [c, def] of CAND_COLS) if (!haveC.has(c)) db.exec('ALTER TABLE seo_cand ADD COLUMN ' + c + ' ' + def);
                db.exec('CREATE INDEX IF NOT EXISTS seo_title_area ON seo_title (cat, area, gone, t)');
            } catch (e) { log('建表失败:', e.message); return null; }
            // seo_tmdb 的 at 排在几 KB 的 v 后面:光看「哪条多久没刷新」就得把整张表(几百 MB)读一遍 → 另放一个只有 键 + 时刻 的小索引
            try { db.exec('CREATE INDEX IF NOT EXISTS ' + TMDB_KA + ' ON seo_tmdb (k, at)'); } catch (e) { log('建 seo_tmdb 小索引失败:', e.message); }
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
            budget = { day, bg: 0, fg: 0, od: 0 };
            if (dbOk()) { try { const j = JSON.parse(stGet('budget') || '{}'); if (j.day === day) budget = { day, bg: +j.bg || 0, fg: +j.fg || 0, od: +j.od || 0 }; } catch (e) { /* 重新记 */ } }
        }
        if (budget[kind] >= (kind === 'bg' ? opts.dailyBudget : kind === 'od' ? opts.odDaily : opts.fgDaily)) return false;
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
    function odRateOk() {
        const t = now();
        if (t - odWin.at >= 60e3 || t < odWin.at) odWin = { at: t, n: 0 };
        if (odWin.n >= opts.odPerMin) return false;
        odWin.n++;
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
    // kind: 'fg' 页面现查(不排队,超了就算忙)/ 'od' 片库里没有的 id 现查(算在页面额度里,另有自己的小份额)/ 'bg' 后台(排队 + 每天额度)
    async function tmdbCall(kind, p, params) {
        if (!tmdbGet) throw E('notmdb');
        if (kind === 'bg') {
            await bgSlot();
            if (stopped) throw E('budget', 'stopped');
            if (!budgetTake('bg')) throw E('budget');
        } else {
            if (fgActive >= opts.fgConcurrent || !fgRateOk() || (kind === 'od' && (!odRateOk() || !budgetTake('od'))) || !budgetTake('fg')) throw E('busy');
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
        } finally { if (kind !== 'bg') fgActive--; }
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
        if (c && kind !== 'bg' && usable(c) && !(c.v && c.v.gone)) { queueDetail(type, id); return c.v; }   // 过期的先用着,后台刷新
        return once(k, async () => {
            try {
                const d = await tmdbCall(kind, '/' + type + '/' + id, { language: 'zh-CN', append_to_response: 'credits,recommendations,alternative_titles,translations,external_ids' });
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
        try { if (q('UPDATE seo_title SET gone = ? WHERE type = ? AND id = ? AND gone NOT IN (?, 2)').run(g, type, id, g).changes) emitUrl('/' + type + '/' + id); } catch (e) { /* ignore */ }
    }
    // ---------- 下架(seo_block):410、哪儿都不列、现查不认回来 ----------
    function blockMap() {
        const db = dbOk();
        if (db && blockDb !== db) {
            try {
                const m = new Map();
                for (const r of q('SELECT type, id, name, reason, at FROM seo_block').all()) m.set(r.type + ':' + r.id, r);
                for (const [k, v] of blockMem) if (!m.has(k)) { m.set(k, v); try { q('INSERT OR REPLACE INTO seo_block (type, id, name, reason, at) VALUES (?, ?, ?, ?, ?)').run(v.type, v.id, v.name, v.reason, v.at); } catch (e) { /* ignore */ } }
                blockMem.clear();
                for (const [k, v] of m) blockMem.set(k, v);
                blockDb = db;
            } catch (e) { /* 读不了就只用内存里的 */ }
        }
        return blockMem;
    }
    const isBlocked = (type, id) => blockMap().has(type + ':' + id);
    // 这一部所有页面的路径(落地页 + 季页 + 分集页):下架 / 恢复时一起通知
    function pathsOf(type, id) {
        const out = ['/' + type + '/' + id];
        if (type !== 'tv' || !dbOk()) return out;
        try {
            for (const r of q('SELECT season FROM seo_season WHERE id = ? AND ok = 1').all(id)) out.push('/tv/' + id + '/season/' + r.season);
            for (const r of q('SELECT season, ep FROM seo_ep WHERE id = ? LIMIT 3000').all(id)) out.push('/tv/' + id + '/' + r.season + '/' + r.ep);
        } catch (e) { /* ignore */ }
        return out;
    }
    function blockArgs(x) {
        const type = x && (x.type === 'tv' || x.type === 'movie') ? x.type : '';
        const id = x && Number.isInteger(Number(x.id)) && Number(x.id) > 0 && Number(x.id) < 1e9 ? Number(x.id) : 0;
        return type && id ? { type, id } : null;
    }
    function block(x) {
        const a = blockArgs(x);
        if (!a) return { ok: false, error: 'bad type / id' };
        const r = titleRow(a.type, a.id);
        const dc = peek(dKey(a.type, a.id));
        const name = (r && r.name) || (dc && dc.v && !dc.v.gone ? displayName(dc.v, '') : '') || '';
        const rec = { type: a.type, id: a.id, name: str(name, 120), reason: str(x.reason, 300).trim(), at: now() };
        blockMap().set(a.type + ':' + a.id, rec);
        if (dbOk()) {
            try {
                q('INSERT OR REPLACE INTO seo_block (type, id, name, reason, at) VALUES (?, ?, ?, ?, ?)').run(rec.type, rec.id, rec.name, rec.reason, rec.at);
                q('UPDATE seo_title SET gone = 2 WHERE type = ? AND id = ?').run(a.type, a.id);
            } catch (e) { log('下架写库失败:', e.message); }
        }
        for (const p of pathsOf(a.type, a.id)) emitUrl(p);
        clearOut();
        log(`下架 ${a.type}/${a.id} ${rec.name}`);
        return { ok: true };
    }
    function unblock(x) {
        const a = blockArgs(x);
        if (!a) return { ok: false, error: 'bad type / id' };
        blockMap().delete(a.type + ':' + a.id);
        if (dbOk()) {
            try {
                q('DELETE FROM seo_block WHERE type = ? AND id = ?').run(a.type, a.id);
                q('UPDATE seo_title SET gone = 0, mt = ? WHERE type = ? AND id = ? AND gone = 2').run(now(), a.type, a.id);
            } catch (e) { log('恢复写库失败:', e.message); }
        }
        for (const p of pathsOf(a.type, a.id)) emitUrl(p);
        clearOut();
        return { ok: true };
    }
    function blocked() {
        return [...blockMap().values()].sort((a, b) => b.at - a.at).map((r) => ({ type: r.type, id: r.id, name: r.name, reason: r.reason, at: r.at }));
    }
    // 页面 / 页脚 / 首页目录 / 站点地图 / canonical 的缓存全清(下架、恢复之后马上生效);入口页换下架名单、清页面缓存
    function clearOut() { pages.clear(); foot.clear(); homeC.clear(); smapClear(); canon.clear(); hub((h) => h.invalidate(), null); }

    // ---------- onUrls:页面新出现 / 内容真变了 → 攒一批发给听众(IndexNow 之类) ----------
    function emitUrl(p) {
        if (stopped || !p || urlPend.size >= opts.urlsPendMax) return;
        urlPend.add(p);
        armUrls();
    }
    function armUrls() {
        if (urlTimer || !urlFns.length || !urlPend.size || stopped) return;
        urlTimer = setTimeout(flushUrls, opts.urlsDelayMs);
        if (urlTimer.unref) urlTimer.unref();
    }
    function flushUrls() {
        if (urlTimer) { clearTimeout(urlTimer); urlTimer = null; }
        if (!urlFns.length || !urlPend.size) return 0;
        const site = defaultSite();
        const list = [...new Set([...urlPend].map((p) => site + p))];
        urlPend.clear();
        for (let i = 0; i < list.length; i += opts.urlsBatch) {
            const part = list.slice(i, i + opts.urlsBatch);
            for (const fn of urlFns) { try { fn(part.slice()); } catch (e) { log('onUrls 听众出错:', e && e.message); } }
        }
        return list.length;
    }
    function onUrls(fn) {
        if (typeof fn !== 'function') return () => { };
        urlFns.push(fn);
        armUrls();
        return () => { const i = urlFns.indexOf(fn); if (i >= 0) urlFns.splice(i, 1); };
    }
    // 入口页 / 演员页新变成能被收录的 → 也通知(每轮 tick 看一眼)。
    //   入口页:hubs 重算完才是新的一份,和上一份比;第一次看到的整份只记下来不发(它们每天另外交一次,见 hubPaths);
    //   演员页:新够格的排在 seo_person_new 里,每轮拿 hubPersonUrlsMax 个(以前和上一份比,一天只重算一次、一次最多 50 个,多的和重启前后冒出来的都丢了)
    let hubSeen = null, hubList = null;
    function hubsWatch() {
        if (!hubs || stopped) return 0;
        const st = hub((h) => h.status(), null);
        if (!st || !st.ready) return 0;
        // 精选那 coreMax 部补交一次(整个库只做这一回):12 月初片库一天涨几千部,IndexNow 每天 1 万条的额度交不过来,
        //   又赶上重启丢了排队的,说不清哪些没交过;别的老页面照 IndexNow 的规矩不补,靠站点地图
        if (urlFns.length && stGet('inowCore') !== '1') {
            const core = hub((h) => h.coreTitles(), []);
            if (core.length) { stSet('inowCore', '1'); for (const t of core) emitUrl('/' + t.type + '/' + t.id); }
        }
        const people = urlFns.length ? hub((h) => h.takeNewPersons(opts.hubPersonUrlsMax), []) : [];
        for (const p of people) emitUrl(p);
        const list = hub((h) => h.sitemapEntries(), null);
        if (!Array.isArray(list) || list === hubList) return people.length;
        hubList = list;
        const cur = new Set(list.map((x) => x && x.loc).filter((p) => typeof p === 'string' && p.startsWith('/') && !p.startsWith('/person/')));
        let nh = 0;
        if (hubSeen) for (const p of cur) if (!hubSeen.has(p) && nh < opts.hubUrlsMax) { emitUrl(p); nh++; }
        hubSeen = cur;
        return nh + people.length;
    }
    // 最近 ms 毫秒里有片子更新的入口页(榜单 / 地区 / 类型 / 年份,不含演员页)→ 路径;还没整理完 → null。IndexNow 每天交一次用
    function hubPaths(ms) {
        const he = hubEntries();
        return he.ready ? he.lists.filter((x) => x[1] >= now() - ms).map((x) => x[0]) : null;
    }

    // ---------- 页面内容指纹(seo_title.mh / mt):影响页面的字段变了才算「内容变了」(站点地图 lastmod、onUrls 都按它) ----------
    //   几条线路不算:多接一个资源站,全库的线路数一起加一(2026-12-14 一小时 4.6 万部「变了」,占满 IndexNow 两天额度,新页面反而没交上)
    const sigText = (r, dv, latest, lines) => JSON.stringify([r.name, r.year, r.poster, r.cat, r.play].concat(lines == null ? [] : [lines], [latest ? [latest.ep, latest.done] : 0,
        dv ? [String(dv.overview || '').length, String(dv.overview || '').slice(0, 40), dv.nSeasons, dv.nEpisodes, dv.status, dv.last ? dv.last.e : 0,
            (dv.cast || []).slice(0, 3).map((c) => c.name), (dv.alt || []).length] : 0]));
    const SIG = '2:';   // 指纹的版本;没有这个开头的是老的(8 位十六进制,里面算了线路数)
    const sigOf = (r, dv, latest) => SIG + F.hash32(sigText(r, dv, latest, null));
    // 老指纹和现在的内容对得上(线路数不管是几)= 内容没变,只换成新写法。先试现在的线路数,十有八九一次就中
    function sameOldSig(mh, r, dv, latest) {
        if (!/^[0-9a-f]{8}$/.test(mh)) return false;
        const cur = r.lines || 0;
        if (F.hash32(sigText(r, dv, latest, cur)) === mh) return true;
        for (let n = 0; n < 100; n++) if (n !== cur && F.hash32(sigText(r, dv, latest, n)) === mh) return true;
        return false;
    }
    // 重算一部的指纹:变了 → mt = 现在、通知(isNew = 刚进片库);老库第一次算(mh 还是空的 / 是老写法)只记下来,不算变化(不然一升级全站 lastmod 都变成今天)
    //   dvIn:调用方已经读过的详情(null = 没有详情;不传 = 这里自己读)
    function touchTitle(type, id, isNew, dvIn) {
        const r = titleRow(type, id);
        if (!r) return;
        let dv = dvIn;
        if (dv === undefined) { const dc = peek(dKey(type, id)); dv = dc && dc.v && !dc.v.gone ? dc.v : null; }
        const lt = type === 'movie' ? null : latestOf(r.play);
        const h = sigOf(r, dv, lt);
        if (h === r.mh) return;
        const first = !isNew && (!r.mh || sameOldSig(r.mh, r, dv, lt));
        const mt = first ? r.mt || r.t || 0 : now();
        try { q('UPDATE seo_title SET mh = ?, mt = ? WHERE type = ? AND id = ?').run(h, mt, type, id); } catch (e) { return; }
        if (first || r.gone) return;
        emitUrl('/' + type + '/' + id);
        // 更新到第几集变了:好几季的剧,最新那一季的季页(能收录的)也跟着变
        const s = lt ? splitName(r.play).season : 0;
        if (type === 'tv' && s > 0 && r.ns > 1) {
            try { if (q('SELECT 1 AS x FROM seo_season WHERE id = ? AND season = ? AND ok = 1').get(id, s)) emitUrl('/tv/' + id + '/season/' + s); } catch (e) { /* ignore */ }
        }
    }
    // 详情里和片库有关的字段(第一个产地 / 类型 / 几季)
    const areaOf = (v) => ((v && v.countries) || [])[0] || '';
    const gOf = (v) => ((v && v.genres) || []).map((g) => g.id).filter((x) => x > 0).join(',');
    function syncTitleFromDetail(type, id, v) {
        const r = titleRow(type, id);
        if (!r || !v || v.gone) return;
        const name = displayName(v, r.name), year = yearOf(v.date) || r.year, poster = v.poster || r.poster;
        const ns = (v.seasons || []).filter((s) => s.n >= 1 && s.count > 0).length, area = areaOf(v), g = gOf(v);
        const gone = r.gone === 2 ? 2 : 0;   // 下架的别因为刷新详情又放出来
        try {
            if (name !== r.name || year !== r.year || poster !== r.poster || r.gone !== gone || ns !== r.ns || area !== r.area || g !== r.g) {
                q('UPDATE seo_title SET name = ?, nk = ?, year = ?, poster = ?, gone = ?, ns = ?, area = ?, g = ? WHERE type = ? AND id = ?').run(name, norm(name), year, poster, gone, ns, area, g, type, id);
            }
        } catch (e) { /* ignore */ }
        touchTitle(type, id, false, v);
    }
    // 一季的分集页(seo_ep)+ 季页能不能收录(seo_season.ok:有自己的中文简介,或者有简介的集 ≥ 3 集);多出来的分集页 / 季页内容变了 → 通知
    function syncEpisodes(id, s, v) {
        const db = dbOk();
        if (!db) return;
        const today = cnDay(now());
        let added = [], seasonChanged = false;
        try {
            db.transaction(() => {
                const had = new Set(q('SELECT ep FROM seo_ep WHERE id = ? AND season = ?').all(id, s).map((r) => r.ep));
                q('DELETE FROM seo_ep WHERE id = ? AND season = ?').run(id, s);
                const pagesN = [];
                for (const e of (v && v.eps) || []) {
                    if (!epPageOk(e, today)) continue;
                    q('INSERT OR REPLACE INTO seo_ep (id, season, ep, t) VALUES (?, ?, ?, ?)').run(id, s, e.e, Date.parse(e.air + 'T12:00:00Z') || now());
                    pagesN.push(e.e);
                    if (!had.has(e.e)) added.push(e.e);
                }
                const ov = v && hasHan(v.overview) && String(v.overview).replace(/\s+/g, '').length >= 30 ? v.overview : '';
                const ok = v && !v.gone && (ov || pagesN.length >= 3) ? 1 : 0;
                const aired = ((v && v.eps) || []).filter((e) => e.air && e.air <= today).length;
                const h = F.hash32(JSON.stringify([ok, ov.length, ov.slice(0, 40), aired, pagesN]));
                const old = q('SELECT mh, ok FROM seo_season WHERE id = ? AND season = ?').get(id, s);
                if (!old || old.mh !== h) {
                    q('INSERT INTO seo_season (id, season, ok, mh, mt) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id, season) DO UPDATE SET ok = excluded.ok, mh = excluded.mh, mt = excluded.mt').run(id, s, ok, h, now());
                    seasonChanged = ok === 1 || (old && old.ok === 1);
                }
            })();
        } catch (e) { return; }
        if (!added.length && !seasonChanged) return;
        const r = titleRow('tv', id);
        if (!r || r.gone || r.cat === 'variety') return;
        const playable = !!playFor(playMap(id), s);
        if (!playable) return;
        for (const e of added) emitUrl('/tv/' + id + '/' + s + '/' + e);
        if (seasonChanged && r.ns > 1) emitUrl('/tv/' + id + '/season/' + s);
        if (added.length) { try { q('UPDATE seo_title SET mt = ? WHERE type = ? AND id = ?').run(now(), 'tv', id); } catch (e) { /* ignore */ } }   // 落地页的分集列表也变了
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
    // 已经知道不收录(noindex)的季页:这一季没有自己的简介、有简介的集不到 3 集(seo_season.ok = 0)。别的页面不链过去,搜索引擎不用白跑一趟;
    //   还没拉到资料的季不在里面(照旧链,拉到了就知道)
    function thinSeasons(id) {
        const s = new Set();
        if (dbOk()) { try { for (const r of q('SELECT season FROM seo_season WHERE id = ? AND ok = 0').all(id)) s.add(r.season); } catch (e) { /* 当作都能链 */ } }
        return s;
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
    // 下一集什么时候播:追剧日历的 TMDB 排期(cal_sched,按 TMDB id)→ 详情里的 next_episode_to_air(得是今天以后);
    //   资源站已经有了的那几集跳过(「更新至第713集」旁边别写「下一集(第713集)预计…」)
    function nextAir(id, d, st) {
        const today = cnDay(now());
        const have = (x) => !!st && st.ep > 0 && x.ep > 0 && x.ep <= st.ep && (!x.season || !st.season || x.season <= st.season);
        const list = [];
        if (schedOn()) {
            try {
                for (const r of q('SELECT day, ep, season FROM cal_sched WHERE tmdb = ? AND day >= ? ORDER BY t LIMIT 8').all(id, today)) {
                    if (dateOk(r.day)) list.push({ day: r.day, ep: Number(r.ep) || 0, season: Number(r.season) || 0 });
                }
            } catch (e) { /* ignore */ }
        }
        if (d && d.next && d.next.air && d.next.air >= today) list.push({ day: d.next.air, ep: d.next.e, season: d.next.s });
        return list.find((x) => !have(x)) || null;
    }
    // 最近四周资源站更新过的日子(北京日期),算「每周几更新」
    function recentDays(playName) {
        if (!playName || !calOn()) return [];
        try { return q('SELECT day FROM cal_items WHERE nk = ? AND day >= ?').all(norm(playName), addDays(cnDay(now()), -27)).map((r) => r.day); } catch (e) { return []; }
    }
    // 资源站片名 → 落地页路径(没认出来 / 片子没了 → null)
    function pathForNk(nk) {
        if (!nk || !dbOk()) return null;
        try {
            let r = q(`SELECT c.mtype AS type, c.mid AS id FROM seo_cand c JOIN seo_title s ON s.type = c.mtype AND s.id = c.mid AND s.gone = 0
                WHERE c.nk = ? AND c.st = 'ok' AND c.play = 1`).get(nk);
            // +gone:不许它走 (gone, t) 索引。SQLite 为了省掉排序会挑那个 → 找不到的名字要把 6 万多部从头翻到尾(一次 0.16 秒),
            //   「今日更新」一页有八十多个这样的名字,缓存一过期谁打开整个网站就停十几秒
            if (!r) r = q('SELECT type, id FROM seo_title WHERE nk = ? AND +gone = 0 ORDER BY t DESC LIMIT 1').get(nk);
            return r ? '/' + r.type + '/' + r.id : null;
        } catch (e) { return null; }
    }
    // 这个资源站片名对上的是下架了的片子(今日更新里连 /?play= 都不列)
    function blockedNk(nk) {
        if (!nk || !dbOk() || !blockMap().size) return false;
        try {
            return !!q(`SELECT 1 AS x FROM seo_cand c JOIN seo_title s ON s.type = c.mtype AND s.id = c.mid AND s.gone = 2 WHERE c.nk = ? AND c.st = 'ok'`).get(nk)
                || !!q('SELECT 1 AS x FROM seo_title WHERE nk = ? AND +gone = 2 LIMIT 1').get(nk);
        } catch (e) { return false; }
    }
    // 用这一部所有对上的资源站片名重算 seo_title(主播放名 = 最近更新的那条;lastmod = 资源站最近更新时刻)
    function refreshTitle(type, id) {
        if (!type || !id || !dbOk()) return;
        try {
            const rows = q("SELECT * FROM seo_cand WHERE mtype = ? AND mid = ? AND st = 'ok' AND play = 1 ORDER BY t DESC").all(type, id);
            const old = titleRow(type, id);
            if (!rows.length) {
                if (q('DELETE FROM seo_title WHERE type = ? AND id = ?').run(type, id).changes && old && !old.gone) emitUrl('/' + type + '/' + id);
                return;
            }
            const top = rows[0];
            const named = rows.find((r) => r.mname && hasHan(r.mname)) || rows.find((r) => r.mname) || top;
            const dc = peek(dKey(type, id));
            const dv = dc && dc.v && !dc.v.gone ? dc.v : null;
            const name = dv ? displayName(dv, named.mname || splitName(top.name).base) : (named.mname || splitName(top.name).base);
            const year = (dv && yearOf(dv.date)) || named.myear || 0;
            const poster = (dv && dv.poster) || (rows.find((r) => r.mposter) || {}).mposter || '';
            const cat = CATS.indexOf(named.mcat) >= 0 ? named.mcat : catFor(type, [], top.cat);
            let t = 0, lines = 0;
            for (const r of rows) { t = Math.max(t, r.t || 0); lines = Math.max(lines, r.n || 0); }
            const ns = dv ? (dv.seasons || []).filter((s) => s.n >= 1 && s.count > 0).length : old ? old.ns : 0;
            const area = dv ? areaOf(dv) : old ? old.area : '', g = dv ? gOf(dv) : old ? old.g : '';
            q(`INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, gone, ns, lines, area, g) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(type, id) DO UPDATE SET nk = excluded.nk, name = excluded.name, year = excluded.year, cat = excluded.cat,
                    play = excluded.play, poster = excluded.poster, t = excluded.t, ns = excluded.ns, lines = excluded.lines, area = excluded.area, g = excluded.g`)
                .run(type, id, norm(name), name, year, cat, top.name, poster, t || top.at || now(), isBlocked(type, id) ? 2 : 0, ns, Math.min(lines, 99), area, g);
            catalog.ok = true;
            touchTitle(type, id, !old, dv);
        } catch (e) { log('更新片库条目失败:', e.message); }
    }

    // ---------- 候选片名 ----------
    // 没认出来的:有了年份 / 30 天后资源站又更新了 / 第一次知道资源站 vod_id(能去看年份了)→ 重新排队
    const UPSERT = `INSERT INTO seo_cand (nk, name, cat, year, t, n, src, play, pri, rref) VALUES (@nk, @name, @cat, @year, @t, @n, @src, 1, @pri, @rref)
        ON CONFLICT(nk) DO UPDATE SET
            name = CASE WHEN excluded.t >= seo_cand.t OR seo_cand.play = 0 THEN excluded.name ELSE seo_cand.name END,
            cat = CASE WHEN excluded.src = 'cal' OR seo_cand.cat = '' THEN excluded.cat ELSE seo_cand.cat END,
            year = CASE WHEN excluded.year > 0 THEN excluded.year ELSE seo_cand.year END,
            st = CASE WHEN seo_cand.st IN ('none', 'amb') AND ((excluded.year > 0 AND seo_cand.year = 0)
                    OR (seo_cand.tried < @retry AND excluded.t > seo_cand.t + 86400000)
                    OR (seo_cand.rref = '' AND excluded.rref != '' AND seo_cand.year = 0 AND seo_cand.ry = 0)) THEN '' ELSE seo_cand.st END,
            t = max(seo_cand.t, excluded.t), n = max(seo_cand.n, excluded.n),
            src = CASE WHEN seo_cand.src = 'cal' OR (seo_cand.src = 'ondemand' AND excluded.src != 'cal') THEN seo_cand.src ELSE excluded.src END,
            play = 1, pri = max(seo_cand.pri, excluded.pri),
            rref = CASE WHEN excluded.rref != '' THEN excluded.rref ELSE seo_cand.rref END`;
    const priOf = (src, n, t) => (src === 'cal' ? 2 : 1) * 1e15 + Math.min(50, n || 0) * 1e13 + Math.min(t || 0, 9e12);
    // 一批候选写进 seo_cand;返回其中已经认出来的(type:id),它们的 lastmod / 主播放名要重算
    function upsertCands(list, src) {
        const db = dbOk();
        const hit = new Set();
        if (!db || !list.length) return hit;
        const retry = now() - opts.retryNoneMs;
        db.transaction(() => {
            for (const c of list) {
                q(UPSERT).run({ nk: c.nk, name: c.name, cat: c.cat, year: c.year || 0, t: c.t || 0, n: c.n || 1, src, pri: priOf(src, c.n, c.t), retry, rref: c.rref || '' });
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
    function tiDb() {
        try { return titleIndex && typeof titleIndex._db === 'function' ? titleIndex._db() : null; } catch (e) { return null; }
    }
    // 片名索引(没有年份):每天按主键分块扫一遍(每块几毫秒,块间让路,不卡主线程)。不看多老:播完好几年的老剧资源站照样能播
    async function tiScan() {
        const tdb = tiDb();
        if (!tdb) return 0;
        let stmt;
        try { stmt = tdb.prepare('SELECT site, vod_id, name, norm, tname, t FROM ti_titles WHERE (site, vod_id) > (?, ?) ORDER BY site, vod_id LIMIT ?'); }
        catch (e) { return 0; }
        const minT = opts.tiMaxAgeMs > 0 ? now() - opts.tiMaxAgeMs : -Infinity;
        // 几十万个片名都要过一遍:每个只存一个小整数(哪天更新 × 上一个站 × 几个站 × 分类),片名和 nk 不一样时才另存片名
        //   (二十多万条 ≈ 20MB;存成对象数组要三四倍)
        const agg = new Map();   // nk → packed | [name, packed]
        const pack = (day, si, n, cc) => ((day * 256 + si) * 16 + n) * 4 + cc;
        const unpack = (p) => { const cc = p % 4; p = (p - cc) / 4; const n = p % 16; p = (p - n) / 16; const si = p % 256; return { day: (p - si) / 256, si, n, cc }; };
        const siteIdx = new Map(), siteName = [];
        // 每个片名记一条最近更新的「几号站 \t vod_id」:同名分不清 / 名字对不上时取一次资源站详情看年份(见 resInfo)
        const reps = new Map();
        const dayMax = Math.floor(now() / 86400e3) + 1;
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
                const day = Math.min(dayMax, Math.max(0, Math.floor(r.t / 86400e3))), cc = CATS.indexOf(cat);   // 乱填的 vod_time(1900 年 / 2099 年)别把排名搞乱
                let si = siteIdx.get(r.site);
                if (si === undefined) { si = Math.min(255, siteIdx.size); siteIdx.set(r.site, si); if (siteIdx.size <= 255) siteName[si] = r.site; }
                const v = agg.get(nk);
                if (v === undefined) { const p = pack(day, si, 1, cc); agg.set(nk, name === nk ? p : [name, p]); reps.set(nk, si + '\t' + r.vod_id); continue; }
                const u = unpack(typeof v === 'number' ? v : v[1]);
                if (u.si !== si) { u.n = Math.min(15, u.n + 1); u.si = si; }   // 按站排序扫的:换了站才算多一个站
                const newer = day > u.day;
                if (newer) { u.day = day; u.cc = cc; reps.set(nk, si + '\t' + r.vod_id); }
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
        // 排名:几个站有 > 最近更新。按(几个站, 哪天)分桶计数再按桶号放位置(不用排序,几十万条也是线性的),分块做、块间让路
        const span = dayMax + 1;
        const bucket = (v) => { const u = unpack(typeof v === 'number' ? v : v[1]); return u.n * span + u.day; };
        const cnt = new Uint32Array(16 * span);
        let k = 0;
        for (const v of agg.values()) { cnt[bucket(v)]++; if (++k % 20000 === 0) await sleep(0); }
        const need = Math.min(opts.tiKeep, agg.size);
        let cut = cnt.length, acc = 0;   // 桶号 > cut 的全要,cut 这个桶要一部分(够 need 个为止)
        while (cut > 0 && acc < need) { cut--; acc += cnt[cut]; }
        const off = new Uint32Array(cnt.length - cut);
        for (let b = cnt.length - 1, a = 0; b >= cut; b--) { off[b - cut] = a; a += cnt[b]; }
        const top = new Array(need);
        k = 0;
        for (const [nk, v] of agg) {
            const b = bucket(v);
            if (b >= cut && off[b - cut] < need) top[off[b - cut]++] = nk;
            if (++k % 20000 === 0) await sleep(0);
        }
        const hit = new Set();
        const refOf = (nk) => {
            const x = reps.get(nk);
            if (!x) return '';
            const j = x.indexOf('\t'), si = Number(x.slice(0, j)), vid = x.slice(j + 1);
            return si < 255 && siteName[si] !== undefined && vid && vid.length <= 40 ? siteName[si] + '\t' + vid : '';
        };
        for (let i = 0; i < need; i += opts.upsertChunk) {
            if (stopped) return 0;
            const part = [];
            for (const nk of top.slice(i, i + opts.upsertChunk)) {
                const v = agg.get(nk);
                const u = unpack(typeof v === 'number' ? v : v[1]);
                part.push({ nk, name: typeof v === 'number' ? nk : v[0], cat: CATS[u.cc], year: 0, t: Math.min(u.day * 86400e3 + 12 * 3600e3, now()), n: u.n, rref: refOf(nk) });
            }
            try { for (const x of upsertCands(part, 'ti')) hit.add(x); } catch (e) { log('片名索引候选写入失败:', e.message); return 0; }
            await sleep(opts.tiGapMs);
        }
        agg.clear(); reps.clear();
        let y = Date.now();
        for (const x of hit) {   // 认出来过的重算 seo_title(每个要读一次详情缓存):攒够 10 毫秒就让一次路
            const i = x.indexOf(':');
            refreshTitle(x.slice(0, i), Number(x.slice(i + 1)));
            if (Date.now() - y > 10) { await sleep(opts.tiGapMs); y = Date.now(); }
        }
        log(`片名索引候选 ${need} 个`);
        return need + promoteHints();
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
    // 一个候选 → { calls, mapped? / stop?(额度用完)/ defer?(这一轮资源站详情取够了,留到下一轮)}
    //   先按 splitName 的切法(和以前一样),认不出再按 splitWide 多切一层;每种切法的搜索结果都按基础片名存 20 天
    async function mapOne(c) {
        const sp = splitName(c.name);
        const cat = CATS.indexOf(c.cat) >= 0 ? c.cat : null;
        if (!cat || !sp.baseNk || Array.from(sp.baseNk).length < 2 || !hasHan(sp.base) || NSFW_RE.test(c.name) || MOTION_RE.test(c.name)) { setSt(c.nk, 'none'); return { calls: 0 }; }
        const ways = [Object.assign({ year: 0, digit: false, want: '' }, sp)];
        const wd = splitWide(c.name, cat);
        if (wd.baseNk !== sp.baseNk && Array.from(wd.baseNk).length >= 2 && hasHan(wd.base)) ways.push(wd);
        const st = { calls: 0 };
        let r;
        try { r = await mapWays(c, cat, ways, st); }
        catch (e) {
            if (e && (e.code === 'budget' || e.code === 'notmdb')) return { calls: st.calls, stop: true };
            setSt(c.nk, 'err');
            return { calls: st.calls };
        }
        if (r === true) return { calls: st.calls, mapped: true };
        if (r === 'defer') return { calls: st.calls, defer: true };
        setSt(c.nk, r);
        return { calls: st.calls };
    }
    // → true(认出来了)/ 'none' / 'amb' / 'defer'
    async function mapWays(c, cat, ways, st) {
        const yr = (x) => c.year || x.year || 0;   // 追剧日历的年份 > 片名尾巴里的年份
        const typeOk = (x, t) => (x.season > 0 ? t === 'tv' : x.want ? t === x.want : typeFits(t, cat));
        // ① 同一部的别的叫法已经认出来了:「庆余年第二季」← 「庆余年」;「名侦探柯南(国语)」← 「名侦探柯南」;「侠医粤语」← 「侠医」(不花搜索次数)
        for (const x of ways) {
            if (x.baseNk === c.nk) continue;
            const b = q('SELECT * FROM seo_cand WHERE nk = ?').get(x.baseNk);
            const bt = b ? (b.st === 'ok' ? b.mtype : b.hint ? 'tv' : '') : '';
            const bid = b ? (b.st === 'ok' ? b.mid : b.hint) : 0;
            if (bt && bid && typeOk(x, bt) && yearFits(yr(x), b.myear, x.season) && (!x.digit || await seasonOk(bid, x.season, st))) {
                setMap(c, { type: bt, id: bid, name: b.mname || x.base, year: b.myear, poster: b.mposter, cat: b.mcat || catFor(bt, [], cat) }, x.season);
                return true;
            }
        }
        const sp = ways[0];
        if (c.hint) { setMap(c, { type: 'tv', id: c.hint, name: c.mname || sp.base, year: c.myear, poster: c.mposter, cat: c.mcat || cat }, sp.season); return true; }
        // ② 搜 TMDB,严格匹配(同一个基础片名只搜一次:「庆余年」「庆余年第二季」「庆余年(国语)」)
        const got = [];
        for (const x of ways) {
            const rs = await searchBase(x, st);
            const m = pickMatch(rs, { baseNk: x.baseNk, season: x.season, cat, year: yr(x), want: x.want });
            if (m.hit && await accept(c, cat, x, m.hit, st)) return true;
            got.push({ x, rs, reason: m.hit ? 'none' : (m.reason || 'none') });
        }
        let reason = got.some((g) => g.reason === 'amb') ? 'amb' : 'none';
        // 搜出来的里面类型都对不上(或者什么都没搜到):年份也帮不上
        const typed = (g) => g.rs.filter((x) => x && !x.adult && Number(x.id) > 0 && wantTypes({ season: g.x.season, cat, want: g.x.want }).indexOf(x.media_type) >= 0);
        if (!got.some((g) => typed(g).length)) return reason;
        // ③ 年份:追剧日历 / 片名尾巴里有就用;没有(片名索引只有片名)→ 取一次资源站详情。只在这里才知道年份的,同名几部按年份(+ 产地)再挑一次
        let year = c.year || Math.max(0, ...ways.map((x) => x.year || 0));
        if (!year) {
            const info = await resInfo(c);
            if (info === 'defer') return 'defer';
            if (!info) return reason;
            year = info.year;
            const cc = areaCc(info.area);
            for (const g of got) {
                const m = pickMatch(g.rs, { baseNk: g.x.baseNk, season: g.x.season, cat, year, want: g.x.want, cc });
                if (m.hit && await accept(c, cat, g.x, m.hit, st)) return true;
            }
            reason = 'none';   // 知道年份以后同名的都不是这一部
        }
        // ④ 名字对不上:类型对、年份对得上的前 aliasMax 部,看 TMDB 别名 / 中文译名里有没有这个名字(要 1 次详情;认出来以后落地页也用这份)。
        //   没有年份核对时短泛片名会撞同名老片(「一触即发」→ 2014 年的),所以只在知道年份时做;两部都对上 = 分不清
        const hits = new Map();
        for (const g of got) {
            const list = typed(g).filter((x) => {
                const by = yearOf(x.first_air_date || x.release_date);
                return by > 0 && yearFits(year, by, g.x.season)
                    && norm(x.name || x.title) !== g.x.baseNk && norm(x.original_name || x.original_title) !== g.x.baseNk;
            }).slice(0, opts.aliasMax);
            for (const x of list) {
                const k = x.media_type + ':' + x.id;
                if (hits.has(k)) continue;
                const d = await detailBg(x.media_type, Number(x.id), st);
                if (!d || d.gone || d.adult) continue;
                const names = [d.name, d.orig].concat(Array.isArray(d.alt) ? d.alt : []);
                if (names.some((n) => n && norm(n) === g.x.baseNk)) {
                    hits.set(k, { x: g.x, h: { type: x.media_type, id: Number(x.id), year: yearOf(d.date) || yearOf(x.first_air_date || x.release_date), name: d.name, orig: d.orig,
                        poster: d.poster || x.poster_path || '', genres: (d.genres || []).map((y) => y.id) } });
                }
            }
        }
        if (hits.size === 1) { const one = [...hits.values()][0]; if (await accept(c, cat, one.x, one.h, st)) return true; }
        else if (hits.size > 1) reason = 'amb';
        return reason;
    }
    // 认出来写进片库;尾数字当季号的(「你好，种地少年2」)TMDB 那部剧得真有这么多季
    async function accept(c, cat, x, h, st) {
        if (x.digit && !(h.type === 'tv' && await seasonOk(h.id, x.season, st))) return false;
        setMap(c, { type: h.type, id: h.id, name: hasHan(h.name) ? h.name : hasHan(h.orig) ? h.orig : x.base, year: h.year, poster: h.poster, cat: catFor(h.type, h.genres, cat) }, x.season);
        return true;
    }
    async function seasonOk(id, n, st) {
        const d = await detailBg('tv', id, st);
        return !!d && !d.gone && ((d.seasons || []).some((s) => s.n === n) || d.nSeasons >= n);
    }
    // 认片用的详情:缓存里有(30 天内的也行)就用,没有花 1 次后台额度(和预热详情同一份缓存);额度用完照样抛,别的错当没有
    async function detailBg(type, id, st) {
        const x = peek(dKey(type, id));
        if (x && usable(x)) return x.v;
        try { st.calls++; return await detail(type, id, 'bg'); }
        catch (e) { if (e && (e.code === 'budget' || e.code === 'notmdb')) { st.calls--; throw e; } return null; }
    }
    async function searchBase(x, st) {
        const hit = searchCached(x.baseNk);
        if (hit) return hit;
        let d;
        try { d = await tmdbCall('bg', '/search/multi', { query: x.base, language: 'zh-CN', include_adult: false, page: 1 }); }
        catch (e) { if (!(e && (e.code === 'budget' || e.code === 'notmdb'))) st.calls++; throw e; }
        st.calls++;
        const rs = trimResults(d.results);
        searchPut(x.baseNk, rs);
        return rs;
    }
    // 资源站详情里的年份 / 地区(片名索引的候选只有片名):→ { year, area } / null(取不到 / 没写年份)/ 'defer'(这一轮取够了)
    //   取过的记在 seo_cand.ry(-1 = 资源站没写年份或片名对不上),不再取第二次;连不上的这次当没有(资源站再更新时会重新排队)
    function resApi(site) {
        const tdb = tiDb();
        if (!tdb) return '';
        try { const r = tdb.prepare('SELECT api FROM ti_state WHERE site = ?').get(site); const a = r ? String(r.api || '') : ''; return /^https?:\/\//i.test(a) ? a : ''; }
        catch (e) { return ''; }
    }
    async function resInfo(c) {
        if (c.ry > 0) return { year: c.ry, area: c.rarea || '' };
        if (c.ry < 0 || !resGet || !c.rref) return null;
        const i = String(c.rref).indexOf('\t');
        const site = i > 0 ? c.rref.slice(0, i) : '', vid = i > 0 ? c.rref.slice(i + 1) : '';
        const api = site && vid ? resApi(site) : '';
        if (!api) return null;
        if (resLeft <= 0) return 'defer';
        resLeft--;
        const wait = resLast + opts.resGapMs - Date.now();
        if (wait > 0) await sleep(wait);
        resLast = Date.now();
        let v = null;
        try {
            const body = await resGet(api + (api.indexOf('?') >= 0 ? '&' : '?') + 'ac=detail&ids=' + encodeURIComponent(vid), opts.resTimeoutMs);
            const j = body && typeof body === 'object' ? body : JSON.parse(String(body == null ? '' : body).trim());   // trim 也去掉开头的 BOM
            const list = j && Array.isArray(j.list) ? j.list : [];
            v = list.find((y) => y && String(y.vod_id) === vid) || (list.length === 1 ? list[0] : null);
        } catch (e) { return null; }
        let year = -1, area = '';
        if (v && norm(v.vod_name) === c.nk) {
            const y = parseInt(String(v.vod_year == null ? '' : v.vod_year), 10);
            if (y >= 1900 && y <= new Date(now()).getUTCFullYear() + 1) year = y;
            area = str(v.vod_area, 40).trim();
        }
        try { q('UPDATE seo_cand SET ry = ?, rarea = ? WHERE nk = ?').run(year, area, c.nk); } catch (e) { /* 只是缓存 */ }
        c.ry = year; c.rarea = area;
        return year > 0 ? { year, area } : null;
    }
    function trimResults(list) {
        return (Array.isArray(list) ? list : []).filter((r) => r && typeof r === 'object').slice(0, 20).map((r) => ({
            media_type: r.media_type, id: r.id, adult: !!r.adult, name: r.name, title: r.title, original_name: r.original_name, original_title: r.original_title,
            first_air_date: r.first_air_date, release_date: r.release_date, poster_path: r.poster_path, genre_ids: r.genre_ids, popularity: r.popularity,
            // 产地 / 原语言:同名同年好几部时按资源站地区挑(老缓存里没有 = 不按产地挑)
            origin_country: Array.isArray(r.origin_country) ? r.origin_country.filter((x) => typeof x === 'string').slice(0, 4) : undefined,
            original_language: typeof r.original_language === 'string' ? r.original_language.slice(0, 8) : undefined,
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
        resLeft = opts.resPerTick;
        let deferred = 0;
        try {
            for (const c of pend.concat(errs)) {
                if (stopped || calls >= allow) break;
                let r;
                try { r = await mapOne(c); } catch (e) { log('认片出错:', e.message); r = { calls: 0 }; }
                calls += r.calls || 0;
                if (r.mapped) mapped++;
                if (r.defer) deferred++;   // 要看资源站年份、这一轮取够了:留着(还是排在前面),下一轮接着
                if (r.stop) break;
            }
        } finally { resLeft = 0; }
        if (deferred) log(`资源站详情这一轮取满 ${opts.resPerTick} 次,${deferred} 个留到下一轮`);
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
            // 还有额度:按主键轮着看整个片库,详情没缓存 / 快过期(refreshAgeMs)的刷一下(不然 30 天后被清掉,冷门片只能出轻量页)
            if (used < allow && !stopped) {
                const cur = String(stGet('pfCur') || '').split(':');
                const rows = q('SELECT type, id FROM seo_title WHERE +gone = 0 AND (type, id) > (?, ?) ORDER BY type, id LIMIT ?').all(cur[0] || '', Number(cur[1]) || 0, opts.refreshScan);
                let last = null;
                for (const t of rows) {
                    if (used >= allow || stopped) break;
                    last = t;
                    const c = peek(dKey(t.type, t.id));
                    if (c && now() - c.at < opts.refreshAgeMs && now() >= c.at - 60e3) continue;
                    used++;
                    await detail(t.type, t.id, 'bg').catch((e) => { if (e.code === 'budget' || e.code === 'notmdb') throw e; });
                }
                stSet('pfCur', rows.length < opts.refreshScan && (!last || last === rows[rows.length - 1]) ? '' : last ? last.type + ':' + last.id : '');
            }
        } catch (e) { /* 额度用完 / 没 TMDB:下一轮再说 */ }
        return used;
    }

    // 清掉放了 30 天没刷新的 TMDB 缓存(重启后第一轮 + 每天一次)。
    //   ⚠️ 别写成一句 DELETE … WHERE at < ?:那要把整张表从头读到尾(17.9 万条、几百 MB:全在系统缓存里 0.2 秒,机械盘上没缓存时好几分钟),
    //   better-sqlite3 是同步的,这期间整个网站一个请求都答不了(2026-12-28 重启后 3 分 48 秒起停了 5 分多钟,谷歌正好抓到 5xx)
    async function trimTmdb() {
        const cut = now() - opts.staleMaxMs;
        let k = '', n = 0;
        try {
            while (!stopped && dbOk()) {
                const rows = q('SELECT k, at FROM seo_tmdb INDEXED BY ' + TMDB_KA + ' WHERE k > ? ORDER BY k LIMIT ?').all(k, opts.trimScan);
                const old = rows.filter((r) => r.at < cut);
                for (let i = 0; i < old.length && !stopped && dbOk(); i += opts.trimBatch) {
                    const t0 = Date.now();
                    ready.transaction(() => { for (const r of old.slice(i, i + opts.trimBatch)) n += q('DELETE FROM seo_tmdb WHERE k = ? AND at < ?').run(r.k, cut).changes; })();
                    await sleep(Math.min(1500, Math.max(opts.trimGapMs, (Date.now() - t0) * 3)));
                }
                if (rows.length < opts.trimScan) break;
                k = rows[rows.length - 1].k;
                await sleep(opts.smapGapMs);
            }
        } catch (e) { log('清 TMDB 缓存失败:', e.message); }
        if (n) log(`清掉 ${n} 条放了太久的 TMDB 缓存`);
        return n;
    }

    // ---------- 现查:片库里还没有的 id(后台队列排到它要好多天) ----------
    // 认不出的记一天:再来不花 TMDB 次数、不翻片名索引
    function missGet(type, id) {
        try { const r = q('SELECT at FROM seo_miss WHERE k = ?').get(type + ':' + id); return !!r && now() - r.at < opts.missTtlMs && now() >= r.at - 60e3; } catch (e) { return false; }
    }
    function missPut(type, id) {
        try { q('INSERT INTO seo_miss (k, at) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET at = excluded.at').run(type + ':' + id, now()); } catch (e) { return; }
        if (++missN % 500 === 0) missTrim();
    }
    function missTrim() {
        try {
            q('DELETE FROM seo_miss WHERE at < ?').run(now() - opts.missTtlMs);
            const n = q('SELECT count(*) AS n FROM seo_miss').get().n;
            if (n > opts.missMax) q('DELETE FROM seo_miss WHERE k IN (SELECT k FROM seo_miss ORDER BY at LIMIT ?)').run(n - opts.missMax);
        } catch (e) { /* 只是缓存 */ }
    }
    const HI = String.fromCodePoint(0x10ffff);   // 前缀范围的上界:[nk, nk + HI) = 以 nk 开头的
    const TAIL_MAX = 12;                          // 片名后面最多再跟这么多字(「第十二季国粤双语版」这类尾巴),再长就不可能拆回同名
    // 片名索引的段边界(按主键每 odWindow 行一个;新进来的行只是让某一段大一点,边界一直有效)
    function tiEdges(tdb) {
        if (tiEdge && tiEdge.db === tdb && now() - tiEdge.at < opts.odEdgesMs && now() >= tiEdge.at) return Promise.resolve(tiEdge.list);
        return once('tiEdges', async () => {
            const st = tdb.prepare('SELECT site, vod_id FROM ti_titles WHERE (site, vod_id) > (?, ?) ORDER BY site, vod_id LIMIT 1 OFFSET ?');
            const list = [];
            let s = '', v = '';
            for (let i = 0; i < 2000 && !stopped; i++) {
                const r = st.get(s, v, opts.odWindow - 1);
                if (!r) break;
                list.push([r.site, r.vod_id]);
                s = r.site; v = r.vod_id;
                await new Promise((ok) => setImmediate(ok));
            }
            tiEdge = { db: tdb, at: now(), list };
            return list;
        });
    }
    // 片名索引里拆掉语言 / 季号尾巴后就是这几个片名的行:一段一查(每段几毫秒)、段间让路;同时最多 odScanMax 个在翻,再多算忙
    async function tiFind(bases) {
        const tdb = tiDb();
        if (!tdb) return [];
        const bs = [...bases].sort();
        const mk = bs.join('|');
        const m = tiMemo.get(mk);
        if (m && now() - m.at < opts.odNameMs && now() >= m.at) return m.rows;
        if (tiActive >= opts.odScanMax) throw E('busy');
        tiActive++;
        try {
            const cond = bs.map(() => '(norm >= ? AND norm < ? AND length(norm) <= ?)').join(' OR ');
            const args = [];
            for (const b of bs) args.push(b, b + HI, b.length + TAIL_MAX);
            const cols = 'SELECT site, name, norm, tname, t FROM ti_titles WHERE (site, vod_id) > (?, ?)';
            const mid = tdb.prepare(cols + ' AND (site, vod_id) <= (?, ?) AND (' + cond + ')');
            const tail = tdb.prepare(cols + ' AND (' + cond + ')');
            const rows = [];
            let s = '', v = '';
            for (const [s2, v2] of await tiEdges(tdb)) {
                if (stopped) throw E('busy');
                for (const r of mid.all(s, v, s2, v2, ...args)) if (rows.length < 3000) rows.push(r);
                s = s2; v = v2;
                await new Promise((ok) => setImmediate(ok));
            }
            for (const r of tail.all(s, v, ...args)) if (rows.length < 3000) rows.push(r);
            // 只留真同名的(缓存也只存这些;splitWide 多切一层后同名的也算,细的规则在 playableFor 里核)
            const keep = rows.filter((r) => { const nm = String(r.name).slice(0, 80); return bases.has(splitName(nm).baseNk) || bases.has(splitWide(nm, catOfT(r.tname)).baseNk); });
            if (tiMemo.size >= opts.odNameMax) tiMemo.delete(tiMemo.keys().next().value);
            tiMemo.set(mk, { rows: keep, at: now() });
            return keep;
        } catch (e) {
            if (e && (e.code === 'busy' || e.code === 'fail')) throw e;
            log('现查片名索引失败:', e && e.message);
            throw E('fail', 'ti');
        } finally { tiActive--; }
    }
    // 这部片子同名的 TMDB 作品:后台搜过的(20 天内)直接用,没搜过现搜一次;这一部自己一定在里面
    async function sameName(baseNk, query, type, id, d) {
        let rs = searchCached(baseNk);
        if (!rs) {
            const x = await tmdbCall('od', '/search/multi', { query, language: 'zh-CN', include_adult: false, page: 1 });
            rs = trimResults(x.results);
            searchPut(baseNk, rs);
        }
        if (rs.some((r) => r && r.media_type === type && Number(r.id) === id)) return rs;
        const self = { media_type: type, id, adult: false, popularity: 0, poster_path: d.poster || '', genre_ids: (d.genres || []).map((g) => g.id) };
        if (type === 'tv') Object.assign(self, { name: d.name, original_name: d.orig, first_air_date: d.date });
        else Object.assign(self, { title: d.name, original_title: d.orig, release_date: d.date });
        return rs.concat([self]);
    }
    // 资源站能不能播这一部:→ 对上的资源站片名 [{nk, name, cat, year, t, n, season}](空 = 不能播);查不清(TMDB 忙 / 出错)→ 抛错
    async function playableFor(type, id, d) {
        if (d.adult) return [];
        const raw = new Map();   // 归一化的 TMDB 中文名 / 原名 → 原文(搜索用)
        for (const s of [d.name, d.orig]) {
            const b = norm(s);
            if (b && !raw.has(b) && hasHan(b) && Array.from(b).length >= 2 && !NSFW_RE.test(String(s))) raw.set(b, String(s));
        }
        if (!raw.size) return [];
        const by = new Map(), state = new Map();
        const put = (nk, name, cat, year, t, n) => {
            name = String(name || '').slice(0, 80);
            if (!nk || CATS.indexOf(cat) < 0 || NSFW_RE.test(name) || MOTION_RE.test(name)) return;
            // 和 mapOne 一样:去掉语言 / 季号尾巴后要和 TMDB 片名完全相等;对不上再按 splitWide 多切一层
            //   (片名尾年份当年份用;尾数字当季号的,这部剧得真有这么多季;「剧场版」只认电影)
            let sp = splitName(name), yh = 0;
            if (!raw.has(sp.baseNk) || !hasHan(sp.base)) {
                const w = splitWide(name, cat);
                if (!raw.has(w.baseNk) || !hasHan(w.base)) return;
                if (w.digit && !(type === 'tv' && ((d.seasons || []).some((s) => s.n === w.season) || d.nSeasons >= w.season))) return;
                if (w.want && w.want !== type) return;
                sp = w; yh = w.year || 0;
            }
            let a = by.get(nk);
            if (!a) { a = { nk, name, cat, year: 0, t: -1, n: 0, season: sp.season, base: sp.baseNk }; by.set(nk, a); }
            if ((t || 0) > a.t) Object.assign(a, { t: t || 0, name, cat, season: sp.season, base: sp.baseNk });
            a.year = Math.max(a.year, Number(year) || 0, yh);
            a.n = Math.max(a.n, Number(n) || 1);
        };
        // ① 片库候选 + 追剧日历(都有索引,按前缀找,很快);seo_cand 里 play = 0 的(只在排期里)不算资源站有
        for (const b of raw.keys()) {
            for (const r of q('SELECT nk, name, cat, year, t, n, play, st, mtype, mid FROM seo_cand WHERE nk >= ? AND nk < ? AND length(nk) <= ? LIMIT 500').all(b, b + HI, b.length + TAIL_MAX)) {
                state.set(r.nk, r);
                if (r.play) put(r.nk, r.name, r.cat, r.year, r.t, r.n);
            }
            if (calOn()) {
                for (const r of q('SELECT nk, title, cat, max(year) AS year, max(t) AS t, max(n) AS n FROM cal_items WHERE nk >= ? AND nk < ? AND length(nk) <= ? GROUP BY nk LIMIT 500').all(b, b + HI, b.length + TAIL_MAX)) put(r.nk, r.title, r.cat, r.year, r.t, r.n);
            }
        }
        // ② 都没有:翻片名索引(播完好几年的老剧 / 排在 tiKeep 后面的冷门片只在这里)
        if (!by.size) {
            const rows = await tiFind(new Set(raw.keys()));
            const sites = new Map();
            for (const r of rows) { const nk = String(r.norm || '').slice(0, 120); const s = sites.get(nk) || new Set(); s.add(r.site); sites.set(nk, s); }
            for (const r of rows) { const nk = String(r.norm || '').slice(0, 120); put(nk, r.name, catOfT(r.tname), 0, r.t, sites.get(nk).size); }
        }
        const st = (a) => state.get(a.nk);
        const mine = (a) => { const s = st(a); return !!s && s.st === 'ok' && s.mtype === type && s.mid === id; };
        // 已经认成别的片了(后台按年份 / 排期认的)→ 这个片名归它;类型对不上(写了第几季的只能是剧、分类是电影的只能是电影)不要
        const list = [...by.values()].filter((a) => {
            const s = st(a);
            if (s && s.st === 'ok' && s.mid > 0 && !mine(a)) return false;
            return a.season > 0 ? type === 'tv' : typeFits(type, a.cat);
        });
        if (!list.length) return [];
        const res = new Map();
        for (const a of list) if (!mine(a) && !res.has(a.base)) res.set(a.base, await sameName(a.base, raw.get(a.base), type, id, d));
        const fits = (a) => {
            if (mine(a)) return true;
            const rs = res.get(a.base);
            // 资源站写了年份:和后台一样按 pickMatch 挑(同名几部按类型 → 年份最近 → 热度),挑中的得是这一部
            if (a.year > 0) { const m = pickMatch(rs, { baseNk: a.base, season: a.season, cat: a.cat, year: a.year }); return !!m.hit && m.hit.type === type && m.hit.id === id; }
            // 没写年份:资源站分类能对上的类型里,同名的只能有这一部(《寻找》剧 + 同名电影,资源站放在「国产剧」→ 认剧;同名两部剧 → 分不清不认)
            const want = a.season > 0 ? ['tv'] : a.cat === 'movie' ? ['movie'] : a.cat === 'anime' ? ['tv', 'movie'] : ['tv'];
            const same = rs.filter((r) => r && !r.adult && Number(r.id) > 0 && want.indexOf(r.media_type) >= 0
                && (norm(r.name || r.title) === a.base || norm(r.original_name || r.original_title) === a.base));
            return same.length === 1 && same[0].media_type === type && Number(same[0].id) === id;
        };
        const ok = list.filter(fits);
        // 资源站写了年份的一个都对不上 → 资源站那部是同名的别的片,没写年份的也不认
        if (list.some((a) => a.year > 0) && !ok.some((a) => a.year > 0)) return [];
        return ok;
    }
    // 认出来了:和后台认片一样写 seo_cand(来源记 ondemand)+ seo_title
    function adopt(type, id, d, list) {
        const name = hasHan(d.name) ? d.name : hasHan(d.orig) ? d.orig : splitName(list[0].name).base;
        const genres = (d.genres || []).map((g) => g.id);
        try {
            upsertCands(list.map((a) => ({ nk: a.nk, name: a.name, cat: a.cat, year: a.year, t: Math.max(0, Math.min(a.t, now())), n: a.n })), 'ondemand');
            for (const a of list) {
                const c = q('SELECT * FROM seo_cand WHERE nk = ?').get(a.nk);
                if (c) setMap(c, { type, id, name, year: yearOf(d.date), poster: d.poster, cat: catFor(type, genres, a.cat) }, a.season);
            }
        } catch (e) { log('现查写入片库失败:', e.message); return false; }
        const r = titleRow(type, id);
        return !!r && !r.gone;
    }
    // → TMDB 详情(认出来了,seo_title 里已经有了)/ null(TMDB 没这部、资源站没有 → 404);查不清 → 抛错(503)
    function onDemand(type, id) {
        return once('O|' + type + '|' + id, async () => {
            const d = await detail(type, id, 'od');
            if (!d || d.gone) { missPut(type, id); return null; }
            const list = await playableFor(type, id, d);
            if (!list.length) { missPut(type, id); return null; }
            if (!adopt(type, id, d, list)) throw E('fail', 'adopt');
            log(`现查认出 ${type}/${id} ${d.name} ← ${list.map((a) => a.name).join(' / ')}`);
            return d;
        });
    }

    async function tick() {
        if (running || stopped) return;
        if (!dbOk()) return;
        running = true;
        let changed = 0;
        try {
            try { changed += ingestCal(); } catch (e) { log('读追剧日历失败:', e.message); }
            try { changed += ingestSched(); } catch (e) { log('读 TMDB 排期失败:', e.message); }
            // 片名索引:每天扫一遍;认片规则加了「看资源站年份」以后要先补一遍 vod_id(tiRep),不等到明天
            if (titleIndex && (stGet('tiRep') !== '1' || now() - (Number(stGet('tiScanAt')) || 0) > opts.tiEveryMs)) {
                stSet('tiScanAt', now()); stSet('tiRep', '1');
                try { changed += await tiScan(); } catch (e) { log('片名索引候选失败:', e.message); }
            }
            // 认片规则变宽了(2026-11-30:多切一层尾巴 / 看资源站年份 / 看 TMDB 别名):以前没认出来的全部重新排队一次
            if (stGet('rematch') !== '2') {
                stSet('rematch', '2');
                try { const n = q("UPDATE seo_cand SET st = '' WHERE st IN ('none', 'amb') AND play = 1").run().changes; if (n) log(`认片规则更新:${n} 个没认出来的重新排队`); }
                catch (e) { log('重新排队失败:', e.message); }
            }
            if (tmdbGet && !stopped) {
                const r = await searchPhase(Math.max(1, Math.round(opts.perTick * 0.7)));
                changed += r.mapped;
                const used = await prefetchPhase(opts.perTick - r.calls);
                if (used) changed++;
            }
            if (Date.now() - lastClean > 24 * 3600e3) {
                lastClean = Date.now();
                await trimTmdb();
                missTrim();
            }
        } catch (e) {
            log('本轮出错:', e && e.message ? e.message : e);
        } finally { running = false; }
        if (changed) {
            pages.clear(); foot.clear(); homeC.clear();
            for (const [k, v] of canon) if (!v.p) canon.delete(k);
            // 片库变了:站点地图最多晚 15 分钟(不用等满 1 小时);大站全部的那份不跟着重算
            for (const st of [smapState.main, smapState.all]) if (st.v && !(st === smapState.all && st.v.big) && now() - st.v.at > opts.smapDirtyMs) st.v = null;
        }
        hubsWatch();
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
    const moved = (res, to) => { res.set('Cache-Control', CC_404); res.redirect(301, to); };
    // 落地页 404:TMDB 认得的片子写出片名 + 站内搜索 + 相近的片子(missInfo),认不得的和普通 404 一样
    const missed = (res, site, type, id) => send(res, { status: 404, cc: CC_404, body: R.notFound(site, missInfo(type, id)) });
    const goneOut = (res, site) => send(res, { status: 410, cc: CC_404, body: R.gone(site) });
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
        if (isBlocked(type, id)) return goneOut(res, site);
        const ck = 'L|' + site + '|' + type + '|' + id;
        const hit = pageGet(ck);
        if (hit) return send(res, hit);
        const strict = catalogReady();
        let row = strict ? titleRow(type, id) : null;
        if (row && row.gone) return row.gone === 2 ? goneOut(res, site) : notFound(res, site);
        if (!row && !tmdbGet) return notFound(res, site);
        let d;
        if (strict && !row) {
            // 片库里还没有:现查(认不出的一天内直接 404;查不清 → 503,不给能播的片子回 404)
            if (missGet(type, id)) return missed(res, site, type, id);
            try { d = await onDemand(type, id); } catch (e) { return unavailable(res, site); }
            row = d ? titleRow(type, id) : null;
            if (!row || row.gone) return missed(res, site, type, id);
        } else {
            try { d = await detail(type, id, 'fg'); } catch (e) {
                // 片库里的片子:TMDB 额度用完 / 连不上也不回 503 —— 用片库里有的出一个轻量页(短缓存、不进页面缓存),后台补详情
                if (row) { queueDetail(type, id); return send(res, { status: 200, cc: CC_LITE, body: buildLanding(site, type, id, null, row) }); }
                return unavailable(res, site);
            }
        }
        if (!d || d.gone) return notFound(res, site);
        const body = buildLanding(site, type, id, d, row);
        send(res, pagePut(ck, { status: 200, cc: CC_PAGE, body }));
    }
    // d = TMDB 详情;null = 轻量页(只有片库里的名字 / 年份 / 海报 / 播放名 / 追剧日历)
    function buildLanding(site, type, id, d, row) {
        const name = d ? displayName(d, row && row.name) : row.name;
        const year = (d && yearOf(d.date)) || (row && row.year) || 0;
        const cat = row ? row.cat : catFor(type, ((d && d.genres) || []).map((g) => g.id), '');
        const play = row ? row.play : name;
        const lt0 = type === 'movie' ? null : latestOf(play);
        const latest = lt0 ? Object.assign({}, lt0, { season: splitName(play).season || F.seasonFromRemarks(lt0.remarks) }) : null;
        const pm = row ? playMap(id) : new Map([[0, play]]);
        const slist = type === 'tv' && d ? seasonList(d) : [];
        const multi = slist.length > 1;
        const thin = row && multi && cat !== 'variety' ? thinSeasons(id) : new Set();
        const seasons = type === 'tv' && cat !== 'variety' && d ? seasonBlocks(id, d, row, play, lt0, pm, slist, thin) : [];
        const st = F.statusOf(type, cat, d, latest, multi);
        const p = '/' + type + '/' + id;
        const updT = latest && latest.t ? latest.t : row ? row.t : 0;
        const sameAs = d ? ['https://www.themoviedb.org/' + type + '/' + id].concat(d.imdb ? ['https://www.imdb.com/title/' + d.imdb + '/'] : [], d.wikidata ? ['https://www.wikidata.org/wiki/' + d.wikidata] : []) : [];
        const next = type === 'tv' && !st.done ? nextAir(id, d, st) : null;
        // 信息行的年份 / 地区 / 类型、演员名能链到的入口 / 演员页(只给能被收录的;片库里没有的 / 入口页还没整理完 → 都不链)
        const links = row ? hubLinks(type, id) : null;
        return R.landing({
            links, region: regionCrumb(links),
            site, canonical: site + p, path: p, type, cat, id, name, year, date: d ? d.date : '', overview: d ? d.overview : '',
            poster: (d && d.poster) || (row && row.poster) || '',
            genres: d ? F.genreNames(d.genres) : [], countries: d ? (d.countries || []).map((c) => AREA[c]).filter(Boolean) : [],
            countryCodes: d ? d.countries || [] : row && row.area ? [row.area] : [],
            runtime: d ? d.runtime : 0, nSeasons: d ? d.nSeasons : 0, nEpisodes: d ? d.nEpisodes : 0, total: st.total, st,
            cast: d ? d.cast || [] : [], directors: d ? d.directors || [] : [], alt: d ? F.altNames([d.orig].concat(d.alt || []), name, 8) : [], sameAs,
            lang: d && d.lang ? (d.lang === 'cn' ? 'yue' : d.lang) : '', mt: row ? row.mt || row.t || 0 : 0,
            latest, play, lines: row ? row.lines || 0 : 0, updDay: updT > 0 && updT <= now() + 3600e3 ? cnDay(updT) : '',
            next, weekdays: type === 'tv' && !st.done ? F.weekdays(recentDays(play)) : '',
            seasons, seasonLd: multi ? slist.map((s) => ({ n: s.n, count: s.count, href: row && cat !== 'variety' && seasonPageOk(d, s, pm) && !thin.has(s.n) ? '/tv/' + id + '/season/' + s.n : '' })) : [],
            related: relatedOf(type, id, d, cat, row), lite: !d,
        });
    }
    const seasonList = (d) => ((d && d.seasons) || []).filter((s) => s.n >= 1 && s.count > 0).sort((a, b) => a.n - b.n);
    // 这一季有季页:这一季有片源对上、已经开播(综艺一律没有季页,调用的地方自己先排除)
    const seasonPageOk = (d, s, pm) => !!playFor(pm, s.n) && !(d && d.last && s.n > d.last.s);
    // 这一季列到第几集:TMDB 已播的 → 资源站已经更新到的(比 TMDB 多一点也认,别多出一大截)
    function capOf(s, sd, d, lt, today) {
        let cap = s.count;
        if (sd && sd.eps && sd.eps.length) cap = sd.eps.reduce((m, e) => (e.air && e.air <= today ? Math.max(m, e.e) : m), 0);
        else if (d.last && d.last.s === s.n && d.last.e > 0) cap = Math.min(s.count, d.last.e);
        if (lt && lt.ep > cap && lt.ep < 5000 && lt.ep <= Math.max(s.count, cap) + 20) cap = lt.ep;
        return cap;
    }
    function seasonBlocks(id, d, row, mainPlay, latest, pm, list, thin) {
        if (!list.length) return [];
        const today = cnDay(now());
        const single = list.length === 1;
        const out = [];
        for (const s of list) {
            const label = F.seasonLabel(s.n) + '（' + s.count + '集）';
            if (d.last && s.n > d.last.s) { out.push({ n: s.n, label, note: '尚未开播', eps: [] }); continue; }
            const pn = playFor(pm, s.n);
            if (!pn) { out.push({ n: s.n, label, eps: [] }); continue; }   // 这一季没有对上的片源:只列季,不列集数(免得播错季)
            const sc = row ? cacheGet(sKey(id, s.n)) : null;
            const sd = usable(sc) ? sc.v : null;
            if (row && !(sc && fresh(sc, seasonTtl(sc.v)))) queueSeason(id, s.n);   // 后台拉这一季(有中文简介的集才出分集页)
            const cap = capOf(s, sd, d, pn === mainPlay ? latest : latestOf(pn), today);
            const pageSet = sd ? new Set(sd.eps.filter((e) => epPageOk(e, today)).map((e) => e.e)) : new Set();
            // 有分集页的集链过去,没有的只写字(不再放上百个 nofollow 的 /?play= 链接)
            const eps = epRange(cap).map((n) => (n === null ? { gap: true } : pageSet.has(n) ? { e: n, href: '/tv/' + id + '/' + s.n + '/' + n } : { e: n }));
            const paged = !single && !!row, dead = paged && thin.has(s.n);   // dead:季页不收录 → 不链,直接放这一季的播放键
            out.push({ n: s.n, label: single ? '分集' : label, href: paged && !dead ? '/tv/' + id + '/season/' + s.n : '', play: dead ? pn : '', eps });
        }
        return out;
    }
    // 相关推荐(12~15 部,不重复,gone / 下架的不要):
    //   ① 同分类 + 同产地 + 类型有重合的(重合得多、年份近、TMDB 也推荐了的排前面,同分按两部的 id 打散),先取 relatedMin 部
    //   ② TMDB 推荐里片库有的,补到 relatedMax → ③ ① 剩下的,补到 relatedMax
    //   ④ 还不到 relatedMin:同分类同产地、类型不重合的 → 同分类按 id 轮着取一段
    //   (以前不够就拿同分类最新 12 部,全站的推荐都挤在最新那十几部上,老片子没人链)
    function relatedOf(type, id, d, cat, row) {
        if (!catalogReady()) return [];
        const out = [], seen = new Set([type + ':' + id]);
        const add = (t) => { const k = t.type + ':' + t.id; if (seen.has(k) || t.gone || isBlocked(t.type, t.id)) return; seen.add(k); out.push(card(t)); };
        const fill = (list, max) => { for (const t of list) { if (out.length >= max) break; add(t); } };
        const recs = ((d && d.recs) || []).slice(0, 20);
        const recSet = new Set(recs.map((r) => r.type + ':' + r.id));
        try {
            const area = (d && (d.countries || [])[0]) || (row && row.area) || '';
            const gs = new Set(((d && d.genres) || []).map((g) => g.id).concat(row && row.g ? row.g.split(',').map(Number) : []).filter((x) => x > 0));
            const year = (d && yearOf(d.date)) || (row && row.year) || 0;
            let same = [], other = [];
            if (area) {
                const scored = q('SELECT * FROM seo_title WHERE cat = ? AND area = ? AND gone = 0 ORDER BY t DESC LIMIT 200').all(cat, area).map((t) => {
                    let g = 0;
                    for (const x of String(t.g || '').split(',')) if (x && gs.has(Number(x))) g++;
                    const dy = year && t.year ? Math.abs(year - t.year) : 99;
                    const s = g * 3 + (dy <= 2 ? 2 : dy <= 5 ? 1 : 0) + (recSet.has(t.type + ':' + t.id) ? 4 : 0) + parseInt(F.hash32(id + ':' + t.type + t.id).slice(0, 4), 16) / 65536;
                    return { t, g, s };
                }).sort((a, b) => b.s - a.s);
                same = scored.filter((x) => x.g > 0).map((x) => x.t);
                other = scored.filter((x) => x.g === 0).map((x) => x.t);
            }
            fill(same, opts.relatedMin);
            for (const r of recs) { if (out.length >= opts.relatedMax) break; const t = titleRow(r.type, r.id); if (t) add(t); }
            fill(same, opts.relatedMax);
            fill(other, opts.relatedMin);
            if (out.length < opts.relatedMin) {
                const n = q('SELECT count(*) AS n FROM seo_title WHERE cat = ? AND gone = 0').get(cat).n;
                const off = n > 60 ? id % (n - 40) : 0;
                for (const t of q('SELECT * FROM seo_title WHERE cat = ? AND gone = 0 ORDER BY t DESC LIMIT 40 OFFSET ?').all(cat, off)) { if (out.length >= opts.relatedMin) break; add(t); }
                if (out.length < opts.relatedMin && off) for (const t of q('SELECT * FROM seo_title WHERE cat = ? AND gone = 0 ORDER BY t DESC LIMIT 40').all(cat)) { if (out.length >= opts.relatedMin) break; add(t); }
            }
        } catch (e) { /* ignore */ }
        return out;
    }
    // 片库里没片源、TMDB 认得的片子(多半是搜索引擎还留着的老地址,2026-11 以前的 SEO 页什么 TMDB id 都出页):
    //   照样 404 + noindex,但页面写出片名、给站内搜索词,列片库里名字开头一样的(同系列 / 别的版本)+ 相关推荐。
    //   只读 seo_tmdb 缓存,不为 404 花 TMDB 次数;TMDB 说没这部 / 成人条目 / 情色片名 / 没有中文名 → null(普通 404)
    function missInfo(type, id) {
        try {
            const c = peek(dKey(type, id));
            const d = c && c.v;
            if (!d || d.gone || d.adult) return null;
            const name = displayName(d);
            if (!hasHan(name) || NSFW_RE.test(name)) return null;
            const kw = searchKw(name);
            const out = [], seen = new Set([type + ':' + id]);
            const add = (t) => { const k = t.type + ':' + t.id; if (seen.has(k) || t.gone || isBlocked(t.type, t.id)) return; seen.add(k); out.push(t.href ? t : card(t)); };
            const b = norm(kw);
            if (catalogReady() && hanCount(b) >= 2) {
                for (const t of q('SELECT * FROM seo_title WHERE nk >= ? AND nk < ? AND +gone = 0 ORDER BY t DESC LIMIT 12').all(b, b + HI)) add(t);   // +gone:走片名索引(同 pathForNk)
            }
            const cat = catFor(type, (d.genres || []).map((g) => g.id), '');
            for (const x of relatedOf(type, id, d, cat, null)) {
                const m = /^\/(movie|tv)\/(\d+)$/.exec(x.href);
                if (m) add(Object.assign({ type: m[1], id: Number(m[2]) }, x));
            }
            return { name, year: yearOf(d.date), kw, series: seriesFor(type, id), related: out.slice(0, opts.relatedMax).map((x) => ({ href: x.href, name: x.name, year: x.year, poster: x.poster })) };
        } catch (e) { return null; }
    }

    // 季页:只有好几季、这一季有片源对上、已经开播的剧才有;没有自己的中文简介、有简介的集也不到 3 集 → noindex(不进站点地图)
    async function seasonRoute(req, res) {
        const site = siteOf(req);
        const id = parseId(req.params.id), n = parseSmall(req.params.n);
        if (!id || !n) return notFound(res, site);
        if (isBlocked('tv', id)) return goneOut(res, site);
        if (!catalogReady()) return notFound(res, site);
        const row = titleRow('tv', id);
        if (row && row.gone === 2) return goneOut(res, site);
        if (!row || row.gone) return notFound(res, site);
        if (row.cat === 'variety') {
            // 综艺没有季页;以前落地页的结构化数据里误写过这些地址(2026-12 谷歌抓到 12 个 404)→ 真有这一季的转到这档综艺的页面
            const c = peek(dKey('tv', id)), v = c && c.v && !c.v.gone ? c.v : null;
            return (v ? seasonList(v).some((x) => x.n === n) : n <= row.ns) ? moved(res, '/tv/' + id) : notFound(res, site);
        }
        const ck = 'S|' + site + '|' + id + '|' + n;
        const hit = pageGet(ck);
        if (hit) return send(res, hit);
        const pm = playMap(id);
        const pn = playFor(pm, n);
        if (!pn) return notFound(res, site);
        let d;
        try { d = await detail('tv', id, 'fg'); } catch (e) { return unavailable(res, site); }
        if (!d || d.gone) return notFound(res, site);
        const list = seasonList(d);
        const s = list.find((x) => x.n === n);
        if (list.length < 2 || !s || (d.last && n > d.last.s)) return notFound(res, site);
        let sd = null, full = true;
        try { sd = await season(id, n, 'fg'); } catch (e) { full = false; queueSeason(id, n); }   // 这一季拉不到:先按季的集数列,不进页面缓存
        if (sd && sd.gone) sd = null;
        const today = cnDay(now());
        const lt = latestOf(pn);
        const cap = capOf(s, sd, d, lt, today);
        const pageEps = sd ? sd.eps.filter((e) => epPageOk(e, today)) : [];
        const pageSet = new Set(pageEps.map((e) => e.e));
        const eps = epRange(cap).map((x) => (x === null ? { gap: true } : pageSet.has(x) ? { e: x, href: '/tv/' + id + '/' + n + '/' + x } : { e: x }));
        // 这一季的状态:资源站这个片名的最新一集(追剧日历)→ TMDB 这一季播到哪
        let st = { text: '', done: false, ep: 0 };
        if (lt && lt.ep > 0 && lt.ep < 10000) st = { text: (lt.done ? '全' + lt.ep + '集' : '更新至第' + lt.ep + '集'), done: lt.done, ep: lt.ep };
        else if (s.count > 0 && (cap >= s.count || (d.last && d.last.s > n))) st = { text: '全' + s.count + '集', done: true, ep: s.count };
        else if (cap > 0) st = { text: '更新至第' + cap + '集', done: false, ep: cap };
        const ov = sd && hasHan(sd.overview) ? sd.overview : '';
        let srow = null;
        try { srow = q('SELECT ok, mt FROM seo_season WHERE id = ? AND season = ?').get(id, n) || null; } catch (e) { srow = null; }
        // 这一季拉到了:按内容判断;暂时拉不到:沿用上次记下的(别因为 TMDB 忙一下就把收录了的季页改成 noindex)
        const indexable = sd ? !!((ov && ov.replace(/\s+/g, '').length >= 30) || pageEps.length >= 3) : !!(srow && srow.ok);
        const mt = srow ? srow.mt : 0;
        const thin = thinSeasons(id);
        const p = '/tv/' + id + '/season/' + n;
        // 资源站已经比 TMDB 这一季的集数多了:不写「共N集」(和「更新至第N集」对不上)
        const count = st.ep > s.count ? (st.done ? st.ep : 0) : s.count;
        const body = R.seasonPage({
            site, canonical: site + p, path: p, seriesPath: '/tv/' + id, cat: row.cat, name: displayName(d, row.name), region: regionCrumb(hubLinks('tv', id)),
            year: yearOf(s.air) || yearOf(sd && sd.air) || yearOf(d.date) || row.year, season: n, count, air: s.air || (sd && sd.air) || '',
            overview: ov, poster: (sd && sd.poster) || d.poster || row.poster, st, play: pn, lines: row.lines || 0,
            updDay: lt && lt.t > 0 && lt.t <= now() + 3600e3 ? cnDay(lt.t) : '', eps,
            seasons: list.filter((x) => x.n === n || (seasonPageOk(d, x, pm) && !thin.has(x.n))).map((x) => ({ n: x.n, href: '/tv/' + id + '/season/' + x.n, cur: x.n === n })),
            cast: d.cast || [], genres: F.genreNames(d.genres), countries: (d.countries || []).map((c) => AREA[c]).filter(Boolean), countryCodes: d.countries || [],
            robots: indexable ? '' : 'noindex,follow', mt,
            epLd: pageEps.map((e) => ({ e: e.e, name: epTitle(e), href: '/tv/' + id + '/' + n + '/' + e.e })),
        });
        const x = { status: 200, cc: full ? CC_PAGE : CC_LITE, body };
        send(res, full ? pagePut(ck, x) : x);
    }
    const epTitle = (e) => (e && e.name && !GENERIC_EP.test(e.name.replace(/\s+/g, ' ').trim()) ? e.name : '');

    async function episodeRoute(req, res) {
        const site = siteOf(req);
        const id = parseId(req.params.id), s = parseSmall(req.params.season), n = parseSmall(req.params.ep);
        if (!id || !s || !n) return notFound(res, site);
        if (isBlocked('tv', id)) return goneOut(res, site);
        if (!catalogReady()) return notFound(res, site);
        const row = titleRow('tv', id);
        if (row && row.gone === 2) return goneOut(res, site);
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
        const multi = dv ? seasonList(dv).length > 1 : row.ns > 1;
        const href = (x) => ({ e: x.e, href: '/tv/' + id + '/' + s + '/' + x.e, name: Array.from(epTitle(x)).slice(0, 16).join('') });
        const p = '/tv/' + id + '/' + s + '/' + n;
        const body = R.episode({
            site, canonical: site + p, path: p, seriesPath: '/tv/' + id, seasonPath: multi && !thinSeasons(id).has(s) ? '/tv/' + id + '/season/' + s : '', cat: row.cat, name, region: regionCrumb(hubLinks('tv', id)),
            year: (dv && yearOf(dv.date)) || row.year, season: s, ep: n, epName: epTitle(e), overview: e.overview, air: e.air,
            runtime: e.runtime || (dv && dv.runtime) || 0, poster: (dv && dv.poster) || row.poster, still: e.still || '', play: pn, lines: row.lines || 0,
            cast: dv ? dv.cast || [] : [], genres: dv ? F.genreNames(dv.genres) : [], countryCodes: dv ? dv.countries || [] : row.area ? [row.area] : [],
            prev: i > 0 ? href(eps[i - 1]) : null, next: i < eps.length - 1 ? href(eps[i + 1]) : null,
            nav: eps.slice(Math.max(0, i - 50), i + 51).map((x) => ({ e: x.e, href: '/tv/' + id + '/' + s + '/' + x.e })),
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
                    return Object.assign(card(t), { remarks: lt ? (s > 1 ? '第' + s + '季 ' : '') + F.normRemarks(lt.remarks) : '' });
                });
            } catch (e) { total = 0; items = []; }
        }
        const pagesN = Math.min(opts.maxPages, Math.max(1, Math.ceil(total / opts.pageSize)));
        if (page > pagesN) return notFound(res, site);
        const body = R.category({ site, cat: slug, page, pages: pagesN, total, items, offset: (page - 1) * opts.pageSize, yNow: Number(cnDay(now()).slice(0, 4)) });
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
                    const items = [];
                    for (const x of list.filter((y) => y.cat === c).slice(0, opts.todayMax)) {
                        const p = pathForNk(x.nk);
                        if (p) items.push({ href: p, name: x.title, remarks: x.remarks });
                        else if (!blockedNk(x.nk)) items.push({ play: x.title, name: x.title, remarks: x.remarks });   // 没有落地页:点了直接播。下架的连这个都不列
                    }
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
    //   都是一段一段算、段间让路:better-sqlite3 是同步的,以前一口气把 20 万条读完,磁盘慢的时候有爬虫来拿一次站点地图,整个网站跟着停 47 秒(2026-12-20)
    const smSplit = (arr) => { const out = []; for (let i = 0; i < arr.length; i += opts.sitemapMax) out.push(arr.slice(i, i + opts.sitemapMax)); return out; };
    // 落地页一条:lastmod = 页面内容真变了的时刻(mt;老库还没算过的用资源站更新时刻),带海报(和页面的 og:image 同一个地址)
    const smTitle = (r) => ['/' + r.type + '/' + r.id, Math.min(r.mt || r.t, now()), posterOk(r.poster)];
    // 按主键从头到尾读一张表:sql 里 (主键) > (?…) 接着上一段,最后一个 ? 是这段读几行
    async function scan(sql, from, cols, each) {
        for (let k = from; ;) {
            const rows = q(sql).all(...k, opts.smapChunk);
            rows.forEach(each);
            if (rows.length < opts.smapChunk) return;
            k = cols.map((c) => rows[rows.length - 1][c]);
            await sleep(opts.smapGapMs);
        }
    }
    // 算好才换上;几个人同时要只算一次;算到一半有片子下架 / 恢复(gen 变了)→ 重算,不把旧名单放出去
    const smapState = { all: { v: null, busy: null }, main: { v: null, busy: null } };
    function smapGet(st, build) {
        if (st.v && now() - st.v.at < st.v.every && now() >= st.v.at) return st.v;
        if (!st.busy) {
            st.busy = (async () => {
                for (let i = 0; ; i++) {
                    const gen = smapGen, sm = await build();
                    if (gen === smapGen || i >= 3) { if (gen === smapGen) st.v = sm; return sm; }
                }
            })().finally(() => { st.busy = null; });
        }
        return st.busy;
    }
    const sitemapsAll = () => smapGet(smapState.all, buildSmapAll);
    const sitemaps = () => smapGet(smapState.main, buildSmap);
    // 入口页还没整理完(刚重启):这份只放 1 分钟
    const smapEvery = (every, ready) => (ready || !dbOk() ? every : 60e3);

    // 全部的那份:落地页 / 季页 / 分集页 / 演员页(大站 sitemapAllEveryMs 算一次)
    async function buildSmapAll() {
        const sm = { at: now(), every: 0, big: false, titles: [], seasons: [], episodes: [], persons: [], xml: new Map() };
        if (dbOk()) {
            try {
                const titles = [], tv = new Map();   // tv:出季页 / 分集页的剧(综艺不出)→ 有几季
                await scan('SELECT type, id, t, mt, poster, cat, ns FROM seo_title WHERE +gone = 0 AND (type, id) > (?, ?) ORDER BY type, id LIMIT ?', ['', 0], ['type', 'id'], (r) => {
                    titles.push(r);
                    if (r.type === 'tv' && r.cat !== 'variety') tv.set(r.id, r.ns);
                });
                titles.sort((x, y) => y.t - x.t);
                sm.big = titles.length > opts.coreMax;
                sm.titles = smSplit(titles.slice(0, opts.titlesMax).map(smTitle));
                const ok = new Map();   // tv id → 有片源对上的季
                await scan('SELECT nk, mtype, mid, season, st, play FROM seo_cand WHERE nk > ? ORDER BY nk LIMIT ?', [''], ['nk'], (r) => {
                    if (r.mtype !== 'tv' || r.st !== 'ok' || r.play !== 1) return;
                    let s = ok.get(r.mid);
                    if (!s) { s = new Set(); ok.set(r.mid, s); }
                    s.add(r.season || 1);
                });
                const has = (r) => tv.has(r.id) && ok.has(r.id) && ok.get(r.id).has(r.season);
                // 季页:好几季的剧、这一季有片源、能收录(seo_season.ok)
                const seas = [], eps = [];
                await scan('SELECT id, season, ok, mt FROM seo_season WHERE (id, season) > (?, ?) ORDER BY id, season LIMIT ?', [0, 0], ['id', 'season'], (r) => { if (r.ok === 1 && has(r) && tv.get(r.id) > 1) seas.push(r); });
                await scan('SELECT id, season, ep, t FROM seo_ep WHERE (id, season, ep) > (?, ?, ?) ORDER BY id, season, ep LIMIT ?', [0, 0, 0], ['id', 'season', 'ep'], (r) => { if (has(r)) eps.push(r); });
                sm.seasons = smSplit(seas.sort((x, y) => y.mt - x.mt).slice(0, opts.titlesMax).map((r) => ['/tv/' + r.id + '/season/' + r.season, Math.min(r.mt, now())]));
                sm.episodes = smSplit(eps.sort((x, y) => y.t - x.t).slice(0, opts.episodesMax).map((r) => ['/tv/' + r.id + '/' + r.season + '/' + r.ep, Math.min(r.t, now())]));
            } catch (e) { log('生成站点地图失败:', e.message); }
        }
        const he = hubEntries();
        sm.persons = smSplit(he.persons);
        sm.every = smapEvery(sm.big ? opts.sitemapAllEveryMs : opts.sitemapEveryMs, he.ready);
        return sm;
    }
    // 入口页 / 演员页(./hubs 自己算好的,只有能被收录的;lastmod = 列表里最近一次更新)
    function hubEntries() {
        const ready = !hubs || !!hub((h) => h.status().ready, false);
        const he = hubs && ready ? hub((h) => h.sitemapEntries(), []).filter((x) => x && typeof x.loc === 'string' && x.loc.startsWith('/')) : [];
        const pair = (x) => [x.loc, Math.min(Date.parse(x.lastmod || '') || 0, now())];
        return { ready, lists: he.filter((x) => !x.loc.startsWith('/person/')).map(pair), persons: he.filter((x) => x.loc.startsWith('/person/')).map(pair) };
    }
    // 平时用的那份:首页 / 今日更新 / 分类 + 入口页;片库 > coreMax 部(big)再加一份精选 core
    async function buildSmap() {
        const sm = { at: now(), every: 0, big: false, hubs: [], lists: [], core: [], xml: new Map() };
        if (dbOk()) {
            try {
                const lastAny = (q('SELECT max(t) AS t FROM seo_title WHERE gone = 0').get() || {}).t || 0;
                sm.big = q('SELECT count(*) AS n FROM seo_title WHERE gone = 0').get().n > opts.coreMax;
                if (sm.big) {
                    const want = hub((h) => h.coreTitles(), []);
                    let rows = [];
                    for (let i = 0; i < want.length; i++) {
                        const r = q('SELECT type, id, t, mt, poster FROM seo_title WHERE type = ? AND id = ? AND +gone = 0').get(want[i].type, want[i].id);
                        if (r) rows.push(r);
                        if (i % 50 === 49) await sleep(opts.smapGapMs);
                    }
                    if (!rows.length) rows = q('SELECT type, id, t, mt, poster FROM seo_title WHERE gone = 0 ORDER BY t DESC LIMIT ?').all(opts.coreMax);   // 入口页还没整理好(刚重启):先报最近更新的
                    sm.core = rows.map(smTitle);
                }
                const top = [['/', lastAny]];
                let calT = 0;
                if (calOn()) { calT = (q('SELECT max(t) AS t FROM cal_items').get() || {}).t || 0; top.push(['/today', calT]); }
                for (const c of HUB_ORDER) {
                    const r = q('SELECT max(t) AS t, count(*) AS n FROM seo_title WHERE cat = ? AND gone = 0').get(c);
                    if (r && r.n) top.push(['/category/' + c, r.t || 0]);
                }
                top[0][1] = Math.max(lastAny, calT);
                sm.hubs = top;
            } catch (e) { log('生成站点地图失败:', e.message); }
        }
        if (!sm.hubs.length) sm.hubs = [['/', 0]];
        const he = hubEntries();
        sm.lists = smSplit(he.lists);
        sm.every = smapEvery(opts.sitemapEveryMs, he.ready);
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
    // list: [[路径, lastmod, 海报路径?]];有海报的带 <image:image>(图片站点地图现在只认 image:loc)
    function urlset(site, list) {
        const img = list.some((x) => x[2]);
        let x = XML_HEAD + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"' + (img ? ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"' : '') + '>\n';
        for (const [p, t, pic] of list) {
            x += '<url><loc>' + escXml(site + p) + '</loc>' + (t > 0 ? '<lastmod>' + lastmod(t) + '</lastmod>' : '')
                + (pic ? '<image:image><image:loc>' + escXml(site + '/api/tmdb-image/w500' + pic) + '</image:loc></image:image>' : '') + '</url>\n';
        }
        return x + '</urlset>\n';
    }
    function smapClear() { smapGen++; smapState.main.v = null; smapState.all.v = null; }
    async function sitemapIndexRoute(req, res) {
        const site = siteOf(req);
        const sm = await sitemaps();
        const all = !sm.big || req.path === '/sitemap-all.xml';
        const k = site + (all ? '|all' : '|index');
        let body = sm.xml.get(k);
        if (!body) {
            const fa = all ? await sitemapsAll() : { titles: [], seasons: [], episodes: [], persons: [] };
            const ent = (p, t) => '<sitemap><loc>' + escXml(site + p) + '</loc>' + (t > 0 ? '<lastmod>' + lastmod(t) + '</lastmod>' : '') + '</sitemap>\n';
            body = XML_HEAD + '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + ent('/sitemaps/hubs.xml', maxT(sm.hubs));
            fa.titles.forEach((ch, i) => { body += ent('/sitemaps/titles-' + (i + 1) + '.xml', maxT(ch)); });
            fa.seasons.forEach((ch, i) => { body += ent('/sitemaps/seasons-' + (i + 1) + '.xml', maxT(ch)); });
            fa.episodes.forEach((ch, i) => { body += ent('/sitemaps/episodes-' + (i + 1) + '.xml', maxT(ch)); });
            sm.lists.forEach((ch, i) => { body += ent('/sitemaps/lists-' + (i + 1) + '.xml', maxT(ch)); });
            if (!all && sm.core.length) body += ent('/sitemaps/core.xml', maxT(sm.core));
            fa.persons.forEach((ch, i) => { body += ent('/sitemaps/persons-' + (i + 1) + '.xml', maxT(ch)); });
            body += '</sitemapindex>\n';
            xmlKeep(sm, k, body);
        }
        send(res, { status: 200, cc: CC_XML, xml: true, body });
    }
    async function sitemapChildRoute(req, res) {
        const site = siteOf(req);
        const m = /^(hubs|core|(titles|seasons|episodes|persons|lists)-([1-9]\d{0,2}))\.xml$/.exec(String(req.params.file || ''));
        const sm = await (m && m[2] && m[2] !== 'lists' ? sitemapsAll() : sitemaps());
        const list = !m ? null : m[2] ? sm[m[2]][Number(m[3]) - 1] : m[1] === 'hubs' ? sm.hubs : sm.core.length ? sm.core : null;
        if (!list) return send(res, { status: 404, cc: CC_404, xml: true, body: XML_HEAD + '<error>not found</error>\n' });
        const k = site + '|' + m[0];
        let body = sm.xml.get(k);
        if (!body) { body = urlset(site, list); xmlKeep(sm, k, body); }
        send(res, { status: 200, cc: CC_XML, xml: true, body });
    }

    // ---------- 给 server.js 的两个同步小工具 ----------
    // ?play=<片名> → 落地页绝对地址(没有 → null)。内存里有就用;
    //   内存里没有(或过期了)就当场查库(两次走索引的小查询,微秒级)—— 以前推到下一轮事件循环才查,
    //   爬虫第一次来(缓存是冷的)拿到的 canonical 指向 /?play= 自己
    function canonicalForPlaySync(name, siteUrl) {
        const nk = norm(String(name == null ? '' : name).slice(0, 200));
        if (!nk) return null;
        let hit = canon.get(nk);
        if (!(hit && now() - hit.at < (hit.p ? opts.canonPosMs : opts.canonNegMs) && now() >= hit.at)) hit = { p: pathForNk(nk), at: now() };
        canon.delete(nk); canon.set(nk, hit);
        while (canon.size > opts.canonMax) canon.delete(canon.keys().next().value);
        return hit.p ? (cleanSite(siteUrl) || defaultSite()) + hit.p : null;
    }
    // 首页(SPA)#app 后面那一块可抓取的目录:真 H1 + 四个分类各 homePerCat 部最近更新的片子 + 今日更新 / 列表页链接;10 分钟一换;没有 → ''
    function homeHtml(siteUrl) {
        const k = cleanSite(siteUrl) || '-';
        const hit = homeC.get(k);
        if (hit && now() - hit.at < opts.homeMs && now() >= hit.at) return hit.html;
        let h = '';
        try { h = buildHome(); } catch (e) { h = ''; }
        if (homeC.size > 20) homeC.clear();
        homeC.set(k, { html: h, at: h ? now() : now() - opts.homeMs + 30e3 });   // 空的(刚启动、片库还没读到)只记 30 秒
        return h;
    }
    function buildHome() {
        if (!dbOk() || !catalogReady()) return '';
        const per = Math.max(20, Math.min(40, opts.homePerCat));
        const cats = HUB_ORDER.map((c) => ({
            cat: c, items: q('SELECT type, id, name, year FROM seo_title WHERE cat = ? AND gone = 0 ORDER BY t DESC LIMIT ?').all(c, per).map((t) => ({ href: '/' + t.type + '/' + t.id, name: t.name, year: t.year })),
        }));
        return R.home({ cats, today: calOn(), nav: navOf() });
    }
    // 热播榜 + 主要的地区入口(只给能被收录的;入口页还没整理完 → [])
    function navOf() {
        const list = hub((h) => h.navLinks(), []);
        return (Array.isArray(list) ? list : []).filter((x) => x && typeof x.href === 'string' && x.href.startsWith('/') && x.label).slice(0, 24);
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
            + '.dg-seo-foot p{margin:0}.dg-seo-foot a{display:inline-block;min-height:24px;line-height:24px;color:var(--text-4,#ccc);text-decoration:none;margin-right:14px;white-space:nowrap}.dg-seo-foot a:hover{text-decoration:underline}</style>'
            + '<nav class="dg-seo-foot" aria-label="影视导航"><p>';
        if (calToday) h += '<a href="/today">今日更新</a>';
        for (const c of cats) h += '<a href="/category/' + c + '">最新' + LABEL[c] + '</a>';
        for (const x of navOf()) h += '<a href="' + esc(x.href) + '">' + esc(x.label) + '</a>';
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
        app.get('/tv/:id(\\d+)/season/:n(\\d+)', wrap(seasonRoute));
        app.get('/tv/:id(\\d+)/:season(\\d+)/:ep(\\d+)', wrap(episodeRoute));
        app.get('/sitemap.xml', wrap(sitemapIndexRoute));
        app.get('/sitemap-all.xml', wrap(sitemapIndexRoute));
        app.get('/sitemaps/:file', wrap(sitemapChildRoute));
        app.get('/today', wrap(todayRoute));
        app.get('/category/:slug', wrap(categoryRoute));
        // /list/:slug、/genre/:slug、/top、/top/:slug、/person/:id(和上面的都不重叠)
        if (hubs) { try { hubs.install(app); } catch (e) { log('入口页路由注册失败:', e && e.message); } }
    }
    function start() {
        if (timer || stopped) return;
        first = setTimeout(() => { tick(); }, opts.firstDelayMs);
        if (first.unref) first.unref();
        timer = setInterval(() => { tick(); }, opts.tickMs);
        if (timer.unref) timer.unref();
        hub((h) => h.start(), null);
    }
    function stop() {
        stopped = true;
        clearInterval(timer); clearTimeout(first); timer = null;
        if (urlTimer) { clearTimeout(urlTimer); urlTimer = null; }
        hub((h) => h.stop(), null);
    }
    function status() {
        const out = { enabled: !!dbOk(), tmdb: !!tmdbGet, running, budget: Object.assign({}, budget), catalog: catalogReady(), blocked: blockMap().size, urlsPending: urlPend.size };
        out.hubs = hubs ? hub((h) => h.status(), { error: 'status failed' }) : null;
        if (!out.enabled) return out;
        try {
            out.cands = q('SELECT st, count(*) AS n FROM seo_cand GROUP BY st').all();
            out.titles = q('SELECT cat, count(*) AS n FROM seo_title WHERE gone = 0 GROUP BY cat').all();
            out.episodes = (q('SELECT count(*) AS n FROM seo_ep').get() || {}).n || 0;
            out.seasons = (q('SELECT count(*) AS n FROM seo_season WHERE ok = 1').get() || {}).n || 0;
            out.misses = (q('SELECT count(*) AS n FROM seo_miss').get() || {}).n || 0;
            out.ondemand = (q("SELECT count(*) AS n FROM seo_cand WHERE st = 'ok' AND src = 'ondemand'").get() || {}).n || 0;
        } catch (e) { out.error = e.message; }
        return out;
    }
    function _clearCaches() { pages.clear(); foot.clear(); homeC.clear(); canon.clear(); lru.clear(); lruBytes = 0; smapClear(); tables = { at: 0, set: new Set() }; catalog = { at: 0, ok: false }; tiMemo.clear(); tiEdge = null; blockDb = null; }

    return {
        install, canonicalForPlaySync, footerHtml, homeHtml, onUrls, hubPaths, block, unblock, blocked, start, stop, tick, status, hubs,
        _clearCaches, _trimTmdb: trimTmdb, _flushUrls: flushUrls, _detail: detail, _season: season,
    };
}

module.exports = createSeo;
module.exports.createSeo = createSeo;
module.exports.epRange = epRange;
module.exports.epPageOk = epPageOk;
module.exports.searchKw = searchKw;
