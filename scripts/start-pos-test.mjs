#!/usr/bin/env node
// 换线 / 换集直接从要接着放的位置起播(以前先放半秒片头再跳过去):node scripts/start-pos-test.mjs
//   ① <dg-start-core> 拿仓库里那份 hls.js 真跑:第一片拉的就是那个位置的  ② play() 换线那一段原文真跑  ③ 谁换的线路都记下位置  ④ 接线
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const HTML = read('public/index.html'), C = createRequire(import.meta.url)(path.join(ROOT, 'public/libs/js/ad-clip-core.js'));
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  ->  ' + JSON.stringify(extra).slice(0, 400) : '')); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b });
const piece = (a, b) => { const i = HTML.indexOf(a), j = HTML.indexOf(b, i); if (i < 0 || j < 0) throw new Error('找不到 ' + a); return HTML.slice(i, j); };
// 取一个 Vue 方法(缩进 16 格,到同缩进的 },;一行写完的就那一行)
const meth = (name) => { const a = HTML.indexOf('\n                ' + name + '('); if (a < 0) throw new Error('没有方法 ' + name); const one = HTML.slice(a + 1, HTML.indexOf('\n', a + 1)); if (/\},\s*$/.test(one)) return one.trim().replace(/,$/, ''); const b = HTML.indexOf('\n                },', a); return HTML.slice(a + 1, b).trim() + '\n}'; };
const quiet = { log() { }, warn() { }, error() { }, info() { }, debug() { } };

console.log('① 仓库里那份 hls.js:第一片从哪儿拉');
{
    const box = { console: quiet, setTimeout, clearTimeout, setInterval, clearInterval, performance, URL, location: { href: 'http://x/' }, navigator: { userAgent: 'Mozilla/5.0 Chrome/141.0.0.0' } };
    box.window = box.self = box;
    box.MediaSource = class { static isTypeSupported() { return true; } };
    box.SourceBuffer = function () { }; box.SourceBuffer.prototype = { appendBuffer() { }, remove() { } };
    vm.runInNewContext(read('public/libs/js/hls.min.js'), box);
    const Hls = box.Hls, hook = new Function(piece('// <dg-start-core>', '// </dg-start-core>') + '\nreturn dgStartHook;')();
    const list = (n, o = '') => '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:7\n' + Array.from({ length: n }, (_, i) => `#EXTINF:4,\n${o}${i}.ts\n`).join('');
    const VOD = list(100) + '#EXT-X-ENDLIST\n', master = (...rows) => '#EXTM3U\n' + rows.join('\n') + '\n', v = (bw, u, x = '') => `#EXT-X-STREAM-INF:BANDWIDTH=${bw}${x}\n${u}`;
    // files:清单地址 → 内容;不在里面的就是分片,记下来不回应。没挂 <video>,靠 startFragPrefetch 照样拉第一片
    const run = (files, at) => new Promise(done => {
        const got = [], asked = [];
        class Loader {
            constructor() { this.stats = { aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0, loading: { start: 0, first: 0, end: 0 }, parsing: { start: 0, end: 0 }, buffering: { start: 0, first: 0, end: 0 } }; }
            destroy() { } abort() { }
            load(ctx, cfg, cb) {
                this.context = ctx; const u = ctx.url.split('/').pop();
                if (files[u] == null) { got.push(u); return; }
                const s = this.stats; s.loading.start = s.loading.first = s.loading.end = performance.now(); s.loaded = s.total = files[u].length;
                setTimeout(() => cb.onSuccess({ url: ctx.url, data: files[u] }, s, ctx, null), 0);
            }
        }
        const hls = new Hls({ loader: Loader, enableWorker: false, startFragPrefetch: true });
        hls.on(Hls.Events.ERROR, () => { });
        if (at !== undefined) hook(hls, Hls.Events.LEVEL_LOADED, d => { asked.push(d); return typeof at === 'function' ? at(d) : at; });
        hls.loadSource('http://x/a.m3u8');
        const t0 = Date.now(), tm = setInterval(() => {
            if (!got.length && Date.now() - t0 < 1500) return;
            clearInterval(tm);
            const r = { first: got[0], from: hls._dgStartAt, asked, cfg: hls.config.startPosition };
            hls.destroy(); done(r);
        }, 10);
    });
    const [plain, single, one, two, zero, bad, live, alt, edge] = await Promise.all([
        run({ 'a.m3u8': VOD }),
        run({ 'a.m3u8': VOD }, 125.4),
        run({ 'a.m3u8': master(v(800000, 'b.m3u8')), 'b.m3u8': VOD }, 125.4),
        run({ 'a.m3u8': master(v(800000, 'b.m3u8'), v(2500000, 'c.m3u8')), 'b.m3u8': VOD, 'c.m3u8': list(100, 'hd') + '#EXT-X-ENDLIST\n' }, 125.4),
        run({ 'a.m3u8': VOD }, null),
        run({ 'a.m3u8': VOD }, () => { throw new Error('x'); }),
        run({ 'a.m3u8': list(8) }, 10),
        run({ 'a.m3u8': master('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="cn",DEFAULT=YES,URI="d.m3u8"', v(800000, 'b.m3u8', ',CODECS="avc1.64001f,mp4a.40.2",AUDIO="a"')), 'b.m3u8': VOD, 'd.m3u8': list(100, 'au') + '#EXT-X-ENDLIST\n' }, 125.4),
        run({ 'a.m3u8': VOD }, 396.5)
    ]);
    eq(plain.first, '0.ts', '不接的时候照旧从头拉');
    eq([single.first, single.from, single.asked], ['31.ts', 125.4, [400]], '清单就是分片表:第一片拉的就是 125.4 秒那一片,一片开头都不拉;问的时候给了总长');
    eq([one.first, one.from, one.asked], ['31.ts', 125.4, [400]], '有主清单(一档):一样');
    eq([/31\.ts$/.test(two.first), two.asked], [true, [400]], '主清单两档清晰度:一样,只问一次', two);
    eq([zero.first, zero.from], ['0.ts', undefined], '说「从头放」→ 从头拉,不留记号');
    eq([bad.first, bad.from], ['0.ts', undefined], '算位置时出错 → 从头拉,不影响播放');
    eq([live.from, live.asked], [undefined, []], '直播:不问不动');
    eq([alt.from, alt.asked], [undefined, []], '声音单独一路的:不动(由起播后的补跳兜底)');
    eq(edge.first, '99.ts', '最后一片里的位置也对');
    ok([single, one, two].every(r => r.cfg === -1), 'hls.config.startPosition 没动过:以后重新挂载不会又跳回这里');
}

