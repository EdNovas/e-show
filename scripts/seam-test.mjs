#!/usr/bin/env node
// 假断点就地接上(<dg-seam-core>,网页 / 电视版逐字同一段):node scripts/seam-test.mjs
//   资源站把一集切成几十上百段再拼回来,段间都打 DISCONTINUITY,时间戳其实接着 → hls.js 每个断点画面多停 60~75ms(「一两分钟卡一下」)。
//   ① 接得上的合成一段  ② 真广告 / 拖动 / 直播 / 认不出的照旧  ③ 跳插播照样认得出广告  ④ 接线 + 仓库里那份 hls.js 有这个入口
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const HTML = read('public/index.html'), PLAY = read('public/tv/play.js'), C = createRequire(import.meta.url)(path.join(ROOT, 'public/libs/js/ad-clip-core.js'));
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  ->  ' + JSON.stringify(extra).slice(0, 400) : '')); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b });
const cut = t => { const m = /[ \t]*\/\/ <dg-seam-core>\n([\s\S]*?)\n\s*\/\/ <\/dg-seam-core>/.exec(t); return m ? m[1].split('\n').map(l => l.trim()).join('\n') : ''; };
const web = cut(HTML), tv = cut(PLAY);
ok(web.length > 500, '网页里抽得出 <dg-seam-core>');
ok(web === tv, '网页和电视版逐字一样(只差缩进)');
const watch = new Function(web + '\nreturn dgSeamWatch;')();

// groups = [{ n 片数, dur 每片秒, pts 这一段第一片的时间戳, w 宽, codec, apts 声音比画面早多少, a0 声音另外偏多少 }];payload 直接带着「读出来的开头」
const mk = (groups, o = {}) => {
    const fr = []; let t = 0, sn = o.sn0 || 0;
    groups.forEach((g, gi) => { for (let k = 0; k < g.n; k++) { const h = { pts: g.pts + k * (g.real || g.dur), width: g.w || 1920, height: (g.w || 1920) === 1920 ? 1080 : 720, codec: g.codec || 'avc', apts: g.noAudio ? null : g.pts + k * (g.real || g.dur) - 0.06 + (g.a0 || 0) }; fr.push({ type: 'main', level: 0, sn: sn++, cc: g.cc != null ? g.cc : gi, start: t, duration: g.dur, h }); t += g.dur; } });
    const pushed = [], proto = { _handleFragmentLoadProgress(d) { pushed.push([d.frag.sn, d.frag.cc]); if (o.parse !== false && this.initPTS[d.frag.cc] === undefined) this.initPTS[d.frag.cc] = 1; d.frag.duration += 0.06; return 'R'; } };
    const sc = Object.assign(Object.create(proto), { initPTS: [] }), hls = { streamController: sc, levels: [{ details: { live: !!o.live, fragments: fr } }] };
    let reads = 0;
    const st = watch(hls, o.probe || (p => { reads++; return p.h; }));
    const load = i => sc._handleFragmentLoadProgress({ frag: fr[i], part: null, payload: o.payload ? o.payload(fr[i]) : { h: fr[i].h } });
    return { fr, hls, sc, st, pushed, load, all: () => { for (let i = 0; i < fr.length; i++) load(i); }, cc: () => { const s = []; for (const f of fr) if (s[s.length - 1] !== f.cc) s.push(f.cc); return s; }, reads: () => reads };
};
const run = (n, len, dur, p0 = 1.4) => Array.from({ length: n }, (_, i) => ({ n: len, dur, pts: p0 + i * len * dur }));   // 一条接着的流切成 n 段

