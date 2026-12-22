#!/usr/bin/env node
// 各线路更新到哪(<dg-ep-fresh-core> DgEpFresh)回归 —— 离线、零网络:node scripts/ep-fresh-test.mjs
//   数据:fixtures/sources/ep-fresh.json —— 2026-12-20 实抓的几张卡(喜人奇妙夜3 / 第三季 / 2、驯养守则、爱情来了),只有集名;
//   「昨晚」的样子(一部分线路还没有 12-19 下)是从实抓的表里删掉那几天的集做出来的。
//   另测:页面接线(线路小标、选集里的新集、点了换线路 playEpExtra、继续观看的旧快照 _epOld);
//   从收藏 / 追剧日历点进来挑有最新一集的线路(_newestBegin / _newestPool / _newestCheck)、深链指定了集时不挑没有那一集的线路
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const FIX = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/sources/ep-fresh.json'), 'utf8'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 500))); } };
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), msg, { got: a, want: b });

const introM = /\/\/ <dg-intro-core>\n([\s\S]*?)\n\s*\/\/ <\/dg-intro-core>/.exec(HTML);
const freshM = /\/\/ <dg-ep-fresh-core>\n([\s\S]*?)\n\s*\/\/ <\/dg-ep-fresh-core>/.exec(HTML);
if (!introM || !freshM) { console.log('✗ 找不到 <dg-intro-core> / <dg-ep-fresh-core>'); process.exit(1); }
const ctx = vm.createContext({ console });
vm.runInContext(introM[1] + '\n' + freshM[1] + '\n;globalThis.__F = DgEpFresh;', ctx);
const F = ctx.__F;
const NOW = Date.parse('2026-12-20T12:00:00+08:00');

// 一张卡 → analyze 的输入;drop(站, 集名) 为 true 的集删掉(做「还没更新到」的样子)
const card = (k, drop) => FIX.cards[k].lines.map(([site, year, li]) => ({ id: site, year, names: FIX.cards[k].lists[li].filter(n => !(drop && drop(site, n))) }));
const run = (lines, now = NOW) => F.analyze(lines, now);
const st = (r) => { const o = {}; r.by.forEach((x, id) => { o[id] = x.st === 'old' ? 'old ' + x.label : x.st; }); return o; };
const pick = (o, ks) => ks.map(k => o[k]);
const ex = (r, id) => { const x = r.extras(id); return x ? { first: x.first, names: x.list.map(e => e.name), at: x.list.map(e => [...e.at.keys()].sort()) } : null; };

console.log('① 喜人奇妙夜3(2026-12-20 实抓)');
{
    const r = run(card('xr3'));
    const s = st(r);
    eq(r.anyOld, false, '各线路都到 12-19 下:没有落后的(线路上不标「最新」)');
    eq(s.mgzy, 'none', '芒果只有花絮 / 展演 / 课间游戏:没有正片');
    ok(Object.keys(s).filter(k => k !== 'mgzy').every(k => s[k] === 'new') && Object.keys(s).length === 22, '其余 21 条都有最新一集(ffzy 的「第20261219期」没分上下也算;maotaizy 把回顾特辑写成光日期不算新集)', s);
    eq(r.latest.label, '12-19下', '最新一集 = 12-19下');
    const m = ex(r, 'mgzy');
    eq(m && m.names, ['20261211上', '20261212下', '20261218上', '20261219下'], '芒果的选集补上 4 集正片(花絮 / 加更 / 纯享 / 陪看都不补)');
    eq(m && m.first, false, '补在最后');
    eq(ex(r, 'dyttzy'), null, '有最新一集的线路不补');
}

console.log('② 「昨晚」:一半线路还没有 12-19 下');
{
    const behind = ['ffzy', 'rycj', 'bdzy', 'maotaizy', 'lovedan', 'czzy', 'jjzy', 'bfzy', '1080zyk', 'yzzy'];
    const r = run(card('xr3', (site, n) => behind.includes(site) && /2026121[9]|2026122/.test(n)));
    const s = st(r);
    eq(r.anyOld, true, '有落后的');
    eq(pick(s, ['ffzy', 'bfzy', 'jjzy', 'maotaizy', 'bdzy']), ['old 12-18', 'old 12-18上', 'old 12-18上', 'old 12-18上', 'old 12-18上'], '落后的标「到12-18上」(ffzy 不分上下 → 12-18;bfzy / jjzy / maotaizy / bdzy 的集名里还写着第2期上)');
    eq(pick(s, ['dyttzy', 'ikun', 'aqyzy', 'ukuapi', 'mgzy']), ['new', 'new', 'new', 'new', 'none'], '有 20261219下 的标最新;芒果照旧没有正片');
    const x = ex(r, 'ffzy');
    eq(x && x.names, ['20261219下'], '非凡的选集补上 20261219下(只补比它新的正片,不补 12-20 的花絮)');
    const have = Object.keys(s).filter(k => s[k] === 'new').sort();
    eq(x && x.at[0], have, '这一集能去的线路 = 标「最新」的那几条');
    eq(ex(r, 'bfzy').names, ['20261219下'], 'bfzy(20261218第2期上)也补 20261219下');
}