// ---- play() 里「已有播放器,切换视频」那一段原文(从算进度键之后到挂上 canplay 监听),连同它用到的方法 ----
const SEG = piece('const progressKey = getProgressKey();\n                        let progressRestored = false;', '\n                        // 💾 重新绑定 ratechange');
const NAMES = ['_posNow', '_posOther', '_posToPlay', '_posLeft', '_playToMain', '_cutValid', '_hlsNow', '_cutToBase', '_cutToPlay', '_cutBaseDur', '_startAsk', '_stallResumeTake', '_epMatchKey', '_resumeMark', '_midRec', '_stallKey'];
const CORE = piece('const dgHlsCur', '// </dg-hls-clock-core>') + '\n' + piece('const DM_OFF_MAX', 'const dmOffClamp');
const world = () => {
    const ls = {}, timers = [];
    const box = { AdClipCore: C, console: quiet, _navSeq: 1, dp: null, localStorage: { getItem: k => (k in ls ? ls[k] : null) }, setTimeout: (f, ms) => timers.push({ f, ms }), adClipSkip: null, URL };
    box.window = box;
    const P = vm.runInNewContext(CORE + '\n({' + NAMES.map(meth).join(',\n') + ',\nseg(url, playToken, E) { const { getProgressKey, finalUrl, danmakuReload, danmakuOpt, ensurePlaybackSpeed, safeSeek, playSeq } = E;\n' + SEG + '\n}})', box);
    const v = { currentTime: 0, duration: NaN, readyState: 4, h: {}, addEventListener(n, f) { (v.h[n] = v.h[n] || []).push(f); }, removeEventListener(n, f) { v.h[n] = (v.h[n] || []).filter(x => x !== f); }, emit(n) { (v.h[n] || []).slice().forEach(f => f()); } };
    box.dp = { video: v, plugins: {}, notice() { }, play() { } };
    const seeks = [], played = [], app = Object.assign(Object.create(P), {
        dgAnon: false, episodeList: [{ name: '第1集', url: 'b1' }, { name: '第2集', url: 'b2' }], currentUrl: 'a1', currentSource: { site_key: 'rycj' }, _activeSite: 'rycj', _playToken: 1, _kzDpType: () => 'hls',
        spot: null, spotUsed: 0, _dailySpot(keep) { const t = this.spot; if (t != null && !keep) { this.spotUsed++; this.spot = null; } return t; },
        _dgAutoPlay() { played.push(v.currentTime); }, _dpSwitchHls() { v.currentTime = 0; v.duration = NaN; v.readyState = 0; box.dp.plugins.hls = this.native ? undefined : {}; }
    });
    // 换到 site 这条线路放 url;返回之后 video 还没有元数据
    const start = (site, url = 'b1', o = {}) => {
        app._activeSite = site; app.currentSource = { site_key: site }; app.currentUrl = url; app._playToken++; app.native = !!o.native;
        app.seg(url, app._playToken, { getProgressKey: () => 'pk', finalUrl: url, danmakuReload: false, danmakuOpt: null, ensurePlaybackSpeed() { }, safeSeek: t => { seeks.push(t); v.currentTime = Math.min(t, v.duration); }, playSeq: 1 });
    };
    // 分片表到手:<dg-start-core> 就是这样问的;到了元数据,hls.js 自己把位置放过去
    const list = (d) => { const t = app._startAsk(d), h = box.dp.plugins.hls; if (h && t != null) h._dgStartAt = t; return t; };
    const meta = (d) => { v.duration = d; v.readyState = 1; v.emit('loadedmetadata'); const h = box.dp.plugins.hls; if (h && h._dgStartAt) v.currentTime = h._dgStartAt; };
    const can = () => { v.readyState = 4; v.emit('canplay'); };
    const later = () => timers.splice(0).filter(x => x.ms === 800).forEach(x => x.f());
    return { box, app, v, ls, seeks, played, start, list, meta, can, later };
};
const rec = (o = {}) => Object.assign({ nav: 1, ep: '第01集', one: false, t: 900, c: 880, s: 'rycj', left: 1800 }, o);
const day = (n) => new Date(Date.now() - n * 86400e3).toISOString();

