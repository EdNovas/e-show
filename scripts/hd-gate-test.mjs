#!/usr/bin/env node
// 开放访问(OPEN_ACCESS)没登录:2K / 4K 线路是会员福利,只能看 1080P 及以下(站长:「2k及以上的资源站也可以添加这个会员限制，只能看标清 1080p的」)。
//   node scripts/hd-gate-test.mjs   (离线、零网络)
//  ① 网页版选源:从 public/index.html 原样抽出方法装进桩对象 —— srcHdLocked / _srcHdPrune / _pickPreferred / _autoPick / _earlyPick /
//     _failoverNext / pickSourceManual / _hdGuardTick(经 _srcResSniffPlay)/ _hdMasterChild;登录用户 / 关闭模式一切照旧
//  ② dgHdCap:多码率主清单封到 ≤1080P(假 hls 实例收 MANIFEST_PARSED / LEVEL_SWITCHING)
//  ③ 接线(静态):唯一的 hls 创建处与短剧竖屏刷在 loadSource 前挂;线路角标;文案表;网页 TV 模式切换线路;下一集预载
//  ④ 电视版:vm 里装真的 core.js + api.js + play.js —— api.hdLocked / bestLine / hdPrune、play.js hdCapLevel / hdLast;详情页 / 播放器 / 登录提示接线
// 改上面任何一处后必跑(同时跑 source-list-test / src-len-test / tv-api-test / tv-play-test)。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const TVF = (f) => fs.readFileSync(path.join(ROOT, 'public/tv', f), 'utf8');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 500))); } };
const eq = (a, b, msg) => ok(a === b, msg, a === b ? undefined : { got: a, want: b });

// ---------- 从 index.html 抽原文(同 source-list-test) ----------
function matchBrace(src, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < src.length; i++) {
        const c = src[i], n = src[i + 1];
        if (c === '/' && n === '/') { i = src.indexOf('\n', i); continue; }
        if (c === '/' && n === '*') { i = src.indexOf('*/', i) + 1; continue; }
        if (c === '"' || c === "'" || c === '`') { for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++; continue; }
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) return i; }
    }
    throw new Error('unbalanced');
}
function extractMember(name) {
    const re = new RegExp('\\n\\s+(?:async\\s+)?' + name.replace(/\$/g, '\\$') + '\\(([^)]*)\\)\\s*\\{');
    const m = re.exec(HTML);
    if (!m) throw new Error('member not found: ' + name);
    const open = m.index + m[0].length - 1;
    return { params: m[1], body: HTML.slice(open, matchBrace(HTML, open) + 1) };
}
const cStart = HTML.indexOf('const SRC_TIER_RANK = {'), cEnd = HTML.indexOf('const EARLY_SETTLE_MS = 1200;');
const consts = HTML.slice(cStart, cEnd + 'const EARLY_SETTLE_MS = 1200;'.length);
const methods = ['srcProfile', '_srcFilterOn', '_srcClipOn', '_clipNativeBadMap', '_clipNativeBad', '_clipNativeSet', '_srcUnreach', '_srcRegion', '_srcGeoOut', '_netCN', '_netAsk', '_kzWorkerOk', 'srcGroupOf', '_srcAdBad', 'srcTierRank', '_srcResRankOf', 'srcResRank', 'srcResLabel', 'srcTierLabel', 'srcTitle', '_resTagOf', '_srcResMemo', '_srcRealRes', '_srcResLieLow', '_srcResOf', '_srcSetRes', '_srcNoteRes',
    '_srcReachClass', 'srcLazy', '_pickPreferred', '_segSp', '_segRaw', '_segFull', '_srcBetter', '_autoPick', '_autoPickIn', '_earlyPick', '_srcLogTag', '_failoverNext', '_isKzSource', '_srcLenId', '_srcLenPub', '_srcLenDem', 'srcLongSec', 'srcLenNote',
    'srcHdLocked', 'srcSiteLocked', '_isFyLine', '_isFy4k', '_srcHdPrune', '_hdGuardTick', '_hdMasterChild', 'pickSourceManual', '_prefSiteSet', '_srcResSniffPlay'];
const computed = ['playableSources', 'sourceGroups', 'availableSources', 'fastSources', 'slowSources'];
let objSrc = '{\n';
methods.forEach(n => { const m = extractMember(n); objSrc += '  ' + n + '(' + m.params + ') ' + m.body + ',\n'; });
computed.forEach(n => { const m = extractMember(n); objSrc += '  get ' + n + '() ' + m.body + ',\n'; });
objSrc += '}';
const factory = new Function('stubs', 'window', 'localStorage', 'location', 'dp', 'console', consts + '\nlet _navSeq = 1;\nconst vm = Object.assign(' + objSrc + ', stubs);\n' +
    'return { vm, setNav(v) { _navSeq = v; } };');
const quiet = { log() { }, warn() { }, error() { } };

