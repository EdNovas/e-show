#!/usr/bin/env node
// 稀饭动漫(lib/kazumi/xifan.js)测试:全部离线,用编的数据(格式照它的页面和接口)。
//   node scripts/xifan-test.mjs
// 最要紧的几条:搜索一次都不问它 / 点了线路才取选集、放的时候才领地址 / 被限流就停手 / 前端不给它测速、不自动选它。
// 改 lib/kazumi/xifan.js、网页的 srcLazy / _lazyNext / _lazyQ / _lazyPic、电视版的 isLazyKey 后必跑。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const X = require(path.join(ROOT, 'lib/kazumi/xifan.js'));
const R = require(path.join(ROOT, 'lib/kazumi/resolvers.js'));

let pass = 0, fail = 0;
const failures = [];
function ok(cond, name, extra) {
    if (cond) pass++;
    else { fail++; failures.push(name + (extra !== undefined ? '  →  ' + JSON.stringify(extra) : '')); }
}
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b });
const code = (p) => p.then(() => 'ok', (e) => e.code || e.message);

// ---------- 编的数据 ----------
const T0 = Date.UTC(2026, 11, 25);
const HOUR = 3600e3, DAY = 24 * HOUR;
const row = (id, title, x) => Object.assign({ id, title, title_original: null, aliases: null, release_year: 2026, format: 'tv', total_episodes: 12, current_episodes: 12, is_finished: true, cover_url: 'https://img.example/' + id + '.jpg', total_count: 0 }, x || {});
const LIST = [
    row(9006, '测试魔法师要统一天下 第二季', { title_original: 'テスト魔術師 第2期', aliases: ['测试魔法师要统一天下', 'Test Mage 2nd Season'], current_episodes: 3, is_finished: false }),
    row(9005, '测试魔法师要统一天下', { title_original: 'テスト魔術師', aliases: ['Test Mage'], release_year: 2024 }),
    row(9004, 'Magic Test Rayearth', { title_original: '魔法騎士テスト', aliases: ['魔法骑士测试', 'Magic Test'], release_year: 1994, total_episodes: 49, current_episodes: 49 }),
    row(9003, '测试剧场版 无限城', { format: 'movie', total_episodes: 1, current_episodes: 1, release_year: 2025 }),
    row(9002, '还没开播的测试片', { current_episodes: 0, is_finished: false }),
    row(9001, 'Fairy Test Tail', { release_year: 2009, total_episodes: 175, current_episodes: 175 }),
];
const ep = (id, n, x) => Object.assign({ id, kind: 'main', title: '第' + n + '话的标题', available_at: '2026-10-08T17:44:13.885903+00:00', release_date: '2026-10-08', episode_number: n, stale_update_eligible_at: '2026-10-17' }, x || {});
// 和它的页面一样:数据切成几段字符串(故意从 "sources" 中间切开),外面再套一层转义
function pageHtml(name, sources, ld) {
    const rsc = `1:"$Sreact.fragment"\n5:["$","div",null,{"note":"\\"sources\\":[] 不是这个","children":[]}]\n9:["$","$L12",null,{"anime":{"id":1},"sources":${JSON.stringify(sources)},"tail":"}]\\""}]\n`;
    const cut = rsc.indexOf('"sources":[{') + 6, cut2 = cut + 90, push = (s) => `<script>self.__next_f.push([1,${JSON.stringify(s)}])</script>`;
    return `<!DOCTYPE html><html><head><link rel="preload" as="script" href="/_next/static/chunks/aaa.js"/><script src="/_next/static/chunks/bbb.js?x=1" async=""></script><script src="/_next/static/chunks/ccc.js"></script>`
        + `<script type="application/ld+json">{"@context":"https://schema.org","@type":"BreadcrumbList"}</script><script type="application/ld+json">${JSON.stringify(Object.assign({ '@context': 'https://schema.org', '@type': 'TVSeries', name, description: '一段简介', image: 'https://img.example/x.jpg' }, ld || {}))}</script></head><body>`
        + `<script>(self.__next_f=self.__next_f||[]).push([0])</script>` + push(rsc.slice(0, cut)) + push(rsc.slice(cut, cut2)) + push(rsc.slice(cut2)) + '</body></html>';
}
const EPS = [ep(501, 1), ep(502, 2), ep(503, 3), ep(504, 4, { available_at: '2027-01-08T00:00:00+00:00' })];
const PAGES = {
    9006: pageHtml('测试魔法师要统一天下 第二季', [{ id: 4, code: 'a', name: '主线-1', episodes: EPS }, { id: 1, code: 'b', name: '主线-2', episodes: EPS.slice(0, 2) }, { id: 2, code: 'c', name: '备用-1', episodes: EPS }]),
    9003: pageHtml('测试剧场版 无限城', [{ id: 5, code: 'd', name: '旧番主线-1', episodes: [ep(601, 1, { kind: 'movie', title: '劇場版 テスト' })] }], { '@type': 'Movie' }),
};
const PUB = 'sb_publishable_TESTTESTTESTTEST';

