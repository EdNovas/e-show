#!/usr/bin/env node
// 卡顿换线回归(离线、零网络):
//   node scripts/stall-switch-test.mjs
//  ① <dg-stall-core>(网页)在沙箱里跑判定表:卡满 15 秒 / 2 分钟卡 3 次 → 换;小抖动、隔太开、拖动后、暂停、后台、断网、前面有缓冲、起播 8 秒内 → 不换
//  ② 分片速度:fragRate / fragSlow / fragMid
//  ③ 和电视版 public/tv/play.js stallStep 同一套规则:同一批场景两边结果逐条相同(改一处两处同步)
//  ④ 接线:switchSource 起看门狗、hls FRAG_LOADED 挂 _stallFrag、换线前存进度、最多换 2 次、候选不含视频慢 / 没这一集的
//  ⑦ 网页 _stall* 在沙箱里真跑:继续观看走 play() 也起看门狗、暂停 / 后台不按慢片换、换线接着确切位置(开头 1 分钟 / 结尾 2 分钟)、
//     换源等详情时不记不换、离线副本不记速度;OfflineLoader 从本地库给的片(没缓存完 / 下载失败留下的分段)也不记
//  ⑧ 视频测速实跑(含播放时后台测:开播照测、让着播放、768KB 封顶、不问服务器要详情)
//  ⑨ 播放时在后台测其余线路:判定表(网页 / 电视同一条)、接线、_segBg* 沙箱实跑(顺序 / 跳过 / 让给播放 / 流量上限 / 不在指针下面换位)
// 改卡顿判定、hls 配置、换源逻辑后必跑。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const PLAY = fs.readFileSync(path.join(ROOT, 'public/tv/play.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), msg, { got: a, want: b });

const coreM = /\/\/ <dg-stall-core>\n([\s\S]*?)\n\s*\/\/ <\/dg-stall-core>/.exec(HTML);
if (!coreM) { console.log('✗ index.html 里找不到 <dg-stall-core> 段'); process.exit(1); }
const W = vm.runInNewContext(coreM[1] + '\n;DgStall;', { Math, Number, JSON });
// 电视版:play.js 在最小沙箱里跑,取 _pure
const tvBox = { TV: { each(a, f) { for (let i = 0; i < (a ? a.length : 0); i++) f(a[i], i); }, log() { }, api: {} }, window: {}, document: {}, navigator: {}, location: { href: 'https://x/tv/', hostname: 'x', protocol: 'https:' }, setTimeout, clearTimeout, setInterval, clearInterval, console };
tvBox.window = tvBox;
vm.runInNewContext(PLAY, tvBox, { filename: 'play.js' });
const T = tvBox.TV.play._pure;

// 每 500ms 一拍;segs = [[持续 ms, { moving, ahead, paused, hidden, offline, jump, seeking }]]
const sim = (core, segs, start = 60000) => {
    const st = core.stallNew(); let n = 0, t = 50, out = null;
    for (const [ms, s] of segs) {
        for (let k = 0; k < ms; k += 500) {
            n += 500;
            if (s.jump && k === 0) t += s.jump; else if (s.moving) t += 0.5;
            const d = core.stallStep(st, { now: n, t, paused: !!s.paused, seeking: !!(s.seeking && (k === 0 || s.stuck)), ended: false, rate: s.rate || 1, hidden: !!s.hidden, offline: !!s.offline, ahead: s.ahead == null ? (s.moving ? 20 : 0) : s.ahead, sinceStart: start + n });
            if (d && !out) out = d + '@' + n;
        }
    }
    return out;
};
const play = ms => [ms, { moving: true }], stall = ms => [ms, {}];
const atRate = (rate, segs) => segs.map(([ms, s]) => [ms, Object.assign({ rate }, s)]);
const HICCUPS = [play(5000), stall(1500), play(5000), stall(1500), play(5000), stall(1500), play(5000), stall(1500)];
const CASES = [
    ['卡不到 15 秒:不换', [play(5000), stall(15000)], null],
    ['一次卡满 15 秒 → long', [play(5000), stall(15500)], 'long'],
    ['2 分钟里卡 3 次(每次 ≥2 秒)→ often', [play(5000), stall(2500), play(5000), stall(2500), play(5000), stall(2500)], 'often'],
    ['每次不到 2 秒的小抖动不算', HICCUPS, null],
    ['⚡ 2 倍速:同样的抖动(每次满 1 秒)就算 → often', atRate(2, HICCUPS), 'often'],
    ['⚡ 1.25 倍速:要满 1.6 秒才算', atRate(1.25, HICCUPS), null],
    ['慢放 0.5 倍:和 1 倍一样要满 2 秒', atRate(0.5, HICCUPS), null],
    ['隔得太开(2 分钟窗口外)不算', [play(5000), stall(2500), play(65000), stall(2500), play(60000), stall(2500)], null],
    ['拖动 / 跳广告后 4 秒内的缓冲不算', [play(5000), [500, { jump: 60, seeking: true }], stall(3500), play(5000), stall(2500), play(5000), stall(2500)], null],
    ['跳过去以后真卡了:4 秒后开始算', [play(5000), [500, { jump: 60 }], stall(20000)], 'long'],
    ['慢线路上拖过去一直等数据(seeking 一直挂着):宽限 4 秒后照样算卡', [play(5000), [20000, { jump: 300, seeking: true, stuck: true }]], 'long'],
    ['拖动 2 秒就接上了:不算', [play(5000), [2000, { jump: 300, seeking: true, stuck: true }], play(20000)], null],
    ['暂停不算', [play(5000), [20000, { paused: true }]], null],
    ['页面在后台不算', [play(5000), [20000, { hidden: true }]], null],
    ['断网不算(换线没用)', [play(5000), [20000, { offline: true }]], null],
    ['前面还有缓冲(画面停是别的原因)不算', [play(5000), [20000, { ahead: 5 }]], null],
];

console.log('① 网页 <dg-stall-core> 判定表');
for (const [name, segs, want] of CASES) { const got = sim(W, segs); eq(got && got.split('@')[0], want, name); }
eq(sim(W, [stall(20000)], 0), null, '起播 8 秒内不算(从第 8 秒起才开始数)');
eq(sim(W, [stall(24000)], 0) && sim(W, [stall(24000)], 0).split('@')[0], 'long', '起播就卡:第 8 秒起数满 15 秒 → long');
ok(W.STALL.MAX_SW === 2 && W.STALL.POLL === 500, '最多换 2 次、0.5 秒一拍');
{
    const v = { currentTime: 10, buffered: { length: 2, start: i => [0, 12][i], end: i => [10.4, 40][i] } };
    eq(+W.bufAhead(v).toFixed(2), 0.4, 'bufAhead:当前段里还剩多少');
    v.currentTime = 11; eq(W.bufAhead(v), 0, 'bufAhead:不在任何段里 = 0');
}
// ⏱️ 原生通道时钟冻住(clockStep):每 500ms 一拍;segs = [[持续 ms, { t: 时间在走(每拍 +0.5)/ 不填 = 停在原地, f: 每拍新解几帧, paused, hidden }]]
{
    const clk = (segs, rate = 1) => {
        const st = W.clockNew(); let n = 0, t = 0, f = 0, out = null, last = null;
        for (const [ms, s] of segs) for (let k = 0; k < ms; k += 500) {
            n += 500; if (s.t) t += 0.5 * rate; f += s.f == null ? 12 : s.f;
            last = W.clockStep(st, { now: n, t, paused: !!s.paused, ended: false, rate, hidden: !!s.hidden, casting: false, frames: s.noF ? null : f });
            if (last === 'frozen' && !out) out = n;
        }
        return { out, last, pos: st.pos };
    };
    eq(clk([[30000, { t: true }]]).out, null, '时钟:正常播放(时间在走)不判');
    eq(clk([[30000, { f: 0 }]]).last, null, '时钟:时间不动、画面也不动 = 真卡了,交给 stallStep');
    eq(clk([[30000, { noF: true }]]).last, null, '时钟:取不到帧数不判');
    eq(clk([[6000, {}]]).last, 'wait', '时钟:时间不动、画面在走,不到 8 秒 → wait(别让卡顿换线接手)');
    eq(clk([[10000, {}]]).out, 8500, '时钟:画面在走、时间不动满 8 秒 → frozen');
    eq(clk([[5000, { t: true }], [5000, {}], [500, { t: true }], [5000, {}]]).out, null, '时钟:中间时间动了一下就从头数');
    eq(clk([[5000, {}], [20000, { paused: true }], [2000, {}]]).last, 'wait', '时钟:暂停不算时长,也不清零');
    eq(clk([[5000, {}], [20000, { hidden: true }], [2000, {}]]).last, 'wait', '时钟:后台不算');
    const r2 = clk([[10000, {}]], 2); ok(r2.pos >= 15 && r2.pos <= 20, '时钟:估计位置 = 画面走的时长 × 倍速(2 倍速 10 秒 ≈ 19 秒)', r2.pos);
}
// 📺 投屏中收到的 ended 算不算真放完(castEndOk):以前投屏中 ended 一律不理 → 真放完也停住(2026-12-17 iPad 被误判成投屏中,每集放完都停在片尾)
{
    const N = 1e9, base = { ours: false, now: N, guardUntil: 0, t: 1300, dur: 1300.4, durMax: 1300.4, lastAt: 0 };
    const ce = (o) => W.castEndOk(Object.assign({}, base, o));
    ok(ce({}) === true, '投屏:播放头到了片尾的 ended → 真放完,接下一集');
    ok(ce({ t: 1296 }) === true, '投屏:离片尾 ≤5 秒也算(最后一片比清单短)');
    ok(ce({ t: 612 }) === false, '投屏:播放头离片尾还远 = 接管时的假 ended → 不跳');
    ok(ce({ t: 0.3 }) === false, '投屏:新一集刚换上就 ended(假的)→ 不跳');
    ok(ce({ t: 612, dur: 612.5 }) === false, '投屏:接管时 duration 被改小成当前位置 → 按本集见过的最长时长比,不跳');
    ok(ce({ guardUntil: N + 3000 }) === false, '投屏:刚点投屏 / 投屏目标刚变的保护窗口里不跳');
    ok(ce({ lastAt: N - 8000 }) === false, '投屏:上次接下一集才 8 秒又来一个 → 不跳(防连跳)');
    ok(ce({ lastAt: N - 25000 }) === true, '投屏:上次接下一集是 25 秒前 → 照常');
    ok(ce({ t: 40, dur: 40.2, durMax: 40.2 }) === false, '投屏:一分钟以内的(不像一集)不算');
    ok(ce({ t: NaN, dur: NaN, durMax: 0 }) === false, '投屏:时长 / 位置拿不到 → 不跳');
    ok(ce({ ours: true, t: 600, guardUntil: N + 3000, lastAt: N - 1000 }) === true, '投屏:我们自己触发的(片尾「下一集」按钮 / 自动跳片尾 / 片尾插播)→ 照常下一集');
    eq(W.CAST_END, { TAIL: 5, MIN: 60, GAP: 20000 }, 'CAST_END 常量');
}

console.log('② 分片速度');
eq(W.fragRate({ loaded: 1048576, loading: { start: 0, first: 200, end: 4200 } }, 4), { kbps: 256, need: 256 }, 'fragRate:首字节之后的速度 + 这片码率(KB/s)');
eq(W.fragRate({ loaded: 1048576, loading: { start: 100, first: 0, end: 4100 } }, 4), { kbps: 256, need: 256 }, 'fragRate:没有首字节时间按开始算');
eq(W.fragRate({ loaded: 1048576, loading: { start: 0, first: 200, end: 210 } }, 4).kbps, 4876, 'fragRate:首字节后一下子全到 → 改从发请求算(1MB / 0.21 秒),给真数字');
eq(W.fragRate({ loaded: 1000, loading: { start: 0, first: 1, end: 2 } }, 4), null, 'fragRate:太小的片不算');
eq(W.fragRate({ loaded: 1048576, loading: { start: 0, first: 1, end: 900 } }, 0.5), null, 'fragRate:太短的片不算');
const sl = { kbps: 100, need: 250 }, fa = { kbps: 900, need: 250 };
ok(W.fragSlow([fa, sl, sl, sl]) && !W.fragSlow([sl, fa, sl]) && !W.fragSlow([sl, sl]), 'fragSlow:最近 3 片都跟不上码率才算');
eq(W.fragMid([{ kbps: 50, need: 200 }, { kbps: 400, need: 260 }, { kbps: 120, need: 240 }]), { kbps: 120, need: 240 }, 'fragMid:最近 3 片取中位');

console.log('②⚡ 倍速:2 倍速要 2 倍的网速');
const f16 = { kbps: 400, need: 250 };   // 码率的 1.6 倍
const RCASES = [
    ['1 倍看不慢、2 倍跟不上', c => [c.fragSlow([f16, f16, f16]), c.fragSlow([f16, f16, f16], 1), c.fragSlow([f16, f16, f16], 2), c.fragSlow([f16, f16, f16], 1.5)], [false, false, true, false]],
    ['跟不上倍速:缓冲还够放 10 秒(2 倍速 = 20 秒的片)先不管,不够了才管', c => [c.fragBad([f16, f16, f16], 2, 25), c.fragBad([f16, f16, f16], 2, 15), c.fragBad([f16, f16, f16], 1, 0)], [false, true, false]],
    ['1 倍都跟不上:缓冲再多也马上管(照旧)', c => [c.fragBad([sl, sl, sl], 1, 60), c.fragBad([sl, sl, sl], 2, 60)], [true, true]],
    ['只是跟不上倍速(线路没坏):1 倍跟得上 / 不知道网速;1 倍都跟不上的不算', c => [c.rateOnly('slowfrag', 2, f16), c.rateOnly('often', 2, null), c.rateOnly('often', 2, sl)], [true, true, false]],
    ['没开倍速、卡满 15 秒不动、连不上:都和倍速无关', c => [c.rateOnly('often', 1, f16), c.rateOnly('long', 2, f16), c.rateOnly('dead', 2, null)], [false, false, false]],
    ['够 2 倍速 = 码率的 2.6 倍;没测过的不算', c => [c.rateFit(650, 250, 2), c.rateFit(640, 250, 2), c.rateFit(null, null, 2), c.rateFit(undefined, undefined, 2)], [true, false, false, false]],
    ['劝调到跟得上的最高一档(留一成)', c => [c.rateDown(f16, 2, [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3]), c.rateDown({ kbps: 420, need: 250 }, 2, [0.75, 1, 1.25, 1.5, 2]), c.rateDown(fa, 2, [1, 1.75, 2, 3])], [1.25, 1.5, 1.75]],
    ['1.25 倍都勉强 / 不知道网速 → 回到 1 倍', c => [c.rateDown({ kbps: 260, need: 250 }, 1.5, [0.5, 1, 1.25, 1.5]), c.rateDown(null, 3, [0.5, 1, 2, 3])], [1, 1]],
];
for (const [name, f, want] of RCASES) eq(f(W), want, name);