function mk(o) {
    o = o || {};
    const ls = o.ls || {};
    const noEp = o.noEp || {};
    const calls = { login: [], sw: [], paused: 0 };
    const dp = o.dp || { video: null, plugins: {} };
    dp.pause = () => { calls.paused++; };
    const r = factory({
        siteProfiles: o.profiles || {},
        corsProxyUrl: 'https://w.example',
        currentGroup: { sources: o.sources || [] },
        _adProxyBad: () => false,
        _sourceHasEpisode: (s, ep) => ((ep && noEp[s.site_key]) ? false : null),
        _srcHevcOk: () => true,
        dgAnon: o.anon !== false,
        anonSites: o.anonSites || null,
        srcRev: 0, currentSource: o.cur || null, currentUrl: o.url || '', episodeList: o.eps || [],
        isAutoRetrying: false, loadingDetail: false, _liveActive: false, _isCasting: () => false, daily: { on: false, blocked: false },
        _dgNeedLogin(k) { calls.login.push(k); return true; }, _lineTip() { },
        switchSource(s) { calls.sw.push(s.site_key); this.currentSource = s; },
    }, { AdFilter: { isEnabled: () => true }, Hls: { isSupported: () => true }, AdClipCore: { probeTs() { } }, adClipSkip: {} },
        { getItem: k => (k in ls ? ls[k] : null), setItem(k, v) { ls[k] = v; }, removeItem(k) { delete ls[k]; } }, { hostname: 'localhost' }, dp, quiet);
    return Object.assign(r, { calls, dp, ls });
}
// 合成线路:档案(tier + res)写在 site_profile 上
const S = (key, testType, latency, tier, res, extra) => Object.assign({
    site_key: key, site_name: key, vod_id: 1, latency: latency, _testType: testType,
    site_profile: { tier: tier || 'ads', res: res || '', geo: 0, note: '', codec: '' }
}, extra || {});

