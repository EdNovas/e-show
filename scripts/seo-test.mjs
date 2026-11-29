#!/usr/bin/env node
// 🌐 SEO 落地页 / 站点地图(lib/seo)回归(离线、零网络:内存 SQLite + 假 TMDB + 本机临时端口的 express):
//   node scripts/seo-test.mjs
//  ① 纯函数:片名拆季号、严格匹配(同名 / 年份 / 分不清不认)、分集页条件
//  ② 片库:追剧日历 + TMDB 排期 + 片名索引 → 候选 → TMDB 认片(额度、优先级)→ seo_title
//  ③ 页面:落地页 title / canonical / JSON-LD(无 aggregateRating / VideoObject)/ 分集链接;404 / 503;冷 1 次热 0 次;
//     分集页只在有中文简介时出;Googlebot 与浏览器拿到同一份;title / description 不出现「免费 / 无广告」
//  ④ 列表页 /today、/category 翻页;⑤ 站点地图索引 + 子图(格式、条数、主机);⑤½ 片库里没有的 id 现查(能播 → 200 + 进下一次站点地图;
//     不能播 → 404 且再来不花 TMDB;额度用完 / TMDB 出错 → 503;同名别的版本 / 类型对不上不认);⑥ canonicalForPlaySync / footerHtml;
//  ⑦ 过期的详情先用着、TMDB 出错 6 小时后重试;⑧ 没有 sqlite / TMDB 时退化
// 改 lib/seo 后必跑。
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const Database = dep('better-sqlite3');
const express = dep('express');
const createSeo = require(path.join(ROOT, 'lib/seo'));
const M = require(path.join(ROOT, 'lib/seo/match.js'));
const { createCalendar } = require(path.join(ROOT, 'lib/update-calendar'));
const { createTitleIndex, norm: tiNorm } = require(path.join(ROOT, 'lib/title-index'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 400))); } };

const DAY = 86400e3;
const NOW = Date.UTC(2026, 10, 28, 4, 0);   // 北京时间 2026-11-28 12:00
const SITE = 'https://ednovas.video';
const GOOGLEBOT = 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const escapeHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// 只认 XML 声明 + 成对标签 + 五个实体
function wellFormed(xml) {
    if (!xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) return false;
    const body = xml.replace(/^<\?xml[^?]*\?>\s*/, '');
    const re = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>|([^<]+)/g;
    const stack = [];
    let m, pos = 0, roots = 0;
    while ((m = re.exec(body))) {
        if (m.index !== pos) return false;
        pos = re.lastIndex;
        if (m[5] !== undefined) {
            if (/&(?!(?:amp|lt|gt|quot|apos);)/.test(m[5])) return false;
            if (!stack.length && m[5].trim()) return false;
            continue;
        }
        if (m[1]) { if (stack.pop() !== m[2]) return false; }
        else if (!m[4]) { if (!stack.length) roots++; stack.push(m[2]); }
    }
    return pos === body.length && !stack.length && roots === 1;
}
const ldOf = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((x) => JSON.parse(x[1]));
const titleOf = (html) => ((/<title>([^<]*)<\/title>/.exec(html) || [])[1] || '');
const descOf = (html) => ((/<meta name="description" content="([^"]*)">/.exec(html) || [])[1] || '');
const canonOf = (html) => ((/<link rel="canonical" href="([^"]*)">/.exec(html) || [])[1] || '');
const enc = encodeURIComponent;

console.log('① 纯函数');
{
    const sp = (s) => M.splitName(s);
    ok(sp('庆余年第二季').base === '庆余年' && sp('庆余年第二季').season === 2, '拆季号:庆余年第二季');
    ok(sp('鬼灭之刃 第四季（国语版）').baseNk === '鬼灭之刃' && sp('鬼灭之刃 第四季（国语版）').season === 4, '拆季号 + 去语言尾巴');
    ok(sp('名侦探柯南(国语)').baseNk === '名侦探柯南' && sp('名侦探柯南(国语)').season === 0, '去括号语言尾巴');
    ok(sp('不完整').baseNk === '不完整' && sp('1917').baseNk === '1917', '片名本身的字不切');
    ok(M.cnInt('十二') === 12 && M.cnInt('二十一') === 21 && M.cnInt('三') === 3 && M.cnInt('一百') === 0, '中文数字');
    const R = (type, id, name, date, extra) => Object.assign({ media_type: type, id, [type === 'tv' ? 'name' : 'title']: name, [type === 'tv' ? 'first_air_date' : 'release_date']: date }, extra || {});
    const pm = (res, c) => M.pickMatch(res, Object.assign({ season: 0, cat: 'tv', year: 0 }, c));
    const hlm = [R('tv', 300, '红楼梦', '1987-01-01', { popularity: 90 }), R('tv', 301, '红楼梦', '2010-09-05'), R('movie', 302, '红楼梦', '1944-01-01')];
    ok(pm(hlm, { baseNk: '红楼梦', year: 2010 }).hit.id === 301, '同名多部:按年份挑 2010 版');
    ok(pm(hlm, { baseNk: '红楼梦', year: 2011 }).hit.id === 301, '年份差 1 也认');
    ok(pm(hlm, { baseNk: '红楼梦', year: 2005 }).reason === 'none', '年份差太多不认');
    ok(pm(hlm, { baseNk: '红楼梦', year: 0 }).reason === 'amb', '不知道年份 + 同名多部 → 分不清不认');
    ok(pm([R('tv', 1, '沉默的真相', '2020-10-14')], { baseNk: '沉默的真相' }).hit.id === 1, '不知道年份但只有一部:认');
    ok(pm([R('tv', 1, '沉默的真相', '2020-10-14'), R('movie', 2, '沉默的真相', '2001-01-01')], { baseNk: '沉默的真相' }).reason === 'amb', '不知道年份:别的类型也同名 → 不认');
    ok(pm([R('tv', 1, '沉默的真相 ', '2020-10-14')], { baseNk: '沉默的真相', cat: 'movie', year: 2020 }).reason === 'none', '分类是电影 → 不认剧');
    ok(pm([R('tv', 102, '庆余年', '2019-11-26')], { baseNk: '庆余年', season: 2, year: 2024 }).hit.id === 102, '第二季:首播年早于资源站年份也认');
    ok(pm([R('tv', 9, '庆余年后传', '2019-11-26')], { baseNk: '庆余年', year: 2019 }).reason === 'none', '只是包含不算同名');
    ok(pm([R('tv', 9, 'Nirvana in Fire', '2015-09-19', { original_name: '琅琊榜' })], { baseNk: '琅琊榜', year: 2015 }).hit.id === 9, '中文原名对上也认');
    ok(pm([R('tv', 9, '琅琊榜', '2015-09-19', { adult: true })], { baseNk: '琅琊榜', year: 2015 }).reason === 'none', '成人条目不要');
    ok(M.catFor('tv', [16], 'tv') === 'anime' && M.catFor('tv', [10764], '') === 'variety' && M.catFor('movie', [28], 'movie') === 'movie' && M.catFor('tv', [18], 'tv') === 'tv', 'catFor');
    ok(M.catOfType('伦理片') === null && M.catOfType('短剧') === null && M.catOfType('纪录片') === null && M.catOfType('国产剧') === 'tv', '片名索引分类:伦理 / 短剧 / 纪录片不要');
    const { epPageOk, epRange } = createSeo;
    ok(epPageOk({ e: 1, air: '2026-11-01', overview: '阿宝在黄河路上遇见了玲子,一段往事就此开始。' }, '2026-11-28'), '分集页:有中文简介 + 已播');
    ok(!epPageOk({ e: 1, air: '2026-11-01', overview: '' }, '2026-11-28') && !epPageOk({ e: 1, air: '2026-11-01', overview: 'English overview only here.' }, '2026-11-28')
        && !epPageOk({ e: 1, air: '2026-12-01', overview: '阿宝在黄河路上遇见了玲子,一段往事就此开始。' }, '2026-11-28'), '分集页:没简介 / 英文简介 / 没播 → 不出');
    ok(epRange(3).join() === '1,2,3' && epRange(1000).length === 161 && epRange(1000)[10] === null && epRange(1000)[160] === 1000, 'epRange 长剧截断');
}