console.log('②✂️ 线路断了(拉不到分片):什么时候该去看一眼这条线路');
const cs = o => Object.assign({ idle: false, fatal: false, errs: 0, since: 0, quiet: 0, ahead: 0, rate: 1 }, o);
const CUTCASES = [
    ['连着 2 次拉不下来、断了满 1.5 秒 → 看;才失败 1 次 / 才断 1 秒(偶尔一片 503)→ 先不管', c => [cs({ errs: 2, since: 1500 }), cs({ errs: 1, since: 9000 }), cs({ errs: 5, since: 1000 })].map(c.cutStep), [true, false, false]],
    ['hls.js 已经放弃了 → 满 1.5 秒就看', c => [cs({ fatal: true, errs: 1, since: 1500 }), cs({ fatal: true, errs: 7, since: 1400 })].map(c.cutStep), [true, false]],
    ['正在拉的那片 4 秒没来一点数据 → 看', c => [cs({ quiet: 4000 }), cs({ quiet: 3900 })].map(c.cutStep), [true, false]],
    ['前面还有 8 秒以上的缓冲 → 先不管;2 倍速要 16 秒;慢放按 1 倍', c => [cs({ errs: 9, since: 9e4, ahead: 8 }), cs({ errs: 9, since: 9e4, ahead: 7.9 }), cs({ quiet: 9e4, ahead: 15, rate: 2 }), cs({ quiet: 9e4, ahead: 16, rate: 2 }), cs({ quiet: 9e4, ahead: 7, rate: 0.5 })].map(c.cutStep), [false, true, true, false, true]],
    ['一切正常(没失败、没在拉)→ 缓冲见底也不管(归卡顿那套)', c => c.cutStep(cs({})), false],
    ['暂停 / 放完 → 不管', c => c.cutStep(cs({ idle: true, fatal: true, errs: 9, since: 9e4, quiet: 9e4 })), false],
    ['记账:失败从第一次算起;放进缓冲一片就全清', c => { const C = c.cutNew(); c.cutErr(C, false, 100); c.cutErr(C, true, 900); const a = [C.n, C.at, C.fatal]; C.kick = 1; c.cutWait(C, 1000); c.cutGood(C); return [a, C.n, C.fatal, C.kick, C.next, C.round, C.ok]; }, [[2, 100, true], 0, false, 0, 0, 0, 1]],
    ['多久没来数据:来一点就从头数;拉完 / 失败 / 被 hls.js 取消的不算', c => {
        const C = c.cutNew(), f = { stats: { loaded: 0 } }, out = [c.cutQuiet(C, 500)];
        c.cutLoad(C, f, 1000); out.push(c.cutQuiet(C, 4000)); f.stats.loaded = 10; out.push(c.cutQuiet(C, 5000), c.cutQuiet(C, 9000, { fragCurrent: f }), c.cutQuiet(C, 9000, { fragCurrent: null }), c.cutQuiet(C, 9500));
        c.cutLoad(C, f, 10000); c.cutErr(C, false, 11000); out.push(c.cutQuiet(C, 19000)); return out;
    }, [0, 3000, 0, 4000, 0, 0, 0]],
    ['好了没有:又放进缓冲一片 / 正在拉的 1 秒内来过数据 → 好了;一直没数据、没在拉 → 还没', c => {
        const C = c.cutNew(), f = { stats: { loaded: 0 } }, out = [c.cutBack(C, 0, 100)];
        c.cutLoad(C, f, 1000); out.push(c.cutBack(C, 0, 1200)); f.stats.loaded = 9; out.push(c.cutBack(C, 0, 5000), c.cutBack(C, 0, 5900), c.cutBack(C, 0, 6100)); c.cutGood(C); out.push(c.cutBack(C, 0, 9000)); return out;
    }, [false, false, true, true, false, true]],
    ['计时停过 3 秒以上(手机切走 / 电脑睡眠)、在后台、断网 → 从头计;平常每 0.5 秒一拍不动它', c => {
        const C = c.cutNew(), out = []; C.at = C.q = 1;
        for (const [off, now] of [[false, 1000], [false, 1500], [false, 4500], [false, 7600], [true, 8000], [false, 8500]]) out.push([c.cutIdle(C, off, now), C.at, C.q]);
        return out;
    }, [[false, 1, 1], [false, 1, 1], [false, 1, 1], [true, 7600, 7600], [true, 8000, 8000], [false, 8000, 8000]]],
    ['查过还没好:隔 2 秒再看,越等越久,最多 15 秒', c => { const C = c.cutNew(), out = []; for (let i = 0; i < 26; i++) { c.cutWait(C, 0); out.push(C.next / 1000); } return [out.slice(0, 7), Math.max(...out)]; }, [[2, 2, 4, 4, 4, 6, 6], 15]],
    ['接着拉:一档画质只重启管分片的那一半(清单不重拉),多档 / 有单独音轨才整个重启', c => {
        const hit = [], mk = o => Object.assign({ streamController: { startLoad: t => hit.push('分片@' + t) }, startLoad: t => hit.push('全部@' + t) }, o);
        c.cutRestart(mk({ levels: [{}] }), 5); c.cutRestart(mk({ levels: [{}, {}] }), 6); c.cutRestart(mk({ levels: [{}], audioTracks: [{}] }), 7); c.cutRestart({ startLoad: t => hit.push('全部@' + t) }, 8); return hit;
    }, ['分片@5', '全部@6', '全部@7', '全部@8']],
];
for (const [name, f, want] of CUTCASES) eq(f(W), want, name);

console.log('②\' 视频测速提前下结论');
const VCASES = [
    [[200 * 1024, 100, 250], 'fast', '快线路:首字节后 0.1 秒就到 200KB(远超码率)→ 不用拉满'],
    [[100 * 1024, 50, 250], null, '还不到 128KB:先别下结论(慢启动)'],
    [[300 * 1024, 1000, 250], null, '300KB/s 对 250 码率:不算明显快也不算明显慢 → 接着拉'],
    [[150 * 1024, 1300, 250], 'slow', '首字节后 1.3 秒只到 115KB/s(不到码率 0.6 倍)→ 慢'],
    [[150 * 1024, 1100, 250], null, '1.2 秒以内不判慢'],
    [[0, 1500, 250], 'slow', '首字节后 1.5 秒一点都没再来 → 慢'],
    [[600 * 1024, 0, 250], 'fast', '一下子全到了 → 快'],
];
for (const [a, want, name] of VCASES) eq(W.segVerdict(...a), want, name);

console.log('③ 和电视版同一套规则');
ok(JSON.stringify(W.STALL) === JSON.stringify(T.STALL), '阈值相同', { web: W.STALL, tv: T.STALL });
for (const [name, segs] of CASES) eq(sim(T, segs), sim(W, segs), '电视版同结果:' + name);
eq(sim(T, [stall(24000)], 0), sim(W, [stall(24000)], 0), '电视版同结果:起播就卡');
eq(T.fragRate({ loaded: 1048576, loading: { start: 0, first: 200, end: 4200 } }, 4), W.fragRate({ loaded: 1048576, loading: { start: 0, first: 200, end: 4200 } }, 4), '电视版 fragRate 同结果');
ok(T.fragSlow([fa, sl, sl, sl]) === W.fragSlow([fa, sl, sl, sl]) && T.fragSlow([sl, fa, sl]) === W.fragSlow([sl, fa, sl]), '电视版 fragSlow 同结果');
eq(JSON.stringify(T.RATE), JSON.stringify(W.RATE), '电视版倍速的几个数一样');
for (const [name, f, want] of RCASES) eq(f(T), want, '电视版同结果:⚡ ' + name);
eq(JSON.stringify(T.CUT), JSON.stringify(W.CUT), '电视版断线的几个数一样');
for (const [name, f, want] of CUTCASES) eq(f(T), want, '电视版同结果:✂️ ' + name);

{
    // 电视版 segVerdict 在 api.js(_pure):单独抽函数体跑
    const API = fs.readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8').split('\r\n').join('\n');
    const fm = /\n    function segVerdict\(got, ms, need\) \{\n[\s\S]*?\n    \}\n/.exec(API);
    ok(!!fm, '电视版 api.js 里有 segVerdict');
    if (fm) { const tvV = vm.runInNewContext(fm[0] + ';segVerdict;', { Infinity }); for (const [a, , name] of VCASES) eq(tvV(...a), W.segVerdict(...a), '电视版 segVerdict 同结果:' + name); }
}

