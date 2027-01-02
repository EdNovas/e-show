#!/usr/bin/env node
// 播放页「更新到哪 / 最新一集什么时候更的 / 下一集大概什么时候更」回归(离线、零网络,内存 SQLite + 假 TMDB):
//   node scripts/ep-update-test.mjs
//  ① 推断规则 lib/update-calendar/when.js:认集、规律、TMDB 日期落到几点、播完没播完
//  ② 拿线上 5 周的真实记录回测(fixtures/calendar/ep-update.json):还在播的剧下一次是哪天,猜中率别掉
//  ③ 接口背后的 show():各站写法不同的同一季归到一起、同名的另一部不混、老库补列、TMDB 只在需要时问
//  ④ 写给人看的字 DgUpd:几点 / 周几 / 今天昨天按看的人所在时区;网页和电视两份一字不差
//  ⑤ 页面接线
// 改 when.js / show() / DgUpd 后必跑。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const Database = dep('better-sqlite3');
const W = require(path.join(ROOT, 'lib/update-calendar/when.js'));
const { createCalendar } = require(path.join(ROOT, 'lib/update-calendar'));
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 600))); } };
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), msg, { got: a, want: b });

const H = 3600e3, DAY = 24 * H;
const bj = (s) => Date.parse(s.replace(' ', 'T') + ':00+08:00');          // '2026-12-25 12:30'(北京)→ 毫秒
const show = (t) => new Date(t + 8 * H).toISOString().slice(5, 16).replace('T', ' ');   // 毫秒 → 北京 '12-25 12:30'
const rows = (list, more) => list.map(([t, remarks, total]) => Object.assign({ at: bj(t), remarks, cat: 'tv', area: '大陆', total: total || 0 }, more));
const when = (list, now, o) => { o = o || {}; return W.whenOf(Object.assign({ rows: { a: rows(list, o.row) }, nk: 'a', now: bj(now) }, o)); };