console.log('② 换线那一段');
{
    const w = world(); w.app._stallResume = rec(); w.start('zuid');
    eq(w.list(2700), 880, 'hls.js:分片表一到手就给出位置(按正片时间换算,别的线路不多跳插播那 20 秒)');
    w.meta(2700); w.can(); w.later();
    eq([w.v.currentTime, w.seeks], [880, []], '…直接从那儿放起来,之后一次都不用再跳');
    eq([w.app._stallResume, w.app._startPlan], [null, null], '…记下的位置用一次就清');
    eq(w.app._startAsk(2700), null, '…放起来以后再重连 / 换通道,不会又跳回这里');
}
{
    const w = world(); w.app._stallResume = rec(); w.start('zuid', 'b1', { native: true }); w.meta(2700);
    eq([w.v.currentTime, w.played], [880, [880]], 'iPhone / iPad 原生播放:一知道总长就跳过去,跳完才开始放(不露片头)');
    w.can(); w.later(); eq(w.seeks, [], '…之后不再跳');
    const x = world(); x.app._stallResume = rec(); x.start('zuid', 'b1', { native: true }); x.meta(2700); x.v.currentTime = 0; x.can();
    eq(x.seeks, [880], '…开头那次跳转没被理会 → 能放的时候马上补跳');
    x.v.currentTime = 0.6; x.later(); eq(x.seeks, [880, 880], '…补跳完又从 0 放起 → 0.8 秒后再补一次');
    const y = world(); y.app._stallResume = rec(); y.start('zuid'); y.list(2700); y.meta(2700); y.v.currentTime = 1500; y.can(); y.later();
    eq(y.seeks, [], '观众自己已经拖到别处:不拽回来');
}
{
    const w = world(); w.app._stallResume = rec(); w.start('zuid'); w.list(2700);   // 这条没放起来(没有 canplay)
    ok(w.app._stallResume !== null, '新线路没放起来:位置还留着');
    w.start('hnzy'); eq(w.list(2700), 880, '…再换下一条照样接得上');
    const x = world(); x.app._stallResume = rec(); x.start('zuid'); x.list(2700); x.box.dp.plugins.hls = {};   // 去广告代理不通,同一次播放里换直连重建了 hls
    eq(x.list(2700), 880, '起播时换了通道(代理 → 直连):新的 hls 也从那儿拉');
    const y = world(); y.app._stallResume = rec(); y.start('zuid', 'b1', { native: true }); y.app._stallResume = null; y.start('hnzy', 'b2', { native: true }); y.meta(2700);
    eq(y.v.currentTime, 0, '上一次播放留下的监听不会动新的一集');
}
{
    const w = world(); w.app._stallResume = rec(); w.start('zuid', 'b2'); eq(w.list(2700), null, '换过去放的不是同一集 → 不接');
    const s = world(); s.app._stallResume = rec({ t: 1320, c: 1320, left: 1380 }); s.start('zuid'); eq(s.list(1200), null, '换到比那个位置还短的线路、原来那条还没看完 → 从头放');
    s.meta(1200); s.can(); s.later(); eq(s.seeks, [], '…不会跳到结尾、直接放起下一集');
    const e = world(); e.app._stallResume = rec({ t: 2650, c: 2650, left: 40 }); e.start('zuid'); eq(e.list(2640), null, '原来那条只剩 40 秒、新的短 10 秒');
    e.meta(2640); e.can(); eq(e.v.currentTime, 2640, '…到结尾(= 放完了,接下一集),不从头放');
    const n = world(); n.app._stallResume = rec({ t: 1320, c: 1320, left: undefined }); n.start('zuid'); eq(n.list(2700), 1320, '旧记录没有「还剩几秒」:放得到就照接');
}
{
    const w = world(); w.ls.pk = JSON.stringify({ time: 1200, date: day(2), c: 1200, s: 'zuid' }); w.start('zuid'); eq(w.list(2700), 1200, '看到一半的那一集(进度记忆):也直接从那儿放');
    w.meta(2700); w.can(); eq(w.seeks, [], '…不用再跳');
    const x = world(); x.ls.pk = JSON.stringify({ time: 1200, date: day(10) }); x.start('zuid'); eq(x.list(2700), null, '10 天前看的:从头放(照旧)');
    const y = world(); y.ls.pk = JSON.stringify({ time: 2680, date: day(1) }); y.start('zuid'); eq(y.list(2700), null, '离结尾不到半分钟:从头放(照旧)');
    const z = world(); z.ls.pk = '{坏的'; z.start('zuid'); eq(z.list(2700), null, '进度记忆坏了:从头放,不报错');
    const r = world(); r.ls.pk = JSON.stringify({ time: 1200, date: day(1) }); r.app._stallResume = rec(); r.start('zuid'); eq(r.list(2700), 880, '换线记下的位置比进度记忆优先');
}
{
    const w = world(); w.app.dgAnon = true; w.ls.pk = JSON.stringify({ time: 1200, date: day(1) }); w.start('zuid'); eq(w.list(2700), null, '没登录:不接着上次看到的位置(登录后的功能,照旧)');
    const x = world(); x.app.dgAnon = true; x.app._stallResume = rec(); x.start('zuid'); eq(x.list(2700), 880, '没登录,正在看的时候换线路:照样接着放');
    const y = world(); y.app.dgAnon = true; y.app.spot = 1500; y.start('zuid'); eq([y.list(2700), y.app.spotUsed], [1500, 0], '没登录,免费时间到时停在的那一集:直接从那儿放;还没放起来先不算用掉');
    y.meta(2700); y.can(); eq([y.seeks, y.app.spotUsed], [[], 1], '…放起来了才用掉');
}

