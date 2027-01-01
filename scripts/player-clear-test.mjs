#!/usr/bin/env node
// 换内容(别的剧 / 别的集 / 直播台)时,上一个的画面、进度条、时间当场清掉:node scripts/player-clear-test.mjs
//   ① _dpClear / _dpWhat / _dpSwitchHls 原文在假播放器上真跑  ② 进度只记播放器里真在放的那一集  ③ HDR 画布跟着 <video> 一起没
//   ④ 接线:每个「要等一阵才有新地址」的入口都先清  ⑤ 电视版
// 改 index.html 里 _dpClear / _dpSwitchHls / openDetail / _openWorkByName / openLiveChannel / closeDetail / play 开头、saveProgress、videoHdr 后必跑。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const HTML = read('public/index.html'), TV = read('public/tv/player.js');
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  ->  ' + JSON.stringify(extra).slice(0, 400) : '')); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b });
// 一个 Vue 方法的原文(缩进 16 格,到同缩进的 },;一行写完的就那一行)
const meth = (name) => { const a = HTML.indexOf('\n                ' + name + '('); if (a < 0) throw new Error('没有方法 ' + name); const one = HTML.slice(a + 1, HTML.indexOf('\n', a + 1)); return /\},\s*$/.test(one) ? one.replace(/,\s*$/, '') : HTML.slice(a + 1, HTML.indexOf('\n                },', a + 1) + 18); };

