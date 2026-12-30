#!/usr/bin/env node
// 🗂️ SEO 入口页(lib/seo/hubs.js)回归(离线、零网络:内存 SQLite + 假 TMDB + 本机临时端口的 express):
//   node scripts/seo-hubs-test.mjs
//  ① 纯函数:地区(合拍片按原语言挑)/ 类型(英文组合类型 → 中文)/ 热播分 / 备注整理
//  ② seo_meta 派生:地区 / 类型 / 演员 / 热度(详情或搜索缓存)/ 片源数;gone / 下架 / 分类不认得的不要;没变的下一轮不重算
//  ③ 每种入口页:title / canonical / robots / H1 / 简介 60~120 字 / ItemList / 面包屑 / 翻页(48 一页、rel prev / next、超出 404)
//     不足 12 部 → 200 + noindex 且不进 sitemapEntries;不认得的地址 404;第一次整理完之前 503;
//     重启后(库里有上一轮的 seo_meta)入口页 / 演员页马上能用,不再 503
//  ④ 热播榜按公式排、简介写明口径和日期;⑤ 演员页门槛(≥ 3 部)、自己的 TMDB 额度(每天 / 间隔)、TMDB 404 → 演员页 404
//  ⑥ linksForTitle / navLinks 只给能被收录的;⑦ Googlebot 与浏览器同一份;title 里没有「免费 / 无广告」,哪儿都没有「无广告」
//  ⑧ 下架马上生效;没有 sqlite / TMDB、老库没有 lines 列 / seo_block 表时退化
// 改 lib/seo/hubs*.js 后必跑。
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const Database = dep('better-sqlite3');
const express = dep('express');
const { createHubs, remarkText } = require(path.join(ROOT, 'lib/seo/hubs.js'));
const D = require(path.join(ROOT, 'lib/seo/hubs-defs.js'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 500))); } };