console.log('②\'\' 线路上显示的视频速度');
{
    const wm = /\n                srcSpeedText\(s\) \{\n([\s\S]*?)\n                \},/.exec(HTML);
    const API = fs.readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8').split('\r\n').join('\n');
    const tm = /\n    function speedText\(l\) \{\n[\s\S]*?\n    \}\n/.exec(API);
    ok(!!wm && !!tm, '网页 srcSpeedText / 电视 speedText 都在');
    if (wm && tm) {
        const web = new Function('s', wm[1]);
        const tv = vm.runInNewContext(tm[0] + ';speedText;', {});
        const LCASES = [
            [null, false, '', '没测过:不显示'],
            [8704, false, '8.5M/s', '和延迟一样的小字:8.5M/s'],
            [15000, false, '15M/s', '10M/s 以上不带小数'],
            [800, false, '800K/s', '不到 1M/s 用 K/s'],
            [120, true, '120K/s', '慢的也只写速度(慢不慢靠标红,不加字)'],
        ];
        for (const [k, slow, want, name] of LCASES) {
            eq(web(k == null ? {} : { _segKBps: k, _slow: slow }), want, '网页 ' + name);
            eq(tv(k == null ? {} : { segKBps: k, slow }), want, '电视 ' + name);
        }
    }
    ok(/\{\{ source\.latency \}\}ms<\/span><template v-if="srcSpeedText\(source\)">/.test(HTML) && /<span :class="srcSpeedClass\(source\)">\{\{ srcSpeedText\(source\) \}\}<\/span>/.test(HTML), '网页:延迟和视频速度合成一段小字,速度按够不够画质上色');
    ok(/class="latency-dot" :class="srcLazy\(source\) \|\| srcDown\(source\) \? 'dot-idle' : getLatencyClass\(source\.latency\)"/.test(HTML), '网页:点的颜色只看延迟(速度自己有颜色)');
    ok(/\.spd-g \{ color: var\(--src-clean\); \}/.test(HTML) && /\.spd-r \{ color: var\(--src-unreach\)/.test(HTML), '网页:速度颜色用主题变量(亮色主题也看得清)');
    {
        const wc = /\n                srcSpeedClass\(s\) \{\n([\s\S]*?)\n                \},/.exec(HTML);
        const tcm = /\n    function speedClass\(l\) \{\n[\s\S]*?\n    \}\n/.exec(API);
        ok(!!wc && !!tcm, '网页 srcSpeedClass / 电视 speedClass 都在');
        if (wc && tcm) {
            const webC = new Function('s', wc[1]), tvC = vm.runInNewContext(tcm[0] + ';speedClass;', { SEG_NEED: 250 });
            for (const [k, need, want, name] of [[2000, 250, 'spd-g', '8 倍码率:绿'], [500, 250, 'spd-g', '正好 2 倍:绿'], [400, 250, 'spd-y', '1.6 倍:黄'], [300, 250, 'spd-r', '1.2 倍(会卡):红'], [400, undefined, 'spd-y', '不知道码率按 250 算']]) {
                eq(webC({ _segKBps: k, _segNeed: need }), want, '网页颜色 ' + name);
                eq(tvC({ segKBps: k, segNeed: need }), want, '电视颜色 ' + name);
            }
            eq([webC({}), tvC({})], ['', ''], '没测过:不上色');
        }
    }
    {
        const pill = (/<div v-for="\(source, i\) in g\.items" class="source-pill"[\s\S]*?<\/div>\s*<\/template>/.exec(HTML) || [''])[0];
        ok(!!pill && !/class="src-tag"/.test(pill) && !/海外受限<\/span>/.test(pill), '网页:线路上不再挂分级 / 海外受限角标(三个分组标题已经说明了)');
        ok(/<span v-if="srcLongSec\(source\)" class="src-geo">可能有广告<\/span>/.test(pill) && /class="src-res"/.test(pill) && /class="src-vip"/.test(pill), '网页:可能有广告 / 分辨率 / 会员角标照旧');
        ok(/parts\.push\('只对国内 IP 开放：换成海外网络就放不了'\)/.test(HTML) && /const parts = \[g\.label \+ '：'/.test(HTML), '网页:分级和「只对国内 IP 开放」留在悬停提示里(srcTitle),信息不丢');
    }
    ok(!/视频慢<\/span>|srcSpeedLabel/.test(HTML), '网页:不再单独挂「视频慢」徽章');
    ok(/视频下载速度 ' \+ sp/.test(HTML), '网页:悬停提示里说明速度是什么、慢了会怎样');
    const DET = fs.readFileSync(path.join(ROOT, 'public/tv/ui.js'), 'utf8'), PLY = fs.readFileSync(path.join(ROOT, 'public/tv/player.js'), 'utf8');
    ok(/api\.speedText\(l\)/.test(DET) && /TV\.api\.speedText\(l\)/.test(PLY), '电视详情页线路面板(ui.js 线路卡)、播放器线路选项都显示');
}

console.log('④ 接线');
const m = (name) => { const i = HTML.indexOf('                ' + name + '('); if (i < 0) return ''; const j = HTML.indexOf('\n                },', i); return HTML.slice(i, j); };
const sw = m('async switchSource'), tick = m('_stallTick'), fragFn = m('_stallFrag'), swFn = m('async _stallSwitch');
ok(/this\._stallEnsure\(\)/.test(sw), 'switchSource 时确保看门狗起着');
ok(/Hls\.Events\.FRAG_LOADED\) h\.on\(Hls\.Events\.FRAG_LOADED, \(evt, d\) => \{ try \{ this\._stallFrag\(h, d\)/.test(HTML), 'hls FRAG_LOADED 挂 _stallFrag(在 _attachHlsErrorHook 里,每个 hls 实例都挂)');
ok(/_liveActive/.test(tick) && /_offlineCtx/.test(tick) && /_isCasting\(\)/.test(tick) && /isAutoRetrying/.test(tick) && /_proxyRetrying/.test(tick) && /_activePlaySeq !== _navSeq/.test(tick), '直播 / 离线缓存 / 投屏 / 正在换源或分诊 / 旧导航:不管');
ok(/dp\.plugins\.hls !== h/.test(fragFn) && /levels\.length > 1/.test(fragFn) && /fr\.length === 3/.test(fragFn), '_stallFrag:只认当前 hls;多档画质不按分片速度换;第 3 片时记一次速度');
ok(/STALL\.MAX_SW/.test(swFn) && /!s\._slow/.test(swFn) && /_sourceHasEpisode\(s, epName\) !== false/.test(swFn) && /_failNav !== nav/.test(swFn) && /'direct' \|\| s\._testType === 'proxy'/.test(swFn), '_stallSwitch:最多 2 次;候选是本机测通、不慢、有这一集、这次没放失败过的');
ok(/_saveProgressOnUnload\(\)/.test(swFn) && swFn.indexOf('_saveProgressOnUnload') < swFn.indexOf('this.switchSource(next)'), '换线前先存进度(换过去从这里接着放)');
ok(/_segSet\(cur\.site_key/.test(swFn), '换走的线路记成视频慢(1 小时)');
ok(/'太卡了'\}，换到「/.test(swFn) && /this\._lineTip\(msg\)/.test(swFn), '提示「太卡了，换到…」');
{
    // 💬 网站自己换线路时的说明:放进 #dplayer(全屏也看得见);dp.notice 全站被样式藏了,换线 / 重连不能只靠它说
    const tip = m('_lineTip'), hp = m('handlePlaybackError');
    ok(/document\.getElementById\('dplayer'\)/.test(tip) && /new MutationObserver\(put\)/.test(tip) && /if \(el\.parentNode !== box\) box\.appendChild\(el\)/.test(tip), '_lineTip 放在 #dplayer 里,换线重建播放器以后放回去');
    ok(/setTimeout\(\(\) => off\(\), \(o && o\.ms\) \|\| 6000\)/.test(tip), '几秒后自己消失');
    ok(!/autoRetryMessage/.test(HTML), '播放器外面那个框(全屏时看不见)不再用');
    for (const [name, src] of [['_stuckReload', m('_stuckReload')], ['_clockRescue', m('_clockRescue')], ['handlePlaybackError', hp], ['_hdGuardTick', m('_hdGuardTick')], ['_newestCheck', m('_newestCheck')]])
        ok(/this\._lineTip\(/.test(src) && !/dp\.notice\(/.test(src), name + ':换线 / 重连都说一句,不走看不见的 dp.notice');
    const strip = /replace\((\/，[^;]*\/), ''\);/.exec(hp);
    const cut = strip ? s => s.replace(vm.runInNewContext(strip[1]), '') : s => s;
    eq(['腾讯4K 要登录会员才能看，正在换源', '海外中转暂时拉不到腾讯，正在换别的线路', '稀饭限流了，先换别的线路', '今天的次数用完了'].map(cut), ['腾讯4K 要登录会员才能看', '海外中转暂时拉不到腾讯', '稀饭限流了', '今天的次数用完了'], '原因后面自带的「正在换源」去掉,再接「，换到 X」');
    ok(/e\.target\.closest\('\.dg-line-tip'\)/.test(HTML) && /e\.target\.closest\('\.dg-daily-tip'\)/.test(HTML), '手机上点提示条里的按钮有反应(触摸处理的放行名单)');
}
{
    // 📺 投屏中放完照样接下一集(2026-12-17):ended 只拦不在片尾的;我们自己触发的 ended 都带 { dg },投屏中也照常下一集
    const endAt = HTML.indexOf("dp.on('ended', (info) => {"), endH = endAt < 0 ? '' : HTML.slice(endAt, HTML.indexOf('playNextEpisode(true)', endAt) + 30);
    ok(endH.length > 100 && /this\._isCasting\(\) && !this\._castEndOk\(info\)/.test(endH) && endH.indexOf('_castEndOk') < endH.indexOf('playNextEpisode(true)'), 'ended:投屏中只拦不在片尾的(_castEndOk),真放完照常 playNextEpisode');
    const trig = HTML.match(/dp\.events\.trigger\('ended'[^)]*\)/g) || [];
    ok(trig.length === 4 && trig.every(x => /\{ dg: '(outro|tailAd)' \}/.test(x)), '我们自己触发 ended 的 4 处(片尾按钮 / 预约跳片尾 / 自动跳片尾 / 片尾插播)都带 { dg }', trig);
    const ceFn = m('_castEndOk');
    ok(/DgStall\.castEndOk\(/.test(ceFn) && /ours: !!\(info && info\.dg\)/.test(ceFn) && /this\._durMax\.url === this\.currentUrl/.test(ceFn) && /if \(ok\) this\._castNextAt = now/.test(ceFn), '_castEndOk:按 <dg-stall-core> castEndOk 判,本集最长时长 / 上次接下一集的时间都带上');
    ok(/dp\.on\('durationchange', \(\) => \{[\s\S]{0,300}this\._durMax = \{ url: this\.currentUrl, d: 0 \}/.test(HTML), 'durationchange 记本集见过的最长时长(换集按 currentUrl 重来)');
}
{
    // 📺 投屏信号卡住(2026-12-17 iPad 没投屏,后台 1.5 小时回来后一直被当成投屏中:不剪 / 不跳插播、放完不接下一集,刷新才好):
    //   画面在本机解码(已解帧数 3 秒内在涨)= 没在投屏。_isCasting / _castBits / _localDecoding / _decSample 原文在沙箱里跑
    const src = ['_isCasting', '_castBits', '_localDecoding', '_decSample'].map(n => m(n) + '\n                }').join(',\n');
    ok(src.length > 500, '(抽到 _isCasting / _castBits / _localDecoding / _decSample)');
    let now = 1e9;
    const box = { dp: null, window: {}, Date: { now: () => now } };
    const app = vm.runInNewContext('({' + src + '})', box);
    const mkV = (o) => Object.assign({ paused: false, webkitCurrentPlaybackTargetIsWireless: false, remote: { state: 'disconnected' }, _fr: 0, getVideoPlaybackQuality() { return { totalVideoFrames: this._fr }; } }, o);
    const run = (v, ms, fps) => { for (let k = 0; k < ms; k += 500) { now += 500; v._fr += fps / 2; app._decSample(v); } };
    let v = mkV(); box.dp = { video: v };
    run(v, 3000, 25);
    ok(app._isCasting() === false && app._castBits() === 0, '没有投屏信号 → 不是投屏');
    v.webkitCurrentPlaybackTargetIsWireless = true;
    ok(app._isCasting() === false && app._castBits() === (1 | 32), '有 AirPlay 信号但画面在本机解码(帧数在涨)→ 不算投屏(bits 1+32)', app._castBits());
    run(v, 4000, 0);
    ok(app._isCasting() === true && app._castBits() === 1, 'AirPlay 真投屏:本机不解码(帧数 3 秒没动)→ 投屏中', app._castBits());
    run(v, 1000, 25);
    ok(app._isCasting() === false, '画面又在本机走了 → 不算投屏');
    v = mkV({ remote: { state: 'connecting' } }); box.dp = { video: v }; box.window._castWireless = true;
    run(v, 3000, 25);
    ok(app._isCasting() === false && (app._castBits() & 4) && (app._castBits() & 8) && (app._castBits() & 32), '卡住的 connecting / _castWireless + 本机在解码 → 不算投屏(换了 <video> 重新采样)', app._castBits());
    v.paused = true; run(v, 4000, 0);
    ok(app._isCasting() === true, '同样的信号、画面不动了(暂停 / 真投屏)→ 照旧算投屏(保守)');
    box.window._castWireless = false; v.remote.state = 'disconnected';
    ok(app._isCasting() === false, '信号都没了 → 不是投屏');
    box.window._castGuardUntil = now + 5000; v.paused = false; run(v, 1000, 25);
    ok(app._isCasting() === true && (app._castBits() & 16), '刚点投屏 / 投屏目标刚变的保护窗口:本机在解码也算投屏(交接那几秒的假 ended)');
    box.window._castGuardUntil = 0;
    v = mkV({ webkitCurrentPlaybackTargetIsWireless: true, _fr: 40000 }); box.dp = { video: v };
    app._decSample(v); v._fr = 50; now += 500; app._decSample(v); v._fr = 62; now += 500; app._decSample(v);
    ok(app._isCasting() === false, '换了片源帧数从 0 重新数:比上一次多就算在解码(基线每次都更新)');
    v = mkV({ webkitCurrentPlaybackTargetIsWireless: true, getVideoPlaybackQuality: undefined }); box.dp = { video: v };
    run(v, 3000, 25);
    ok(app._isCasting() === true, '取不到帧数 → 照旧信信号');
    const tickFn = m('_stallTick');
    ok(/const v = \(typeof dp !== 'undefined' && dp\) \? dp\.video : null;\s*this\._decSample\(v\);/.test(tickFn) && tickFn.indexOf('_decSample') < tickFn.indexOf('this._isCasting()'), '_stallTick 每 0.5 秒先采一次解码帧数(在投屏判断 return 之前)');
    ok(/const cb = this\._castBits\(\); if \(cb\) o\.cast = cb;/.test(HTML), '反馈带投屏信号位掩码(cast),下次能看出是哪个信号');
    const adm = fs.readFileSync(path.join(ROOT, 'public/admin.html'), 'utf8');
    ok(/投屏信号卡住/.test(adm) && /cb & 32/.test(adm), '后台反馈页认得位掩码(有 32 = 信号卡住、其实在本机放)');
}
const probeFn = m('async _segProbe'), gateFn = m('async _segPick'), runFn = m('_segRun'), preFn = m('_segPrefetch'), cpFn = m('async _clientProbe');
ok(/DgStall\.segVerdict\(bl - b1, tl - t1, need\)/.test(probeFn), '视频测速:结论明显了就提前停');
ok(/this\._segPlGet\(/.test(probeFn) && /this\._segPlPut\(videoUrl, txt, testRes\.url\)/.test(cpFn) && /this\._segPlPut\(proxyUrl, ptxt\)/.test(cpFn), '视频测速接着用测延迟拉到的清单(直连 / 代理两份都记)');
ok(/this\._segRun\(s, alive, true\)/.test(gateFn) && !/this\._segProbe\(/.test(gateFn), '起播前的闸走 _segRun(和测延迟时的预测共用一份,不重复测;want = 分片排队时插到前面)');
ok(/: now0 \+ 4500, MAX = fastest \? 6 : 4;/.test(gateFn) && /if \(Date\.now\(\) >= end\) return best;/.test(gateFn) && /await this\._segWait\(Promise\.race\(/.test(gateFn), '闸平常最多测 4 条、等 4.5 秒:到点按已经测出来的挑,排着的不等;每测完一条就重新挑一次');
ok(/P\.map\.has\(k\)\) return P\.map\.get\(k\)/.test(runFn), '_segRun:同一次打开里同一个站只测一份');
ok(/P\.n >= \(this\.autoFastOn\(\) \? 6 : 3\)/.test(preFn) && /if \(this\._segSaving\(\)\) return;/.test(preFn) && /!this\._segPlaying\(\)/.test(preFn) && /source\.latency < 2000/.test(preFn), '_segPrefetch:最多 3 条(开了自动选最快 6 条)、开始放了就停、只测 <2s 的测通线路、省流量 / 2G 不测');
ok(/if \(clientOK\) this\._segPrefetch\(source, _openSeq\)/.test(HTML), '测延迟测通一条就先测它的视频(不 await)');

console.log('⑤ 自动选最快线路开关');
const togFn = m('toggleAutoFastest'), fastFn = m('async _segPick'), planFn = m('_segPlan');
ok(/autoFastest: \(function \(\) \{ try \{ return localStorage\.getItem\('donggua_auto_fastest'\) === 'true'; \}/.test(HTML), '默认关(本机没存过 = 关)');
ok(/@click="toggleAutoFastest"/.test(HTML) && HTML.indexOf('@click="toggleAutoFastest"') > HTML.indexOf("{{ refreshingSources ? '刷新中...' : '刷新线路' }}"), '按钮在「刷新线路」旁边');
ok(/fa-rocket/.test(HTML) && /\.fa-rocket:/.test(fs.readFileSync(path.join(ROOT, 'public/libs/css/fa-sub.css'), 'utf8')), '图标在字体子集里(fa-rocket)');
ok(/settings: \{ autoFastest: this\.autoFastest \}/.test(togFn) && /donggua_auto_fastest/.test(togFn), '点了本机记住,登录了推到账号设置');
ok(/typeof data\.settings\.autoFastest === 'boolean' && !this\._fastPushT/.test(HTML), '登录后从账号设置拉回来(本机刚点还没推上去的不被盖掉)');
ok(/final = \(await this\._segPick\(pick, getS, maxClass, alive, fastest, _openT0\)\) \|\| pick;/.test(HTML), '起播前走 _segPick:开着自动选最快 fastest = true(多测几条),关着只测挑出来的那条');
ok(/const room = !this\._segFull\(best\);/.test(planFn) && /can\(s\) && \(room \|\| this\._srcBetter\(s, best\)\)/.test(planFn) && /\(room \|\| r\.cls > 0 \|\| this\._srcBetter\(s, best\)\)/.test(planFn),
    '_segPlan(自动选最快):挑出来的不够快 → 同档没测过的都测;够快了只测分级 / 分辨率更好的;还在测延迟、可能更好的才等');
ok(/latEnd = fastest \? \(t0 \|\| now0\) \+ 4000 : 0;/.test(fastFn) && /const end = fastest \? Math\.max\(latEnd, now0\) \+ 8000/.test(fastFn) && /!\(plan\.pend && Date\.now\(\) < latEnd\)/.test(fastFn),
    '_segPick(自动选最快):还在测延迟的最多等到开剧满 4 秒、再多等 8 秒(和以前最长一样),到点按已经测出来的挑');
ok(/fastestPicking \? '正在找最快的线路\.\.\.'/.test(HTML), '找最快线路时标题旁显示「正在找最快的线路...」');
{
    // ⏳ 闸在等(测延迟已完、还没 switchSource):播放器照样盖「正在加载」;标志归这次打开,旧剧的闸晚收尾不清新剧的
    ok(/v-if="!previewLocked && !currentUrl && \(deepLinkLoading \|\| isTestingSources \|\| loadingDetail \|\| autoPicking \|\| liveTesting\)"/.test(HTML), '播放器加载遮罩:闸在等(autoPicking)、直播在试线路(liveTesting)也盖着,不黑屏');
    ok(/<div v-else-if="autoPicking" class="player-loading-sub">\{\{ fastestPicking \? /.test(HTML), '遮罩小字:正在测视频速度 / 正在挑最快的');
    ok(/<span v-if="isTestingSources \|\| autoPicking"/.test(HTML), '标题旁的转圈:过视频测速闸时也显示(不露「刷新线路」)');
    ok(/autoPicking: false,/.test(HTML), 'data 里有 autoPicking');
    const asM = /\n( +)const autoSwitch = async \(pick, maxClass, msg\) => \{\n[\s\S]*?\n\1\};\n/.exec(HTML);
    const rsM = /this\.isTestingSources = true;  \/\/ 开始测速\n\s*(this\.autoPicking = false; this\.fastestPicking = false;)/.exec(HTML);
    ok(!!asM && !!rsM, 'openDetail 里有 autoSwitch,打开时先清掉两个标志');
    if (asM && rsM) {
        // 在沙箱里跑 openDetail 的 autoSwitch(原文):open() = 进一部剧(_navSeq++ + 清标志),close() = 关详情页
        //   leaveSrc = close() 跑的原文(默认只 _navSeq++;下面换成 closeDetail / playFromHistory / _openOfflineContext 里那一段)
        const mkNavFor = (leaveSrc) => new Function('vm', 'console', `
            let _navSeq = 0;
            function open() {
                _navSeq++;
                const _openSeq = _navSeq, _openT0 = 0;
                let gatePending = false;
                ${rsM[1]}
                ${asM[0]}
                return autoSwitch;
            }
            function leave() {
                ${leaveSrc}
            }
            return { open: () => open.call(vm), close: () => leave.call(vm) };`);
        const mkVm = (fastest, leaveSrc) => {
            const pend = [], vm = { autoFastest: fastest, autoFastOn() { return this.autoFastest; }, autoPicking: false, fastestPicking: false, _manualPickNav: 0, currentGroup: { sources: [] }, switched: [] };
            vm._segPick = (pick) => new Promise(r => pend.push(() => r(pick)));
            vm.srcSpeedText = () => '';
            vm.switchSource = (s) => { vm.switched.push(s); };
            return { vm, pend, nav: mkNavFor(leaveSrc || '_navSeq++;')(vm, { log() { } }) };
        };
        const flush = () => new Promise(r => setTimeout(r, 0));
        {
            const { vm, pend, nav } = mkVm(true);
            nav.open()('A', 1, 'A');
            ok(vm.autoPicking && vm.fastestPicking, '自动选最快:A 在找 → 两个标志都亮');
            const B = nav.open();
            ok(!vm.autoPicking && !vm.fastestPicking, '打开 B:A 的标志不带过来');
            B('B', 1, 'B');
            pend[0](); await flush();
            ok(vm.autoPicking && vm.fastestPicking && !vm.switched.length, 'A 的闸晚收尾:不清 B 的标志、不切线路');
            pend[1](); await flush();
            ok(!vm.autoPicking && !vm.fastestPicking && vm.switched.join() === 'B', 'B 选完:清标志,切到 B 挑的线路');
        }
        {
            const { vm, pend, nav } = mkVm(true);
            nav.open()('A', 1, 'A');
            nav.close();
            pend[0](); await flush();
            ok(!vm.autoPicking && !vm.fastestPicking && !vm.switched.length, '关了详情页、没人接手:A 收尾时自己清标志(不一直挂着「正在找最快的线路」)');
        }
        {
            const { vm, pend, nav } = mkVm(false);
            nav.open()('A', 1, 'A');
            ok(vm.autoPicking && !vm.fastestPicking, '没开自动选最快:过视频测速闸时 autoPicking 亮(遮罩盖着),不显示「找最快」');
            pend[0](); await flush();
            ok(!vm.autoPicking && vm.switched.join() === 'A', '闸过完:清标志,switchSource 接着盖遮罩');
        }
        // 关详情页 / 点「继续观看」/ 离线打开 也换了导航令牌:A 的闸还在等(清单 / 分片)时,它的转圈和遮罩小字马上撤,不等 A 收尾
        for (const [name, fn] of [['closeDetail', 'closeDetail'], ['playFromHistory', 'async playFromHistory'], ['_openOfflineContext', '_openOfflineContext']]) {
            const body = m(fn), CLR = 'this.autoPicking = false; this.fastestPicking = false;';
            const i = body.indexOf('_navSeq++;'), j = body.indexOf(CLR);
            const okSrc = i >= 0 && j > i && !/await |\n\s*return\b/.test(body.slice(i, j));
            ok(okSrc, name + ':_navSeq++ 之后马上清掉两个标志(中间不 await / 不提前 return)');
            if (!okSrc) continue;
            const { vm, pend, nav } = mkVm(true, body.slice(i, body.indexOf('\n', j)));
            nav.open()('A', 1, 'A');
            nav.close();
            ok(!vm.autoPicking && !vm.fastestPicking, name + ':A 的闸还在等,标志已经撤了(新打开的剧不显示「正在找最快的线路」/ 旧剧的遮罩小字)');
            pend[0](); await flush();
            ok(!vm.autoPicking && !vm.fastestPicking && !vm.switched.length, name + ':A 晚收尾也不切线路、不再亮');
        }
    }
}

console.log('⑥ 打开剧一律自动开播');
{
    const apFn = m('_dgAutoPlay');
    ok(/if \(isFreshPlayer\) this\._dgAutoPlay\(\);/.test(HTML) && /this\._dgAutoPlay\(\);   \/\/ ▶ 被浏览器拦了/.test(HTML), '网页:新建播放器 / 换集换线都走 _dgAutoPlay');
    ok(/NotAllowedError/.test(apFn) && /dgAutoMute\.mark\(v\)/.test(apFn) && /setTimeout\(\(\) => \{[\s\S]*dp\.play\(\)[\s\S]*\}, 200\)/.test(apFn), '网页:有声自动播放被拦 → 静音再播(等 DPlayer 自己的 pause 跑完再播)');
    ok(/dgAutoMute\.retry\(v\);[\s\S]*dp\.play\(\)/.test(apFn), '网页:换集 / 换线路起播前先摘掉自动加的静音再试有声播');
    const am = (HTML.match(/<dg-auto-mute>[\s\S]*?<\/dg-auto-mute>/) || [''])[0];
    ok(/点一下打开声音/.test(am) && /addEventListener\('touchend', onAct/.test(am) && /addEventListener\('click', onAct/.test(am) && /userActivation/.test(am) && /\.dplayer-volume/.test(am),
        '网页:静音开播常驻「点一下打开声音」,第一次点 / 碰就在手势里开声音(音量键交给 DPlayer)');
    const APP = fs.readFileSync(path.join(ROOT, 'public/tv/app.js'), 'utf8'), DET2 = fs.readFileSync(path.join(ROOT, 'public/tv/detail.js'), 'utf8');
    ok(/TV\.openWork = function \(work\) \{ TV\.go\('detail', \{ work: [^}]*autoplay: true \}\); \};/.test(APP), '电视:搜索结果点开直接开播');
    ok((APP.match(/autoplay: true/g) || []).length >= 5, '电视:追剧 / 首页卡片 / 继续观看 / ?play= 都带 autoplay', (APP.match(/autoplay: true/g) || []).length);
    ok(/if \(fromHistory \|\| fastest\) playResume\(\);/.test(DET2) && /function waitPick\(\)/.test(DET2) && /params\.autoplay = false;/.test(DET2), '电视:接着上次的线路马上播;没看过的等起播线路定下来(最多 3.5 秒);只开一次');
}

console.log('⑦ 卡顿换线回归(网页 _stall* 在沙箱里真跑)');
{
    const meth = (name) => { const s = m(name); return s ? s + '\n                }' : ''; };
    const NAMES = ['_stallEnsure', '_stallKey', '_midPos', '_stallTick', '_cutTick', '_stallFrag', 'async _stallSwitch', 'async _rateProbe', '_rateTip', '_viaSet', '_stallResumeTake', '_epMatchKey', '_posNow'];
    const idle = () => new Promise(r => setImmediate(r));   // 换线前要先问备用线(异步)
    ok(NAMES.every(n => meth(n).trim().startsWith(n + '(')), '抽得出 ' + NAMES.join(' / '));
    let nInterval = 0;
    const box = { DgStall: W, _navSeq: 1, dp: null, document: { hidden: false }, navigator: { onLine: true }, console: { log() { } }, setTimeout: () => 0, setInterval: () => ++nInterval };
    const P = vm.runInNewContext('({' + NAMES.map(meth).join(',\n') + '})', box);
    const A = { site_key: 'a', site_name: 'A', _testType: 'direct', latency: 100 }, B = { site_key: 'b', site_name: 'B', _testType: 'direct', latency: 200 }, C = { site_key: 'c', site_name: 'C', _testType: 'proxy', latency: 300 };
    const mkVid = (o) => Object.assign({ paused: false, ended: false, seeking: false, readyState: 4, currentTime: 100, playbackRate: 1, buffered: { length: 0 } }, o);
    const mkApp = (o) => Object.assign(Object.create(P), {
        _activePlaySeq: 1, _playToken: 1, loadingDetail: false, _activeOffCached: false, isAutoRetrying: false, _proxyRetrying: false, _liveActive: false,
        currentSource: A, currentGroup: { name: 'X' }, currentUrl: 'a5', episodeList: [{ name: '第5集', url: 'a5' }, { name: '第6集', url: 'a6' }],
        availableSources: [A, B, C], segs: [], switched: [], saved: 0,
        _isKzSource: () => false, _isCasting: () => false, _decSample() { }, _sourceHasEpisode: () => true, _autoPick: c => c[0], _cutToBase: t => t, _playToMain: t => t - 20, _activeSite: 'a',   // 前面有 20 秒插播
        _segSet(k, r) { this.segs.push(k); this.segv = r; }, _segApply() { }, _saveProgressOnUnload() { this.saved++; }, switchSource(s) { this.switched.push(s.site_key); },
        tips: [], _lineTip(t, o) { this.tips.push(o && o.btn ? [t, o.btn] : t); this.tipOn = o && o.on; },
        _firstAlive: async (list) => ({ src: list[0], dead: [], unk: [] })   // 这一段只看换线本身:备用线都当成此刻打得开(问的规则见 ⑩)
    }, o);
    const playing = () => ({ key: 'k', st: W.stallNew(), startedAt: 1 });
    // 慢片:400KB / 8 秒 = 50K/s,码率 100K/s;离线副本:本地库一下子给齐(30ms 下限 → 3 万多 K/s)
    const slowD = () => ({ frag: { type: 'main', duration: 4, stats: { loaded: 400 * 1024, loading: { start: 0, first: 100, end: 8100 } } } });
    const offD = () => ({ frag: { type: 'main', duration: 4, stats: { loaded: 1048576, loading: { start: 5, first: 5, end: 5 } } } });
    const fastD = () => ({ frag: { type: 'main', duration: 4, stats: { loaded: 1048576, loading: { start: 10, first: 60, end: 560 } } } });   // 走网络:1MB 半秒到(2048K/s)
    const feed = async (app, h, n, d) => { for (let i = 0; i < n; i++) app._stallFrag(h, (d || slowD)()); await idle(); };
    const setDp = (h, v) => { box.dp = { plugins: { hls: h }, video: v || mkVid() }; return box.dp.video; };

    // #1 继续观看 / 收藏 / 短剧看完整版直接走 play():看门狗也要起
    const playFn = m('play');
    ok(/^\s*play\(url\) \{/.test(playFn) && /this\._stallEnsure\(\);/.test(playFn), 'play() 也起看门狗(继续观看 / 收藏 / 短剧看完整版不经 switchSource)');
    ok(/this\.play\(targetEpisode\.url\)/.test(m('async playFromHistory')) && !/switchSource/.test(m('async playFromHistory')), '继续观看确实只走 play()(所以看门狗必须在 play 里起)');
    { const app = mkApp(); app._stallEnsure(); app._stallEnsure(); eq(nInterval, 1, '_stallEnsure 反复调只起一个定时器'); }

    // #2 暂停 / 后台 / 放完时 hls 还在往前拉:连续慢片不换(换过去新线路会自己开播)
    { const h = { _dgSrc: 'a' }; setDp(h); const app = mkApp({ _stallS: playing() }); await feed(app, h, 3); eq(app.switched, ['b'], '播着、连续 3 片跟不上码率 → 换线'); }
    { const h = { _dgSrc: 'a' }; setDp(h, mkVid({ paused: true })); const app = mkApp({ _stallS: playing() }); await feed(app, h, 5); eq(app.switched, [], '暂停了(hls 还在拉)连续慢片:不换'); }
    { const h = { _dgSrc: 'a' }; setDp(h, mkVid({ ended: true })); const app = mkApp({ _stallS: playing() }); await feed(app, h, 3); eq(app.switched, [], '放完了:不换'); }
    { const h = { _dgSrc: 'a' }; setDp(h); box.document.hidden = true; const app = mkApp({ _stallS: playing() }); await feed(app, h, 3); box.document.hidden = false; eq(app.switched, [], '页面在后台:不换(和 stallStep 一样算闲着)'); }
    { const h = { _dgSrc: 'a' }; const v = setDp(h, mkVid({ paused: true })); const app = mkApp({ _stallS: playing() }); await feed(app, h, 3); v.paused = false; await feed(app, h, 1); eq(app.switched, ['b'], '暂停时攒下的慢片照样算:点了播放、下一片还慢 → 换'); }

    // #3 换线接着原位置:进度记忆开头 1 分钟不存、最后 2 分钟清掉,靠不住 → 记确切位置,新线路起播用一次
    {
        const h = { _dgSrc: 'a' }; setDp(h, mkVid({ currentTime: 42.5 }));
        const app = mkApp({ _stallS: playing() });
        await app._stallSwitch('slowfrag');
        eq(app.switched, ['b'], '开头 42 秒卡了 → 换线');
        eq(app._stallResume && app._stallResume.t, 42.5, '换线前记下确切位置(开头 1 分钟进度记忆不存)');
        ok(app.saved === 1, '历史 / 进度记忆照常存一次');
        app.currentSource = B; app.episodeList = [{ name: '05', url: 'b5' }, { name: '06', url: 'b6' }];
        eq((({ t, c, s }) => [t, c, s])(app._stallResumeTake('b5') || {}), [42.5, 22.5, 'a'], '新线路同一集(集名写法不同也认)→ 接着 42.5 秒放;正片时间和原来是哪条线路也带着(换算见 line-pos-test)');
        eq(app._stallResumeTake('b5'), null, '只用一次');
    }
    {
        const h = { _dgSrc: 'a' }; setDp(h, mkVid({ currentTime: 2610 }));
        const app = mkApp({ _stallS: playing() });
        await app._stallSwitch('often');
        app.episodeList = [{ name: '第5集', url: 'b5' }, { name: '第6集', url: 'b6' }];
        eq((app._stallResumeTake('b5') || {}).t, 2610, '最后 2 分钟卡(进度记忆当看完清掉了)也接得上');
    }
    {
        const h = { _dgSrc: 'a' }; setDp(h, mkVid({ currentTime: 300 }));
        const app = mkApp({ _stallS: playing() }); await app._stallSwitch('long');
        app.episodeList = [{ name: '第5集', url: 'b5' }, { name: '第6集', url: 'b6' }];
        eq(app._stallResumeTake('b6'), null, '新线路起播的不是同一集(用户点了别的集):不用');
        eq(app._stallResume, null, '…而且作废,不留给以后');
    }
    {
        const h = { _dgSrc: 'a' }; setDp(h, mkVid({ currentTime: 300 }));
        const app = mkApp({ _stallS: playing() }); await app._stallSwitch('long');
        box._navSeq = 2; eq(app._stallResumeTake('a5'), null, '换了剧:不用'); box._navSeq = 1;
    }
    {
        const h = { _dgSrc: 'a' }; setDp(h, mkVid({ currentTime: 30 }));
        const app = mkApp({ _stallS: playing(), currentUrl: 'm1', episodeList: [{ name: 'HD', url: 'm1' }] }); await app._stallSwitch('long');
        app.episodeList = [{ name: '正片', url: 'n1' }];
        eq((app._stallResumeTake('n1') || {}).t, 30, '电影(只有一集,各线路集名不同):照样接');
    }
    { const h = { _dgSrc: 'a' }; setDp(h, mkVid({ currentTime: 0.4 })); const app = mkApp({ _stallS: playing() }); await app._stallSwitch('long'); eq(app._stallResume, null, '还没播出 1 秒:不记(照常起播)'); }
    {
        const fresh = /if \(progressRestored\) return;\n\s*\/\/ 🐢[^\n]*\n\s*const _sr = this\._stallResumeTake\(this\.currentUrl\);\n\s*if \(_sr != null\) \{ progressRestored = true; safeSeek\(this\._posToPlay\(_sr\)\); [^\n]*return; \}\n(?:\s*\/\/ 👑[^\n]*\n(?:\s*\/\/[^\n]*\n)?\s*if \(this\.dgAnon\) \{\n[\s\S]{0,300}?\n\s*return;\n\s*\}\n)?\n\s*try \{\n\s*const currentKey = getProgressKey\(\);/.test(HTML);
        const swi = /const resumeAt = \(d\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*const _sr = this\._stallResumeTake\(url, true\);\n\s*if \(_sr != null\) \{ const t = this\._posToPlay\(_sr\); return [^\n]*\}\n[\s\S]{0,400}localStorage\.getItem\(progressKey\)/.test(HTML);   // 真跑在 start-pos-test
        ok(fresh && swi, '起播恢复进度(新建播放器 / 复用播放器两处)先看卡顿换线的位置,用上了就不再按进度记忆跳', { fresh, swi });
    }

    // #4 换源等详情(当前线路 / 选集已换成新的,拉片的还是旧线路):不记、不判、不换
    {
        const h = { _dgSrc: 'a' }; setDp(h);
        const app = mkApp({ _stallS: playing(), loadingDetail: true, currentSource: B, episodeList: [] });
        await feed(app, h, 3);
        eq([app.switched, app.segs], [[], []], '等 B 的详情时 A 的慢片:不换、不把 A 的速度记到 B 头上');
        await app._stallSwitch('long');
        eq([app.switched, app.saved, app._stallSwNav], [[], 0, undefined], '_stallSwitch 自己也拦(不存空集名的进度、不占换线次数)');
    }
    {
        const h = { _dgSrc: 'a' }; setDp(h);
        const app = mkApp({ _stallS: playing(), currentSource: B });
        await feed(app, h, 3);
        eq([app.switched, app.segs], [[], []], 'hls 是 A 建的、当前线路已是 B(详情没拉到还挂着 A):不记不换');
    }
    { const h = { _dgSrc: 'a' }; setDp(h); const app = mkApp({ _stallS: { key: 'k', st: W.stallNew(), startedAt: 0 } }); await feed(app, h, 3, fastD); eq(app.segs, ['a'], '自己线路的前 3 片照常记速度'); }
    ok(/h\._dgSrc = \(this\.currentSource && this\.currentSource\.site_key\) \|\| '';\n\s*if \(Hls\.Events\.FRAG_LOADED\) h\.on\(/.test(HTML), '每个 hls 实例挂 FRAG_LOADED 时记下是哪条线路建的');

    // #5 在线播放但本集走离线副本(分片从本地库取,速度假得离谱):不记成线路视频速度、不按卡顿换线
    {
        const h = { _dgSrc: 'a' }; setDp(h);
        const app = mkApp({ _stallS: playing(), _activeOffCached: true });
        await feed(app, h, 3, offD);
        eq(app.segs, [], '离线副本的前 3 片:不记成线路视频速度(不然 1 小时里一直显示 3 万多 K/s、自动选最快总挑它)');
        await feed(app, h, 3); eq(app.switched, [], '离线副本:不按分片速度换线');
        app._stallS = null; app._stallTick(); eq(app._stallS, null, '离线副本:卡顿看门狗不管(换线了也还是放它)');
        app._activeOffCached = false; app._stallTick(); ok(!!(app._stallS && app._stallS.startedAt), '在线播放:看门狗照常起算');
    }

    // #6 没缓存完 / 下载失败留下的分段(没写 episodes 记录 → _activeOffCached 是 false)、没认成离线副本的集:
    //    OfflineLoader 照样从本地库给片(start = first = end)→ 真跑 OfflineLoader,拿它给的 stats 喂 _stallFrag,也不能记成线路速度
    {
        const bm = /\n        function buildOfflineHlsConfig\(\) \{\n[\s\S]*?\n        \}\n/.exec(HTML);
        ok(!!bm, '抽得出 buildOfflineHlsConfig');
        class Base {
            constructor() { this.stats = { loading: { start: 0, first: 0, end: 0 }, loaded: 0, total: 0 }; }
            load(ctx, cfg, cb) { const s = this.stats; s.loading = { start: 10, first: 60, end: 560 }; s.loaded = s.total = 1048576; cb.onSuccess({ url: ctx.url, data: new ArrayBuffer(8) }, s, ctx, null); }
            destroy() { } abort() { }
        }
        const idb = { 'seg/1.ts': { key: 'seg/1.ts', data: new ArrayBuffer(8), size: 1048576 } };   // 下载失败那次留下的一段
        const lb = { Hls: { DefaultConfig: { loader: Base } }, offlineDB: { get: (store, k) => Promise.resolve(idb[k] || null) }, offlineKey: u => u, _navSeq: 1, performance: { now: () => 5 }, console };
        lb.window = lb;
        const cfg = bm ? vm.runInNewContext(bm[0] + '\n;buildOfflineHlsConfig();', lb) : {};
        const load = (url) => new Promise(res => { try { new cfg.loader({}).load({ url, responseType: 'arraybuffer' }, {}, { onSuccess: (r, st) => res(st), onError: () => res(null) }); } catch (e) { res(null); } });
        const hit = await load('seg/1.ts'), miss = await load('seg/2.ts');
        ok(!!(hit && hit._dgIdb && hit.loading.end === hit.loading.start) && !!(miss && !miss._dgIdb), 'OfflineLoader:本地库命中的分片 stats 打上 _dgIdb,走网络的不打', { hit, miss });
        const h = { _dgSrc: 'a' }; setDp(h);
        const app = mkApp({ _stallS: playing(), _activeOffCached: false });
        await feed(app, h, 3, () => ({ frag: { type: 'main', duration: 4, stats: hit } }));
        eq([app.segs, h._dgFrags], [[], undefined], '不是离线副本、片却从本地库来:前 3 片不记成线路视频速度(不然 1 小时里一直显示 3 万多 K/s、清掉慢标记、自动选最快总挑它)');
        await feed(app, h, 3, () => ({ frag: { type: 'main', duration: 4, stats: miss } }));
        eq([app.segs, app.switched], [['a'], []], '本地库的片不占名额:接着走网络的 3 片照常记速度');
    }
    // #⚡ 倍速(2026-12-30 反馈「都卡」:网速够 1 倍、不够 2 倍,以前按 1 倍比,一直卡也不管)
    {
        // 1MB / 2.5 秒 ≈ 410K/s,4 秒一片(码率 256K/s)= 1.6 倍
        const d16 = () => ({ frag: { type: 'main', duration: 4, stats: { loaded: 1048576, loading: { start: 0, first: 100, end: 2600 } } } });
        const seg = (s, x) => Object.assign({}, s, x ? { _segKBps: 256 * x, _segNeed: 256 } : {});
        const at2 = (o) => { const h = { _dgSrc: 'a' }, sp = []; setDp(h, mkVid(Object.assign({ playbackRate: 2 }, o))); box.dp.options = { playbackSpeed: [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3] }; box.dp.speed = r => sp.push(r); return { h, sp }; };
        {
            delete A._stallNav;
            const { h } = at2(), app = mkApp({ _stallS: playing(), availableSources: [A, seg(B, 2.2), seg(C, 3)] });
            await feed(app, h, 3, d16); await idle();
            eq([app.switched, app.tips], [['c'], ['「A」跟不上 2 倍速，换到「C」']], '2 倍速、网速只有 1.6 倍 → 只换到测出来够 2 倍速的(B 才 2.2 倍,不换过去)');
            ok(app.segs.pop() === 'a' && app.segv.kbps > 256 * 1.5, '原来那条记真实速度(1.6 倍),不硬标成视频慢', app.segv);
            ok(A._stallNav !== 1, '…也不记成「刚卡住的线路」');
        }
        {
            const { h, sp } = at2(), asked = [], app = mkApp({ _stallS: playing(), availableSources: [A, seg(B, 2.2), seg(C, 1.8)], _lineNow: async s => { asked.push(s.site_key); return { ok: true, kbps: 9999, need: 256 }; } });
            await feed(app, h, 3, d16); await idle();
            eq([app.switched, app.tips, asked], [[], [['网速跟不上 2 倍速', '调到 1.25 倍']], []], '没有够快的 → 不乱换,说一句、给按钮调到跟得上的那一档');
            for (let i = 0; i < 4; i++) { await feed(app, h, 1, d16); await idle(); }
            eq(app.tips.length, 1, '同一条线路同一个倍速只说一次');
            const picked = []; box.dgPickSpeed = x => picked.push(x);
            app.tipOn(); eq([sp, picked], [[1.25], [1.25]], '点按钮 → 倍速调到 1.25,并记成自己选的');
            box.dp.video.playbackRate = 3; await feed(app, h, 1, d16); await idle();
            eq(app.tips.length, 2, '换了个倍速还是跟不上:再说一次');
        }
        {
            const { h } = at2(), asked = [], app = mkApp({ _stallS: playing(), _lineNow: async (s, q) => { asked.push([s.site_key, q.ep, !!q.speed]); return { ok: true, need: 256, kbps: s === B ? 256 * 2 : 256 * 4 }; } });
            await feed(app, h, 3, d16); for (let i = 0; i < 6; i++) await idle();
            eq([asked, app.switched, app.tips], [[['b', '第5集', true], ['c', '第5集', true]], ['c'], ['「A」跟不上 2 倍速，换到「C」']], '别的线路都没测过速度 → 当场一条一条量,够 2 倍速的才换');
            ok(!app.segs.includes('b') && app.segs.includes('c'), '…量出来不够快的不记(和正在放的视频抢着带宽,偏低)', app.segs);
        }
        {
            const { h } = at2({ buffered: { length: 1, start: () => 0, end: () => 160 } }), app = mkApp({ _stallS: playing(), availableSources: [A, seg(C, 3)] });
            await feed(app, h, 5, d16); await idle();
            eq([app.switched, app.tips], [[], []], '缓冲还有 60 秒:先不打断(倍速常常只开一小会儿)');
            const x = at2({ playbackRate: 1 }), app1 = mkApp({ _stallS: playing(), availableSources: [A, seg(C, 3)] });
            await feed(app1, x.h, 5, d16); await idle();
            eq([app1.switched, app1.tips], [[], []], '同样的网速放 1 倍:够用,不管');
        }
        {
            const { h } = at2(), app = mkApp({ _stallS: playing() });
            await feed(app, h, 3); await idle();
            eq([app.switched, app.tips], [['b'], ['「A」太卡了，换到「B」']], '2 倍速、但 1 倍都跟不上 → 是线路慢,照旧换');
            ok(app.segv.kbps < app.segv.need * 1.3, '…记成视频慢', app.segv);
            const y = at2(), app2 = mkApp({ _stallS: playing(), availableSources: [A, seg(B, 1.5), seg(C, 3)] });
            await app2._stallSwitch('long');
            eq([app2.switched, app2.tips], [['c'], ['「A」太卡了，换到「C」']], '倍速放着卡满 15 秒:照旧换,够这个倍速的排前面');
        }
        {   // 原生通道(iPad / iPhone)看不到分片速度:当场量一下在播这条
            const nat = (o) => { box.dp = { plugins: {}, video: mkVid({ playbackRate: 1.5 }), options: { playbackSpeed: [1, 1.25, 1.5, 2] } }; return mkApp(Object.assign({ _stallS: playing(), _activeFinalUrl: 'https://w/?url=x', availableSources: [A, seg(B, 1.4)] }, o)); };
            const a1 = nat({ _lineNow: async () => ({ ok: true, kbps: 256 * 1.45, need: 256 }) }); await a1._stallSwitch('often');
            eq([a1.switched, a1.tips], [[], [['网速跟不上 1.5 倍速', '调到 1.25 倍']]], '原生通道:量出来 1 倍够、1.5 倍不够 → 劝调低');
            const a2 = nat({ _lineNow: async () => ({ ok: true, kbps: 100, need: 256 }) }); await a2._stallSwitch('often');
            eq([a2.switched, a2.tips], [['b'], ['「A」太卡了，换到「B」']], '原生通道:量出来 1 倍都不够 → 照旧换线');
            const a3 = nat({ _lineNow: async () => null }); await a3._stallSwitch('often');
            eq([a3.switched, a3.tips], [[], [['网速跟不上 1.5 倍速', '调回正常速度']]], '原生通道:量不出来 → 不乱换,劝回正常速度');
            const a4 = nat({ _lineNow: async () => { box.dp.video.playbackRate = 1; return { ok: true, kbps: 256 * 1.45, need: 256 }; } }); await a4._stallSwitch('often');
            eq([a4.switched, a4.tips], [[], []], '量的时候自己把倍速调回去了:什么都不说');
        }
        {   // 已经换过 2 次 / 没有别的线路:不换,真卡着才说一声,只说一次
            const { h } = at2(), app = mkApp({ _stallS: playing(), _stallSwNav: { nav: 1, n: 2 }, availableSources: [A, seg(C, 3)] });
            await feed(app, h, 3, d16); await idle();
            eq([app.switched, app.tips.length], [[], 1], '换过 2 次了:倍速跟不上也不再换,只劝调低');
            at2({ playbackRate: 1 }); const app2 = mkApp({ _stallS: playing(), availableSources: [A] });
            await app2._stallSwitch('slowfrag'); eq(app2.tips, [], '分片慢、还没真卡住:没处换也不吵');
            await app2._stallSwitch('often'); await app2._stallSwitch('long');
            eq(app2.tips, ['网速有点慢，暂停缓冲一会儿再看会顺一些'], '真卡着又没处换:说一声,一次打开只说一次');
        }
    }
    // #⏱️ 原生通道时钟冻住:_stallTick 认得出 → 不换线,换一个新 <video> 重载本集、接着估计的位置放;每集只救一次
    {
        let frames = 0, clock = 1e6;
        const box2 = Object.assign({}, box, { console: { log() { }, warn() { } }, Date: { now: () => clock } });
        const P2 = vm.runInNewContext('({' + ['_stallKey', '_midPos', '_stallTick', '_cutTick', 'async _stallSwitch', '_viaSet', '_stallResumeTake', '_epMatchKey', '_posNow', '_clockRescue'].map(meth).join(',\n') + '})', box2);
        ok(meth('_clockRescue').trim().startsWith('_clockRescue('), '抽得出 _clockRescue');
        const v = mkVid({ currentTime: 0, duration: 1190, playbackRate: 2, getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) });
        box2.dp = { plugins: {}, video: v, notice() { } };
        const app = Object.assign(Object.create(P2), mkApp(), { rebuilt: 0, played: [], _dpRebuildFresh() { this.rebuilt++; box2.dp = null; }, play(u) { this.played.push(u); } });
        for (let i = 0; i < 24 && box2.dp; i++) { clock += 500; frames += 12; app._stallTick(); }
        eq([app.switched, app.rebuilt, app.played], [[], 1, ['a5']], '原生、画面在走、currentTime 停在 0 满 8 秒 → 不换线,重建 <video> 重载本集');
        ok(app._stallResume && app._stallResume.t > 10 && app._stallResume.t < 20 && app._stallResume.ep === '第5集', '接着估计的位置放(2 倍速走了 8 秒多 ≈ 17 秒)', app._stallResume);
        box2.dp = { plugins: {}, video: v, notice() { } }; app._clockRescue({ pos: 30, t: 0, ms: 9000, nf: 200 });
        eq(app.rebuilt, 1, '同一集只救一次(还冻住就不再重载)');
        const h = { _dgSrc: 'a' }; box2.dp = { plugins: { hls: h }, video: mkVid({ currentTime: 0, getVideoPlaybackQuality: () => ({ totalVideoFrames: frames += 12 }) }) };
        const app2 = Object.assign(Object.create(P2), mkApp(), { _clockRescue() { this.hit = 1; } });
        for (let i = 0; i < 24; i++) { clock += 500; app2._stallTick(); }
        ok(!app2.hit, 'hls.js 通道不走这条');
    }
}

console.log('⑧ 视频测速实跑(_segProbe 原文在假网络里跑,虚拟时钟)');
{
    // 清单:net.memo[url] = 测延迟时记下的清单(不用再拉);net.pl[url] = { ms, body } 现拉,走 ms 毫秒。
    // 分片:net.seg[url] = { total(Content-Length), chunks: [[从发请求算的毫秒, 这一块字节]] };150ms 的计时器按虚拟时间走
    const meth = (n) => m(n) + '\n                }';
    const SEGP = new Function('return ' + /const SEG_PICK = (\{[^}]*\});/.exec(HTML)[1])();
    // extra:再从 index.html 取哪些方法(_segGate / _segFastest / _segRun …);setTimeout 也走虚拟时钟:在拉分片的那条每走一步(150ms / 一块)
    //   先让出一拍(别的 await 都跑完、到点的定时器触发了)再接着拉;没人在拉时 settle() 把时钟拨到下一个定时器
    const idle = () => new Promise(r => setImmediate(r));
    const mkProbe = (net, extra) => {
        let vt = 0, tid = 0;
        const ticks = new Map(), timers = new Map(), st = { inflight: 0, max: 0, segs: [], reading: 0 };
        const runTicks = () => {
            for (const f of [...ticks.values()]) f();
            let fired = false;
            for (const [id, x] of [...timers]) if (x.at <= vt) { timers.delete(id); x.f(); fired = true; }
            return fired;
        };
        const step = async () => { runTicks(); st.reading++; await idle(); st.reading--; };
        const fetchT = async (url) => { const r = net.pl && net.pl[url]; if (!r) return { ok: false, status: 404 }; vt += r.ms || 0; return { ok: true, status: 200, url: r.at || url, text: async () => r.body }; };
        const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        const fetchSeg = async (url, opt) => {
            st.segs.push(url);
            const s = net.seg && net.seg[url], sig = opt.signal, start = vt;
            if (!s) return { ok: false, status: 404 };
            let i = 0, open = true;
            const close = () => { if (open) { open = false; st.inflight--; } };
            st.inflight++; st.max = Math.max(st.max, st.inflight);
            sig.addEventListener('abort', close);
            const read = async () => {
                if (sig.aborted) throw abortErr();
                if (i >= s.chunks.length) { close(); return { done: true }; }
                const at = start + s.chunks[i][0];
                while (vt + 150 < at && !sig.aborted) { vt += 150; await step(); }
                if (!sig.aborted) { vt = Math.max(vt, at); await step(); }
                if (sig.aborted) throw abortErr();
                if (s.onChunk) s.onChunk(i);
                st.got = (st.got || 0) + s.chunks[i][1];
                return { done: false, value: { byteLength: s.chunks[i++][1] } };
            };
            return { ok: true, status: 200, headers: { get: k => (k === 'content-length' && s.total ? String(s.total) : null) }, body: { getReader: () => ({ read }) } };
        };
        const self = new Function('DgStall', 'fetchT', 'fetch', 'performance', 'Date', 'location', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'console', '_navSeq', 'SEG_PICK',
            'return {\n' + ['async _segProbe', '_segTake', '_segNext', '_segMid', '_segTopVariant', ...(extra || [])].map(meth).join(',\n') + '\n};')(
            W, fetchT, fetchSeg, { now: () => vt }, { now: () => 1e12 + vt }, { protocol: 'https:' },
            (f) => { ticks.set(++tid, f); return tid; }, (id) => { ticks.delete(id); },
            (f, ms) => { timers.set(++tid, { at: vt + (ms || 0), f }); return tid; }, (id) => { timers.delete(id); }, { log() { } }, 1, SEGP);
        Object.assign(self, {
            _isKzUrl: () => false, _activePlaySeq: 0,
            _segPlGet: (urls) => { const u = urls.find(x => net.memo && net.memo[x]); return u ? { url: u, text: net.memo[u] } : null; }
        });
        // 等 p 落定:微任务跑空了还没落定 = 只剩定时器在等 → 时钟 150ms 一步拨到下一个定时器
        const settle = async (p) => {
            let done = false, v;
            p.then(x => { done = true; v = x; }, () => { done = true; });
            for (let n = 0; n < 10000 && !done; n++) {
                await idle();
                if (done) break;
                if (st.reading) continue;
                if (!timers.size) throw new Error('settle: 卡住了(没有定时器)');
                const at = Math.min(...[...timers.values()].map(x => x.at));
                if (at <= vt) runTicks();
                while (vt < at) { vt = Math.min(vt + 150, at); runTicks(); }
            }
            return v;
        };
        return { self, st, settle, vt: () => vt, probe: (k, alive) => self._segProbe({ site_key: k, vod_play_url: '第1集$https://' + k + '/i.m3u8' }, alive || (() => true)) };
    };
    const media = (k, dur) => '#EXTM3U\n#EXTINF:' + dur + ',\n' + k + '0.ts\n#EXTINF:' + dur + ',\n' + k + '1.ts\n#EXTINF:' + dur + ',\n' + k + '2.ts\n';
    // 首字节 ttfb 之后按 kbps 一块块到(每块 blk 字节),到 untilMs 为止
    const stream = (ttfb, kbps, blk, untilMs) => { const out = []; for (let t = ttfb; t <= untilMs; t += blk / 1024 / kbps * 1000) out.push([t, blk]); return out; };
    {
        // #7 快线路:首字节 300ms,之后 5MB/s;这一片 4 秒 2000KB → 码率 500KB/s。旧版 128KB 一到(首字节后 26ms)就停、按含首字节等待算 → 约 590K/s,被记成视频慢
        const net = { memo: { 'https://f/i.m3u8': media('f', 4) }, seg: { 'https://f/f1.ts': { total: 2048000, chunks: stream(300, 5000, 65536, 3000) } } };
        const r = await mkProbe(net).probe('f');
        ok(r && r.need === 500 && r.kbps >= 4000 && r.kbps >= r.need * 1.3, '快线路(5MB/s、首字节 300ms):首字节后满 50ms 才下「快」的结论,量出真速度,不被记成视频慢', r);
        const bt = { memo: { 'https://g/i.m3u8': media('g', 4) }, seg: { 'https://g/g1.ts': { total: 2048000, chunks: [[400, 600 * 1024]] } } };
        const r2 = await mkProbe(bt).probe('g');
        ok(r2 && r2.kbps === Math.round(600 / 0.4), '一下子全到(主线程忙时攒成一块):照旧从发请求算起', r2);
    }
    {
        // #8 两条一起测:分片排队一条一条拉(不分本机带宽),排队的时间不算进后一条的测速窗口
        const net = {
            memo: { 'https://s/i.m3u8': media('s', 4), 'https://f/i.m3u8': media('f', 4) },
            seg: { 'https://s/s1.ts': { chunks: stream(300, 100, 16384, 3000) }, 'https://f/f1.ts': { total: 2048000, chunks: stream(200, 5000, 65536, 3000) } }
        };
        const E = mkProbe(net);
        const [rs, rf] = await Promise.all([E.probe('s'), E.probe('f')]);
        ok(E.st.max === 1 && E.st.segs.length === 2, '同时测两条:分片同一时间只拉一条', E.st);
        ok(rs && rs.kbps < 130 && rs.kbps < rs.need * 1.3, '慢线路照样量出慢(100K/s)', rs);
        ok(rf && rf.kbps >= 4000, '排在后面的快线路:等前一条的时间不算,量出真速度', rf);
        const P2 = mkProbe(net);
        P2.self._activePlaySeq = 1;
        ok(await P2.probe('f') === null && !P2.st.segs.length, '这次打开已经开播(play() 跑过):不再拉分片(不和播放抢带宽)');
        const P3 = mkProbe({ memo: net.memo, seg: { 'https://s/s1.ts': Object.assign({}, net.seg['https://s/s1.ts'], { onChunk: (i) => { if (i === 2) P3.self._activePlaySeq = 1; } }) } });
        ok(await P3.probe('s') === null && P3.st.inflight === 0, '拉着的时候开播了:停下、没结论(不算慢)');
    }
    {
        // #9 清单这步慢:主清单 1.9 秒 + 子清单 1.9 秒,4 秒只剩 0.2 秒 → 没结论(旧版:0K/s、视频慢记 1 小时)
        const ttfbSeg = { total: 1024000, chunks: stream(300, 1000, 65536, 3000) };
        const net = {
            pl: { 'https://p/i.m3u8': { ms: 1900, body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nhi/i.m3u8\n' }, 'https://p/hi/i.m3u8': { ms: 1900, body: media('p', 4) } },
            seg: { 'https://p/hi/p1.ts': ttfbSeg }
        };
        const E = mkProbe(net);
        ok(await E.probe('p') === null && !E.st.segs.length, '清单把 4 秒用得只剩不到 1.5 秒:不拉分片,没结论(不算慢)');
        // 剩 1.6 秒:首字节 1.55 秒才到,到点不到 32KB → 量不出,没结论;同一条分片窗口满 3 秒 → 照常量出慢
        const late = { chunks: stream(1550, 100, 16384, 3000) };
        const E2 = mkProbe({ pl: { 'https://q/i.m3u8': { ms: 2400, body: media('q', 4) } }, seg: { 'https://q/q1.ts': late } });
        ok(await E2.probe('q') === null && E2.st.segs.length === 1, '窗口被清单压短、首字节都快到点了:没结论,不记 0K/s');
        const r3 = await mkProbe({ memo: { 'https://q/i.m3u8': media('q', 4) }, seg: { 'https://q/q1.ts': late } }).probe('q');
        ok(r3 && r3.kbps > 50 && r3.kbps < 130, '同一条分片、窗口没被压短:照常量出慢(不是一律不算)', r3);
    }
    {
        // 西瓜:清单会跳到它的 CDN,分片只有那边是齐的(按原地址拼 = 401 / 慢的源服务器)→ 现拉的和测延迟时记下的都按跳转后的地址拼
        const seg = { 'https://cdn/hls/x1.ts': { total: 2048000, chunks: stream(300, 5000, 65536, 3000) } };
        const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nhls/m.m3u8\n', child = { 'https://cdn/hls/m.m3u8': { body: media('x', 4) } };
        const A = mkProbe({ pl: { 'https://x/i.m3u8': { body: master, at: 'https://cdn/i.m3u8' }, ...child }, seg });
        ok((await A.probe('x') || {}).need === 500 && A.st.segs.join() === 'https://cdn/hls/x1.ts', '清单被跳走:分片按跳转后的地址拉', A.st.segs);
        const B = mkProbe({ pl: { 'https://x/i.m3u8': { body: master }, 'https://x/hls/m.m3u8': { body: media('x', 4), at: 'https://cdn/hls/m.m3u8' } }, seg });
        ok((await B.probe('x') || {}).need === 500 && B.st.segs.join() === 'https://cdn/hls/x1.ts', '只有子清单被跳走:同样', B.st.segs);
        const K = new Function('Date', 'return {\n' + ['_segPlPut', '_segPlGet'].map(meth).join(',\n') + '\n};')({ now: () => 1e12 });
        K._segPlPut('https://x/i.m3u8', master, 'https://cdn/i.m3u8');
        const C = mkProbe({ pl: child, seg });
        C.self._segPlGet = (u) => K._segPlGet(u);
        ok((await C.probe('x') || {}).need === 500 && C.st.segs.join() === 'https://cdn/hls/x1.ts', '接着用测延迟时拉到的清单:也记得它跳到了哪', C.st.segs);
    }
    {
        // #11 EXT-X-BYTERANGE:整部一个 600MB 文件、按段取。码率按这一段(500000 字节 / 4 秒 ≈ 122KB/s)算,不按整个文件(封顶 1500)
        const W2 = mkProbe({}).self;
        const brPl = '#EXTM3U\n#EXT-X-VERSION:4\n#EXTINF:4,\n#EXT-X-BYTERANGE:500000@0\nmovie.mp4\n#EXTINF:4,\n#EXT-X-BYTERANGE:500000@500000\nmovie.mp4\n#EXTINF:4,\n#EXT-X-BYTERANGE:500000@1000000\nmovie.mp4\n';
        const sm = W2._segMid(brPl, 'https://b/v/i.m3u8');
        ok(sm && sm.url === 'https://b/v/movie.mp4' && sm.dur === 4 && sm.len === 500000, '_segMid:BYTERANGE 带上这一段的长度', sm);
        ok(W2._segMid(media('x', 4), 'https://x/i.m3u8').len === 0, '_segMid:普通清单 len = 0(照旧用 Content-Length)');
        const r = await mkProbe({ memo: { 'https://b/i.m3u8': brPl.split('movie.mp4').join('https://b/v/movie.mp4') }, seg: { 'https://b/v/movie.mp4': { total: 600 * 1024 * 1024, chunks: [[100, 40000], [600, 512000]] } } }).probe('b');
        ok(r && r.need === 122 && r.kbps === 1000 && r.kbps >= r.need * 1.3, 'BYTERANGE 线路 1MB/s:码率 122KB/s 跟得上,不被整个文件的大小记成视频慢', r);
    }
    {
        // 复查 #7:拉够 512KB 也得首字节后满 50ms(再来 ≥128KB)才停。旧版 10MB/s 以上 512KB 不到 50ms 就到,按含首字节等待算 →
        //   越快量得越慢(首字节 800ms 的 10~50MB/s 只量出 600 多,码率 500 时记成视频慢;码率 1500 的首字节 300ms 就被记慢)
        const at = (ttfb, mbps, need) => mkProbe({ memo: { 'https://f/i.m3u8': media('f', 4) }, seg: { 'https://f/f1.ts': { total: need * 4 * 1024, chunks: stream(ttfb, mbps * 1000, 65536, 3000) } } }).probe('f');
        for (const [ttfb, need] of [[300, 500], [800, 500], [300, 1500]]) {
            const sp = [8, 10, 20, 50], rs = [];
            for (const v of sp) rs.push(await at(ttfb, v, need));
            ok(rs.every((r, k) => r && r.need === need && r.kbps >= need * 1.3 && r.kbps >= sp[k] * 1000 * 0.9), `首字节 ${ttfb}ms、码率 ${need}KB/s:8 / 10 / 20 / 50MB/s 都量出真速度,不被记成视频慢`, rs.map(r => r && r.kbps));
        }
        const E4 = mkProbe({ memo: { 'https://h/i.m3u8': media('h', 4) }, seg: { 'https://h/h1.ts': { total: 6144000, chunks: stream(300, 100000, 65536, 3000) } } });
        const r4 = await E4.probe('h');
        ok(r4 && r4.kbps >= r4.need * 1.3 && E4.st.got <= 4 * 1024 * 1024, '100MB/s:50ms 不到就拉满 4MB → 停(不白拉),按含首字节等待算也够快', { r: r4, got: E4.st.got });
        // 主线程忙了 400ms:首字节后一下子读出 512KB(一块),之后按 3MB/s 来。旧版 512KB 一到就停、按含首字节等待算 → 731K/s,码率 600 时记成视频慢
        const bunch = (ch) => mkProbe({ memo: { 'https://g/i.m3u8': media('g', 4) }, seg: { 'https://g/g1.ts': { total: 600 * 4 * 1024, chunks: ch } } }).probe('g');
        const r5 = await bunch([[700, 512 * 1024], ...stream(721, 3000, 65536, 3000)]);
        ok(r5 && r5.need === 600 && r5.kbps >= 2500 && r5.kbps >= r5.need * 1.3, '攒成一块读出 512KB:接着拉满 50ms,按之后的速度算(3MB/s),不记成视频慢', r5);
        // 攒的那块之后只再来一小块(16KB / 60ms)就停的话,按这一小块算 → 266K/s;要再来 ≥128KB 才算数
        const r6 = await bunch([[700, 512 * 1024], [760, 16384], ...stream(781, 3000, 65536, 3000)]);
        ok(r6 && r6.kbps >= 1000 && r6.kbps >= r6.need * 1.3, '攒的那块之后只来了一小块:不按这一小块下结论,再来 ≥128KB 才算', r6);
    }
    {
        // 复查 #8:分片排队要有边 —— 起播前的闸 / 找最快在等的站插到测延迟时开的预测前面;闸最多 4.5 秒、找最快最多 8 秒,排着的不等
        const slowSeg = { chunks: stream(1000, 100, 16384, 3000) };   // 首字节 1 秒、100K/s:占着 2.3 秒才判慢
        const fastSeg = { total: 2048000, chunks: stream(300, 5000, 65536, 3000) };
        // 起播前按视频速度定线(_segPick + _segPlan 原文):选线换成桩 —— 同一分级里视频速度为主(和 _pickPreferred 一样:测过的里比最快慢 15% 以上的不要,
        //   测过的在前、快的在前);标了 better 的算分级更好(排最前,_srcBetter 认它)
        const mkGate = (segs, extra) => {
            const memo = {}, sg = {}, S = {};
            for (const k of Object.keys(segs)) { memo['https://' + k + '/i.m3u8'] = media(k, 4); sg['https://' + k + '/' + k + '1.ts'] = segs[k]; S[k] = { site_key: k, site_name: k, latency: 100, vod_play_url: '第1集$https://' + k + '/i.m3u8' }; }
            const E = mkProbe({ memo, seg: sg }, ['async _segPick', '_segPlan', '_segSp', '_segRaw', '_segFull', '_segWait', '_segRun', '_segApply', ...(extra || [])]);
            const self = E.self;
            const pickIn = (l) => {
                const c = l.filter(s => typeof s.latency === 'number' && s.latency < 9000), nf = c.filter(s => !s._slow), cands = nf.length ? nf : c;
                if (!cands.length) return null;
                const sp = (x) => self._segSp(x);
                let top = -1;
                cands.forEach(x => { const v = sp(x); if (v !== null && v > top) top = v; });
                const pool = cands.filter(x => { const v = sp(x); return v === null || top < 0 || v >= top * 0.85; });
                const pick = pool.slice().sort((a, b) => ((b.better ? 1 : 0) - (a.better ? 1 : 0)) || ((sp(a) === null ? 1 : 0) - (sp(b) === null ? 1 : 0)) || ((sp(b) || 0) - (sp(a) || 0)))[0];
                return { pick, cands, cls: 0 };
            };
            Object.assign(self, {
                _segSet() { }, _isKzSource: () => false, _srcReachClass: () => 0, _srcBetter: (a, b) => !!(a.better && !b.better), dgAnon: false, srcSpeedText: () => '', srcProfile: (x) => ({ geo: !!x.geo }), _srcGeoOut: (x) => !!x.geo,
                _autoPickIn: pickIn, _autoPick: (l) => (pickIn(l) || {}).pick || null, currentGroup: { sources: Object.values(S) }
            });
            return { E, S };
        };
        const host = (u) => new URL(u).host;
        {
            const E = mkProbe({ memo: Object.fromEntries(['s1', 's2', 's3', 'g'].map(k => ['https://' + k + '/i.m3u8', media(k, 4)])), seg: { 'https://s1/s11.ts': slowSeg, 'https://s2/s21.ts': slowSeg, 'https://s3/s31.ts': slowSeg, 'https://g/g1.ts': fastSeg } });
            E.self._segPending = { seq: 1, want: new Set() };
            const ps = ['s1', 's2', 's3', 'g'].map(k => E.probe(k));
            E.self._segPending.want.add('g');   // 已经排上了才说要它(闸接手测延迟时开的那份)也算
            const rs = await Promise.all(ps);
            eq(E.st.segs.map(host), ['s1', 'g', 's2', 's3'], '_segTake:闸在等的站排到测延迟时开的预测前面(拉着的那条不打断)');
            ok(E.st.max === 1 && rs[3] && rs[3].kbps >= 4000 && rs[0] && rs[0].kbps < 130, '插队以后照样一次只拉一条、各自量得准', { st: E.st, rs });
        }
        {
            // 闸(原文)的 pick 不在预测里:排在 3 条慢的预测后面要等 6.9 秒 → 插到前面,2.6 秒左右测完放行
            const { E, S } = mkGate({ s1: slowSeg, s2: slowSeg, s3: slowSeg, g: fastSeg });
            ['s1', 's2', 's3'].forEach(k => E.self._segRun(S[k], () => true));   // _segPrefetch 那样开的(不 want)
            const got = await E.settle(E.self._segPick(S.g, () => [S.g], 1, () => true).then(r => ({ r, kbps: S.g._segKBps, t: E.vt() })));
            ok(got.r === S.g && got.kbps >= 4000 && got.t < 3000, '起播前的闸:pick 插到预测前面,测完就放行(不等 3 条慢的)', got.kbps + 'K/s @' + got.t + 'ms');
            ok(E.st.segs.map(host).slice(0, 2).join() === 's1,g', '闸的 pick 第二个拉(s1 已经在拉,不打断)', E.st.segs);
        }
        {
            // pick 的分片首字节要 2.5 秒,排在一条慢的预测(2.3 秒)后面:4.5 秒到了还没测完 → 闸不等,原样放行 pick(它在后台接着测)
            const { E, S } = mkGate({ s1: slowSeg, g: { chunks: stream(2500, 800, 16384, 3000) } });
            E.self._segRun(S.s1, () => true);
            const got = await E.settle(E.self._segPick(S.g, () => [S.g], 1, () => true).then(r => ({ r, measured: typeof S.g._segKBps === 'number', t: E.vt() })));
            ok(got.r === S.g && !got.measured && got.t >= 4500 && got.t < 4800, '起播前的闸最多等 4.5 秒:到点 pick 还没测完 → 不等,原样放行', got);
            ok(E.self._segPending.map.has('g') || typeof S.g._segKBps === 'number', '没测完的那条接着测(开播以后自己停)');
        }
        {
            // 平常:挑出来的那条 1 小时内测过、不慢(放的时候后台测的)→ 马上放行,谁都不测
            const { E, S } = mkGate({ g: fastSeg, h: fastSeg });
            Object.assign(S.g, { _segKBps: 600, _segNeed: 400 });
            const got = await E.settle(E.self._segPick(S.g, () => [S.g, S.h], 1, () => true).then(r => ({ r, t: E.vt() })));
            ok(got.r === S.g && got.t === 0 && !E.st.segs.length, '平常:挑出来的那条测过、不慢 → 马上放行(不拉分片)', got.t);
        }
        {
            // 平常:挑出来的 g 没测过(分级更好),另有测过、不慢的 f 垫底 → 只测 g,测完就放行(不顺带测下一条);g 够快 → 还是 g
            const { E, S } = mkGate({ g: fastSeg, f: fastSeg, h: fastSeg });
            S.g.better = true;
            Object.assign(S.f, { _segKBps: 800, _segNeed: 400 });
            const got = await E.settle(E.self._segPick(S.g, () => [S.g, S.f, S.h], 1, () => true).then(r => ({ r, t: E.vt() })));
            ok(got.r === S.g && got.t < 1500 && E.st.segs.map(host).join() === 'g', '平常:没测过的 pick 有测过的线路垫底 → 只测它', { t: got.t, segs: E.st.segs });
            // 没有垫底的:pick 和下一条一起开测(pick 慢了好接上),pick 测完不慢就放行、不等下一条
            const G = mkGate({ g: fastSeg, h: slowSeg });
            G.S.g.better = true;
            const got2 = await G.E.settle(G.E.self._segPick(G.S.g, () => [G.S.g, G.S.h], 1, () => true).then(r => ({ r, t: G.E.vt(), h: typeof G.S.h._segKBps === 'number' })));
            ok(got2.r === G.S.g && !got2.h && got2.t < 1500 && G.E.st.segs[0] && host(G.E.st.segs[0]) === 'g', '平常:pick 测完就放行,顺带开测的下一条不等', got2);
        }
        {
            // 平常:pick 测出来视频慢 → 换下一条(它一起开测的,测完不慢就用)
            const { E, S } = mkGate({ g: slowSeg, h: fastSeg });
            S.g.better = true;
            const got = await E.settle(E.self._segPick(S.g, () => [S.g, S.h], 1, () => true).then(r => ({ r, t: E.vt() })));
            ok(got.r === S.h && S.g._slow && got.t < 4500, '平常:pick 视频慢 → 换一起开测的下一条', { r: got.r && got.r.site_key, t: got.t });
        }
        {
            // 自动选最快:6 条都只有 2 倍码率(不够快)、首字节 1.5 秒,排队一条条拉要十几秒 → 8 秒到了按测出来的挑,剩下的不等
            const segs = {}; for (const k of ['a', 'b', 'c', 'd', 'e', 'f']) segs[k] = { total: 2048000, chunks: stream(1500, 1000, 65536, 3000) };
            const { E, S } = mkGate(segs);
            const list = Object.values(S); list.forEach((s, i) => { s.latency = 100 + i; });
            const got = await E.settle(E.self._segPick(S.a, () => list, 1, () => true, true, 1).then(r => ({ r, f: typeof S.f._segKBps === 'number', n: list.filter(s => typeof s._segKBps === 'number').length, t: E.vt() })));
            ok(got.r && typeof got.r._segKBps === 'number' && !got.f && got.n >= 3 && got.n < 6 && got.t >= 8000 && got.t < 8400, '自动选最快最多再等 8 秒:到点按已经测出来的挑,还在排 / 在拉的那条不等', { n: got.n, f: got.f, t: got.t });
            ok(E.st.max === 1, '自动选最快:分片照样一次只拉一条');
        }
        {
            // 自动选最快:1 小时内测过、够快(≥码率×3.4)的那条挑出来了,别的没测过但分级不比它好 → 马上定,不拉分片、不等
            const { E, S } = mkGate({ a: fastSeg, b: fastSeg, c: fastSeg });
            Object.assign(S.a, { _segKBps: 2000, _segNeed: 500 });
            const got = await E.settle(E.self._segPick(S.a, () => [S.a, S.b, S.c], 1, () => true, true, 1e12).then(r => ({ r, t: E.vt() })));
            ok(got.r === S.a && got.t === 0 && !E.st.segs.length, '自动选最快:缓存里已有够快的线路 → 马上定(不再等测延迟 / 不拉分片)', got.t);
        }
        {
            // 自动选最快:挑出来的只有 2 倍码率 → 别的都开测;b 先测出够快 → 马上定 b,c / d 不等
            const { E, S } = mkGate({ a: fastSeg, b: fastSeg, c: slowSeg, d: slowSeg });
            Object.assign(S.a, { _segKBps: 1000, _segNeed: 500 });
            const got = await E.settle(E.self._segPick(S.a, () => [S.a, S.b, S.c, S.d], 1, () => true, true, 1e12).then(r => ({ r, t: E.vt(), c: typeof S.c._segKBps === 'number' })));
            ok(got.r === S.b && !got.c && got.t < 1500, '自动选最快:测出一条够快的就定,还在排的不等', { r: got.r && got.r.site_key, t: got.t, c: got.c });
        }
        {
            // 自动选最快:还在测延迟的线路分级更好 → 等它(测出来又够快 → 挑它);一直没测完 → 等到开剧满 4 秒就按现有的挑
            const { E, S } = mkGate({ a: fastSeg });
            Object.assign(S.a, { _segKBps: 2000, _segNeed: 500 });
            const p = { site_key: 'p', site_name: 'p', latency: '...', better: true };
            const got = await E.settle(E.self._segPick(S.a, () => { if (E.vt() >= 1000 && p.latency === '...') Object.assign(p, { latency: 100, _segKBps: 3000, _segNeed: 500 }); return [S.a, p]; }, 1, () => true, true, 1e12).then(r => ({ r, t: E.vt() })));
            ok(got.r === p && got.t >= 1000 && got.t < 1500, '自动选最快:分级更好的还在测延迟 → 等它测完,够快就挑它', { r: got.r && got.r.site_key, t: got.t });
            const G = mkGate({ a: fastSeg });
            Object.assign(G.S.a, { _segKBps: 2000, _segNeed: 500 });
            const q = { site_key: 'q', site_name: 'q', latency: '...', better: true };
            const got2 = await G.E.settle(G.E.self._segPick(G.S.a, () => [G.S.a, q], 1, () => true, true, 1e12).then(r => ({ r, t: G.E.vt() })));
            ok(got2.r === G.S.a && got2.t >= 4000 && got2.t < 4400, '自动选最快:还在测的一直测不完 → 等到开剧满 4 秒,按现有的挑', got2.t);
            const H = mkGate({ a: fastSeg });
            Object.assign(H.S.a, { _segKBps: 2000, _segNeed: 500 });
            const got3 = await H.E.settle(H.E.self._segPick(H.S.a, () => [H.S.a, { site_key: 'w', site_name: 'w', latency: '...' }], 1, () => true, true, 1e12).then(r => ({ r, t: H.E.vt() })));
            ok(got3.r === H.S.a && got3.t === 0, '自动选最快:还在测的分级不比挑出来的好(它够快)→ 不等', got3.t);
        }
    }
    {
        // 放起来以后的后台测速(bg):开播了也照测;拉分片前 go()、拉着时 keep(t0) 让着播放;每条最多 768KB;不为它去要详情;拉了多少记进 bytes
        const CAP = W.SEGBG.CAP;
        const mkBg = (o) => Object.assign({ cap: CAP, bytes: 0, go: async () => true, keep: () => true, busy: () => 0 }, o || {});
        const src = (k) => ({ site_key: k, vod_play_url: '第1集$https://' + k + '/i.m3u8' });
        {
            const E = mkProbe({ memo: { 'https://h/i.m3u8': media('h', 4) }, seg: { 'https://h/h1.ts': { total: 6144000, chunks: stream(300, 100000, 65536, 3000) } } });
            E.self._activePlaySeq = 1;   // 已经开播
            const bg = mkBg();
            const r = await E.settle(E.self._segProbe(src('h'), () => true, bg));
            ok(r && r.kbps >= r.need * 1.3 && E.st.got <= CAP && bg.bytes === E.st.got, '后台测:开播了照测;100MB/s 也只拉到 768KB 就停(起播前的测速最多 4MB)', { r, got: E.st.got, bytes: bg.bytes });
            const E2 = mkProbe({ memo: { 'https://h/i.m3u8': media('h', 4) }, seg: { 'https://h/h1.ts': { total: 6144000, chunks: stream(800, 100000, 65536, 3000) } } });
            const r2 = await E2.settle(E2.self._segProbe(src('h'), () => true, mkBg()));
            ok(r2 === null, '后台测:首字节 800ms、50ms 内就拉满 768KB → 算出来偏低、够不上 1500KB/s 码率:没结论,不把好线路记成慢', r2);
        }
        {
            const E = mkProbe({ memo: { 'https://s/i.m3u8': media('s', 4) }, seg: { 'https://s/s1.ts': { chunks: stream(300, 100, 16384, 3000) } } });
            let n = 0;
            const bg = mkBg({ keep: () => ++n < 4 });   // 拉了一会儿播放器开始拉分片
            const r = await E.settle(E.self._segProbe(src('s'), () => true, bg));
            ok(r === null && E.st.inflight === 0 && bg.bytes > 0 && bg.bytes === E.st.got, '后台测:拉着时播放器开始拉分片 → 马上停、没结论(不记成慢),已经拉的字节照记', { r, bytes: bg.bytes, got: E.st.got });
        }
        {
            const E = mkProbe({ memo: { 'https://g/i.m3u8': media('g', 4) }, seg: { 'https://g/g1.ts': { chunks: stream(300, 1000, 65536, 3000) } } });
            const r = await E.settle(E.self._segProbe(src('g'), () => true, mkBg({ go: async () => false })));
            ok(r === null && !E.st.segs.length, '后台测:要拉分片时播放器还在拉 / 缓冲不够(go() 不过)→ 不拉');
            let waited = false;
            const E2 = mkProbe({ memo: { 'https://g/i.m3u8': media('g', 4) }, seg: { 'https://g/g1.ts': { total: 1024000, chunks: stream(300, 1000, 65536, 3000) } } });
            const r2 = await E2.settle(E2.self._segProbe(src('g'), () => true, mkBg({ go: async () => { waited = true; await null; await null; return true; } })));
            ok(waited && r2 && E2.st.segs.length === 1, '后台测:go() 要等(播放器在拉)→ 等它说可以了再拉', r2);
        }
        {
            let asked = 0;
            const E = mkProbe({ pl: new Proxy({}, { get(t, k) { if (String(k).indexOf('/api/detail') === 0) asked++; return undefined; } }) });
            const r = await E.settle(E.self._segProbe({ site_key: 'x', vod_id: 1 }, () => true, mkBg()));
            ok(r === null && !E.st.segs.length && asked === 1, '后台测:不知道片源地址(继续观看的快照只留上次那条的选集)→ 要一次详情(只拉站点接口,不拉 m3u8)', { asked });
        }
        {
            const body = media('p', 4);
            const E = mkProbe({ pl: { 'https://p/i.m3u8': { ms: 200, body } }, seg: { 'https://p/p1.ts': { total: 1024000, chunks: stream(300, 1000, 65536, 3000) } } });
            const bg = mkBg();
            const r = await E.settle(E.self._segProbe(src('p'), () => true, bg));
            ok(r && bg.bytes === body.length + E.st.got, '后台测:现拉的清单也算进流量', { bytes: bg.bytes, pl: body.length, got: E.st.got });
            ok(r && r.share === 0, '后台测:播放器这段时间没拉分片 → share = 0', r);
        }
        {
            // 拉的这段时间里播放器一直在拉分片(busy 跟着时钟走):share ≈ 1,交给 segBgTrust 判算不算数
            const E = mkProbe({ memo: { 'https://q/i.m3u8': media('q', 4) }, seg: { 'https://q/q1.ts': { chunks: stream(300, 100, 16384, 3000) } } });
            const r = await E.settle(E.self._segProbe(src('q'), () => true, mkBg({ busy: () => E.vt() })));
            ok(r && r.share > 0.9 && !W.segBgTrust(r), '后台测:播放器同时一直在拉、量出「慢」→ share≈1,这回不算(稍后再测)', r);
        }
    }
}

console.log('⑨ 播放时在后台测其余线路的视频速度');
{
    // 判定表:网页 DgStall.segBgGate / segBgKeep 与电视版 play.js 同一条
    const base = { paused: false, seeking: false, ready: 4, hidden: false, offline: false, ahead: 30, toEnd: 1200, loading: false, idleMs: 3000 };
    const GCASES = [
        [{}, true, '正常放、缓冲 30 秒、播放器闲了 3 秒 → 开始拉'],
        [{ paused: true }, true, '暂停了也拉(缓冲够、播放器闲着,这时网最空)'],
        [{ paused: true, ahead: 10 }, false, '暂停了但缓冲不到 20 秒:不拉'],
        [{ afp: true }, false, '跳片头分析正在下一片:不开始(它下完这片就让)'],
        [{ seeking: true }, false, '在拖动不拉'],
        [{ ready: 2 }, false, '画面不够(卡住 / 在缓冲)不拉'],
        [{ hidden: true }, false, '页面在后台不拉'],
        [{ offline: true }, false, '断网不拉'],
        [{ ahead: 15 }, false, '前面缓冲不到 20 秒不拉'],
        [{ ahead: 6, toEnd: 6.5 }, true, '已经缓冲到片尾(还剩 6 秒):能拉'],
        [{ ahead: 1, toEnd: 1.5 }, false, '缓冲到片尾但只剩 1 秒:不拉'],
        [{ loading: true, idleMs: 0 }, false, '播放器正在拉分片:不拉'],
        [{ idleMs: 100 }, false, '播放器刚拉完一片(连着攒缓冲时两片之间只隔几十毫秒):不拉'],
        [{ idleMs: 600 }, true, '缓冲攒够了、播放器两片之间停着(2 秒一片的线路每片之间也有 1 秒多):能拉'],
        [{ idleMs: Infinity }, true, '原生 HLS(不知道拉没拉):只看缓冲'],
        [null, false, '不在正常放点播(snap = null):不拉'],
    ];
    for (const [o, want, name] of GCASES) {
        const x = o && Object.assign({}, base, o);
        eq(W.segBgGate(x), want, '网页 ' + name);
        eq(T.segBgGate(x), want, '电视 ' + name);
    }
    const KCASES = [
        [{}, true, '照常放:接着拉'],
        [{ loading: true, idleMs: 0 }, true, '播放器又开始拉分片:不停(缓冲够,不会卡),只记它占了多少时间'],
        [{ ahead: 7 }, false, '缓冲掉到 8 秒以下:停'],
        [{ ahead: 3, toEnd: 3.5 }, true, '缓冲到片尾了:接着拉'],
        [{ paused: true, ready: 2 }, true, '观众暂停了(不会卡):接着拉'],
        [{ ready: 2 }, false, '画面卡住:停'],
        [{ seeking: true }, false, '拖动:停'],
        [{ hidden: true }, false, '切到后台:停'],
        [{ offline: true }, false, '断网:停'],
        [{ abr: true, loading: true }, false, '多码率线路上播放器开始拉分片:停(不让 hls.js 估低带宽降画质)'],
        [{ abr: false, loading: true }, true, '只有一档画质:播放器拉分片不停(只记占比)'],
    ];
    for (const [o, want, name] of KCASES) {
        const x = Object.assign({}, base, o);
        eq(W.segBgKeep(x), want, '网页 ' + name);
        eq(T.segBgKeep(x), want, '电视 ' + name);
    }
    const TCASES = [
        [null, false, '没结果:不算'],
        [{ kbps: 100, need: 200 }, true, '没和播放器一起拉(share 没有):照算,慢就是慢'],
        [{ kbps: 100, need: 200, share: 0.2 }, true, '播放器只占 20% 的时间:照算'],
        [{ kbps: 100, need: 200, share: 0.6 }, false, '播放器占了 60% 的时间、量出慢:这回不算(偏低的慢不能信)'],
        [{ kbps: 900, need: 200, share: 0.6 }, true, '播放器占了 60% 的时间、量出来还是快:算(偏低了还够快)'],
    ];
    for (const [r, want, name] of TCASES) {
        eq(W.segBgTrust(r), want, '网页 ' + name);
        eq(T.segBgTrust(r), want, '电视 ' + name);
    }
    eq(T.SEGBG, W.SEGBG, '电视版阈值 / 流量上限相同');
    ok(W.SEGBG.CAP <= 1024 * 1024 && W.SEGBG.NAV_BYTES <= 20 * 1048576 && W.SEGBG.PAGE_BYTES <= 40 * 1048576 && W.SEGBG.WARM >= 8000 && W.SEGBG.AHEAD >= 20, '每条 ≤1MB、每次打开 ≤20MB、每个页面 ≤40MB;放稳 8 秒、缓冲 20 秒才开始');

    // 接线
    ok(/this\._srcLenTick\(\);[^\n]*\n\s*try \{ this\._segBgTick\(\); \} catch \(e\) \{ \}/.test(HTML), '网页:timeupdate 里调 _segBgTick(包 try,出错不影响别的)');
    ok(/h\.on\(Hls\.Events\.FRAG_LOADING, fragBusy\)/.test(HTML) && /h\.on\(Hls\.Events\.FRAG_LOADED, fragDone\)/.test(HTML) && /if \(d && d\.frag\) fragDone\(\)/.test(HTML), '网页:每个 hls 实例记播放器什么时候在拉分片(在 _attachHlsErrorHook 里)');
    ok(/hls\.on\(Hl\.Events\.FRAG_LOADING, function \(\) \{ hls\._tvLoadT = now\(\); \}\)/.test(PLAY) && /hls\.on\(Hl\.Events\.FRAG_LOADED, fragDone\)/.test(PLAY), '电视:同样记');
    const PLY = fs.readFileSync(path.join(ROOT, 'public/tv/player.js'), 'utf8');
    ok(/TV\.api\.segBackground\(work\.lines, \{/.test(PLY) && /if \(segBg\) \{ segBg\.stop\(\); segBg = null; \}/.test(PLY) && /skip: function \(l\) \{ return l === line\(\); \}/.test(PLY), '电视播放器:开后台测速、在播的那条不测、离开播放器就停');
    ok(/c\.innerHTML = lineChip\(work\.lines\[i\]\);/.test(PLY) && /if \(c\.classList\.contains\('fo'\) && TV\.reveal\) TV\.reveal\(c\);/.test(PLY), '电视播放器:线路页开着时只改测出来的那一块(遥控器焦点不丢),焦点块变宽了还在可见范围');

    // 网页 _segBg* 在沙箱里真跑(_segProbe 换成假的)
    const NAMES = ['_segBgTick', '_segBgNew', '_segBgSnap', '_segBgNext', 'async _segBgOne', '_segBgFlush'];
    const meth = (name) => { const s = m(name); return s ? s + '\n                }' : ''; };
    ok(NAMES.every(n => meth(n).trim().startsWith(n + '(')), '抽得出 ' + NAMES.join(' / '));
    let clock = 0;
    const box = { DgStall: W, _navSeq: 1, dp: null, document: { hidden: false }, navigator: { onLine: true }, window: {}, console: { log() { } }, performance: { now: () => clock }, setTimeout: (f) => { f(); return 0; } };
    const Q = vm.runInNewContext('({' + NAMES.map(meth).join(',\n') + '})', box);
    const vid = () => ({ paused: false, seeking: false, readyState: 4, currentTime: 100, duration: 2700, buffered: { length: 1, start: () => 90, end: () => 130 } });
    const setDp = () => { const h = { _dgLoadT: 0, _dgDoneT: 0 }; box.dp = { video: vid(), plugins: { hls: h } }; return h; };
    const mkS = (k, o) => Object.assign({ site_key: k, site_name: k.toUpperCase(), _testType: 'direct', latency: 200, vod_play_url: '第1集$https://' + k + '/i.m3u8' }, o);
    const mkApp = (o) => {
        const srcs = [mkS('a'), mkS('b'), mkS('c', { _testType: 'proxy' }), mkS('d', { _testType: 'server' }), mkS('e', { kz: true }), mkS('f', { vod_play_url: '' }), mkS('g'), mkS('h', { _segKBps: 900 }), mkS('i', { latency: 9999 })];
        return Object.assign(Object.create(Q), {
            _activePlaySeq: 1, currentGroup: { sources: srcs }, currentSource: srcs[0], availableSources: srcs,
            isTestingSources: false, autoPicking: false, loadingDetail: false, isAutoRetrying: false, _proxyRetrying: false, previewLocked: false, trial: { on: false },
            _liveActive: false, _activeOffCached: false, _activeKz: null,
            probes: [], applied: [], set: [], uiBusy: false, cache: { g: { kbps: 700, need: 200 } }, results: {},
            _isCasting: () => false, _isKzSource: s => !!s.kz, _srcLenUiInit() { }, _srcLenUiBusy() { return this.uiBusy; }, _srcLenPin: () => null, $nextTick: f => f(),
            _segGet(k) { return this.cache[k] || null; }, _segSet(k) { this.set.push(k); },
            _segApply(x, r) { this.applied.push(x.site_key); x._segKBps = r.kbps; },
            async _segProbe(s, alive, bg) { this.probes.push(s.site_key); const f = this.results[s.site_key]; if (f) return f(bg, alive); bg.bytes += 300000; return { kbps: 800, need: 200 }; }
        }, o);
    };
    const flush = () => new Promise(r => setImmediate(r));
    const drive = async (app, ms) => { for (let t = 0; t < ms; t += 250) { clock += 250; app._segBgTick(); await flush(); await flush(); } };
    {
        clock = 0; setDp();
        const app = mkApp();
        await drive(app, 7500);
        eq(app.probes, [], '放稳 8 秒前不测');
        await drive(app, 5000);
        eq(app.probes, ['b', 'c', 'f'], '按显示顺序一条条测本机测通的:在播的 a、只有服务器能通的 d、番剧源 e、1 小时内测过的 g、已有速度的 h、连不上的 i 都不拉;不知道地址的 f 也测(要一次详情)');
        ok(['b', 'c', 'g'].every(k => app.applied.includes(k)) && !app.applied.includes('a'), '测出来的 b / c 和缓存里的 g 都套到线路上', app.applied);
        eq(app.set, ['b', 'c', 'f'], '测出来的写进缓存(1 小时,网页和电视共用)');
        ok(app._segBg.done && app._segBg.ok === 3, '测完就停', app._segBg);
    }
    {
        clock = 0; const h = setDp();
        const app = mkApp();
        await drive(app, 5000); h._dgLoadT = clock;
        await drive(app, 7000);
        eq(app.probes, [], '播放器正在拉分片:不开始测(放稳的 8 秒照算)');
        h._dgDoneT = clock;
        await drive(app, 250);
        eq(app.probes, [], '播放器刚拉完一片(停了不到 0.4 秒):还不测');
        await drive(app, 250);
        eq(app.probes.slice(0, 1), ['b'], '播放器两片之间停着(0.4 秒以上):开始测');
    }
    {
        clock = 0; const h = setDp();
        const app = mkApp();
        app.results.b = () => ({ kbps: 100, need: 200, share: 0.6 });
        app.results.c = () => ({ kbps: 900, need: 200, share: 0.6 });
        await drive(app, 30000);
        eq(app.probes.filter(k => k === 'b').length, 3, '拉的时候播放器也拉了不少、量出慢(不能信):这条稍后再测,最多 3 回');
        ok(app._segBg.fail === 1 && !app.set.includes('b') && !app.applied.includes('b'), '3 回都不能信:这次放弃 b(不标慢、不写缓存)', app._segBg);
        ok(app.set.includes('c') && app.applied.includes('c'), '播放器也在拉、量出来还是快的 c:照记');
        clock = 0; setDp();
        const app2 = mkApp();
        let n = 0;
        app2.results.b = (bg) => { n++; box.dp.video.buffered = { length: 1, start: () => 90, end: () => 105 }; const k = bg.keep(); box.dp.video.buffered = { length: 1, start: () => 90, end: () => 130 }; return k ? { kbps: 800, need: 200 } : null; };
        await drive(app2, 8500);
        ok(n === 1 && !app2.set.includes('b') && app2._segBg.tries.get('b') === 1 && !app2._segBg.out.has('b'), '拉着时缓冲掉到 8 秒以下:马上停(让给播放),这条稍后再测');
    }
    {
        clock = 0; setDp();
        const app = mkApp({ _segBgUsed: W.SEGBG.PAGE_BYTES });
        await drive(app, 10000);
        ok(!app.probes.length && app._segBg.done, '这个页面的后台测速用到 40MB:不再测');
        clock = 0; setDp();
        const app2 = mkApp();
        app2.results.b = (bg) => { bg.bytes += W.SEGBG.NAV_BYTES; return { kbps: 800, need: 200 }; };
        await drive(app2, 12000);
        eq(app2.probes, ['b'], '这次打开用到 20MB:不再测别的');
        ok(app2._segBgUsed >= W.SEGBG.NAV_BYTES, '整个页面的流量跟着累计');
    }
    {
        clock = 0; setDp();
        const app = mkApp({ uiBusy: true });
        await drive(app, 9000);
        ok(app.probes.includes('b') && !app.applied.includes('b') && app._segBg.pend.length > 0, '观众正在碰线路列表:测出来先不套(线路不在指针下面换位 / 变宽)');
        app.uiBusy = false;
        await drive(app, 250);
        ok(app.applied.includes('b') && !app._segBg.pend.length, '不碰了:下一拍套上');
    }
    for (const [name, setup, undo] of [
        ['页面在后台', () => { box.document.hidden = true; }, () => { box.document.hidden = false; }],
        ['省流量模式', () => { box.navigator.connection = { saveData: true }; }, () => { delete box.navigator.connection; }],
        ['2G', () => { box.navigator.connection = { effectiveType: 'slow-2g' }; }, () => { delete box.navigator.connection; }],
        ['正在测延迟 / 刷新线路', a => { a.isTestingSources = true; }],
        ['正在换源', a => { a.loadingDetail = true; }],
        ['直播', a => { a.currentGroup._isLive = true; }],
        ['投屏', a => { a._isCasting = () => true; }],
        ['放的是离线副本', a => { a._activeOffCached = true; }],
        ['缓冲只有 10 秒', () => { box.dp.video.buffered = { length: 1, start: () => 90, end: () => 110 }; }],
        ['跳片头分析在定位本集片头(赶在片头放完前出按钮)', () => { box.window.afpOffline = { _busy: true, _urgent: { at: clock, until: 240 } }; }, () => { delete box.window.afpOffline; }],
    ]) {
        clock = 0; setDp();
        const app = mkApp();
        setup(app);
        await drive(app, 12000);
        ok(!app.probes.length, name + ':不测');
        if (undo) undo();
    }
    {
        // 真没拉下来(清单打不开)→ 标「视频测不通」(灰,不算慢、不写缓存、不改顺序);让给播放 3 回 / 快得量不准的不标
        clock = 0; setDp();
        const app = mkApp();
        app.results.b = () => null;
        app.results.c = (bg) => { bg.yielded = true; return null; };
        await drive(app, 30000);
        const S = k => app.currentGroup.sources.find(x => x.site_key === k);
        ok(S('b')._segNa === true && !app.set.includes('b') && S('b')._slow !== true, '清单 / 分片拉不下来:标「视频测不通」,不写缓存、不标慢');
        eq(app.probes.slice(0, 4), ['b', 'c', 'f', 'b'], '第一次没拉下来(可能一时的网络问题)先不标,排到最后再测一回(第二回还不行才标)');
        ok(!S('c')._segNa && app.probes.filter(k => k === 'c').length === 3, '一直在让播放(3 回都没测成):什么都不标');
        clock = 0; setDp();
        const app2 = mkApp();
        app2.results.b = (bg) => { bg.vague = true; return null; };
        await drive(app2, 12000);
        ok(!app2.currentGroup.sources.find(x => x.site_key === 'b')._segNa, '拉满 768KB 太快、量不准(vague):不标测不通');
        ok(/<span v-else-if="source\._segNa" style="opacity:0\.45;"> · 视频测不通<\/span>/.test(HTML) && /else if \(s\._segNa\) parts\.push\('视频测不通/.test(HTML), '网页:线路上灰字「视频测不通」,悬停说明');
        // 换剧:上一部留下的「测不通」清掉
        box._navSeq = 2; app.currentSource = null; app._segBgTick(); box._navSeq = 1;
        ok(!S('b')._segNa, '换剧(新的一轮):「视频测不通」清掉');
    }
    {
        // 刷新线路:1 小时内测过的先照旧显示,然后全部重测一遍(force),放稳过的不用再等 8 秒
        clock = 0; setDp();
        const app = mkApp();
        await drive(app, 12000);
        eq(app.probes, ['b', 'c', 'f'], '(先按平常测完一轮)');
        app._segBgNew(true);
        await drive(app, 3000);
        ok(['b', 'c', 'g', 'h'].every(k => app.probes.includes(k)) && !app.probes.includes('a') && !app.probes.includes('d'), '刷新线路以后:1 小时内测过的(g)/ 已有速度的(h)也重测;在播的 a、服务器才通的 d 照旧不测', app.probes);
        ok(app._segBg.force && app._segBg.warm, '已经放稳的:刷新以后不用再等 8 秒');
        const rs = m('async refreshSources');
        ok(/this\.currentGroup\.sources\.forEach\(s => this\._segApply\(s, this\._isKzSource\(s\) \? null : this\._segGet\(s\.site_key\)\)\);\s*this\._segBgNew\(auto !== true\);/.test(rs), '刷新线路:新线路对象先套上 1 小时内的速度(不会一刷新速度全没了),再开一轮全部重测');
    }
    {
        // 同一国家别人测的(_segShared):先显示,本机照样量一次
        clock = 0; setDp();
        const app = mkApp();
        app.cache.g = { kbps: 700, need: 200, shared: true };
        await drive(app, 14000);
        ok(app.probes.includes('g') && app.applied.includes('g'), '同地区别人测的线路:先把速度显示出来,本机照样量一次');
    }
    {
        // 拉 / 交同地区的视频测速(_segGet / _segReport / _segSet):本机的优先;只交本机实测的,从服务器拿来的不交、硬标的慢不交
        const ls = new Map(), sent = [];
        const box2 = { localStorage: { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)) }, navigator: { sendBeacon: (u, b) => { sent.push([u, JSON.parse(b)]); return true; } }, setTimeout: (f) => { f(); return 1; }, fetch: () => Promise.reject(new Error('x')), JSON, Date, Math, Object };
        const N3 = ['_segGet', '_segSet', '_segReport'];
        const Q3 = vm.runInNewContext('({' + N3.map(meth).join(',\n') + '})', box2);
        const o = Object.create(Q3);
        o._segShared = { at: Date.now(), sites: { s1: { kbps: 900, need: 300, n: 3 } } };
        const r1 = o._segGet('s1');
        ok(r1 && r1.shared === true && r1.kbps === 900, '本机没测过:用同地区的(带 shared)', r1);
        o._segSet('s1', { kbps: 1200, need: 300 }, 'probe');
        const r2 = o._segGet('s1');
        ok(r2 && !r2.shared && r2.kbps === 1200, '本机测过:用本机的', r2);
        ok(sent.length === 1 && sent[0][0] === '/api/seg-speed/report' && sent[0][1].items[0].k === 's1' && sent[0][1].items[0].src === 'probe', '本机实测的交给服务器(探测 = probe)', sent);
        o._segSet('s2', { kbps: 50, need: 300 });
        o._segReport('s3', { kbps: 900, need: 300, shared: true }, 'probe');
        o._segReport('s4', { kbps: 99999, need: 300 }, 'play');
        ok(sent.length === 1, '卡顿换线硬标的慢 / 从服务器拿来的 / 旧版测不出的记号:都不交', sent.length);
        o._segShared = { at: Date.now() - 3601e3, sites: { s5: { kbps: 900, need: 300 } } };
        ok(o._segGet('s5') === null, '同地区的数字过了 1 小时:不用');
    }
    {
        const SW = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
        ok(SW.includes('|push|seg-speed)') && /const CACHE_VERSION = 'v(\d+)'/.exec(SW) && +/const CACHE_VERSION = 'v(\d+)'/.exec(SW)[1] >= 50, 'sw.js:/api/seg-speed 直达不缓存(v50)');
    }
    {
        // 和跳片头分析轮流下:它在下一片(_netN)时探测叫它停(_bgWant),等它下完;它一直不停(卡住)→ 这回让、稍后再测;不算进 6 秒
        clock = 0; setDp();
        const A = box.window.afpOffline = { _busy: true, _netN: 1 };
        const app = mkApp();
        let want = -1;
        app.results.b = async (bg) => { const ok = await bg.go(); want = A._bgWant; return ok ? { kbps: 800, need: 200 } : null; };
        await drive(app, 9000);
        ok(want === 1 && A._bgWant === 0 && !app.set.includes('b') && app._segBg.later.has('b'), '跳片头分析一直在下:探测请它停(_bgWant=1)、等不到就这回让(稍后再测),结束后撤回请求', { want, bgWant: A._bgWant });
        A._netN = 0;
        app.results.b = async (bg) => { const ok = await bg.go(); return ok ? { kbps: 800, need: 200 } : null; };
        await drive(app, 2000);
        ok(app.set.includes('b'), '跳片头分析下完手上这片:探测接着测');
        delete box.window.afpOffline;
    }
    {
        // 暂停时也测(缓冲够、播放器闲着);页面流量按小时算
        clock = 0; setDp(); box.dp.video.paused = true;
        const app = mkApp();
        await drive(app, 12000);
        ok(app.probes.includes('b'), '暂停时也测(网最空)');
        const app2 = mkApp({ _segBgUsed: W.SEGBG.PAGE_BYTES, _segBgUsedT: Date.now() - 3601e3 });
        clock = 0; setDp();
        await drive(app2, 12000);
        ok(app2.probes.includes('b'), '页面流量一小时前就用满了:到点重新算,接着测');
    }
    {
        clock = 0; setDp();
        const app = mkApp();
        let release = null;
        app.results.b = () => new Promise(r => { release = () => r({ kbps: 800, need: 200 }); });
        await drive(app, 9000);
        ok(!!release, '(开始测 b 了)');
        box._navSeq = 2;
        release(); await drive(app, 500);
        ok(!app.set.includes('b') && !app.applied.includes('b'), '换剧了:之前那条测完也不记、不套');
        ok(app._segBg.nav === 2 && !app._segBg.warm, '新的一部重新从放稳 8 秒算起');
        box._navSeq = 1;
    }
}

console.log('\n' + (fail ? `FAILED: ${pass} passed, ${fail} failed` : `ALL PASSED: ${pass} passed, 0 failed`));
process.exit(fail ? 1 : 0);
