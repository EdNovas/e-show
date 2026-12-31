#!/usr/bin/env node
// 弹幕按片段对齐回归(离线、零外网):node scripts/danmaku-cut-test.mjs
//   平台的剪辑和线路的不是同一个(爱奇艺的《生活大爆炸》是删减版)时,弹幕要一段一段对。
//  ① 纯函数(<dg-dm-cut-core> 在沙箱里真跑):线路时间 → 平台时间、下一处量哪里、找偏移的范围、认不准的不要、时间倒着走的不要
//  ② 整条流程:真的 afpOffline + 真的 dmTime + 真的 dmAuto + 假网络:一集从头播到尾,每条弹幕出现的时刻和画面对不对;
//     碰巧一样长的线路不拿来当参考、和平台一样长 / 别人量过 / 原生播放器 / 省流量一片都不下、缺开头的线路不爆弹幕、挨饿让路、手动加减、换线清掉
//  ③ 服务器模块 lib/dm-cut:官方时长、同一部剧只问一次、交上来的结果校验和合并
//  ④ 真跑 server.js + 假 danmu_api + 假爱奇艺:接口走通、存得住、没登录不给写
//  ⑤ 接线:前后端常量一致
// 改弹幕时间、自动校正、afpOffline 的取片函数、lib/dm-cut 后必跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').split('\r\n').join('\n');
const C = require(path.join(ROOT, 'public/libs/js/ad-clip-core.js'));
const LIB = require(path.join(ROOT, 'lib/dm-cut'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 500))); } };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const tick = () => new Promise(r => setImmediate(r));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const grab = (name) => {
    const m = new RegExp('// <' + name + '>\\n([\\s\\S]*?)\\n\\s*// </' + name + '>').exec(HTML);
    if (!m) { console.log('✗ index.html 里找不到 <' + name + '> 段'); process.exit(1); }
    return m[1];
};
const X = vm.runInNewContext(['dg-dm-resync-core', 'dg-dm-cut-core', 'dg-dm-time-core', 'dg-dm-auto-core'].map(grab).join('\n') + `
;({ DM_CUT, DM_AUTO, dmStripAds, dmCutSame, dmCutAt, dmCutNext, dmCutRings, dmCutScan, dmCutAdd, dmTimeCreate, dmAutoCreate });`, { setTimeout, clearTimeout, console });
const { DM_CUT, dmStripAds, dmCutSame, dmCutAt, dmCutNext, dmCutRings, dmCutScan, dmCutAdd, dmTimeCreate, dmAutoCreate } = X;
const arr = (x) => JSON.parse(JSON.stringify(x));     // 沙箱里的数组原型不同,比较前拍平
const mkStore = (init) => { const data = new Map(Object.entries(init || {})); return { getItem: k => (data.has(k) ? data.get(k) : null), setItem: (k, v) => { data.set(k, String(v)); }, removeItem: k => data.delete(k), data }; };

console.log('① 纯函数');
{
    // 开头多 2 秒;300~310 平台删了 10 秒
    const pts = [[20, -2], [200, -2], [400, -12]];
    ok(dmCutAt(0, pts) === -2 && dmCutAt(100, pts) === 98 && dmCutAt(210, pts) === 208, '头一处之前、中间:按那里的偏移', [dmCutAt(0, pts), dmCutAt(100, pts)]);
    ok(dmCutAt(410, pts) === 398 && dmCutAt(1000, pts) === 988, '最后一处之后:一直用它的偏移');
    const c = (216 + 400) / 2;      // 剪口在两处中间
    ok(dmCutAt(c - 5, pts) === c - 7 && dmCutAt(c, pts) === c - 7 && dmCutAt(c + 4.9, pts) === c - 7 && near(dmCutAt(c + 6, pts), c - 6, 1e-9), '线路多出来的 10 秒:弹幕停在剪口');
    let mono = true; for (let x = 0; x < 600; x += 0.25) if (dmCutAt(x + 0.25, pts) < dmCutAt(x, pts) - 1e-9) mono = false;
    ok(mono, '平台时间不倒着走');
    const lack = [[20, 0], [300, 60]];
    ok(dmCutAt(100, lack) === 100 && dmCutAt(299, lack) === 359, '线路少一段:跳过去', [dmCutAt(100, lack), dmCutAt(299, lack)]);
    ok(dmCutAt(50, []) === 50, '没有结果:原样');

    ok(dmCutSame(0.3) && dmCutSame(1.0) && !dmCutSame(2) && !dmCutSame(-1), '一样长 = 差零点几秒(官方时长是舍掉零头的整秒)');
    let q = dmCutNext([], [], 11, 1400);
    ok(q.x === 20 && arr(q.near).length === 0, '一处都没有:先量开头', q);
    q = dmCutNext([], [], 700, 1400);
    ok(q.x === 708, '从中间续看:先量眼前', q);
    q = dmCutNext([[20, -2]], [], 30, 1400);
    ok(q.x === 220 && arr(q.near).join() === '-2', '接着往后', q);
    ok(dmCutNext([[20, -2], [220, -2]], [], 30, 1400) === null, '前面够用了就歇着');
    q = dmCutNext([[20, -2], [220, -12]], [], 30, 1400);
    ok(q.x > 36 && q.x + 16 < 220 && arr(q.near).join() === '-2,-12', '前后差 10 秒:二分', q);
    ok(dmCutNext([[20, -2], [220, -2.6]], [], 30, 1400) === null, '差不到 1 秒不二分');
    ok(dmCutNext([[20, -2], [50, -12]], [], 30, 300) === null || dmCutNext([[20, -2], [50, -12]], [], 30, 300).x >= 250, '剪口已经夹到 16 秒以内:不再二分');
    q = dmCutNext([], [20], 15, 1400);
    ok(q.x === 59 && q.k === 1 && dmCutNext([], [20, 59], 25, 1400).x === 137 && dmCutNext([], [20], 700, 1400).x === 708, '开头量不出来:越跳越远', q);
    q = dmCutNext([[20, -2], [500, -2]], [220], 30, 1400);
    ok(q.x === 233 && q.k === 1, '中间量不出来:往后挪一点', q);
    ok(dmCutNext([[20, -2], [1160, -2]], [], 1390, 1400) === null, '已经放到最后:不量了');
    q = dmCutNext([[1190, -2]], [], 1200, 1400);
    ok(q.x === 1376 && dmCutNext([[1190, -2]], [1376], 1200, 1400).x === 1363 && dmCutNext([[1330, -2]], [], 1335, 1400) === null, '最后不到一段也量,量不出来往回挪;只剩几十秒就算了', q);

    ok(dmCutRings([-2], 12, 0).length === 2 && dmCutRings([-2], 80, 1).length === 3 && dmCutRings([-2], 80, 1)[2][0] === -110 && dmCutRings([], 80, 0).length === 2, '大范围只在这一带已经有一处没找到时才用');
    q = dmCutNext([[20, -2]], [], 30, 9000);
    ok(q.x === 770 && dmCutNext([[20, -2], [770, -2]], [], 700, 9000) === null && dmCutNext([[20, -2], [770, -2]], [], 731, 9000).x === 1520, '电影:步子按片长放大', q);
    ok(dmCutRings([-2], 12)[0][0] === -16 && dmCutRings([-2], 12)[0][1] === 1, '平台多半是删减版:先往"线路多"的方向找');
    ok(arr(dmCutRings([-2, -12], 12)).join() === '-13,-1,-28,14', '两头都知道:先在中间找');
    ok(dmCutRings([], -140)[0][0] === 125 && dmCutRings([], -140)[0][1] === 155, '线路少一大截:先当缺开头');
    const corr = (a, ao, b, bo, w) => { let d = 0; for (let i = 0; i < w; i++) d += a[ao + i] === b[bo + i] ? 1 : 0; return d / w; };
    const m = dmCutScan([1, 2, 3, 4], [9, 9, 1, 2, 3, 4, 9, 9], 98, 100, -14, 3, corr);
    ok(m && m.h === -1.8 && m.r === 1, '找到的偏移 = 平台时间 − 线路时间', m);
    ok(dmCutScan([1, 2], [1], 0, 0, -1, 1, corr) === null, '参考太短 → null');
    ok(arr(dmCutAdd([[20, -2]], 219.96, -12)).join('|') === '20,-2|220,-12', '放进去按时间排好');
    ok(dmCutAdd([[20, -2], [220, -2]], 120, 150) === null && dmCutAdd([[200, -2]], 210, -40) === null, '平台时间倒着走 = 量错了');
}

