// 腾讯4K 线路(lib/fy4k)离线测试:选集令牌只能拼回 v.qq.com、腾讯那组选集的提取、路由的登录 / 额度 / 失败分支。
//   不打福盈(fetch 换成假的),不花额度。用法:node scripts/fy4k-test.mjs
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
process.env.FY4K_PARSE_KEY = 'pk_test';
process.env.FY4K_CJ_KEY = 'ck_test';
process.env.FY4K_DAILY = '3';
process.env.FY4K_USER_DAILY = '2';
const fy = require('../lib/fy4k');
const kz = require('../lib/kazumi');
const I = fy._internal;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  PASS', m); } else { fail++; console.log('  FAIL', m); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m + (JSON.stringify(a) === JSON.stringify(b) ? '' : ' → ' + JSON.stringify(a)));

console.log('[1] 令牌');
eq(I.tokOfQqUrl('https://v.qq.com/x/cover/mzc0020068qy3qr/w4103u0j0ps.html'), 'mzc0020068qy3qr.w4103u0j0ps', 'cover/vid');
eq(I.tokOfQqUrl('https://v.qq.com/x/page/w4103u0j0ps.html'), 'p.w4103u0j0ps', 'page/vid');
eq(I.tokOfQqUrl('https://v.qq.com/x/cover/mzc0020068qy3qr.html'), 'mzc0020068qy3qr._', 'cover 无 vid');
eq(I.tokOfQqUrl('https://www.iqiyi.com/v_lpewk4i7y4.html'), null, '别的平台不收');
eq(I.tokOfQqUrl('https://v.qq.com.evil.com/x/cover/abcd/efgh.html'), null, '仿冒域名不收');
eq(I.urlOfTok('mzc0020068qy3qr.w4103u0j0ps'), 'https://v.qq.com/x/cover/mzc0020068qy3qr/w4103u0j0ps.html', '令牌拼回 cover/vid');
eq(I.urlOfTok('p.w4103u0j0ps'), 'https://v.qq.com/x/page/w4103u0j0ps.html', '令牌拼回 page/vid');
eq(I.urlOfTok('abcd._'), 'https://v.qq.com/x/cover/abcd.html', '令牌拼回 cover');
['..', 'a.b', 'abcd/../x.efgh', 'abcd.efgh?x=1', 'http:..', 'abcd.efgh.html', ''].forEach((t) => eq(I.validTok(t), false, '坏令牌不收: ' + JSON.stringify(t)));

console.log('[2] 只取腾讯那组');
const v = { vod_id: 1, vod_name: '庆余年第二季', vod_play_from: 'qiyi$$$qq', vod_play_url: '第1集$http://www.iqiyi.com/v_x.html$$$第1集$https://v.qq.com/x/cover/aaaa1111/bbbb2222.html#第2集$https://v.qq.com/x/cover/aaaa1111/cccc3333.html#坏$https://evil.com/x.html' };
eq(I.qqEpisodes(v), [{ name: '第1集', tok: 'aaaa1111.bbbb2222' }, { name: '第2集', tok: 'aaaa1111.cccc3333' }], '腾讯组两集,认不出的丢掉');
eq(I.qqEpisodes({ vod_play_from: 'qiyi', vod_play_url: 'x$http://www.iqiyi.com/v_x.html' }), [], '没有腾讯组 → 空');
const d = I.toDetailItem(v, I.qqEpisodes(v));
eq(d.vod_play_url, '第1集$/api/kz/ep/kz_fy4k/aaaa1111.bbbb2222#第2集$/api/kz/ep/kz_fy4k/aaaa1111.cccc3333', '选集地址走 /api/kz/ep/kz_fy4k/');
ok(kz.getSites().some((s) => s.key === 'kz_fy4k' && s.kazumi === true), '配了两个密钥 → kazumi 门面带出 kz_fy4k');

