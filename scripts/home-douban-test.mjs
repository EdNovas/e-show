// 🏠 首页用豆瓣(lib/home-douban + lib/douban-gate)的回归:node scripts/home-douban-test.mjs   不出网,时间是假的
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { createHomeDouban, itemOf, pickStill, isImage, ROWS } = require('../lib/home-douban');
const { createDoubanGate } = require('../lib/douban-gate');

let pass = 0, fail = 0;
const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  ->  ' + JSON.stringify(extra) : '')); } };
const sec = (t) => console.log(t);
const KEYS = Object.keys(ROWS), YEAR = new Date().getFullYear();

// 豆瓣榜单里的一条(形状照 2026-12-24 抓到的)
const raw = (id, title, o = {}) => ({
    id: String(id), title, type: o.type || 'tv', card_subtitle: (o.y || YEAR) + ' / ' + (o.reg || '中国大陆') + ' / ' + (o.gen || '剧情') + ' / 导演 / 主演',
    pic: { normal: 'https://img9.doubanio.com/view/photo/s_ratio_poster/public/p' + (2900000000 + id) + '.jpg' }, rating: o.s === 0 ? null : { value: o.s || 8.1, count: 1000 },
});
const photo = (n, w, h) => ({ image: { large: { url: 'https://img3.doubanio.com/view/photo/l/public/p' + n + '.jpg', width: w, height: h } } });