console.log('① 清播放器');
const world = (o = {}) => {
    const calls = [], L = {}, cls = new Set(), W = { played: 0.63, loaded: 0.77 };
    const v = Object.assign({ paused: false, currentTime: 151, src: 'blob:old', attrs: { src: 'blob:old' }, hasAttribute(k) { return k in this.attrs; }, removeAttribute(k) { delete this.attrs[k]; calls.push('去掉 ' + k); }, load() { calls.push('load'); } }, o.v);
    const marks = [{ remove() { marks.length = 0; } }];
    const dp = {
        video: v, plugins: Object.assign({}, o.plugins || { hls: { destroy() { calls.push('销毁 hls'); delete v.attrs.src; } } }), template: { ptime: { innerHTML: '02:31' }, dtime: { innerHTML: '04:00' } },
        bar: { set(k, x) { W[k] = x; } }, pause() { v.paused = true; calls.push('暂停'); },
        container: { classList: { toggle(k, on) { on ? cls.add(k) : cls.delete(k); } }, querySelectorAll: () => marks.slice() },
        switchVideo(x) { calls.push('换成 ' + x.url); v.attrs.src = x.url; dp.plugins.hls = { destroy() { } }; }
    };
    const box = { dp: o.none ? null : dp, document: { pictureInPictureElement: o.pip ? v : null }, videoFx: { apply() { } }, dmAuto: { onSwitch() { } } };
    const app = Object.assign(vm.runInNewContext('({' + ['_dpClear', '_dpWhat', '_dpBusy', '_dpSwitchHls', '_epMatchKey'].map(meth).join(',\n') + '})', box), {
        _dpIs: '旧', currentGroup: { name: '甲' }, episodeList: [], _isCasting: () => !!o.cast, _danmakuDrop() { calls.push('丢弹幕'); }, _attachHlsErrorHook() { }
    });
    return { app, dp, v, calls, W, cls, marks, ui: () => [W.played, W.loaded, dp.template.ptime.innerHTML, dp.template.dtime.innerHTML, marks.length] };
};
{
    let w = world(); w.app._dpClear();
    eq([w.ui(), w.calls, w.app._dpIs], [[0, 0, '00:00', '00:00', 0], [], ''], '换集(新地址马上就有):进度条、缓冲条、两个时间、片头片尾竖线归零;视频不动');
    w = world(); w.app._dpClear(true);
    eq([w.ui(), w.calls, 'hls' in w.dp.plugins], [[0, 0, '00:00', '00:00', 0], ['暂停', '丢弹幕', '销毁 hls'], false], '还要等的:停、丢弹幕、卸掉旧视频');
    const job = { body: 'x' }; w = world({ plugins: {}, v: { _adCutNative: job, _adCutLost: {}, attrs: { src: 'https://x/a.m3u8' } } }); w.app._dpClear(true);
    eq([w.calls.slice(-2), job.dead, job.body, w.v._adCutLost], [['去掉 src', 'load'], true, null, null], '原生播放(iPhone):去掉地址再 load;剪清单的任务作废,从后台回来不会又装回旧地址');
    let reset = 0; w = world({ plugins: { dash: { reset() { reset++; } } } }); w.app._dpClear(true);
    ok(reset === 1 && !('dash' in w.dp.plugins), 'B站4K(dash.js):也卸掉');
    for (const [name, o] of [['画中画', { pip: 1 }], ['iPad 画中画', { v: { webkitPresentationMode: 'picture-in-picture' } }], ['iPhone 系统全屏', { v: { webkitDisplayingFullscreen: true } }], ['投屏', { cast: 1 }]]) {
        w = world(o); w.app._dpClear(true);
        ok(!w.calls.includes('销毁 hls') && !w.calls.includes('load') && w.calls.includes('暂停') && w.ui()[0] === 0, name + '中:不卸视频(会被踢出来),进度条照样归零', w.calls);
    }
    for (const drop of [false, true]) {
        w = world(); let drawn = 0; Object.assign(w.app, { introBtn: { show: true, label: '下一集', kind: 'outro', cd: 8 }, _outroCd: { at: 1, last: 2 }, _introRenderBtn() { drawn++; } }); w.app._dpClear(drop);
        eq([w.app.introBtn.show, w.app.introBtn.cd, w.app._outroCd, drawn], [false, null, null, 1], '「下一集 8s」「跳过片头」按钮跟着收(' + (drop ? '换剧' : '换集') + '):留着的话黑屏上点一下会多跳一集');
    }
    w = world({ none: 1 }); w.app._dpClear(true); w.app._dpClear(); w.app._dpBusy(true); ok(true, '还没有播放器:什么都不做、不报错');

    w = world(); const same = (a, b, n) => { const k = ([name, list, u]) => { w.app.currentGroup = { name }; w.app.episodeList = list; return w.app._dpWhat(u); }; ok((k(a) === k(b)) === n, `${a[0]} ${a[1].map(e => e.name).join('/')} ${n ? '=' : '≠'} ${b[0]} ${b[1].map(e => e.name).join('/')}`, [k(a), k(b)]); };
    const E = (...n) => n.map((name, i) => ({ name, url: 'u' + i }));
    same(['甲', E('第1集', '第2集'), 'u1'], ['甲', E('第01集', '第02集'), 'u1'], true);    // 换线路:还是这一集
    same(['甲', E('第1集', '第2集'), 'u0'], ['甲', E('第1集', '第2集'), 'u1'], false);     // 换集
    same(['甲', E('HD中字'), 'u0'], ['甲', E('正片'), 'u0'], true);                        // 电影:各线路集名不同
    same(['甲', E('第1集', '第2集'), 'u0'], ['乙', E('第1集', '第2集'), 'u0'], false);     // 换剧
    same(['CCTV1', E('CCTV1'), 'u0'], ['CCTV5', E('CCTV5'), 'u0'], false);                 // 换台

    w = world(); w.app._dpSwitchHls('new.m3u8');
    eq([w.W.played, w.W.loaded, w.cls.has('dg-busy')], [0.63, 0, true], '换地址:缓冲条清零、转圈;已播条不动(同一集换线路要接着走)');
    w.app._dpClear(true); ok(!w.cls.has('dg-busy'), '清播放器:转圈也收');
}

