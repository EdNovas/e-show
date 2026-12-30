#!/usr/bin/env node
// 🧊 别让一条数据库查询把整个网站停住(离线、零网络):node scripts/db-stall-test.mjs
//   better-sqlite3 是同步的:一条查询要从磁盘读几十万页,这几分钟里整个网站一个请求都答不了。
//   线上 2026-12-20 一天停了一百多分钟(nginx 2.2 万次 504),就是下面这几处:
//   ① server.js 每小时清过期缓存:一口气删几千条 → 现在每干 25ms 歇 100ms
//   ② lib/danmaku-store 算总大小:SUM(bytes) 要把每集弹幕本体读一遍 → 现在 SUM(length(gz)) 只看行头
//   ③ lib/shorts-feed 分类页数数 / 搜片名:扫几百 MB 的表 → 现在全在 shorts_items_f 小索引里做
//   ④ lib/seo 按片名找落地页:SQLite 挑了 (gone, t) 索引,找不到就翻完 6 万多部 → 现在走片名索引
//   ⑤ lib/seo 的站点地图:一口气读完 20 万条 → 现在按主键一段一段读、段间让路
//   ⑥ lib/seo 清 30 天没刷新的 TMDB 缓存(重启后 3 分多钟一次、每天一次):一句 DELETE 把几百 MB 的表从头读到尾
//      (2026-12-28 重启后停了 5 分多钟,谷歌正好抓到 5xx)→ 现在只翻 (k, at) 小索引、20 条一批删
//   查询计划只看表结构,不看数据量,所以小库上看到的计划就是线上的计划。改这几处的 SQL 后必跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const Database = dep('better-sqlite3');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 500))); } };
// 记下跑过的 SQL,事后逐条看查询计划
const spy = (db) => { const seen = new Set(), raw = db.prepare.bind(db); db.prepare = (sql) => { seen.add(sql); return raw(sql); }; return { seen, plan: (sql) => raw('EXPLAIN QUERY PLAN ' + sql).all(...Array((sql.match(/\?/g) || []).length).fill('x')).map((r) => r.detail).join(' / ') }; };

