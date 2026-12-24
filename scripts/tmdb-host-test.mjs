// 🎬 TMDB 域名自动切换(lib/tmdb-host)的回归:node scripts/tmdb-host-test.mjs
//   假的 http 按地址决定「连不上 / 拒绝 / 慢 / 回网页 / 正常」,不出网
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { createTmdbHost } = require('../lib/tmdb-host');

let pass = 0, fail = 0;
const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  ->  ' + JSON.stringify(extra) : '')); } };
const sec = (t) => console.log(t);

const MAIN = 'https://api.themoviedb.org/3', ALT = 'https://api.tmdb.org/3', PX = 'https://px.example.com', IMG = 'https://image.tmdb.org';
const JSON_H = { 'content-type': 'application/json;charset=utf-8' };
const httpErr = (status, headers) => Object.assign(new Error('Request failed with status code ' + status), { response: { status, headers: headers || JSON_H, data: {} } });

// act(地址) → { hang } 连不上一直挂着 | { refuse } | { ms, data, status, html }
function rig(act, o = {}) {
    const calls = [], logs = [];
    let clock = 1e6;
    const http = (cfg) => new Promise((resolve, reject) => {
        const a = act(cfg) || {}, c = { url: cfg.url, params: cfg.params, aborted: false, type: cfg.responseType };
        calls.push(c);
        cfg.signal.addEventListener('abort', () => { c.aborted = true; reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })); });
        if (a.hang) return;
        setTimeout(() => {
            if (a.refuse) return reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
            if (a.status) return reject(httpErr(a.status, a.html ? { 'content-type': 'text/html' } : JSON_H));
            c.stream = { destroyed: false, destroy() { this.destroyed = true; } };
            resolve({ status: 200, headers: JSON_H, data: cfg.responseType === 'stream' ? c.stream : a.html ? '<html>' : (a.data || { from: cfg.url }) });
        }, a.ms || 1);
    });
    const h = createTmdbHost({ http, key: () => 'SECRET', proxyUrl: () => o.proxy || '', log: (m) => logs.push(m), now: () => clock, opts: { hedgeMs: o.hedge || 30, imgHedgeMs: 30 } });
    return { h, calls, logs, tick: (ms) => { clock += ms; } };
}
const at = (u) => (cfg) => cfg.url.startsWith(u);
const caught = (p) => p.then(() => null, (e) => e);

sec('① 主域名正常(海外服务器):和以前一样');
{
    const r = rig(() => ({}));
    const d = await r.h.get('/trending/all/week', { page: 2, language: 'zh-CN' });
    ok(d.from === MAIN + '/trending/all/week' && r.calls.length === 1, '只问主域名一次', r.calls.map((c) => c.url));
    ok(r.calls[0].params.api_key === 'SECRET' && r.calls[0].params.page === 2 && r.calls[0].params.language === 'zh-CN', '参数和 key 都带上');
    await r.h.get('/x', { api_key: 'HACK' });
    ok(r.calls[1].params.api_key === 'SECRET', '调用方带来的 api_key 盖不掉服务器自己的');
    ok(!r.logs.length, '没切换就不写日志');
}

sec('② 主域名被污染(国内服务器):自动换到 api.tmdb.org');
{
    const r = rig((c) => at(MAIN)(c) ? { hang: true } : { ms: 5 });
    const t = Date.now(), [d] = await Promise.all([r.h.get('/a', {}), r.h.get('/a2', {}), r.h.get('/a3', {})]);   // 打开首页 = 好几个一起问
    ok(d.from === ALT + '/a', '连不上时由 api.tmdb.org 答上来', d);
    ok(Date.now() - t < 400, '不用干等主域名超时');
    ok(r.calls[0].aborted === true, '没答上来的那个连接掐掉');
    const n = r.calls.length;
    await Promise.all([r.h.get('/b', {}), r.h.get('/c', {})]);
    ok(r.calls.length === n + 2 && r.calls.slice(n).every((c) => c.url.startsWith(ALT)), '后面直接问 api.tmdb.org,不再碰主域名');
    ok(r.logs.length === 1 && /api\.themoviedb\.org.*api\.tmdb\.org/.test(r.logs[0]), '日志只写一次,写清换成了谁', r.logs);
    ok(!r.logs.join('').includes('SECRET'), '日志里没有 key');
    r.tick(6 * 3600e3 + 1);
    const m = r.calls.length;
    await r.h.get('/d', {});
    ok(r.calls[m].url.startsWith(MAIN), '6 小时后按默认顺序再试一次主域名');
}
{
    const r = rig((c) => at(MAIN)(c) ? { refuse: true } : {}, { hedge: 1000 });
    const t = Date.now();
    await r.h.get('/a', {});
    ok(Date.now() - t < 300 && r.calls.length === 2, '连接被拒:立刻换,不等', Date.now() - t);
}
{
    let altDown = false;
    const r = rig((c) => at(MAIN)(c) ? (altDown ? {} : { hang: true }) : altDown ? { refuse: true } : {});
    await r.h.get('/a', {});
    altDown = true;
    const d = await r.h.get('/b', {});
    ok(d.from.startsWith(MAIN), 'api.tmdb.org 后来停了:自己换回主域名', d);
}