{
    const w = world(); w.app._stallResume = rec({ s: 'rycj' }); w.start('rycj'); w.app._activeCut = { owner: w.box.dp.plugins.hls, cuts: [{ start: 600, end: 620, dur: 20 }] };
    eq(w.list(2680), 880, '重点同一条、这次把 20 秒插播剪掉了:原时间轴 900 秒 → 剪后 880 秒,画面是同一处');
}

console.log('③ 谁换的线路都接着放');
{
    // switchSource 原文真跑到开始换为止:新线路带着选集地址
    const SW = piece('                async switchSource(source) {', '\n                // 🔄 强制刷新集数列表').trim().replace(/,$/, '');
    const mk = (o = {}) => {
        const w = world(), S = vm.runInNewContext('({' + SW + '})', w.box);
        Object.assign(w.app, { switchSource: S.switchSource, srcSiteLocked: () => !!o.locked, availableSources: [], _srcReachClass: () => 0, _lineTip() { }, _dgNeedLogin() { }, _stallEnsure() { }, srcLazy: () => false, parsed: [], parseEpisodes(u, ep) { this.parsed.push([u, ep, this.currentSource.site_key]); } });
        w.app.episodeList = [{ name: '第1集', url: 'a1' }, { name: '第2集', url: 'a2' }];
        w.v.currentTime = o.t; w.v.duration = 2700;
        if (o.on !== false) w.app._stallS = { key: w.app._stallKey(), posR: { t: o.last || o.t, c: o.last || o.t, s: 'rycj', left: 2700 - (o.last || o.t) } };
        return w;
    };
    const B = { site_key: 'zuid', site_name: '最大', vod_play_url: '第1集$b1' };
    for (const anon of [false, true]) {
        const w = mk({ t: 30.5 }); w.app.dgAnon = anon; await w.app.switchSource(B);
        eq([w.app._stallResume, w.app.parsed], [{ nav: 1, ep: '第1集', one: false, t: 30.5, c: 30.5, s: 'rycj', left: 2669.5 }, [['第1集$b1', '第1集', 'zuid']]], (anon ? '没登录' : '登录了') + '手点另一条:记下现在的位置、哪一集、原来是哪条线路(开头 1 分钟也记)');
    }
    let w = mk({ t: 0, last: 700 }); await w.app.switchSource(B); eq(w.app._stallResume.t, 700, '放不动、位置已经归零了 → 用最后一次正常放到的');
    w = mk({ t: 0, on: false }); w.app._stallResume = rec(); await w.app.switchSource(B); eq(w.app._stallResume.t, 900, '这条还没放起来就又换 → 留着上一条记下的位置');
    w = mk({ t: 2699.6 }); await w.app.switchSource(B); eq(w.app._stallResume, undefined, '已经放完了再点别的线路 → 不记(从头放,不会一换过去就跳到结尾)');
    w = mk({ t: 500, locked: true }); await w.app.switchSource(B); eq([w.app._stallResume, w.app.parsed.length], [undefined, 0], '点的线路要登录、没换成 → 不记');
    w = mk({ t: 500 }); w.app._stallS.posR.t = 500; w.box.dp = null; await w.app.switchSource(B); eq(w.app._stallResume.t, 500, '播放器正在重建也不报错');
}