console.log('① 接得上 → 合成一段');
{
    const x = mk(run(40, 5, 4)); x.all();
    eq([x.cc(), x.st.merged, x.st.kept], [[0], 39, 0], '如意那种每 5 片一个断点:39 个假断点全接上');
    ok(x.pushed.every(p => p[1] === 0), '…每一片交给 hls.js 时编号已经改好(它就当普通的下一片接)', x.pushed.slice(0, 8));
    ok(x.reads() <= 40 * 2, '…只读断点两边那两片,别的不读', x.reads());
    eq(x.load(0), 'R', '…原来的处理照常跑、返回值原样');
    const y = mk([{ n: 3, dur: 2, pts: 1.4 }, { n: 1, dur: 2, pts: 7.4 }, { n: 1, dur: 2, pts: 9.4 }, { n: 6, dur: 2, pts: 11.4 }]); y.all();
    eq(y.cc(), [0], '只有一片的段也接得上');
    const z = mk([{ n: 5, dur: 4, real: 4.004, pts: 1.4 }, { n: 5, dur: 4, real: 4.004, pts: 1.4 + 20.02 }]); z.all();
    eq(z.cc(), [0], '清单写 4.000、实际 4.004:照样接(按挨着的两片算,不会越积越多)');
    const w = mk([{ n: 2, dur: 4, pts: 95443.717689 - 7 }, { n: 2, dur: 4, pts: 1 }]); w.all();
    eq(w.cc(), [0], '时间戳绕回 0 那一下也接得上');
    const v = mk([{ n: 2, dur: 4, pts: 1.4, noAudio: true }, { n: 2, dur: 4, pts: 9.4, noAudio: true }]); v.all();
    eq(v.cc(), [0], '读不到声音时间戳的只看画面');
}

console.log('② 不该动的照旧');
{
    const ad = [{ n: 25, dur: 4, pts: 1.4 }, { n: 5, dur: 4, pts: 1.45, w: 1280 }, { n: 25, dur: 4, pts: 101.4 }, { n: 25, dur: 4, pts: 201.4 }];
    let x = mk(ad); x.all();
    eq([x.cc(), x.st.merged, x.st.kept], [[0, 1, 2], 1, 2], '正片 | 广告 | 正片:两边的断点都留着,后面正片之间的假断点接上');
    x = mk([{ n: 3, dur: 4, pts: 1.4 }, { n: 3, dur: 4, pts: 1.4 + 12 + 20 }]); x.all(); eq(x.cc(), [0, 1], '时间戳差一段(时钟跳了 20 秒)→ 留');
    x = mk([{ n: 3, dur: 4, pts: 1.4 }, { n: 3, dur: 4, pts: 13.4, w: 1280 }]); x.all(); eq(x.cc(), [0, 1], '时间戳接得上但分辨率变了 → 留');
    x = mk([{ n: 3, dur: 4, pts: 1.4 }, { n: 3, dur: 4, pts: 13.4, codec: 'hevc' }]); x.all(); eq(x.cc(), [0, 1], '编码变了 → 留');
    x = mk([{ n: 3, dur: 4, pts: 1.4 }, { n: 3, dur: 4, pts: 13.4, a0: 0.9 }]); x.all(); eq(x.cc(), [0, 1], '画面接得上、声音差 0.9 秒 → 留');
    x = mk(run(4, 5, 4), { live: true }); x.all(); eq(x.cc(), [0, 1, 2, 3], '直播不动');
    x = mk(run(4, 5, 4), { probe: () => null }); x.all(); eq([x.cc(), x.st.merged], [[0, 1, 2, 3], 0], '读不出时间戳(加密 / fMP4)→ 不动');
    x = mk(run(4, 5, 4), { probe: () => { throw new Error('x'); } }); x.all(); eq([x.cc(), x.pushed.length], [[0, 1, 2, 3], 20], '读的时候出错 → 不动,分片照常交给 hls.js');
    x = mk(run(6, 5, 4)); for (let i = 0; i < 7; i++) x.load(i); for (let i = 20; i < 30; i++) x.load(i);
    eq(x.cc(), [0, 2, 3, 4], '拖动进度落到的那一段自己起头(不和拖动前的接),之后的接着合');
    x.load(18); x.load(19); x.load(20); eq(x.fr[20].cc, 4, '往回放到以前放过的那一段 → 不改它(缓冲里已经按它的编号排好了)');
    x = mk(run(3, 5, 4)); x.fr.forEach((f, i) => { f.level = i < 5 ? 0 : 1; }); x.hls.levels[1] = x.hls.levels[0]; x.all(); eq(x.fr[5].cc, 1, '换了一档画质 → 不接');
    eq([watch(null, () => 0), watch({ streamController: {} }, () => 0), watch({ streamController: { _handleFragmentLoadProgress() { }, initPTS: [] } }, undefined)], [null, null, null], 'hls.js 没有这个入口 / 没有读时间戳的函数 → 什么都不做');
}