console.log('① 推断规则');
{
    for (const [s, want] of [['更新至第35集', { sc: 'j', n: 35, p: 0 }], ['第07集', { sc: 'j', n: 7, p: 0 }], ['第1-3集', { sc: 'j', n: 3, p: 0 }], ['全30集', { sc: 'j', n: 30, p: 0 }], ['30集全', { sc: 'j', n: 30, p: 0 }],
        ['第24集已完结', { sc: 'j', n: 24, p: 0 }], ['更新至第20270101期', { sc: 'd', n: 20270101, p: 0 }], ['-第3期上', { sc: 'q', n: 3, p: 1 }], ['第12期下', { sc: 'q', n: 12, p: 3 }],
        ['超前营业第12期', null], ['第4期舞台纯享版', null], ['抢鲜版', null], ['花絮特辑', null], ['20261210高糖纯享', null], ['已完结', null], ['HD中字', null], ['', null], ['第20261399期', null]]) eq(W.parseEp(s), want, '认集:' + (s || '空'));

    // 每周四五六 10:15
    const wk = [['2026-12-10 10:21', '更新至第16集'], ['2026-12-11 10:52', '更新至第17集'], ['2026-12-12 10:16', '更新至第18集'], ['2026-12-17 10:16', '第19集'], ['2026-12-18 10:12', '第20集'], ['2026-12-19 10:15', '第21集'],
        ['2026-12-24 10:12', '第22集'], ['2026-12-25 10:21', '第23集'], ['2026-12-26 10:24', '第24集']];
    let w = when(wk, '2026-12-28 20:00');
    eq([w.rule.days, show(w.next.t), show(w.then), w.next.sure, w.next.clock, w.fin], [[4, 5, 6], '12-31 10:16', '01-01 10:16', false, true, false], '每周四五六更:周一看 → 下一集周四 10:16 左右,再下一次周五');
    w = when(wk.concat([['2026-12-27 15:00', '第24集']]), '2026-12-28 20:00');
    eq([w.last[2], show(w.last[0]), w.rule.days], [24, '12-26 10:24', [4, 5, 6]], '第二天别的站又更了同一集:不算新的一次,时刻按头一次');
    w = when(wk, '2026-12-31 15:00');
    eq([show(w.next.t), w.missed], ['12-31 10:16', 0], '该更的时刻过了 5 小时还没更:还是说今天这次(页面写「还没更新」)');
    w = when(wk, '2027-01-01 08:00');
    eq([w.next, w.missed, w.rule.days], [null, 1, [4, 5, 6]], '该更的那天过了还没更:不再往后预告,只说平时哪天更');

    // 零点前后更的:不会一会儿算周三、一会儿算周四
    w = when([['2026-12-02 23:55', '第3集'], ['2026-12-10 00:10', '第4集'], ['2026-12-16 23:50', '第5集'], ['2026-12-24 00:05', '第6集']], '2026-12-26 12:00');
    ok(w.rule.days.length === 1 && Math.abs(w.next.t - bj('2026-12-31 00:00')) < 20 * 60e3, '周三半夜前后更的剧:规律只有一天,下一次在周三周四交界', [w.rule, show(w.next.t)]);

    // 隔天更
    w = when([['2026-12-21 12:48', '第25集'], ['2026-12-23 12:11', '第26集'], ['2026-12-25 12:52', '第27集'], ['2026-12-27 14:31', '第28集'], ['2026-12-29 12:26', '第29集'], ['2026-12-31 12:08', '第30集']], '2027-01-01 09:00');
    eq([w.rule.every, show(w.next.t)], [2, '01-02 12:26'], '隔一天更一集');
    // 新剧:连着四天都更 → 每天;才三天不说
    const nw = [['2026-12-28 20:01', '第2集'], ['2026-12-29 20:03', '第4集'], ['2026-12-30 20:02', '第6集'], ['2026-12-31 20:05', '第8集']];
    eq([when(nw, '2027-01-01 09:00').rule.days.length, show(when(nw, '2027-01-01 09:00').next.t)], [7, '01-01 20:02'], '新剧开播连着 4 天都更 → 每天');
    eq(when(nw.slice(0, 3), '2026-12-31 09:00').rule, null, '才更了 3 天:看不出规律,不瞎说');
    // 哪天都有可能
    eq(when([['2026-12-01 10:00', '第1集'], ['2026-12-05 21:00', '第2集'], ['2026-12-06 08:00', '第3集'], ['2026-12-14 15:00', '第4集'], ['2026-12-17 23:00', '第5集'], ['2026-12-23 12:00', '第6集']], '2026-12-25 09:00').rule, null, '更得没规律:不报');

    // TMDB 只有日期:落到平时更新的那个时刻
    const rule = (list, now) => W.ruleOf(W.eventsOf(rows(list)), bj(now), W.DEF);
    eq(show(W.slotOf('2027-01-02', 'CN', rule(wk, '2026-12-28 20:00')).t), '01-02 10:16', '国产剧:排期 1 月 2 日 → 那天 10:16');
    const us = rule([['2026-12-05 11:10', '第3集'], ['2026-12-12 11:30', '第4集'], ['2026-12-19 11:05', '第5集'], ['2026-12-26 11:20', '第6集']], '2026-12-28 20:00');
    eq(show(W.slotOf('2027-01-01', 'US', us).t), '01-02 11:10', '美剧当地周五播、资源站北京周六上午才有 → 排期周五算到北京周六');
    const kr = rule([['2026-12-07 14:10', '第20261206期'], ['2026-12-14 14:20', '第20261213期'], ['2026-12-21 13:58', '第20261220期'], ['2026-12-28 14:05', '第20261227期']], '2026-12-29 20:00');
    eq(show(W.slotOf('2027-01-03', 'KR', kr).t), '01-04 14:05', '韩综周日晚上播、资源站周一下午才有中字 → 算到周一下午');
    const mid = rule([['2026-12-06 00:20', '第3集'], ['2026-12-13 00:30', '第4集'], ['2026-12-20 00:25', '第5集'], ['2026-12-27 00:22', '第6集']], '2026-12-29 20:00');
    eq(show(W.slotOf('2027-01-03', 'CN', mid).t), '01-03 00:22', '零点更新的国漫:排期 1 月 3 日就是 3 日零点那次,不是第二天');
    eq(W.slotOf('2027-01-03', 'CN', null).clock, false, '一次记录都没有:只有日期,不说几点');

    // 有排期:节假日停更只有它知道;综艺「每周几」按排期(资源站把加更也记成一期)
    const tm = (days, o) => Object.assign({ slots: days.map(([day, ep]) => ({ day, ep })), n: 0, ended: false, oc: 'CN', same: true }, o);
    w = when(wk, '2027-01-02 08:00', { tm: tm([['2027-01-07', 25], ['2027-01-08', 26], ['2027-01-09', 27]], { n: 30 }) });
    eq([show(w.next.t), w.next.sure, w.missed, w.total], ['01-07 10:16', true, 0, 30], '元旦停一周:按排期说 1 月 7 日,不说「这次没更」;总集数也有了');
    const xr = [['2026-12-11 22:48', '更新至第20261211期'], ['2026-12-12 12:49', '更新至第20261212期'], ['2026-12-18 12:48', '更新至第20261218期'], ['2026-12-19 12:55', '更新至第20261219期'], ['2026-12-21 14:13', '更新至第20261221期'],
        ['2026-12-25 12:25', '更新至第20261225期'], ['2026-12-26 12:37', '更新至第20261226期'], ['2026-12-28 12:43', '更新至第20261228期'], ['2026-12-31 12:37', '更新至第20261231期'], ['2027-01-01 12:31', '更新至第20270101期']];
    const xt = tm([['2027-01-01', 7], ['2027-01-02', 8], ['2027-01-08', 9], ['2027-01-09', 10], ['2027-01-15', 11]]);
    w = when(xr, '2027-01-02 09:30', { tm: xt });
    eq([w.unit, w.last[2], show(w.next.t), w.rule.days, show(w.then)], ['期', 20270101, '01-02 12:37', [5, 6], '01-08 12:37'], '喜人奇妙夜3:今天中午第 8 期;每周五、六(周一、周四的加更不算)');
    w = when(xr.concat([['2027-01-02 12:33', '更新至第20270102期']]), '2027-01-02 13:00', { tm: xt });
    eq(show(w.next.t), '01-08 12:37', '今天这期更了 → 下一期说 1 月 8 日');
    w = when(xr, '2027-01-03 09:00', { tm: xt });
    eq(show(w.next.t), '01-02 12:37', '排了的那天没等到:一天半以内还说那一次(页面写「还没更新」),不急着跳到下周');

    // 播完了没有
    w = when(wk.concat([['2026-12-31 10:10', '第26集已完结']]), '2027-01-01 08:00');
    eq([w.fin, w.total, show(w.finT), w.next], [true, 26, '12-31 10:10', null], '写了完结');
    w = when(wk.concat([['2026-12-31 20:10', '已完结']]), '2027-01-01 08:00');
    eq([w.fin, w.total, show(w.finT)], [true, 0, '12-31 20:10'], '只写「已完结」、没写第几集:总数不瞎报,更完的时刻按这一条');
    eq(when(wk.concat([['2026-12-27 10:10', '第6期全纪实']]), '2026-12-28 08:00').fin, false, '「第6期全纪实」是花絮,不是全集');
    w = when([['2026-12-12 23:36', '第11集'], ['2026-12-19 23:54', '第12集完结']], '2026-12-25 08:00', { tm: tm([['2027-04-01', 13]], { n: 24, oc: 'JP' }), row: { cat: 'anime', area: '日本' } });
    eq([w.fin, w.total, show(w.next.t).slice(0, 5)], [false, 24, '04-01'], '分两季度播的动画(写着第12集完结,TMDB 共 24 集、4 月接着播):没完');
    w = when(wk.map(([t, r]) => [t, r, 24]), '2026-12-28 08:00');
    eq([w.fin, w.total], [true, 24], '资源站写了共 24 集、已经 24 集:播完了');
    w = when(wk.map(([t, r]) => [t, r, 30]), '2026-12-28 20:00');
    eq([w.fin, w.total, w.next.sure], [false, 30, true], '共 30 集、才到 24:没完,下一集说得肯定');
    eq(when(wk, '2026-12-28 20:00', { tm: tm([], { n: 24, ended: true }) }).fin, true, 'TMDB 说完结了、集数也到了');
    eq(when(wk, '2026-12-28 20:00', { tm: tm([], { n: 12, ended: true, same: false }) }).fin, false, 'TMDB 说完结了、但集数对不上(认成了同名的另一部 / 编号方式不同):不信');
    eq([when(xr, '2027-01-02 09:30', { tm: tm([], { ended: true }) }).fin, when(xr, '2027-01-12 09:30', { tm: tm([], { ended: true }) }).fin], [false, true], '综艺:TMDB 说完结,再等一周没更才说更完了');
    const jp = [['2026-12-02 23:45', '第10集'], ['2026-12-09 23:41', '第11集'], ['2026-12-16 23:51', '第12集']];
    w = when(jp, '2026-12-18 20:00', { row: { cat: 'anime', area: '日本' } });
    eq([w.next, w.rule.days], [null, [3]], '日本动画正好 12 集、没有别的证据:不报下一集是哪天,只说平时周三更');
    eq(show(when(jp, '2026-12-18 20:00', { row: { cat: 'anime', area: '大陆' } }).next.t), '12-23 23:45', '国漫没有「一季 12 集」这回事:照常预计');
    eq(when([['2026-12-20 10:00', '第30集']], '2026-12-25 08:00'), null, '只见过一次(老剧重新整理过):不算在更');
    w = when([['2026-12-24 20:00', '第2集']], '2026-12-25 08:00', { isNew: true });
    eq([w.last[2], w.next, w.rule], [2, null, null], '新上的剧只更过一次:说更新到哪,不说下一集');
    // 同一季几种写法:规律看记录多的;最近更过的集都留着给页面对
    w = W.whenOf({ rows: { b: rows(xr), a: rows([['2026-12-12 20:36', '第1期下'], ['2026-12-27 20:41', '-第3期上']]) }, nk: 'a', now: bj('2027-01-01 20:00') });
    eq([w.last[1], w.log.some((x) => x[1] === 'q' && x[2] === 3 && x[3] === 1), w.log[0][2]], ['d', true, 20270101], '第三季(第3期上)和 3(第20270101期)合起来看');
}