// ---------- 假的它:记下每一次请求 ----------
function fakeSite(o) {
    const S = Object.assign({ list: LIST.slice(), key: PUB, asked: [], limited: false, drop: {}, headers: [], n: 0, t: T0 }, o || {});
    S.count = (re) => S.asked.filter((u) => re.test(u)).length;
    S.http = async (url, x) => {
        const u = new URL(url), send = (status, body) => ({ status, text: typeof body === 'string' ? body : JSON.stringify(body) });
        S.asked.push((x && x.data ? 'POST ' : '') + u.pathname); S.headers.push((x && x.headers) || {});
        if (S.down) throw new Error('connect timeout');
        if (S.limited) return send(429, { ok: false, error: 'rate_limited', retry_after: S.retryAfter });
        if (u.pathname.startsWith('/_next/')) return send(200, u.pathname.includes('ccc') ? `x("https://api.xifanacg.com","${S.key}")` : 'var a=1');
        if (u.pathname.startsWith('/anime/')) { const id = u.pathname.slice(7); return PAGES[id] ? send(200, PAGES[id]) : id === '26' ? send(200, PAGES[9006]) : send(404, 'no'); }
        const b = JSON.parse(x.data);
        if (x.headers.apikey !== S.key) return send(401, { message: 'Invalid API key' });
        if (u.pathname.endsWith('/search_animes')) {
            const all = S.list.filter((r) => b.filter_is_finished === undefined || r.is_finished === b.filter_is_finished).sort((p, q) => q.id - p.id);
            return send(200, all.slice((b.page_number - 1) * b.items_per_page, b.page_number * b.items_per_page).map((r) => ({ ...r, total_count: all.length })));
        }
        if (u.pathname.endsWith('/issue-web-playback')) {
            const k = b.episode_id + '|' + b.source_id;
            if (S.drop[k]) return send(404, { ok: false, error: 'not_found' });
            if (S.hls2 && b.source_id === 2) return send(200, { ok: true, url: `https://cdn2.example/v/${b.episode_id}A.m3u8?t=${++S.n}`, expires_at: Math.floor((S.t + HOUR) / 1000), candidates: [] });   // 备用线给的是清单,1 小时
            return send(200, { ok: true, url: `https://cdn${b.source_id}.example/v/${b.episode_id}.mp4?t=${++S.n}`, expires_at: Math.floor((S.t + 5 * HOUR) / 1000), candidates: [] });
        }
        throw new Error('没料到的请求 ' + url);
    };
    return S;
}
function make(site, saved, x) {
    const st = { v: saved === undefined ? null : saved, writes: 0 };
    const store = { read: async () => (st.v ? JSON.parse(JSON.stringify(st.v)) : null), write: async (v) => { st.writes++; st.v = JSON.parse(JSON.stringify(v)); } };
    const logs = [], xf = X.createXifan(Object.assign({ http: site.http, store, now: () => site.t, sleep: async () => { }, log: (m) => logs.push(m) }, x || {}));
    return { xf, st, logs, I: xf._internal };
}
const FULL = { full: T0, chk: T0, next: 1, key: { k: PUB, base: 'https://api.xifanacg.com', at: T0 }, secret: 'a'.repeat(48), rows: LIST.map(X._parse.packRow) };

// ============ 1. 解析选集页 ============
{
    const d = X._parse.parsePage(PAGES[9006], T0);
    eq(d.eps, [{ id: 501, name: '第1集', srcs: [4, 1, 2] }, { id: 502, name: '第2集', srcs: [4, 1, 2] }, { id: 503, name: '第3集', srcs: [4, 2] }], '选集:几条线合成一份,没放出来的第 4 集不列');
    eq([d.name, d.desc, d.pic], ['测试魔法师要统一天下 第二季', '一段简介', 'https://img.example/x.jpg'], '选集:片名 / 简介 / 封面取自 JSON-LD(跳过面包屑那段)');
    eq(X._parse.parsePage(PAGES[9003], T0).eps, [{ id: 601, name: '正片', srcs: [5] }], '选集:剧场版只有一条 = 正片');
    eq(X._parse.parsePage('<html>改版了</html>', T0), null, '选集:页面里没有选集数据 → null');
    const sp = X._parse.parsePage(pageHtml('x', [{ id: 1, episodes: [ep(1, 1), ep(2, 1), ep(3, null, { kind: 'sp', title: '特别篇 $1#' }), ep(4, 1, { kind: 'ova', title: '' })] }]), T0);
    eq(sp.eps.map((e) => e.name), ['第1集', '特别篇 1', 'OVA 1'], '选集:重复的集号只留一个;番外用自己的标题,去掉会弄乱选集串的 $ 和 #');
    eq(X._parse.packRow({ id: 0, title: 'x' }), null, '片名表:没编号的不要');
}