console.log('[3] 路由');
const routes = {};
fy.registerRoutes({ get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes['POST ' + p] = h; } }, { allow: (req) => !!req.query.token, userKey: (req) => req.query.token || 'ip', adminAuthed: (req) => req.headers && req.headers.admin === 'yes' });
const h = routes['/api/kz/ep/kz_fy4k/:tok'];
const call = (tok, query) => new Promise((resolve) => {
    const res = { _s: 200, _h: {}, set(k, val) { this._h[k] = val; return this; }, status(s) { this._s = s; return this; }, json(b) { resolve({ s: this._s, b }); } };
    h({ params: { tok }, query: query || {} }, res);
});
let calls = 0, lastUrl = '';
globalThis.fetch = async (u) => {
    calls++; lastUrl = String(u);
    const src = new URL(u).searchParams.get('url');
    const body = src.includes('bad') ? { code: 404, msg: '拿不到' } : { code: 200, msg: '解析成功', url: 'https://apd-vlive.apdcdn.tc.qq.com/defaultts.tc.qq.com/x.m3u8?vkey=1', type: 'm3u8', quality: '臻彩视听MAX 4K 60帧' };
    return { status: 200, text: async () => JSON.stringify(body) };
};
let r = await call('aaaa1111.bbbb2222', {});
eq([r.s, r.b.needLogin], [403, true], '没登录 → 403 needLogin,不打上游');
ok(calls === 0, '没登录不花额度');
r = await call('a.b', { token: 'member' });
eq(r.s, 404, '坏令牌 → 404');
r = await call('aaaa1111.bbbb2222', { token: 'member' });
ok(r.s === 200 && r.b.fy4k === 1 && /^https:\/\/apd-vlive/.test(r.b.url) && r.b.road.includes('4K'), '会员 → 解析出腾讯清单');
ok(new URL(lastUrl).searchParams.get('url') === 'https://v.qq.com/x/cover/aaaa1111/bbbb2222.html', '上游只收到服务器拼的 v.qq.com 地址');
r = await call('aaaa1111.bbbb2222', { token: 'member' });
ok(r.s === 200 && calls === 1, '同一集 15 分钟内走缓存,不再扣额度');
r = await call('aaaa1111.dddd4444', { token: 'member' });
ok(r.s === 200 && calls === 2, '第二集再扣一次');
r = await call('aaaa1111.eeee5555', { token: 'member' });
eq([r.s, r.b.quota], [429, 1], '每人每天上限 → 429');
r = await call('aaaa1111.badd0001', { token: 'other' });
eq(r.s, 502, '解析失败 → 502');
r = await call('aaaa1111.ffff6666', { token: 'other2' });
eq([r.s, r.b.quota], [429, 1], '全站每天上限 → 429');
ok(!JSON.stringify(r.b).includes('pk_test'), '响应里没有密钥');

console.log('[4] 人人 / 芒果 / B站 令牌和线路开关');
const P = fy.PLAT;
eq(P.rrmj.tokOf('https://m.yichengwlkj.com/pc/drama/12345?episodeNo=3'), '12345-3', '人人:drama + 集号');
eq(P.rrmj.urlOf('12345-3'), 'https://m.yichengwlkj.com/pc/drama/12345?episodeNo=3', '人人:拼回原地址');
eq(P.rrmj.tokOf('https://m.yichengwlkj.com.evil.com/pc/drama/1?episodeNo=1'), null, '人人:仿冒域名不收');
eq(P.mgtv.tokOf('https://www.mgtv.com/b/897454/24691423.html'), '897454-24691423', '芒果:b/<剧>/<集>');
eq(P.mgtv.urlOf('897454-24691423'), 'https://www.mgtv.com/b/897454/24691423.html', '芒果:拼回原地址');
eq(P.bilibili.tokOf('https://www.bilibili.com/bangumi/play/ep836527'), 'ep836527', 'B站:ep');
eq(P.bilibili.tokOf('https://www.bilibili.com/bangumi/play/ss48056?theme=movie'), 'ss48056', 'B站:ss(电影)');
eq(P.bilibili.urlOf('ss48056'), 'https://www.bilibili.com/bangumi/play/ss48056?theme=movie', 'B站:拼回电影地址');
['ep1/../x', 'ss', 'av123', '1-2'].forEach((t) => eq(P.bilibili.urlOf(t), null, 'B站坏令牌不收: ' + t));
const rv = { vod_id: 2, vod_name: '某剧', vod_play_from: 'renren$$$rrmj', vod_play_url: '第1集$https://m.yichengwlkj.com/pc/drama/9?episodeNo=1$$$第1集$https://m.yichengwlkj.com/pc/drama/9?episodeNo=1#第2集$https://m.yichengwlkj.com/pc/drama/9?episodeNo=2' };
eq(I.platEpisodes(rv, P.rrmj).length, 2, '人人 rrmj / renren 两组取集数多的');
eq(I.toDetailItem(rv, I.platEpisodes(rv, P.rrmj), P.rrmj).vod_play_url.split('#')[1], '第2集$/api/kz/ep/kz_fyrr/9-2', '人人选集地址走 kz_fyrr');
eq(fy.getSites().map((s) => s.key), ['kz_fy4k', 'kz_fyrr'], '没配中转:只有腾讯 / 人人');
process.env.FY_RELAY_URL = 'https://relay.test/';
process.env.FY_RELAY_SECRET = 'relay_secret_0123456789';
eq(fy.getSites().map((s) => s.key), ['kz_fy4k', 'kz_fyrr', 'kz_fybl'], '配了中转:腾讯 / 人人 / B站(芒果默认关)');
process.env.FY_LINES = 'qq,rrmj,mgtv,bilibili';
eq(fy.getSites().map((s) => s.key), ['kz_fy4k', 'kz_fyrr', 'kz_fymg', 'kz_fybl'], 'FY_LINES 写了 mgtv 才有芒果');
delete process.env.FY_LINES;
process.env.FY_LINES = 'rrmj,bilibili';
eq(fy.getSites().map((s) => s.key), ['kz_fyrr', 'kz_fybl'], 'FY_LINES 只开指定的');
delete process.env.FY_LINES;