console.log('① 网页版:会员闸门 / 选源 / 换源');
{
    const { vm } = mk();
    ok(vm.srcHdLocked(S('a', 'direct', 300, 'clean', '4k')) && vm.srcHdLocked(S('b', 'direct', 300, 'clean', '2k')), '没登录:档案 4K / 2K → 会员');
    ok(!vm.srcHdLocked(S('a', 'direct', 300, 'clean', '1080p')) && !vm.srcHdLocked(S('b', 'direct', 300, 'clean', '')), '1080P / 没写分辨率 → 不拦');
    const real = S('r', 'direct', 300, 'clean', '4k', { vod_id: 9 });
    vm._srcSetRes(real, 1920, 1080, 'm3u8');
    ok(!vm.srcHdLocked(real), '档案写 4K、主清单实测 1920×1080 → 不拦(实测优先)');
    const real2 = S('r2', 'direct', 300, 'clean', '', { vod_id: 9 });
    vm._srcSetRes(real2, 2560, 1440, 'play');
    ok(vm.srcHdLocked(real2), '档案没写、实测 2560×1440 → 会员');
    const { vm: vmIn } = mk({ anon: false });
    ok(!vmIn.srcHdLocked(S('a', 'direct', 300, 'clean', '4k')), '登录用户 / 关闭模式(dgAnon=false):4K 不拦');
}
{
    // 👀 没登录能点的只有 anon_sites 里的站:别的站 1080P 也挂「会员」,点了出登录(line),不换线
    const { vm, calls } = mk({ anonSites: ['a'] });
    ok(!vm.srcHdLocked(S('a', 'direct', 300, 'clean', '1080p')) && vm.srcHdLocked(S('b', 'direct', 300, 'clean', '1080p')), '没登录:能点的站不拦,别的站 1080P 也锁');
    ok(vm.srcSiteLocked(S('kz_fy4k', 'kz', 300, 'clean', '4k')) && vm.srcHdLocked(S('a', 'direct', 300, 'clean', '4k')), '福盈 4K 线路锁;能点的站 4K 照样按 2K/4K 锁');
    vm.pickSourceManual(S('b', 'direct', 300, 'clean', '1080p'));
    ok(calls.login[0] === 'line' && !calls.sw.length, '点了站点锁着的线路 → 出登录(line),不换线');
    vm.pickSourceManual(S('a', 'direct', 300, 'clean', '4k'));
    ok(calls.login[1] === 'hd', '点了能点的站的 4K → 还是 2K/4K 那句(hd)');
    const { vm: vmIn } = mk({ anon: false, anonSites: ['a'] });
    ok(!vmIn.srcHdLocked(S('b', 'direct', 300, 'clean', '1080p')), '登录了:站点不锁');
    const { vm: vmOld } = mk({});
    ok(!vmOld.srcHdLocked(S('b', 'direct', 300, 'clean', '1080p')), '老服务器没给 anon_sites:站点不锁(和以前一样)');
    // 2026-12-08:标清 / 720P 哪个站都免费;别的站 1080P、不知道分辨率的锁;福盈线路不管分辨率都锁
    ok(!vm.srcHdLocked(S('b', 'direct', 300, 'clean', 'sd')) && !vm.srcHdLocked(S('b', 'direct', 300, 'clean', '720p')), '别的站的标清 / 720P → 不锁');
    ok(vm.srcHdLocked(S('b', 'direct', 300, 'clean', '')), '别的站、不知道分辨率 → 锁(照站点算)');
    ok(vm.srcSiteLocked(S('kz_fyrr', 'kz', 300, 'clean', '720p')), '福盈线路就算 720P 也锁(按次扣解析额度)');
    const lo = S('b', 'direct', 300, 'clean', '1080p', { vod_id: 7 });
    vm._srcSetRes(lo, 1280, 720, 'play');
    ok(!vm.srcHdLocked(lo), '档案写 1080P、实测 1280×720 → 不锁(实测优先)');
    const calls2 = mk({ anonSites: ['a'] });
    calls2.vm.pickSourceManual(S('b', 'direct', 300, 'clean', '720p'));
    ok(!calls2.calls.login.length && calls2.calls.sw[0] === 'b', '点别的站的 720P → 直接换过去,不出登录');
}
{
    // _autoPick
    const hd = () => S('u4k', 'direct', 100, 'clean', '4k'), sd = () => S('p1080', 'direct', 500, 'ads', '1080p');
    eq(mk().vm._autoPick([hd(), sd()], 2).site_key, 'p1080', '没登录:4K 无广告 100ms vs 1080P 有水印 500ms → 1080P');
    eq(mk({ anon: false }).vm._autoPick([hd(), sd()], 2).site_key, 'u4k', '登录用户:照旧 → 4K 无广告');
    eq(mk().vm._autoPick([hd(), S('u2k', 'direct', 200, 'clean', '2k')], 2).site_key, 'u4k', '没登录、只有 2K/4K → 照播(不拒播)');
    eq(mk().vm._autoPick([hd(), S('px', 'proxy', 400, 'ads', '1080p')], 2).site_key, 'px', '4K 直连 + 1080P 代理 → 代理 1080P(代理用户端能播)');
    eq(mk().vm._autoPick([hd(), S('sv', 'server', 400, 'clean', '1080p')], 2).site_key, 'u4k', '4K 直连 + 1080P 只有服务器测得通 → 不剔(后者多半播不了)');
    eq(mk().vm._autoPick([S('h1', 'proxy', 100, 'clean', '4k'), S('sv', 'server', 400, 'clean', '1080p')], 2).site_key, 'h1', '4K 代理 + 1080P 服务器档 → 4K 代理');
    eq(mk().vm._autoPick([S('h2', 'server', 100, 'clean', '4k'), S('sv', 'server', 400, 'ads', '720p')], 2).site_key, 'sv', '都在服务器档 → 720P');
    eq(mk().vm._autoPick([hd(), S('sv', 'server', 400, 'clean', '1080p')], 1).site_key, 'u4k', '3s 定时器(maxClass=1)看不到服务器档 → 4K');
    eq(mk().vm._autoPick([hd(), S('dead', 'direct', 9999, 'clean', '1080p')], 3).site_key, 'u4k', '1080P 线路测不通 → 4K 照播');
    eq(mk().vm._autoPick([S('a', 'direct', '...', 'clean', '1080p'), hd()], 2).site_key, 'u4k', '_autoPick 不等还在测的(防死锁):只剩 4K 测完 → 4K');
    eq(mk().vm._autoPick([], 2), null, '空列表 → null');
    // _pickPreferred 档内兜底
    eq(mk().vm._pickPreferred([hd(), sd()]).site_key, 'p1080', '_pickPreferred 档内:没登录挑 1080P');
    eq(mk({ anon: false }).vm._pickPreferred([hd(), sd()]).site_key, 'u4k', '_pickPreferred 登录用户照旧');
}
{
    // _earlyPick
    const hd = S('u4k', 'direct', 100, 'clean', '4k');
    eq(mk().vm._earlyPick([hd, S('p', 'direct', '...', 'ads', '1080p')], 50, 600, 2), null, '没登录:4K 无广告快线 + 1080P 还在测 → 先等');
    const rIn = mk({ anon: false }).vm._earlyPick([hd, S('p', 'direct', '...', 'ads', '1080p')], 50, 600, 2);
    eq(rIn && rIn.src.site_key, 'u4k', '登录用户:照旧立即选 4K 无广告快线');
    const r2 = mk().vm._earlyPick([hd, S('s1', 'direct', 200, 'ads', '1080p'), S('s2', 'direct', 300, 'ads', '720p')], 10, 600, 2);
    eq(r2 && r2.src.site_key, 's1', '没登录:2 条 ≤1080P 直连快线 → 在它们里挑');
    const r3 = mk().vm._earlyPick([hd], 10, 600, 2);
    eq(r3 && r3.src.site_key, 'u4k', '没登录、只有 4K → 照选');
    const r4 = mk().vm._earlyPick([hd, S('dead', 'direct', 9999, 'clean', '1080p')], 10, 600, 2);
    eq(r4 && r4.src.site_key, 'u4k', '没登录、1080P 测不通 → 4K');
    const r5 = mk().vm._earlyPick([hd, S('px', 'proxy', 300, 'clean', '1080p')], 10, 600, 2);
    eq(r5 && r5.src.site_key, 'px', '没登录:4K 直连 + 1080P 无广告代理快线 → 代理 1080P');
}
{
    // _failoverNext
    const f = S('f', 'direct', 300, 'ads', '1080p'), h1 = S('h1', 'direct', 300, 'clean', '4k'), s2 = S('s2', 'direct', 300, 'ads', '720p');
    eq(mk().vm._failoverNext([f, h1, s2], f, '第1集').site_key, 's2', '没登录换源:跳过 4K 先试 720P');
    eq(mk({ anon: false }).vm._failoverNext([f, h1, s2], f, '第1集').site_key, 'h1', '登录用户:照顺序');
    eq(mk().vm._failoverNext([f, h1], f, '第1集').site_key, 'h1', '只剩 4K → 4K(不拦唯一能播的)');
    eq(mk({ noEp: { s2: true } }).vm._failoverNext([f, h1, s2], f, '第1集').site_key, 'h1', '720P 没有这一集 → 有这一集的 4K');
}
{
    // pickSourceManual
    const e = mk();
    e.vm.pickSourceManual(S('h', 'direct', 300, 'clean', '4k'));
    ok(e.calls.login.join() === 'hd' && !e.calls.sw.length, '没登录点 4K 线路 → 出 hd 登录提示,不换线', e.calls);
    e.vm.pickSourceManual(S('s', 'direct', 300, 'clean', '1080p'));
    ok(e.calls.sw.join() === 's', '没登录点 1080P 线路 → 照常换线', e.calls);
    const e2 = mk({ anon: false });
    e2.vm.pickSourceManual(S('h', 'direct', 300, 'clean', '4k'));
    ok(e2.calls.sw.join() === 'h' && !e2.calls.login.length, '登录用户点 4K → 照常换线', e2.calls);
}
{
    // _hdGuardTick(经 _srcResSniffPlay,每个 timeupdate 调)
    const URL = 'https://a.example/v/1.m3u8';
    const vid = (w, h, o) => Object.assign({ videoWidth: w, videoHeight: h, readyState: 4, currentTime: 5, currentSrc: 'blob:https://x/1', src: 'blob:https://x/1' }, o || {});
    const setup = (o) => {
        o = o || {};
        const cur = S('cur', 'direct', 300, o.curTier || 'clean', '', { vod_id: 5 });
        const alt = o.alt === null ? null : (o.alt || S('alt', 'direct', 400, 'ads', '1080p', { vod_id: 6 }));
        const sources = [cur].concat(alt ? [alt] : []).concat(o.more || []);
        const dp = { video: o.video || vid(3840, 2160), plugins: o.plugins || { hls: { url: o.hlsUrl || URL } } };
        const e = mk(Object.assign({ sources, cur, url: URL, eps: [{ name: '第1集', url: URL }], dp }, o.mk || {}));
        return Object.assign(e, { cur, alt });
    };
    let e = setup();
    e.vm._srcResSniffPlay();
    ok(e.calls.sw.join() === 'alt' && e.calls.paused === 1 && e.calls.login.join() === 'hd', '没登录播到 3840×2160 → 暂停 + hd 提示 + 换到 1080P 线路', e.calls);
    ok(e.vm.srcResLabel(e.cur) === '4K' && e.vm.srcHdLocked(e.cur), '分辨率按画面记下(列表马上标 4K + 会员)');
    ok(JSON.parse(e.ls.donggua_src_res)['cur|5'].from === 'play', '记在 donggua_src_res(from:play,和补测同一份)');
    e.vm.currentSource = e.cur;
    e.vm._srcResSniffPlay();
    ok(e.calls.sw.length === 1, '同一条线路同一集只判一次');
    e = setup({ alt: null });
    e.vm._srcResSniffPlay();
    ok(!e.calls.sw.length && !e.calls.paused && !e.calls.login.length && e.vm.srcResLabel(e.cur) === '4K', '没有别的 ≤1080P 线路 → 不暂停不提示,接着播(分辨率照记)', e.calls);
    e = setup({ hlsUrl: 'https://other.example/2.m3u8' });
    e.vm._srcResSniffPlay();
    ok(!e.calls.sw.length && !e.vm._srcRealRes(e.cur), '画面还是别的地址的(换源途中)→ 不判、不记');
    e = setup({ hlsUrl: 'https://w.example/?nofilter=1&url=' + encodeURIComponent(URL) });
    e.vm._srcResSniffPlay();
    ok(e.calls.sw.join() === 'alt', '走代理(地址里编码着 currentUrl)→ 照判');
    e = setup({ plugins: {}, video: vid(2560, 1440, { currentSrc: URL, src: URL }) });
    e.vm._srcResSniffPlay();
    ok(e.calls.sw.join() === 'alt' && e.vm.srcResLabel(e.cur) === '2K', '浏览器原生 HLS(没有 hls 实例,video 地址就是 currentUrl)2560×1440 → 换线');
    e = setup({ video: vid(1920, 1080) });
    e.vm._srcResSniffPlay();
    ok(!e.calls.sw.length && !e.calls.login.length, '1920×1080 → 不动');
    e = setup({ video: vid(3840, 2160, { readyState: 1 }) });
    e.vm._srcResSniffPlay();
    ok(!e.calls.sw.length, '画面还没就绪(readyState<2)→ 不判');
    e = setup({ mk: { anon: false } });
    e.vm._srcResSniffPlay();
    ok(!e.calls.sw.length && !e.calls.login.length && !e.calls.paused, '登录用户 → 什么都不做');
    e = setup({ alt: S('sv', 'server', 400, 'ads', '1080p', { vod_id: 6 }) });
    e.vm._srcResSniffPlay();
    ok(!e.calls.sw.length, '当前是直连线路、≤1080P 的只有服务器测得通 → 不换(换过去多半播不了)');
    e = setup({ mk: { noEp: { alt: true } } });
    e.vm._srcResSniffPlay();
    ok(!e.calls.sw.length, '≤1080P 线路没有这一集 → 不换');
    e = setup({ alt: S('alt', 'direct', 400, 'ads', '4k', { vod_id: 6 }) });
    e.vm._srcResSniffPlay();
    ok(!e.calls.sw.length, '别的线路也是 4K → 不换');
    // 同一部剧里第二次换线不再弹提示
    e = setup({ more: [S('alt2', 'direct', 500, 'ads', '720p', { vod_id: 7 })] });
    e.vm._srcResSniffPlay();
    e.dp.plugins.hls.url = URL;
    e.vm.currentSource = e.alt;   // 假设 alt 播出来也是 4K(档案没写准)
    e.alt.site_profile.res = '';
    e.vm._srcResSniffPlay();
    ok(e.calls.sw.join() === 'alt,alt2' && e.calls.login.length === 1, '再换一次 → 换到 720P,提示每部剧只出一次', e.calls);
}
{
    // _hdMasterChild(下一集预载)
    const { vm } = mk();
    const M = (rows) => '#EXTM3U\n' + rows.map(r => '#EXT-X-STREAM-INF:' + r[0] + '\n' + r[1]).join('\n') + '\n';
    eq(vm._hdMasterChild(M([['BANDWIDTH=20000000,RESOLUTION=3840x2160', '2160/i.m3u8'], ['BANDWIDTH=2000000,RESOLUTION=1280x720', '720/i.m3u8'], ['BANDWIDTH=5000000,RESOLUTION=1920x1080', '1080/i.m3u8']])), '1080/i.m3u8', '第一档 4K → ≤1080P 里码率最高的 1080P');
    eq(vm._hdMasterChild(M([['BANDWIDTH=2000000,RESOLUTION=1280x720', '720/i.m3u8'], ['BANDWIDTH=20000000,RESOLUTION=3840x2160', '2160/i.m3u8']])), '720/i.m3u8', '第一档 ≤1080P → 就用它(hls.js 也从它起播)');
    eq(vm._hdMasterChild(M([['BANDWIDTH=20000000,RESOLUTION=3840x2160', 'a.m3u8'], ['BANDWIDTH=9000000,RESOLUTION=2560x1440', 'b.m3u8']])), '', '全是 2K/4K → 空(照旧取第一档)');
    eq(vm._hdMasterChild(M([['BANDWIDTH=20000000,RESOLUTION=3840x2160', 'a.m3u8'], ['AVERAGE-BANDWIDTH=90000000,BANDWIDTH=1000000,RESOLUTION=1280x720', 'b.m3u8'], ['BANDWIDTH=3000000,RESOLUTION=1920x1080', 'c.m3u8']])), 'c.m3u8', 'AVERAGE-BANDWIDTH 不当 BANDWIDTH');
    eq(vm._hdMasterChild(M([['BANDWIDTH=1', 'x.m3u8']])), 'x.m3u8', '没写 RESOLUTION → 算 ≤1080P');
    eq(vm._hdMasterChild('#EXTM3U\n#EXTINF:6,\na.ts\n'), '', '媒体清单 → 空');
}