// ============ 2. 搜索:只查自己的表 ============
{
    const site = fakeSite(), { xf } = make(site, FULL);
    const s = async (q, o) => (await xf.search(q, o)).list;
    const names = async (q, o) => (await s(q, o)).map((x) => x.vod_name);
    eq(await names('测试魔法师要统一天下'), ['测试魔法师要统一天下', '测试魔法师要统一天下 第二季'], '搜索:一模一样的在前');
    eq(await names('测试魔法师要统一天下 第二季'), ['测试魔法师要统一天下 第二季'], '搜索:带季号只出那一季');
    eq(await names('测试魔法师要统一天下第2季'), ['测试魔法师要统一天下 第二季'], '搜索:季号写法不同也认');
    eq(await names('魔法骑士测试'), ['魔法骑士测试'], '搜索:片名是英文、中文在别名里 → 用中文那个当片名');
    ok((await s('魔法骑士测试'))[0]._aka.includes('Magic Test Rayearth'), '搜索:原来的片名放进 _aka');
    eq(await names('test mage'), ['测试魔法师要统一天下', '测试魔法师要统一天下 第二季'], '搜索:英文别名');
    eq(await names('air'), [], '搜索:英文按单词认,air 不出 Fairy');
    eq(await names('fairy test'), ['Fairy Test Tail'], '搜索:英文多个词');
    eq(await names('还没开播的测试片'), [], '搜索:一集都没有的不出');
    eq(await names('打错的片名', '测试剧场版 无限城'), ['测试剧场版 无限城'], '搜索:没有时用纠正后的片名再查一次');
    eq(await names(''), [], '搜索:空词');
    const it = (await s('测试魔法师要统一天下 第二季'))[0];
    eq([it.vod_id, it.vod_remarks, it.vod_year, it.type_name, it._lazy, it._season, it.vod_play_url], ['9006', '更新至3集', '2026', '动漫', 1, 2, ''], '搜索:条目带 _lazy、不带选集');
    eq([(await s('测试剧场版 无限城'))[0].type_name, (await s('fairy test tail'))[0].vod_remarks], ['动漫电影', '全175集'], '搜索:电影 / 完结的备注');
    eq(site.asked.length, 0, '搜索:一次都没问它');
    eq(await xf.check(), { latency: 800 }, '测速:不问它');
    eq(site.asked.length, 0, '测速也没有请求');
}
{
    // 「现有」写 0 大多是没填:电影 / 单集 / 老片子照样列;近两年、不止一集还写 0 的才是没开播
    const rows = [
        row(801, '编的老电影', { format: 'movie', release_year: 2004, total_episodes: 1, current_episodes: 0 }),
        row(802, '编的新单集', { format: 'web', total_episodes: 1, current_episodes: 0, is_finished: false }),
        row(803, '编的老番', { release_year: 2013, total_episodes: 13, current_episodes: 0 }),
        row(804, '编的没播新番', { current_episodes: 0 }),
        row(805, '编的长番', { release_year: 1999, total_episodes: 1999, current_episodes: 1113 }),
        row(806, '编的多出来的', { current_episodes: 26 }),
    ];
    const { xf } = make(fakeSite(), { ...FULL, rows: rows.map(X._parse.packRow) }), rem = async (q) => (await xf.search(q)).list.map((x) => x.vod_remarks);
    eq([await rem('编的老电影'), await rem('编的新单集'), await rem('编的老番')], [['正片'], ['全1集'], ['']], '搜索:现有没填的电影 / 单集 / 老番照样出,集数不乱写');
    eq(await rem('编的没播新番'), [], '搜索:近两年的剧现有写 0 = 还没开播,不出');
    eq([await rem('编的长番'), await rem('编的多出来的')], [['更新至1113集'], ['全26集']], '搜索:总数和现有对不上时按现有的写');
}

// ============ 3. 片名表:第一次取、断了接着取、看更新 ============
{
    // 130 部 = 3 页
    const many = Array.from({ length: 130 }, (_, i) => row(100 + i, '编的片子' + i));
    const site = fakeSite({ list: many }), { xf, I, st, logs } = make(site, null);
    eq((await xf.search('编的片子7')).list, [], '片名表:还没有时搜索照样马上回(空的)');
    await new Promise((r) => setTimeout(r, 60)); await I.saved();
    eq([I.rows().size, site.count(/search_animes/), st.v.full > 0, st.v.rows.length], [130, 3, true, 130], '片名表:有人搜索才开始取,3 页取完存下来', logs);
    eq(site.count(/^\/anime\/26$/) + site.count(/_next/), 4, '接口密钥:从它页面引用的脚本里找(1 页 + 3 个脚本)');
    ok(site.headers.filter((h) => h.apikey).every((h) => h.apikey === PUB && h.origin === 'https://next.xifanacg.com'), '接口:带公开密钥和来源');
    eq((await xf.search('编的片子7')).list.length > 0, true, '片名表:取完就能搜到');
    const n = site.asked.length;
    await xf.search('编的片子7'); await new Promise((r) => setTimeout(r, 20));
    eq(site.asked.length, n, '片名表:8 小时内再搜不看更新');
    // 8 小时后:看新上的 + 还在更新的
    site.t += 9 * HOUR;
    site.list = many.concat([row(400, '新上的片子', { is_finished: false, current_episodes: 1 })]); site.list[0].current_episodes = 99;
    await xf.search('x'); await new Promise((r) => setTimeout(r, 60)); await I.saved();
    eq([(await xf.search('新上的片子')).list.length, site.count(/search_animes/) - 3], [1, 2], '看更新:新上的搜得到,只多问 2 次');
    // 更完了:不在「还在更新」里了
    site.t += 9 * HOUR; site.list = site.list.map((r) => (r.id === 400 ? { ...r, is_finished: true, current_episodes: 12 } : r)).concat([row(401, '另一部在更新的', { is_finished: false, current_episodes: 2 })]);
    await xf.search('x'); await new Promise((r) => setTimeout(r, 60));
    eq(I.rows().get(400).slice(6, 9), [12, 12, 1], '看更新:更完的改成完结');
    // 重启:从存的文件接着用,不用重新取,也不用重新找密钥
    const site2 = fakeSite({ list: site.list, t: site.t }), again = make(site2, st.v);
    eq([(await again.xf.search('编的片子7')).list.length > 0, site2.asked.length], [true, 0], '重启后用存着的,一次都不问');
}
{
    // 取到一半被限流:停手、存下来,到点从那一页接着取
    const many = Array.from({ length: 200 }, (_, i) => row(100 + i, '编的片子' + i));
    const site = fakeSite({ list: many }); let left = 2;
    const { xf, I, st } = make(site, { ...FULL, full: 0, chk: 0, rows: [] }, { http: async (u, x) => { if (/search_animes/.test(u) && left-- === 0) site.limited = true; return site.http(u, x); } });
    await xf.search('x'); await new Promise((r) => setTimeout(r, 60)); await I.saved();
    eq([I.rows().size, st.v.next, st.v.full, xf.stats().hold > 0], [120, 3, 0, true], '取到一半被限流:取了的存着,记住下一页');
    const n = site.asked.length;
    await xf.search('x'); await new Promise((r) => setTimeout(r, 20));
    eq(site.asked.length, n, '限流期间:搜索照常、一次都不问');
    site.limited = false; left = 99; site.t += 2 * HOUR;
    await xf.search('x'); await new Promise((r) => setTimeout(r, 60));
    eq([I.rows().size, site.asked.length - n], [200, 2], '到点接着取:只补剩下的 2 页');
}
{
    // 每月重取一遍:少了一大截就不换(多半是它那边出毛病)
    const site = fakeSite({ list: LIST.slice(0, 2), t: T0 + 31 * DAY }), { xf, I, logs } = make(site, FULL);
    await xf.search('x'); await new Promise((r) => setTimeout(r, 60));
    eq([I.rows().size, logs.some((l) => /list shrank/.test(l))], [6, true], '每月重取:忽然少了一大半 → 旧的留着');
    const site2 = fakeSite({ list: LIST.slice(0, 5), t: T0 + 31 * DAY }), b = make(site2, FULL);
    await b.xf.search('fairy test tail'); await new Promise((r) => setTimeout(r, 60));
    eq([b.I.rows().size, (await b.xf.search('fairy test tail')).list.length], [5, 0], '每月重取:下架的跟着消失');
}