console.log('② 整条流程');
const noise = (seed) => { let x = seed >>> 0; const a = new Float32Array(30000); for (let i = 0; i < a.length; i++) { x = (x * 1664525 + 1013904223) >>> 0; a[i] = x / 4294967296; } const o = new Float32Array(a.length); for (let i = 2; i + 2 < a.length; i++) o[i] = ((a[i - 2] + a[i - 1] + a[i] + a[i + 1] + a[i + 2]) / 5) ** 3; return o; };     // 三次方:起伏和真的声音差不多大
const TRACK = noise(7), OTHER = noise(99);
const amp = (t, table) => { const f = Math.max(0, t) * 10, i = Math.floor(f), w = f - i; return (table[i] || 0) + ((table[i + 1] || 0) - (table[i] || 0)) * w; };
const WORKER = 'https://w.test';
// 真的 afpOffline:只换拆包和解码
const afpSrc = (() => {
    const a = HTML.indexOf('if (!window.afpOffline) window.afpOffline = {'), b = HTML.indexOf('// ========== 🗨️ 弹幕样式管理器', a);
    const body = HTML.slice(a + 'if (!window.afpOffline) window.afpOffline = '.length, b);
    return body.slice(0, body.lastIndexOf('};') + 1);
})();
// 一条线路这一集 = 完整内容(0~1400 秒)里的几段
const line = (site, pieces, opt) => {
    const segs = [], url = 'https://' + site + '.test/9/index.m3u8';
    const ep = (opt && opt.ep) || 9;
    for (const [a, b, table] of pieces) for (let t = a; t < b - 1e-6;) { const d = Math.min(6, b - t); segs.push({ d, t, url: 'https://' + site + '.test/' + ep + '/' + segs.length + '.ts', table: table || (opt && opt.table) || TRACK }); t += d; }
    const total = segs.reduce((x, s) => x + s.d, 0);
    return { site, url, segs, total, next: (opt && opt.next) || 0, text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n' + segs.map(s => '#EXTINF:' + s.d.toFixed(3) + ',\n' + s.url).join('\n') + '\n#EXT-X-ENDLIST\n' };
};
const FULL = [[0, 1400]];
const CUT = [[2, 360], [370, 950], [961.5, 1300], [1308, 1398]];      // 平台:开头少 2 秒,中间删 10、11.5 秒,快结束又删 8 秒,最后少 2 秒
// 平台时间 ↔ 内容时间
const p2c = (pieces, p) => { for (const [a, b] of pieces) { if (p < b - a) return a + p; p -= b - a; } return pieces[pieces.length - 1][1] + p; };
const OFFICIAL = 1366, NEXT = 1290;

const mkWorld = (cfg) => {
    const w = { cfg, clock: 1e12, reqs: [], puts: [], gets: 0, logs: [], token: 1, src: 'qiyi', ls: cfg.ls || mkStore(), drawn: [], burst: 0, segFail: new Set() };
    const lines = new Map([cfg.own, ...cfg.refs].map(l => [l.site, l])), segMap = new Map(), reg = [], nb = cfg.near || {};
    [...lines.values(), ...Object.values(nb)].forEach(l => l.segs.forEach(s => segMap.set(s.url, { l, s })));
    const resp = (status, body, url) => ({ ok: status < 300, status, url, text: async () => String(body), arrayBuffer: async () => body });
    const fetchStub = async (u) => {
        w.reqs.push(u); await tick();
        const uo = new URL(u), via = uo.origin === WORKER, target = via ? uo.searchParams.get('url') : u;
        const own = /\/\/own\.test\/(8|10)\/index\.m3u8/.exec(target);
        if (own && nb[own[1]]) return resp(200, nb[own[1]].text, u);
        if (/\/10\/index\.m3u8/.test(target)) { const l = lines.get(new URL(target).hostname.split('.')[0]); return resp(200, '#EXTM3U\n#EXTINF:' + (l.next || NEXT + 0.4) + ',\nx.ts\n', u); }
        if (/\.m3u8/.test(target)) { const l = lines.get(new URL(target).hostname.split('.')[0]); return l ? resp(200, l.text, u) : resp(404, '', u); }
        const hit = segMap.get(target);
        if (!hit || w.segFail.has(hit.l.site)) return resp(404, '', u);
        const buf = new ArrayBuffer(1000); new Uint32Array(buf)[0] = reg.length; reg.push(hit);
        return resp(200, buf, u);
    };
    const video = { paused: false, readyState: 4, currentTime: cfg.at || 0, seeking: false, duration: cfg.own.total, buffered: { length: 1, start: () => 0, end: () => video.currentTime + w.ahead }, addEventListener() { } };
    w.ahead = 40;
    const dan = cfg.dan || Array.from({ length: Math.floor(OFFICIAL / 5) }, (_, i) => ({ time: i * 5 + 1 }));
    const dm = {
        dan, danIndex: 0, showing: true, seeks: 0, options: { time: () => video.currentTime }, clear() { this.danIndex = 0; },
        seek() { this.seeks++; this.clear(); for (let e = 0; e < this.dan.length; e++) { if (this.dan[e].time >= this.options.time()) { this.danIndex = e; break; } this.danIndex = this.dan.length; } },
        // 和 DPlayer 的 frame 一样:一条条往前推
        frame() { let n = 0; for (let t = this.dan[this.danIndex]; t && this.options.time() > parseFloat(t.time);) { w.drawn.push([video.currentTime, t.time]); n++; t = this.dan[++this.danIndex]; } w.burst = Math.max(w.burst, n); }
    };
    w.player = { video, danmaku: dm };
    const ctx = vm.createContext({ fetch: fetchStub, URL, AbortController, performance, console: { log() { }, warn() { } }, setTimeout, clearTimeout, MessageChannel, dp: w.player, crypto: {}, window: {}, navigator: { onLine: true } });
    const A = w.A = vm.runInContext('(' + afpSrc + ')', ctx);
    A._tsToAdts = (u8) => ({ type: 'aac', data: u8, pts: -1, vpts: -1 });
    A._ac = { decodeAudioData: async (buf) => { const { s } = reg[new Uint32Array(buf)[0]], sr = 1000, pcm = new Float32Array(Math.round(s.d * sr)); for (let i = 0; i < pcm.length; i++) pcm[i] = amp(s.t + i / sr, s.table); return { sampleRate: sr, getChannelData: () => pcm }; } };
    w.T = dmTimeCreate({ player: () => w.player, store: () => w.ls, adCore: () => C, adOpt: () => null, adState: () => null, render: v => { w.view = v; } });
    w.T.install(w.player);
    w.g = { off: '', hls: {}, saving: false, proxy: true };
    w.auto = dmAutoCreate({
        time: w.T, now: () => w.clock, store: () => w.ls, log: t => w.logs.push(t), token: () => w.token, afp: () => A, source: () => w.src, curUrl: () => cfg.own.url,
        vue: () => ({ currentSource: { site_key: cfg.own.site }, corsProxyUrl: w.g.proxy ? WORKER : '', currentUrl: cfg.own.url, _introChannel: () => (w.g.proxy ? 'f' : 'r') }),
        toBase: t => t, baseTotal: d => d, strip: t => dmStripAds(t, w.T.runs),
        // 每等一秒 = 播一秒,一秒画 4 帧
        sleep: async (ms) => {
            for (let i = 0; i < 4; i++) { w.clock += ms / 4; if (!video.paused) { video.currentTime += ms / 4000; dm.frame(); } }
            if (w.onSecond) w.onSecond(video.currentTime);
            if (video.currentTime >= cfg.own.total - 1) w.token = 99;      // 播完
            await tick();
        },
        refs: () => cfg.refs.map((l, i) => ({ site: l.site, url: l.url, o: i, i })),
        lens: () => cfg.lens || {}, epUrl: (site, n) => (n === 10 ? 'https://' + site + '.test/10/index.m3u8' : ''), epOwn: (n) => (nb[n] ? 'https://own.test/' + n + '/index.m3u8' : ''),
        cutGet: async (src, len, op) => { w.gets++; w.asked = { src, len }; if (op) { w.ops = (w.ops || 0) + 1; return cfg.op === undefined ? null : cfg.op; } return cfg.get === undefined ? { code: 0, dur: OFFICIAL, alt: { n: 10, dur: NEXT }, ref: '', pts: null } : cfg.get; },
        cutPut: (src, b) => w.puts.push(arr(Object.assign({ src }, b))),
        view: () => ({ off: w.g.off, want: true, hls: w.g.hls, showing: dm.showing, listN: dan.length, total: w.g.hls ? cfg.own.total : 0, dur: video.duration, key: 'T|' + cfg.own.site + '|9|f', proxy: w.g.proxy, saving: w.g.saving, cutBusy: false, paused: video.paused, seeking: false, readyState: 4, currentTime: video.currentTime, ahead: w.ahead }),
    });
    w.play = () => { w.T.begin(w.token, 'T|' + cfg.own.site + '|9', false); w.auto.begin(w.token); };
    w.run = async () => { w.play(); for (let i = 0; i < 400000 && w.token !== 99; i++) { await tick(); if (!w.auto.looping && w.token !== 99) { video.currentTime += 0.25; w.clock += 250; dm.frame(); if (video.currentTime >= cfg.own.total - 1) break; } } await tick(); };
    w.segs = (site) => new Set(w.reqs.filter(u => decodeURIComponent(u).includes('//' + site + '.test/9/') && /\.ts/.test(u))).size;
    // 每条弹幕画出来的时刻,画面放到哪了 vs 这条弹幕本来说的是哪一刻
    w.errs = (pieces) => w.drawn.map(([t, p]) => ({ t, p, e: p2c(cfg.ownPieces || FULL, t) - p2c(pieces, p) }));
    return w;
};
const OWN = line('own', FULL), REF = () => line('plat', CUT, { next: NEXT + 0.4 }), SAME_AS_OWN = (s) => line(s, FULL, { next: 1300 });
{
    ok(near(REF().total, 1366.5, 1e-6), '假世界:平台那个剪辑 1366.5 秒,线路 1400 秒');
    let w = mkWorld({ own: OWN, refs: [SAME_AS_OWN('a'), SAME_AS_OWN('b'), REF()] });
    await w.run();
    const E = w.errs(CUT), late = E.filter(x => x.t > 40), wrong = late.filter(x => Math.abs(x.e) > 1.05);
    // 剪口的位置只夹到十几秒以内,那一小段对不准;别处都要在 1 秒以内
    const atCut = (x) => [365, 955.75, 1304].some(c => Math.abs(x.t - c) < 20);
    ok(late.length > 230 && wrong.every(atCut) && wrong.length <= 9, '从头播到尾:每条弹幕都落在它说的那一刻(剪口边上十几秒除外)', { n: late.length, wrong: wrong.slice(0, 6) });
    const before = E.filter(x => x.t > 1000).map(x => x.t - x.p), raw = Math.max(...before);
    ok(raw > 28, '…不对齐的话后段会快 31 秒', raw);
    ok(w.auto.status().cut.ref === 'plat' && w.puts.length >= 7 && w.puts.every(b => b.src === 'qiyi' && b.len === 1400 && b.ref === 'plat'), '参考线路 = 和平台一样长的那条;每量到一处就交', [w.auto.status().cut.ref, w.puts.length]);
    ok(LIB._internal.cleanPts(w.puts[w.puts.length - 1].pts, 1400, OFFICIAL) !== null, '交上去的结果服务器认');
    ok(w.segs('plat') < REF().segs.length * 0.45 && w.segs('own') < OWN.segs.length * 0.35 && w.segs('a') === 0, '只下要用的片', { plat: w.segs('plat') + '/' + REF().segs.length, own: w.segs('own') + '/' + OWN.segs.length });
    const twice = w.reqs.filter(u => /\.ts/.test(u)); ok(new Set(twice).size === twice.length, '下过的片不重下', twice.length - new Set(twice).size);
    ok(w.view.text === '已自动对齐' && w.view.canReset === false, '设置面板写「已自动对齐」', w.view);
    ok(w.A._busy === false && w.burst <= 1, '不占片头分析的锁;没有一帧画出一大串', w.burst);
    const { pts: full, bad: spots } = w.puts[w.puts.length - 1];

    // 后面的人:服务器给了现成的
    w = mkWorld({ own: OWN, refs: [REF()], get: { code: 0, dur: OFFICIAL, alt: null, ref: 'plat', pts: full, bad: spots } });
    await w.run();
    ok(w.reqs.length === 0 && w.puts.length === 0 && w.errs(CUT).filter(x => x.t > 5 && Math.abs(x.e) > 1.05).every(atCut), '别人量过:一个请求都不发,从头就对', w.reqs.length);
    // iPhone / iPad 原生播放器:照样量
    w = mkWorld({ own: OWN, refs: [REF()] }); w.g.hls = null;
    await w.run();
    ok(w.T.cut && w.T.cut.length >= 7 && w.errs(CUT).filter(x => x.t > 40 && Math.abs(x.e) > 1.05).every(atCut), '原生播放器:一样对得上', w.T.cut);
    // 片头分析占着的时候:不碰它的锁、不叫停它;缓冲薄就等它
    w = mkWorld({ own: OWN, refs: [REF()] }); w.A._busy = true; w.ahead = 40;
    await w.run();
    ok(w.T.cut && w.T.cut.length >= 7 && w.A._busy === true, '片头分析在跑、缓冲够:一起量,锁还是它的', w.T.cut && w.T.cut.length);
    w = mkWorld({ own: OWN, refs: [REF()] }); w.A._busy = true; w.ahead = 20;
    await w.run();
    ok(w.reqs.length === 0 && w.A._busy === true, '片头分析在跑、缓冲不够:等它');
    // 没配 Worker:参考线路的清单直连拿
    w = mkWorld({ own: OWN, refs: [SAME_AS_OWN('a'), REF()] }); w.g.proxy = false;
    await w.run();
    ok(w.T.cut && w.T.cut.length >= 7 && w.reqs.every(u => !u.startsWith(WORKER)) && w.errs(CUT).filter(x => x.t > 40 && Math.abs(x.e) > 1.05).every(atCut), '没配 Worker:直连一样对得上', [w.T.cut && w.T.cut.length, w.reqs.filter(u => u.startsWith(WORKER)).length]);
    // 省流量
    for (const [name, g] of [['省流量', { saving: true }]]) {
        w = mkWorld({ own: OWN, refs: [REF()], get: { code: 0, dur: OFFICIAL, pts: full } }); Object.assign(w.g, g);
        await w.run();
        ok(w.auto.state === 'cache' && w.reqs.length === 0 && w.errs(CUT).filter(x => x.t > 5 && Math.abs(x.e) > 1.05).every(atCut), name + ':用现成的,不下载');
        w = mkWorld({ own: OWN, refs: [REF()] }); Object.assign(w.g, g);
        await w.run();
        ok(w.auto.state === 'off' && w.reqs.length === 0 && w.T.cut === null, name + ':没有现成的就不动');
    }
}
{
    // 有人试过、这个剪辑怎么都对不上:不再试
    let w = mkWorld({ own: OWN, refs: [REF()], get: { code: 0, dur: OFFICIAL, none: 2, pts: null } });
    await w.run();
    ok(w.auto.state === 'off' && w.reqs.length === 0 && !w.ops, '有人试过、怎么都对不上:不动', w.auto.why);
    // 和平台一样长
    w = mkWorld({ own: line('own', CUT), ownPieces: CUT, refs: [REF()] });
    await w.run();
    ok(w.auto.state === 'done' && w.reqs.length === 0 && w.gets === 1 && w.T.cut === null, '线路和平台一样长:只问一次服务器,别的不做', [w.auto.state, w.reqs.length]);
    // 平台时长不知道 / 差太多 / 有人找过没有参考
    for (const [name, get] of [['不知道时长', { code: 0, dur: 0 }], ['接口没有(Vercel)', null], ['差太多', { code: 0, dur: 700 }], ['有人找过、没有参考', { code: 0, dur: OFFICIAL, none: true, pts: null }]]) {
        w = mkWorld({ own: OWN, refs: [REF()], get });
        await w.run();
        ok(w.auto.state === 'off' && w.reqs.length === 0 && w.T.cut === null, name + ':不动', [w.auto.state, w.auto.why]);
    }
    // 碰巧一样长,内容不一样:相邻一集对不上 → 不用
    w = mkWorld({ own: OWN, refs: [line('fake', [[0, 1366.6]], { table: OTHER, next: 1333 }), SAME_AS_OWN('a')] });
    await w.run();
    ok(w.auto.state === 'off' && /没有和平台一样长/.test(w.auto.why) && w.segs('fake') === 0 && w.T.cut === null, '碰巧一样长的线路:相邻一集对不上,不当参考', [w.auto.state, w.auto.why]);
    ok(w.puts.length === 1 && w.puts[0].none === 1, '…告诉服务器没有参考线路,后面的人不用再找', w.puts);
    ok(new Set(w.reqs).size === w.reqs.length, '…每条线路的清单只看一次');
    // 页面量过时长的:对得上的先看,对不上的不看
    w = mkWorld({ own: OWN, refs: [SAME_AS_OWN('a'), SAME_AS_OWN('b'), SAME_AS_OWN('c'), SAME_AS_OWN('d'), REF()], lens: { a: 1400, b: 1400, c: 1400, plat: 1366.5 } });
    await w.run();
    const lists = w.reqs.filter(u => /index\.m3u8/.test(decodeURIComponent(u)) && !/own|10%2F/.test(u)).map(u => decodeURIComponent(u).match(/\/\/(\w+)\.test\/9/)[1]);
    ok(lists.includes('plat') && !lists.some(s => 'abc'.includes(s)), '页面量过的线路不重复看清单', lists);
    // 别的配音:三处都对不上就算了,告诉服务器这个剪辑不用再试
    w = mkWorld({ own: line('own', FULL, { table: OTHER }), refs: [REF()] });
    await w.run();
    ok(w.auto.state === 'off' && /配音/.test(w.auto.why) && w.T.cut === null && w.puts.length === 1 && w.puts[0].none === 2 && w.segs('plat') < 60, '声音完全对不上:试三处就停', [w.auto.why, w.puts, w.segs('plat')]);
    // 参考线路取不到片 → 换一条
    w = mkWorld({ own: OWN, refs: [line('dead', CUT), REF()] }); w.segFail.add('dead');
    await w.run();
    ok(w.auto.status().cut.ref === 'plat' && w.T.cut && w.T.cut.length >= 7, '参考线路取不到片:换一条', w.auto.status().cut.ref);
}
{
    // 缺开头 100 秒、中间又少 40 秒的线路:弹幕往前跳,不能一帧画出一大串
    const SHORT = [[100, 500], [540, 1400]], own = line('own', SHORT), dan = Array.from({ length: 1366 * 2 }, (_, i) => ({ time: i / 2 }));
    const w = mkWorld({ own, ownPieces: SHORT, refs: [REF()], dan });
    await w.run();
    const bad = w.errs(CUT).filter(x => x.t > 40 && Math.abs(x.e) > 1.2 && ![265, 400, 815, 1164].some(c => Math.abs(x.t - c) < 25));
    ok(w.T.cut && w.T.cut.length >= 6 && !bad.length, '缺开头、缺中间的线路也对得上', { pts: w.T.cut, bad: bad.slice(0, 5) });
    ok(w.burst <= 6, '跳过的那一段不会一帧全画出来(每秒 2 条)', w.burst);
}
{
    // 资源站开头多出 100 秒(修复版说明、贴片):头两处量不出来,第三处就找到
    const LONG = [[1400, 1500], [0, 1400]], own = line('own', LONG);
    const w = mkWorld({ own, ownPieces: LONG, refs: [REF()] });
    await w.run();
    const bad = w.errs(CUT).filter(x => x.t > 160 && Math.abs(x.e) > 1.05 && ![465, 1055.75, 1404].some(c => Math.abs(x.t - c) < 20));
    ok(w.T.cut && w.T.cut[0][1] === -102 && !bad.length, '开头多出一大段:照样找得到', { pts: w.T.cut, bad: bad.slice(0, 4), why: w.auto.why });
}
{
    // 录进片源的广告:每条线路片头后面都多一段,平台的时长不算它;广告后面是「第 X 集」画面(各集声音一样)
    const OP = noise(11), AD = noise(12), AD2 = noise(13), CARD = noise(14), C10 = noise(15), C8 = noise(16);
    const ep9 = (ad) => [[0, 100, OP], ...(ad ? [[0, ad, AD]] : []), [0, 7, CARD], [107, 1300]], ep10 = (ad, t) => [[0, 100, OP], ...(ad ? [[0, ad, t || AD2]] : []), [0, 7, CARD], [107, 1250, C10]];
    // 画面在线路上的时刻 → 平台时间:广告里停住,之后差一整段
    const plat = (t, at, ad) => (t <= at ? t : t < at + ad ? at : t - ad);
    const errs = (w, at, ad) => w.drawn.map(([t, p]) => ({ t, p, e: plat(t, at, ad) - p })).filter(x => Math.abs(x.e) > 1.05);
    const mk = (ad, more) => mkWorld(Object.assign({ own: line('own', ep9(ad)), refs: [line('a', ep9(ad), { next: 1290 }), line('b', ep9(ad), { next: 1290 })], get: { code: 0, dur: 1300, alt: { n: 10, dur: 1250 }, pts: null, none: 0 }, op: { n: 9, eps: [{ n: 8, dur: 1200, op: 100 }, { n: 9, dur: 1300, op: 100 }, { n: 10, dur: 1250, op: 100 }] } }, more));
    let w = mk(37.4, { near: { 10: line('own', ep10(42), { ep: 10 }) } });
    await w.run();
    const last = w.puts[w.puts.length - 1];
    ok(w.auto.state === 'done' && last && last.ad === 1 && last.pts.length === 2 && near(last.pts[1][0], 137.4, 0.2) && near(last.pts[1][1], -36.9, 0.2), '片头后面录进 37 秒广告(相邻集的广告不一样):认得出', [w.auto.state, w.auto.why, last]);
    ok(!errs(w, 100, 37.4).filter(x => x.t > 60).length, '…广告里弹幕停住,放完接着出,都落在说的那一刻', errs(w, 100, 37.4).filter(x => x.t > 60).slice(0, 4));
    ok(w.segs('own') < 12 && w.segs('a') === 0 && w.view.text === '已自动对齐', '…只下几片', w.segs('own'));
    ok(LIB._internal.cleanPts(last.pts, last.len, 1300) !== null, '…服务器认这份结果');
    // 相邻集没有广告 / 只有前一集
    w = mk(15.3, { near: { 10: line('own', ep10(0), { ep: 10 }) } }); await w.run();
    ok(w.auto.state === 'done' && near(w.T.cut[1][0], 115.3, 0.2), '相邻那集没录进广告:一样认得出', w.T.cut);
    w = mk(15.3, { near: { 8: line('own', [[0, 100, OP], [0, 30, AD2], [0, 7, CARD], [107, 1200, C8]], { ep: 8 }) } }); await w.run();
    ok(w.auto.state === 'done' && near(w.T.cut[1][0], 115.3, 0.2), '最后一集:拿前一集对', w.T.cut);
    // 相邻那集还带着没去掉的插播,多出来的秒数不准
    w = mk(15.3, { near: { 10: line('own', [[0, 100, OP], [0, 15, AD], [0, 7, CARD], [107, 700, C10], [0, 20, AD2], [700, 1250, C10]], { ep: 10 }) } }); await w.run();
    ok(w.auto.state === 'done' && near(w.T.cut[1][0], 115.3, 0.2), '相邻那集另有插播:按这一集多的秒数再试一次', w.T.cut);
    // 多出来的不在片头后面 → 不动,告诉服务器这个剪辑不用再试
    w = mk(0, { own: line('own', [[0, 100, OP], [0, 7, CARD], [107, 700], [0, 20, AD], [700, 1300]]), near: { 10: line('own', ep10(0), { ep: 10 }) } }); await w.run();
    ok(w.auto.state === 'off' && w.T.cut === null && w.puts.map(b => b.none).join() === '1,2', '多出来的在中间:不动', [w.auto.why, w.puts]);
    // 平台没问到 / 相邻那集拿不到 → 不动,也不记成"对不上"
    w = mk(37.4, { op: null }); await w.run();
    ok(w.auto.state === 'off' && w.T.cut === null && w.puts.every(b => b.none !== 2), '没问到片头结束点:不动,下次再试', [w.auto.why, w.puts]);
    // 头一次没问到(网络抖了一下):过会儿再问,一样认得出
    w = mk(37.4, { near: { 10: line('own', ep10(42), { ep: 10 }) } }); { const good = w.cfg.op; w.cfg.op = null; w.onSecond = (t) => { if (t > 30) w.cfg.op = good; }; } await w.run();
    ok(w.auto.state === 'done' && w.T.cut && w.ops >= 2 && w.ops <= 3, '头一次没问到:过会儿再问', [w.auto.state, w.ops]);
    // 第 1 集没有片头:拿相邻那集的广告在开头找
    const first = [[107, 124], [0, 15.3, AD], [124, 1300]], own1 = line('own', first);
    const op1 = { n: 9, eps: [{ n: 9, dur: 1193, op: 0 }, { n: 10, dur: 1250, op: 100 }] };
    w = mk(0, { own: own1, refs: [], get: { code: 0, dur: 1193, alt: { n: 10, dur: 1250 }, pts: null, none: 1 }, op: op1, near: { 10: line('own', ep10(15.3, AD), { ep: 10 }) } }); await w.run();
    ok(w.auto.state === 'done' && near(w.T.cut[1][0], 17 + 15.3, 0.4) && !errs(w, 17, 15.3).filter(x => x.t > 60).length, '没有片头的集:广告在 17 秒处,找得到', [w.auto.why, w.T.cut]);
    w = mk(0, { own: own1, refs: [], get: { code: 0, dur: 1193, pts: null, none: 1 }, op: op1, near: { 10: line('own', [[0, 100, OP], [0, 15.3, AD], [0, 7, CARD], [107, 700, C10], [0, 20, AD2], [700, 1250, C10]], { ep: 10 }) } }); await w.run();
    ok(w.auto.state === 'done' && near(w.T.cut[1][0], 17 + 15.3, 0.4), '…相邻那集另有插播没去掉,也找得到', w.T.cut);
    w = mk(0, { own: own1, refs: [], get: { code: 0, dur: 1193, pts: null, none: 1 }, op: op1, near: { 10: line('own', ep10(15.3, AD2), { ep: 10 }) } }); await w.run();
    ok(w.auto.state === 'off' && w.T.cut === null, '没有片头、相邻那集又是别的广告:不动', w.auto.why);
    // 后面的人:现成的,不下载、不再量
    w = mk(37.4, { get: { code: 0, dur: 1300, pts: last.pts, ad: 1, none: 0 } }); await w.run();
    ok(w.auto.state === 'cache' && w.reqs.length === 0 && w.puts.length === 0 && !errs(w, 100, 37.4).filter(x => x.t > 5).length, '别人认出来过:直接用', w.reqs.length);
}
{
    // 从中间续看
    const w = mkWorld({ own: OWN, refs: [REF()], at: 700 });
    w.player.danmaku.danIndex = 140;
    await w.run();
    const bad = w.errs(CUT).filter(x => x.t > 740 && Math.abs(x.e) > 1.05 && Math.abs(x.t - 955.75) > 20 && Math.abs(x.t - 1304) > 20);
    ok(!bad.length && w.puts.length >= 4, '从中间续看:先对眼前,再往后', bad.slice(0, 4));
}
{
    // 播放挨饿:让路,不死磕;缓冲回来接着量
    let w = mkWorld({ own: OWN, refs: [REF()] });
    w.onSecond = (t) => { w.ahead = t < 300 ? 3 : 40; };
    await w.run();
    ok(w.T.cut && w.T.cut[0][0] >= 300, '缓冲不够时不下载,够了再量', w.T.cut && w.T.cut[0]);
    // 关掉弹幕停,再打开接着量
    w = mkWorld({ own: OWN, refs: [REF()] });
    let at100 = 0;
    w.onSecond = (t) => { const on = t < 5 || t > 100; if (w.player.danmaku.showing !== on) { w.player.danmaku.showing = on; if (on) w.auto.wake(); else w.auto.halt(); } if (t < 100) at100 = w.reqs.length; };
    await w.run();
    ok(at100 === 0 && w.T.cut && w.T.cut.length >= 6, '关着弹幕不下载,打开接着量', [at100, w.T.cut && w.T.cut.length]);
}
{
    // 手动:以前按整集调过的盖住自动的;对齐以后再点 = 在它上面加减,记得住
    const ls = mkStore({ donggua_dm_offset: JSON.stringify({ 'k:T|own|9': { v: -2.5, at: 1 } }) });
    let w = mkWorld({ own: OWN, refs: [REF()], ls });
    await w.run();
    ok(w.gets === 0 && w.reqs.length === 0 && w.T.offset === -2.5 && w.T.cut === null, '以前手动调过的集:照用,不量');
    const pts = [[20, -2], [420, -12]];
    w = mkWorld({ own: OWN, refs: [REF()], get: { code: 0, dur: OFFICIAL, pts } });
    w.play(); for (let i = 0; i < 40; i++) await tick();
    ok(near(w.T.map(500), 488, 1e-6), '对齐以后', w.T.map(500));
    w.T.step(-1);
    ok(near(w.T.map(500), 487, 1e-6) && near(w.T.map(100), 97, 1e-6) && w.view.text === '弹幕推后 1 秒', '再点推后 1:整集都再晚 1 秒,对齐还在', [w.T.map(500), w.T.map(100), w.view.text]);
    const w2 = mkWorld({ own: OWN, refs: [REF()], get: { code: 0, dur: OFFICIAL, pts }, ls: w.ls });
    w2.play(); for (let i = 0; i < 40; i++) await tick();
    ok(near(w2.T.map(500), 487, 1e-6), '下次打开还记得(在对齐上面再晚 1 秒)', w2.T.map(500));
    w2.T.resetManual();
    ok(near(w2.T.map(500), 488, 1e-6) && w2.view.text === '已自动对齐', '重置:回到自动对齐');
    // 换线 / 换集:清掉
    w2.token = 2; w2.T.begin(2, 'T|x|9', false);
    ok(w2.T.cut === null && w2.T.map(500) === 500 && w2.T.setCut(pts, 1) === false, '换线马上清掉;上一次播放晚到的结果不要');
    w.token = w2.token = 99; await tick();
}

console.log('③ lib/dm-cut');
{
    let calls = [];
    const eps = Array.from({ length: 3 }, (_, i) => ({ playUrl: 'http://www.iqiyi.com/v_ep' + (i + 1) + 'abc.html', duration: '2' + i + ':10', order: i + 1, contentType: 1, tvId: 100001 + i }));
    const get = async (u) => {
        calls.push(u);
        if (/decode\/ep/.test(u)) return { code: '0', data: 100000 + +u.match(/ep(\d)/)[1] };
        if (/decode\/movie/.test(u)) return { code: '0', data: 555555 };
        if (/decode\//.test(u)) return { code: '1' };
        if (/baseinfo\/555555/.test(u)) return { data: { durationSec: 6000, albumId: 555555 } };
        if (/baseinfo/.test(u)) { const k = +u.match(/10000(\d)/)[1]; return { data: { durationSec: 1210, albumId: 9, startTime: k === 3 ? -1 : 100 + k } }; }
        return { data: { epsodelist: eps.concat({ playUrl: 'http://www.iqiyi.com/v_trailer1.html', duration: '0:30', order: 4, contentType: 3 }) } };
    };
    const mem = new Map(), kv = { get: k => (mem.has(k) ? JSON.parse(mem.get(k)) : null), set: (k, v) => mem.set(k, JSON.stringify(v)) };
    let clock = 1e12;
    const L = LIB.createDmCut({ get, kv, now: () => clock });
    let r = await L.official('https://www.iqiyi.com/v_ep2abc.html?x=1');
    ok(r.dur === 1270 && r.n === 2 && r.alt.n === 3 && r.alt.dur === 1330, '官方时长 + 相邻一集(后一集优先)', r);
    const n0 = calls.length;
    r = await L.official('http://www.iqiyi.com/v_ep3abc.html');
    ok(r.dur === 1330 && r.alt.n === 2 && calls.length === n0, '同一部剧别的集不用再问;最后一集拿前一集核', [r, calls.length - n0]);
    calls = [];
    const two = await Promise.all([L.official('https://www.iqiyi.com/v_movie1.html'), L.official('https://www.iqiyi.com/v_movie1.html')]);
    ok(two[0].dur === 6000 && two[0].alt === null && calls.length === 2, '电影;同时问合并成一次', [two[0], calls.length]);
    // 片头结束点:这一集和前后各一集,问过的不再问
    calls = [];
    let op = await L.openings('https://www.iqiyi.com/v_ep2abc.html');
    ok(op.map(e => e.n + ':' + e.dur + ':' + e.op).join() === '1:1210:101,2:1270:102,3:1330:0' && calls.length === 3, '片头结束点:前后各一集;没标的是 0', [op, calls.length]);
    calls = []; op = await L.openings('https://www.iqiyi.com/v_ep1abc.html');
    ok(op.length === 2 && calls.length === 0 && (await L.openings('https://www.iqiyi.com/v_movie1.html')).length === 0, '…问过的不再问;电影没有');
    ok(await L.official('https://v.qq.com/x/cover/a/b.html') === null && await L.official('https://www.iqiyi.com/v_nosuch.html') === null, '别的平台 / 查不到 → null');
    const T0 = LIB._internal.toSec; ok(T0('19:21') === 1161 && T0('1:02:03') === 3723 && T0(90.4) === 90 && T0('x') === 0, '时长写法');

    const K = '剧|第1集|qiyi', good = [[20, -2], [220, -2.3], [420, -12]];
    ok(L.save(K, { len: 1400, ref: 'plat', pts: good }).error === 'unknown episode', '没问过时长的集不收');
    L.note(K, { dur: 1374, alt: { n: 2, dur: 1290 } });
    ok(L.save(K, { len: 1400, ref: 'plat', pts: good }, '剧').ok && L.read(K, 1400.4).pts.length === 3 && L.read(K, 1410) === null, '存下来;总长差零点几秒算同一个剪辑');
    ok(L.hint('剧') === 'plat', '记住这部剧好用的参考线路');
    for (const [name, b] of [['倒着走', [[20, -2], [40, -60]]], ['落在片子外面', [[1395, -2]]], ['平台时间是负的', [[20, -30]]], ['超出平台结尾', [[1380, 5]]], ['不是数', [['a', 1]]], ['空的', []], ['太多', Array.from({ length: 70 }, (_, i) => [i * 19, -2])], ['不是数组', { 0: 1 }]]) ok(L.save(K, { len: 1400, pts: b }).error === 'bad points', '不收:' + name);
    ok(L.save(K, { len: NaN, pts: good }).error === 'bad len' && L.save(K, { len: 1e9, pts: good }).error === 'bad len', '不收:总长不对');
    L.save(K, { len: 1400, pts: [[21, -9], [620, -12], [1000, -23.5]] });
    let got = L.read(K, 1400).pts;
    ok(got.length === 5 && got[0][1] === -2, '合并:量过的地方不被盖掉,只补新的', got);
    L.save(K, { len: 1400, pts: [[300, 400]] });
    ok(L.read(K, 1400).pts.length === 5, '合起来时间会倒着走的不要');
    ok(L.save(K, { len: 1380, pts: good, ad: 1 }).error === 'bad points' && L.save(K, { len: 1390, pts: [[84, 0], [116, -15.5]], ad: 1 }).ok && L.read(K, 1390).ad === 1, '录进了广告的:只收两处,记下标记');
    L.save(K, { len: 1390, ref: 'plat', pts: [[20, -1], [300, -2]] });
    ok(!L.read(K, 1390).ad && L.read(K, 1390).pts[0][1] === -1 && L.save(K, { len: 1390, pts: [[84, 0], [116, -15.5]], ad: 1 }).ok && L.read(K, 1390).pts.length === 2 && !L.read(K, 1390).ad, '…后来有人对着参考线路量过:用量的,不再被盖回去');
    ok(L.setEps(K, [{ n: 1, dur: 1374, op: 99 }]).eps[0].op === 99 && L.known(K).eps.length === 1 && L.setEps('没问过', []) === null, '片头结束点跟着这一集存');
    L.save(K, { len: 1138, ref: '<b>', pts: [[20, 0]] });
    ok(L.read(K, 1138).ref === '' && L.read(K, 1400).pts.length === 5, '不同剪辑分开存;奇怪的线路名不收');
    for (let i = 0; i < 15; i++) { clock += 1000; L.save(K, { len: 1200 + i * 5, pts: [[20, 0]] }); }
    ok(L.known(K).cuts.length === 12, '一集最多记 12 个剪辑');
    L.save(K, { len: 1270, pts: [[20, 0]], bad: [300, 300.5, 'x', -4, 9999, 340] }); L.save(K, { len: 1270, pts: [[20, 0]], bad: [341, 500] });
    ok(L.read(K, 1270).bad.join() === '300,340,500', '量不出来的位置一起存、合并', L.read(K, 1270).bad);
    ok(!L.noRef(L.known(K), 1300) && L.save(K, { len: 1300, none: 2 }).ok && L.noRef(L.known(K), 1300.3) && !L.noRef(L.known(K), 1310), '声音对不上:只管这个剪辑');
    ok(L.save(K, { len: 1400, none: 1 }).ok && L.noRef(L.known(K), 1310), '没有参考线路:哪个剪辑都不用再找');
    clock += 25 * 3600e3; ok(!L.noRef(L.known(K), 1300), '…都只记一天');
    ok(L.note('没有|1|qiyi', null).dur === 0 && L.known('没有|1|qiyi').dur === 0, '查过没有也记下');
}

console.log('④ 真跑 server.js');
{
    const upstream = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        res.setHeader('Content-Type', 'application/json');
        const anime = u.searchParams.get('anime') || '';
        const eps = (tag, host) => [1, 2, 3].map(i => ({ episodeId: i, episodeTitle: '【' + tag + '】 第' + i + '集', url: host + i + 'abc.html' }));
        if (u.pathname.endsWith('/search/episodes')) { calls.search++; return res.end(JSON.stringify({ animes: anime === '没有剧' ? [] : [{ animeTitle: anime + '(2007)【电视剧】from qq', episodes: eps('qq', 'https://v.qq.com/x/cover/abcdef/ep') }, { animeTitle: anime + '(2007)【电视剧】from iqiyi', episodes: eps('qiyi', 'https://www.iqiyi.com/v_ep') }] })); }
        res.end(JSON.stringify({ count: 2, comments: [{ p: '1,1,16777215,x', m: 'a' }, { p: '900,1,16777215,x', m: 'b' }] }));
    });
    const calls = { search: 0 };
    await new Promise(r => upstream.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-cut-'));
    for (const f of ['server.js', 'db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'public')); fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'public/index.html'));
    // 假爱奇艺:只拦 pcw-api 的请求
    fs.writeFileSync(path.join(tmp, 'pre.cjs'), `const axios = require('axios'), g = axios.get.bind(axios);
axios.get = (u, o) => { if (!/pcw-api/.test(u)) return g(u, o); console.log('[假爱奇艺] ' + u);
  if (/decode/.test(u)) return Promise.resolve({ data: { data: 100001 } });
  if (/baseinfo/.test(u)) return Promise.resolve({ data: { data: { durationSec: 1210, albumId: 9, startTime: 99 } } });
  return Promise.resolve({ data: { data: { epsodelist: [1, 2, 3].map(i => ({ playUrl: 'http://www.iqiyi.com/v_ep' + i + 'abc.html', duration: '2' + i + ':10', order: i, contentType: 1, tvId: 100000 + i })) } } }); };`);
    const port = 20000 + Math.floor(Math.random() * 20000), base = 'http://127.0.0.1:' + port;
    const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
    let log = '', srv = null;
    const boot = async (extra) => {
        srv = spawn(process.execPath, ['-r', path.join(tmp, 'pre.cjs'), 'server.js'], { cwd: tmp, env: Object.assign({}, process.env, { NODE_PATH, PORT: String(port), CACHE_TYPE: 'sqlite', DANMU_API_URL: 'http://127.0.0.1:' + upstream.address().port, DANMU_API_TOKEN: 'tk', ACCESS_PASSWORD: '', ADMIN_TOKEN: '', LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', CORS_PROXY_URL: '', REMOTE_DB_URL: '', TITLE_INDEX_DISABLE: '1' }, extra), stdio: ['ignore', 'pipe', 'pipe'] });
        srv.stdout.on('data', d => { log += d; }); srv.stderr.on('data', d => { log += d; });
        for (let i = 0; i < 150; i++) { await sleep(100); try { if ((await fetch(base + '/api/config')).ok) return; } catch (e) { } }
        throw new Error('没起来 ' + log.slice(-800));
    };
    const stop = async () => { if (!srv) return; const p = new Promise(r => srv.once('exit', r)); srv.kill(); await p; srv = null; };
    const get = async (id, len, src) => (await fetch(base + '/api/danmaku/cut?id=' + encodeURIComponent(id) + '&src=' + (src || 'qiyi') + '&len=' + len)).json();
    const post = async (b) => { const r = await fetch(base + '/api/danmaku/cut', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return { s: r.status, j: await r.json() }; };
    const ID = '美剧第一季|第02集|v8|k:tv|y:2007|n:3', P = [[20, -2], [220, -12]];
    try {
        await boot({});
        let r = await get(ID, 1295.5);
        ok(r.dur === 1330 && r.alt && r.alt.n === 3 && r.pts === null && r.none === 0 && r.eps === null, '问得到平台这一集多长(挑的是爱奇艺那条,不是腾讯)', r);
        const n1 = calls.search, a1 = (log.match(/假爱奇艺/g) || []).length;
        await get('美剧第一季|第03集|v8|k:tv|y:2007|n:3', 1295);
        ok(calls.search === n1 && (log.match(/假爱奇艺/g) || []).length === a1, '同一部剧的下一集:不再搜、不再问爱奇艺');
        r = await (await fetch(base + '/api/danmaku/cut?id=' + encodeURIComponent(ID) + '&src=qiyi&len=1295&op=1')).json();
        ok(r.n === 2 && r.eps && r.eps.map(e => e.n + ':' + e.op).join() === '1:99,2:99,3:99', '要片头结束点:带上前后各一集', r);
        ok((await post({ id: ID, src: 'qiyi', len: 1345, pts: [[83, 0], [114, -14.5]], ad: 1 })).j.ok && (await get(ID, 1345)).ad === 1, '交「录进了广告」的结果,后面的人看得到标记');
        r = await post({ id: ID, src: 'qiyi', len: 1360, ref: 'plat', pts: P });
        ok(r.s === 200 && r.j.ok, '交结果', r);
        r = await get(ID, 1360.2);
        ok(r.pts && r.pts.length === 2 && r.ref === 'plat', '后面的人拿得到', r);
        ok((await get(ID, 1500)).pts === null && (await get(ID, 1500)).ref === 'plat', '别的剪辑不给,但告诉它哪条线路当参考好用');
        ok((await post({ id: ID, src: 'qiyi', len: 1360, pts: [[20, -900]] })).s === 400 && (await post({ id: ID, src: 'qq', len: 1360, pts: P })).s === 400 && (await post({})).s === 400, '乱交的不收');
        ok((await get(ID, 1360, 'qq')).dur === 0 && (await get('没有剧|第1集|v8|k:tv', 1300)).dur === 0 && (await get('综艺|第20260101期|v8|k:variety', 5000)).dur === 0, '别的平台 / 搜不到 / 日期式综艺:不管');
        await stop();
        await boot({ ACCESS_PASSWORD: 'x' });
        r = await get(ID, 1360);
        ok((await post({ id: ID, src: 'qiyi', len: 1360, pts: P })).s === 401, '有密码的站:没登录不能交');
        ok(r.pts && r.pts.length === 2, '重启后还在', r);
    } catch (e) { fail++; console.log('  ✗ 异常: ' + (e && e.stack || e) + '\n' + log.slice(-600)); } finally {
        await stop(); upstream.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
    }
}

console.log('⑤ 接线');
{
    const srv = /const DM_CUT_SRC = new Set\(\[([^\]]*)\]\)/.exec(SERVER_SRC)[1].replace(/['\s]/g, '').split(',').sort().join();
    ok(Object.keys(DM_CUT.SRC).sort().join() === srv, '前后端认的平台一样', [Object.keys(DM_CUT.SRC), srv]);
    ok(LIB._internal.WIN === DM_CUT.WIN, '一处量多少秒,前后端一样');
    ok(/if \(DM_CUT\.SRC\[src\] === 1\) return s\.follow\(alive, src\);/.test(HTML), '来源是这些平台时走按片段对齐');
    ok(/cutGet: async \(src, len, op\) => \{[\s\S]{0,500}\/api\/danmaku\/cut\?id=/.test(HTML) && /cutPut: \(src, b\) => \{[\s\S]{0,300}\/api\/danmaku\/cut/.test(HTML), '问 / 交都走 /api/danmaku/cut');
    ok(/x = t - \(dmTime\.map\(x, dp\.plugins && dp\.plugins\.hls\) - x\)/.test(HTML), '评论里点一条跳过去:按那一处的差倒推');
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