console.log('② 真实记录回测');
{
    const F = JSON.parse(read('scripts/fixtures/calendar/ep-update.json'));
    let hit = 0, miss = 0, gone = 0, off = [];
    for (const s of F.shows) {
        const all = s.rows.map(([m, remarks]) => ({ at: F.t0 + m * 60e3, remarks, cat: s.cat, area: s.area, total: 0 })), ev = W.eventsOf(all);
        for (let T = bj('2026-12-12 06:00'); T < F.end; T += DAY) {
            const had = all.filter((r) => r.at < T);
            const w = had.length ? W.whenOf({ rows: { a: had }, nk: 'a', now: T }) : null;
            if (!w || w.fin || !w.next) continue;
            const nx = ev.find((x) => x.t >= T);
            if (!nx) { if (w.next.t + DAY < F.end) gone++; continue; }
            if (Math.abs(nx.t - w.next.t) < 12 * H) { hit++; if (w.next.clock) off.push(Math.abs(nx.t - w.next.t) / 60e3); } else miss++;
        }
    }
    off.sort((a, b) => a - b);
    const acc = hit / (hit + miss), half = off[off.length >> 1];
    console.log(`   ${F.shows.length} 部剧:猜了 ${hit + miss + gone} 次,还在播的猜中 ${(acc * 100).toFixed(1)}%,其实播完了的 ${gone} 次;时刻一半差在 ${Math.round(half)} 分钟内`);
    ok(hit + miss > 700 && acc > 0.89, '还在播的剧:下一次是哪天猜中九成', { hit, miss });
    ok(gone / (hit + miss + gone) < 0.13, '播完了还在预告的不多(13% 以内)', gone);
    ok(half <= 30, '时刻一半差在 30 分钟以内', half);
}