// ============ 4. 选集:点了才取,大家共用 ============
{
    const site = fakeSite(), { xf } = make(site, FULL);
    const [a, b] = await Promise.all([xf.detail('9006'), xf.detail('9006')]);
    eq(a.list[0].vod_play_url, '第1集$/api/kz/ep/kz_xifan/9006-0-501#第2集$/api/kz/ep/kz_xifan/9006-0-502#第3集$/api/kz/ep/kz_xifan/9006-0-503', '选集串');
    eq([a.list[0].vod_name, a.list[0].vod_remarks, a.list[0].vod_year, a.list[0]._lazy], ['测试魔法师要统一天下 第二季', '更新至3集', '2026', 1], '选集:片名 / 年份用片名表里的');
    eq([b.list.length, site.asked.length], [1, 1], '两个人同时点只问一次');
    site.t += 59 * 60e3; await xf.detail('9006'); eq(site.asked.length, 1, '连载的:1 小时内不再问');
    site.t += 2 * 60e3; await xf.detail('9006'); eq(site.asked.length, 2, '过了 1 小时才再问');
    await xf.detail('9006', { fresh: true }); eq(site.asked.length, 2, '刷新集数:手上的不到 10 分钟就不再问');
    await xf.detail('9003'); site.t += 20 * HOUR; await xf.detail('9003'); eq(site.asked.length, 3, '完结的:一天内不再问');
    eq(await xf.detail('12345'), { list: [] }, '它没有这一部');
    eq(await code(xf.detail('../etc')), 'EXFBAD', '编号只收数字');
    site.t += 2 * DAY; site.down = true;
    eq((await xf.detail('9006').then((x) => x.list.length, () => -1)), -1, '连不上又过期很久:报错(不是空列表)');
}