console.log('③ 喜人奇妙夜第三季:极速系「第2期下」和 360「第20261219期下」(没有桥,靠对齐)');
{
    const r = run(card('xr3s3'));
    eq(r.anyOld, false, '实抓:都到第2期下 / 12-19下,对得上 → 都一样新');
    ok([...r.by.values()].every(x => x.st === 'new') && r.by.size === 11, '11 条都有最新一集', st(r));
    const qBehind = ['hongniuzy', 'hhzyapi', 'xinlangaa', 'subocaiji', 'jinyingzy'];
    const r2 = run(card('xr3s3', (site, n) => (qBehind.includes(site) && n === '第2期下') || (site === 'zy360b' && /2026121[9]|2026122/.test(n))));
    const s2 = st(r2);
    eq(pick(s2, ['jisu', 'hongniuzy', 'zy360', 'zy360b']), ['new', 'old 第2期上', 'new', 'old 12-18上'], '期号线路落后标「到第2期上」,日期线路落后标「到12-18上」');
    const q = ex(r2, 'hongniuzy');
    eq(q && q.names, ['第2期下'], '期号线路补「第2期下」');
    ok(q && q.at[0].includes('zy360') && q.at[0].includes('jisu'), '能去的线路里也有写日期的 360(第20261219期下 对上第2期下)', q);
    const d = ex(r2, 'zy360b');
    eq(d && d.names, ['第20261219期下'], '日期线路补的集名用同一种写法(360 的第20261219期下)');
    ok(d && d.at[0].includes('jisu'), '…能去的线路里也有极速系', d);
}

console.log('④ 不该标的');
{
    eq(run(card('xr2')).by.size, 0, '喜人奇妙夜2(一年前完结,各站起名乱):整张卡不标');
    const r = run(card('aqll'));
    const s = st(r);
    ok(!('1080zyk' in s) && !('yzzy' in s) && !('lovedan' in s) && !('juliang' in s), '爱情来了:2016 年 122 集 / 1998 年的同名剧不参加比较', s);
    eq(pick(s, ['jjzy', 'jisu', 'ukuapi', 'tyyszy']), ['new', 'old 第40集', 'old 第39集', 'old 第39集'], '2026 年那部照常比(吉吉多一集第41集)');
    const y = st(run(card('xysz')));
    eq(pick(y, ['maotaizy', 'jisu', 'dyttzy']), ['old 第8集', 'new', 'new'], '驯养守则:茅台只到第8集');
    eq(ex(run(card('xysz')), 'maotaizy').names, ['第9集', '第10集'], '茅台的选集补第9、10集');
    // 没有年份也能认出新出一大截的(同名另一部)
    const L = (n, k) => ({ id: k, names: Array.from({ length: n }, (_, i) => '第' + (i + 1) + '集') });
    const far = run([L(10, 'a'), L(10, 'b'), L(10, 'c'), L(9, 'd'), L(40, 'x')]);
    eq(st(far), { a: 'new', b: 'new', c: 'new', d: 'old 第9集' }, '比多数线路多出一大截(40 集 vs 10 集)的不比;剩下的照常比');
    eq(run([L(10, 'a'), L(10, 'b'), L(12, 'c')]).by.get('c').st, 'new', '多两集不算一大截(超前点播的站)');
    // 两种写法、没桥也对不齐 → 不标
    eq(run([{ id: 'q', names: ['第1期', '第2期', '第3期'] }, { id: 'q2', names: ['第1期', '第2期'] }, { id: 'd', names: ['20261201上', '20261202下'] }]).by.size, 0, '第N期和日期对不上:整张卡不标');
    eq(run([{ id: 'a', names: ['20260901上', '20260902下'] }, { id: 'b', names: ['20260901上'] }]).by.size, 0, '日期式最新一集是三个多月前的:不标');
}