sec('③ 是 TMDB 在回话的错误不换地址,网页 / 5xx 才换');
for (const st of [401, 404, 422, 429]) {
    const r = rig(() => ({ status: st })), e = await caught(r.h.get('/a', {}));
    ok(e && e.response && e.response.status === st && r.calls.length === 1, '回 ' + st + ':原样抛出去,只问一次', r.calls.length);
}
for (const [n, a] of [['502', { status: 502 }], ['403 网页', { status: 403, html: true }], ['200 但是网页', { html: true }]]) {
    const r = rig((c) => at(MAIN)(c) ? a : {}), d = await r.h.get('/a', {});
    ok(d.from.startsWith(ALT), '主域名回 ' + n + ':换另一个', d);
}

sec('④ 都不通:按给的时限结束,不挂着');
{
    const r = rig(() => ({ hang: true })), t = Date.now(), e = await caught(r.h.get('/a', {}, { timeout: 120 }));
    const ms = Date.now() - t;
    ok(e && e.code === 'ECONNABORTED' && ms >= 100 && ms < 400, '到点就报超时', [e && e.code, ms]);
    ok(r.calls.every((c) => c.aborted), '两个连接都掐掉');
    ok(!String(e.message).includes('SECRET'), '报错里没有 key');
}
{
    const r = rig((c) => at(MAIN)(c) ? { refuse: true } : { status: 500 }), e = await caught(r.h.get('/a', {}));
    ok(e && e.response && e.response.status === 500, '一个连不上、一个回 500:报 500(有回话的那个更说明问题)');
}

sec('⑤ 站长配了反代');
{
    const r = rig(() => ({}), { proxy: PX + '/' });
    ok((await r.h.get('/a', {}, { proxyFirst: true })).from === PX + '/api/3/a', '该走反代时先走反代(地址末尾多个斜杠也认)');
    ok((await r.h.get('/a', {})).from.startsWith(MAIN), '不该走时还是直连');
}
{
    const r = rig((c) => at(PX)(c) ? { hang: true } : at(MAIN)(c) ? { hang: true } : {}, { proxy: PX });
    const d = await r.h.get('/a', {}, { proxyFirst: true });
    ok(d.from.startsWith(ALT), '反代和主域名都不通:api.tmdb.org 顶上', r.calls.map((c) => c.url));
    const n = r.calls.length;
    await r.h.get('/b', {}, { proxyFirst: true });
    ok(r.calls.length === n + 1 && r.calls[n].url.startsWith(ALT), '记住了,下一次不再先试坏掉的反代');
}
{
    const r = rig((c) => at(PX)(c) ? {} : { refuse: true }, { proxy: PX });
    ok((await r.h.get('/a', {})).from.startsWith(PX), '两个官方域名都不通、配了反代:最后用反代');
}

sec('⑥ 海报');
{
    const r = rig(() => ({})), res = await r.h.image('w342', 'a.jpg');
    ok(r.calls.length === 1 && r.calls[0].url === IMG + '/t/p/w342/a.jpg' && r.calls[0].type === 'stream', '没配反代:直连一次');
    ok(res.data === r.calls[0].stream && !res.data.destroyed, '拿到的流没被关掉');
}
{
    let n = 0;
    const r = rig(() => ++n === 1 ? { hang: true } : {});
    await r.h.image('w342', 'a.jpg');
    ok(r.calls.length === 2 && r.calls[0].aborted && !r.calls[1].aborted, '第一次连不上(移动宽带常见):再连一次');
}
{
    const r = rig(() => ({ status: 404 })), e = await caught(r.h.image('w342', 'gone.jpg'));
    ok(e && r.calls.length === 1, '图真没有(404):不再试');
}
{
    const r = rig((c) => at(PX)(c) ? { refuse: true } : {}, { proxy: PX });
    await r.h.image('w342', 'a.jpg');
    ok(r.calls.length === 2 && r.calls[1].url.startsWith(IMG), '反代不通:改直连');
    await r.h.image('w342', 'b.jpg');
    ok(r.calls.length === 3 && r.calls[2].url.startsWith(IMG), '后面的图直接直连');
}
{
    const r = rig((c, i) => ({ ms: r.calls.length ? 5 : 45 }));
    await r.h.image('w342', 'a.jpg');
    await new Promise((s) => setTimeout(s, 60));
    ok(r.calls.length === 2 && r.calls.filter((c) => c.stream && !c.stream.destroyed && !c.aborted).length === 1, '两份都到了:只留一份,另一份关掉');
}

sec('⑦ 服务器里没有再写死的地址');
{
    const s = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    ok(!/['"`]https:\/\/api\.(themoviedb|tmdb)\.org/.test(s), 'server.js 不再直接写 TMDB 接口地址');
    ok(!/axios(\.get)?\([^\n]*TMDB_/.test(s), '没有绕过 tmdbHost 直接拿 axios 问 TMDB 的');
    ok(/const SERVER_IN_CHINA = envFlag\('SERVER_IN_CHINA'\)/.test(s) && /SERVER_IN_CHINA \|\| await isChineseIP\(req\)/.test(s), '首页数据接口也认 SERVER_IN_CHINA(以前只看访客 IP)');
}

console.log('\n' + (fail ? 'FAILED' : 'PASSED') + ': ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