// ============ 5. 领地址 ============
const fakeApp = () => { const r = []; return { r, get: (p, h) => r.push([p, h]), async call(p, q, x) {
    const res = { st: 200, h: {}, set(a, b) { if (typeof a === 'object') Object.assign(this.h, a); else this.h[a] = b; return this; }, status(s) { this.st = s; return this; }, json(j) { this.j = j; return this; }, redirect(s, u) { this.st = s; this.to = u; return this; } };
    for (const [pat, h] of r) { const m = new RegExp('^' + pat.replace(/:tok/, '([^/]+)') + '$').exec(p); if (m) { await h(Object.assign({ params: { tok: m[1] }, query: q || {} }, x || {}), res); return res; } }
    throw new Error('没有这个路由 ' + p);
} }; };
const EP = '/api/kz/ep/kz_xifan/', dnsWas = R.assertPublicDns;
R.assertPublicDns = async () => { };
{
    const site = fakeSite(), { xf, st, I } = make(site, FULL), app = fakeApp();
    let member = true;
    xf.registerRoutes(app, { allow: () => member, country: (req) => req.cc || '' });
    const c = await app.call(EP + '9006-0-501', { cn: '1' });
    eq([c.st, c.j.type, c.j.road, c.j.alt, c.j.alts, c.j.lazy, c.h['Cache-Control']], [200, 'mp4', 4, 0, 3, 1, 'no-store'], '国内(看时区):先用国内 CDN 那条');
    eq((await app.call(EP + '9006-0-501', {})).j.road, 1, '海外:先用海外那条');
    eq((await app.call(EP + '9006-0-501', { cn: '1' }, { cc: 'US' })).j.road, 1, 'Cloudflare 说在美国:以它为准');
    eq((await app.call(EP + '9006-0-501', { alt: '1' }, { cc: 'CN' })).j.road, 1, 'alt=1:换它的下一条');
    eq(site.count(/issue/), 2, '同一集同一条线大家共用地址');
    eq((await app.call(EP + '9006-0-503', {})).j.road, 2, '那条线没有这一集:按选集页知道的跳过,不白问');
    const n = site.count(/issue/); site.drop['502|1'] = 1;
    eq([(await app.call(EP + '9006-0-502', {})).j.road, (await app.call(EP + '9006-0-502', {})).j.road, site.count(/issue/) - n], [2, 2, 2], '领的时候才知道没有:顺着往下,记住 30 分钟');
    eq([(await app.call(EP + '9006-0-999', {})).st, (await app.call(EP + 'x-y', {})).st, (await app.call(EP + '9006-0-501', { alt: '7' })).st], [404, 404, 404], '没有这一集 / 编号不对 / 线试完了');
    // 播放地址:只认签过名的
    const u = new URL('http://h' + c.j.url), m = await app.call(u.pathname, { s: u.searchParams.get('s') });
    eq([m.st, /^https:\/\/cdn4\.example\/v\/501\.mp4/.test(m.to), m.h['Referrer-Policy']], [302, true, 'no-referrer'], '播放:302 到它的地址,不带来源');
    eq([(await app.call(u.pathname, {})).st, (await app.call('/api/kz/mp4/kz_xifan/9006-2-501', { s: u.searchParams.get('s') })).st], [404, 404], '播放:没签名 / 换了线路编号的不给');
    const k = site.count(/issue/), q = { s: u.searchParams.get('s') };
    site.t += 60e3; await app.call(u.pathname, { ...q, fresh: '1' }); eq(site.count(/issue/) - k, 0, 'fresh=1:刚领的不换');
    site.t += 11 * 60e3; await app.call(u.pathname, { ...q, fresh: '1' }); eq(site.count(/issue/) - k, 1, 'fresh=1:领了十几分钟的换新');
    await app.call(u.pathname, { ...q, fresh: '1' }); await app.call(u.pathname, { ...q, fresh: '1' }); eq(site.count(/issue/) - k, 1, 'fresh=1:跟着的拖动不再换');
    site.t += 4.95 * HOUR; await app.call(u.pathname, q); eq(site.count(/issue/) - k, 2, '快过期了自动换新');
    // 重启后正在看的人拖进度条照样认(签名用的随机串存着)
    await I.saved(); const site2 = fakeSite({ t: site.t }), b = make(site2, st.v || FULL), app2 = fakeApp(); b.xf.registerRoutes(app2, {});
    eq((await app2.call(u.pathname, q)).st, 302, '重启后旧的播放地址还能用');
    // 不是会员
    member = false; const d = await app.call(EP + '9006-0-501', {});
    eq([d.st, d.j.needLogin, d.j.error], [403, true, '登录后才能看'], '不能领地址的(没登录 / 不是会员)不给');
    const appD = fakeApp(); xf.registerRoutes(appD, { allow: () => false, denied: '登录会员后才能看' });
    eq((await appD.call(EP + '9006-0-501', {})).j.error, '登录会员后才能看', '没登录时的说法由站点给');
}
{
    const site = fakeSite(), { xf } = make(site, FULL), app = fakeApp(); xf.registerRoutes(app);
    await app.call(EP + '9006-0-501', {}); site.limited = true; site.retryAfter = 120;
    const a = await app.call(EP + '9006-0-502', {});
    eq([a.st, a.j.busy, a.j.error, a.j.retry > 60 && a.j.retry <= 120], [503, true, '稀饭动漫现在问的人多，请过一会儿再试', true], '被限流:说清楚,按它给的时间停手');
    const n = site.asked.length; site.limited = false;
    eq([(await app.call(EP + '9006-0-502', {})).st, (await app.call(EP + '9006-0-501', {})).st, site.asked.length - n], [503, 200, 0], '停手期间一次都不问;已经领过的照样能放');
    eq(await code(xf.detail('9003')), 'EXFBUSY', '停手期间选集也不问');
    site.t += 121e3; eq((await app.call(EP + '9006-0-502', {})).st, 200, '到点恢复');
}
{
    // 整站每分钟最多问 12 次(选集 + 领地址)
    const site = fakeSite(), { I } = make(site, FULL);
    const r = []; for (let i = 1; i <= 14; i++) r.push(await code(I.address(700 + i, 1, 0)));
    eq([r.filter((x) => x === 'ok').length, r.slice(-1)[0], site.asked.length], [12, 'EXFBUSY', 12], '一分钟最多 12 次');
    site.t += 61e3; eq(await code(I.address(720, 1, 0)), 'ok', '过一分钟又可以');
}
{
    // 密钥换了:重新找一次;刚找过的还不认就不是密钥的事
    const site = fakeSite({ key: PUB + '2', t: T0 + 2 * HOUR }), { I } = make(site, FULL);
    eq([await code(I.address(501, 1, 0)), site.count(/_next/)], ['ok', 3], '密钥换了会自己找新的');
    site.key = PUB + '3'; eq([await code(I.address(502, 1, 0)), site.count(/_next/)], ['EXFISSUE', 3], '刚找过的不反复找');
}
{
    // 备用线给的是 m3u8 清单:直接把清单地址给浏览器;清单只在开头读一次,有效期只有 1 小时也照样共用
    const site = fakeSite({ hls2: true }), { xf } = make(site, FULL), app = fakeApp(); xf.registerRoutes(app);
    const r = await app.call(EP + '9006-0-501', { alt: '1' });
    eq([r.st, r.j.type, /^https:\/\/cdn2\.example\/v\/501A\.m3u8/.test(r.j.url), r.j.hls17, r.j.road, r.j.lazy], [200, 'hls', true, 1, 2, 1], '备用线:清单当 HLS 放,要能解 H.265 的播放库');
    const n = site.count(/issue/); site.t += 50 * 60e3; await app.call(EP + '9006-0-501', { alt: '1' }); eq(site.count(/issue/) - n, 0, '备用线:50 分钟后还共用同一个');
    site.t += 6 * 60e3; await app.call(EP + '9006-0-501', { alt: '1' }); eq(site.count(/issue/) - n, 1, '备用线:快过期才再领');
}
R.assertPublicDns = dnsWas;