console.log('④ 接线');
{
    const ct = piece('window._dgHlsCustomType = function', 'function buildOfflineHlsConfig()');
    const at = (s) => ct.indexOf(s);
    ok(at('dgHlsClockWatch(hls,') > 0 && at('dgHlsClockWatch(hls,') < at('dgStartHook(hls, Hls.Events.LEVEL_LOADED,') && at('dgStartHook(hls,') < at('hls.loadSource('), '建 hls 时挂上,在拉清单之前');
    ok(/window\.adCut\.hook\(hls, cutSess\)[\s\S]*?dgStartHook\([^\n]*if \(cutSess && cutSess\.put\) cutSess\.put\(\);/.test(ct) && /sess\.put = \(\) => \{[\s\S]{0,260}?_setActiveCut[\s\S]{0,120}?hls\.on\(Hls\.Events\.LEVEL_LOADED, sess\.put\);/.test(HTML), '剪过插播的先交剪段再算位置');
    ok(SEG.indexOf("addEventListener('loadedmetadata', jumpAtMeta)") > 0 && SEG.indexOf("addEventListener('loadedmetadata', jumpAtMeta)") < SEG.indexOf('const playAfterSwitch'), '先跳位置,再开始放');
    ok(!/safeSeek\([^\n]*\}, 500\);/.test(SEG), '没有「等半秒再跳」了');
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