console.log('③ show()');
{
    const db = new Database(':memory:');
    // 老库(没有 t0 / total 两列)→ 自动补列
    db.exec(`CREATE TABLE cal_items (day TEXT NOT NULL, nk TEXT NOT NULL, title TEXT NOT NULL, cat TEXT NOT NULL, remarks TEXT NOT NULL DEFAULT '', ep INTEGER NOT NULL DEFAULT 0, pic TEXT NOT NULL DEFAULT '', year INTEGER NOT NULL DEFAULT 0,
        area TEXT NOT NULL DEFAULT '', t INTEGER NOT NULL DEFAULT 0, sites TEXT NOT NULL DEFAULT '', n INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (day, nk)) WITHOUT ROWID;
        CREATE TABLE cal_sched (t INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL, nk TEXT NOT NULL, title TEXT NOT NULL, cat TEXT NOT NULL, ep INTEGER NOT NULL DEFAULT 0, ep2 INTEGER NOT NULL DEFAULT 0, season INTEGER NOT NULL DEFAULT 0,
        tag TEXT NOT NULL DEFAULT '', pic TEXT NOT NULL DEFAULT '', year INTEGER NOT NULL DEFAULT 0, area TEXT NOT NULL DEFAULT '', score REAL NOT NULL DEFAULT 0, tmdb INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, nk)) WITHOUT ROWID;`);
    let now = bj('2027-01-02 09:30'), asked = [], slow = 0;
    const DB = { '/search/tv': (p) => ({ results: { 文武: [{ id: 7, name: '文武', first_air_date: '2026-11-15' }, { id: 8, name: '文武', first_air_date: '1999-01-01' }], 武神主宰: [] }[p.query] || [] }),
        '/tv/7': () => ({ id: 7, status: 'Returning Series', origin_country: ['KR'], seasons: [{ season_number: 1 }], next_episode_to_air: { season_number: 1, episode_number: 13, air_date: '2027-01-02' }, last_episode_to_air: { season_number: 1 } }),
        '/tv/7/season/1': () => ({ episodes: [[11, '2026-12-19'], [12, '2026-12-20'], [13, '2027-01-02'], [14, '2027-01-03'], [28, '2027-02-21']].map(([episode_number, air_date]) => ({ episode_number, air_date })) }) };
    let lists = [];
    const cal = createCalendar({
        db: () => db, now: () => now, sites: () => [{ key: 'ffzy', api: 'https://a.example/v' }],
        httpGet: async (u) => (/ac=list/.test(u) ? { class: [{ type_id: 1, type_name: '国产剧' }, { type_id: 2, type_name: '大陆综艺' }, { type_id: 3, type_name: '动作片', type_pid: 9 }, { type_id: 9, type_name: '电影' }] } : { list: lists, pagecount: 1 }),
        tmdbGet: async (p, q) => { asked.push(p + (q && q.query ? '?' + q.query : '')); if (slow) await new Promise((r) => setTimeout(r, slow)); const f = DB[p]; return f ? f(q) : null; },
        opts: { pageGapMs: 0, schedGapMs: 0, schedCountries: [], askWaitMs: 40 },
    });
    ok((await cal.show('没有这部')).found === false, '没有记录 → found:false');
    for (const [t, c] of [['cal_items', 't0'], ['cal_items', 'total'], ['cal_sched', 'total']]) ok(db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c), `老库补上 ${t}.${c}`);
    const put = (title, list, o) => { o = Object.assign({ cat: 'tv', year: 2026, area: '大陆' }, o); for (const [t, r] of list) db.prepare('INSERT OR REPLACE INTO cal_items (day, nk, title, cat, remarks, ep, year, area, t) VALUES (?,?,?,?,?,?,?,?,?)').run(t.slice(0, 10), title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''), title, o.cat, r, 0, o.year, o.area, bj(t)); };
    put('喜人奇妙夜3', [['2026-12-18 12:48', '更新至第20261218期'], ['2026-12-19 12:55', '更新至第20261219期'], ['2026-12-25 12:25', '更新至第20261225期'], ['2026-12-26 12:37', '更新至第20261226期'], ['2027-01-01 12:31', '更新至第20270101期']], { cat: 'variety' });
    put('喜人奇妙夜第三季', [['2026-12-12 20:36', '第1期下'], ['2026-12-27 20:41', '-第3期上']], { cat: 'variety' });
    for (const [day, ep] of [['2027-01-01', 7], ['2027-01-02', 8], ['2027-01-08', 9], ['2027-01-09', 10], ['2027-01-15', 11]]) db.prepare("INSERT INTO cal_sched (t, day, nk, title, cat, ep, ep2, season, year, area, tmdb) VALUES (?, ?, '喜人奇妙夜', '喜人奇妙夜', 'variety', ?, ?, 3, 2024, '大陆', 257161)").run(bj(day + ' 20:00'), day, ep, ep);
    for (const n of ['喜人奇妙夜3', '喜人奇妙夜第三季', '喜人奇妙夜 第3季']) {
        const r = await cal.show(n, { year: 2026 });
        eq([r.found, r.last && r.last[2], r.next && show(r.next.t), r.next && r.next.sure], [true, 20270101, '01-02 12:37', true], `${n}:两种写法合起来看,排期用 TMDB 的第三季`);
    }
    eq(asked, [], '排期表里有的:不另外问 TMDB');
    ok((await cal.show('喜人奇妙夜', { year: 2024 })).found === false, '第一季(早播完了)不会拿到第三季的更新时间');
    ok((await cal.show('喜人奇妙夜第二季', { year: 2025 })).found === false, '第二季也不会');

    put('文武', [['2026-12-05 22:40', '更新至第07集'], ['2026-12-06 22:42', '更新至第08集'], ['2026-12-12 22:45', '更新至第09集'], ['2026-12-13 22:38', '更新至第10集'], ['2026-12-19 22:40', '更新至第11集'], ['2026-12-20 22:41', '更新至第12集']], { area: '韩国' });
    now += 61e3;
    let r = await cal.show('文武', { year: 2026 });
    eq([show(r.next.t), r.next.sure, r.total, r.fin], ['01-02 22:40', true, 28, false], '排期表里没有的:单独问 TMDB,停了一周的剧知道今晚回来、一共 28 集');
    eq(asked, ['/search/tv?文武', '/tv/7', '/tv/7/season/1'], '问了三次:搜片名(1999 年的同名剧不要)、详情、这一季');
    now += 3600e3; await cal.show('文武', { year: 2026 });
    eq(asked.length, 3, '6 小时内不再问');
    // TMDB 慢:先回没有它的,后台接着问
    put('新剧慢', [['2026-12-28 20:01', '第2集'], ['2026-12-29 20:03', '第4集'], ['2026-12-30 20:02', '第6集'], ['2026-12-31 20:05', '第8集'], ['2027-01-01 20:02', '第10集']]);
    slow = 120; r = await cal.show('新剧慢', { year: 2026 });
    eq([r.found, r.pending, show(r.next.t)], [true, true, '01-02 20:02'], 'TMDB 慢:先按规律回,标 pending 让页面过几秒再问');
    await new Promise((z) => setTimeout(z, 300)); slow = 0; now += 61e3;
    r = await cal.show('新剧慢', { year: 2026 });
    ok(r.found && !r.pending, '再问就有结论了(TMDB 没有这部)', r);
    // 同名不同年 / 年份后缀 / 国语版 / 电影短剧不算
    put('职来职往2026', [['2026-12-15 20:00', '第8期'], ['2026-12-22 20:00', '第9期'], ['2026-12-29 20:00', '第10期']], { cat: 'variety' });
    now += 61e3;
    ok((await cal.show('职来职往', { year: 2026 })).found === true, '片名没写年份、线路年份是 2026:认得是「职来职往2026」');
    ok((await cal.show('职来职往', { year: 2012 })).found === false, '2012 年的那部不会拿到 2026 年的');
    put('某特摄国语', [['2026-12-16 00:25', '第9集'], ['2026-12-23 01:10', '第10集'], ['2026-12-30 00:48', '第11集']]);
    put('某特摄', [['2026-12-13 10:00', '第16集'], ['2026-12-20 10:00', '第17集'], ['2026-12-27 10:00', '第18集']]);
    now += 61e3;
    eq([(await cal.show('某特摄国语', { year: 2026 })).last[2], (await cal.show('某特摄', { year: 2026 })).last[2]], [11, 18], '国语版慢好几集:各看各的');
    put('某电影', [['2026-12-16 00:25', '第1集'], ['2026-12-23 01:10', '第2集']], { cat: 'movie' });
    now += 61e3;
    ok((await cal.show('某电影', { year: 2026 })).found === false, '电影不算');
    // 拉更新时:t0 = 这天最新那集头一次出现的时刻;总集数只认比当前集数大的
    const V = (t, remarks, total) => ({ vod_name: '拉取测试', type_id: 1, type_name: '国产剧', vod_time: t, vod_remarks: remarks, vod_year: '2027', vod_total: total });
    lists = [V('2027-01-02 12:10:00', '更新至第5集', 1)]; await cal.tick();
    lists = [V('2027-01-02 12:40:00', '更新至第6集', 888)]; await cal.tick();
    lists = [V('2027-01-02 12:30:00', '更新至第6集', 6)]; await cal.tick();
    lists = [V('2027-01-02 18:00:00', '更新至第6集', 36)]; await cal.tick();
    const g = db.prepare("SELECT t, t0, total FROM cal_items WHERE title = '拉取测试'").get();
    eq([show(g.t), show(g.t0), g.total], ['01-02 18:00', '01-02 12:30', 36], '第 6 集头一次出现是 12:30(18:00 又编辑一次不算);1 / 888 / 等于当前集数的总集数都不信');
    eq(createCalendar({ db: () => null, sites: () => [], httpGet: async () => ({}) }).week('2026-11-26'), null, '没有 sqlite:关掉');
    eq(await createCalendar({ db: () => null, sites: () => [], httpGet: async () => ({}) }).show('喜人奇妙夜3'), null, '没有 sqlite:show 返回 null(接口回 enabled:false)');
    // 大表:按前缀走索引,不整表扫
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT day, nk, title, remarks, t FROM cal_items WHERE nk >= ? AND nk < ? ORDER BY nk, day LIMIT 1500").all('a', 'b').map((x) => x.detail).join(' ');
    ok(/SEARCH cal_items USING INDEX cal_items_nk/.test(plan), '按片名前缀走 cal_items_nk 索引', plan);
}