// ============ 6. 存盘 ============
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xf-')), file = path.join(dir, 'cache_xifan.json'), site = fakeSite();
    const a = X.createXifan({ file, http: site.http, now: () => site.t, sleep: async () => { } });
    await a.search('x'); await new Promise((r) => setTimeout(r, 60)); await a._internal.saved();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq([saved.rows.length, saved.secret.length, fs.readdirSync(dir)], [6, 48, ['cache_xifan.json']], '存成一个文件,不留半个的');
    const s2 = fakeSite({ t: site.t }), b = X.createXifan({ file, http: s2.http, now: () => s2.t, sleep: async () => { } });
    eq([(await b.search('魔法骑士测试')).list.length, s2.asked.length], [1, 0], '重启后读得回来');
    fs.writeFileSync(file, '{坏的'); eq((await X.createXifan({ file, http: fakeSite().http, sleep: async () => { } }).search('x')).list, [], '文件坏了当没有');
    fs.rmSync(dir, { recursive: true, force: true });
    ok(/^cache_xifan\.json$/m.test(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').replace(/\r/g, '')), '片名表不进仓库');
}

// ============ 7. 接到 lib/kazumi 上 ============
{
    const K = require(path.join(ROOT, 'lib/kazumi/index.js')), keys = (env) => K.getSites({ env }).map((s) => s.key);
    ok(!keys({}).includes('kz_xifan') && !K.isKzSite('kz_xfdm'), '没有 initXifan(Vercel)就没有这条线路;老稀饭没了');
    const site = fakeSite(); K.initXifan({ http: site.http, store: { read: async () => FULL, write: async () => { } }, now: () => site.t, sleep: async () => { } });
    eq(K.getSites({ env: {} }).find((s) => s.key === 'kz_xifan'), { key: 'kz_xifan', name: '稀饭动漫', kazumi: true, active: true, api: '', lazy: true }, '站点表里有它,标着 lazy');
    eq([keys({ KAZUMI_DISABLE: '1' }), keys({ KAZUMI_SITES: 'xifan' }).includes('kz_xifan'), keys({ KAZUMI_SITES: 'xfdm' }).includes('kz_xifan'), keys({ KAZUMI_SITES: 'dm84' }).includes('kz_xifan')], [[], true, true, false], '总开关 / 白名单管得到它(老名字 xfdm 也认)');
    eq([(await K.search('kz_xifan', '魔法骑士测试')).list.length, (await K.check('kz_xifan')).latency, site.asked.length], [1, 800, 0], '搜索 / 测速走 lib/kazumi 也不问它');
    eq((await K.detail('kz_xifan', '9003')).list[0].vod_play_url, '正片$/api/kz/ep/kz_xifan/9003-0-601', '选集走 lib/kazumi');
    const app = { r: [], get(p) { this.r.push(p); }, head() { }, options() { }, use() { } }; K.registerRoutes(app, {});
    ok(app.r.indexOf('/api/kz/ep/kz_xifan/:tok') >= 0 && app.r.indexOf('/api/kz/ep/kz_xifan/:tok') < app.r.findIndex((p) => /^\/api\/kz\/ep\/:/.test(p)), '它的路由排在通配路由前面', app.r);
    const sv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    ok(sv.includes('kazumi.initXifan({ file: path.join(__dirname, \'cache_xifan.json\')'), 'server.js 接上了');
    ok(/error\.code === 'EXFBUSY'\) return res\.status\(503\)/.test(sv), '详情接口:限流时回 503 和说明');
    // 它查的是本地表,永远第一个回来;分享链接 1.2 秒就开卡 → 先给它的话卡上只有它一条,就成了自动放它
    ok(sv.includes("patience.watch(sites.filter((s) => !s.lazy)") && sv.includes('const lazyPush = watch.most.then(() => lazyDone)') && sv.includes('lazyPush.then(() => {') && sv.includes('await lazyPush;'), '流式搜索:它的结果等别的站差不多都回来了才给,而且赶在「大部分回来了」那个信号前面');
    // 把 server.js 里那一段拿出来真跑一遍:纠错给的几个名字都查、并在一起去重,等别的站差不多回来了才给
    {
        const a = sv.indexOf('    const lazySites = sites.filter('), b = sv.indexOf('    const searchPromises = sites.filter(');
        const run = new Function('sites', 'kazumi', 'keyword', 'originalTitle', 'fixNames', 'profOf', 'patience', 'searchPatience', 'sentAny', 'ag', 'console', sv.slice(a, b) + '\nreturn { lazyPush, watch };');
        const asked = [], pushed = []; let fire;
        const r = run([{ key: 'a' }, { key: 'kz_xifan', name: '稀饭动漫', lazy: true }],
            { search: async (k, w) => { asked.push(w); return { list: w === '甲' ? [{ vod_id: '1' }, { vod_id: '2' }] : w === '乙' ? [{ vod_id: '2' }, { vod_id: '3' }] : [] }; } },
            '假', '', ['甲', '乙'], () => ({ t: 'clean' }), { watch: (s) => ({ sites: s, most: new Promise((x) => { fire = x; }) }) }, { STREAM: {} }, false,
            { push: (k, items) => pushed.push([k, items.map((i) => i.vod_id).join(), items[0].site_name, items[0].site_profile.t]) }, console);
        await new Promise((x) => setTimeout(x, 20));
        eq([asked, pushed.length, r.watch.sites.map((s) => s.key)], [['假', '甲', '乙'], 0, ['a']], '流式搜索:纠错给的几个名字都查;别的站没回来之前先不给');
        fire(); await r.lazyPush;
        eq(pushed, [['kz_xifan', '1,2,3', '稀饭动漫', 'clean']], '流式搜索:几个名字的结果并在一起,同一部只给一次');
    }
}