function rig(o = {}) {
    let clock = Date.now(), dbVal = null;
    const calls = [], ids = {}, store = o.store || new Map(), logs = [];
    const hotTv = Array.from({ length: 40 }, (_, i) => raw(10000 + i, '剧' + i, { reg: ['中国大陆', '美国', '韩国', '日本'][i % 4], gen: i % 5 === 0 ? '动画 剧情' : '剧情' }));
    const hotMv = Array.from({ length: 40 }, (_, i) => raw(20000 + i, '影' + i, { type: 'movie', gen: ['科幻 动作', '喜剧 爱情', '犯罪 悬疑', '恐怖 历史'][i % 4], reg: '美国' }));
    const gate = createDoubanGate({
        now: () => clock, sleep: async (ms) => { clock += ms; }, log: (m) => logs.push(m),
        httpGet: async (url, c) => {
            const p = decodeURIComponent(url.replace('https://m.douban.com/rexxar/api/v2/', ''));
            calls.push({ p, at: clock, ref: c.headers.Referer });
            const st = o.status && o.status(p, calls.length);
            if (st) throw st === 'net' ? new Error('ECONNRESET') : Object.assign(new Error('x'), { response: { status: st } });
            if (/photos/.test(p)) return { status: 200, data: { photos: (o.photos || (() => [photo(1, 900, 1600), photo(2700000000 + Number(p.match(/\d+/)[0]), 1600, 900)]))(p) } };
            if (/^(tv|movie)\/\d+$/.test(p)) return { status: 200, data: { intro: '简介\n第二行' } };
            if (/recent_hot\/tv.*type=tv$/.test(p)) return { status: 200, data: { items: hotTv } };
            if (/recent_hot\/movie/.test(p)) return { status: 200, data: { items: hotMv } };
            const n = ids[p] = ids[p] || Object.keys(ids).length + 3;   // 同一个榜单每次拿到的是同一批
            return { status: 200, data: { items: o.few ? [] : [{ type: 'chart' }].concat(Array.from({ length: 30 }, (_, i) => raw(n * 100000 + i, (p.match(/类型":"(.+?)"/) || p.match(/type=(\w+)$/))[1] + i, { type: /^movie/.test(p) ? 'movie' : 'tv' }))) } };
        },
    });
    const db = { exec() { }, prepare: (sql) => ({ get: () => (dbVal ? { v: dbVal } : undefined), run: (v) => { dbVal = /^DELETE/.test(sql) ? null : v; } }) };
    const h = createHomeDouban({
        http: o.http, gate, hasTmdb: () => o.tmdb !== false, env: () => o.env || '', db: () => (o.nodb ? null : db),
        cacheGet: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), cacheSet: (k, v) => store.set(k, JSON.stringify(v)), log: (m) => logs.push(m), now: () => clock,
    });
    return { h, calls, store, logs, tick: (ms) => { clock += ms; }, now: () => clock };
}

sec('① 一条怎么认');
{
    const a = itemOf(raw(1234, '云初令', { s: 6.3 }));
    ok(a && a.i === '1234' && a.t === '云初令' && a.y === String(YEAR) && a.r === '中国大陆' && a.s === 6.3 && a.p === 'p2900001234', '编号 / 片名 / 年份 / 地区 / 分 / 海报', a);
    ok(!itemOf({ type: 'chart' }) && !itemOf(null) && !itemOf(Object.assign(raw(1234, 'x'), { pic: null })), '榜单广告卡、空的、没海报的不要');
    ok(itemOf(raw(1235, '刚开播', { s: 0 })) && !itemOf(raw(1236, '没上映', { s: 0, type: 'movie' })), '没分的剧要(刚开播),没分的电影不要(没上映)');
    ok(pickStill([photo(1111, 1067, 1600), photo(2222, 800, 450), photo(3333, 1600, 900)]) === 'p3333' && pickStill([]) === '' && pickStill(null) === '', '大图:跳过竖的和小的');
}

sec('② 用哪个');
{
    ok(rig().h.source() === 'tmdb', '配了 TMDB、什么都没设:照旧用 TMDB');
    const r = rig(); r.h.source(); r.h.row('tvRow'); await r.h._work();
    ok(r.calls.length === 0, '用 TMDB 时一次都不问豆瓣', r.calls.length);
    ok(rig({ tmdb: false }).h.source() === 'douban', '没配 TMDB_API_KEY:用豆瓣');
    const e = rig({ env: ' Douban ' });
    ok(e.h.source() === 'tmdb', 'HOME_SOURCE=douban 但还没拿到:先用 TMDB');
    await e.h._work();
    ok(e.h.source() === 'douban', '拿到了:换成豆瓣');
    ok(rig({ env: 'baidu' }).h.source() === 'tmdb', 'HOME_SOURCE 乱写:当没设');
    e.h._set('tmdb');
    ok(e.h.source() === 'tmdb' && e.h._state().saved === 'tmdb', '后台选的盖过环境变量');
    e.h._set(null);
    ok(e.h.source() === 'douban' && e.h._state().saved === null, '后台清掉:回到环境变量的');
    const thr = (f) => { try { f(); return 0; } catch (x) { return x.status; } };
    ok(thr(() => e.h._set('x')) === 400 && thr(() => rig({ tmdb: false }).h._set('tmdb')) === 400 && thr(() => rig({ nodb: true }).h._set('douban')) === 503, '乱选 400;没 key 选 TMDB 400;没 sqlite 503');
}

sec('③ 拉一轮');
{
    const r = rig({ env: 'douban' });
    r.h.source();
    await r.h._work();
    const s = r.h._state(), t = r.calls.map((c) => c.at), min = Math.max(...t.map((a, i) => t.filter((b) => b >= a && b < a + 60e3).length));
    ok(s.rows === KEYS.length && s.hero === 5, '19 行 + 5 张轮播都有了', s);
    ok(r.calls.length === 20 + 10 + 38, '一共问 68 次(20 个榜单 + 轮播 5 部、每个榜单 1 部各 2 次)', r.calls.length);
    ok(r.calls.slice(12, 20).every((c) => /recent_hot|recommend/.test(c.p)) && r.calls.slice(30).every((c) => /^(tv|movie)\/\d+/.test(c.p)), '榜单在前,给榜单配剧照排最后');
    const lead = KEYS.map((k) => r.h.row(k).results.find((x) => x.backdrop_path && x.overview && !r.h.row('hero').results.some((y) => y.id === x.id)));
    ok(lead.every(Boolean) && new Set(lead.map((x) => x.id)).size >= 15, '每个榜单都有一部能当专题主角的', new Set(lead.filter(Boolean).map((x) => x.id)).size);
    ok(min <= 8, '任何一分钟里不超过 8 次', min);
    ok(r.calls.every((c) => c.ref === 'https://m.douban.com/'), '都带豆瓣自己的来路');
    ok(/recent_hot\/tv/.test(r.calls[0].p) && /recent_hot\/movie/.test(r.calls[1].p) && /photos/.test(r.calls[2].p), '先拉两个总榜,再配轮播');
    const n = r.calls.length;
    r.tick(5 * 3600e3); r.h.source(); await r.h._work();
    ok(r.calls.length === n, '没到 6 小时不再拉');
    r.tick(1.1 * 3600e3); r.h.source(); await r.h._work();
    ok(r.calls.length === n + 20, '6 小时后再拉一轮;轮播和主角没换人就不再问', r.calls.length - n);
    r.tick(30 * 3600e3); await r.h._work();
    ok(r.calls.length === n + 20, '一天多没人看首页:不拉');
    const again = rig({ env: 'douban', store: r.store });
    ok(again.h.source() === 'douban' && again.h.row('cnRow').results.length === 20, '重启后马上就有(存着)');
}

sec('④ 给前端的样子');
{
    const r = rig({ env: 'douban' });
    await r.h._work();
    const a = r.h.row('tvRow', 1), b = r.h.row('tvRow', '2'), x = a.results[0], m = r.h.row('movieRow').results[0];
    ok(a.results.length === 20 && b.results.length === 20 && b.page === 2 && a.total_pages === 2 && a.results[0].id !== b.results[0].id, '一页 20 部,能翻页');
    ok(r.h.row('tvRow', 9).results.length === 0 && r.h.row('tvRow', 'abc').page === 1, '翻过头是空的;页码乱写当第 1 页');
    ok(x.name === '剧0' && !x.title && x.first_air_date === String(YEAR) && m.title === '影0' && !m.name && m.release_date === String(YEAR), '剧用 name / first_air_date,电影用 title / release_date');
    ok(/^db\d+$/.test(x.id) && !Number.isInteger(Number(x.id)), '编号带 db,不会被当成 TMDB 编号');
    ok(/^\/dbp\d+\.jpg$/.test(x.poster_path) && isImage(x.poster_path.slice(1)) && /^[A-Za-z0-9]+\.(jpg|jpeg|png|webp)$/i.test(x.poster_path.slice(1)), '海报文件名过得了 /api/tmdb-image 的白名单');
    ok(x.db_score === 8.1 && x.vote_average === 8.1, '带着豆瓣分');
    const h = r.h.row('hero');
    ok(h.results.length === 5 && h.results.every((i) => /^\/dbp\d+\.jpg$/.test(i.backdrop_path) && i.overview === '简介 第二行') && h.results[0].name && h.results[1].title, '轮播 5 张:剧和电影交替,有大图有简介');
    const q = r.h.row('randomRow', 1), q2 = r.h.row('randomRow', 2);
    ok(q.results.length === 60 && !q.results.some((i) => q2.results.some((j) => j.id === i.id)), '随机盲盒翻页不重复');
    ok(r.h.row('nope') === null && r.h.row('__proto__') === null && r.h.row('constructor') === null, '没有的行 → null');
    const kr = r.h.row('krjpRow').results.slice(0, 2).map((i) => i.name);
    ok(/korean/.test(kr[0]) && /japanese/.test(kr[1]), '日韩剧:韩剧日剧交替', kr);
}

sec('⑤ 刚装好 / 豆瓣不给拿');
{
    const r = rig({ tmdb: false, status: (p, n) => (n > 2 ? 403 : 0) });
    ok(r.h.row('tvRow').pending === true, '还没拿到:pending');
    await r.h._work();
    const shown = KEYS.filter((k) => r.h.row(k).results.length);
    ok(r.calls.length === 3 && shown.length >= 12, '只拿到两个总榜就被拒:大部分行先从总榜里挑着显示', [r.calls.length, shown.length]);
    ok(r.h.row('scifiRow').results.every((i) => i.title) && r.h.row('usRow').results.length === 10, '挑的是对的类型 / 地区');
    ok(r.h._state().err === 'refused', '后台看得到被拒');
    await r.h._work(); r.tick(29 * 60e3); await r.h._work();
    ok(r.calls.length === 3, '被拒后半小时内不再问');
    r.tick(2 * 60e3); await r.h._work();
    ok(r.calls.length === 4, '半小时后再试一次');
}
{
    let bad = false;
    const r = rig({ env: 'douban', status: () => (bad ? 'net' : 0) });
    await r.h._work();
    bad = true; r.tick(7 * 3600e3); r.h.source(); await r.h._work();
    ok(r.h.source() === 'douban' && r.h.row('cnRow').results.length === 20, '后来连不上:接着用上次拿到的');
    for (let i = 0; i < 8; i++) { r.tick(24 * 3600e3); r.h.source(); await r.h._work(); }
    ok(r.h.source() === 'tmdb', '一个多星期都拿不到新的:有 TMDB 的站改回用 TMDB');
}
{
    const r = rig({ env: 'douban', few: true });
    await r.h._work();
    ok(r.calls.filter((c) => /recent_hot|recommend/.test(c.p)).length === 20 && r.h._state().rows === 2, '榜单回空的:跳过,不会一直重试', [r.calls.length, r.h._state().rows]);
    const z = rig({ env: 'douban', photos: () => [] });
    await z.h._work();
    ok(z.h.row('hero').results.length === 0 && z.calls.filter((c) => /photos/.test(c.p)).length <= 14 + 19 * 4, '都没有能用的剧照:每处试几部就停,没有轮播');
}

sec('⑥ 图片');
{
    const seen = [];
    const mk = (act) => rig({ http: (c) => { seen.push(c); return act(c, seen.length); } }).h;
    const res = await mk(async () => ({ data: 'STREAM' })).image('w342', 'dbp2936595686.jpg');
    ok(res.data === 'STREAM' && /^https:\/\/img\d\.doubanio\.com\/view\/photo\/s_ratio_poster\/public\/p2936595686\.jpg$/.test(seen[0].url) && seen[0].headers.Referer === 'https://m.douban.com/', '去豆瓣图床拿,带来路', seen[0].url);
    seen.length = 0; const h = mk(async () => ({ data: 1 }));
    for (const s of ['w185', 'w500', 'w1280', 'original']) await h.image(s, 'dbp2936595686.jpg');
    ok(seen.map((c) => c.url.split('/')[5]).join() === 's_ratio_poster,m_ratio_poster,l,l', '尺寸对应', seen.map((c) => c.url.split('/')[5]));
    seen.length = 0; await mk(async (c, n) => { if (n === 1) throw new Error('ECONNRESET'); return { data: 1 }; }).image('w342', 'dbp2936595686.jpg');
    ok(seen.length === 2 && new URL(seen[0].url).host !== new URL(seen[1].url).host, '一个主机不通:换另一个');
    ok(!isImage('qJ2tW6WMUDux911r6m7haRef0WH.jpg') && !isImage('dbp1.jpg/../x') && !isImage('dbp.jpg') && !isImage('dbp12345.png'), '别的文件名不认');
}

sec('⑦ 接线');
{
    const rd = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const srv = rd('server.js'), web = rd('public/index.html'), tv = rd('public/tv/api.js');
    ok(/home_source: homeDouban\.source\(\)/.test(srv) && /createRelated\(\{\s*gate: doubanGate,/.test(srv) && /gate: doubanGate, hasTmdb/.test(srv), '配置下发;「相关推荐」和首页共用一个限速');
    ok((srv.match(/fetchImage\(size, filename\)/g) || []).length === 3 && !/tmdbHost\.image\(size/.test(srv), '图片路由三处都认豆瓣的图');
    const keys = /const HOME_ROW_KEYS = \[([^\]]+)\]/.exec(web)[1].match(/\w+/g);
    ok(keys.every((k) => ROWS[k]) && keys.length === KEYS.length, '网页的每一行豆瓣都有对应的', keys.filter((k) => !ROWS[k]));
    ok([...tv.matchAll(/\{ id: '(\w+Row)'/g)].every((m) => ROWS[m[1]]), '电视版的每一行也有');
}

console.log('\n' + (fail ? 'FAILED' : 'PASSED') + ': ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
