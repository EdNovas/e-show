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
fy.registerRoutes({ get: (p, h) => { routes[p] = h; } }, { allow: (req) => !!req.query.token, userKey: (req) => req.query.token || 'ip' });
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

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