console.log('⑤ 日期式的噪声 / 差一天 / 桥');
{
    const A = ['20261211上', '20261212下', '20261218上', '20261219下'];
    // 加更 / 花絮写成光日期:同一天别的线路多数当花絮 → 不算新集
    const r = run([{ id: 'a', names: A.concat(['20261220加更']) }, { id: 'b', names: A.concat(['20261220加更']) }, { id: 'c', names: ['第20261211期', '第20261212期', '第20261218期', '第20261219期', '第20261220期'] }]);
    eq(st(r), { a: 'new', b: 'new', c: 'new' }, 'c 的「第20261220期」= 别家的 20261220加更:不算比别人新');
    // 真的早一步:别的线路那天只有花絮(不分上下),不妨碍
    const r2 = run([{ id: 'a', names: A }, { id: 'b', names: A.slice(0, 3).concat(['20261219花絮特辑']) }, { id: 'c', names: A.slice(0, 3) }]);
    eq(st(r2), { a: 'new', b: 'old 12-18上', c: 'old 12-18上' }, '只有一条线路先有 20261219下:它标最新');
    // 同一集差一天(lzi 20220911上 = ikun 20220910 第2期上)
    eq(st(run([{ id: 'lzi', names: ['20220903上', '20220904下', '20220911上'] }, { id: 'ikun', names: ['20220903上', '20220904下', '20220910第2期上'] }, { id: 'x', names: ['20220903上', '20220904下'] }], Date.parse('2022-09-12T12:00:00+08:00'))),
        { lzi: 'new', ikun: 'new', x: 'old 09-04下' }, '前后一天、同一部分、没有哪条两天都有 → 同一集');
    eq(st(run([{ id: 'a', names: ['20261217', '20261218', '20261219'] }, { id: 'b', names: ['20261217', '20261218'] }])), { a: 'new', b: 'old 12-18' }, '日更的(两天都有) → 不是同一集');
    // 桥:写日期的线路新一集,写期号的还没有
    const r3 = run([{ id: 'q1', names: ['先导片', '第1期上', '第1期下', '第2期上'] }, { id: 'q2', names: ['第1期上', '第1期下', '第2期上', '第2期上纯享版'] },
        { id: 'd', names: ['20261211第1期上', '20261212第1期下', '20261218第2期上', '20261219第2期下'] }]);
    eq(st(r3), { q1: 'old 第2期上', q2: 'old 第2期上', d: 'new' }, '桥:20261219第2期下 比第2期上新');
    eq(ex(r3, 'q1').names, ['20261219第2期下'], '期号线路补写日期的那一集');
}

console.log('⑥ 小东西');
{
    eq([F.label({ sc: 'd', num: 20261219, part: 3 }), F.label({ sc: 'q', num: 2, part: 1 }), F.label({ sc: 'j', num: 20, part: 0 })], ['12-19下', '第2期上', '第20集'], '小标文字');
    const asc = Array.from({ length: 10 }, (_, i) => '第' + (i + 1) + '集');
    const r = run([{ id: 'a', names: asc }, { id: 'b', names: asc }, { id: 'desc', names: asc.slice(0, 8).reverse() }]);
    eq(ex(r, 'desc'), { first: true, names: ['第10集', '第9集'], at: [['a', 'b'], ['a', 'b']] }, '倒序的选集:新集放最前、也是倒序');
    eq(run([{ id: 'a', names: asc }]).by.size, 1, '一条线路也能分析(页面上不到两条线路不调)');
    ok(run([{ id: 'a', names: ['正片'] }, { id: 'b', names: ['HD'] }]).by.size === 0, '电影(认不出集号):不标');
}