console.log('② dgHdCap:多码率封到 ≤1080P');
{
    const a = HTML.indexOf('window.dgHdCap = function'), b = HTML.indexOf('window._dgHlsCustomType = function');
    ok(a > 0 && b > a, 'dgHdCap 定义在 _dgHlsCustomType 之前');
    const code = HTML.slice(a, b);
    const EV = { MANIFEST_PARSED: 'mp', LEVEL_SWITCHING: 'ls' };
    const timers = [];
    const run = (anon, levels, startLevel, o) => {
        o = o || {};
        const win = { Hls: { Events: EV }, vueApp: { dgAnon: anon, _resTagOf: mk().vm._resTagOf } };
        new Function('window', 'Hls', 'setTimeout', 'console', code)(win, win.Hls, (f) => timers.push(f), quiet);
        const hs = {
            ls: {}, levels, autoLevelCapping: -1, _start: startLevel, loadLevel: o.loadLevel == null ? 0 : o.loadLevel, setNext: [],
            get startLevel() { return this._start; }, set startLevel(v) { this._start = v; },
            set nextLoadLevel(v) { this.setNext.push(v); this.loadLevel = v; },
            on(e, f) { (this.ls[e] = this.ls[e] || []).push(f); }, fire(e, d) { (this.ls[e] || []).forEach(f => f(e, d)); }
        };
        win.dgHdCap(hs);
        if (o.twice) win.dgHdCap(hs);
        hs.fire(EV.MANIFEST_PARSED, { levels });
        return hs;
    };
    const L = (w, h) => ({ width: w, height: h });
    const four = [L(854, 480), L(1280, 720), L(1920, 1080), L(3840, 2160)];
    let h = run(true, four, 3);
    ok(h.autoLevelCapping === 2 && h.startLevel === 2, '480/720/1080/4K,清单第一档是 4K → 封到第 3 档(1080P),起播也压到 1080P', { cap: h.autoLevelCapping, start: h.startLevel });
    h = run(true, four, 1);
    ok(h.autoLevelCapping === 2 && h.startLevel === 1, '起播档本来就 ≤1080P → 不动起播档');
    h = run(true, four, -1);
    ok(h.autoLevelCapping === 2 && h.startLevel === -1, '自动起播(-1)→ 只封自动码率');
    h = run(false, four, 3);
    ok(h.autoLevelCapping === -1 && h.startLevel === 3 && !h._dgHdCap, '登录用户 / 关闭模式 → 不挂、不封');
    h = run(true, [L(3840, 2160)], 0);
    ok(h.autoLevelCapping === -1, '只有一档 4K → 不封(唯一能播的)');
    h = run(true, [L(2560, 1440), L(3840, 2160)], 1);
    ok(h.autoLevelCapping === -1 && h.startLevel === 1, '最低档就是 2K → 不封');
    h = run(true, [L(1280, 720), L(1920, 1080)], 1);
    ok(h.autoLevelCapping === -1, '没有 2K/4K 档 → 不封');
    h = run(true, [{}, {}, L(2560, 1080)], 2);
    ok(h.autoLevelCapping === 1 && h.startLevel === 1, '没写宽高的档算 ≤1080P;2560×1080 算 2K(_resTagOf 同一条线)');
    h = run(true, four, 3, { twice: true });
    ok(h.ls[EV.MANIFEST_PARSED].length === 1, '同一个实例只挂一次');
    // 出错兜底切高了 → 拉回来,最多 3 次
    h = run(true, four, 2, { loadLevel: 3 });
    for (let i = 0; i < 5; i++) { h.loadLevel = 3; h.fire(EV.LEVEL_SWITCHING, { level: 3 }); while (timers.length) timers.shift()(); }
    ok(h.setNext.length === 3 && h.setNext.every(x => x === 2), '切到 4K 档 → 拉回 1080P,每个实例最多 3 次', h.setNext);
    h = run(true, four, 2, { loadLevel: 1 });
    h.fire(EV.LEVEL_SWITCHING, { level: 2 }); while (timers.length) timers.shift()();
    ok(!h.setNext.length, '切到上限以内 → 不动');
}

