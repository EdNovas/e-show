// 福盈弹幕(lib/fy4k/dm.js)回归:地址归一、格式转换、去掉开头广告条、同一集只问一次、每天次数、取不到退回 null
//   node scripts/fy-dm-test.mjs
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  PASS ' + m); } else { fail++; console.log('  FAIL ' + m); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m + (JSON.stringify(a) === JSON.stringify(b) ? '' : ` (得到 ${JSON.stringify(a)})`));

delete process.env.FY4K_DISABLE; delete process.env.FY4K_DM_DISABLE;
process.env.FY4K_DM_KEY = 'k_test_0123';
process.env.FY4K_DM_DAILY = '5';
const dm = require('../lib/fy4k/dm.js');
const { normUrl, toDplayer } = dm._internal;

console.log('[1] 地址归一');
eq(normUrl('https://v.qq.com/x/cover/mzc002002kqssyu/q4100dpkd26.html?traceid=12_360&no_refer=1'), 'https://v.qq.com/x/cover/mzc002002kqssyu/q4100dpkd26.html', '腾讯:去掉 360 参数');
eq(normUrl('https://v.qq.com/x/cover/mzc002002kqssyu.html'), '', '腾讯:只有剧没有集 → 不问');
eq(normUrl('https://v.youku.com/video?vid=XNjU3MzkyOTA0NA==&refer=360_pc&tpa=x'), 'https://v.youku.com/v_show/id_XNjU3MzkyOTA0NA==.html', '优酷:360 的 video?vid= 写法换成 v_show');
eq(normUrl('http://v.youku.com/v_show/id_XNjU3MzkyOTA0NA==.html'), 'https://v.youku.com/v_show/id_XNjU3MzkyOTA0NA==.html', '优酷:v_show');
eq(normUrl('https://www.bilibili.com/bangumi/play/ep733316?bsource=360ogvys'), 'https://www.bilibili.com/bangumi/play/ep733316', 'B站番剧');
eq(normUrl('https://www.mgtv.com/b/897454/24691423.html?fpa=1'), 'https://www.mgtv.com/b/897454/24691423.html', '芒果');
eq(normUrl('https://www.iqiyi.com/v_lpewk4i7y4.html?x=1'), 'http://www.iqiyi.com/v_lpewk4i7y4.html', '爱奇艺');
['', 'local:abc', 'https://evil.test/v_show/id_x.html', 'https://v.qq.com.evil.test/x/cover/abcd/efgh.html', 'javascript:alert(1)', 'https://www.bilibili.com/bangumi/play/ep1/../x']
    .forEach((u) => eq(normUrl(u), '', '不认的地址不问: ' + (u || '(空)')));

console.log('[2] 格式转换');
const d = toDplayer([
    [0, 'top', '#FF0000', '', '有22830条弹幕正在赶来，请遵守弹幕礼仪，祝您观影愉快~'],
    [0, 'right', '#FF0000', '', '有 7800 条弹幕列队来袭~做好准备吧！'],
    [1.5, 'right', '#FFFFFF', '用户@x', '我来了'],
    [2, 'top', '#CD87FF', '', '顶部'],
    [3, 'bottom', '#00ff00', '', '底部'],
    [4, 'right', '#FFFFFF', '莲花&#128171;', '有 3 条弹幕好看 &amp; &lt;b&gt;'],
    ['x', 'right', '#FFFFFF', '', '坏时间'],
    [5, 'right', '#FFFFFF', '', '   '],
    [6, 'right', 'bad', '', '坏颜色'],
]);
eq(d.length, 5, '去掉福盈加的开头广告条、坏时间、空文本');
eq(d[0], [1.5, 0, 16777215, '', '我来了'], '滚动 + 白色 + 不带作者');
eq(d[1].slice(0, 3), [2, 1, 0xCD87FF], '顶部 + 颜色');
eq(d[2].slice(1, 3), [2, 0x00ff00], '底部');
eq(d[3][4], '有 3 条弹幕好看 & <b>', '实体解开;正文里"有 N 条弹幕"但不是开头广告的不删');
eq(d[4][2], 16777215, '坏颜色当白色');