console.log('② 进度只记播放器里真在放的那一集');
{
    const a = HTML.indexOf('const saveProgress = (currentTime) => {'), src = HTML.slice(a, HTML.indexOf('\n                        };', a) + 27);
    const run = (o) => {
        const ls = {}, his = [];
        const box = { dp: { video: { duration: 2700 } }, localStorage: { setItem(k, x) { ls[k] = JSON.parse(x).time; }, removeItem(k) { ls[k] = '清掉'; } }, console: { log() { } }, getProgressKey() { return this.K; } };
        const app = Object.assign({ currentGroup: { name: '甲' }, currentUrl: 'u1', _dpUrl: 'u1', episodeList: [{ name: '第1集', url: 'u1' }, { name: '第2集', url: 'u2' }], _posNow: t => ({ t, c: t, s: 'sa' }), _cutBaseDur: d => d, _offlineEpisodic: () => false, addToWatchHistory(...x) { his.push([x[0], x[2], x[3]]); } }, o);
        box.getProgressKey = () => app.currentGroup.name + '_' + (app.episodeList.find(e => e.url === app.currentUrl) || { name: '正片' }).name;
        vm.runInNewContext('(function(){' + src + ';return saveProgress})', box).call(app)(o.t || 151);
        return [ls, his];
    };
    eq(run({}), [{ 甲_第1集: 151 }, [['甲', '第1集', 151]]], '正在放的这一集:照记');
    eq(run({ currentUrl: 'u2' }), [{}, []], '番剧 / 4K 还在解析第 2 集、播放器里是第 1 集:不记(以前记成第 2 集看到 2:31,一放就从那里开始)');
    eq(run({ currentUrl: 'u2', t: 2690 }), [{}, []], '第 1 集放完自动下一集:不把第 2 集记成看完了');
    eq(run({ currentGroup: { name: '乙' }, currentUrl: '', episodeList: [] }), [{}, []], '点了「相关推荐」的乙、还在测速:不记到乙名下');
    eq(run({ currentGroup: { name: 'CCTV1', _isLive: true } }), [{}, []], '关直播页(_liveActive 已经变 false):不进「继续观看」');
}

console.log('③ HDR 画布');
{
    const i = HTML.indexOf('        const videoHdr = {'), src = HTML.slice(i, HTML.indexOf('\n        };', i) + 11);
    const gl = new Proxy({}, { get: (t, k) => typeof k === 'string' && /^[A-Z_0-9]+$/.test(k) ? 1 : (k === 'isContextLost' ? () => false : () => ({})) });
    const mkEl = () => ({ style: {}, on: {}, addEventListener(k, f) { (this.on[k] = this.on[k] || []).push(f); }, removeEventListener(k, f) { this.on[k] = (this.on[k] || []).filter(x => x !== f); }, fire(k) { (this.on[k] || []).forEach(f => f()); }, remove() { } });
    const cv = Object.assign(mkEl(), { getContext: () => gl }), v = Object.assign(mkEl(), { parentNode: { clientWidth: 640, clientHeight: 360 }, isConnected: true, videoWidth: 640, videoHeight: 360, readyState: 4, currentTime: 5, currentSrc: 'blob:1', insertAdjacentElement() { } });
    const raf = [], box = { window: { WebGLRenderingContext: 1, addEventListener() { } }, document: Object.assign(mkEl(), { createElement: () => cv, hidden: false, querySelectorAll: () => [] }), localStorage: { getItem: () => '1' }, dp: { video: v }, console: { warn() { }, log() { } }, setInterval: () => 1, clearInterval() { }, setTimeout: f => { f(); return 1; }, requestAnimationFrame: f => raf.push(f), cancelAnimationFrame() { }, Float32Array, Math, Object };
    const H = vm.runInNewContext(src + ';videoHdr', box), frame = () => raf.splice(0).forEach(f => f());
    H.sync(v); frame();
    ok(H.active() && cv.style.display === 'block', '开着 HDR、有画面:画布盖在视频上', cv.style.display);
    v.readyState = 0; v.videoWidth = 0; v.fire('emptied'); frame();
    ok(!H.active() && cv.style.display === 'none', '换了地址、视频没画面了:画布当场藏起来(以前上一集的最后一帧一直留到新的放出来)', cv.style.display);
    v.readyState = 4; v.videoWidth = 640; v.fire('loadeddata'); frame();
    ok(H.active() && cv.style.display === 'block', '新的一帧来了:再露出来');
    H._stop(); ok(!(v.on.emptied || []).length, '关掉 HDR:监听摘干净');
}