console.log('⑦ 页面接线');
{
    const tpl = HTML.slice(HTML.indexOf('<div id="app"'), HTML.indexOf('<script', HTML.indexOf('<div id="app"')));
    ok(/v-if="srcFresh\(source\)" class="src-fresh"/.test(tpl), '线路上有更新到哪的小标');
    ok(/class="ep-btn ep-extra"[\s\S]{0,400}@click="playEpExtra\(x\)"/.test(tpl) && /v-for="x in epExtras\.list"/.test(tpl), '选集里有别的线路才有的新集,点了 playEpExtra');
    ok(tpl.indexOf('epExtras.list') < tpl.indexOf('class="dg-ep-more"'), '新集排在「全部」块前面(横滑那一行右头吸住的那块要在最后)');
    ok(/availableSources\.filter\(s => !s\._epOld && !s\._kzMismatch\)/.test(HTML), 'epFresh 只比显示出来的线路,不比继续观看的旧快照 / 年份对不上的番剧源');
    ok(/latency: s\.latency \|\| 500,\s*_epOld: true/.test(HTML), '继续观看恢复的线路先当旧快照');
    ok((HTML.match(/_epOld = false/g) || []).length >= 3, '刷新集数 / 补齐线路比过以后不再算旧快照');

    // 线路上标什么(epFresh 的 ui):有线路落后 → 落后的标「到…」、有最新一集的都标「最新」(不管占多数还是少数);都一样新 → 不标
    const em = /\n {16}epFresh\(\) \{\n([\s\S]*?)\n {16}\},\n/.exec(HTML);
    ok(em, '找到 epFresh');
    const marks = (lines) => {
        const self = { currentGroup: { name: 'x' }, previewLocked: false, currentSource: null, episodeList: [], availableSources: lines, _srcEpNames: s => s.names };
        const r = new Function('DgEpFresh', 'Date', 'return function () {\n' + em[1] + '\n};')(F, { now: () => NOW }).call(self);
        const o = {};
        r.ui.forEach((x, l) => { o[l.id] = x.t; });
        return o;
    };
    {
        const xy = marks(card('xysz')), rest = Object.keys(xy).filter(k => k !== 'maotaizy');
        eq(xy.maotaizy, '到第8集', '驯养守则:茅台落后,标「到第8集」');
        ok(rest.length >= 20 && rest.every(k => xy[k] === '最新'), '其余二十多条都有最新一集 → 都标「最新」(以前占多数就不标,看不出哪条最新)', xy);
        eq(marks(card('xr3')), { mgzy: '没有正片' }, '喜人奇妙夜3 各线路一样新:不标「最新」,只有芒果标「没有正片」');
        const behind = ['ffzy', 'rycj', 'bdzy'];
        const ni = marks(card('xr3', (site, n) => behind.includes(site) && /2026121[9]|2026122/.test(n)));
        eq([ni.ffzy, ni.rycj, ni.mgzy], ['到12-18', '到12-18上', '没有正片'], '三条还没有 12-19:标「到12-18」');
        eq(Object.keys(ni).filter(k => ni[k] === '最新').length, 18, '其余 18 条都标「最新」');
    }

    // playEpExtra:按线路列表的顺序挑第一条能去的
    const m = /\n\s+playEpExtra\(x\) \{([\s\S]*?)\n {16}\},\n/.exec(HTML);
    ok(m, '找到 playEpExtra');
    const mk = (o) => {
        const calls = [];
        const self = Object.assign({
            currentSource: o.cs, availableSources: o.list, dgAnon: !!o.anon, autoRetryMessage: '',
            srcHdLocked: s => !!s.lock, srcSiteLocked: s => s.lock === 'site',
            _dgNeedLogin: k => calls.push('login:' + k), showMiniToast: t => calls.push('toast:' + t), switchSource: s => calls.push('switch:' + s.k),
        }, o.extra || {});
        const fn = new Function('_navSeq', 'setTimeout', 'console', 'return function (x) {' + m[1] + '\n};')(7, () => 0, { log() { } });
        return { self, calls, go: x => fn.call(self, x) };
    };
    const S = k => ({ k, site_name: k.toUpperCase() });
    const [cs, a, b, c, d] = ['cs', 'a', 'b', 'c', 'd'].map(S);
    b._failNav = 7; a.lock = 'hd';
    const x = { at: new Map([[a, 'A集'], [b, 'B集'], [c, 'C集'], [d, 'D集']]) };
    const gated = /dgAnon/.test(m[1]);   // v2board-integration:没登录跳过锁着的线路;main(开源版)没有登录闸门
    let t = mk({ cs, list: [cs, b, a, c, d], anon: false });
    t.go(x);
    eq(t.calls, ['switch:a'], '按线路列表的顺序:这次失败过的(b)跳过,去下一条 a' + (gated ? '(登录了锁着的也能去)' : ''));
    eq([t.self._deepLinkTargetEp, t.self._manualPickNav], ['A集', 7], '按 a 自己的集名定位;算用户点的(自动选线别再换走)');
    if (gated) {
        t = mk({ cs, list: [cs, a, b, c, d], anon: true });
        t.go(x);
        eq(t.calls, ['switch:c'], '没登录:锁着的(a)、这次失败过的(b)跳过,去 c');
        t = mk({ cs, list: [cs, a], anon: true });
        t.go({ at: new Map([[a, 'A集']]) });
        eq(t.calls, ['login:hd'], '没登录、有这一集的全是锁着的:出登录');
    }
    t = mk({ cs, list: [cs, b], anon: gated });
    t.go({ at: new Map([[b, 'B集']]) });
    ok(t.calls.length === 1 && /^toast:/.test(t.calls[0]), '一条能去的都没有:提示,不换', t.calls);
}