// ============ 8. 网页:只列出来,不测速、不自动选 ============
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/\r/g, '');
// 从页面里按名字取一个方法(4 个 4 空格缩进,到同缩进的 }, 为止)
function method(name) {
    const re = new RegExp('^ {16}(async )?' + name.replace(/\$/g, '\\$') + '\\([^\\n]*\\) \\{', 'm'), m = re.exec(html);
    if (!m) throw new Error('页面里没有 ' + name);
    const one = html.slice(m.index, html.indexOf('\n', m.index));
    return /\},?$/.test(one) && one.split('{').length === one.split('}').length ? one : html.slice(m.index, html.indexOf('\n                },', m.index) + 18);
}
function vmApp(names, extra, ctx) {
    const c = vm.createContext(Object.assign({ console: { log() { }, warn() { } }, Intl, _navSeq: 1, window: {}, setInterval, clearInterval, Date }, ctx || {}));
    const o = vm.runInContext('({' + names.map((n) => method(n).replace(/,?\s*$/, '')).join(',\n') + '})', c);
    return Object.assign(o, extra);
}
{
    const L = { site_key: 'kz_xifan', _kz: 1, latency: 800, _testType: 'kz' }, A = { site_key: 'a', latency: 100, _testType: 'direct' }, B = { site_key: 'b', latency: 200, _testType: 'direct' };
    const has = /_isFyLine\(s\)/.test(html);
    const base = { dgAnon: false, _srcRegion: () => '', _isKzSource: (s) => /^kz_/.test(s.site_key), _isFyLine: (s) => /^kz_fy/.test(s.site_key), srcHdLocked: () => false, srcSiteLocked: () => false, _sourceHasEpisode: () => true, srcProfile: () => ({ tier: 'clean', codec: '' }), _srcHevcOk: () => true };
    const o = vmApp(['srcLazy', '_srcReachClass', '_kzProbe'], base, { fetchT: () => { throw new Error('不该有请求'); } });
    eq([o._srcReachClass(L), o._srcReachClass({ ...L, site_key: 'kz_7sefun' })], [3, 0], '网页:它排在最后一档(别的无广告番剧源在第一档)');
    const s = { ...L, latency: '...', vod_year: '2026' }; o.currentGroup = { sources: [s] };
    await o._kzProbe(s, s, ''); eq(s.latency, 800, '网页:测速不发请求,固定 800');
    const bad = { ...L, latency: '...', vod_year: '1994' }; o.currentGroup = { sources: [bad, { site_key: 'a', vod_year: '2026' }, { site_key: 'b', vod_year: '2026' }] };
    await o._kzProbe(bad, bad, ''); eq(bad.latency, 8999, '网页:年份对不上的照样排最后');
    // 出错换线:它排在普通线路后面;它自己没连上 → 回到点它之前放的那条
    const f = vmApp(['srcLazy', '_failoverNext'], Object.assign({}, base, { _failed: null }), {});
    const next = (all, cur) => { try { return f._failoverNext(all, cur, '第1集'); } catch (e) { return String(e.message); } };
    ok(next([L, A, B], A) === B, '网页:换线先挑普通线路', next([L, A, B], A));
    ok(next([L, A], A) === L, '网页:只剩它了才轮到它', next([L, A], A));
    f._lazyFrom = { nav: 1, src: B };
    ok(next([A, B, L], L) === B, '网页:它没连上 → 回到点它之前在放的那条', next([A, B, L], L));
    f._lazyFrom = { nav: 0, src: B }; ok(next([A, B, L], L) === A, '网页:换过剧的不算');
    const srcs = html.match(/if \(this\.srcLazy\(source\)\) (\{ await this\._kzProbe\(source, source, ''\); checkEarlyReturn\(\); return source; \}|return this\._kzProbe\(source, source, ''\);)/g) || [];
    eq(srcs.length, 2, '网页:打开剧 / 刷新线路两处测速都先拦下它');
    ok(/if \(this\.srcLazy\(source\)\) \{ await this\._kzProbe\(source, source, ''\); return; \}/.test(method('_srcTestOne')) && html.includes('(!this._isKzSource(it) || this.srcLazy(it))'), '网页:补齐线路时也列出来,同样不测');
    ok(/srcLazy\(source\)"[^>]*>点了再连</.test(html), '网页:线路上写「点了再连」,不写假的毫秒数');
    ok(!has || html.includes('kzLz ? this._lazyQ(url)'), '网页:领地址时带上参数');
}
{
    // 它自己的下一条线 / 带的参数 / 只有声音没画面
    let played = [], failedN = 0, notes = [], hlsNow = {};
    const v = { error: null, videoWidth: 0, readyState: 4, currentTime: 5, currentSrc: 'https://h/api/kz/mp4/kz_xifan/1-1-1?s=x' };
    const tick = []; const o = vmApp(['srcLazy', '_lazyQ', '_lazyNext', '_lazyPic'], { play: (u) => played.push(u), handlePlaybackError: () => { failedN++; } },
        { dp: { video: v, plugins: { hls: hlsNow }, notice: (m) => notes.push(m) }, window: { dgTokQ: () => '&token=T' }, setInterval: (f) => { tick.push(f); return tick.length; }, clearInterval: (i) => { tick[i - 1] = null; }, Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'Asia/Shanghai' }) }) } });
    const U = '/api/kz/ep/kz_xifan/1-0-1', kz = { lazy: 1, alt: 0, alts: 3, epUrl: U, road: 4 };
    o._activeKz = kz;
    ok(/^\?alt=0&cn=1/.test(o._lazyQ(U)), '网页:第一次用第 0 条,带上人在国内');
    eq([o._lazyNext(kz), played], [true, [U]], '网页:放不了 → 换它的下一条,还是这一集');
    ok(/^\?alt=1/.test(o._lazyQ(U)) && /^\?alt=0/.test(o._lazyQ(U)), '网页:alt 只用一次');
    o._lazyNext(kz); ok(/^\?alt=0/.test(o._lazyQ('/api/kz/ep/kz_xifan/1-0-2')), '网页:换了一集不带着走');
    eq([o._lazyNext({ ...kz }), o._lazyNext(Object.assign(o._activeKz = { ...kz, alt: 2 })), o._lazyNext(o._activeKz = { alt: 0, alts: 3 })], [false, false, false], '网页:不是在放的 / 线都试完了 / 别的番剧源 → 照常换资源站');
    o._activeKz = kz; v.error = { code: 4, message: 'DEMUXER_ERROR_NO_SUPPORTED_STREAMS: no supported streams' }; eq(o._lazyNext(kz), false, '网页:解不了编码时不换它自己的线'); v.error = null;
    o._lazyPic(kz); v.currentSrc = 'https://h/old.m3u8'; tick[0](); eq([failedN, !!tick[0]], [0, true], '网页:还挂着上一个视频时先不判');
    v.currentSrc = 'https://h/api/kz/mp4/kz_xifan/1-1-1'; tick[0](); eq([failedN, tick[0], /H\.265/.test(notes[0])], [1, null, true], '网页:只有声音没画面 → 说一声、换线');
    v.videoWidth = 1920; o._lazyPic(kz); tick[1](); eq([failedN, tick[1]], [1, null], '网页:有画面就不管');
    // 清单线路:hls.js 放的时候 video 的地址是 blob:,看 hls 手上是哪份清单
    const hk = { ...kz, type: 'hls', url: 'https://cdn2.example/a.m3u8' }; o._activeKz = hk; v.videoWidth = 0; v.currentSrc = 'blob:x'; hlsNow.url = 'https://old/a.m3u8';
    o._lazyPic(hk); tick[2](); eq(failedN, 1, '网页:清单线路还没换过来时先不判'); hlsNow.url = hk.url; tick[2](); eq(failedN, 2, '网页:清单线路只有声音没画面也认得出');
    const kzHls = /const kzHls = ([^;]+);/.exec(html)[1];
    eq([true, false].map((lazy) => vm.runInNewContext('(function () { return ' + kzHls + '; })', {}).call({ _activeKz: { type: 'hls', lazy }, _kzWorkerOk: () => true })), [false, true], '网页:清单线路不走去广告代理(别的番剧源照旧走)');
}