console.log('[5] 人人 / 芒果 / B站 路由');
I.resetQuota();
process.env.FY_LINES = 'qq,rrmj,mgtv,bilibili';
process.env.FY4K_DAILY = '50'; process.env.FY4K_USER_DAILY = '50';
const route = (key) => (tok, query) => new Promise((resolve) => {
    const res = { _s: 200, _h: {}, set(k, val) { this._h[k] = val; return this; }, status(s) { this._s = s; return this; }, json(b) { resolve({ s: this._s, b }); } };
    routes['/api/kz/ep/' + key + '/:tok']({ params: { tok }, query: query || {} }, res);
});
const UP = {
    rr: 'https://ali-cdn-4k-play.samtory.cn/x/9-1.mp4?auth_key=1',
    mg: 'https://pcvideohwyun.titan.mgtv.com/c1/x/y.m3u8?pm=a~b&arange=0',
    bl: 'https://hc.fuyingapi.top/bz/4KCache/ep836527.mpd',
};
calls = 0;
// B站 mpd:福盈缓存过期的那份(没带换写法参数时给 mpdStale 那份),换写法再解析才新鲜
let mpdStale = null, mpdDur = 'PT1204S', lastSrc = '';
globalThis.fetch = async (u) => {
    if (String(u).endsWith('.mpd')) {
        const left = (mpdStale != null && !lastSrc.includes('from_spmid')) ? mpdStale : 7200;
        return { status: 200, text: async () => `<MPD mediaPresentationDuration="${mpdDur}"><BaseURL>https://upos-x.bilivideo.com/a.m4s?e=1&amp;deadline=${Math.floor(Date.now() / 1000) + left}&amp;x=1</BaseURL></MPD>` };
    }
    calls++; lastUrl = String(u);
    const src = new URL(u).searchParams.get('url');
    lastSrc = src;
    const body = src.includes('yichengwlkj') ? (src.includes('episodeNo=7') ? { code: 200, url: 'https://x.test/a.m3u8', type: 'm3u8' } : { code: 200, url: UP.rr, type: 'mp4', quality: 'AI4K' })
        : src.includes('mgtv') ? { code: 200, url: UP.mg, type: 'm3u8', quality: '4K HDR 50帧', headers: { Referer: 'x' } }
        : { code: 200, url: UP.bl, type: 'mpd', quality: '4K' };
    return { status: 200, text: async () => JSON.stringify(body) };
};
const relayU = (u) => { const q = new URL(u).searchParams; return { u: Buffer.from(q.get('u'), 'base64url').toString(), e: +q.get('e'), s: q.get('s') }; };
r = await route('kz_fyrr')('9-1', { token: 'm' });
ok(r.s === 200 && r.b.type === 'mp4' && r.b.url === UP.rr && r.b.fy === 1 && r.b.hls17 === 0, '人人 → MP4 直链原样给(不走中转)');
r = await route('kz_fyrr')('9-7', { token: 'm' });
eq(r.s, 502, '人人上游回的不是 MP4 → 502');
r = await route('kz_fymg')('897454-24691423', { token: 'm' });
const mu = r.s === 200 ? relayU(r.b.url) : {};
ok(r.s === 200 && r.b.type === 'hls' && r.b.hls17 === 1 && r.b.url.startsWith('https://relay.test/?u=') && mu.u === UP.mg, '芒果 → 中转地址(里面是上游清单)');
ok(mu.s === I.relaySign(UP.mg, mu.e, 'relay_secret_0123456789') && mu.e * 1000 > Date.now() + 5 * 3600e3, '芒果中转签名对、6 小时有效');
const before = calls;
r = await route('kz_fybl')('ep836527', { token: 'm' });
ok(r.s === 409 && calls === before, 'B站:旧页面(没 fyv=2)→ 409,不扣额度');
r = await route('kz_fybl')('ep836527', { token: 'm', fyv: '2' });
ok(r.s === 200 && r.b.type === 'dash' && relayU(r.b.url).u === UP.bl, 'B站 → DASH 中转地址');
ok(calls === before + 1, 'B站 mpd 新鲜:只解析一次');
let c0 = calls;
mpdStale = -4142;
r = await route('kz_fybl')('ep900001', { token: 'm', fyv: '2' });
ok(r.s === 200 && calls === c0 + 2 && lastSrc.includes('ep900001?from_spmid=') && relayU(r.b.url).u === UP.bl, 'B站 mpd 过期了(福盈缓存)→ 换写法再解析一次,拿到新的');
c0 = calls; mpdStale = 1200;
r = await route('kz_fybl')('ep900002', { token: 'm', fyv: '2' });
ok(r.s === 200 && calls === c0 + 2, 'B站 mpd 只剩 20 分钟 → 也重取');
c0 = calls; mpdStale = null; mpdDur = 'PT42S';
r = await route('kz_fybl')('ep900003', { token: 'm', fyv: '2' });
ok(r.s === 502 && calls === c0 + 2, 'B站只给 42 秒试看 → 重取还是试看 → 502');
mpdDur = 'PT1204S';
c0 = calls;
r = await route('kz_fybl')('ss48056', { token: 'm', fyv: '2' });
ok(r.s === 200 && calls === c0 + 1, 'B站电影新鲜 → 一次');
r = await route('kz_fymg')('1-2', {});
eq(r.s, 403, '芒果没登录 → 403');
delete process.env.FY_RELAY_SECRET;
r = await route('kz_fymg')('897454-1', { token: 'm' });
eq(r.s, 404, '中转没配 → 芒果线路 404');
process.env.FY_RELAY_SECRET = 'relay_secret_0123456789';