console.log('④ 接线');
{
    const before = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b); return i > 0 && j > 0 && i < j; };
    const OD = meth('async openDetail'), OW = meth('_openWorkByName'), LV = meth('async openLiveChannel'), PL = meth('play'), CD = meth('closeDetail'), SS = meth('async switchSource'), HE = meth('handlePlaybackError');
    ok(before(OD, 'this._dpClear(true)', 'this.currentGroup = group') && before(OD, 'this._dpClear(true)', "this.currentUrl = ''"), '点开一部剧:换剧名之前先清');
    ok(before(OW, 'this._dpClear(true)', 'this.currentGroup = {'), '相关推荐 / 收藏 / 分享链接:同上');
    ok(before(LV, 'this._dpClear(true)', 'this._liveActive = true') && before(LV, 'this._dpClear(true)', 'this.currentGroup = {'), '看直播:同上');
    ok(before(SS, 'this._resumeMark()', 'this._dpClear(true)') && before(SS, 'this._dpClear(true)', 'this.episodeList = []') && /if \(epName && previousEpName && this\._epMatchKey\(epName\) !== this\._epMatchKey\(previousEpName\)\) this\._dpClear\(true\);/.test(SS), '换线路:只有集也换了才清,而且在记好位置之后');
    const kz = PL.slice(PL.indexOf('if (!_kzRes && !_offCacheRec && this._isKzUrl(url)) {')), rest = PL.slice(PL.indexOf('const isFreshPlayer = !dp;'));
    ok(before(kz, 'this._saveProgressOnUnload()', 'this._dpClear(true);') && before(kz, 'this._dpClear(true);', 'this.currentUrl = url;') && before(kz, 'this._dpBusy(true);', "fetchT(url"), '番剧 / 4K 先解析:换集之前记好上一集看到哪、清掉,等的时候转圈');
    ok(before(PL, 'const what = this._dpWhat(url), other =', 'if (!_kzRes && !_offCacheRec') && before(rest, 'if (other) this._dpClear();', 'this._dpIs = what; this._dpUrl = url;') && before(rest, 'this._dpIs = what; this._dpUrl = url;', 'dp = new DPlayer({') && before(rest, 'this._dpIs = what;', 'this._dpSwitchHls(finalUrl,'), '直接换地址的:不是同一集就把进度条清掉,再换');
    ok(before(CD, 'this._saveProgressOnUnload()', 'this._liveActive = false') && before(CD, 'this._saveProgressOnUnload()', 'dp.pause()'), '关播放页:当场记下看到哪,不等晚到的「暂停」');
    ok(/\['loadedmetadata', 'playing'\]\.forEach\(ev => dp\.video\.addEventListener\(ev, \(\) => this\._dpBusy\(false\)\)\);/.test(PL), '新画面来了收起转圈');
    ok((HE.match(/this\._dpBusy\(false\);/g) || []).length === 2 && before(HE, 'this._dpBusy(false);', "'该频道暂时无法播放"), '全部线路都放不了(剧 / 直播):转圈也收');
    ok(/autoPicking \|\| liveTesting\)"\s*class="player-loading-overlay"/.test(HTML) && /'dg-nourl': !currentUrl \}/.test(HTML), '直播试线路时盖「正在加载」;没地址可放时收起中间的播放键');
    ok(/on\('loadedmetadata', \(\) => \{ S\.infoAt = 0; tick\(S\); \}\);\n\s*on\('emptied', \(\) => paintInfo\(S\)\);/.test(HTML), '旧视频卸掉时重画线路信息(清晰度 / 编码 / 码率):不留着上一部的');
    const n = (HTML.match(/this\.currentUrl = /g) || []).length;
    ok(n === 6, '改 currentUrl 的只有这 6 处(4 处清空、play() 里 2 处)—— 新加一处要想清楚进度记到谁名下(_dpUrl)', n);
}

console.log('⑤ 电视版');
ok(/if \(session\) \{ session\.destroy\(\); session = null; \}\n\s*if \(epIdx !== barEp\) \{ barEp = epIdx; bufEl\.style\.width = '0%'; tick\(\); \}/.test(TV) && /\n        var barEp = -1;/.test(TV), '换集:旧的停掉以后进度条、时间当场归零;只换线路不动');

console.log(fail ? `✗ ${pass} 通过, ${fail} 失败` : `✓ 全部 ${pass} 项通过`);
process.exit(fail ? 1 : 0);
