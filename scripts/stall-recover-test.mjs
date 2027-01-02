#!/usr/bin/env node
// 卡住 / 出错以后先查再动(原生 HLS 通道原位重装 + 换线前先问备用线):node scripts/stall-recover-test.mjs
//   2026-12-21 iPad 看《新聊斋》:「如意」卡住 → 自动换到的备用线此刻正好打不开(它的测速是一个多小时前的)→ 剪清单的占位地址一直没人交付
//   (服务器记 404)→ 黑了二十多秒才轮到下一条;备用线一直打不开的话要一分钟以上,还会绕回刚卡住的「如意」。
//   ① 判定表 stuckPlan  ② _lineNow 查一条线路此刻通不通(假网络 + 虚拟时钟)  ③ 备用线地址和 play() 同一条路  ④ _firstAlive 挑打得开的
//   ⑤ 整条链(_stallTick 每 0.5 秒一拍,虚拟时钟)  ⑤' 线路断了快点换(hls.js 拉不到分片:以前要等 16~20 秒)  ⑥ 出错换线  ⑦ 接线
//   卡顿判定本身(stallStep)和换线的其它规则在 stall-switch-test.mjs;原位重装 adCut.reloadInPlace 在 adclip-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  ->  ' + JSON.stringify(extra).slice(0, 400) : '')); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b });
// 从 index.html 抽 Vue 方法(name 可带 async 前缀)
const m = (name) => { const i = HTML.indexOf('                ' + name + '('); if (i < 0) return ''; const j = HTML.indexOf('\n                },', i); return HTML.slice(i, j); };
const meth = (name) => { const s = m(name); return s ? s + '\n                }' : ''; };
const idle = () => new Promise(r => setImmediate(r));
const core = /\/\/ <dg-stall-core>\n([\s\S]*?)\n\s*\/\/ <\/dg-stall-core>/.exec(HTML);
ok(!!core, '抽得出 <dg-stall-core>');
const W = new Function(core[1] + '\nreturn DgStall;')();

console.log('① 判定表');
{
    const P = W.stuckPlan, K = W.STUCK;
    eq([P(null, 0), P({ ok: false, why: 'x' }, 0), P({ ok: true, kbps: 2500, need: 1000 }, 0), P({ ok: true, kbps: 2400, need: 1000 }, 0), P({ ok: true }, 0), P({ ok: true, kbps: 9999, need: 100 }, K.MAX), P({ ok: false }, K.MAX)],
        ['wait', 'switch', 'reload', 'wait', 'wait', 'wait', 'switch'], '查不了 / 不够快 / 量不出速度 → 照旧等;打不开 → 换;很快 → 原位重装,同一处最多 2 次');
    ok(K.AT < K.DEAD && K.DEAD < W.STALL.LONG && K.AT + 3500 + K.RELOAD <= W.STALL.LONG + 3000, '原位重装救不回来时,比原来的 15 秒最多晚 3 秒换线', K);
}