console.log('① 每小时清过期缓存:一小批一小批删');
{
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const a = src.indexOf('class CacheManager {'), b = src.indexOf('const cacheManager = new CacheManager(CACHE_TYPE);');
    ok(a > 0 && b > a, 'server.js 里找到 CacheManager');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbstall-'));
    const file = path.join(dir, 'cache.db');
    let clock = 1.8e12; const REAL = clock;
    const FakeDate = { now: () => (clock += 10) };              // 每看一次表就过 10ms → 一小批最多两三条
    let timers = [];
    const fakeTimeout = (fn, ms) => { timers.push([fn, ms]); return { unref() { } }; };
    const quiet = { log: (...x) => logs.push(x.join(' ')), warn: () => { }, error: (...x) => logs.push('E ' + x.join(' ')) }, logs = [];
    const make = new Function('fs', 'require', 'CACHE_DB_FILE', 'Date', 'setTimeout', 'console', src.slice(a, b) + '\nreturn CacheManager;');
    const CM = make(fs, (m) => dep(m), file, FakeDate, fakeTimeout, quiet);
    const seed = new CM('sqlite');
    const ins = seed.db.prepare('INSERT INTO cache (category, key, value, expire) VALUES (?, ?, ?, ?)');
    seed.db.transaction(() => { for (let i = 0; i < 300; i++) ins.run('search', 'old' + i, 'x'.repeat(14000), REAL - 1000 - i); for (let i = 0; i < 50; i++) ins.run('search', 'live' + i, 'y', REAL + 1e9); })();
    seed.db.close();
    const count = (db, w) => db.prepare('SELECT count(*) c FROM cache WHERE ' + w).get().c;

    const cm = new CM('sqlite');
    ok(count(cm.db, '1') === 350, '启动建库时不删过期的(以前这里先停一次)', count(cm.db, '1'));
    cm.cleanup();
    const left = count(cm.db, "key LIKE 'old%'");
    ok(left > 290 && left < 300 && timers.length === 1 && timers[0][1] >= 50, 'cleanup() 只删几条就回来,剩下的排到后面', [left, timers.length, timers[0] && timers[0][1]]);
    cm.cleanup();
    ok(timers.length === 1, '上一轮没清完时再叫一次:不重复开');
    // 清到一半,有人把其中一条重新写了(新内容、没过期)→ 不能删
    cm.set('search', 'old5', { fresh: 1 }, 99999999);
    let slices = 1, maxPer = 0;
    while (timers.length && slices < 5000) { const before = count(cm.db, '1'), [fn] = timers.shift(); fn(); slices++; maxPer = Math.max(maxPer, before - count(cm.db, '1')); }
    ok(maxPer <= 4 && slices > 80, '每一小批最多几条', [maxPer, slices]);
    ok(count(cm.db, "key LIKE 'old%'") === 1 && cm.get('search', 'old5').fresh === 1 && count(cm.db, "key LIKE 'live%'") === 50, '过期的删干净;没过期的、中途重写过的都还在', [count(cm.db, "key LIKE 'old%'"), count(cm.db, "key LIKE 'live%'")]);
    ok(logs.some((x) => /Cleaned 299 expired/.test(x)), '清完报一声总数', logs.slice(-2));
    cm.db.prepare('UPDATE cache SET expire = 1').run();
    cm.cleanup(); cm.db.close();
    while (timers.length) timers.shift()[0]();
    ok(cm._sweeping === false && logs.some((x) => /^E /.test(x)), '中途出错:这一轮算了、不抛错,下次还能再来');
    ok(!/DELETE FROM cache WHERE expire < \?/.test(src), 'server.js 里没有「一句删光所有过期缓存」');
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log('② 弹幕库:算大小 / 挑最久没看的不读弹幕本体');
{
    const { createStore } = require(path.join(ROOT, 'lib/danmaku-store'));
    const db = new Database(':memory:'), s = spy(db);
    let t = 1e12;
    const st = createStore({ db: () => db, now: () => t, maxBytes: 3000, pruneEveryMs: 0 });
    const data = (n, k) => Array.from({ length: n }, (_, i) => [i, 0, 1, 'u', k + Math.sin(i * 7919 + k.length)]);
    for (let i = 0; i < 12; i++) { t += 1000; st.put('k' + i, data(40, 'k' + i)); }
    const real = db.prepare('SELECT count(*) c, sum(length(gz)) s FROM danmaku_store').get();
    ok(real.s <= 3000 && real.c > 0 && real.c < 12, '超了容量照样按最久没看的淘汰', real);
    ok(db.prepare("SELECT count(*) c FROM danmaku_store WHERE k = 'k11'").get().c === 1 && db.prepare("SELECT count(*) c FROM danmaku_store WHERE k = 'k0'").get().c === 0, '留新的、删旧的');
    const stat = st.stats();
    const bad = [...s.seen].filter((q) => /^\s*SELECT/i.test(q) && /danmaku_store/.test(q) && /\bbytes\b/.test(q.replace(/AS\s+bytes/gi, '')));
    ok([...s.seen].some((q) => /SUM\(length\(gz\)\)/.test(q)) && bad.length === 0, '没有查询去读排在弹幕本体后面的 bytes 列', bad);
    ok(stat.bytes === real.s && stat.rows === real.c, '后台看到的条数 / 占用大小没变', [stat, real]);
}

console.log('③ 短剧分类页:筛选 / 计数 / 搜片名只翻小索引');
{
    const { createShortsFeed } = require(path.join(ROOT, 'lib/shorts-feed'));
    const db = new Database(':memory:'), s = spy(db);
    const f = createShortsFeed({ db: () => db, sites: () => [], get: async () => null, now: () => 1.8e12 });
    f.status();   // 建表
    const ins = db.prepare("INSERT INTO shorts_items (nk, title, eps, t, score, srcs, tags, whole) VALUES (?, ?, 20, ?, ?, ?, ?, ?)");
    db.transaction(() => { for (let i = 0; i < 90; i++) ins.run('剧' + i, i % 9 ? '普通短剧' + i : '神 医' + i, 1.79e12 + i, i % 5, JSON.stringify([{ site_key: 'a', line: '第1集$https://a/' + i }]), i % 2 ? ',nixi,dushi,' : ',dushi,', i % 3 ? 0 : 1); })();
    s.seen.clear();
    const c = f.cats(), l1 = f.list({ cat: 'nixi', limit: 5 }), l2 = f.list({ q: '神医', sort: 'hot', limit: 5 }), l3 = f.list({ only: 'eps', cat: 'nixi', q: '普通' }), l4 = f.list({}), fd = f.feed(0, 8);
    ok(c.total === 90 && c.eps === 60 && c.tags.find((x) => x.k === 'nixi').n === 45 && c.tags.find((x) => x.k === 'dushi').n === 90, 'cats 数字对', c);
    ok(l1.total === 45 && l1.items.length === 5 && l1.items[0].id === '剧89' && l1.items[1].id === '剧87', '按题材筛、按时间排', l1.items.map((x) => x.id));
    ok(l2.total === 10 && l2.items.length === 5 && l2.items.every((x) => /神 医/.test(x.title)), '搜片名(忽略空格)、按热度排', [l2.total, l2.items.map((x) => x.title)]);
    ok(l3.total === f.list({ only: 'eps', cat: 'nixi', q: '普通', full: 1 }).total && l3.items.every((x) => !x.whole), '几个条件一起', l3.total);
    ok(l4.total === 90 && l4.items[0].id === '剧89' && fd.items.length === 8 && fd.items[0].srcs.length === 1, '不筛的列表 / 竖屏刷照旧,行是完整的', [l4.items[0], fd.items[0]]);
    const plans = [...s.seen].filter((q) => /^\s*SELECT/i.test(q) && /shorts_items/.test(q)).map((q) => [q, s.plan(q)]);
    const bad = plans.filter(([, p]) => /SCAN (TABLE )?shorts_items(?! USING COVERING INDEX)/.test(p) || (/SEARCH (TABLE )?shorts_items USING INDEX/.test(p)));
    ok(plans.length >= 6 && bad.length === 0, '没有一条查询去扫整张表', bad.length ? bad : plans.length);
}

console.log('④ 按片名找落地页:走片名索引');
{
    const { createSeo } = require(path.join(ROOT, 'lib/seo'));
    const express = dep('express');
    const db = new Database(':memory:'), s = spy(db);
    const NOW = Date.UTC(2026, 11, 21, 4), day = '2026-12-21';
    db.exec('CREATE TABLE cal_items (day TEXT, nk TEXT, title TEXT, cat TEXT, remarks TEXT, n INTEGER, ep INTEGER, season INTEGER, year INTEGER, t INTEGER, PRIMARY KEY (day, nk)); CREATE TABLE cal_sched (tmdb INTEGER, day TEXT, t INTEGER)');
    const seo = createSeo({ db: () => db, tmdbGet: async (p) => { if (/^\/movie\/1$/.test(p)) return { id: 1, title: '零女特警2', release_date: '1995-01-01', overview: '讲一个女警的故事。', poster_path: '/a.jpg', genres: [], credits: { cast: [], crew: [] } }; return { results: [] }; },
        getSiteUrl: () => 'https://e.show', updateCalendar: { status: () => ({}) }, now: () => NOW });
    seo.status();
    const it = db.prepare("INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, gone) VALUES ('tv', ?, ?, ?, 2026, 'tv', ?, '', ?, 0)");
    db.transaction(() => { for (let i = 1; i <= 50; i++) it.run(i, '某剧' + i, '某剧' + i, '某剧' + i, NOW - i * 1000); it.run(99, '零女特警', '零女特警', '零女特警', NOW - 5); })();
    const ci = db.prepare("INSERT INTO cal_items (day, nk, title, cat, remarks, n, ep, season, year, t) VALUES (?, ?, ?, 'tv', '更新至1集', 2, 1, 1, 2026, ?)");
    for (let i = 0; i < 30; i++) ci.run(day, i < 10 ? '某剧' + (i + 1) : '没有的剧' + i, i < 10 ? '某剧' + (i + 1) : '没有的剧' + i, NOW);
    seo._clearCaches();
    const app = express(); seo.install(app);
    const sv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    const get = async (p) => { const x = await fetch('http://127.0.0.1:' + sv.address().port + p); return { status: x.status, body: await x.text() }; };
    try {
        const td = await get('/today');
        ok(td.status === 200 && td.body.includes('href="/tv/1"') && td.body.includes('没有的剧20'), '/today 照常:认得的链落地页,不认得的链播放', td.status);
        ok(seo.canonicalForPlaySync('某剧7') === 'https://e.show/tv/7' && seo.canonicalForPlaySync('没有的剧') === null, '/?play= 找落地页照常');
        const nf = await get('/movie/1');
        ok(nf.status === 404, '没片源的电影 404(页面里按片名开头找相近的)', nf.status);
        const qs = [...s.seen].filter((q) => /FROM seo_title/.test(q) && /\bnk\s*(=|>=)\s*\?/.test(q));
        const plans = qs.map((q) => [q, s.plan(q)]);
        const bad = plans.filter(([, p]) => !/seo_title USING (COVERING )?INDEX seo_title_nk/.test(p));
        ok(qs.length >= 2 && bad.length === 0, '按片名查 seo_title 的都走 seo_title_nk', bad.length ? bad : qs.length);
    } finally { sv.close(); seo.stop(); }
}

console.log('⑤ 站点地图:一段一段算、段间让路');
{
    const { createSeo } = require(path.join(ROOT, 'lib/seo'));
    const express = dep('express');
    const db = new Database(':memory:'), s = spy(db);
    const NOW = Date.UTC(2026, 11, 21, 4);
    const seo = createSeo({ db: () => db, tmdbGet: null, getSiteUrl: () => 'https://e.show', now: () => NOW, opts: { coreMax: 50, smapChunk: 100, smapGapMs: 1 } });
    seo.status();
    db.transaction(() => {
        const it = db.prepare("INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, gone, ns) VALUES (?, ?, ?, ?, 2026, ?, ?, '', ?, ?, ?)");
        const ic = db.prepare("INSERT INTO seo_cand (nk, name, cat, year, t, play, st, mtype, mid, season) VALUES (?, ?, 'tv', 2026, 1, 1, 'ok', 'tv', ?, ?)");
        const is = db.prepare('INSERT INTO seo_season (id, season, ok, mt) VALUES (?, ?, ?, ?)'), ie = db.prepare('INSERT INTO seo_ep (id, season, ep, t) VALUES (?, ?, ?, ?)');
        for (let i = 1; i <= 400; i++) {
            const tv = i % 2 === 1;
            it.run(tv ? 'tv' : 'movie', i, '片' + i, '片' + i, tv ? (i % 10 === 1 ? 'variety' : 'tv') : 'movie', '片' + i, NOW - i * 1000, i === 7 ? 2 : 0, tv ? 2 : 0);
            if (tv) for (const n of [1, 2]) { if (i !== 9 || n === 1) ic.run('片' + i + '第' + n + '季', '片' + i, i, n); is.run(i, n, i === 11 ? 0 : 1, NOW - i * 1000 - n); for (let e = 1; e <= 3; e++) ie.run(i, n, e, NOW - i * 1000 - e); }
        }
    })();
    seo._clearCaches(); s.seen.clear();
    const app = express(); seo.install(app);
    const sv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    const locs = async (p) => { const x = await fetch('http://127.0.0.1:' + sv.address().port + p); const t = await x.text(); return x.status === 200 ? [...t.matchAll(/<loc>https:\/\/e\.show([^<]*)<\/loc>/g)].map((m) => m[1]) : x.status; };
    try {
        // 几个爬虫同时来:只算一遍
        const raw = db.prepare; let epReads = 0;
        db.prepare = (q) => { const st = raw(q); if (/FROM seo_ep/.test(q)) { const all = st.all.bind(st); st.all = (...a) => { epReads++; return all(...a); }; } return st; };
        const [t1, t2, se, ep] = await Promise.all([locs('/sitemaps/titles-1.xml'), locs('/sitemaps/titles-1.xml'), locs('/sitemaps/seasons-1.xml'), locs('/sitemaps/episodes-1.xml')]);
        db.prepare = raw;
        ok(epReads === 13, '分集 1200 条一次读 100 条(12 段 + 收尾 1 段),几个请求同时来也只算一遍', epReads);
        ok(t1.length === 399 && t1[0] === '/tv/1' && t1[1] === '/movie/2' && !t1.includes('/tv/7') && t1.join() === t2.join(), '落地页一部不少、最近更新的在前、下架的不列', [t1.length, t1.slice(0, 3)]);
        const tvs = Array.from({ length: 200 }, (_, i) => i * 2 + 1).filter((i) => i % 10 !== 1 && i !== 7);
        const wantS = tvs.flatMap((i) => (i === 9 ? [1] : [1, 2]).map((n) => '/tv/' + i + '/season/' + n));
        ok(se.slice().sort().join() === wantS.slice().sort().join() && se[0] === '/tv/3/season/1', '季页:综艺 / 下架的 / 这一季没片源的不列', [se.length, wantS.length, se.slice(0, 3)]);
        ok(ep.length === wantS.length * 3 && ep[0] === '/tv/3/1/1' && !ep.some((x) => /^\/tv\/(1|7|11)\//.test(x)) && !ep.includes('/tv/9/2/1'), '分集页:同样的规则,最近播出的在前', [ep.length, wantS.length * 3, ep.slice(0, 3)]);
        // 算到一半下架了一部:出来的名单里不能有它
        seo._clearCaches();
        const p = locs('/sitemaps/titles-1.xml');
        await new Promise((r) => setTimeout(r, 8));
        seo.block({ type: 'movie', id: 2, reason: 'dmca' });
        ok(!(await p).includes('/movie/2'), '算到一半下架的片子不会漏出去');
        const c = await locs('/sitemaps/core.xml'), ix = await locs('/sitemap.xml');
        ok(c.length === 50 && ix.includes('/sitemaps/core.xml') && !ix.some((x) => /titles|episodes|seasons|persons/.test(x)), '平时用的那份只报精选', [c.length, ix]);
        const plans = [...s.seen].filter((q) => /^\s*SELECT/i.test(q) && /FROM seo_(title|cand|season|ep)\b/.test(q)).map((q) => [q, s.plan(q)]);
        const bad = plans.filter(([, x]) => /SCAN|TEMP B-TREE/.test(x));
        ok(plans.length >= 8 && bad.length === 0, '每一段都顺着主键 / 索引读,没有整表扫、没有先排序', bad.length ? bad : plans.length);
    } finally { sv.close(); seo.stop(); }
}

console.log('⑥ 清放太久的 TMDB 缓存:只翻小索引、一小批一小批删');
{
    const { createSeo } = require(path.join(ROOT, 'lib/seo'));
    const { createHubs } = require(path.join(ROOT, 'lib/seo/hubs'));
    const db = new Database(':memory:'), s = spy(db);
    const NOW = Date.UTC(2026, 11, 30, 4), DAY = 86400e3;
    const seo = createSeo({ db: () => db, tmdbGet: null, getSiteUrl: () => 'https://e.show', now: () => NOW, opts: { trimScan: 100, trimBatch: 20, trimGapMs: 1 } });
    seo.status();
    const ins = db.prepare('INSERT INTO seo_tmdb (k, v, at) VALUES (?, ?, ?)');
    db.transaction(() => { for (let i = 0; i < 1000; i++) ins.run('movie:' + i, 'x'.repeat(5000), NOW - (i % 3 ? 5 : 31) * DAY); })();
    s.seen.clear();
    // 每一批最多删几条、批与批之间别的请求插不插得进来
    let ticks = 0, maxPer = 0, last = 1000;
    const cnt = db.prepare('SELECT count(*) c FROM seo_tmdb');
    const iv = setInterval(() => { ticks++; const c = cnt.get().c; maxPer = Math.max(maxPer, last - c); last = c; }, 0);
    const n = await seo._trimTmdb();
    clearInterval(iv);
    ok(n === 334 && cnt.get().c === 666 && db.prepare('SELECT count(*) c FROM seo_tmdb WHERE at < ?').get(NOW - 30 * DAY).c === 0, '放了 30 天以上的删干净,别的一条不少', [n, cnt.get().c]);
    ok(ticks >= 10 && maxPer <= 80, '分很多小批,中间一直让得出来', [ticks, maxPer]);
    const mine = [...s.seen].filter((q) => /seo_tmdb/.test(q) && !/count\(\*\)/.test(q)).map((q) => [q, s.plan(q)]);
    const bad = mine.filter(([, p]) => /SCAN/.test(p));
    ok(mine.length === 2 && bad.length === 0 && mine.some(([, p]) => /USING COVERING INDEX seo_tmdb_ka/.test(p)), '找哪些太久没刷新:只翻 (k, at) 小索引,不读详情本体', mine);
    const src = fs.readFileSync(path.join(ROOT, 'lib/seo/index.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    ok(!/DELETE FROM seo_tmdb WHERE at </.test(src), '没有「一句删光」');
    // 入口页每天对一遍片库:只要详情的缓存时刻,也走小索引
    db.prepare("INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, gone) VALUES ('movie', 1, 'a', 'a', 2026, 'movie', 'a', '', ?, 0)").run(NOW);
    s.seen.clear();
    const hubs = createHubs({ db: () => db, tmdbGet: null, getSiteUrl: () => 'https://e.show', now: () => NOW, opts: { gapMs: 0 } });
    ok(await hubs.rebuild() === true, '入口页照常整理');
    const jn = [...s.seen].filter((q) => /LEFT JOIN seo_tmdb/.test(q)).map((q) => s.plan(q));
    ok(jn.length === 1 && /COVERING INDEX seo_tmdb_ka/.test(jn[0]), '对片库那条:详情缓存的时刻从小索引拿', jn);
    hubs.stop(); seo.stop();
}

console.log('\n' + (fail ? '❌' : '✅') + ' db-stall-test: ' + pass + ' 通过, ' + fail + ' 失败');
setTimeout(() => process.exit(fail ? 1 : 0), 50);