const DAY = 86400e3;
const NOW = Date.UTC(2026, 10, 28, 4, 0);   // 北京时间 2026-11-28 12:00
const SITE = 'https://e.show';
const GOOGLEBOT = 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const escapeHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const norm = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 120);
const ldOf = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((x) => JSON.parse(x[1]));
const graphOf = (html) => ldOf(html).flatMap((x) => x['@graph'] || [x]);
const titleOf = (html) => ((/<title>([^<]*)<\/title>/.exec(html) || [])[1] || '');
const descOf = (html) => ((/<meta name="description" content="([^"]*)">/.exec(html) || [])[1] || '');
const canonOf = (html) => ((/<link rel="canonical" href="([^"]*)">/.exec(html) || [])[1] || '');
const robotsOf = (html) => ((/<meta name="robots" content="([^"]*)">/.exec(html) || [])[1] || '');
const h1Of = (html) => ((/<h1>([\s\S]*?)<\/h1>/.exec(html) || [])[1] || '').replace(/<[^>]+>/g, '');
const leadOf = (html) => ((/<p class="lead">([^<]*)<\/p>/.exec(html) || [])[1] || '').replace(/&amp;/g, '&');
const cardHrefs = (html) => [...html.matchAll(/<li>(?:<span class="no[^"]*">\d+<\/span>)?<a href="(\/(?:tv|movie)\/\d+)">/g)].map((m) => m[1]);
const clen = (s) => Array.from(s).length;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('① 纯函数');
{
    ok(D.regionsOf(['CN']).join() === 'CN', '单一产地原样');
    ok(D.regionsOf(['CN', 'US'], 'The Meg', 'en').join() === 'US', '合拍片:原语言英语 → 只算欧美', D.regionsOf(['CN', 'US'], 'The Meg', 'en'));
    ok(D.regionsOf(['CN', 'HK', 'TW', 'US'], '卧虎藏龙', 'zh').join() === 'CN,HK,TW', '合拍片:原语言汉语 → 两岸三地,不算美国', D.regionsOf(['CN', 'HK', 'TW', 'US'], '卧虎藏龙', 'zh'));
    ok(D.regionsOf(['HK', 'CN'], '无间道', 'cn').join() === 'HK,CN', '粤语(TMDB 的 cn)→ 香港 + 大陆');
    ok(D.regionsOf(['KR', 'US'], '기생충', '').join() === 'KR', '没原语言:看原名的文字(韩文)');
    ok(D.regionsOf(['FR', 'EG'], 'Le Film', 'ar').join() === 'FR' || D.regionsOf(['FR', 'EG'], 'Le Film', 'ar').length === 1, '一个都对不上 → 只留第一个');
    ok(D.regionsOf(['cn', 'XYZ', 7]).length === 0, '乱填的产地码不要');
    const m1 = D.regionMask('tv', 'tv', 'CN');
    ok(((m1 >>> D.REGION_BY_SLUG.get('cn-tv').bit) & 1) === 1 && ((m1 >>> D.REGION_BY_SLUG.get('cn-movie').bit) & 1) === 0, '国产剧只进 cn-tv');
    const m2 = D.regionMask('movie', 'movie', 'US');
    ok(((m2 >>> D.REGION_BY_SLUG.get('us-movie').bit) & 1) === 1 && ((m2 >>> D.REGION_BY_SLUG.get('us-tv').bit) & 1) === 0, '美国电影进欧美电影、不进美剧');
    ok(((D.regionMask('movie', 'movie', 'GB') >>> D.REGION_BY_SLUG.get('us-movie').bit) & 1) === 1, '英国电影也算欧美电影');
    ok(((D.regionMask('movie', 'anime', 'JP') >>> D.REGION_BY_SLUG.get('jp-anime').bit) & 1) === 1, '日本动画电影进日本动漫');
    ok(D.regionMask('movie', 'tv', 'CN') === 0, '分类和类型对不上的不进(电影标成电视剧)');
    ok(D.genreIds([{ id: 10765, name: 'Sci-Fi & Fantasy' }, { id: 0, name: 'Mystery' }, { id: 0, name: '剧情' }, { id: 18, name: '剧情' }]).join() === '10765,9648,18', '类型:按 id / 英文名 / 中文名认,去重');
    ok(D.genreNames([10765, 10759, 10768]).join() === '科幻奇幻,动作冒险,战争政治', '组合类型 → 中文');
    const gk = D.genreMask('tv', 'tv', '10765');
    ok(((gk >>> D.GENRE_BY_SLUG.get('kehuan-tv').bit) & 1) === 1, 'Sci-Fi & Fantasy 剧进科幻剧');
    const gd = D.genreMask('movie', 'anime', '16');
    ok(((gd >>> D.GENRE_BY_SLUG.get('donghua-movie').bit) & 1) === 1 && D.genreMask('tv', 'anime', '16') === 0, '动画电影:分类 anime 的电影进,动漫剧集不进');
    ok(((D.genreMask('movie', 'movie', '28') >>> D.GENRE_BY_SLUG.get('dongzuo-movie').bit) & 1) === 1 && ((D.genreMask('movie', 'movie', '28') >>> D.GENRE_BY_SLUG.get('dongzuo-tv').bit) & 1) === 0, '动作电影只进 dongzuo-movie');
    const s0 = D.hotScore(100, NOW, 1, NOW), s21 = D.hotScore(100, NOW - 21 * DAY, 1, NOW), s5 = D.hotScore(100, NOW, 5, NOW), sNo = D.hotScore(0, NOW, 1, NOW);
    ok(Math.abs(s0 - Math.log(101)) < 1e-9 && Math.abs(s21 / s0 - 0.65) < 1e-9 && Math.abs(s5 / s0 - 1.6) < 1e-9 && sNo > 0 && sNo < D.hotScore(1, NOW, 1, NOW), '热播分:热度取对数、21 天新近度减半、每多一个站 +15%、没热度排后面', [s0, s21, s5, sNo]);
    ok(remarkText('更新至第08集') === '更新至第8集' && remarkText('第20261128期') === '2026-11-28期' && remarkText('HD') === '' && remarkText('1080P') === '', '备注整理');
    ok(D.roleText('范闲') === '饰 范闲' && D.roleText('Fan Xian') === '' && D.roleText('Li Bai (voice)') === '配音', '角色名:只显示中文的');
    ok(D.personName({ zh: '肖战', name: 'Xiao Zhan' }, 'Xiao Zhan') === '肖战' && D.personName({ name: 'Li Si', aka: ['李四'] }, 'Li Si') === '李四'
        && D.personName({ name: 'Wang', aka: ['張三', '张三'] }, '') === '张三' && D.personName(null, '胡歌') === '胡歌', '演员名:简体译名 → 中文名 → 又名里不像繁体的');
}

// ---------- 假数据:按 lib/seo/index.js 现在写的样子 ----------
const SCHEMA = `
CREATE TABLE seo_cand (nk TEXT PRIMARY KEY, name TEXT NOT NULL, cat TEXT NOT NULL DEFAULT '', year INTEGER NOT NULL DEFAULT 0, t INTEGER NOT NULL DEFAULT 0,
    n INTEGER NOT NULL DEFAULT 0, src TEXT NOT NULL DEFAULT '', play INTEGER NOT NULL DEFAULT 0, pri INTEGER NOT NULL DEFAULT 0, hint INTEGER NOT NULL DEFAULT 0,
    st TEXT NOT NULL DEFAULT '', tried INTEGER NOT NULL DEFAULT 0, mtype TEXT NOT NULL DEFAULT '', mid INTEGER NOT NULL DEFAULT 0, season INTEGER NOT NULL DEFAULT 0,
    mname TEXT NOT NULL DEFAULT '', myear INTEGER NOT NULL DEFAULT 0, mposter TEXT NOT NULL DEFAULT '', mcat TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE INDEX seo_cand_m ON seo_cand (mtype, mid);
CREATE TABLE seo_title (type TEXT NOT NULL, id INTEGER NOT NULL, nk TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, year INTEGER NOT NULL DEFAULT 0, cat TEXT NOT NULL,
    play TEXT NOT NULL, poster TEXT NOT NULL DEFAULT '', t INTEGER NOT NULL DEFAULT 0, gone INTEGER NOT NULL DEFAULT 0 @@COLS@@, PRIMARY KEY (type, id)) WITHOUT ROWID;
CREATE INDEX seo_title_t ON seo_title (gone, t);
CREATE TABLE seo_tmdb (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE cal_items (day TEXT NOT NULL, nk TEXT NOT NULL, title TEXT NOT NULL, cat TEXT NOT NULL, remarks TEXT NOT NULL DEFAULT '', ep INTEGER NOT NULL DEFAULT 0,
    pic TEXT NOT NULL DEFAULT '', year INTEGER NOT NULL DEFAULT 0, area TEXT NOT NULL DEFAULT '', t INTEGER NOT NULL DEFAULT 0, sites TEXT NOT NULL DEFAULT '', n INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (day, nk)) WITHOUT ROWID;
CREATE INDEX cal_items_nk ON cal_items (nk, day);`;
const NEW_COLS = ", ns INTEGER NOT NULL DEFAULT 0, lines INTEGER NOT NULL DEFAULT 0, area TEXT NOT NULL DEFAULT '', g TEXT NOT NULL DEFAULT '', mh TEXT NOT NULL DEFAULT '', mt INTEGER NOT NULL DEFAULT 0";
const BLOCK = "CREATE TABLE seo_block (type TEXT NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (type, id)) WITHOUT ROWID;";

function makeDb(newSchema) {
    const db = new Database(':memory:');
    db.exec(SCHEMA.replace('@@COLS@@', newSchema ? NEW_COLS : ''));
    if (newSchema) db.exec(BLOCK);
    return db;
}
// 一部片子:seo_title + 详情缓存(trimDetail 的样子,演员带 TMDB 人物 id)+ seo_cand(n = 几个站)
function seed(db, newSchema) {
    const list = [];
    const insT = newSchema
        ? db.prepare('INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, gone, lines) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        : db.prepare('INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, gone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insD = db.prepare('INSERT INTO seo_tmdb (k, v, at) VALUES (?, ?, ?)');
    const insC = db.prepare(`INSERT INTO seo_cand (nk, name, cat, year, t, n, src, play, st, tried, mtype, mid, mname, myear, mcat, at) VALUES (?, ?, ?, ?, ?, ?, 'cal', 1, 'ok', ?, ?, ?, ?, ?, ?, ?)`);
    const T = (x) => {
        const o = Object.assign({ type: 'tv', cat: 'tv', countries: ['CN'], lang: 'zh', genres: [{ id: 18, name: '剧情' }], cast: [], n: 1, gone: 0, detail: true }, x);
        o.play = o.play || o.name;
        if (newSchema) insT.run(o.type, o.id, norm(o.name), o.name, o.year, o.cat, o.play, '/p' + o.id + '.jpg', o.t, o.gone, o.n);
        else insT.run(o.type, o.id, norm(o.name), o.name, o.year, o.cat, o.play, '/p' + o.id + '.jpg', o.t, o.gone);
        if (o.detail) {
            const d = { type: o.type, id: o.id, name: o.name, orig: o.orig || o.name, overview: '简介', date: o.year + '-03-01', poster: '/p' + o.id + '.jpg', genres: o.genres,
                countries: o.countries, cast: o.cast.map(([id, name, role]) => ({ id, name, role: role || '' })), lang: o.lang };
            if (o.pop != null) d.pop = o.pop;
            insD.run(o.type + ':' + o.id, JSON.stringify(d), NOW - DAY);
        }
        insC.run(norm(o.play), o.play, o.cat, o.year, o.t, o.n, NOW, o.type, o.id, o.name, o.year, o.cat, NOW);
        list.push(o);
        return o;
    };
    // 60 部国产剧(两页):13 部 2025、13 部 2024,其余 2018~2023;前 14 部悬疑、5 部 Sci-Fi & Fantasy
    for (let i = 0; i < 60; i++) {
        const year = i < 13 ? 2025 : i < 26 ? 2024 : 2018 + (i % 6);
        const genres = [{ id: 18, name: '剧情' }];
        if (i < 14) genres.push({ id: 9648, name: '悬疑' });
        if (i >= 20 && i < 25) genres.push({ id: 10765, name: 'Sci-Fi & Fantasy' });
        const cast = [];
        if (i < 3) cast.push([9001, '肖战', '魏无羡']);
        if (i === 0 || i === 4) cast.push([9002, '王二', 'Wang Er']);
        if (i >= 5 && i < 8) cast.push([9003, '张三', '']);
        if (i >= 8 && i < 11) cast.push([9004, 'Li Si', 'Li Si (voice)']);
        if (i >= 11 && i < 14) cast.push([9005, '赵五', '']);
        const name = i === 5 ? '雪中<悍刀>行&"' : i === 6 ? 'X</script><script>alert(1)</script>' : '国产剧' + (1000 + i);
        T({ id: 1000 + i, name, year, genres, cast, t: NOW - i * 3600e3, pop: i === 0 ? null : 10 + ((i * 37) % 50), n: 1 + (i % 4) });
    }
    T({ id: 1100, name: '没了的剧', year: 2025, t: NOW, gone: 1 });
    T({ id: 1101, name: '下架的剧', year: 2025, t: NOW, gone: 2 });
    T({ id: 1102, name: '名单里下架的剧', year: 2025, t: NOW, cast: [[9003, '张三', '']] });   // seo_title 还没改成 2,但 seo_block 里有
    T({ id: 1103, name: '没详情的剧', year: 2025, t: NOW - 100 * DAY, detail: false });
    T({ id: 1104, name: '纪录片', year: 2025, cat: 'doc', t: NOW });
    for (let i = 0; i < 3; i++) T({ id: 2000 + i, name: '韩剧' + i, year: 2025, countries: ['KR'], lang: 'ko', t: NOW - (100 + i) * 3600e3, pop: 30 + i });
    // 13 部国产电影(12 部动作片)+ 一部演员 9001 的电影
    for (let i = 0; i < 13; i++) T({ type: 'movie', cat: 'movie', id: 5000 + i, name: '国产电影' + i, year: 2023, genres: [{ id: i < 12 ? 28 : 18, name: i < 12 ? '动作' : '剧情' }], t: NOW - (200 + i) * 3600e3, pop: 5 + i, cast: i === 0 ? [[9001, '肖战', '']] : [] });
    T({ type: 'movie', cat: 'movie', id: 5100, name: '巨齿鲨', orig: 'The Meg', lang: 'en', countries: ['CN', 'US'], year: 2018, genres: [{ id: 28, name: '动作' }], t: NOW - 300 * 3600e3, pop: 40 });
    T({ type: 'movie', cat: 'movie', id: 5200, name: '无间道', lang: 'cn', countries: ['HK', 'CN'], year: 2002, genres: [{ id: 80, name: '犯罪' }], t: NOW - 301 * 3600e3, pop: 20 });
    T({ type: 'movie', cat: 'anime', id: 5300, name: '铃芽之旅', orig: 'すずめの戸締まり', lang: 'ja', countries: ['JP'], year: 2022, genres: [{ id: 16, name: '动画' }], t: NOW - 302 * 3600e3, pop: 60 });
    T({ id: 3000, cat: 'variety', name: '奔跑吧', year: 2014, genres: [{ id: 10764, name: '真人秀' }], t: NOW - 5 * 3600e3, pop: 15 });
    // 热度只在后台搜索缓存里(详情没存 pop):国产剧1000
    db.prepare('INSERT INTO seo_tmdb (k, v, at) VALUES (?, ?, ?)').run('q:' + norm('国产剧1000'), JSON.stringify([{ media_type: 'tv', id: 1000, popularity: 500 }, { media_type: 'movie', id: 1000, popularity: 1 }]), NOW);
    db.prepare("INSERT INTO cal_items (day, nk, title, cat, remarks, t) VALUES ('2026-11-28', ?, ?, 'tv', '更新至第08集', ?)").run(norm('国产剧1000'), '国产剧1000', NOW);
    db.prepare("INSERT INTO cal_items (day, nk, title, cat, remarks, t) VALUES ('2026-11-20', ?, ?, 'tv', '更新至第02集', ?)").run(norm('国产剧1000'), '国产剧1000', NOW - 8 * DAY);
    if (newSchema) db.prepare("INSERT INTO seo_block (type, id, name, reason, at) VALUES ('tv', 1102, '名单里下架的剧', '版权', ?)").run(NOW);
    return list;
}

// ---------- 假 TMDB(只有演员资料) ----------
const P = { calls: [], at: [] };
const PERSON = {
    9001: { id: 9001, name: 'Xiao Zhan', also_known_as: ['蕭戰', '肖战', 'Sean Xiao'], biography: '', profile_path: '/xz.jpg', birthday: '1991-10-05', place_of_birth: '重庆',
        known_for_department: 'Acting', popularity: 80, external_ids: { imdb_id: 'nm1234567', wikidata_id: 'Q123456' },
        translations: { translations: [{ iso_639_1: 'zh', iso_3166_1: 'CN', data: { name: '肖战', biography: '肖战，1991年10月5日出生于重庆市，中国内地男演员、歌手。<b>无广告</b>' } }] } },
    9003: { id: 9003, name: '张三', biography: '', external_ids: {} },
    9004: { id: 9004, name: 'Li Si', also_known_as: ['李四'], biography: 'English biography only.', external_ids: {} },
};
async function tmdbGet(p, params) {
    P.calls.push(p); P.at.push(Date.now());
    const m = /^\/person\/(\d+)$/.exec(p);
    if (m && PERSON[m[1]] && params && params.append_to_response === 'external_ids,translations') return JSON.parse(JSON.stringify(PERSON[m[1]]));
    const e = new Error('Request failed with status code 404'); e.response = { status: 404 }; throw e;
}

let now = NOW;
const db = makeDb(true);
const seeded = seed(db, true);
const logs = [];
const OPTS = { chunk: 7, gapMs: 0, personGapMs: 40, personDaily: 2, firstDelayMs: 1e9, everyMs: 1e9, personEveryMs: 1e9 };
const hubs = createHubs({ db: () => db, tmdbGet, getSiteUrl: () => SITE, escapeHtml, log: (...a) => logs.push(a.join(' ')), now: () => now, opts: OPTS });
const app = express();
hubs.install(app);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = 'http://127.0.0.1:' + server.address().port;
async function get(p, ua) {
    const r = await fetch(base + p, { headers: { 'user-agent': ua || CHROME }, redirect: 'manual' });
    return { status: r.status, headers: r.headers, body: await r.text() };
}

try {
    console.log('② 第一次整理完之前');
    {
        const r = await get('/list/cn-tv');
        ok(r.status === 503 && r.headers.get('retry-after') === '120' && robotsOf(r.body) === 'noindex,follow', '还没整理:503 + Retry-After(不回 noindex 的 200,免得被摘出索引)', r.status);
        ok((await get('/list/xx-tv')).status === 404, '还没整理:不认得的地址照样 404');
        ok(hubs.status().ready === false && hubs.sitemapEntries().length === 0 && hubs.navLinks().length === 0, '还没整理:status / sitemap / nav 都是空的');
    }

    console.log('② seo_meta 派生');
    ok(await hubs.rebuild() === true, '整理一轮');
    const meta = (type, id) => db.prepare('SELECT * FROM seo_meta WHERE type = ? AND id = ?').get(type, id);
    {
        const m = meta('tv', 1000);
        ok(m && m.regions === 'CN' && m.gids === '18,9648' && m.genres === '剧情,悬疑' && m.cat === 'tv' && m.year === 2025, '国产剧1000:地区 / 类型', m);
        ok(m && m.pop === 500, '详情没存热度 → 用后台搜索缓存里同一部的 popularity', m && m.pop);
        ok(m && JSON.parse(m.actors).map((a) => a[0]).join() === '9001,9002', '演员:人物 id + 名字', m && m.actors);
        ok(m && m.sites === 1, '片源数 = seo_title.lines');
        ok(meta('tv', 1020).genres === '剧情,科幻奇幻', 'Sci-Fi & Fantasy → 科幻奇幻', meta('tv', 1020).genres);
        ok(meta('movie', 5100).regions === 'US', '巨齿鲨(中美合拍、英语)→ 只算美国', meta('movie', 5100).regions);
        ok(meta('movie', 5200).regions === 'HK,CN', '无间道(粤语)→ 香港 + 大陆');
        ok(meta('tv', 1003).pop === 10 + ((3 * 37) % 50) && meta('tv', 1003).sites === 4, '详情里有 pop 就用详情的', meta('tv', 1003));
        ok(!meta('tv', 1100) && !meta('tv', 1101) && !meta('tv', 1102) && !meta('tv', 1104), 'gone = 1 / gone = 2 / seo_block 里的 / 分类不认得的不进 seo_meta');
        ok(meta('tv', 1103) && meta('tv', 1103).regions === '' && meta('tv', 1103).actors === '[]', '没详情缓存的:有一行,只是没地区 / 类型 / 演员');
        const n = db.prepare('SELECT count(*) AS n FROM seo_meta').get().n;
        const want = seeded.filter((x) => !x.gone && x.id !== 1102 && x.cat !== 'doc').length;
        ok(n === want && hubs.status().meta === want, 'seo_meta 条数(分块 7 行一块也一个不漏)', [n, want]);
        ok(db.prepare('SELECT count(*) AS n FROM seo_pcast WHERE pid = 9003').get().n === 3, '下架的那部不算进演员作品(张三剩 3 部)');
        ok(hubs.status().lastBuild.full === true && hubs.status().lastBuild.up === want, '第一轮整体算', hubs.status().lastBuild);
        await hubs.rebuild();
        ok(hubs.status().lastBuild.up === 0 && hubs.status().lastBuild.full === false, '第二轮:什么都没变 → 一部都不重算(不解析 JSON)', hubs.status().lastBuild);
        const plan = db.prepare('EXPLAIN QUERY PLAN SELECT pid, count(*) AS n, max(t) AS mt, max(name) AS name FROM seo_pcast WHERE pid > ? GROUP BY pid ORDER BY pid LIMIT ?').all(0, 5).map((r) => r.detail).join(' | ');
        ok(!/TEMP B-TREE/.test(plan), '按演员分组用主键顺序(不建临时表,分块真的分得开)', plan);
    }

    console.log('③ 地区入口 /list/cn-tv(两页)');
    {
        const r = await get('/list/cn-tv');
        ok(r.status === 200 && titleOf(r.body) === '国产剧在线观看 - 2026最新国产电视剧大全 | E视界', 'title', titleOf(r.body));
        ok(canonOf(r.body) === SITE + '/list/cn-tv' && robotsOf(r.body).startsWith('index,follow'), 'canonical 自己 + 可收录');
        ok(h1Of(r.body) === '国产剧', 'H1', h1Of(r.body));
        const lead = leadOf(r.body);
        ok(clen(lead) >= 60 && clen(lead) <= 120 && /共 60 部/.test(lead) && /最近更新时间排列/.test(lead) && /更新于 2026年11月28日/.test(lead), '简介 60~120 字:是什么 / 怎么排 / 哪天更新', [clen(lead), lead]);
        ok(descOf(r.body).startsWith('免费在线观看') && !/无广告/.test(descOf(r.body)), '描述可以「免费在线观看」开头,不说无广告');
        const nm = (h) => (h.match(/<span class="t">([^<]*)<\/span>/g) || []).slice(0, 2).map((x) => '《' + x.replace(/<[^>]*>/g, '') + '》').join('');
        ok(descOf(r.body).includes('多条线路可选。刚更新的有' + nm(r.body)) && clen(descOf(r.body)) >= 90 && clen(descOf(r.body)) <= 155, '描述末尾列这一页前几部,90~155 字', [clen(descOf(r.body)), descOf(r.body)]);
        const hrefs = cardHrefs(r.body);
        ok(hrefs.length === 48 && hrefs[0] === '/tv/1000' && hrefs[1] === '/tv/1001', '第一页 48 部,按最近更新排(刚更新的在前)', hrefs.slice(0, 3));
        const g = graphOf(r.body);
        const il = g.find((x) => x['@type'] === 'ItemList');
        ok(il && il.itemListElement.length === 48 && il.itemListElement[0].position === 1 && il.itemListElement[0].url === SITE + '/tv/1000', 'JSON-LD ItemList', il && il.itemListElement[0]);
        const bc = g.find((x) => x['@type'] === 'BreadcrumbList');
        ok(bc && bc.itemListElement.map((x) => x.name).join('›') === '首页›电视剧›国产剧' && bc.itemListElement[1].item === SITE + '/category/tv', '面包屑 首页 › 电视剧 › 国产剧', bc);
        ok(/<nav class="bc"[^>]*><a href="\/">首页<\/a> › <a href="\/category\/tv">电视剧<\/a> › <span>国产剧<\/span><\/nav>/.test(r.body), '面包屑看得见');
        ok(r.body.includes('<link rel="next" href="' + SITE + '/list/cn-tv?page=2">') && !r.body.includes('rel="prev"'), '第一页:rel next,没有 prev');
        ok(r.body.includes('<small>2025 · 中国大陆 · 更新至第8集</small>'), '卡片:年份 · 地区 · 最近更新(资源站备注整理过)');
        ok(r.body.includes('src="/api/tmdb-image/w342/p1000.jpg"'), '海报走 /api/tmdb-image/w342');
        ok(r.body.includes('href="/list/2025-cn-tv"') && r.body.includes('href="/genre/xuanyi-tv"') && !r.body.includes('href="/list/kr-tv"'), '兄弟入口:能被收录的年份 / 类型;不够 12 部的韩剧不链');
        ok(r.body.includes('雪中&lt;悍刀&gt;行&amp;&quot;') && !r.body.includes('<悍刀>') && !r.body.includes('<script>alert(1)'), '片名转义;JSON-LD 里的 </script> 闭合不了标签');
        ok(r.headers.get('cache-control').includes('max-age=600'), 'Cache-Control');
        const p2 = await get('/list/cn-tv?page=2');
        ok(p2.status === 200 && canonOf(p2.body) === SITE + '/list/cn-tv?page=2' && titleOf(p2.body) === '国产剧在线观看 - 2026最新国产电视剧大全（第2页） | E视界', '第二页:自己的 canonical / title', [canonOf(p2.body), titleOf(p2.body)]);
        ok(p2.body.includes('<link rel="prev" href="' + SITE + '/list/cn-tv">') && !p2.body.includes('<link rel="next"'), '第二页:rel prev 指第一页(不带 ?page=1)');
        const il2 = graphOf(p2.body).find((x) => x['@type'] === 'ItemList');
        ok(cardHrefs(p2.body).length === 12 && il2.itemListElement[0].position === 49, '第二页 12 部,名次从 49 接着排', il2 && il2.itemListElement[0]);
        ok(descOf(p2.body) !== descOf(r.body), '第二页描述和第一页不一样');
        ok((await get('/list/cn-tv?page=3')).status === 404 && (await get('/list/cn-tv?page=0')).status === 404 && (await get('/list/cn-tv?page=abc')).status === 404
            && (await get('/list/cn-tv?page=1&page=2')).status === 404, '超出页数 / 乱填 page → 404');
        const p1 = await get('/list/cn-tv?page=1');
        ok(p1.status === 200 && canonOf(p1.body) === SITE + '/list/cn-tv', '?page=1 的 canonical 是不带参数的');
    }

    console.log('③ 年份 / 类型 / 不够数 / 不认得');
    {
        const r = await get('/list/2025-cn-tv');
        ok(r.status === 200 && titleOf(r.body) === '2025年国产剧在线观看 - 2025国产电视剧全集 | E视界' && h1Of(r.body) === '2025年国产剧', '年份入口 title / H1', titleOf(r.body));
        ok(robotsOf(r.body).startsWith('index'), '13 部 → 可收录');
        const hrefs = cardHrefs(r.body);
        const sc = (id) => { const m = meta('tv', id); return D.hotScore(m.pop, m.t, m.sites, NOW); };
        const exp = seeded.filter((x) => x.type === 'tv' && x.year === 2025 && x.cat === 'tv' && !x.gone && x.id < 1100).map((x) => x.id).sort((a, b) => sc(b) - sc(a));
        ok(hrefs.join() === exp.map((id) => '/tv/' + id).join(), '年份入口按热播分排', [hrefs.slice(0, 4), exp.slice(0, 4)]);
        ok(clen(leadOf(r.body)) >= 60 && clen(leadOf(r.body)) <= 120 && /2025年首播/.test(leadOf(r.body)) && /按热度排列/.test(leadOf(r.body)), '年份简介', leadOf(r.body));
        const bc = graphOf(r.body).find((x) => x['@type'] === 'BreadcrumbList');
        ok(bc.itemListElement.map((x) => x.name).join('›') === '首页›电视剧›国产剧›2025年国产剧', '年份面包屑经过地区入口');
        const g = await get('/genre/xuanyi-tv');
        ok(g.status === 200 && titleOf(g.body) === '悬疑剧在线观看 - 2026最新悬疑电视剧大全 | E视界' && cardHrefs(g.body).length === 14 && robotsOf(g.body).startsWith('index'), '类型入口 /genre/xuanyi-tv', titleOf(g.body));
        ok(clen(leadOf(g.body)) >= 60 && clen(leadOf(g.body)) <= 120 && leadOf(g.body).includes('「悬疑」'), '类型简介写明 TMDB 类型', leadOf(g.body));
        const kh = await get('/genre/kehuan-tv');
        ok(kh.status === 200 && cardHrefs(kh.body).length === 5 && robotsOf(kh.body) === 'noindex,follow' && clen(leadOf(kh.body)) <= 120, '科幻剧(Sci-Fi & Fantasy)5 部 → 200 + noindex', [cardHrefs(kh.body).length, clen(leadOf(kh.body))]);
        const dz = await get('/genre/dongzuo-movie');
        ok(dz.status === 200 && titleOf(dz.body) === '动作电影在线观看 - 2026最新动作片大全 | E视界' && cardHrefs(dz.body).length === 13 && cardHrefs(dz.body).includes('/movie/5100'), '动作电影(含合拍片)', [titleOf(dz.body), cardHrefs(dz.body).length]);
        const dh = await get('/genre/donghua-movie');
        ok(dh.status === 200 && cardHrefs(dh.body).join() === '/movie/5300', '动画电影:分类 anime 的电影');
        const kr = await get('/list/kr-tv');
        ok(kr.status === 200 && robotsOf(kr.body) === 'noindex,follow' && cardHrefs(kr.body).length === 3, '韩剧 3 部 → 200 + noindex,follow', robotsOf(kr.body));
        const cm = await get('/list/cn-movie');
        ok(cm.status === 200 && cardHrefs(cm.body).length === 14 && !cardHrefs(cm.body).includes('/movie/5100') && cardHrefs(cm.body).includes('/movie/5200'), '国产电影:不含《巨齿鲨》,含港陆合拍的《无间道》', cardHrefs(cm.body));
        ok(cardHrefs((await get('/list/us-movie')).body).includes('/movie/5100') && cardHrefs((await get('/list/hk-movie')).body).includes('/movie/5200'), '巨齿鲨进欧美电影、无间道进香港电影');
        ok(titleOf(cm.body) === '国产电影在线观看 - 2026最新国产电影大全 | E视界', '国产电影 title', titleOf(cm.body));
        const old = await get('/list/2019-cn-tv');
        ok(old.status === 200 && robotsOf(old.body) === 'noindex,follow', '6 年前的年份:地址能打开但不收录');
        for (const p of ['/list/2016-cn-tv', '/list/2027-cn-tv', '/list/xx-tv', '/list/cn-doc', '/list/cn-tv-x', '/genre/nope', '/genre/xuanyi', '/top/bad', '/top/cn-doc', '/person/abc', '/person/0', '/person/9999999999']) {
            const x = await get(p);
            ok(x.status === 404 && robotsOf(x.body) === 'noindex,follow', '不认得 → 404:' + p, x.status);
        }
        ok((await get('/top?page=2')).status === 404, '热播榜只有一页');
    }

    console.log('④ 热播榜');
    {
        const r = await get('/top');
        const hrefs = cardHrefs(r.body);
        const all = db.prepare('SELECT m.type, m.id, m.pop, m.t, m.sites FROM seo_meta m').all();
        const exp = all.map((m) => ({ h: '/' + m.type + '/' + m.id, s: D.hotScore(m.pop, m.t, m.sites, NOW) })).sort((a, b) => b.s - a.s).slice(0, 100).map((x) => x.h);
        ok(r.status === 200 && hrefs.length === 81 && hrefs.join() === exp.join(), '/top 按热播分排(热度 × 新近度 × 片源数),一页放完', [hrefs.length, exp.length]);
        ok(hrefs[0] === '/tv/1000', '搜索缓存里热度 500 的排第一');
        ok(titleOf(r.body) === '热播榜 - 2026最新热门电视剧、电影、动漫、综艺排行 | E视界', '/top title', titleOf(r.body));
        const lead = leadOf(r.body);
        ok(/TMDB 热度/.test(lead) && /新近度/.test(lead) && /片源数量/.test(lead) && /更新于 2026年11月28日/.test(lead) && clen(lead) >= 60 && clen(lead) <= 120, '榜单简介写明口径和日期(茶杯狐式)', [clen(lead), lead]);
        ok(/<ol class="grid"><li><span class="no hi">1<\/span>/.test(r.body), '名次看得见');
        const il = graphOf(r.body).find((x) => x['@type'] === 'ItemList');
        ok(il && il.itemListOrder === 'https://schema.org/ItemListOrderDescending' && il.itemListElement.length === hrefs.length && hrefs.length <= 100, '榜单 ItemList ≤ 100');
        const tv = await get('/top/tv');
        ok(tv.status === 200 && titleOf(tv.body) === '电视剧热播榜 - 2026最新热门电视剧排行前64名在线观看 | E视界' && cardHrefs(tv.body).every((h) => h.startsWith('/tv/')) && cardHrefs(tv.body).includes('/tv/1103'), '/top/tv(没详情的也在分类榜里)', titleOf(tv.body));
        ok(cardHrefs(tv.body).length === 64 && cardHrefs(tv.body).includes('/tv/2000') && !cardHrefs(tv.body).includes('/tv/3000'), '电视剧榜:国产 + 韩剧,不含综艺', cardHrefs(tv.body).length);
        const mv = await get('/top/movie');
        ok(mv.status === 200 && cardHrefs(mv.body).every((h) => h.startsWith('/movie/')) && !cardHrefs(mv.body).includes('/movie/5300'), '/top/movie(动画电影在动漫榜)');
        ok(cardHrefs((await get('/top/anime')).body).join() === '/movie/5300', '/top/anime');
        const kr = await get('/top/kr-tv');
        ok(kr.status === 200 && titleOf(kr.body) === '韩剧热播榜 - 2026最新韩剧排行前3名在线观看 | E视界' && robotsOf(kr.body) === 'noindex,follow', '韩剧热播榜:3 部 → noindex', titleOf(kr.body));
        const cn = await get('/top/cn-tv');
        ok(cn.status === 200 && robotsOf(cn.body).startsWith('index') && graphOf(cn.body).find((x) => x['@type'] === 'BreadcrumbList').itemListElement.map((x) => x.name).join('›') === '首页›热播榜›电视剧热播榜›国产剧热播榜', '国产剧热播榜面包屑');
    }

    console.log('⑤ 演员页');
    {
        ok((await get('/person/9002')).status === 404, '只有 2 部的演员 → 404');
        ok((await get('/person/12345')).status === 404, '不认识的演员 → 404');
        P.calls = []; P.at = [];
        const r = await get('/person/9001');
        ok(r.status === 200 && titleOf(r.body) === '肖战主演的电视剧和电影 - 作品全集在线观看 | E视界' && h1Of(r.body) === '肖战', '演员页 title / H1(还没拉资料:用片库里的中文名)', [titleOf(r.body), h1Of(r.body)]);
        ok(cardHrefs(r.body).join() === '/tv/1000,/tv/1001,/tv/1002,/movie/5000', '作品按年份倒序、分电视剧 / 电影', cardHrefs(r.body));
        ok(r.body.includes('<h2>肖战主演的电视剧</h2>') && r.body.includes('<h2>肖战主演的电影</h2>') && r.body.includes('饰 魏无羡'), '分组标题 + 角色');
        const lead = leadOf(r.body);
        ok(clen(lead) >= 60 && clen(lead) <= 120 && lead.includes('电视剧 3 部、电影 1 部'), '演员简介', [clen(lead), lead]);
        const pn = graphOf(r.body).find((x) => x['@type'] === 'Person');
        ok(pn && pn.name === '肖战' && pn.sameAs.join() === 'https://www.themoviedb.org/person/9001', 'JSON-LD Person(资料没拉之前只有 TMDB 链接)', pn);
        // 打开页面 → 后台拉一批:这个人排最前,剩下的额度按作品多少 / id 接着拉(今天额度 2)
        for (let i = 0; i < 100 && (P.calls.length < 2 || hubs.status().personBusy); i++) await sleep(10);
        ok(P.calls.join() === '/person/9001,/person/9003', '打开还没资料的演员页 → 它排最前面去拉,额度剩下的接着拉别人', P.calls);
        ok(P.at[1] - P.at[0] >= 35, '两次之间 ≥ personGapMs', P.at[1] - P.at[0]);
        const r2 = await get('/person/9001');
        const pn2 = graphOf(r2.body).find((x) => x['@type'] === 'Person');
        ok(pn2 && pn2.sameAs.includes('https://www.imdb.com/name/nm1234567/') && pn2.sameAs.includes('https://www.wikidata.org/wiki/Q123456') && pn2.birthDate === '1991-10-05'
            && pn2.image === SITE + '/api/tmdb-image/w500/xz.jpg', '拉到资料:sameAs / 生日 / 头像', pn2);
        ok(r2.body.includes('<h2>肖战简介</h2>') && r2.body.includes('中国内地男演员') && r2.body.includes('&lt;b&gt;') && r2.body.includes('又名：Xiao Zhan / 蕭戰'), '中文简介(转义)+ 又名', r2.body.match(/又名：[^<]*/));
        ok(r2.body.includes('演员 · 1991年10月5日出生 · 重庆'), '信息行');
        ok(descOf(r.body).includes('共4部：') && descOf(r.body).includes('作品还有《') && descOf(r2.body).includes('含剧情简介、演员表和分集。') && descOf(r2.body).includes('中国内地男演员') && descOf(r2.body).includes('肖战：演员，1991年10月5日出生，重庆') && clen(descOf(r2.body)) <= 155,
            '描述:没资料时多列几部;有资料写简介,放得下再写职业 / 生日 / 出生地', [descOf(r.body), descOf(r2.body)]);
        ok(!/免费|无广告/.test(titleOf(r2.body)) && !/无广告/.test(r2.body), '演员页 title 不出现免费 / 无广告');
        ok(await hubs.personRun() === 0 && P.calls.length === 2 && hubs.status().budget.used === 2, '今天额度用完:不再拉', hubs.status().budget);
        const r4a = await get('/person/9004');
        ok(r4a.status === 200 && h1Of(r4a.body) === 'Li Si', '没拉到资料、片库里只有拼音名:先用拼音名出页');
        now = NOW + DAY;   // 第二天:额度重置
        const n2 = await hubs.personRun();
        ok(n2 === 2 && P.calls.slice(2).join() === '/person/9004,/person/9005', '第二天:接着拉剩下的', P.calls);
        const r4 = await get('/person/9004');
        ok(r4.status === 200 && h1Of(r4.body) === '李四' && titleOf(r4.body) === '李四主演的电视剧 - 作品全集在线观看 | E视界' && !r4.body.includes('English biography'), '只有拼音名:拉到资料后用又名里的中文名;英文简介不放', [h1Of(r4.body), titleOf(r4.body)]);
        ok(r4.body.includes('· 配音 ·') && !r4.body.includes('Li Si (voice)'), '英文角色名不显示,配音写「配音」');
        ok((await get('/person/9005')).status === 404 && !hubs.sitemapEntries().some((x) => x.loc === '/person/9005'), 'TMDB 说没这个人 → 演员页 404、不进站点地图');
        const h2 = createHubs({ db: () => db, tmdbGet, getSiteUrl: () => SITE, escapeHtml, now: () => now, opts: OPTS });
        ok(h2.status().budget.used === 2 && h2.status().budget.day === '2026-11-29', '额度记在库里(重启后照样算)', h2.status().budget);
        h2.stop();
        now = NOW;
        const r3 = await get('/person/9003');
        ok(r3.status === 200 && h1Of(r3.body) === '张三' && cardHrefs(r3.body).length === 3, '张三 3 部(下架的那部不算)→ 有页面');
    }

    console.log('⑥ sitemapEntries / linksForTitle / navLinks');
    {
        const sm = hubs.sitemapEntries();
        const locs = sm.map((x) => x.loc);
        for (const p of ['/top', '/top/tv', '/top/cn-tv', '/list/cn-tv', '/list/2025-cn-tv', '/list/2024-cn-tv', '/list/cn-movie', '/genre/xuanyi-tv', '/genre/juqing-tv', '/genre/dongzuo-movie', '/person/9001', '/person/9003', '/person/9004']) ok(locs.includes(p), 'sitemap 有 ' + p);
        ok(locs.includes('/list/2023-cn-movie'), 'sitemap 有 /list/2023-cn-movie(13 部)');
        for (const p of ['/list/kr-tv', '/top/kr-tv', '/genre/kehuan-tv', '/list/2019-cn-tv', '/list/2024-cn-movie', '/person/9002', '/person/9005', '/genre/donghua-movie']) ok(!locs.includes(p), 'sitemap 没有 ' + p + '(不够数 / 不收录)');
        ok(sm.every((x) => !x.lastmod || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/.test(x.lastmod)) && sm.find((x) => x.loc === '/list/cn-tv').lastmod === new Date(NOW).toISOString().replace(/\.\d{3}Z$/, '+00:00'), 'lastmod = 列表里最近一次更新(ISO)', sm.slice(0, 3));
        ok(locs.indexOf('/top') === 0 && locs.every((p) => p.startsWith('/')), '相对路径;热播榜在前');
        ok(hubs.sitemapEntries() === sm, '缓存着(同一个索引不重算)');
        const L = hubs.linksForTitle({ type: 'tv', id: 1000 });
        ok(L.regions.length === 1 && L.regions[0].href === '/list/cn-tv' && L.regions[0].label === '国产剧' && L.regions[0].text === '中国大陆', 'linksForTitle 地区', L.regions);
        ok(L.years.length === 1 && L.years[0].href === '/list/2025-cn-tv' && L.years[0].text === '2025', 'linksForTitle 年份', L.years);
        ok(L.genres.map((x) => x.href).join() === '/genre/juqing-tv,/genre/xuanyi-tv' && L.genres[1].text === '悬疑' && L.genres[1].match.join() === '悬疑' && L.genres[0].match.join() === '剧情', 'linksForTitle 类型(match = 落地页上印的类型名)', L.genres);
        ok(L.cast.length === 1 && L.cast[0].href === '/person/9001' && L.cast[0].name === '肖战', 'linksForTitle 演员:只给有页面的(王二只有 2 部不给)', L.cast);
        const K = hubs.linksForTitle({ type: 'tv', id: 2000 });
        ok(!K.regions.length && !K.years.length && !K.cast.length, '韩剧(入口不够数)→ 不给链接', K);
        const S = hubs.linksForTitle({ type: 'tv', id: 1020 });
        ok(!S.genres.some((x) => x.href === '/genre/kehuan-tv'), '科幻剧不够数 → 不链');
        ok(hubs.linksForTitle({ type: 'tv', id: 424242 }).regions.length === 0 && hubs.linksForTitle(null).cast.length === 0 && hubs.linksForTitle({ type: 'x', id: 1 }).genres.length === 0, '不认得的片子 → 空');
        const nav = hubs.navLinks();
        ok(nav[0].href === '/top' && nav.some((x) => x.href === '/list/cn-tv' && x.label === '国产剧') && nav.some((x) => x.href === '/list/cn-movie') && !nav.some((x) => x.href === '/list/kr-tv'), 'navLinks:热播榜 + 够数的地区入口', nav);
    }

    console.log('⑦ 同一份 HTML / title 里没有免费 / 无广告');
    {
        const paths = ['/list/cn-tv', '/list/cn-tv?page=2', '/list/2025-cn-tv', '/list/kr-tv', '/genre/xuanyi-tv', '/genre/dongzuo-movie', '/top', '/top/tv', '/top/cn-tv', '/person/9001', '/person/9004', '/list/nope'];
        for (const p of paths) {
            hubs._pages.clear();
            const a = await get(p, GOOGLEBOT);
            hubs._pages.clear();
            const b = await get(p, CHROME);
            ok(a.status === b.status && a.body === b.body, 'Googlebot 和浏览器同一份:' + p);
            ok(!/免费|无广告/.test(titleOf(a.body)) && !/无广告|去广告/.test(a.body), 'title 没有免费 / 无广告,页面没有无广告:' + p, titleOf(a.body));
            if (a.status === 200) {
                ok(ldOf(a.body).length >= 1 && graphOf(a.body).some((x) => x['@type'] === 'BreadcrumbList'), 'JSON-LD 解析得了 + 面包屑:' + p);
                ok(!a.body.includes('aggregateRating') && !a.body.includes('VideoObject'), '没有 aggregateRating / VideoObject:' + p);
                ok(/<header class="top"><a class="logo" href="\/">E视界<\/a>/.test(a.body) && a.body.includes('<a href="/top"') && a.body.includes('<footer>'), '和落地页同一个外壳:' + p);
            }
        }
    }

    console.log('⑧ 增量 / 下架 / 退化');
    {
        db.prepare('UPDATE seo_title SET t = ? WHERE type = ? AND id = ?').run(NOW + 60e3, 'tv', 1059);
        now = NOW + 2 * 60e3;
        await hubs.rebuild();
        ok(hubs.status().lastBuild.up === 1, '只有更新时刻变了的那一部重算', hubs.status().lastBuild);
        ok(cardHrefs((await get('/list/cn-tv')).body)[0] === '/tv/1059', '刚更新的排到第一');
        db.prepare("INSERT INTO seo_block (type, id, name, reason, at) VALUES ('tv', 1059, 'x', '版权', ?)").run(now);
        ok(cardHrefs((await get('/list/cn-tv')).body)[0] === '/tv/1059', '(没叫 invalidate 前页面缓存还在)');
        hubs.invalidate();
        const r = await get('/list/cn-tv');
        ok(!cardHrefs(r.body).includes('/tv/1059'), '下架 + invalidate():马上从列表里消失(不等下一轮)');
        await hubs.rebuild();
        ok(!meta('tv', 1059) && db.prepare("SELECT count(*) AS n FROM seo_pcast WHERE type = 'tv' AND id = 1059").get().n === 0, '下一轮:seo_meta / seo_pcast 里也删了');
        db.prepare("UPDATE seo_title SET gone = 1 WHERE type = 'tv' AND id = 1001").run();
        await hubs.rebuild();
        ok(!meta('tv', 1001) && !cardHrefs((await get('/person/9001')).body).includes('/tv/1001'), 'TMDB 404(gone = 1)的那部从演员作品里拿掉');
        ok((await get('/person/9001')).status === 200, '肖战还剩 3 部 → 照样有页面');
        db.prepare("UPDATE seo_title SET gone = 1 WHERE type = 'tv' AND id = 1002").run();
        await hubs.rebuild();
        ok((await get('/person/9001')).status === 404 && !hubs.linksForTitle({ type: 'tv', id: 1000 }).cast.length, '只剩 2 部 → 演员页 404、落地页不再链它');
        ok(db.prepare('SELECT n FROM seo_person WHERE pid = 9001').get().n === 0, '不够格的 n 清零');
        now = NOW;

        // 没有 sqlite
        const none = createHubs({ db: () => null, tmdbGet, getSiteUrl: () => SITE, escapeHtml });
        const a0 = express(); none.install(a0);
        const s0 = await new Promise((r2) => { const s = a0.listen(0, '127.0.0.1', () => r2(s)); });
        const g0 = async (p) => (await fetch('http://127.0.0.1:' + s0.address().port + p)).status;
        ok(await g0('/list/cn-tv') === 404 && await g0('/top') === 404 && await g0('/person/9001') === 404 && await g0('/genre/xuanyi-tv') === 404, '没有 sqlite:全部 404');
        ok(await none.rebuild() === false && none.sitemapEntries().length === 0 && none.navLinks().length === 0 && none.linksForTitle({ type: 'tv', id: 1 }).cast.length === 0
            && none.status().enabled === false && await none.personRun() === 0, '没有 sqlite:其它接口都是空的、不抛错');
        s0.close();
        // 有 sqlite 但 lib/seo 还没建片库(没有 seo_title 表):空列表 + noindex,不一直 503
        const db0 = new Database(':memory:');
        const h0 = createHubs({ db: () => db0, tmdbGet, getSiteUrl: () => SITE, escapeHtml, now: () => NOW, opts: OPTS });
        ok(await h0.rebuild() === false && h0.status().ready === true && h0.sitemapEntries().length === 0 && h0.navLinks().length === 0, '没有片库表:空索引,sitemap / nav 为空');
        const a0b = express(); h0.install(a0b);
        const s0b = await new Promise((r2) => { const s = a0b.listen(0, '127.0.0.1', () => r2(s)); });
        const x0 = await fetch('http://127.0.0.1:' + s0b.address().port + '/list/cn-tv');
        const b0 = await x0.text();
        ok(x0.status === 200 && robotsOf(b0) === 'noindex,follow' && cardHrefs(b0).length === 0, '没有片库表:入口页 200 + noindex 的空列表');
        ok((await fetch('http://127.0.0.1:' + s0b.address().port + '/person/9001')).status === 404, '没有片库表:演员页 404');
        s0b.close(); h0.stop();
        // 老库:seo_title 没有 lines 列、没有 seo_block 表;没有 TMDB
        const db2 = makeDb(false);
        seed(db2, false);
        const T0 = P.calls.length;
        const h3 = createHubs({ db: () => db2, tmdbGet: null, getSiteUrl: () => SITE, escapeHtml, now: () => NOW, opts: OPTS });
        ok(await h3.rebuild() === true, '老库也能整理');
        const m3 = db2.prepare("SELECT * FROM seo_meta WHERE type = 'tv' AND id = 1003").get();
        ok(m3 && m3.sites === 4, '没有 lines 列:片源数从 seo_cand 的 n 来', m3 && m3.sites);
        ok(db2.prepare("SELECT 1 FROM seo_meta WHERE type = 'tv' AND id = 1102").get(), '没有 seo_block 表:不算下架');
        ok(await h3.personRun() === 0 && P.calls.length === T0, '没有 TMDB:不拉演员资料');
        const a3 = express(); h3.install(a3);
        const s3 = await new Promise((r2) => { const s = a3.listen(0, '127.0.0.1', () => r2(s)); });
        const x3 = await fetch('http://127.0.0.1:' + s3.address().port + '/person/9001');
        const b3 = await x3.text();
        ok(x3.status === 200 && h1Of(b3) === '肖战' && !b3.includes('简介</h2>'), '没有 TMDB:演员页用片库里的名字,没有简介');
        s3.close();
        h3.stop();
        ok(!logs.some((l) => /失败|出错/.test(l) && !/拉演员资料失败/.test(l)), '没有意外的错误日志', logs.filter((l) => /失败|出错/.test(l)));
    }

    console.log('⑨ 磁盘退避与无变更跳过写入');
    {
        const db4 = makeDb(true);
        seed(db4, true);
        let t4 = NOW;
        const h4 = createHubs({
            db: () => db4, tmdbGet: null, getSiteUrl: () => SITE, escapeHtml,
            now: () => t4, opts: { chunk: 7, writeChunk: 3, gapMs: 1, writeGapMs: 2, sliceMs: 10, maxPaceMs: 20, firstDelayMs: 1e9, everyMs: 1e9, personEveryMs: 1e9 }
        });
        ok(await h4.rebuild(true) === true && h4.status().lastBuild.up > 0, '首次全量整理成功（启用退避 pacing）');
        const atBefore = db4.prepare("SELECT at FROM seo_meta WHERE type = 'tv' AND id = 1000").get().at;
        // 1) 每周 full=true 重算但数据全未变 → 0 写入，at 不被重写
        t4 = NOW + 8 * 86400e3;
        ok(await h4.rebuild(true) === true && h4.status().lastBuild.up === 0, 'full=true 且字段未变时跳过重写 seo_meta (up=0)', h4.status().lastBuild);
        ok(db4.prepare("SELECT at FROM seo_meta WHERE type = 'tv' AND id = 1000").get().at === atBefore, '未变更行的 at 保持不变');
        // 2) full=true 发现 seo_meta.pop 漂移 → 仍会修正
        db4.prepare("UPDATE seo_meta SET pop = 999 WHERE type = 'tv' AND id = 1000").run();
        ok(await h4.rebuild(true) === true && h4.status().lastBuild.up === 1, 'full=true 检测到 pop 漂移时只重写那 1 行', h4.status().lastBuild);
        ok(db4.prepare("SELECT pop FROM seo_meta WHERE type = 'tv' AND id = 1000").get().pop !== 999, '漂移的 pop 已修正回真实值');
        // 3) 仅更新 t（演员不变）→ seo_pcast 原地更新 t，不丢失演员关系
        const newT = t4 + 1000;
        db4.prepare("UPDATE seo_title SET t = ? WHERE type = 'tv' AND id = 1000").run(newT);
        ok(await h4.rebuild(false) === true && h4.status().lastBuild.up === 1, '仅更新 t 重算 1 行');
        ok(db4.prepare("SELECT t FROM seo_pcast WHERE pid = 9001 AND type = 'tv' AND id = 1000").get().t === newT, '演员不变仅 t 变化时 seo_pcast.t 原地同步');
        // 4) 演员列表变更（删旧加新）→ 精准删掉移除的 pid、写入新的 pid
        const det1000 = JSON.parse(db4.prepare("SELECT v FROM seo_tmdb WHERE k = 'tv:1000'").get().v);
        det1000.cast = [{ id: 9009, name: '新演员', character: '主角' }];
        db4.prepare("UPDATE seo_tmdb SET v = ?, at = ? WHERE k = 'tv:1000'").run(JSON.stringify(det1000), t4 + 2000);
        ok(await h4.rebuild(false) === true && h4.status().lastBuild.up === 1, '演员变更触发重算');
        ok(!db4.prepare("SELECT 1 FROM seo_pcast WHERE pid = 9001 AND type = 'tv' AND id = 1000").get(), '已移除演员从 seo_pcast 删除');
        ok(db4.prepare("SELECT name FROM seo_pcast WHERE pid = 9009 AND type = 'tv' AND id = 1000").get().name === '新演员', '新增演员写入 seo_pcast');
        // 5) full=true 分批清理过期 n=0 的 seo_person
        for (let pid = 80001; pid <= 80007; pid++) {
            db4.prepare("INSERT INTO seo_person (pid, name, n, mt, v, at) VALUES (?, '旧人', 0, 0, '', 0)").run(pid);
        }
        ok(await h4.rebuild(true) === true, 'full=true 分批清理过期演员');
        ok(db4.prepare('SELECT count(*) AS n FROM seo_person WHERE pid BETWEEN 80001 AND 80007').get().n === 0, '7 个过期 n=0 演员跨 3 批(writeChunk=3)全部清理完毕');
        h4.stop();
        db4.close();
    }

    console.log('⑩ 重启:整理完之前入口页 / 演员页就能用(以前每次部署都 503 一分多钟)');
    {
        const db5 = makeDb(true);
        seed(db5, true);
        const mk = async (o2) => {
            const h = createHubs({ db: () => db5, tmdbGet: null, getSiteUrl: () => SITE, escapeHtml, log: (...a) => logs.push(a.join(' ')), now: () => NOW, opts: Object.assign({}, OPTS, o2) });
            const a = express(); h.install(a);
            const sv = await new Promise((r) => { const s = a.listen(0, '127.0.0.1', () => r(s)); });
            return { h, get: async (p) => { const x = await fetch('http://127.0.0.1:' + sv.address().port + p, { redirect: 'manual' }); return { status: x.status, headers: x.headers, body: await x.text() }; }, close: () => { sv.close(); h.stop(); } };
        };
        const A = await mk();
        ok((await A.get('/person/9001')).status === 503 && (await A.get('/list/cn-tv')).status === 503, '从来没整理过:还是 503(不知道有没有,别回 404)');
        await A.h.rebuild();
        const URLS = ['/list/cn-tv', '/list/cn-tv?page=2', '/list/2025-cn-tv', '/genre/xuanyi-tv', '/top', '/top/tv', '/person/9001'];
        const want = {};
        for (const u of URLS) want[u] = await A.get(u);
        ok(URLS.every((u) => want[u].status === 200), '整理完:都是 200', URLS.map((u) => want[u].status));
        const la = A.h.linksForTitle({ type: 'tv', id: 1000 }), na = A.h.navLinks(), ca = A.h.coreTitles();
        A.close();

        // 「重启」:同一个库、新的实例,没叫过 rebuild。几个请求同时来
        const B = await mk();
        const raw = db5.prepare.bind(db5); let builds = 0;
        db5.prepare = (sql) => { const st = raw(sql); if (/FROM seo_meta m LEFT JOIN seo_title s/.test(sql) && /m\.pop, m\.sites/.test(sql)) { const all = st.all.bind(st); st.all = (...x) => { if (x[0] === '') builds++; return all(...x); }; } return st; };
        const got = await Promise.all(URLS.map((u) => B.get(u)));
        const same = (r, u) => r.status === 200 && r.body === want[u].body, hubsUrls = URLS.filter((u) => !u.startsWith('/person/'));
        ok(got.every((r) => r.status === 200) && hubsUrls.every((u, i) => same(got[i], u)), '重启后第一批请求就是 200,列表页和整理完的一模一样', got.map((r, i) => [URLS[i], r.status, r.body === want[URLS[i]].body]));
        ok(h1Of(got[6].body) === '肖战' && cardHrefs(got[6].body).join() === cardHrefs(want['/person/9001'].body).join() && same(await B.get('/person/9001'), '/person/9001'), '演员页:作品一部不少;入口页排好以后连「热播榜」那一行也有(先出的那份没留着)');
        ok(builds === 1 && B.h.status().ready === false && B.h.status().warm === true, '几个请求同时来只排一遍;这时还不算整理好(站点地图照旧等整理完)', [builds, B.h.status().ready, B.h.status().warm]);
        ok((await B.get('/person/9999999')).status === 404 && (await B.get('/list/xx-tv')).status === 404 && (await B.get('/list/cn-tv?page=99')).status === 404, '没有的演员 / 地址 / 页码:404,不是 503');
        ok(JSON.stringify(B.h.linksForTitle({ type: 'tv', id: 1000 })) === JSON.stringify(la) && JSON.stringify(B.h.navLinks()) === JSON.stringify(na) && JSON.stringify(B.h.coreTitles()) === JSON.stringify(ca) && la.cast.length > 0,
            '落地页要的链接(地区 / 类型 / 演员)、导航、精选名单也马上有', la);
        ok(B.h.sitemapEntries().length === 0 && B.h.takeNewPersons(10).length === 0, '站点地图 / 通知用的名单等整理完才给');
        ok(await B.h.rebuild() === true && B.h.status().ready === true && B.h.status().warm === false && (await B.get('/list/cn-tv')).body === want['/list/cn-tv'].body, '整理完换成正式的那一份');
        db5.prepare = raw;
        B.close();

        // 磁盘很慢、等不到:到点回 503,不把请求一直挂着;排好以后就正常
        const C = await mk({ chunk: 1, gapMs: 1, warmWaitMs: 60 });
        const t0 = Date.now(), c1 = await C.get('/top'), dt = Date.now() - t0;
        ok(c1.status === 503 && c1.headers.get('retry-after') === '120' && dt < 1500, '先排的那份迟迟没好:等 warmWaitMs 就回 503', [c1.status, dt]);
        await C.h.warmUp();
        ok((await C.get('/top')).status === 200, '排好了就 200');
        C.close();
        db5.close();
    }
} finally {
    hubs.stop();
    server.close();
}

console.log(`\n${fail ? '✗' : '✓'} ${pass} 项通过,${fail} 项失败`);
process.exit(fail ? 1 : 0);