// ---------- 假 TMDB ----------
const T = { calls: [], fail: false };
const tv = (id, name, date, extra) => Object.assign({ media_type: 'tv', id, name, original_name: name, first_air_date: date, poster_path: '/p' + id + '.jpg', genre_ids: [18], popularity: 10 }, extra || {});
const mv = (id, title, date, extra) => Object.assign({ media_type: 'movie', id, title, original_title: title, release_date: date, poster_path: '/p' + id + '.jpg', genre_ids: [878], popularity: 10 }, extra || {});
const SEARCH = {
    '繁花': [tv(101, '繁花', '2023-12-27', { popularity: 50 }), mv(501, '繁花', '1990-01-01')],
    '庆余年': [tv(102, '庆余年', '2019-11-26')],
    '流浪地球2': [mv(201, '流浪地球2', '2023-01-22')],
    '红楼梦': [tv(300, '红楼梦', '1987-01-01', { popularity: 90 }), tv(301, '红楼梦', '2010-09-05'), mv(302, '红楼梦', '1944-01-01')],
    '雪中悍刀行': [tv(601, '雪中悍刀行<>&"', '2021-12-15', { original_name: '雪中悍刀行' })],
    '陈情令': [tv(90761, '陈情令', '2019-06-27', { popularity: 80 }), mv(90762, '陈情令之乱魄', '2020-05-07')],
    '沉默的真相': [tv(401, '沉默的真相', '2020-10-14')],
    '寻找': [tv(701, '寻找', '2010-01-01'), mv(702, '寻找', '2015-01-01')],
};
const ep = (n, overview, air, name) => ({ episode_number: n, name: name || '第 ' + n + ' 集', overview: overview || '', air_date: air });
const DETAIL = {
    '/tv/101': {
        id: 101, name: '繁花', original_name: '繁花', overview: '九十年代初的上海,阿宝靠着爷叔的指点在黄河路上闯出一片天地。免费 无广告 </script><script>alert(1)</script>',
        first_air_date: '2023-12-27', poster_path: '/fanhua.jpg', genres: [{ id: 18, name: '剧情' }], episode_run_time: [45], number_of_seasons: 1, number_of_episodes: 30,
        seasons: [{ season_number: 0, episode_count: 2 }, { season_number: 1, episode_count: 30, air_date: '2023-12-27' }], origin_country: ['CN'],
        created_by: [{ name: '王家卫' }], credits: { cast: [{ name: '胡歌', character: '阿宝' }, { name: '马伊琍', character: '玲子' }], crew: [] },
        recommendations: { results: [{ id: 102, media_type: 'tv' }, { id: 999, media_type: 'tv' }] }, status: 'Ended', vote_average: 8.1, vote_count: 900,
        last_episode_to_air: { season_number: 1, episode_number: 30, air_date: '2024-01-09' },
    },
    '/tv/101/season/1': { episodes: [ep(1, '九十年代初的上海,阿宝在黄河路上第一次见到了玲子。', '2023-12-27'), ep(2, '', '2023-12-27'), ep(3, '阿宝和爷叔商量对策,一场关于外贸的较量正式开始。', '2023-12-28', '黄河路')] },
    '/tv/102': {
        id: 102, name: '庆余年', original_name: '庆余年', overview: '范闲从儋州来到京都,卷入朝堂风云。', first_air_date: '2019-11-26', poster_path: '/qyn.jpg',
        genres: [{ id: 18, name: '剧情' }], number_of_seasons: 2, number_of_episodes: 82, origin_country: ['CN'],
        seasons: [{ season_number: 1, episode_count: 46 }, { season_number: 2, episode_count: 36 }], credits: { cast: [{ name: '张若昀', character: '范闲' }] },
        recommendations: { results: [{ id: 101, media_type: 'tv' }] }, last_episode_to_air: { season_number: 2, episode_number: 36, air_date: '2024-06-01' },
    },
    '/tv/102/season/1': { episodes: [ep(1, '范闲在儋州长大,身边只有奶奶和一个神秘的仆人。', '2019-11-26'), ep(2, '', '2019-11-26')] },
    '/tv/102/season/2': { episodes: [ep(1, '范闲假死归来,重新回到京都的权力漩涡之中。', '2024-05-16'), ep(2, '范闲与二皇子再次交锋,局势越发紧张起来。', '2024-05-16')] },
    '/movie/201': {
        id: 201, title: '流浪地球2', original_title: '流浪地球2', overview: '太阳即将毁灭,人类在地球表面建造出巨大的推进器。', release_date: '2023-01-22', poster_path: '/ldq2.jpg',
        genres: [{ id: 878, name: '科幻' }], runtime: 173, production_countries: [{ iso_3166_1: 'CN', name: 'China' }],
        credits: { cast: [{ name: '吴京', character: '刘培强' }], crew: [{ job: 'Director', name: '郭帆' }, { job: 'Writer', name: '某编剧' }] }, recommendations: { results: [] },
    },
    '/tv/103': {
        id: 103, name: '奔跑吧', original_name: '奔跑吧', overview: '大型户外竞技真人秀节目。', first_air_date: '2014-10-10', poster_path: '/benpao.jpg',
        genres: [{ id: 10764, name: '真人秀' }], number_of_seasons: 10, number_of_episodes: 120, seasons: [{ season_number: 10, episode_count: 12 }], origin_country: ['CN'],
    },
    '/tv/301': { id: 301, name: '红楼梦', original_name: '红楼梦', overview: '新版红楼梦。', first_air_date: '2010-09-05', poster_path: '/hlm.jpg', number_of_seasons: 1, number_of_episodes: 50, seasons: [{ season_number: 1, episode_count: 50 }] },
    '/tv/601': { id: 601, name: '雪中悍刀行<>&"', original_name: '雪中悍刀行', overview: '徐凤年的江湖。', first_air_date: '2021-12-15', number_of_seasons: 1, number_of_episodes: 38, seasons: [{ season_number: 1, episode_count: 38 }] },
    // 下面这些片库里一开始没有(现查用)
    '/tv/90761': {
        id: 90761, name: '陈情令', original_name: '陈情令', overview: '魏无羡与蓝忘机携手探寻十六年前的往事真相。', first_air_date: '2019-06-27', poster_path: '/cql.jpg',
        genres: [{ id: 18, name: '剧情' }], number_of_seasons: 1, number_of_episodes: 50, seasons: [{ season_number: 1, episode_count: 50 }], origin_country: ['CN'],
        last_episode_to_air: { season_number: 1, episode_number: 50, air_date: '2019-08-07' },
    },
    '/tv/104': { id: 104, name: '未上架剧', original_name: '未上架剧', overview: '资源站还没有的剧。', first_air_date: '2026-12-01', number_of_seasons: 1, seasons: [{ season_number: 1, episode_count: 10 }] },
    '/tv/300': { id: 300, name: '红楼梦', original_name: '红楼梦', overview: '87 版红楼梦。', first_air_date: '1987-01-01', number_of_seasons: 1, number_of_episodes: 36, seasons: [{ season_number: 1, episode_count: 36 }] },
    '/tv/701': { id: 701, name: '寻找', original_name: '寻找', overview: '一部叫寻找的剧。', first_air_date: '2010-01-01', number_of_seasons: 1, number_of_episodes: 20, seasons: [{ season_number: 1, episode_count: 20 }] },
    '/movie/702': { id: 702, title: '寻找', original_title: '寻找', overview: '一部叫寻找的电影。', release_date: '2015-01-01', runtime: 90 },
};
async function tmdbGet(p, params) {
    T.calls.push(p + (params && params.query ? ' ' + params.query : ''));
    if (T.fail) throw new Error('timeout of 6000ms exceeded');
    if (p === '/search/multi') return { results: JSON.parse(JSON.stringify(SEARCH[params.query] || [])) };
    if (DETAIL[p]) return JSON.parse(JSON.stringify(DETAIL[p]));
    const e = new Error('Request failed with status code 404'); e.response = { status: 404 }; throw e;
}