console.log('③ 跳插播照样认得出广告');
{
    // 如意:每 5 片一段,第 30 段是 20 秒广告(1280、时间戳重新开始),正片时钟停在广告前(跨过广告接着走)
    const g = run(60, 5, 4); for (let i = 30; i < 60; i++) g[i].pts -= 20; g[30] = { n: 5, dur: 4, pts: 1.45, w: 1280 };
    const plan = x => { const gs = C.groupsFromFrags(x.fr), at = c => x.fr.find(f => f.cc === c); return { n: gs.length, cuts: C.planCuts(gs, c => { const f = at(c); return f.h.width + 'x' + f.h.height; }, null, { offOf: c => { const f = at(c); return f.h.pts - f.start; } }).map(c => [Math.round(c.start), Math.round(c.dur)]) }; };
    const before = plan(mk(g)), x = mk(g); for (let i = 0; i < x.fr.length; i++) { const d = x.fr[i].duration; x.load(i); x.fr[i].duration = d; }
    eq(before, { n: 60, cuts: [[600, 20]] }, '没合之前:60 段,认得出 600 秒处那 20 秒广告');
    eq(plan(x), { n: 3, cuts: [[600, 20]] }, '合完:正片 | 广告 | 正片 3 段,广告照样认得出、位置不变');
    // 播放前已经把广告剪掉的清单:编号跳一格,正片时钟原样接上 → 接缝也接上
    const y = mk([{ n: 10, dur: 4, pts: 1.4, cc: 0 }, { n: 10, dur: 4, pts: 41.4, cc: 2 }]); y.all();
    eq(y.cc(), [0], '剪掉广告留下的接缝(编号跳了一格、时间戳接着)也接上');
}

console.log('④ 接线');
{
    const n = (t, re) => (t.match(re) || []).length;
    eq(n(HTML, /try \{ dgSeamWatch\(hls, window\.AdClipCore && AdClipCore\.probeTs\); \} catch \(e\) \{ \}/g), 2, '网页:播放页和竖屏刷两处建播放器都挂');
    const a = HTML.indexOf('try { dgSeamWatch(hls, window.AdClipCore'), b = HTML.indexOf('window._dgHlsCustomType = function');
    ok(HTML.slice(b).indexOf('dgSeamWatch(hls') < HTML.slice(b).indexOf('hls.loadSource(video.src)') && a > 0, '网页:在 loadSource 之前挂');
    ok(/try \{ dgSeamWatch\(hls, window\.AdClipCore && window\.AdClipCore\.probeTs\); \} catch \(e\) \{ \}[\s\S]{0,6000}hls\.loadSource\(url\);/.test(PLAY), '电视:在 loadSource 之前挂');
    ok(/ad-clip-core\.js/.test(read('public/tv/index.html')), '电视页载入了读时间戳的 ad-clip-core.js');
    const lib = read('public/libs/js/hls.min.js');
    ok(/\._handleFragmentLoadProgress=function\(t\)\{var e,/.test(lib) && /\b\w+\._handleFragmentLoadProgress\(e\)/.test(lib) && /this\.initPTS\[r\.cc\]/.test(lib) && /\.streamController=/.test(lib), '仓库里的 hls.js 还是这个入口、按 cc 取 initPTS(升级 hls.js 时这条会提醒)');
    ok(/!\(\w+&&\w+\.cc===\w+\.cc\)/.test(lib), 'hls.js 按编号(cc)变没变判断是不是断点', (lib.match(/.{30}\.cc===.{20}/g) || []).slice(0, 4));
}
console.log((fail ? 'FAILED: ' : 'ALL PASSED: ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