console.log('④ 写给人看的字(DgUpd)');
const HTML = read('public/index.html'), TVAPI = read('public/tv/api.js');
const coreOf = (s) => (/\/\/ <dg-upd-core>\n([\s\S]*?)\/\/ <\/dg-upd-core>/.exec(s) || [])[1];
{
    const flat = (s) => String(s || '').split('\n').map((l) => l.trim()).join('\n');
    ok(coreOf(HTML) && flat(coreOf(HTML)) === flat(coreOf(TVAPI)), '网页和电视两份一字不差');
    const U = new Function(coreOf(HTML) + '\nreturn DgUpd;')();
    const at = (tz, fn) => { const old = process.env.TZ; process.env.TZ = tz; new Date().getTimezoneOffset(); try { return fn(); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; } };
    const txt = (v) => (v ? [v.a.join(''), v.b ? v.b.join('') : ''] : null);
    const E = (t, sc, n, p) => [bj(t), sc, n, p || 0];
    const info = { found: true, year: 2026, unit: '期', last: E('2027-01-01 12:31', 'd', 20270101), log: [E('2027-01-01 12:31', 'd', 20270101), E('2026-12-27 20:41', 'q', 3, 1), E('2026-12-26 12:37', 'd', 20261226)], total: 0, fin: false, finT: 0,
        next: { t: bj('2027-01-02 12:37'), clock: true, sure: true }, then: bj('2027-01-08 12:37'), rule: { days: [5, 6], every: 0, clock: 757, sure: true }, missed: 0 };
    const see = (tz, now, o) => at(tz, () => U.view(Object.assign({ info, latest: '20270101', names: [], year: 2026, now: bj(now) }, o)));
    // Etc/GMT+7 = 比 UTC 慢 7 小时(温哥华;直接写 America/Vancouver 会随 Node 自带的时区表变)
    eq(txt(see('Asia/Shanghai', '2027-01-02 09:42')), ['更新到 第20270101期 · 昨天 12:31 更新', '下一期 今天 12:40 左右 · 每周五、六更新'], '国内看');
    eq(txt(see('Etc/GMT+7', '2027-01-02 09:42')), ['更新到 第20270101期 · 昨天 21:31 更新', '下一期 今天 21:40 左右 · 每周四、五更新'], '温哥华看:时刻、今天昨天、周几全换成当地的');
    eq(txt(see('Europe/London', '2027-01-02 09:42')), ['更新到 第20270101期 · 昨天 04:31 更新', '下一期 今天 04:40 左右 · 每周五、六更新'], '伦敦看');
    ok(see('Asia/Shanghai', '2027-01-02 09:42').local === false && see('Etc/GMT+7', '2027-01-02 09:42').local === true, '不在北京时区才标「当地时间」');
    ok(/北京时间：第20270101期 1月1日 12:31 更新，下一期 1月2日 12:37 左右/.test(see('Etc/GMT+7', '2027-01-02 09:42').tip), '悬停提示里有北京时间', see('Etc/GMT+7', '2027-01-02 09:42').tip);
    eq(txt(see('Asia/Shanghai', '2027-01-02 15:00'))[1], '下一期 今天 12:40 左右，还没更新 · 每周五、六更新', '到点了还没更');
    eq(txt(see('Asia/Shanghai', '2027-01-02 13:00', { latest: '第20270102期' })), ['更新到 第20270102期 ', '下一期 周五 12:40 左右 · 每周五、六更新'], '线路已经有今天这期、服务器还没记到:不说「还没更新」,直接说下周五');
    eq(txt(see('Asia/Shanghai', '2027-01-02 09:42', { latest: '第3期上' }))[0], '更新到 第3期上 · 12月27日 20:41 更新', '线路用「第 N 期上」的写法:时刻也对得上');
    eq(txt(see('Asia/Shanghai', '2027-01-02 09:42', { latest: '', names: ['20261225', '20261226', '20261226纯享'] }))[0], '更新到 第20261226期 · 12月26日 12:37 更新', '只有一条线路:按选集列表认,纯享不算');
    eq(see('Asia/Shanghai', '2027-01-02 09:42', { latest: '第20240628期' }), null, '同名的老节目(差两年半):不显示');
    eq(see('Asia/Shanghai', '2027-01-02 09:42', { latest: '', names: ['正片', 'HD中字'] }), null, '认不出第几集(电影):不显示');
    eq([see('Asia/Shanghai', '2027-01-02 09:42', { info: { found: false } }), see('Asia/Shanghai', '2027-01-02 09:42', { info: null })], [null, null], '服务器没有这部:不显示');

    const J = (o) => Object.assign({ found: true, year: 2026, unit: '集', last: E('2027-01-01 19:35', 'j', 35), log: [E('2027-01-01 19:35', 'j', 35), E('2026-12-31 19:11', 'j', 34)], total: 36, fin: false, finT: 0, next: { t: bj('2027-01-02 19:38'), clock: true, sure: true }, then: 0,
        rule: { days: [1, 2, 3, 4, 5, 6, 7], every: 0, clock: 1178, sure: true }, missed: 0 }, o);
    const sh = (o, x) => txt(see('Asia/Shanghai', '2027-01-02 09:42', Object.assign({ info: J(o), latest: '第35集' }, x)));
    eq(sh({}), ['更新到 第35集（共 36 集）· 昨天 19:35 更新', '下一集 今天 19:40 左右 · 每天更新'], '剧:带总集数,每天更');
    eq(sh({ next: { t: bj('2027-01-05 10:16'), clock: true, sure: false }, rule: { days: [2], every: 0, clock: 616, sure: true }, total: 0 })[1], '下一集预计 周二 10:20 左右 · 每周二更新', '没有排期、按规律估的:写「预计」');
    eq(sh({ next: { t: bj('2027-01-26 20:00'), clock: false, sure: true }, rule: null })[1], '下一集 1月26日（周二）', '只有日期');
    eq(txt(see('Etc/GMT+7', '2027-01-02 09:42', { info: J({ next: { t: bj('2027-01-26 20:00'), clock: false, sure: true }, rule: { days: [2], every: 0, clock: 900, sure: false } }), latest: '第35集' }))[1], '下一集大概 1月26日（周二） · 北京时间每周二更新', '几点说不准又不在国内:写「大概」,周几照说北京时间');
    eq(sh({ next: null, rule: { days: [2], every: 0, clock: 616, sure: true } })[1], '平时每周二 10:20 左右更新', '看不出播没播完:只说平时');
    eq([sh({ next: null, rule: { days: [4], every: 0, clock: 616, sure: true }, missed: 1 })[1], sh({ next: null, rule: { days: [4], every: 0, clock: 616, sure: true }, missed: 2 })[1]], ['平时每周四更新，这次还没更', '平时每周四更新，最近没更，可能已更完'], '该更没更');
    eq(sh({ next: { t: bj('2027-01-03 12:10'), clock: true, sure: false }, rule: { days: [], every: 2, clock: 730, sure: true } })[1], '下一集预计 明天 12:10 左右 · 每 2 天更新', '隔天更');
    eq(sh({ fin: true, finT: bj('2026-12-30 19:56'), next: null, rule: null, total: 36 }, { latest: '第36集' }), ['已更完，共 36 集 · 12月30日 19:56 更新最后一集', ''], '更完了');
    eq(sh({ fin: true, finT: bj('2026-11-28 19:56'), next: null, rule: null }), null, '更完一个多月了:不再显示');
    eq(sh({}, { latest: '第80集' }), null, '集数对不上(80 集的同名老剧):不显示');
    eq([U.weekText({ days: [1, 2, 3, 4, 5], clock: 1200 }, bj('2027-01-02 09:42'), true), U.weekText({ days: [1, 3, 4, 6, 7], clock: 1200 }, bj('2027-01-02 09:42'), true)], ['北京时间每周一至五', '北京时间每周一、三、四、六、日'], '连着三天以上写「至」');
}

console.log('⑤ 页面接线');
{
    ok(/<dg-upd v-if="!currentGroup\._isLive && !currentGroup\._offlineCtx && !previewLocked" :title="currentGroup\.name"><\/dg-upd>/.test(HTML) && HTML.includes(".component('dg-upd', window.DgUpdLine)") && HTML.includes('id="tpl-dg-upd"'), '网页:片名下面放了 <dg-upd>,组件注册了');
    const DET = read('public/tv/detail.js'), SRV = read('server.js');
    ok(/class="dt-upd"/.test(DET) && /loadUpd\(\)/.test(DET) && /api\.updInfo = function/.test(TVAPI) && /api\.DgUpd = DgUpd/.test(TVAPI), '电视版详情页也有');
    ok(/app\.get\('\/api\/calendar\/show'/.test(SRV), '服务器有 /api/calendar/show');
}

console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