console.log('③ 接线');
{
    const i0 = HTML.indexOf('window._dgHlsCustomType = function (video, player) {');
    const ct = HTML.slice(i0, HTML.indexOf('function buildOfflineHlsConfig()'));
    const iNew = ct.indexOf('new Hls('), iCap = ct.indexOf('window.dgHdCap(hls)'), iLoad = ct.indexOf('hls.loadSource(video.src)');
    ok(iNew > 0 && iCap > iNew && iCap < iLoad, '播放页唯一的 hls 创建处:new 之后、loadSource 之前挂 dgHdCap(首建 / 切集 / 切源 / 分诊换代理都经过它)');
    const s0 = HTML.indexOf('window.DgShorts = {');
    const sh = HTML.slice(s0, HTML.indexOf('\n        };', s0));
    ok(/S\.hls = hls;\s*\n\s*try \{ if \(window\.dgHdCap\) window\.dgHdCap\(hls\); \} catch \(e\) \{ \}/.test(sh) && sh.indexOf('window.dgHdCap(hls)') < sh.indexOf('hls.loadSource(url)'), '短剧竖屏刷的 hls 也在 loadSource 前挂');
    ok(/class="src-res"[^\n]*<\/span>\s*\n\s*<span v-if="srcHdLocked\(source\)" class="src-vip"[^>]*>会员<\/span>/.test(HTML), '线路列表:分辨率角标旁边标「会员」');
    ok(/\.src-vip \{[^}]*var\(--gold\)/.test(HTML), '「会员」角标用主题变量 --gold');
    const nl = extractMember('_dgNeedLogin').body;
    ok(/\bhd: '登录看 2K \/ 4K 高清线路'/.test(nl), "_dgNeedLogin 文案表:hd = 「登录看 2K / 4K 高清线路」");
    ok(/let next = sources\[\(idx \+ 1\) % sources\.length\];[\s\S]{0,300}srcHdLocked\(next\)[\s\S]{0,300}_dgNeedLogin\('hd'\); return;/.test(HTML), '网页 TV 模式「切换线路」:跳过 2K/4K,只剩它们时出提示');
    ok(/new URL\(\(this\.dgAnon && this\._hdMasterChild\(text\)\) \|\| lines\[0\], baseUrl\)/.test(extractMember('_preloadNextEpisode').body), '下一集预载:没登录取封顶后会播的那档');
    const sn = extractMember('_srcResSniffPlay').body;
    ok(sn.indexOf('this._hdGuardTick(v, s)') > 0 && sn.indexOf('this._hdGuardTick(v, s)') < sn.indexOf('t < 120'), '_srcResSniffPlay 开头(不等 2 分钟)先跑 _hdGuardTick');
    ok(/this\.srcHdLocked\(bestSource\)/.test(HTML), '历史回放:上次那条是 2K/4K 时不直接恢复');
    for (const n of ['_pickPreferred', '_autoPickIn', '_earlyPick', '_failoverNext', 'pickSourceManual']) {
        const b = extractMember(n).body;
        const at = b.search(/srcHdLocked|_srcHdPrune/), g = b.indexOf('this.dgAnon');
        ok(at > 0 && g > 0 && g < at, n + ':新逻辑先看 this.dgAnon(登录用户、没有 dgAnon 的老测试桩都不受影响)');
    }
}