// ============ 9. 电视版 ============
{
    const api = fs.readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8'), play = fs.readFileSync(path.join(ROOT, 'public/tv/play.js'), 'utf8'), ui = fs.readFileSync(path.join(ROOT, 'public/tv/ui.js'), 'utf8');
    ok(/if \(isLazyKey\(l\.key\)\) return kzProbe\(l, work, ''\);/.test(api), '电视:测速先拦下它,不取选集');
    ok(/if \(isLazyKey\(l\.key\)\) return 3;/.test(api), '电视:排在最后一档');
    ok(api.indexOf("if (isLazyKey(l.key)) { l.latency") < api.indexOf('return TV.http(videoUrl, { timeout: 20000 })'), '电视:测速不领地址');
    ok(/(?:order =|return) lazyLast\(S\.lines, order\);/.test(play) && /if \(!isLazy\(S\.lines\[i\]\)\) pre\[i\]/.test(play), '电视:换线排后面,也不提前读它的选集');
    ok(/c\.kz\.lazy && !noDec && c\.kz\.alt \+ 1 < c\.kz\.alts/.test(play), '电视:放不了先换它自己的下一条');
    ok(/routeOf\(\{[^\n]*(?:fy: !!\(kz && \(kz\.fy \|\| kz\.lazy\)\)|kzOk: kzWorkerOk\(location\.hostname\) && !\(kz && kz\.lazy\))/.test(play), '电视:清单线路直连,不走去广告代理');
    ok(ui.includes('选了再连'), '电视:线路上写「选了再连」');
}

console.log(`\n${fail ? '✗' : '✓'} ${pass} 通过, ${fail} 失败`);
failures.forEach((f) => console.log('  ✗ ' + f.slice(0, 600)));
process.exit(fail ? 1 : 0);