delete process.env.FY_LINES;
r = await route('kz_fymg')('897454-2', { token: 'm' });
eq(r.s, 404, '芒果默认关 → 404');

console.log('[6] 中转 worker');
const fs = require('fs');
const wsrc = fs.readFileSync(new URL('../cloudflare-fy-relay.js', import.meta.url), 'utf8').replace('export default {', 'return {');
let upLog = [];
let upImpl = null;
const W = new Function('fetch', wsrc)(async (u, init) => { upLog.push({ u: String(u), h: Object.fromEntries(new Headers(init && init.headers)) }); return upImpl(String(u), init); });
const env = { FY_RELAY_SECRET: 'relay_secret_0123456789' };
const wreq = (url, h) => W.fetch(new Request(url, { headers: h || {} }), env);
const signed = (u, exp) => { exp = exp || Math.floor(Date.now() / 1000) + 3600; return `https://relay.test/?u=${Buffer.from(u).toString('base64url')}&e=${exp}&s=${I.relaySign(u, exp, env.FY_RELAY_SECRET)}`; };
upImpl = (u) => new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:5,\nseg_0.ts?pm=a~b\n#EXTINF:5,\nhttps://evil.example/x.ts\n#EXT-X-ENDLIST\n', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
let wr = await wreq(signed(UP.mg));
let wt = await wr.text();
const lines = wt.split('\n');
const segU = lines.find((l) => l.includes('relay.test') && !l.startsWith('#'));
ok(wr.status === 200 && wr.headers.get('Access-Control-Allow-Origin') === '*', 'm3u8:200 + CORS');
ok(segU && relayU(segU).u === 'https://pcvideohwyun.titan.mgtv.com/c1/x/seg_0.ts?pm=a~b&arange=0'.replace('&arange=0', ''), '分片改写成中转地址(相对地址按清单解开)');
ok(/URI="https:\/\/relay\.test\/\?u=/.test(wt), '#EXT-X-KEY 的 URI 也改写');
ok(lines.includes('https://evil.example/x.ts'), '白名单外的分片不替它签名');
ok(upLog[0].h['user-agent'].includes('iPad') && !upLog[0].h.referer, '芒果:iPad UA、不带 Referer');
upLog = [];
wr = await wreq(segU, { Range: 'bytes=0-99' });
ok(wr.status === 200 && upLog[0].h.range === 'bytes=0-99', '分片地址签名能过、Range 透传');
wr = await wreq(signed(UP.mg).replace(/s=[^&]+$/, 's=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'));
eq(wr.status, 403, '签名不对 → 403');
wr = await wreq(signed(UP.mg, Math.floor(Date.now() / 1000) - 5));
eq(wr.status, 410, '过期 → 410');
wr = await wreq(signed('https://evil.example/a.m3u8'));
eq(wr.status, 403, '签名对但主机不在白名单 → 403');
const bili = 'https://upos-szbyjkm8g1.bilivideo.com/up/1-30120.m4s?e=x&amp;deadline=1&amp;upsig=y';
upImpl = (u) => u.endsWith('.mpd')
    ? new Response(`<?xml version="1.0"?><MPD><Period><AdaptationSet><Representation id="v"><BaseURL>${bili}</BaseURL><SegmentBase indexRange="916-19243"><Initialization range="0-915"/></SegmentBase></Representation></AdaptationSet></Period></MPD>`, { headers: { 'Content-Type': 'application/dash+xml' } })
    : new Response('x'.repeat(100), { status: 206, headers: { 'Content-Range': 'bytes 0-99/5000', 'Content-Length': '100' } });
upLog = [];
wr = await wreq(signed(UP.bl));
wt = await wr.text();
const bm = /<BaseURL>([^<]+)<\/BaseURL>/.exec(wt);
const bu = bm ? bm[1].replace(/&amp;/g, '&') : '';
ok(bm && relayU(bu).u === bili.replace(/&amp;/g, '&'), 'mpd 的 BaseURL 改写成中转地址(&amp; 先解开再签)');
upLog = [];
wr = await wreq(bu, { Range: 'bytes=0-99' });
ok(wr.status === 206 && wr.headers.get('Content-Range') === 'bytes 0-99/5000' && /Content-Range/.test(wr.headers.get('Access-Control-Expose-Headers')), 'B站分片:206 + Content-Range 透传、暴露给页面');
ok(upLog[0].h.referer === 'https://www.bilibili.com/', 'B站分片:补 B 站 Referer');
upImpl = () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/x' } });
wr = await wreq(signed(UP.mg));
eq(wr.status, 502, '跳到白名单外 → 502');
wr = await W.fetch(new Request('https://relay.test/?u=x', { method: 'OPTIONS' }), env);
ok(wr.status === 204 && /Range/.test(wr.headers.get('Access-Control-Allow-Headers')), 'OPTIONS 预检放行 Range');

console.log('[8] 国内会员自动选腾讯4K:今天次数用到七成就不自动选');
{
    const autoQ = (token) => new Promise((resolve) => {
        const res = { _s: 200, _h: {}, set(k, val) { this._h[k] = val; return this; }, status(x) { this._s = x; return this; }, json(b) { resolve({ s: this._s, b, h: this._h }); } };
        routes['/api/kz/fy/auto']({ query: token ? { token } : {} }, res);
    });
    const epQ = (tok, token) => new Promise((resolve) => {
        const res = { _s: 200, set() { return this; }, status(x) { this._s = x; return this; }, json(b) { resolve({ s: this._s, b }); } };
        routes['/api/kz/ep/kz_fy4k/:tok']({ params: { tok }, query: { token } }, res);
    });
    I.resetQuota();
    process.env.FY_LINES = 'qq,rrmj';
    process.env.FY4K_DAILY = '20'; process.env.FY4K_USER_DAILY = '10';
    delete process.env.FY4K_NO_AUTO;
    let r = await autoQ('');
    eq(r.b, { ok: false, relay: false }, '没登录 → 不自动选、也不给中转');
    r = await autoQ('u1');
    ok(r.b.ok === true && r.h['Cache-Control'] === 'no-store', '会员、今天没用过 → 自动选(不缓存)');
    eq(Object.keys(r.b), ['ok', 'relay'], '只回 ok / relay,不报次数');
    for (let i = 0; i < 7; i++) await epQ('auto' + i + '.vvv' + i, 'u1');
    eq((await autoQ('u1')).b.ok, false, '本人用到七成(7/10)→ 他不再自动选');
    eq((await autoQ('u2')).b.ok, true, '别人照旧(全站 7/20)');
    for (let i = 0; i < 7; i++) await epQ('auto' + i + '.www' + i, 'u2');
    eq((await autoQ('u3')).b.ok, false, '全站用到七成(14/20)→ 谁都不自动选');
    I.resetQuota();
    eq(I.autoOk('u3'), true, '第二天清零 → 又自动选');
    process.env.FY4K_NO_AUTO = '1';
    eq(I.autoOk('u3'), false, 'FY4K_NO_AUTO=1 → 关掉');
    delete process.env.FY4K_NO_AUTO;
    process.env.FY_LINES = 'rrmj';
    eq(I.autoOk('u3'), false, '腾讯线路没开 → 不自动选');
    delete process.env.FY_LINES;
}

console.log('[9] 海外会员经国内 SOCKS5 中转看腾讯4K(lib/fy4k/cn-relay)');
{
    const R = require('../lib/fy4k/cn-relay.js')._internal;
    eq(R.parseSocks('socks5h://u%40x:p%3Aw@1.2.3.4:1080'), { host: '1.2.3.4', port: 1080, user: 'u@x', pass: 'p:w' }, 'socks5h 链接:账号密码按 URL 编码解开');
    eq(R.parseSocks('socks5://example.com:1080'), { host: 'example.com', port: 1080, user: '', pass: '' }, '没账号密码也行');
    eq(R.parseSocks('http://1.2.3.4:80'), null, '不是 socks5 → 不认');
    eq(R.parseSocks('socks5://1.2.3.4:70000'), null, '端口不对 → 不认');
    const pl = R.parseM3u8('#EXTM3U\n#EXT-X-TARGETDURATION:12\n#EXTINF:11.2,\na.ts?index=0&token=x\n#EXTINF:12,\nhttps://apd-vlive.apdcdn.tc.qq.com/b.ts\n#EXT-X-ENDLIST\n', 'https://apd-vlive.apdcdn.tc.qq.com/d/x/index.m3u8?vkey=1');
    eq(pl.segs, ['https://apd-vlive.apdcdn.tc.qq.com/d/x/a.ts?index=0&token=x', 'https://apd-vlive.apdcdn.tc.qq.com/b.ts'], '分片地址留在服务器(按清单地址补全)');
    ok(/\ns\/0\.ts\n/.test(pl.text) && /\ns\/1\.ts\n/.test(pl.text) && !/qq\.com/.test(pl.text), '给浏览器的清单只有序号,没有腾讯地址');
    let threw = 0;
    for (const bad of ['#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:1,\na.ts\n', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n', 'hello', '#EXTM3U\n#EXT-X-ENDLIST\n']) { try { R.parseM3u8(bad, 'https://x.qq.com/a.m3u8'); } catch (e) { threw++; } }
    eq(threw, 4, '加密 / 多码率 / 不是清单 / 空清单 → 都不转');
    ok(R.hostOk('203.0.113.7') && R.hostOk('s5.example.com') && !R.hostOk('a b') && !R.hostOk('x/../y'), '代理地址只认 IP / 域名');
    let hostErr = '';
    try { await R.httpGet(null, 'https://evil.com/x.ts', null, 1000, 10); } catch (e) { hostErr = e.code; }
    eq(hostErr, 'EURL', '只拉 qq.com 的地址(就算清单里混进别的也不转)');

    const epQ = (tok, token, q) => new Promise((resolve) => {
        const res = { _s: 200, set() { return this; }, status(x) { this._s = x; return this; }, json(b) { resolve({ s: this._s, b }); } };
        routes['/api/kz/ep/kz_fy4k/:tok']({ params: { tok }, query: Object.assign({ token }, q || {}) }, res);
    });
    const adm = (p, body, who) => new Promise((resolve) => {
        const res = { _s: 200, set() { return this; }, status(x) { this._s = x; return this; }, json(b) { resolve({ s: this._s, b }); } };
        const h = routes[p];
        Promise.resolve(h({ headers: { admin: who || 'yes' }, body: body || {}, query: {} }, res));
    });
    globalThis.fetch = async () => { calls++; return { status: 200, text: async () => JSON.stringify({ code: 200, msg: '解析成功', url: 'https://apd-vlive.apdcdn.tc.qq.com/defaultts.tc.qq.com/x.m3u8?vkey=1', type: 'm3u8', quality: '臻彩视听MAX 4K 60帧' }) }; };
    I.resetQuota();
    delete process.env.FY_CN_SOCKS;
    const c0 = calls;
    let r = await epQ('via0.zzz0', 'u1', { via: 'cn' });
    ok(r.s === 409 && r.b.noRelay === 1 && calls === c0, '中转没配 → 409,不花解析额度');
    eq((await adm('/api/admin/fy-relay', null, 'no')).s, 403, '后台接口要站长令牌');
    r = await adm('/api/admin/fy-relay');
    ok(r.s === 200 && r.b.source === 'none' && r.b.on === false && r.b.settings.hasPass === false, '没配:状态关着');
    process.env.FY_CN_SOCKS = 'socks5h://s5:SeCrEtPw@127.0.0.1:1'; process.env.FY_CN_MAX = '3';
    r = await adm('/api/admin/fy-relay');
    ok(r.b.source === 'env' && r.b.on === true && r.b.settings.maxUsers === 3 && r.b.settings.hasPass === true, '环境变量 FY_CN_SOCKS / FY_CN_MAX 生效');
    ok(!JSON.stringify(r.b).includes('SeCrEtPw'), '后台状态里没有密码');
    r = await adm('POST /api/admin/fy-relay/settings', { port: '99999' });
    ok(r.s === 400, '端口不对 → 400');
    r = await adm('POST /api/admin/fy-relay/settings', { enabled: true, host: '127.0.0.1', port: '1', user: 's5', pass: '', maxUsers: 2 });
    ok(r.s === 200 && r.b.source === 'db' && r.b.settings.hasPass === true && r.b.settings.maxUsers === 2, '后台保存:密码留空 = 不改');
    r = await adm('POST /api/admin/fy-relay/settings', { host: 'socks5://a:NewPw@10.0.0.2:1081' });
    ok(r.s === 200 && r.b.settings.host === '10.0.0.2' && r.b.settings.port === 1081 && r.b.settings.user === 'a' && !JSON.stringify(r.b).includes('NewPw'), '地址栏贴整条 socks5:// 链接也认,密码不回显');
    r = await adm('POST /api/admin/fy-relay/settings', { host: '127.0.0.1', port: '1' });
    r = await adm('POST /api/admin/fy-relay/test');
    ok(r.s === 200 && r.b.lastTest && r.b.lastTest.ok === false && !/NewPw/.test(r.b.lastTest.msg), '测试连不上 → 说连不上(不带密码)');
    const c1 = calls;
    r = await epQ('via1.zzz1', 'u1', { via: 'cn' });
    ok(r.s === 502 && r.b.relayFail === 1 && calls === c1 + 1, '代理连不上 → 502 换线(解析照常一次)');
    r = await adm('/api/admin/fy-relay');
    ok(r.b.stats.errs >= 1 && r.b.lastErr && !/NewPw/.test(r.b.lastErr.msg), '记一次出错(不带密码)');
    r = await epQ('via1.zzz1', 'u1');
    ok(r.s === 200 && /^https:\/\//.test(r.b.url) && !r.b.relay, '不带 via=cn(人在国内)→ 照旧给腾讯直连地址');
    r = await adm('POST /api/admin/fy-relay/settings', { enabled: false });
    r = await epQ('via2.zzz2', 'u1', { via: 'cn' });
    ok(r.s === 409, '后台关掉 → 409');
    delete process.env.FY_CN_SOCKS; delete process.env.FY_CN_MAX;
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