console.log('④ 电视版');
function tvEnv(ls) {
    const store = Object.assign({}, ls || {});
    const localStorage = { getItem: k => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; }, key: () => null, get length() { return 0; } };
    const target = (o) => Object.assign(o, { addEventListener() { }, removeEventListener() { }, dispatchEvent() { return true; } });
    const document = target({ hidden: false, documentElement: { style: {} }, body: { contains: () => true }, getElementById: () => null });
    const sb = target({
        innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1,
        location: { origin: 'https://tv.example.com', protocol: 'https:', host: 'tv.example.com', hostname: 'tv.example.com', search: '', href: 'https://tv.example.com/tv/' },
        navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 7.1) Chrome/52.0' }, document, localStorage, sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
        history: { pushState() { }, replaceState() { }, back() { } }, XMLHttpRequest: class { open() { } send() { } abort() { } setRequestHeader() { } },
        CustomEvent: class { constructor(n, o) { this.type = n; this.detail = o && o.detail; } },
        getComputedStyle: () => ({ position: 'static' }), console: quiet, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() { }
    });
    sb.window = sb; sb.self = sb;
    vm.createContext(sb);
    vm.runInContext(TVF('core.js'), sb, { filename: 'core.js' });
    vm.runInContext(TVF('api.js'), sb, { filename: 'api.js' });
    vm.runInContext(TVF('play.js'), sb, { filename: 'play.js' });
    return { sb, TV: sb.TV, api: sb.TV.api, P: sb.TV.api._pure, PP: sb.TV.play._pure };
}
{
    const g = tvEnv({ tv_open_access: '1' });
    const L = (P, key, test, latency, tier, res) => {
        const l = P.buildLine({ site_key: key, site_name: key, vod_id: 1, vod_play_url: '第1集$https://' + key + '/1.m3u8', site_profile: { tier, res } });
        l.test = test; l.latency = latency; return l;
    };
    ok(g.api.isGuest(), '开放访问 + 没令牌 = 没登录');
    const h4 = L(g.P, 'h4', 'direct', 100, 'clean', '4k'), s1 = L(g.P, 's1', 'direct', 500, 'ads', '1080p');
    ok(g.api.hdLocked(h4) && !g.api.hdLocked(s1), 'api.hdLocked:4K 是会员,1080P 不是');
    const w = { lines: [h4, s1] };
    eq(w.lines[g.api.bestLine(w)].key, 's1', 'bestLine:没登录 → 1080P');
    eq(w.lines[g.api.bestLine({ lines: [h4] })] ? 'h4' : '', 'h4', 'bestLine:只有 4K → 照选');
    eq(g.P.hdPrune([h4, L(g.P, 'sv', 'server', 400, 'clean', '1080p')], 2).length, 2, 'hdPrune:1080P 只有服务器测得通 → 不剔');
    eq(g.P.hdPrune([h4, L(g.P, 'px', 'proxy', 400, 'clean', '1080p')], 2).map(l => l.key).join(), 'px', 'hdPrune:1080P 代理能通 → 剔掉 4K');
    const order = g.PP.hdLast([s1, h4, L(g.P, 's2', 'direct', 300, 'ads', '720p')], [1, 2]);
    eq(order.join(), '2,1', 'play.js hdLast:出错换线 4K 排到最后');
    const n = tvEnv({ tv_open_access: '0' });
    const nh = L(n.P, 'h4', 'direct', 100, 'clean', '4k'), ns = L(n.P, 's1', 'direct', 500, 'ads', '1080p');
    ok(!n.api.hdLocked(nh), '关闭模式:4K 不拦');
    eq([nh, ns][n.api.bestLine({ lines: [nh, ns] })].key, 'h4', '关闭模式 bestLine 照旧');
    eq(n.PP.hdLast([ns, nh], [1, 0]).join(), '1,0', '关闭模式 hdLast 不改顺序');
    const t = tvEnv({ tv_open_access: '1', emax_auth_hash: 'x' });
    ok(!t.api.isGuest() && !t.api.hdLocked(L(t.P, 'h4', 'direct', 100, 'clean', '4k')), '开放访问 + 已登录:4K 不拦');
    // 2026-12-08:anon_sites 以外的站只有标清 / 720P 能点(和网页 srcSiteLocked 同规则);福盈线路都锁
    g.api.cfg.anon_sites = ['s1'];
    ok(!g.api.siteLocked(s1) && g.api.siteLocked(L(g.P, 'o1', 'direct', 300, 'clean', '1080p')) && g.api.siteLocked(L(g.P, 'o0', 'direct', 300, 'clean', '')), '电视:能点的站 1080P 不锁;别的站 1080P / 不知道分辨率锁');
    ok(!g.api.siteLocked(L(g.P, 'o7', 'direct', 300, 'clean', '720p')) && !g.api.siteLocked(L(g.P, 'os', 'direct', 300, 'clean', 'sd')) && !g.api.hdLocked(L(g.P, 'o7', 'direct', 300, 'clean', '720p')), '电视:别的站的 720P / 标清不锁');
    ok(g.api.siteLocked(L(g.P, 'kz_fyrr', 'direct', 300, 'clean', '720p')), '电视:福盈线路 720P 也锁');
    g.api.cfg.anon_sites = null;
    // hdCapLevel
    const C = g.PP.hdCapLevel, V = (w, h) => ({ width: w, height: h });
    eq(C([V(854, 480), V(1280, 720), V(1920, 1080), V(3840, 2160)]), 2, 'hdCapLevel:480/720/1080/4K → 第 3 档');
    eq(C([V(3840, 2160)]), -1, 'hdCapLevel:只有 4K → 不封');
    eq(C([V(1920, 1080), V(2560, 1440)]), 0, 'hdCapLevel:1080/2K → 第 1 档');
    eq(C([V(2560, 1440), V(3840, 2160)]), -1, 'hdCapLevel:最低档就是 2K → 不封');
    eq(C([V(1280, 720), V(1920, 1080)]), -1, 'hdCapLevel:没有 2K/4K → 不封');
    eq(C([{}, V(2560, 1080)]), 0, 'hdCapLevel:没写宽高算 ≤1080P;2560×1080 算 2K');
    eq(C([]), -1, 'hdCapLevel:空 → 不封');
}
{
    const play = TVF('play.js'), det = TVF('detail.js'), ply = TVF('player.js'), app = TVF('app.js'), css = TVF('tv.css');
    ok(/hls\.on\(Hl\.Events\.MANIFEST_PARSED[^\n]*\n\s*if \(guest\(\)\) \{ try \{ hdCap\(hls, Hl\); \} catch \(e\) \{ \} \}/.test(play) && play.indexOf('hdCap(hls, Hl)') < play.indexOf('hls.loadSource(url)'), 'play.js:点播 hls 实例在 loadSource 前、只在没登录时挂 hdCap');
    ok(/order = hdLast\(S\.lines, order\);/.test(play), 'play.js lineFailed:出错换线顺序走 hdLast');
    ok(app.indexOf('TV.hdAsk = function (after, line) {') >= 0 && app.indexOf("TV.confirm(site ? '登录看全部线路(含 4K)' : '登录看 2K / 4K 高清线路'") >= 0 &&
        app.indexOf("'去登录', function () { if (TV.openLogin) TV.openLogin(after); });") >= 0, 'app.js:TV.hdAsk = 确认框「登录看 2K / 4K 高清线路」(站点锁着的换「登录看全部线路」)+ 去登录(TV.openLogin)');
    // 详情页线路面板 7f8106a 起改成 TV.ui.linePanel(整屏 4 条一行):选线在 onPick 里拦,「会员」角标在 ui.js
    ok(det.indexOf('if (TV.api.hdLocked && TV.api.hdLocked(work.lines[i])) {') >= 0 && det.indexOf('lineChosenByUser = true; switchLine(i); }, work.lines[i]);') >= 0, '详情页线路面板(onPick):选到锁着的 → 登录提示(带上那条线路),留在现在的线路');
    ok(TVF('ui.js').indexOf(`(locked(l) ? '<span class="tg vip">会员</span>'`) >= 0, '线路面板(ui.js linePanel):标「会员」');
    ok(/if \(TV\.api\.hdLocked && TV\.api\.hdLocked\(work\.lines\[lineIdx\]\)\) \{/.test(det) && det.indexOf('TV.api.hdLocked(work.lines[lineIdx])') < det.indexOf('var fromHistory'), '详情页起始线路:落在 2K/4K 上就换成第一条不是 2K/4K 的(在判定 fromHistory 之前)');
    ok(/function switchLine\(i\) \{\s*\n[^\n]*\n\s*if \(hdLocked\(work\.lines\[i\]\)\) \{ if \(TV\.hdAsk\) TV\.hdAsk\(/.test(ply), '播放器换线(控制栏 / 失败框)入口先过 hdLocked');
    ok(/\(hdLocked\(l\) \? '<span class="tg vip">会员<\/span>' : ''\);/.test(ply) && /data-line="' \+ i \+ '">' \+ lineChip\(l\) \+ '<\/div>'/.test(ply) && /hdLocked\(l\) \? '会员' : ''/.test(ply), '播放器控制栏线路 / 失败框标「会员」');
    ok(/\.chip \.tg\.vip \{/.test(css) && /\.lp-n \.tg\.vip \{/.test(css), 'tv.css 有 .tg.vip');
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