console.log('② 查一条线路此刻通不通(_lineNow)');
// net[url] = { st, body, ms, url(跳转后) } | { hang } | { err, opaque } | { st, total, chunks: [[拿到响应后毫秒, 字节]] }。3.5 秒的总时限按虚拟时间走
const mkLine = (net, o = {}) => {
    let vt = 0;
    const reqs = [], timers = new Set();
    const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
    const fire = () => { for (const x of [...timers]) if (vt >= x.at) { timers.delete(x); x.f(); } };
    const fetch = async (url, opt) => {
        reqs.push({ url, mode: opt.mode || 'cors', cache: opt.cache, cred: opt.credentials });
        const r = net[url], sig = opt.signal;
        if (!r || r.err) { if (r && r.opaque && opt.mode === 'no-cors') return { type: 'opaque' }; throw new TypeError('Load failed'); }
        if (r.hang) {   // 一直没回应:虚拟时钟一格一格往前走,直到这个请求被中止
            const tickOn = () => { if (sig.aborted) return; vt += 250; fire(); setImmediate(tickOn); };
            setImmediate(tickOn);
            return new Promise((_, rej) => sig.addEventListener('abort', () => rej(abortErr())));
        }
        vt += r.ms || 5; fire();
        if (sig.aborted) throw abortErr();
        let i = 0;
        const t0 = vt;
        const read = async () => {
            if (i >= (r.chunks || []).length) return { done: true };
            vt = Math.max(vt, t0 + r.chunks[i][0]); fire();
            if (sig.aborted) throw abortErr();
            return { done: false, value: { byteLength: r.chunks[i++][1] } };
        };
        return { ok: r.st >= 200 && r.st < 300, status: r.st, url: r.url || url, text: async () => r.body, headers: { get: k => (k === 'content-length' && r.total ? String(r.total) : null) }, body: { getReader: () => ({ read }) } };
    };
    const self = new Function('DgStall', 'fetch', 'performance', 'location', 'setTimeout', 'clearTimeout', 'window', 'dp',
        'return {\n' + ['async _lineNow', 'async _lineProbe', '_lineRoutes', '_pickOk', '_epUrlIn', '_lineUrl', '_segAt', '_segTopVariant', '_epMatchKey'].map(meth).join(',\n') + '\n};')(
        W, fetch, { now: () => vt }, { protocol: o.proto || 'https:' }, (f, ms) => { const x = { at: vt + ms, f }; timers.add(x); return x; }, (x) => timers.delete(x), { AdFilter: { isEnabled: () => o.filter !== false } }, { plugins: o.hls ? { hls: {} } : {} });
    Object.assign(self, { dgAnon: !!o.anon, corsProxyUrl: 'https://w.example', corsProxyUrls: ['https://w.example', ...(o.spare || [])], _adProxyBad: (k) => !!(o.bad && o.bad[k]) });
    return { self, reqs, now: () => vt };
};
{
    const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts\n#EXTINF:10,\n2.ts\n#EXT-X-ENDLIST\n';
    const U = 'https://a.example/v/i.m3u8', seg = n => 'https://a.example/v/' + n + '.ts';
    const go = async (net, q, o) => { const X = mkLine(net, o); const r = await X.self._lineNow({ site_key: 'a' }, Object.assign({ url: U, t: 15 }, q)); if (r) delete r.list; return { r, reqs: X.reqs }; };
    const pl = { st: 200, body: MEDIA };
    const fast = { [U]: pl, [seg(1)]: { st: 200, total: 1048576, chunks: [[100, 65536], [150, 65536], [220, 131072], [260, 131072]] } };
    let x = await go(fast, { speed: true });
    ok(x.r.ok && x.r.need === 102 && x.r.kbps > 1000 && W.stuckPlan(x.r, 0) === 'reload', '在播这条好好的:通、量出速度(1MB / 10 秒的片 = 码率 102KB/s)', x.r);
    eq(x.reqs.map(q => q.url), [U, seg(1)], '查的是播放位置(15 秒)那一片');
    ok(x.reqs.every(q => q.cache === 'no-store' && q.cred === 'omit'), '不走浏览器缓存(要看【此刻】通不通)、不带 Cookie', x.reqs);
    ok((await go(fast)).r.ok, '备用线:收到第一块就算通');
    x = await go({ [U]: pl, [seg(1)]: { st: 200, total: 2097152, chunks: [[100, 16384], [900, 32768], [1700, 32768], [2600, 32768]] } }, { speed: true });
    ok(x.r.ok && x.r.kbps < x.r.need && W.stuckPlan(x.r, 0) === 'wait', '很慢但有数据 → 通、不够快(不当成打不开,也不重装)', x.r);
    x = await go({ [U]: { st: 200, ms: 1500, body: MEDIA }, [seg(1)]: { st: 200, ms: 1200, total: 2097152, chunks: [[50, 16384], [700, 16384], [1400, 16384]] } }, { speed: true });
    ok(x.r.ok, '收到过数据、总时限到了 → 照样算通', x.r);
    eq((await go({ [U]: { st: 503, body: '' } })).r, { ok: false, why: '清单 HTTP 503' }, '资源站维护(清单 503)→ 打不开');
    eq((await go({ [U]: pl, [seg(1)]: { st: 404 } })).r, { ok: false, why: '分片 HTTP 404' }, '清单还在、分片没了 → 打不开(代理缓存着清单时就是这样)');
    eq((await go({ [U]: { hang: 1 } })).r, { ok: false, why: '超时没回应' }, '清单挂住 → 到点算打不开');
    eq((await go({ [U]: pl, [seg(1)]: { hang: 1 } })).r, { ok: false, why: '超时没回应' }, '分片挂住 → 同样');
    eq((await go({ [U]: { err: 1 } })).r, { ok: false, why: '连不上' }, '真连不上(no-cors 也失败)→ 打不开');
    eq((await go({ [U]: { err: 1, opaque: 1 } })).r, null, '清单只是跨域不给读 → 查不了,不当成打不开');
    eq((await go({ [U]: pl, [seg(1)]: { err: 1, opaque: 1 } })).r, { ok: true }, '分片跨域不给读、但有回应 → 通(量不出速度)');
    eq((await go({ [U]: pl, [seg(1)]: { err: 1, opaque: 1 } }, null, { hls: 1 })).r, { ok: false, why: '分片不给读' }, '…hls.js 在放的时候不算通:它自己拉分片,不给读就是放不了(CDN 的 503 错误页常常不带跨域头)');
    eq((await go({ [U]: { st: 200, body: '#EXTM3U\n#EXT-X-ENDLIST\n' } })).r, { ok: false, why: '空清单' }, '空清单 → 打不开');
    x = await go({ [U]: { st: 200, body: '<html>\n<body>维护中</body>' } });
    eq([x.r, x.reqs.length], [{ ok: false, why: '空清单' }, 1], '200 的维护页(不是清单)→ 打不开,不把网页当分片去拉');
    eq((await go({ [U]: { st: 200, body: MEDIA.replace('1.ts', 'http://b.example/1.ts') } })).r, { ok: true }, 'https 页面上的 http 分片页面查不了 → 清单通就算通');
    eq((await go({}, { url: 'http://a.example/i.m3u8' })).r, null, 'https 页面上的 http 清单 → 查不了');
    x = await go({ 'https://a.example/a.mp4': { st: 200, body: 'x' } }, { url: 'https://a.example/a.mp4' });
    eq([x.r, x.reqs.length], [null, 0], 'mp4 直链 → 查不了,一个请求都不发(不能当清单整个下下来)');
    // 时限:平时就慢的线路按三次往返放宽,最多 7 秒
    {
        const slowNet = (ms) => ({ [U]: { st: 200, ms, body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nm.m3u8\n' }, 'https://a.example/v/m.m3u8': { st: 200, ms, body: MEDIA }, [seg(1)]: { st: 200, ms, chunks: [[5, 1000]] } });
        const at = async (latency, ms) => (await mkLine(slowNet(ms)).self._lineNow({ site_key: 'a', latency }, { url: U, t: 15 })).ok;
        eq([await at(200, 1400), await at(1500, 1400), await at(1500, 2100), await at(8000, 2600)], [false, true, false, false], '在播这条:平时 0.2 秒的 4 秒还没查完 = 打不开;平时 1.5 秒的放宽到 6 秒;最多 7 秒');
        const alt = async (ms) => { const X = mkLine(slowNet(ms), { filter: false }); return (await X.self._lineNow({ site_key: 'a', latency: 200, vod_play_url: '1$' + U }, { ep: '1', t: 15 })).ok; };
        eq([await alt(1400), await alt(1900)], [true, false], '备用线(多半是第一次经代理去拿):给 5 秒');
    }
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nlow/m.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900\nhi/m.m3u8\n';
    x = await go({ [U]: { st: 200, body: master, url: 'https://cdn.example/x/i.m3u8' }, 'https://cdn.example/x/hi/m.m3u8': pl, 'https://cdn.example/x/hi/1.ts': { st: 200, chunks: [[5, 1000]] } });
    ok(x.r.ok && x.reqs.length === 3, '主清单跟到子清单;相对地址按跳转后的地址算', x.reqs.map(q => q.url));
    eq((await go({ [U]: pl, [seg(2)]: { st: 200, chunks: [[5, 1000]] } }, { t: 9999 })).r.ok, true, '位置超出这条线路的总时长 → 看最后一片');
}

console.log('③ 备用线的地址和 play() 真放的同一条路');
{
    const S0 = { site_key: 'b', vod_play_url: '第04集$https://b.example/4.m3u8#第05集$https://b.example/5.m3u8' };
    const L = (s, ep, o) => { const x = mkLine({}, o).self; return x._lineUrl(s, x._epUrlIn(s, ep)); };
    const w = (p, u) => p + '/?url=' + encodeURIComponent(u);
    eq(L(S0, '第5集'), w('https://w.example', 'https://b.example/5.m3u8'), '认集同 parseEpisodes(第5集 = 第05集),直连线路套去广告代理');
    eq(L(S0, '第5集', { bad: { b: 1 } }), 'https://b.example/5.m3u8', '源站封代理的 → 直连');
    eq(L(S0, '第5集', { filter: false }), 'https://b.example/5.m3u8', '去广告关着 → 直连');
    eq(L(Object.assign({ _useProxy: true, _proxyUrl: 'https://p.example' }, S0), '第04集'), w('https://p.example', 'https://b.example/4.m3u8'), '要代理才通的线路 → 走它的代理');
    eq(L(Object.assign({ _useProxy: true, _proxyUrl: 'https://p.example' }, S0), '第04集', { anon: true }), 'https://p.example/?nofilter=1&url=' + encodeURIComponent('https://b.example/4.m3u8'), '没登录 → 代理的不过滤通道(同 play)');
    eq(L(S0, '第9集'), '', '没有这一集 → 空(查不了)');
    eq(L({ site_key: 'm', _cachedDetail: { vod_play_url: 'x$https://m.example/a.mp4$$$HD$https://m.example/a.m3u8' } }, '正片', { filter: false }), 'https://m.example/a.m3u8', '电影:多路里挑 m3u8 那路,只有一集就是它');
    eq(L({ site_key: 'k', vod_play_url: '1$/api/kz/ep/x/1' }, '1'), '', '番剧源(要先解析)→ 查不了');
}

console.log('③\' 去广告代理自己不通:不等于线路打不开(2026-12-21 上线当天的漏洞)');
{
    const RAW = 'https://b.example/5.m3u8', w = p => p + '/?url=' + encodeURIComponent(RAW), MAIN = w('https://w.example'), SPARE = w('https://w2.example');
    const body = '#EXTM3U\n#EXTINF:10,\nhttps://b.example/0.ts\n#EXTINF:10,\nhttps://b.example/1.ts\n', okPl = { st: 200, body }, okSeg = { st: 200, total: 1048576, chunks: [[50, 65536], [80, 200000]] };
    const good = { [RAW]: okPl, 'https://b.example/1.ts': okSeg };
    const ask = async (net, src, o) => { const X = mkLine(net, o); const r = await X.self._lineNow(Object.assign({ site_key: 'b', latency: 200, _testType: 'direct', vod_play_url: '第5集$' + RAW }, src), { ep: '第5集', t: 15 }); return { r, urls: X.reqs.map(q => q.url), ms: X.now() }; };
    let x = await ask(Object.assign({ [MAIN]: okPl }, good));
    ok(x.r.ok && !x.r.via && !x.urls.includes(RAW), '代理好好的:只走代理那条路,不多问', x);
    x = await ask(Object.assign({ [MAIN]: { st: 530 } }, good));
    eq([x.r.ok, x.r.via], [true, { u: RAW, direct: true }], '代理报错、直连通 → 通,换过去走直连');
    x = await ask(Object.assign({ [MAIN]: { hang: 1 } }, good));
    ok(x.r.ok && x.r.via && x.r.via.direct && x.ms < 4500, '代理挂住 → 2.5 秒起同时问直连,不等代理超时', [x.r, x.ms]);
    x = await ask(Object.assign({ [MAIN]: { st: 200, body: '#EXTM3U\n#EXT-X-ENDLIST\n' } }, good));
    ok(x.r.ok && x.r.via && x.r.via.direct, '代理把整集清空(空清单)→ 直连照样能放', x.r);
    x = await ask(Object.assign({ [MAIN]: { st: 503 }, [SPARE]: okPl }, good), {}, { spare: ['https://w2.example'] });
    eq(x.r.via, { u: SPARE, proxy: 'https://w2.example' }, '有备用代理 → 优先用它(还能去广告),直连排最后');
    x = await ask({ [MAIN]: { st: 503 }, [RAW]: okPl, 'https://b.example/1.ts': { st: 503 } });
    ok(!x.r.ok, '代理不通、直连清单拿得到但视频打不开 → 真打不开', x.r);
    x = await ask({ [MAIN]: okPl, [RAW]: okPl, 'https://b.example/1.ts': { st: 503 } });
    ok(!x.r.ok && !x.urls.includes(RAW), '清单拿得到、视频打不开 → 换条路拿清单也一样,不再问', x.urls);
    x = await ask({ [MAIN]: { st: 503 }, [RAW]: { st: 503 } });
    ok(!x.r.ok, '哪条路都不通 → 打不开', x.r);
    x = await ask({ [MAIN]: { st: 503 }, [RAW]: { err: 1, opaque: 1 } });
    eq(x.r, null, '代理不通、直连只是跨域不给读 → 查不了,不断定打不开');
    x = await ask(Object.assign({ [MAIN]: { st: 503 } }, good), { _testType: 'proxy', _useProxy: true, _proxyUrl: 'https://w.example' });
    ok(!x.r.ok && !x.urls.includes(RAW), '只有走代理才通的线路:代理不通就是打不开,不去问直连', x);
    x = await ask(Object.assign({ [MAIN]: { st: 503 }, [SPARE]: okPl }, good), { _testType: 'proxy', _useProxy: true, _proxyUrl: 'https://w.example' }, { spare: ['https://w2.example'] });
    ok(x.r.ok && x.r.via.proxy === 'https://w2.example', '…有备用代理就试备用的', x.r);
    // 在播这条(url + raw)
    const X = mkLine(Object.assign({ [MAIN]: { st: 503 } }, good)); const r = await X.self._lineNow({ site_key: 'b', _testType: 'direct' }, { url: MAIN, raw: RAW, t: 15, speed: true });
    ok(r.ok && r.kbps > 0 && r.via.direct, '在播这条:代理不通也看直连,不误判成线路打不开', r);
    // 换过去怎么走
    const V = vm.runInNewContext('({' + meth('_viaSet') + '})', { _navSeq: 7, Date }), app = Object.assign(Object.create(V), { corsProxyUrl: 'https://w.example', _directOnce: { nav: 1 } });
    app._viaSet({ site_key: 'b' }, null); eq([app._directOnce, app.corsProxyUrl], [null, 'https://w.example'], '平时那条路通 → 什么都不改(上一次留下的直连标记清掉)');
    app._viaSet({ site_key: 'b' }, { u: RAW, direct: true }); eq([app._directOnce.nav, app._directOnce.site, app.corsProxyUrl], [7, 'b', 'https://w.example'], '只有直连通 → 接下来这一次直连,不动代理设置');
    const ps = { site_key: 'c', _useProxy: true, _proxyUrl: 'https://w.example' }; app._viaSet(ps, { u: SPARE, proxy: 'https://w2.example' });
    eq([app._directOnce, app.corsProxyUrl, ps._proxyUrl], [null, 'https://w2.example', 'https://w2.example'], '备用代理通 → 本会话换用它');
}

console.log('④ 挑一条此刻打得开的(_firstAlive)');
{
    const box = { Date, setTimeout: (f, ms) => setTimeout(f, ms / 20), clearTimeout };   // 1 秒 → 50 毫秒
    const F = vm.runInNewContext('({' + ['async _firstAlive', '_pickOk'].map(meth).join(',\n') + '})', box);
    const run = async (plan, live) => {
        let asked = 0;
        const list = plan.map((p, i) => ({ site_key: 's' + i, p }));
        const self = Object.assign(Object.create(F), { _lineNow: (s) => { asked++; return new Promise(r => setTimeout(() => r(s.p[1] === null ? null : { ok: s.p[1], via: s.p[2] }), s.p[0])); } });
        const r = await self._firstAlive(list, 'e', 1, live);
        return { got: r.src && r.src.site_key, via: r.via, dead: r.dead.map(s => s.site_key), unk: r.unk.map(s => s.site_key), asked, marked: list.filter(s => s._deadAt).length };
    };
    eq((await run([[20, true], [1, true]])).got, 's0', '排前面的稍慢一点(1 秒内)→ 还是用它');
    eq((await run([[400, true], [1, true]])).got, 's1', '排前面的 1 秒还没回 → 用先通的,不干等');
    eq([(await run([[1, true, 'D']])).via, (await run([[1, true]])).via], ['D', null], '选中的那条是走哪条路通的,带出来');
    let x = await run([[1, false], [1, false], [1, true], [1, true]]);
    eq([x.got, x.dead, x.marked], ['s2', ['s0', 's1'], 2], '前两条打不开 → 第三条;打不开的记下时间(出错换线时排后)');
    x = await run([[1, false], [1, false], [1, false], [1, false], [1, true]]);
    eq([x.got, x.asked], ['s4', 5], '前 4 条都打不开 → 再问后面的');
    x = await run([[1, false], [1, null], [1, false]]);
    eq([x.got, x.dead.length, x.unk], [null, 2, ['s1']], '都不通 → 没有;查不了的单独列出来');
    x = await run([[1, false], [1, false], [1, false], [1, false], [1, true]], () => false);
    eq([x.got, x.asked], [null, 4], '问的时候已经换集 / 换线 → 不再问下一批');
}

console.log('⑤ 整条链');
const CHAIN = ['_stallKey', '_midPos', '_stallTick', '_cutTick', 'async _cutCheck', 'async _stallSwitch', '_viaSet', '_stuckCheck', '_stuckReload', '_stuckFixTick', '_stallResumeTake', '_epMatchKey', '_posNow'];
ok(CHAIN.every(n => meth(n).trim().startsWith(n + '(')), '抽得出 ' + CHAIN.join(' / '));
const mkWorld = (o = {}) => {
    let clock = 1e6, playing = true;
    const T0 = clock + 12000, timers = [], reloads = [], asks = [], notices = [];
    const at = () => Math.round((clock - T0) / 100) / 10;   // 从开始卡算起第几秒
    const later = (ms, f) => { timers.push({ at: clock + ms, f }); return 1; };
    const v = { paused: false, ended: false, seeking: false, readyState: 4, currentTime: 100, playbackRate: 1, duration: 2700, buffered: { length: 0 } };
    const doc = { hidden: false };
    const box = { DgStall: W, _navSeq: 1, document: doc, navigator: { onLine: true }, console: { log() { }, warn() { } }, Date: { now: () => clock }, setTimeout: (f, ms) => later(ms, f), clearTimeout() { }, setInterval: () => 1 };
    box.window = { adCut: { reloadInPlace: (vv, t) => { reloads.push([at(), t]); v.readyState = 0; v.currentTime = 0; if (o.onReload) o.onReload(t); return true; } } };
    box.dp = { plugins: o.hls ? { hls: o.hls === true ? {} : o.hls } : {}, video: v, notice: s => notices.push(s) };
    const A = { site_key: 'rycj', site_name: '如意资源', _testType: 'proxy', latency: 100 }, B = { site_key: 'suonizy', site_name: '索尼资源', _testType: 'direct', latency: 200 }, C = { site_key: 'zuid', site_name: '最大资源', _testType: 'direct', latency: 300 };
    const app = Object.assign(Object.create(vm.runInNewContext('({' + CHAIN.map(meth).join(',\n') + '})', box)), {
        _activePlaySeq: 1, _playToken: 1, loadingDetail: false, _activeOffCached: false, isAutoRetrying: false, _proxyRetrying: false, _liveActive: false, _activeKz: null, _activeFinalUrl: 'https://w/?url=x', _lineTip: s => notices.push(s),
        currentSource: A, currentGroup: { name: 'X' }, currentUrl: 'a4', episodeList: [{ name: '第04集', url: 'a4' }, { name: '第05集', url: 'a5' }], availableSources: [A, B, C], switched: [], saved: 0,
        _isKzSource: () => false, _isCasting: () => false, _decSample() { }, _sourceHasEpisode: () => true, _autoPick: c => c[0], _cutToBase: t => t + 20, _playToMain: t => t, _activeSite: 'rycj', _segSet() { }, _segApply() { }, _saveProgressOnUnload() { this.saved++; },
        switchSource(s) { this.switched.push([s.site_key, at()]); this.currentSource = s; this._playToken++; v.currentTime = 200; v.readyState = 4; playing = true; },
        _lineNow: async (s, q) => { asks.push([s.site_key, at(), q.t]); return o.line ? o.line() : { ok: true, kbps: 5000, need: 100 }; },
        _firstAlive: async (list) => { const dead = [], unk = []; for (const s of list) { const r = o.alt ? o.alt(s) : true; if (r) return { src: s, dead, unk }; (r === null ? unk : dead).push(s); } return { src: null, dead, unk }; }
    });
    const X = {
        app, v, doc, box, reloads, asks, notices, A, B, C, later, now: () => clock, sleep(ms) { clock += ms; },   // 睡眠:时间过去了,计时没走
        stall() { playing = false; v.readyState = 2; },
        go() { playing = true; v.readyState = 4; },
        back(t, ms) { later(ms, () => { v.currentTime = t; v.readyState = 4; playing = true; }); },   // 重装 ms 毫秒后接上
        async step(ms) {
            for (const e = clock + ms; clock < e;) {
                clock += 500;
                if (playing && !v.paused && v.readyState >= 3) v.currentTime += 0.5;
                if (X.end != null && playing && v.currentTime >= X.end) { v.currentTime = X.end; playing = false; v.readyState = 2; }   // 缓冲放完了
                for (const x of timers.splice(0)) if (x.at <= clock) x.f(); else timers.push(x);
                app._stallTick();
                await idle(); await idle(); await idle();
            }
        }
    };
    return X;
};
const heal = (o, ms) => { const X = mkWorld(o); o.onReload = t => X.back(t, ms); return X; };
{   // 线路是好的、系统播放器自己卡住 → 原位重装,不换线
    const X = heal({}, 1000);
    await X.step(12000); const at = X.v.currentTime; X.stall(); await X.step(12000);
    ok(X.reloads.length === 1 && X.reloads[0][0] >= 5 && X.reloads[0][0] <= 6.5 && X.reloads[0][1] === at, '线路是好的:卡满 5 秒 → 在原位置重新装载一次', X.reloads);
    eq(X.app.switched, [], '…不换线');
    eq(X.asks[0] && [X.asks[0][0], X.asks[0][2]], ['rycj', at + 20], '…查的是在播这条、原时间轴的位置(剪过插播的换算回去)');
    ok(X.app._stallS.fix === null && X.v.currentTime > at && X.notices.length === 1, '…走起来以后收尾;提示过一次', [X.app._stallS.fix, X.v.currentTime, X.notices]);
    await X.step(5000);
    eq([X.app.switched, X.reloads.length], [[], 1], '…之后照常放,不再动它');
}
{   // 刚拖过去就卡住:重装要回到拖到的位置,不是拖动前
    const X = heal({}, 1000);
    await X.step(12000); X.v.currentTime = 1500; X.stall(); await X.step(14000);
    ok(X.reloads.length === 1 && X.reloads[0][1] === 1500, '刚拖到 1500 秒就卡住 → 重装回到 1500 秒', X.reloads);
}
{   // 重装救不回来 → 换线,接着原位置
    const X = mkWorld({}); await X.step(12000); const at = X.v.currentTime; X.stall(); await X.step(20000);
    ok(X.reloads.length === 1 && X.app.switched.length === 1 && X.app.switched[0][0] === 'suonizy' && X.app.switched[0][1] <= 18, '重装 9 秒还没走起来 → 换线', [X.reloads, X.app.switched]);
    eq(X.app._stallResume && [X.app._stallResume.t, X.app._stallResume.c, X.app._stallResume.s], [at + 20, at, 'rycj'], '…接着卡住前的位置(重装后 currentTime 是 0,不能拿 0);正片时间一起带过去,别的线路不多跳那 20 秒插播');
}
{   // 打不开:确认两次,8 秒就换
    const X = mkWorld({ line: () => ({ ok: false, why: '分片 HTTP 503' }) }); await X.step(12000); X.stall(); await X.step(14000);
    ok(X.app.switched.length === 1 && X.app.switched[0][1] >= 8 && X.app.switched[0][1] <= 9.5 && X.reloads.length === 0, '资源站挂了 → 8 秒确认后就换,不等满 15 秒', X.app.switched);
    eq(X.asks.map(a => a[0]), ['rycj', 'rycj'], '…打不开的隔 3 秒再确认一次');
    ok(X.A._stallNav === 1, '…刚离开的那条记下来(出错换线不绕回去)');
}
{   // 第一次查打不开、第二次好了
    let n = 0;
    const X = heal({ line: () => (n++ ? { ok: true, kbps: 5000, need: 100 } : { ok: false, why: '分片 HTTP 502' }) }, 500);
    await X.step(12000); X.stall(); await X.step(12000);
    eq([X.app.switched, X.reloads.length], [[], 1], '只是一片偶尔 502 → 第二次查通了 → 原位重装,不换线');
}
for (const [r, name] of [[{ ok: true, kbps: 120, need: 100 }, '慢'], [null, '查不了']]) {
    const X = mkWorld({ line: () => r }); await X.step(12000); X.stall(); await X.step(18000);
    ok(X.reloads.length === 0 && X.app.switched.length === 1 && X.app.switched[0][1] >= 14.5 && X.app.switched[0][1] <= 16, name + ' → 照旧卡满 15 秒才换', X.app.switched);
}
{   // 换线前先问备用线
    let X = mkWorld({ line: () => ({ ok: false, why: '超时没回应' }), alt: s => s.site_key !== 'suonizy' }); await X.step(12000); X.stall(); await X.step(12000);
    eq(X.app.switched.map(s => s[0]), ['zuid'], '备用线「索尼」此刻打不开 → 跳过它,直接换到「最大资源」');
    X = mkWorld({ line: () => ({ ok: false, why: '连不上' }), alt: () => false }); await X.step(12000); X.stall(); await X.step(30000);
    ok(X.app.switched.length === 0 && X.app._stallSwNav === undefined && X.A._stallNav === undefined && X.app.saved === 0, '全都打不开(自己网络断了)→ 不换线、不占换线次数、不动进度', X.app.switched);
    X = mkWorld({ line: () => ({ ok: false, why: '分片 HTTP 503' }) }); X.app._firstAlive = async l => ({ src: l[0], via: { direct: true }, dead: [], unk: [] }); await X.step(12000); X.stall(); await X.step(12000);
    ok(X.app.switched.length === 1 && X.app._directOnce && X.app._directOnce.site === 'suonizy', '备用线只有直连通 → 换过去这一次直连', [X.app.switched, X.app._directOnce]);
    X = mkWorld({ line: () => null, alt: () => null }); await X.step(12000); X.stall(); await X.step(18000);
    eq(X.app.switched.map(s => s[0]), ['suonizy'], '备用线都查不了(继续观看的快照没有选集地址)、又没有确认打不开的 → 照旧换第一条');
}
{   // 没登录:锁着的线路不问也不换
    const X = mkWorld({ line: () => ({ ok: false, why: '分片 HTTP 503' }) }); const seen = [];
    X.app.dgAnon = true; X.app.srcHdLocked = s => s.site_key === 'suonizy';
    const fa = X.app._firstAlive; X.app._firstAlive = (l, ...a) => { seen.push(...l.map(s => s.site_key)); return fa(l, ...a); };
    await X.step(12000); X.stall(); await X.step(12000);
    eq([seen, X.app.switched.map(s => s[0])], [['zuid'], ['zuid']], '没登录:锁着的线路不问也不换');
}
{   // 断网一阵又好了 → 原位接上
    let up = false;
    const X = heal({ line: () => (up ? { ok: true, kbps: 5000, need: 100 } : { ok: false, why: '超时没回应' }), alt: () => up }, 500);
    await X.step(12000); X.stall(); await X.step(20000); up = true; await X.step(16000);
    eq([X.app.switched, X.reloads.length, X.app._stallS.fix], [[], 1, null], '断网恢复 → 原位重装接着放,线路没换');
}
{   // 同一处反复卡:重装最多 2 次
    const o = {}, X = mkWorld(o);
    o.onReload = (t) => { X.back(t, 500); X.later(3000, () => X.stall()); };
    await X.step(12000); X.stall(); await X.step(60000);
    ok(X.reloads.length <= 2 && X.app.switched.length === 1, '同一处反复卡:最多重装 2 次就换线,不会没完没了', [X.reloads, X.app.switched]);
}
{   // 重装救不回来、备用线又都打不开:别每十几秒重装一次,一分钟最多 2 次
    const X = mkWorld({ alt: () => false });
    await X.step(12000); X.stall(); await X.step(48000);
    eq([X.reloads.length, X.app.switched], [2, []], '重装没用、也没有能换的 → 一分钟里只试 2 次');
    await X.step(60000);
    ok(X.reloads.length >= 3 && X.reloads.length <= 4, '…过一分钟再试(网络可能刚好)', X.reloads);
}
{   // 重装后浏览器没让自动播(一直停着、没数据)→ 等用户点,不换线
    const X = mkWorld({}); await X.step(12000); X.stall(); await X.step(6500); X.v.paused = true; await X.step(20000);
    eq(X.app.switched, [], '重装后停着没让自动播 → 不换线');
}
{   // 用户暂停 / 切后台
    let X = mkWorld({}); await X.step(12000); X.stall(); await X.step(6500); X.v.paused = true; X.v.readyState = 4; await X.step(12000);
    eq([X.app.switched, X.app._stallS.fix], [[], null], '重装途中用户暂停了 → 不换线(换过去会自己开播)');
    X = mkWorld({}); await X.step(12000); X.stall(); await X.step(6500); X.doc.hidden = true; await X.step(30000);
    eq(X.app.switched, [], '切到后台 → 不计时、不换线');
    X.doc.hidden = false; await X.step(12000);
    ok(X.app.switched.length === 1, '…回来还没好 → 再给 9 秒,然后换', X.app.switched);
}
{   // 问备用线的那一两秒里自己缓过来了
    const X = mkWorld({ line: () => ({ ok: true, kbps: 120, need: 100 }) });
    X.app._firstAlive = async (l) => { X.back(X.v.currentTime + 1, 0); X.v.readyState = 4; X.v.currentTime += 1; return { src: l[0], dead: [], unk: [] }; };
    await X.step(12000); X.stall(); await X.step(18000);
    eq(X.app.switched, [], '问备用线时自己缓过来了 → 不换');
}
{   // hls.js 通道
    const X = mkWorld({ hls: true, alt: s => s.site_key === 'zuid' }); await X.step(12000); X.stall(); await X.step(18000);
    ok(X.asks.length === 0 && X.reloads.length === 0 && X.app.switched.length === 1 && X.app.switched[0][0] === 'zuid' && X.app.switched[0][1] >= 14.5,
        'hls.js 通道:不查在播这条、不重装(它自己会超时重拉),15 秒换线照旧 —— 换之前也先问备用线', [X.asks, X.app.switched]);
}
{
    const X = mkWorld({}); X.app._activeKz = { type: 'mp4' }; await X.step(12000); X.stall(); await X.step(12000);
    eq([X.asks.length, X.reloads.length], [0, 0], 'MP4 直链不查清单、不重装');
}
{   // _midPos
    const X = mkWorld({}); await X.step(12000); const at = X.v.currentTime;
    X.v.currentTime = 1500; X.v.readyState = 1;
    eq(X.app._midPos(), 1520, '_midPos:刚拖到 1500 秒就出错 → 接着 1500(原时间轴 1520),不回到拖动前');
    X.v.currentTime = 0; X.v.readyState = 0;
    eq(X.app._midPos(), at + 20, '…播放器已归零 → 最后一次正常放到的位置');
    X.app._playToken = 9;
    eq(X.app._midPos(), 0, '…换了一次播放(新的一集还没放起来)→ 0,不会把新的一集拽到旧位置');
}

console.log('⑤\' 线路断了快点换(hls.js 拉不到分片)');
{
    const DEAD = () => ({ ok: false, why: '分片 HTTP 503' }), GOOD = () => ({ ok: true });
    // 甲线放了 12 秒(停在 112 秒左右)。err(n, fatal) = 连着 n 次拉不下来;hang() = 正在拉的那片一直没数据;got() = 拉下来一片、放进缓冲
    const mk = async (o = {}) => {
        const starts = [], h = { _dgCut: W.cutNew(), levels: [{}], streamController: { startLoad: t => { starts.push([X.now(), t]); if (o.onStart) o.onStart(X); } } };
        const X = mkWorld(Object.assign({}, o, { hls: h }));
        Object.assign(X, {
            starts, cut: h._dgCut, h, end: 1e9,
            err(n, fatal) { for (let i = 0; i < n; i++) W.cutErr(h._dgCut, !!fatal && i === n - 1, X.now()); },
            hang() { const f = { stats: { loaded: 0 } }; h.streamController.fragCurrent = f; W.cutLoad(h._dgCut, f, X.now()); return f; },
            got(sec) { W.cutGood(h._dgCut); X.end = Math.max(X.end, X.v.currentTime) + (sec || 30); X.go(); },
            drag(t) { X.v.currentTime = t; X.end = t; X.stall(); }, left(sec) { X.end = X.v.currentTime + sec; }
        });
        X.v.buffered = { length: 1, start: () => 0, end: () => X.end };
        X.app.switchSource = ((f) => function (s) { X.box.dp.plugins.hls = { _dgCut: W.cutNew(), levels: [{}] }; X.end = 1e9; f.call(this, s); })(X.app.switchSource);   // 换过去是新的 hls 实例
        await X.step(12000);
        return X;
    };
    let X = await mk({ line: DEAD });
    X.drag(1500); X.err(7, true); await X.step(4000);
    ok(X.app.switched.length === 1 && X.app.switched[0][0] === 'suonizy' && X.app.switched[0][1] >= 1.5 && X.app.switched[0][1] <= 2.5, '拖过去正好断了:2 秒左右就换(以前要等 19 秒)', X.app.switched);
    eq([X.asks[0][0], X.asks[0][2]], ['rycj', 1520.5], '…先看在播这条、拖到的那一片(原时间轴)');
    eq([X.notices, X.app._stallResume.t, X.app._stallSwNav], [['「如意资源」现在连不上，换到「索尼资源」'], 1520, undefined], '…说一句、接着拖到的位置、不占卡顿换线的 2 次');
    X = await mk({ line: DEAD });
    X.left(30); X.err(4); await X.step(21000);
    eq([X.asks.length, X.app.switched], [0, []], '放着放着断了:缓冲还够放 8 秒以上 → 先不动');
    await X.step(3000);
    ok(X.app.switched.length === 1 && X.app._stallResume.c < X.end && X.v.readyState === 4, '…只够放不到 8 秒了 → 趁还没卡住就换过去,画面不停', [X.app.switched, X.app._stallResume]);
    X = await mk({ line: GOOD, onStart: x => x.got() });
    X.drag(1500); X.err(7, true); await X.step(20000);
    eq([X.starts.length, X.starts[0][1], X.app.switched, X.notices], [1, 1500, [], []], '线路其实是通的(hls.js 自己放弃了)→ 让它接着拉,不换线也不打扰');
    X = await mk({ line: GOOD });
    X.h.streamController.startLoad = t => { X.starts.push(t); X.err(3, true); };
    X.drag(1500); X.err(7, true); await X.step(9000);
    eq([X.starts.length, X.app.switched.map(s => s[0]), X.A._failNav], [1, ['suonizy'], 1], '页面拉得到、播放器接了还是不行 → 换线,这次打开里不再回到它');
    X = await mk({ line: GOOD }); const old = []; X.box.window._offHandlePlayError = s => old.push(s); X.app._activeAdFilterProxyUsed = true;
    X.h.streamController.startLoad = () => X.err(3, true);
    X.drag(1500); X.err(7, true); await X.step(4500);
    eq([old, X.app.switched], [['hls'], []], '…走去广告代理的先重新取一次清单(地址多半过期了),不急着换');
    for (const [name, act] of [['在等的那片没动静', x => x.hang()], ['失败过 1 次、又没动静', x => { x.err(1); x.hang(); }]]) {
        X = await mk({ line: DEAD }); X.drag(1500); act(X); await X.step(3500);
        eq(X.asks.length, 0, name + ':3.5 秒还不问');
        await X.step(1500);
        eq([X.app.switched.map(s => s[0]), X.app._stallSwNav && X.app._stallSwNav.n], [['suonizy'], 1], name + ' → 满 4 秒就查,打不开就换;算一次卡顿换线(可能是自己的网不好)');
    }
    X = await mk({ line: DEAD }); X.app._stallSwNav = { nav: 1, n: 2 }; X.drag(1500); X.hang(); await X.step(9000);
    eq([X.app.switched, X.notices], [[], ['网速有点慢，暂停缓冲一会儿再看会顺一些']], '没动静已经换过 2 次 → 不再换,劝一句');
    X.err(2); await X.step(4500);
    eq(X.app.switched.map(s => s[0]), ['suonizy'], '…真报错的不受 2 次限制');
    X = await mk({ line: DEAD }); X.drag(1500); const f = X.hang();
    for (let i = 0; i < 12; i++) { f.stats.loaded += 9000; await X.step(500); }
    eq([X.asks.length, X.app.switched], [0, []], '慢但一直有数据 → 不当成断了');
    X = await mk({ line: GOOD }); X.drag(1500); const f2 = X.hang(); await X.step(3500); X.app._lineNow = async () => { f2.stats.loaded = 500; X.asks.push(1); return { ok: true }; }; await X.step(1000);
    eq([X.asks.length, X.starts.length], [1, 0], '查的时候数据来了 → 不打断它');
    X = await mk({ line: DEAD }); X.drag(1500); const f3 = X.hang(); await X.step(3500); X.app._lineNow = async () => { f3.stats.loaded = 500; X.asks.push(1); return DEAD(); }; await X.step(1500);
    eq([X.asks.length, X.app.switched], [1, []], '…查的结果是「超时没回应」、可数据这时候来了(这片本来就慢)→ 不换');
    X = await mk({ line: DEAD }); X.drag(1500); const f4 = X.hang(), fa4 = X.app._firstAlive; X.app._firstAlive = async (...a) => { f4.stats.loaded = 500; return fa4(...a); }; await X.step(5000);
    eq(X.app.switched, [], '…问备用线的时候数据来了 → 也不换');
    X = await mk({ line: DEAD }); X.drag(1500); X.hang(); X.sleep(6e5); await X.step(3500);
    eq([X.asks.length, X.app.switched], [0, []], '电脑睡醒 / 手机切回来(计时停过)→ 从头计,不一回来就查'); await X.step(1500); eq(X.app.switched.length, 1, '…还是没动静 → 换');
    for (const [name, r, n] of [['查不了、但播放器确实拉不下来 → 换', x => x.err(3), 1], ['查不了、只是没动静 → 再等等', x => x.hang(), 0]]) {
        X = await mk({ line: () => null }); X.drag(1500); r(X); await X.step(9000);
        eq(X.app.switched.length, n, name);
    }
    {   // 自己断网:不乱换;缓冲没放完不出声;网好了原线路接着放
        let up = false;
        X = await mk({ line: () => (up ? { ok: true } : { ok: false, why: '连不上' }), alt: () => up, onStart: x => x.got() });
        X.left(7); X.err(4); await X.step(5000);
        ok(X.asks.length >= 1 && !X.notices.length, '都打不开、缓冲还在放 → 先不出声', [X.asks, X.notices]);
        await X.step(5000);
        eq([X.app.switched, X.notices], [[], ['别的线路也都连不上，可能是网络断了，先在原处等']], '…放完了还没好 → 说一句,不换');
        const n = X.asks.length; await X.step(60000);
        ok(X.asks.length - n >= 4 && X.asks.length - n <= 12, '…一直没好:越问越稀(一分钟十次以内)', X.asks.length - n);
        up = true; await X.step(16000);
        ok(!X.app.switched.length && X.starts.length === 1 && X.v.readyState === 4 && X.cut.round === 0, '…网好了 → 原线路原处接着放,没换线', [X.app.switched, X.starts, X.cut]);
    }
    {   // 问备用线的时候自己好了
        X = await mk({ line: DEAD }); const fa = X.app._firstAlive; X.app._firstAlive = async (...a) => { X.got(); return fa(...a); };
        X.drag(1500); X.err(7, true); await X.step(6000);
        eq(X.app.switched, [], '问备用线的这会儿分片拉下来了 → 不换');
    }
    for (const [name, set] of [['暂停着', x => { x.v.paused = true; }], ['在后台', x => { x.doc.hidden = true; }], ['系统说没网', x => { x.box.navigator.onLine = false; }], ['番剧 / 福盈(地址过期要重新解析,走原来那条路)', x => { x.app._activeKz = { type: 'hls' }; }]]) {
        X = await mk({ line: DEAD }); set(X); X.drag(1500); X.err(7, true); await X.step(9000);
        eq([X.asks.length, X.app.switched], [0, []], name + ' → 不查不换');
    }
    X = await mk({ line: DEAD }); X.doc.hidden = true; X.drag(1500); X.err(7, true); await X.step(9000); X.doc.hidden = false; await X.step(1000);
    eq(X.asks.length, 0, '从后台回来:先给 1.5 秒(网络可能刚接上)');
    await X.step(2000); eq(X.app.switched.length, 1, '…还是断的 → 换');
    {   // 能换的:测得慢 / 没测通的也算上,排最后;锁着的线路不问
        X = await mk({ line: DEAD }); X.B._slow = true; Object.assign(X.C, { _testType: null, latency: 9998 }); const seen = [], fa = X.app._firstAlive;
        X.app._firstAlive = (l, ...a) => { seen.push(l.map(s => s.site_key)); return fa(l, ...a); };
        const D = { site_key: 'ok', site_name: '好线', _testType: 'direct', latency: 900 }; X.app.availableSources.push(D);
        X.drag(1500); X.err(7, true); await X.step(4000);
        eq([seen[0], X.app.switched[0][0]], [['ok', 'suonizy', 'zuid'], 'ok'], '先问测通的,测得慢 / 没测通的排后面也问(能放总比放不了强)');
    }
    {   // 普通线路一条都没有,只剩番剧这类要先解析的
        X = await mk({ line: DEAD }); const K = { site_key: 'kz_a', site_name: '番剧源' }, hit = [];
        Object.assign(X.app, { availableSources: [X.A, K], _isKzSource: s => s === K, _failoverNext: () => K, handlePlaybackError: o2 => hit.push([X.end - X.v.currentTime < 1, o2]) });
        X.left(6); X.err(4); await X.step(4000);
        eq([hit.length, X.notices.length], [0, 0], '只剩番剧线路:缓冲还在放 → 先等等');
        await X.step(7000);
        eq(hit[0], [true, { force: true, note: '「如意资源」现在连不上' }], '…剩不到 1 秒了 → 照出错换线那条路换过去');
        X = await mk({ line: DEAD }); Object.assign(X.app, { availableSources: [X.A], _failoverNext: () => null }); X.drag(1500); X.err(7, true); await X.step(30000);
        eq([X.app.switched, X.notices], [[], ['「如意资源」现在连不上，也没有别的线路能换，先在原处等']], '就这一条线路:说一次,原处等');
    }
    {   // 换线过来、直接从 900 秒起播的(<dg-start-core>),第一片就拉不下来:<video> 还停着、currentTime 还是 0(2026-12-31:以前要等起播看门狗 14 秒,黑 16 秒)
        const born = async (o = {}, from = 900) => {
            const Y = await mk(o);
            Y.app._playToken++; Object.assign(Y.cut, W.cutNew()); Y.h._dgStartAt = from;
            Y.stall(); Object.assign(Y.v, { paused: true, readyState: 0, currentTime: 0, buffered: { length: 0 } }); Y.t0 = Y.now();
            return Y;
        };
        X = await born({ line: DEAD }); X.err(2); await X.step(2500);
        eq([X.app.switched.map(s => s[0]), X.asks[0][2], X.notices], [['suonizy'], 920.5, ['「如意资源」现在连不上，换到「索尼资源」']], '刚换过来第一片就报错 → 2 秒左右就换;问的是该接着放的那一片');
        eq([X.app._stallResume.t, X.app._stallResume.c, X.app._stallResume.ep], [920, 900, '第04集'], '…位置不丢:下一条还是从那儿接');
        X = await born({ line: DEAD }); X.hang(); await X.step(3500); eq(X.asks.length, 0, '第一片没动静:3.5 秒还不问'); await X.step(1500);
        eq(X.app.switched.map(s => s[0]), ['suonizy'], '…满 4 秒就查,打不开就换');
        X = await born({ line: GOOD }); X.err(2); await X.step(2500);
        eq([X.starts.map(s => s[1]), X.app.switched], [[900], []], '线路是通的 → 让它从 900 秒接着拉,不是从头');
        X = await born({ line: DEAD }); const f5 = X.hang(); for (let i = 0; i < 12; i++) { f5.stats.loaded += 9000; await X.step(500); }
        eq([X.asks.length, X.app.switched], [0, []], '慢但一直有数据 → 接着等');
        X = await born({ line: DEAD, alt: () => false }); X.err(2); await X.step(6000);
        eq([X.app.switched, X.notices], [[], ['别的线路也都连不上，可能是网络断了，先在原处等']], '都打不开(自己断网)→ 不乱换');
        X = await born({ line: DEAD }); X.doc.hidden = true; X.err(2); await X.step(6000); eq([X.asks.length, X.app.switched], [0, []], '在后台 → 不查不换');
        X = await born({ line: DEAD }); Object.assign(X.v, { readyState: 2, currentTime: 900 }); X.err(2); await X.step(6000); eq([X.asks.length, X.app.switched], [0, []], '画面出来了、用户按了暂停 → 不查不换');
        X = await born({ line: DEAD }); Object.assign(X.v, { readyState: 2, currentTime: 900, paused: false }); X.hang(); await X.step(5000); eq([X.asks[0][2], X.app.switched.length], [920.5, 1], '只出了一帧就没下文 → 照样查、照样换');
        X = await born({ line: DEAD }); Object.assign(X.v, { paused: false, currentTime: 900, buffered: { length: 1, start: () => 0, end: () => X.end } }); X.end = 1e9; X.go(); await X.step(3000);
        X.drag(0.4); X.err(7, true); await X.step(2000); eq(X.asks[0][2], 20.9, '放起来以后拖回开头断了 → 看的是开头那一片,不是当初起播的位置');
        X = await born({ line: DEAD }, 0); X.err(2); await X.step(6000); eq([X.asks.length, X.app.switched], [0, []], '从头放的照旧:交给起播看门狗');
    }
}

console.log('⑥ 出错换线(handlePlaybackError)');
{
    const mk = async (o) => {
        const timers = [], asked = [];
        const S = k => ({ site_key: k, site_name: k });
        const list = ['a', 'b', 'c', 'd'].map(S);
        const box = { _navSeq: 3, DgStall: W, document: { hidden: !!o.hidden }, console: { log() { } }, performance: { now: () => 1e6 }, setTimeout: (f, ms) => { timers.push([ms, f]); return 1; }, clearTimeout() { }, dp: { video: o.video || { error: { code: 4 }, readyState: 0, buffered: { length: 0 } } }, Date };
        const app = Object.assign(Object.create(vm.runInNewContext('({' + ['_failoverNext', 'handlePlaybackError', '_viaSet'].map(meth).join(',\n') + '})', box)), {
            playbackErrorCount: 0, isAutoRetrying: false, availableSources: list, currentSource: list[0], currentGroup: { name: 'X' }, currentUrl: 'u', episodeList: [{ name: '第4集', url: 'u' }], dgAnon: false, _detailOpenAt: o.fresh ? 1e6 - 60000 : 0, switched: [],
            _isCasting: () => false, _sourceHasEpisode: () => true, _isFyLine: () => false, srcLazy: () => false, srcHdLocked: () => false, _srcRegion: s => (s && s.region) || '', _offMarkBadCache() { }, _srcLenKeep() { }, _midPos: () => 2040, _midRec: () => ({ t: 2040, c: 2020, s: 'a' }),
            _firstAlive: async (q) => { asked.push(q.map(s => s.site_key)); return o.alive === undefined ? new Promise(() => { }) : { src: list.find(s => s.site_key === o.alive) || null, via: o.via || null, dead: [], unk: [] }; },
            switchSource(s) { this.switched.push(s.site_key); }, tips: [], _lineTip(t) { this.tips.push(t); }, _dpBusy() { }
        });
        if (o.before) o.before(list, app);
        app.handlePlaybackError(o.opts); await idle();
        for (const [ms, f] of timers.splice(0)) if (ms === 1500) f();
        return { app, asked, list };
    };
    let x = await mk({ alive: 'c' });
    eq([x.asked, x.app.switched], [[['b', 'c', 'd']], ['c']], '打开很久了:按顺序问,b 打不开 → 直接换 c');
    eq(x.app._stallResume && [x.app._stallResume.t, x.app._stallResume.c, x.app._stallResume.s, x.app._stallResume.ep], [2040, 2020, 'a', '第4集'], '…接着确切位置(带正片时间)');
    {   // 🌏 剩下的线路都是地区放不了的:不一条条试(2027-01-01 海外用户看《世纪末丽魔传》黑屏试了 45 秒),直接说原因
        const reg = r => (l) => { l.slice(1).forEach(s => { s.region = r; }); };
        x = await mk({ before: reg('cnonly') }); eq([x.app.switched, x.app.tips], [[], ['能试的线路都放不了，剩下的只对国内 IP 开放']], '海外:剩下的仅国内可用 → 不换,说清楚');
        x = await mk({ before: reg('intlonly') }); eq(x.app.tips, ['能试的线路都放不了，剩下的要用国外 IP 才能看'], '国内:剩下的仅海外可用');
        x = await mk({ before: l => l.forEach(s => { s.region = 'cnonly'; }) }); eq(x.app.tips, ['「a」只对国内 IP 开放，你现在的网络放不了'], '自己点的那条就是地区放不了的 → 说那条');
        x = await mk({ alive: 'd', before: l => { l[1].region = l[2].region = 'cnonly'; } }); eq([x.asked, x.app.switched], [[['d']], ['d']], '还有别的线路 → 跳过地区放不了的,直接换能试的');
    }
    {   // 播到一半出的错:以前放过的地方留着的缓冲不算「还能播」
        const vid = (t, end, rs) => ({ error: null, readyState: rs, currentTime: t, buffered: { length: 1, start: () => 0, end: () => end } });
        x = await mk({ alive: 'c', video: vid(900, 60, 1) }); eq(x.app.switched, ['c'], '拖到没缓冲的地方断了 → 换线(以前看到开头还有缓冲就取消,一直黑着)');
        x = await mk({ alive: 'c', video: vid(30, 60, 1) }); eq(x.app.switched, [], '这个位置后面还有缓冲 → 不换');
        x = await mk({ alive: 'c', hidden: 1, video: vid(900, 60, 1) }); eq(x.app.switched, [], '在后台:照旧不换');
        x = await mk({ alive: 'c', video: vid(0, 60, 1), before: (l, a) => { a._midRec = () => null; } }); eq(x.app.switched, [], '还没放起来、已经有缓冲 → 照旧不换(只是没让自动播)');
    }
    x = await mk({ alive: 'c', via: { direct: true } });
    eq(x.app._directOnce && x.app._directOnce.site, 'c', '…c 只有直连通 → 这一次直连');
    x = await mk({});
    eq(x.app.switched, ['b'], '1.5 秒里没问出来 → 照旧按顺序换下一条,不多等');
    eq(x.app.tips, ['「a」放不了，换到「b」'], '换线时说一句:哪条放不了、换到哪条');
    x = await mk({ opts: { force: true, note: '「a」是 H.265 画面，这个浏览器放不出来' } });
    eq(x.app.tips, ['「a」是 H.265 画面，这个浏览器放不出来，换到「b」'], '知道原因的说原因');
    x = await mk({ opts: { force: true, note: '腾讯4K 要登录会员才能看，正在换源' } });
    eq(x.app.tips, ['腾讯4K 要登录会员才能看，换到「b」'], '原因后面自带的「正在换源」去掉');
    x = await mk({ before: (l) => { l.length = 1; } });
    eq([x.app.switched, x.app.tips], [[], ['所有线路都放不了，可以过一会儿再试']], '没有别的线路:说清楚');
    x = await mk({ alive: 'zzz' });
    eq(x.app.switched, ['b'], '问到的都打不开 → 照旧按顺序');
    x = await mk({ fresh: true, alive: 'c' });
    eq([x.asked.length, x.app.switched], [0, ['b']], '刚打开(测速还新)→ 不多发请求');
    x = await mk({ before: (l) => { l[1]._stallNav = 3; } });
    eq(x.app.switched, ['c'], '这次打开里因为卡住刚离开的 b → 排到最后,不绕回去');
    x = await mk({ before: (l) => { l[1]._deadAt = Date.now() - 60000; l[2]._deadAt = Date.now() - 600000; } });
    eq(x.app.switched, ['c'], '1 分钟前问过打不开的 b 排后;10 分钟前的不算(可能早好了)');
    x = await mk({ before: (l) => { l[1]._stallNav = 3; l[2]._failNav = 3; l[3]._failNav = 3; } });
    eq(x.app.switched, ['b'], '别的都试过了 → 还是会回头试 b');
}

console.log('⑦ 接线');
{   // _attachHlsErrorHook 原文 + 假 hls:分片的事件记进 _dgCut;放起来以后 hls.js 放弃拉分片 → 不走出错那条老路
    const EVS = Object.fromEntries(['LEVEL_LOADED', 'FRAG_LOADING', 'FRAG_LOADED', 'FRAG_LOAD_EMERGENCY_ABORTED', 'FRAG_BUFFERED', 'ERROR'].map(k => [k, k]));
    const mk = (o = {}) => {
        const on = {}, old = [], h = { on: (e, f) => { (on[e] = on[e] || []).push(f); } }, Hls = { Events: EVS, ErrorDetails: {} };
        const box = { DgStall: W, _navSeq: 1, Hls, document: { hidden: !!o.hidden }, navigator: { onLine: true }, console: { log() { }, warn() { } }, performance: { now: () => 5 }, Date: { now: () => 7000 }, dgPlayerCtl: { hookHls() { } }, dp: { plugins: { hls: h }, notice() { } } };
        box.window = { Hls, _offHandlePlayError: s => old.push(s) };
        const app = Object.assign(Object.create(vm.runInNewContext('({' + ['_attachHlsErrorHook', '_cutOwns', '_stallKey'].map(meth).join(',\n') + '})', box)), {
            _activePlaySeq: 1, _playToken: 1, currentSource: { site_key: 'a' }, currentUrl: 'u', currentGroup: {}, _activeKz: null, _isCasting: () => false, _offSwitchToCacheIfAvailable: () => !!o.off, _stallFrag() { }
        }, o.app);
        app._stallS = { key: app._stallKey(), startedAt: o.start === false ? 0 : 1 };
        app._attachHlsErrorHook();
        return { h, C: h._dgCut, old, fire: (e, d) => (on[e] || []).forEach(f => f(e, d)) };
    };
    const main = { type: 'main' }, audio = { type: 'audio' }, net = (fatal, frag) => ({ type: 'networkError', details: 'fragLoadError', fatal, frag: frag || main });
    let x = mk();
    x.fire('FRAG_LOADING', { frag: main }); const a = [x.C.f === main, x.C.q]; x.fire('FRAG_LOADED', { frag: main }); const b = x.C.f;
    x.fire('ERROR', net(false)); x.fire('ERROR', net(false, audio)); x.fire('FRAG_LOADED', { frag: main }); const c = [x.C.n, x.C.at];
    x.fire('FRAG_BUFFERED', { frag: audio }); const d = x.C.n; x.fire('FRAG_BUFFERED', { frag: main });
    eq([a, b, c, d, x.C.n, x.C.ok], [[true, 7000], null, [1, 7000], 1, 0, 1], '分片开始拉 / 拉完 / 失败 / 放进缓冲都记下;「下载完」不算好(200 的错误页也算下载完);单独的音轨不混进来');
    x.fire('ERROR', net(true)); eq([x.C.fatal, x.old], [true, []], '放起来以后 hls.js 放弃拉分片 → 归断线检查,不走出错那条老路');
    x.fire('ERROR', { type: 'mediaError', details: 'fragParsingError', fatal: true, frag: main }); eq([x.C.fatal, x.old], [true, ['hls']], '解析不了这类 → 老路照走,也记下');
    for (const [name, o] of [['还没放起来', { start: false }], ['在后台', { hidden: 1 }], ['番剧', { app: { _activeKz: {} } }], ['投屏中', { app: { _isCasting: () => true } }], ['放的是离线缓存', { app: { _activeOffCached: true } }], ['直播', { app: { _liveActive: true } }]]) {
        x = mk(o); x.fire('ERROR', net(true)); eq(x.old, ['hls'], name + ' → 照旧走出错那条路');
    }
    x = mk({ off: 1 }); x.fire('ERROR', net(true)); eq(x.old, [], '本机有离线缓存 → 还是先切到缓存');
}
{
    const tick = m('_stallTick'), sw = m('async _stallSwitch'), hp = m('handlePlaybackError');
    ok(/if \(S\.fix\) \{ this\._stuckFixTick\(S, v\); return; \}/.test(tick) && /else if \(native && S\.st\.cur\) this\._stuckCheck\(S, v\);/.test(tick), '_stallTick:重装中先等它;原生通道卡着就查');
    ok(sw.indexOf('this._firstAlive(order, epName') > 0 && sw.indexOf('this._firstAlive(order') < sw.indexOf('this.switchSource(next)'), '_stallSwitch:先问再换');
    const pl = m('play');
    ok(/const once = this\._directOnce; this\._directOnce = null;/.test(pl) && /if \(directNow && isDirectM3U8\) \{/.test(pl) && pl.indexOf('if (directNow && isDirectM3U8)') < pl.indexOf("finalUrl = this.corsProxyUrl + '/?url='"), 'play():只有直连通的那一次不套去广告代理,用一次就清');
    ok(/raw: this\._activeAdFilterProxyUsed \? this\._activeOriginalUrl : ''/.test(m('_stuckCheck')), '_stuckCheck:查在播这条时带上原地址(代理不通也看直连)');
    ok(/performance\.now\(\) - \(this\._detailOpenAt \|\| 0\) > 180000/.test(hp), '出错换线:打开超过 3 分钟(测速旧了)才问');
    const tri = HTML.slice(HTML.indexOf('const back = this._midPos();'), HTML.indexOf("console.warn('[播放器] 代理分诊异常"));
    ok(tri.length > 3000 && /dp\.video\.currentTime = backAt = this\._cutToPlay\(back\)/.test(tri), '分诊重试接着原位置(以前从 0 秒重新开始)');
    ok(/dp\.video\.error \|\| \(dp\.video\.readyState < 3 && \(ct === 0 \|\| \(backAt && Math\.abs\(ct - backAt\) < 0\.5\)\)\)/.test(tri), '分诊重试后放几秒又报错 → 换线(以前那个错误被闸门吞掉,画面永远停在那)');
    ok(/if \(cls === 'ok' && back > 1\) \{[\s\S]{0,400}this\._lineNow\(this\.currentSource, \{ url: wrapped, t: back \}\);\n\s*if \(this\._activePlaySeq !== _navSeq \|\| this\._playToken !== playToken\) return;[\s\S]{0,300}this\.handlePlaybackError\(\{ force: true \}\);/.test(tri), '播到一半出错、清单正常但分片打不开 → 不在原线路上重试,直接换线');
    ok(/this\._stuckN = \(this\._stuckN \|\| 0\) \+ 1/.test(m('_stuckReload')) && /卡住原位重装 ' \+ this\._stuckN/.test(m('_fbSnapshot')), '反馈里带上原位重装过几次');
}

console.log('\n' + (fail ? `FAILED: ${pass} passed, ${fail} failed` : `ALL PASSED: ${pass} passed, 0 failed`));
process.exit(fail ? 1 : 0);