// ---------- 假数据:追剧日历 + 排期 + 片名索引 ----------
let now = NOW;
const db = new Database(':memory:');
const cal = createCalendar({ db: () => db, sites: () => [], httpGet: async () => ({}), now: () => now });
cal.status();   // 建 cal_ 表
const insCal = db.prepare('INSERT INTO cal_items (day, nk, title, cat, remarks, ep, pic, year, area, t, sites, n) VALUES (?, ?, ?, ?, ?, ?, \'\', ?, \'大陆\', ?, \'a\', ?)');
const today = '2026-11-28';
const CI = (title, cat, remarks, epN, year, t, n, day) => insCal.run(day || today, tiNorm(title).slice(0, 120), title, cat, remarks, epN, year, t, n || 1);
CI('繁花', 'tv', '更新至第12集', 12, 2023, NOW - 3600e3, 2);
CI('庆余年第二季', 'tv', '全36集', 36, 2024, NOW - 2 * 3600e3, 1);
CI('流浪地球2', 'movie', 'HD', 0, 2023, NOW - 3 * 3600e3, 1);
CI('奔跑吧', 'variety', '第20261128期', 20261128, 2026, NOW - 4 * 3600e3, 1);
CI('红楼梦', 'tv', '全50集', 50, 2010, NOW - 5 * 3600e3, 1);
CI('雪中悍刀行', 'tv', '全38集', 38, 2021, NOW - 6 * 3600e3, 1);
CI('某新剧', 'tv', '更新至第3集', 3, 2026, NOW - 7 * 3600e3, 1);
CI('某短剧', 'short', '全80集', 80, 2026, NOW - 7 * 3600e3, 1);
db.prepare(`INSERT INTO cal_sched (t, day, nk, title, cat, ep, ep2, season, tag, pic, year, area, score, tmdb) VALUES (?, ?, ?, ?, ?, 0, 0, 1, '', ?, ?, '大陆', 1, ?)`)
    .run(NOW + DAY, '2026-11-29', '奔跑吧', '奔跑吧', 'variety', 'https://image.tmdb.org/t/p/w342/benpao.jpg', 2014, 103);
db.prepare(`INSERT INTO cal_sched (t, day, nk, title, cat, ep, ep2, season, tag, pic, year, area, score, tmdb) VALUES (?, ?, ?, ?, ?, 0, 0, 1, '', '', 2026, '大陆', 1, ?)`)
    .run(NOW + DAY, '2026-11-29', '未上架剧', '未上架剧', 'tv', 104);
const ti = createTitleIndex({ dbFile: ':memory:', sites: () => [], httpGet: async () => '', log: () => { } });
const insTi = ti._db().prepare('INSERT INTO ti_titles (site, vod_id, name, norm, tname, t) VALUES (?, ?, ?, ?, ?, ?)');
const TI = (site, id, name, tname, t) => insTi.run(site, id, name, tiNorm(name), tname, t);
TI('s1', '1', '庆余年', '国产剧', NOW - 30 * DAY);
TI('s1', '2', '沉默的真相', '国产剧', NOW - 10 * DAY);
TI('s2', '9', '沉默的真相', '国产剧', NOW - 5 * DAY);
TI('s1', '3', '寻找', '国产剧', NOW - 3 * DAY);
TI('s1', '4', '家', '国产剧', NOW - DAY);
TI('s1', '5', '某伦理片', '伦理片', NOW - DAY);
TI('s1', '6', '老剧', '国产剧', NOW - 3 * 365 * DAY);
TI('s2', '7', '繁花', '国产剧', NOW - 2 * DAY);

const logs = [];
const OPTS = { gapMs: 0, tiGapMs: 0, perTick: 60, firstDelayMs: 1e9, tickMs: 1e9 };
const seo = createSeo({ db: () => db, tmdbGet, getSiteUrl: () => SITE, escapeHtml, updateCalendar: cal, titleIndex: ti, log: (...a) => logs.push(a.join(' ')), now: () => now, opts: OPTS });

const app = express();
seo.install(app);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = 'http://127.0.0.1:' + server.address().port;
async function get(p, ua) {
    const r = await fetch(base + p, { headers: { 'user-agent': ua || CHROME }, redirect: 'manual' });
    return { status: r.status, headers: r.headers, body: await r.text() };
}