console.log('⑧ 从收藏 / 追剧日历进来:挑有最新一集的线路(_newestBegin / _newestPool / _newestCheck)');
{
    const DgTitle = new Function(/\/\/ <dg-title-core>\n([\s\S]*?)\/\/ <\/dg-title-core>/.exec(HTML)[1] + '\nreturn DgTitle;')();
    // 页面方法原样取出来:一行写完的整行;多行的到 16 格缩进的「},」为止
    const getM = (name) => new RegExp('\\n {16}' + name + '\\(([^)]*)\\) \\{(.*)\\},\\n').exec(HTML) ||
        new RegExp('\\n {16}' + name + '\\(([^)]*)\\) \\{\\n([\\s\\S]*?)\\n {16}\\},\\n').exec(HTML);
    const NAMES = ['_newestBegin', '_newestOn', '_newestR', '_newestPool', '_newestCheck', '_srcEpNames', '_sourceHasEpisode', '_epMatchKey', 'calOpen', 'openFavorite'];
    const src = {};
    NAMES.forEach(n => { src[n] = getM(n); ok(src[n], '找到 ' + n); });
    const NAV = 7;
    const mkSelf = (o = {}) => {
        const timers = [], calls = [];
        const env = { _navSeq: NAV, setTimeout: (f, ms) => { timers.push([f, ms]); return timers.length; }, console: { log() { } }, DgEpFresh: F, DgTitle, dp: o.dp || { video: { currentTime: 95 } } };
        const self = Object.assign({
            currentGroup: null, currentSource: null, currentUrl: '', episodeList: [], availableSources: [], previewLocked: false, showDetail: true,
            loadingDetail: false, isTestingSources: false, autoPicking: false, srcFilling: false, refreshingEpisodes: false, isAutoRetrying: false, _proxyRetrying: false,
            dgAnon: false, autoRetryMessage: '', _deepLinkTargetEp: '', _manualPickNav: 0, _newestWant: null, _newestNav: null, watchHistory: [],
            srcHdLocked: s => !!s.lock, _isCasting: () => false, _saveProgressOnUnload() { calls.push('save'); }, _posNow: t => ({ t, c: t - 5, s: 'ffzy' }),
            _srcReachClass: s => (typeof s.latency !== 'number' || s.latency >= 9000) ? -1 : s._testType === 'direct' ? 0 : s._testType === 'proxy' ? 1 : 2,
            _autoPick: c => c.filter(s => typeof s.latency === 'number').sort((a, b) => a.latency - b.latency)[0] || null,
            switchSource: s => calls.push('switch:' + s.site_key), autoSearch: t => calls.push('search:' + t),
            playFromHistory: h => calls.push('hist:' + h.name), _openWorkByName: n => calls.push('byName:' + n),
        }, o.self || {});
        const keys = Object.keys(env);
        NAMES.forEach(n => { self[n] = new Function(...keys, 'return function (' + src[n][1] + ') {' + src[n][2] + '\n};')(...keys.map(k => env[k])); });
        return { self, timers, calls };
    };
    // 一张卡的线路(集名照实抓的表,地址假的);「昨晚」= 一半线路还没有 12-19 / 12-20 的集
    const mkSrc = (lines) => lines.map(l => ({ site_key: l.id, site_name: l.id.toUpperCase(), vod_id: '1', vod_year: l.year, latency: l.id === 'dyttzy' ? 100 : 200, _testType: 'direct',
        vod_play_url: l.names.map((n, i) => n + '$https://v.example/' + l.id + '/' + i + '.m3u8').join('#') }));
    const behind = ['ffzy', 'rycj', 'bdzy', 'maotaizy', 'lovedan', 'czzy', 'jjzy', 'bfzy', '1080zyk', 'yzzy'];
    const nightLines = () => card('xr3', (site, n) => behind.includes(site) && /2026121[9]|2026122/.test(n));
    const night = () => mkSrc(nightLines());
    const newSet = st(run(nightLines()));
    const keysOf = a => a.map(s => s.site_key);
    const ON = () => ({ nav: NAV, t0: Date.now(), done: false });

    // ── 候选 _newestPool
    {
        const { self } = mkSelf();
        let srcs = night();
        self.currentGroup = { name: '喜人奇妙夜第三季', sources: srcs };
        ok(self._newestPool(srcs) === srcs, '不是从收藏 / 日历进来、深链也没指定集:候选原样');
        self._newestNav = ON();
        const want = keysOf(srcs).filter(k => newSet[k] === 'new');
        eq(keysOf(self._newestPool(srcs)), want, '要最新一集:落后的 10 条和只有花絮的芒果先不挑,只在有 12-19下 的线路里挑');
        const kz = { site_key: 'kz_a', site_name: 'KZ', vod_id: '9', latency: 300, _testType: 'kz', vod_play_url: '' };
        srcs.push(kz);
        ok(self._newestPool(srcs).includes(kz), '没比过的(番剧源测完才有选集)照旧留着');
        srcs.forEach(s => { if (newSet[s.site_key] === 'new') { s.latency = '...'; } });
        eq(keysOf(self._newestPool(srcs)).filter(k => k !== 'kz_a'), want, '有最新一集的还在测:照样先不挑落后的(等它们测出来)');
        srcs.forEach(s => { if (newSet[s.site_key] === 'new') { s.latency = 300; s._testType = 'server'; } });
        ok(self._newestPool(srcs) === srcs, '有最新一集的线路本机都测不通(只有服务器能通):不挡,全体照旧挑');
        srcs.forEach(s => { if (newSet[s.site_key] === 'new') { s._testType = 'direct'; s.lock = 'hd'; } });
        self.dgAnon = true;
        ok(self._newestPool(srcs) === srcs, '没登录,有最新一集的全是锁着的:不挡');
        self.dgAnon = false;
        srcs.forEach(s => { delete s.lock; if (newSet[s.site_key] === 'new') s.latency = 9999; });
        const p = keysOf(self._newestPool(srcs));
        ok(p.includes('ffzy') && p.includes('bfzy') && !p.includes('mgzy'), '有最新一集的全不通:在能用的里重新比(12-18 的那几条就是最新),芒果照旧不挑', p);
        // 深链指定了集(分享 / 收藏的更新提醒 ?play=&ep=):没有那一集的线路不挑
        srcs = night();
        self.currentGroup = { name: '喜人奇妙夜第三季', sources: srcs };
        self._newestNav = null;
        self._deepLinkTargetEp = '20261219下';
        eq(keysOf(self._newestPool(srcs)), want, '深链指定 20261219下:只在有这一集的线路里挑(以前挑到没有的就回退第一集)');
        self._deepLinkTargetEp = '20271231上';
        ok(self._newestPool(srcs) === srcs, '指定的那一集哪条都没有:不挡');
    }

    // ── 起播后复查 _newestCheck(继续观看的旧快照:刷新集数 / 补齐线路回来才看清在播那条落后)
    const mkCheck = (o = {}) => {
        const srcs = o.srcs || night();
        const cs = srcs.find(s => s.site_key === (o.cur || 'ffzy'));
        const eps = cs.vod_play_url.split('#').map(e => { const i = e.indexOf('$'); return { name: e.slice(0, i), url: e.slice(i + 1) }; });
        const ep = eps.find(e => e.name === (o.ep || '第20261218期'));
        const t = mkSelf({ dp: o.dp, self: Object.assign({ currentGroup: { name: '喜人奇妙夜第三季', sources: srcs }, currentSource: cs, currentUrl: ep.url, episodeList: eps,
            availableSources: srcs.filter(s => typeof s.latency === 'number' && s.latency < 9000), _newestNav: ON() }, o.self || {}) });
        return Object.assign(t, { srcs, cs, eps });
    };
    {
        const t = mkCheck();
        t.self._newestCheck();
        eq(t.calls, ['save', 'switch:dyttzy'], '在播的非凡只到 12-18:换到有最新一集、也有这一集的线路里最好的那条');
        eq(t.self._stallResume, { nav: NAV, ep: '第20261218期', one: false, t: 95, c: 90, s: 'ffzy' }, '接着原位置放(和卡顿换线同一条恢复路)');
        ok(/只更新到12-18，换到有12-19下的「DYTTZY」/.test(t.self.autoRetryMessage), '提示里说为什么换', t.self.autoRetryMessage);
        t.calls.length = 0;
        t.self._newestCheck();
        ok(t.self._newestNav.done && !t.calls.length, '只换一次');
    }
    {
        const t = mkCheck();
        t.cs._epOld = true;
        t.self._newestCheck();
        ok(!t.calls.length && !t.self._newestNav.done, '在播那条还是旧快照(刷新集数还没回来):先不判');
        t.cs._epOld = false; t.self.srcFilling = true;
        t.self._newestCheck();
        ok(!t.calls.length && !t.self._newestNav.done, '补齐线路还在搜:等它搜完,看全了再挑');
        t.self.srcFilling = false;
        t.self._newestCheck();
        eq(t.calls, ['save', 'switch:dyttzy'], '都齐了:换');
    }
    {
        // 在播那条还没放起来(进度记忆还没接上):先等,换过去才接得上看到哪(两条线路集名写法不同,按集名存的进度对不上)
        const video = { currentTime: 0 };
        const t = mkCheck({ dp: { video } });
        t.self._newestCheck();
        ok(!t.calls.length && !t.self._newestNav.done, '还没放起来:先不换');
        video.currentTime = 1830;
        t.self._newestCheck();
        eq([t.calls, t.self._stallResume && t.self._stallResume.t], [['save', 'switch:dyttzy'], 1830], '放起来了(接上了 30:30):换过去接着 30:30 放');
        const t2 = mkCheck({ dp: { video: { currentTime: 0 } } });
        t2.self._newestNav.t0 = Date.now() - 13000;
        t2.self._newestCheck();
        eq([t2.calls, t2.self._stallResume], [['save', 'switch:dyttzy'], null], '打开 12 秒还没放起来:不等了,照换(新线路按进度记忆接)');
    }
    {
        const t = mkCheck({ self: { srcFilling: true } });
        t.self._newestCheck();   // 记下在放的是哪一集
        t.self.currentUrl = t.eps.find(e => e.name !== '第20261218期').url;
        t.self.srcFilling = false;
        t.self._newestCheck();
        ok(!t.calls.length && t.self._newestNav.done, '用户自己换了集:不替他换线路');
        const t2 = mkCheck({ self: { _manualPickNav: NAV } });
        t2.self._newestCheck();
        ok(!t2.calls.length && t2.self._newestNav.done, '用户手动选过线路(点线路 / 点虚线框的新集):不换');
        const t3 = mkCheck();
        t3.self._newestNav.t0 = Date.now() - 31000;
        t3.self._newestCheck();
        ok(!t3.calls.length && t3.self._newestNav.done, '打开 30 秒以后才看清:不换(用户早看进去了,虚线框那几集照样能点)');
        const t4 = mkCheck({ cur: 'dyttzy', ep: '20261219下' });
        t4.self._newestCheck();
        ok(!t4.calls.length && !t4.self._newestNav.done, '在播那条就有最新一集:不换(补齐进来更新的线路还会再比)');
        const t5 = mkCheck({ self: { _isCasting: () => true } });
        t5.self._newestCheck();
        ok(!t5.calls.length && !t5.self._newestNav.done, '投屏中:不换');
        const t6 = mkCheck();
        t6.srcs.forEach(s => { if (newSet[s.site_key] === 'new') s._testType = 'server'; });
        t6.self._newestCheck();
        ok(!t6.calls.length && !t6.self._newestNav.done, '有最新一集的线路本机都测不通:不换');
    }
    {
        // 「刷新线路」换掉了整个线路列表:在播的是旧对象,按同站同编号认
        const t = mkCheck();
        const fresh = Object.assign({}, t.cs);
        t.self.currentGroup.sources = t.srcs.map(s => s === t.cs ? fresh : s);
        t.self.availableSources = t.self.currentGroup.sources.slice();
        t.self._newestCheck();
        eq(t.calls, ['save', 'switch:dyttzy'], '「刷新线路」换了线路列表(在播的是旧对象):照样认出它落后');
        // 在放的这一集别的线路没有(番外):不换
        const mk = (id, names, lat) => ({ site_key: id, site_name: id, vod_id: '1', vod_year: '2026', latency: lat || 200, _testType: 'direct', vod_play_url: names.map((n, i) => n + '$https://v/' + id + '/' + i).join('#') });
        const four = ['第1集', '第2集', '第3集', '第4集'];
        const srcs = [mk('a', ['第1集', '第2集', '第3集', '番外']), mk('b', four), mk('c', four, 150)];
        const t2 = mkCheck({ srcs, cur: 'a', ep: '番外' });
        t2.self._newestCheck();
        ok(!t2.calls.length, '在放的这一集(番外)别的线路没有:不换');
        const t3 = mkCheck({ srcs: [mk('a', ['第1集', '第2集', '第3集', '番外']), mk('b', four), mk('c', four, 150)], cur: 'a', ep: '第3集' });
        t3.self._newestCheck();
        eq(t3.calls, ['save', 'switch:c'], '第3集别的线路有:换到有第4集的里最好的那条');
    }

    // ── 这次打开要不要最新一集 _newestBegin(openFavorite / calOpen 记下,打开同名那部时用掉)
    {
        const t = mkSelf();
        t.self._newestWant = { name: '喜人奇妙夜 第三季', at: Date.now() };
        t.self._newestBegin({ name: '喜人奇妙夜第三季', sources: [] });
        ok(t.self._newestNav && t.self._newestNav.nav === NAV && t.self._newestWant === null, '同一部(片名写法不同也算):这次打开要最新一集,记下的用掉');
        ok(t.timers.length === 1 && t.timers[0][1] === 800, '起播后每 0.8 秒复查');
        ok(t.self._newestOn(), '_newestOn');
        const t2 = mkSelf();
        t2.self._newestWant = { name: '繁花', at: Date.now() };
        t2.self._newestNav = ON();
        t2.self._newestBegin({ name: '狂飙', sources: [] });
        ok(t2.self._newestNav === null && t2.self._newestWant && !t2.timers.length, '打开的是别的剧:不算,上一部的也清掉;记下的留着');
        const t3 = mkSelf();
        t3.self._newestWant = { name: '繁花', at: Date.now() - 11 * 60000 };
        t3.self._newestBegin({ name: '繁花', sources: [] });
        ok(t3.self._newestNav === null, '10 分钟前点的:不算');
        const t4 = mkSelf();
        t4.self._newestWant = { name: '繁花', at: Date.now() };
        t4.self._newestBegin({ name: '繁花', sources: [], _offlineCtx: true });
        ok(t4.self._newestNav === null, '离线缓存:不算');
    }

    // ── 入口和接线
    {
        const tpl = HTML.slice(HTML.indexOf('<div id="app"'), HTML.indexOf('<script', HTML.indexOf('<div id="app"')));
        eq((tpl.match(/v-for="it in cal(?:Items|More\.items)"[^>]*@click="calOpen\(it\)"/g) || []).length, 3, '追剧日历三处(首页一排 / 展开 / 杂志风)点了走 calOpen');
        ok(!/v-for="it in cal(?:Items|More\.items)"[^>]*@click="autoSearch/.test(tpl), '日历里不再直接 autoSearch');
        const t = mkSelf();
        t.self.calOpen({ title: '喜人奇妙夜第三季' });
        ok(t.self._newestWant && t.self._newestWant.name === '喜人奇妙夜第三季' && t.calls.join() === 'search:喜人奇妙夜第三季', 'calOpen:记下这部、照旧按片名搜');
        const t2 = mkSelf({ self: { watchHistory: [{ name: '繁花', groupData: { sources: [] } }] } });
        t2.self.openFavorite({ data: { name: '繁花' } });
        ok(t2.self._newestWant && t2.self._newestWant.name === '繁花' && t2.calls.join() === 'hist:繁花', '点收藏(看过):记下这部、接着上次看');
        const t3 = mkSelf();
        t3.self.openFavorite({ data: { name: '狂飙' } });
        ok(t3.self._newestWant && t3.self._newestWant.name === '狂飙' && t3.calls.join() === 'byName:狂飙', '点收藏(没看过):记下这部、按片名打开');
        const od = /\n {16}async openDetail\(group\) \{([\s\S]*?)\n {16}\},\n/.exec(HTML)[1];
        ok(/_navSeq\+\+;\s*\n\s*const _openSeq = _navSeq;\s*\n\s*try \{ this\._newestBegin\(group\); \} catch \(e\) \{ \}/.test(od), 'openDetail:换了导航令牌就认这次要不要最新一集');
        // v2board-integration 有国内会员自动选腾讯4K(tryFyAuto)那一处;main(开源版)没有福盈线路
        const fy = /const tryFyAuto = /.test(od);
        eq((od.match(/this\._newestPool\(/g) || []).length, fy ? 6 : 5, 'openDetail 挑线路的各处都先过 _newestPool(视频测速闸' + (fy ? ' / 腾讯4K' : '') + ' / 提前起播与上次手选 / 3s / 6.5s / 测速完成)');
        ok(/const r = this\._earlyPick\(pool,/.test(od) && /const ps = pool\.find\(/.test(od), '提前起播和上次手选的线路用同一份候选');
        const pfh = /\n {16}async playFromHistory\(item\) \{([\s\S]*?)\n {16}\},\n/.exec(HTML)[1];
        ok(/this\.rawList = sourcesWithKey;[\s\S]{0,200}this\._newestBegin\(this\.currentGroup\)/.test(pfh), '继续观看(从收藏点进来):恢复快照后认这次要不要最新一集');
    }
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