console.log('[3] 联网:同一集只问一次 / 次数 / 取不到');
let calls = 0, lastQ = null, mode = 'ok';
globalThis.fetch = async (u) => {
    calls++; lastQ = new URL(u);
    await new Promise((r) => setTimeout(r, 20));
    if (mode === 'err') throw Object.assign(new Error('x'), { name: 'TimeoutError' });
    const body = mode === 'empty' ? { code: 23, danmuku: [[0, 'top', '#FF0000', '', '有0条弹幕正在赶来']] } : mode === 'bad' ? { code: 400, msg: '缺少url参数' }
        : { code: 23, danmuku: [[0, 'top', '#FF0000', '', '有1条弹幕正在赶来'], [3, 'right', '#FFFFFF', '', 'hi']] };
    return { status: 200, json: async () => body };
};
const U = 'https://v.qq.com/x/cover/mzc002002kqssyu/q4100dpkd26.html?traceid=1';
const [a, b] = await Promise.all([dm.fetch(U, 5000), dm.fetch(U.replace('traceid=1', 'traceid=2'), 5000)]);
ok(calls === 1 && a && b && a.length === 1 && a[0][4] === 'hi', '两个 danmu_api 实例同时要同一集 → 福盈只问一次');
ok(lastQ.pathname === '/api/dm/' && lastQ.searchParams.get('url') === 'https://v.qq.com/x/cover/mzc002002kqssyu/q4100dpkd26.html' && lastQ.searchParams.get('key') === 'k_test_0123', '问的是归一后的地址 + 弹幕密钥');
await dm.fetch(U, 5000);
ok(calls === 1, '2 分钟内再要同一集 → 用刚拿到的');
mode = 'bad';
ok(await dm.fetch('https://www.mgtv.com/b/1/2.html', 5000) === null, '福盈报错 → null(退回 danmu_api)');
mode = 'empty';
ok(await dm.fetch('https://www.mgtv.com/b/1/3.html', 5000) === null, '福盈给空的 → null(让 danmu_api 再看一眼)');
mode = 'err';
ok(await dm.fetch('https://www.mgtv.com/b/1/4.html', 5000) === null, '超时 → null');
ok(await dm.fetch('https://evil.test/x', 5000) === null && calls === 4, '不认的地址:不问、不扣次数');
mode = 'ok';
ok(await dm.fetch('https://www.mgtv.com/b/1/5.html', 5000) !== null, '第 5 次照常');
const before = calls;
ok(await dm.fetch('https://www.mgtv.com/b/1/6.html', 5000) === null && calls === before, '今天 5 次用完 → 不再问(退回 danmu_api)');
eq(dm.stats().used, 5, 'stats 记了 5 次');
process.env.FY4K_DM_DISABLE = '1';
dm._internal.reset();
ok(await dm.fetch('https://www.mgtv.com/b/1/7.html', 5000) === null && calls === before && !dm.enabled(), 'FY4K_DM_DISABLE=1 → 不用');
delete process.env.FY4K_DM_DISABLE; delete process.env.FY4K_DM_KEY;
ok(!dm.enabled() && await dm.fetch('https://www.mgtv.com/b/1/8.html', 5000) === null, '没配密钥 → 不用');

console.log('[4] 只给了开头几分钟的 → 让调用方再问 danmu_api');
const many = (n) => Array.from({ length: n }, (_, i) => [i, 0, 16777215, '', 'x']);
ok(dm.thin(many(24)) && dm.thin(many(2999)), '少于 3000 条 → thin(线上腾讯一集 23 条只到 3.9 分钟,danmu_api 3.3 万条)');
ok(!dm.thin(many(3000)) && !dm.thin(null), '3000 条及以上 → 直接用;null 不算(调用方本来就会问 danmu_api)');
process.env.FY4K_DM_TRUST = '100';
ok(dm.thin(many(99)) && !dm.thin(many(100)), 'FY4K_DM_TRUST 可调');
delete process.env.FY4K_DM_TRUST;

console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