try {
    console.log('② 片库还空着:任意 TMDB id 都出页(和旧版一样能打开)');
    {
        const r = await get('/tv/101');
        ok(r.status === 200 && titleOf(r.body).startsWith('繁花（2023）全集在线观看'), '片库空:/tv/101 照样出页', [r.status, titleOf(r.body)]);
        ok(r.body.includes('href="/?play=' + enc('繁花') + '"'), '片库空:播放按钮用 TMDB 片名');
        ok(seo.canonicalForPlaySync('繁花') === null, '片库空:canonicalForPlaySync → null');
    }

    console.log('② 片库:候选 → 认片');
    T.calls = [];
    await seo.tick();
    const cand = (nk) => db.prepare('SELECT * FROM seo_cand WHERE nk = ?').get(nk) || {};
    const title = (type, id) => db.prepare('SELECT * FROM seo_title WHERE type = ? AND id = ?').get(type, id);
    ok(cand('繁花').st === 'ok' && cand('繁花').mid === 101 && cand('繁花').n === 2, '繁花 → tv 101(日历 + 索引合并,n = 2)', cand('繁花'));
    ok(cand('庆余年第二季').mid === 102 && cand('庆余年第二季').season === 2, '庆余年第二季 → tv 102 第 2 季', cand('庆余年第二季'));
    ok(cand('庆余年').mid === 102 && cand('庆余年').season === 0, '片名索引的庆余年 → tv 102', cand('庆余年'));
    ok(cand('流浪地球2').mtype === 'movie' && cand('流浪地球2').mid === 201, '流浪地球2 → movie 201');
    ok(cand('红楼梦').mid === 301, '红楼梦(2010)→ 301,不是 1987 版');
    ok(cand('奔跑吧').mid === 103 && !T.calls.some((c) => c.endsWith(' 奔跑吧')), '奔跑吧:TMDB 排期自带 id,不用搜', T.calls);
    ok(cand('未上架剧').st !== 'ok' && !title('tv', 104), '只在排期里、资源站没有的不进片库');
    ok(cand('寻找').st === 'amb', '寻找:不知道年份又同名两部 → amb', cand('寻找'));
    ok(cand('家').st !== 'ok' && !T.calls.some((c) => c.endsWith(' 家')), '一个字的片名不搜');
    ok(!cand('某伦理片').nk && !cand('某短剧').nk, '伦理 / 短剧 不进候选');
    ok(cand('老剧').play === 1 && cand('老剧').src === 'ti' && cand('老剧').st === 'none', '三年前更新的老剧也进候选、照样去认(不再只要近两年)', cand('老剧'));
    ok(cand('某新剧').st === 'none', 'TMDB 搜不到 → none');
    ok(T.calls.filter((c) => c.startsWith('/search/multi')).length === 9, '搜索次数:同一个基础片名只搜一次(庆余年 / 庆余年第二季),排期直认 / 一个字的不花', T.calls.filter((c) => c.startsWith('/search/multi')));
    const qyn = title('tv', 102);
    ok(qyn && qyn.play === '庆余年第二季' && qyn.cat === 'tv' && qyn.name === '庆余年', 'seo_title:主播放名 = 最近更新的那条', qyn);
    ok(title('tv', 103) && title('tv', 103).cat === 'variety', '奔跑吧分类 = 综艺');
    ok(title('tv', 601) && title('tv', 601).name === '雪中悍刀行<>&"', '名字原样存(输出时再转义)');
    ok(T.calls.includes('/tv/101/season/1') && T.calls.includes('/tv/102/season/2') && T.calls.includes('/movie/201'), '剩下的额度预热详情 + 最新两季', T.calls);
    ok(!T.calls.some((c) => /\/tv\/103\/season/.test(c)), '综艺不拉分集');

    console.log('② 额度:每天最多 dailyBudget 次');
    {
        const db2 = new Database(':memory:');
        const cal2 = createCalendar({ db: () => db2, sites: () => [], httpGet: async () => ({}), now: () => now });
        cal2.status();
        const ins2 = db2.prepare('INSERT INTO cal_items (day, nk, title, cat, remarks, ep, pic, year, area, t, sites, n) VALUES (?, ?, ?, ?, \'\', 0, \'\', 2023, \'\', ?, \'a\', 1)');
        for (const [i, nm] of ['繁花', '庆余年', '红楼梦', '流浪地球2', '雪中悍刀行'].entries()) ins2.run(today, tiNorm(nm), nm, nm === '流浪地球2' ? 'movie' : 'tv', NOW - i * 1000);
        let n = 0;
        const s2 = createSeo({ db: () => db2, tmdbGet: async (p, q) => { n++; return tmdbGet(p, q); }, getSiteUrl: () => SITE, updateCalendar: cal2, now: () => now, opts: Object.assign({}, OPTS, { dailyBudget: 2 }) });
        await s2.tick(); await s2.tick();
        ok(n === 2, '一天 2 次额度:两轮一共只调了 2 次', n);
        ok(db2.prepare("SELECT count(*) AS n FROM seo_cand WHERE st = ''").get().n === 3, '没轮到的留着明天');
        ok(db2.prepare("SELECT nk FROM seo_cand WHERE tried > 0 ORDER BY pri DESC").all().map((r) => r.nk).join() === '繁花,庆余年', '按优先级(最近更新的先)', db2.prepare('SELECT nk, pri FROM seo_cand').all());
        now = NOW + DAY;
        await s2.tick();
        ok(n === 4, '第二天额度恢复', n);
        now = NOW;
        s2.stop();
    }

    console.log('② 片名索引候选:不论多老;几个站都有的排前面,同样多再按最近更新');
    {
        const db3 = new Database(':memory:');
        const ti3 = createTitleIndex({ dbFile: ':memory:', sites: () => [], httpGet: async () => '', log: () => { } });
        const ins3 = ti3._db().prepare('INSERT INTO ti_titles (site, vod_id, name, norm, tname, t) VALUES (?, ?, ?, ?, ?, ?)');
        const T3 = (site, vid, name, t) => ins3.run(site, vid, name, tiNorm(name), '国产剧', t);
        T3('a', '1', '陈情令', Date.UTC(2019, 7, 1)); T3('b', '1', '陈情令', Date.UTC(2019, 7, 1)); T3('c', '1', '陈情令', Date.UTC(2019, 7, 2));
        T3('a', '2', '两站剧', NOW - 100 * DAY); T3('c', '2', '两站剧', NOW - 90 * DAY);
        T3('a', '3', '一站新剧', NOW - DAY);
        T3('b', '4', '一站旧剧', NOW - 400 * DAY);
        T3('b', '5', '一站坏时间', -5e12);
        const q3 = [];
        const s3b = createSeo({ db: () => db3, tmdbGet: async (p, x) => { q3.push(x && x.query); return { results: [] }; }, getSiteUrl: () => SITE, titleIndex: ti3, now: () => now, opts: Object.assign({}, OPTS, { tiKeep: 3, dailyBudget: 2 }) });
        await s3b.tick();
        const rows = db3.prepare('SELECT nk, n, t FROM seo_cand ORDER BY pri DESC').all();
        ok(rows.map((r) => r.nk).join() === '陈情令,两站剧,一站新剧', '留前 tiKeep 个:2019 年的三站剧排第一,两站 > 一站,一站里新的挤掉旧的', rows);
        ok(rows[0].n === 3 && rows[0].t === Date.UTC(2019, 7, 2) + 12 * 3600e3 && rows[1].n === 2, '几个站 / 最近更新时刻记对', rows);
        ok(q3.join() === '陈情令,两站剧', '按这个顺序去认(每天 2 次额度)', q3);
        s3b.stop(); ti3.stop();
    }

    console.log('③ 落地页');
    seo._clearCaches();
    T.calls = [];
    const fh = await get('/tv/101', GOOGLEBOT);
    {
        const h = fh.body;
        ok(fh.status === 200, '/tv/101 → 200', fh.status);
        ok(titleOf(h) === '繁花（2023）全集在线观看 - 更新至第12集 | E视界', 'title:更新至第N集(追剧日历)', titleOf(h));
        ok(canonOf(h) === SITE + '/tv/101', 'canonical = SITE_URL 主机', canonOf(h));
        ok(fh.headers.get('cache-control') === 'public, max-age=600, s-maxage=86400, stale-while-revalidate=86400', 'Cache-Control', fh.headers.get('cache-control'));
        ok(!/免费|无广告/.test(titleOf(h)) && descOf(h).startsWith('免费在线观看《繁花》全集，更新至第12集。') && !/免费/.test(descOf(h).slice(6)) && !/无广告/.test(descOf(h)) && Array.from(descOf(h)).length <= 120, 'title 没有「免费 / 无广告」;description 开头「免费在线观看《名》全集，更新至第N集。」、后面简介滤掉免费 / 无广告,≤ 120 字', descOf(h));
        const ld = ldOf(h);
        const g = ld[0] && ld[0]['@graph'];
        ok(g && g[0]['@type'] === 'TVSeries' && g[0].numberOfEpisodes === 30 && g[0].numberOfSeasons === 1 && g[0].url === SITE + '/tv/101', 'JSON-LD TVSeries', g && g[0]);
        ok(g && g[0].actor[0].name === '胡歌' && g[0].director[0].name === '王家卫' && g[0].image === SITE + '/api/tmdb-image/w500/fanhua.jpg' && g[0].datePublished === '2023-12-27', 'JSON-LD 演员 / 主创 / 图 / 日期');
        ok(g && g[1]['@type'] === 'BreadcrumbList' && g[1].itemListElement.length === 3 && g[1].itemListElement[1].item === SITE + '/category/tv', 'JSON-LD BreadcrumbList');
        ok(!/aggregateRating|AggregateRating|VideoObject/.test(h), '没有 aggregateRating / VideoObject');
        ok(!h.includes('</script><script>alert(1)') && h.includes('&lt;/script&gt;&lt;script&gt;alert(1)'), '简介里的 </script> 闭合不了标签,正文已转义');
        ok(h.includes('src="/api/tmdb-image/w342/fanhua.jpg"'), '海报走 /api/tmdb-image/w342');
        ok(h.includes('href="/?play=' + enc('繁花') + '">▶ 立即播放'), '立即播放 → /?play=片名');
        ok(h.includes('href="/tv/101/1/1"') && h.includes('href="/tv/101/1/3"') && !h.includes('href="/tv/101/1/2"'), '分集:有中文简介的集链到分集页,没简介的不链');
        ok(h.includes('href="/?play=' + enc('繁花') + '&amp;ep=' + enc('第2集') + '"'), '没分集页的集 → /?play=片名&ep=第N集');
        ok(!h.includes('&amp;ep=' + enc('第31集')), '集数不超过 TMDB 已播的');
        ok(h.includes('href="/tv/102"') && !h.includes('/tv/999'), '相关推荐只留片库里有的');
        ok(h.includes('登录 VPN 账号后自动跳过插播广告、换设备接着看'), '正文有登录提示');
        ok(h.includes('<html lang="zh-CN">') && !/<script(?! type="application\/ld\+json")/.test(h), '简体中文、没有外部 / 内联 JS');
        ok(T.calls.length === 0, '热的时候 0 次 TMDB', T.calls);
    }
    {
        seo._clearCaches();
        const b = await get('/tv/101', CHROME);
        ok(b.status === 200 && b.body === fh.body, 'Googlebot 与浏览器拿到同一份 HTML');
    }
    {
        const r = await get('/tv/102');
        const h = r.body;
        ok(titleOf(h) === '庆余年（2019）全集在线观看 - 第2季全36集 | E视界', '完结的剧:全N集;集数是第二季的 → 标出第几季', titleOf(h));
        ok(h.includes('<p class="upd">第2季 全36集</p>'), '更新行也标第几季');
        ok(h.includes('href="/?play=' + enc('庆余年第二季') + '">▶ 立即播放'), '主播放 = 最新一季的资源站片名');
        ok(h.includes('href="/tv/102/1/1"') && h.includes('href="/tv/102/2/1"') && h.includes('href="/tv/102/2/2"'), '两季都有分集页');
        ok(h.includes('href="/?play=' + enc('庆余年') + '&amp;ep=' + enc('第2集') + '"') && h.includes('第1季（46集）') && h.includes('第2季（36集）'), '第 1 季用没写季号的片名播');
    }
    {
        const r = await get('/movie/201');
        const g = ldOf(r.body)[0]['@graph'][0];
        ok(r.status === 200 && titleOf(r.body) === '流浪地球2（2023）在线观看 | E视界', '电影 title', titleOf(r.body));
        ok(g['@type'] === 'Movie' && g.duration === 'PT173M' && g.director[0].name === '郭帆' && g.director.length === 1, 'JSON-LD Movie');
        ok(r.body.includes('片长 173 分钟') && r.body.includes('中国大陆') && !r.body.includes('id="eps"'), '电影:片长、产地、没有分集');
    }
    {
        const r = await get('/tv/103');
        ok(r.status === 200 && titleOf(r.body) === '奔跑吧（2014）全集在线观看 | E视界' && r.body.includes('最近更新：第20261128期') && !r.body.includes('id="eps"'), '综艺:不写更新至第N集、不列分集', titleOf(r.body));
    }
    {
        T.calls = [];
        const a = await get('/tv/999'), b = await get('/movie/101'), c = await get('/tv/0101'), d = await get('/tv/104');
        ok(a.status === 404 && b.status === 404 && c.status === 404 && d.status === 404, 'TMDB 没这部 / 类型不对 / 前导 0 / 资源站没有(只在排期里)→ 404', [a.status, b.status, c.status, d.status]);
        ok(!a.headers.get('location') && /noindex/.test(a.body) && a.body.includes('href="/today"'), '404 是真 404(不跳转),页面带列表页链接');
        ok(T.calls.join() === '/tv/999,/movie/101,/tv/104', '片库里没有的现查:每个最多 1 次 TMDB 详情(资源站一个同名都没有就不搜);前导 0 不查', T.calls);
        seo._clearCaches();
        T.calls = [];
        const a2 = await get('/tv/999'), b2 = await get('/movie/101'), d2 = await get('/tv/104');
        ok(a2.status === 404 && b2.status === 404 && d2.status === 404 && T.calls.length === 0, '再来一次(清掉内存缓存也一样):还是 404、0 次 TMDB', [a2.status, b2.status, d2.status, T.calls]);
        ok(db.prepare("SELECT count(*) AS n FROM seo_miss WHERE k IN ('tv:999', 'movie:101', 'tv:104')").get().n === 3 && !title('tv', 104), '认不出的记进 seo_miss;不进片库');
    }
    {
        db.prepare("DELETE FROM seo_tmdb WHERE k = 'movie:201'").run();
        seo._clearCaches();
        T.calls = [];
        await get('/movie/201');
        ok(T.calls.length === 1, '冷的时候 1 次 TMDB(详情 + 演职员 + 推荐一起)', T.calls);
        seo._clearCaches();
        T.calls = [];
        await get('/movie/201');
        ok(T.calls.length === 0, '存进 SQLite 后再冷启动也是 0 次', T.calls);
    }
    {
        db.prepare("DELETE FROM seo_tmdb WHERE k = 'tv:301'").run();
        seo._clearCaches();
        T.fail = true;
        const r = await get('/tv/301');
        T.fail = false;
        ok(r.status === 503 && r.headers.get('retry-after') === '120' && !r.headers.get('location'), 'TMDB 连不上 → 503 + Retry-After(不跳转)', [r.status, r.headers.get('retry-after')]);
    }
    {
        seo._clearCaches();
        const r = await get('/tv/401');
        ok(r.status === 404 && title('tv', 401).gone === 1, 'TMDB 说没这部 → 404 并标记 gone', [r.status, title('tv', 401)]);
    }

    console.log('③ 分集页');
    {
        const r = await get('/tv/101/1/1');
        const g = ldOf(r.body)[0]['@graph'];
        ok(r.status === 200 && titleOf(r.body) === '繁花 第1集 在线观看 | E视界', '分集页 title', titleOf(r.body));
        ok(canonOf(r.body) === SITE + '/tv/101/1/1' && descOf(r.body).startsWith('免费在线观看《繁花》第1集。九十年代初的上海'), '分集页 canonical / description');
        ok(g[0]['@type'] === 'TVEpisode' && g[0].episodeNumber === 1 && g[0].partOfSeries['@type'] === 'TVSeries' && g[0].partOfSeries.url === SITE + '/tv/101' && g[0].partOfSeason.seasonNumber === 1, 'JSON-LD TVEpisode + partOfSeries', g[0]);
        ok(r.body.includes('href="/tv/101/1/3"') && r.body.includes('href="/tv/101#eps"') && r.body.includes('href="/?play=' + enc('繁花') + '&amp;ep=' + enc('第1集') + '"'), '下一集(跳过没简介的第 2 集)/ 回落地页 / 播放这一集');
        const s2 = await get('/tv/102/2/2');
        ok(s2.status === 200 && titleOf(s2.body) === '庆余年 第2季 第2集 在线观看 | E视界' && s2.body.includes(enc('庆余年第二季')) && s2.body.includes('href="/tv/102/2/1"'), '第二季分集页:标题带季、用第二季片名播、有上一集', titleOf(s2.body));
        const x = await get('/tv/101/1/2'), y = await get('/tv/101/1/99'), z = await get('/tv/103/10/1'), w = await get('/tv/101/0/1');
        ok(x.status === 404 && y.status === 404 && z.status === 404 && w.status === 404, '没简介 / 没这集 / 综艺 / 第 0 季 → 404', [x.status, y.status, z.status, w.status]);
        const t3 = await get('/tv/101/1/3');
        ok(t3.body.includes('本集：黄河路'), '有正式集名的显示集名');
    }

    console.log('④ 列表页');
    {
        const r = await get('/today');
        ok(r.status === 200 && /^今日更新 - 11月28日/.test(titleOf(r.body)) && canonOf(r.body) === SITE + '/today', '/today', titleOf(r.body));
        ok(r.body.includes('href="/tv/101">繁花</a>') && r.body.includes('href="/?play=' + enc('某新剧') + '" rel="nofollow">某新剧</a>') && !r.body.includes('某短剧'), '/today:认出来的链落地页,没认出来的 /?play=(nofollow),短剧不列');
        const c = await get('/category/tv');
        ok(c.status === 200 && titleOf(c.body) === '最新电视剧在线观看 - 今日更新 | E视界' && canonOf(c.body) === SITE + '/category/tv', '/category/tv', titleOf(c.body));
        ok(c.body.includes('href="/tv/101"') && !c.body.includes('href="/tv/401"') && !c.body.includes('href="/movie/201"'), '分类页只列这个分类、不列 gone 的');
        const s3 = createSeo({ db: () => db, tmdbGet, getSiteUrl: () => SITE, updateCalendar: cal, now: () => now, opts: Object.assign({}, OPTS, { pageSize: 2 }) });
        const app3 = express(); s3.install(app3);
        const srv3 = await new Promise((r2) => { const s = app3.listen(0, '127.0.0.1', () => r2(s)); });
        const g3 = async (p) => { const x = await fetch('http://127.0.0.1:' + srv3.address().port + p); return { status: x.status, body: await x.text() }; };
        const p1 = await g3('/category/tv'), p2 = await g3('/category/tv?page=2'), p9 = await g3('/category/tv?page=9'), pa = await g3('/category/tv?page=abc'), bad = await g3('/category/foo');
        ok(p1.body.includes('<link rel="next" href="' + SITE + '/category/tv?page=2">') && !p1.body.includes('rel="prev"'), '第 1 页:rel=next');
        ok(p2.status === 200 && canonOf(p2.body) === SITE + '/category/tv?page=2' && p2.body.includes('<link rel="prev" href="' + SITE + '/category/tv">') && titleOf(p2.body).includes('第2页'), '第 2 页:自己的 canonical + rel=prev', [canonOf(p2.body), titleOf(p2.body)]);
        ok(p9.status === 404 && pa.status === 404 && bad.status === 404, '超出页数 / 页码不是数字 / 没有的分类 → 404', [p9.status, pa.status, bad.status]);
        srv3.close(); s3.stop();
    }

    console.log('⑤ 站点地图');
    {
        const r = await get('/sitemap.xml');
        ok(r.status === 200 && /xml/.test(r.headers.get('content-type')) && wellFormed(r.body) && r.body.includes('<sitemapindex'), '/sitemap.xml 是合法的 sitemapindex', r.body.slice(0, 300));
        const locs = [...r.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((x) => x[1]);
        ok(locs.includes(SITE + '/sitemaps/hubs.xml') && locs.includes(SITE + '/sitemaps/titles-1.xml') && locs.includes(SITE + '/sitemaps/episodes-1.xml'), '索引列出 hubs / titles / episodes', locs);
        const all = [];
        for (const u of locs) {
            const c = await get(u.slice(SITE.length));
            ok(c.status === 200 && wellFormed(c.body) && c.body.includes('<urlset'), u + ' 合法', c.body.slice(0, 200));
            const us = [...c.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((x) => x[1]);
            ok(us.length > 0 && us.length <= 50000 && us.every((x) => x.startsWith(SITE + '/')), u + ' 条数 ≤ 50000、都在 SITE_URL 主机', us.length);
            ok(!/changefreq|priority/.test(c.body), u + ' 没有 changefreq / priority');
            ok([...c.body.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].every((x) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/.test(x[1])), u + ' lastmod 格式');
            all.push(...us);
        }
        ok(all.includes(SITE + '/tv/101') && all.includes(SITE + '/movie/201') && all.includes(SITE + '/tv/102'), 'titles 列出认出来的片子');
        ok(!all.includes(SITE + '/tv/401') && !all.includes(SITE + '/tv/104') && !all.includes(SITE + '/tv/701'), 'gone / 资源站没有 / 没认出来的不列');
        ok(all.includes(SITE + '/tv/101/1/1') && all.includes(SITE + '/tv/101/1/3') && !all.includes(SITE + '/tv/101/1/2') && all.includes(SITE + '/tv/102/2/2'), 'episodes 只列真有的分集页');
        ok(all.includes(SITE + '/today') && all.includes(SITE + '/category/tv') && all.includes(SITE + '/category/variety'), 'hubs 列出今日更新 / 分类');
        ok((await get('/sitemaps/titles-9.xml')).status === 404 && (await get('/sitemaps/evil.xml')).status === 404, '没有的子图 → 404');
        const lm = /<url><loc>https:\/\/ednovas\.video\/tv\/101<\/loc><lastmod>([^<]+)<\/lastmod>/.exec((await get('/sitemaps/titles-1.xml')).body);
        ok(lm && Date.parse(lm[1]) === NOW - 3600e3, '落地页 lastmod = 资源站最近更新时刻', lm && lm[1]);
    }

    console.log('⑤½ 片库里没有的 id:现查');
    {
        ok(!(await get('/sitemaps/titles-1.xml')).body.includes('/tv/90761'), '现查前:站点地图里没有《陈情令》');
        // 片名索引里有(2019 年 / 2023 年更新过,两个站),但后台还没排到:不在 seo_cand 里
        TI('s1', '20', '陈情令', '国产剧', Date.UTC(2019, 7, 1));
        TI('s2', '21', '陈情令', '国产剧', Date.UTC(2023, 8, 22));
        TI('s1', '22', '陈情令之乱魄', '剧情片', Date.UTC(2020, 4, 7));
        ok(!cand('陈情令').nk, '《陈情令》还不在候选里');
        T.calls = [];
        const r = await get('/tv/90761', GOOGLEBOT);
        ok(r.status === 200 && titleOf(r.body) === '陈情令（2019）全集在线观看 | E视界' && canonOf(r.body) === SITE + '/tv/90761', '能播、没认过的 id → 200 落地页', [r.status, titleOf(r.body)]);
        ok(r.body.includes('href="/?play=' + enc('陈情令') + '">▶ 立即播放'), '播放按钮用资源站片名');
        ok(T.calls.join() === '/tv/90761,/search/multi 陈情令', '现查:详情 1 次 + 没搜过的同名搜 1 次', T.calls);
        const t1 = title('tv', 90761);
        ok(t1 && t1.name === '陈情令' && t1.year === 2019 && t1.cat === 'tv' && t1.play === '陈情令' && t1.gone === 0 && t1.t === Date.UTC(2023, 8, 22), '写进 seo_title(lastmod = 资源站最近更新)', t1);
        ok(cand('陈情令').st === 'ok' && cand('陈情令').mid === 90761 && cand('陈情令').src === 'ondemand' && cand('陈情令').n === 2 && !cand('陈情令之乱魄').nk,
            'seo_cand 记为现查认出(ondemand);只是开头一样的「陈情令之乱魄」不算', [cand('陈情令'), cand('陈情令之乱魄')]);
        T.calls = [];
        const r2 = await get('/tv/90761');
        seo._clearCaches();
        const r3 = await get('/tv/90761');
        ok(r2.status === 200 && r3.status === 200 && T.calls.length === 0, '再来:0 次 TMDB(片库里已经有了)', T.calls);
        now = NOW + 3601e3;   // 站点地图 1 小时重算一次
        const sm = await get('/sitemaps/titles-1.xml'), ct = await get('/category/tv');
        ok(sm.body.includes('<loc>' + SITE + '/tv/90761</loc>') && ct.body.includes('href="/tv/90761"'), '下一次重算的站点地图 / 分类页带上它', sm.body.slice(0, 600));
        now = NOW;

        // 同名的别的版本:资源站的「红楼梦」写了 2010 年、已认成 301 → 87 版(300)不认,也不用搜
        T.calls = [];
        const h = await get('/tv/300');
        ok(h.status === 404 && T.calls.join() === '/tv/300' && !title('tv', 300), '同名别的版本(资源站那部认成了 2010 版)→ 404,不搜', T.calls);
        // 《寻找》:同名一部剧一部电影(后台分不清),资源站放在「国产剧」→ 电影不认、剧认(用后台搜过的结果,不再搜)
        T.calls = [];
        const m7 = await get('/movie/702'), t7 = await get('/tv/701');
        ok(m7.status === 404 && t7.status === 200 && T.calls.join() === '/movie/702,/tv/701', '资源站分类是剧:同名电影 404、剧 200,不再搜', [m7.status, t7.status, T.calls]);
        ok(cand('寻找').st === 'ok' && cand('寻找').mtype === 'tv' && cand('寻找').mid === 701 && !!title('tv', 701) && !title('movie', 702), '《寻找》记到剧 701', cand('寻找'));

        // 查不清:额度用完 / TMDB 出错 → 503(不是 404),也不记成认不出
        const mk = (o2) => {
            const s = createSeo({ db: () => db, tmdbGet, getSiteUrl: () => SITE, escapeHtml, updateCalendar: cal, titleIndex: ti, now: () => now, opts: Object.assign({}, OPTS, o2) });
            const a = express(); s.install(a);
            return new Promise((ok2) => {
                const sv = a.listen(0, '127.0.0.1', () => ok2({ s, sv, get: async (p) => { const x = await fetch('http://127.0.0.1:' + sv.address().port + p); return { status: x.status, headers: x.headers, body: await x.text() }; } }));
            });
        };
        for (const [o2, label] of [[{ fgDaily: 0 }, '页面额度用完'], [{ odDaily: 0 }, '现查每天的额度用完'], [{ odPerMin: 0 }, '现查每分钟的额度用完']]) {
            const x = await mk(o2);
            T.calls = [];
            const r5 = await x.get('/tv/90763');
            ok(r5.status === 503 && r5.headers.get('retry-after') === '120' && T.calls.length === 0, label + ' → 503 + Retry-After,不请求 TMDB', [r5.status, T.calls]);
            x.sv.close(); x.s.stop();
        }
        T.fail = true;
        const f5 = await get('/tv/90763');
        T.fail = false;
        ok(f5.status === 503 && !db.prepare("SELECT 1 AS x FROM seo_miss WHERE k = 'tv:90763'").get(), 'TMDB 出错 → 503,不记成认不出', f5.status);
        T.calls = [];
        const g5 = await get('/tv/90763');
        ok(g5.status === 404 && T.calls.join() === '/tv/90763', 'TMDB 好了再来:真没有 → 404', [g5.status, T.calls]);
        ok(seo.status().misses >= 5, 'status() 带认不出的条数', seo.status().misses);
        seo._clearCaches();
    }

    console.log('⑥ canonicalForPlaySync / footerHtml');
    {
        seo._clearCaches();
        ok(seo.canonicalForPlaySync('繁花') === null, '第一次:只查内存 → null(排到下一轮事件循环查库)');
        await new Promise((r) => setImmediate(r));
        ok(seo.canonicalForPlaySync('繁花') === SITE + '/tv/101', '查完之后 → 落地页地址');
        ok(seo.canonicalForPlaySync('庆余年第二季') === null, '没查过的另一部先 null');
        await new Promise((r) => setImmediate(r));
        ok(seo.canonicalForPlaySync('庆余年第二季') === SITE + '/tv/102' && seo.canonicalForPlaySync(' 繁花 ', 'https://e.show') === 'https://e.show/tv/101', '季名 → 剧的落地页;给了 siteUrl 用它');
        seo.canonicalForPlaySync('某新剧'); seo.canonicalForPlaySync('沉默的真相'); seo.canonicalForPlaySync('');
        await new Promise((r) => setImmediate(r));
        ok(seo.canonicalForPlaySync('某新剧') === null && seo.canonicalForPlaySync('沉默的真相') === null && seo.canonicalForPlaySync('') === null, '没认出来 / gone / 空 → null');
        const f = seo.footerHtml(SITE);
        ok(f.includes('class="dg-seo-foot"') && f.includes('href="/today"') && f.includes('href="/category/tv"') && f.includes('href="/tv/101">繁花</a>'), 'footerHtml:列表页 + 今天更新的片子', f);
        ok(f.includes('雪中悍刀行&lt;&gt;&amp;&quot;') && !f.includes('雪中悍刀行<>'), 'footerHtml 转义片名');
        ok(!f.includes('/tv/401') && !f.includes('play='), 'footerHtml 只链落地页');
        ok(seo.footerHtml(SITE) === f, 'footerHtml 有缓存');
    }

    console.log('⑦ 过期先用着 / 出错重试');
    {
        now = NOW + 3 * DAY;   // 详情缓存(2 天)过期了
        seo._clearCaches();
        T.calls = [];
        const r = await get('/tv/101');
        ok(r.status === 200 && T.calls.length === 0, '详情过期:页面先用旧的,不现查', T.calls);
        await seo.tick();
        ok(T.calls.includes('/tv/101'), '下一轮后台刷新过期的详情', T.calls);
        CI('新剧甲', 'tv', '更新至第1集', 1, 2026, now - 1000, 1, '2026-12-01');
        SEARCH['新剧甲'] = [tv(801, '新剧甲', '2026-11-01')];
        T.fail = true;
        await seo.tick();
        T.fail = false;
        ok(cand('新剧甲').st === 'err', 'TMDB 出错 → err', cand('新剧甲'));
        await seo.tick();
        ok(cand('新剧甲').st === 'err', '6 小时内不重试');
        now += 7 * 3600e3;
        await seo.tick();
        ok(cand('新剧甲').st === 'ok' && cand('新剧甲').mid === 801, '过了 6 小时重试成功', cand('新剧甲'));
        ok(cand('陈情令').src === 'ondemand' && cand('陈情令').st === 'ok' && cand('陈情令').mid === 90761 && seo.status().ondemand === 2, '片名索引又扫了一遍:现查认出的记号 / 认片结果都还在', [cand('陈情令'), seo.status().ondemand]);
        now = NOW;
        seo._clearCaches();
    }

    console.log('⑧ 退化');
    {
        const s0 = createSeo({ db: () => null, tmdbGet: null, getSiteUrl: () => SITE, updateCalendar: null, titleIndex: null, now: () => now });
        await s0.tick();
        ok(s0.footerHtml(SITE) === '' && s0.canonicalForPlaySync('繁花') === null, '没 sqlite 没 TMDB:footer 空、canonical null');
        const a0 = express(); s0.install(a0);
        const sv = await new Promise((r) => { const s = a0.listen(0, '127.0.0.1', () => r(s)); });
        const g0 = async (p) => { const x = await fetch('http://127.0.0.1:' + sv.address().port + p); return { status: x.status, body: await x.text() }; };
        const l = await g0('/tv/101'), sm = await g0('/sitemap.xml'), td = await g0('/today'), ct = await g0('/category/tv'), hb = await g0('/sitemaps/hubs.xml');
        ok(l.status === 404 && sm.status === 200 && wellFormed(sm.body) && !sm.body.includes('titles-') && wellFormed(hb.body), '落地页 404,站点地图只有 hubs', [l.status, sm.status]);
        ok(td.status === 200 && /noindex/.test(td.body) && ct.status === 200 && /noindex/.test(ct.body), '空列表页 200 + noindex');
        sv.close(); s0.stop();
        let thrown = false;
        const sT = createSeo({ db: () => { throw new ReferenceError('TDZ'); }, tmdbGet, getSiteUrl: () => SITE, now: () => now });
        try { await sT.tick(); sT.footerHtml(SITE); sT.canonicalForPlaySync('繁花'); await new Promise((r) => setImmediate(r)); } catch (e) { thrown = true; }
        ok(!thrown, 'db() 抛错(server.js 启动早期 TDZ)当作没库');
        const s1 = createSeo({ db: () => null, tmdbGet, getSiteUrl: () => SITE, now: () => now });
        const a1 = express(); s1.install(a1);
        const sv1 = await new Promise((r) => { const s = a1.listen(0, '127.0.0.1', () => r(s)); });
        const x1 = await fetch('http://127.0.0.1:' + sv1.address().port + '/tv/101');
        ok(x1.status === 200 && titleOf(await x1.text()).startsWith('繁花'), '没 sqlite 有 TMDB(Vercel):落地页照样出(内存缓存)');
        sv1.close(); s1.stop();
    }
} finally {
    server.close();
    seo.stop();
}

console.log(`\n${fail ? '❌' : '✅'} seo-test: ${pass} 通过, ${fail} 失败`);
if (logs.length) console.log('  [SEO 日志] ' + logs.slice(0, 5).join(' | '));
process.exit(fail ? 1 : 0);
