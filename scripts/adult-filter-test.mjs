// 🔞 搜索结果的成人内容过滤(lib/adult-filter):改规则必跑。离线,一秒内跑完。
//   片名都是实测到的真实片名;词表另外拿 114 万条普通分类的片名(本机片库 title-index.db)核过,一条不误中
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const A = require('../lib/adult-filter');
let bad = 0, n = 0;
const ok = (name, got, want = true) => { n++; if (JSON.stringify(got) !== JSON.stringify(want)) { bad++; console.log('✗', name, '\n   得到', JSON.stringify(got), '\n   应为', JSON.stringify(want)); } };
const it = (site_key, type_name, vod_name, vod_year) => ({ site_key, vod_id: site_key + vod_name, type_name, vod_name, vod_year });
const names = (list) => list.map((x) => x.site_key + ':' + x.vod_name);

// ① 分类名
for (const c of ['福利', '福利视频', '海外抖音', '网红主播', '写真热舞', '里番动漫', '国产自拍', '日本无码', 'AV解说', 'A V 解说', '麻豆传媒', '91制片厂', 'SM调教', '國產自拍', '亂倫系列']) ok('露骨分类 ' + c, A.classLevel(c), 2);
for (const c of ['伦理片', '倫理片', '港台三级', '理论片', '两性课堂', '擦边短剧', '三级伦理']) ok('擦边分类 ' + c, A.classLevel(c), 1);
for (const c of ['剧情片', '国产剧', '日韩动漫', '电影/剧情片', '港台综艺', '爽文短剧', '女频恋爱', '体育赛事', '1991年', 'NBA', '记录片', '', null, undefined]) ok('普通分类 ' + c, A.classLevel(c), 0);

// ② 片名:正经片一部都不能误伤
for (const t of ['我的23岁之无码青春', '不做爱情傻子', '仿生人妻子', '千年女优', '性爱自修室', '探花', '人口交易', '巴黎FC 20261213', '26_27赛季法甲第14轮全场回放：巴黎圣日耳曼VS巴黎FC 20261213', 'OnlyFans: Selling Sexy', 'MH370：消失的航班', '白虎', '处女的誓言', '偷拍', '夜班', '夜班医生', '急诊科夜班', '黑丝带', '体内 射击']) ok('正经片名 ' + t, A.titleLevel(t), 0);
for (const t of ['【无码】夜班护士', '[有码高清] 夜班', 'FC2-PPV-1234567 夜班', '夜班護士被內射', '國產自拍 夜班', '麻豆传媒 夜班护士', '东京热 n0001']) ok('露骨片名 ' + t, A.titleLevel(t), 2);

// ③ 判站
const NORMAL = '电影 连续剧 综艺 动漫 动作片 喜剧片 爱情片 科幻片 恐怖片 剧情片 战争片 国产剧 欧美剧 韩剧'.split(' ');
const daily = ['庆余年第三季', '繁花', '新闻联播 20261225', 'CBA2026赛季 广东VS辽宁', '斗破苍穹年番', '黑夜告白', '赘婿归来', '唐朝诡事录', '大侦探', '海贼王'];
const dirty = ['夜班护士 SSIS-123', '人妻的秘密', '学妹自慰', '黑丝诱惑', '偷情邻居少妇', '巨乳女优', '寂寞的她', '约炮小姐姐', '普通的一天', '制服诱惑 MEYD-868'];
ok('正经站', A.judgeSite(NORMAL, daily), false);
ok('正经站里夹着福利 / 主播分类(艾旦影视这种)', A.judgeSite(NORMAL.concat('福利视频', '网红主播', '海外抖音', '三级伦理'), dirty), false);
ok('成人站', A.judgeSite(['国产自拍', '日本无码', '中文字幕', '欧美'], []), true);
ok('成人站也有动漫 / 短剧分类', A.judgeSite(['国产自拍', '日本无码', '主播网黄', '探花', 'AV解说', '制服诱惑', '黑料吃瓜', '国产动漫', '日韩动漫', '欧美动漫', '3D动漫', '动漫', 'AI短剧'].filter((x) => x !== '动漫'), []), true);
ok('只有片名看得出来的成人站(没有分类表)', A.judgeSite([], dirty), true);
ok('「伦理片 教程」这种', A.judgeSite(['伦理片', '教程'], dirty), true);
ok('没有分类表的正经站', A.judgeSite([], daily), false);
ok('只做动漫的站', A.judgeSite(['国产动漫', '日本动漫', '欧美动漫', '里番动漫'], daily), false);
ok('只做短剧的站', A.judgeSite(['短剧', '擦边短剧'], daily), false);
ok('只做体育的站(CBA2026 不是番号)', A.judgeSite(['足球', '篮球'], Array(10).fill('CBA2026赛季 第3轮')), false);
ok('什么都没取到', A.judgeSite([], []), null);

// ④ 过滤:用户截图里那次「夜班」
const yeban = [it('ffzy', '剧情片', '夜班', '2019'), it('lovedan', '海外抖音', '泄密流出台灣大夜班巡房被推倒'), it('av1', '欧美系列', '夜班最调皮的护士'), it('lzi', '国产剧', '夜班医生')];
ok('夜班', names(A.filter(yeban, { isAdult: (k) => k === 'av1' })), ['ffzy:夜班', 'lzi:夜班医生']);
ok('开关关掉:只留下泄露那条不给', names(A.filter(yeban, { show: true, isAdult: (k) => k === 'av1' })), ['ffzy:夜班', 'av1:夜班最调皮的护士', 'lzi:夜班医生']);
ok('开关关掉:正经电影《偷拍》照给', names(A.filter([it('ffzy', '剧情片', '偷拍')], { show: true })), ['ffzy:偷拍']);
// 正经电影被几个站放进伦理片:别的站放在普通分类里 → 全放出来(谁先到都一样);年份对不上的是另一部
const zd = [it('a', '伦理片', '人间中毒', '2014'), it('b', '剧情片', '人间中毒', '2014'), it('c', '伦理片', '人间中毒', ''), it('d', '伦理', '人间中毒', '1999')];
ok('人间中毒', names(A.filter(zd, {})).sort(), ['a:人间中毒', 'b:人间中毒', 'c:人间中毒']);
ok('人间中毒(普通分类的先到)', names(A.filter([zd[1], zd[0], zd[2], zd[3]], {})).sort(), ['a:人间中毒', 'b:人间中毒', 'c:人间中毒']);
ok('只有伦理片分类里有的', names(A.filter([it('a', '伦理片', '某伦理片'), it('b', '港台三级', '某伦理片')], {})), []);
ok('不知道是不是成人站,一大半都露骨 → 整批不给', names(A.filter([it('x', '无码', '甲'), it('x', '人妻', '乙'), it('x', '自拍', '丙'), it('x', '', '医院夜班太辛苦')], { isAdult: () => null })), []);
ok('不知道的站,大半是正经片 → 只去掉露骨那条', names(A.filter([it('x', '剧情片', '甲'), it('x', '国产剧', '乙'), it('x', '福利', '丙'), it('x', '动漫', '丁')], { isAdult: () => null })), ['x:甲', 'x:乙', 'x:丁']);
{   // 只数和搜的词对得上的:搜不到正经片时,别因为站点顺带回了几条不相干的伦理片就提示「有成人内容没显示」
    const g = A.createGate({ send() { }, match: (x) => x.vod_name.includes('夜班') }); g.push('a', [it('a', '福利', '夜班'), it('a', '伦理片', '不相干')]); ok('只数对得上的', g.end(), 1);
}
ok('成人站里的「剧情片」不能拿来作证', names(A.filter([it('a', '伦理片', '某片'), it('av1', '剧情片', '某片')], { isAdult: (k) => k === 'av1' })), []);
{   // 流式:扣下的那条在别的站到了以后补发,带对自己的站
    const sent = [], g = A.createGate({ send: (k, a) => sent.push(k + ':' + a.length) });
    g.push('a', [zd[0]]); ok('先扣下', sent, []); g.push('b', [zd[1]]); ok('等到了一起发', sent.slice().sort(), ['a:1', 'b:1']);
    g.push('d', [zd[3]]); ok('收尾时数一数拦了几条', g.end(), 1);
}

// ⑤ 看站:边搜边看、最多等一会儿、一天一次、看不成不算、db.json 指定的优先
{
    let calls = 0, t = 0, mode = 'dirty', wait = 0;
    const logs = [];
    const book = A.createSiteBook({ now: () => t, log: (m) => logs.push(m), get: async () => { calls++; if (wait) await new Promise((r) => setTimeout(r, wait)); if (mode === 'fail') throw new Error('502'); return mode === 'dirty' ? { class: [{ type_name: '国产自拍' }, { type_name: '日本无码' }], list: [] } : { class: NORMAL.map((x) => ({ type_name: x })), list: [] }; } });
    const s = { key: 's', api: 'http://s', name: '某站' };
    t = 1e12;
    ok('没看过之前不算成人站', book.isAdult(s), false);
    ok('第一次搜就认出来', await book.ready(s), true); ok('以后直接知道', book.isAdult(s), true); ok('只说一次', logs.length, 1);
    await Promise.all([book.ready(s), book.ready(s)]); ok('一天内不重复看', calls, 1);
    t += 25 * 3600e3; mode = 'fail'; await book.ready(s); await new Promise((r) => setTimeout(r, 5)); ok('过了一天再看一次;看不成照用旧结论', [calls, book.isAdult(s)], [2, true]);
    ok('指定了不是', [await book.ready({ ...s, adult: false }), book.isAdult({ ...s, adult: false })], [false, false]); ok('指定了是', book.isAdult({ key: 'x', api: 'y', adult: true }), true);
    mode = 'dirty'; wait = 200; const t0 = Date.now(); const slow = { key: 'slow', api: 'http://slow' };
    ok('看得太慢就先不等', await book.ready(slow, 30), null); ok('没多等', Date.now() - t0 < 150); await new Promise((r) => setTimeout(r, 260)); ok('看完了下次就知道', book.isAdult(slow), true);
    mode = 'fail'; wait = 0; const dead = { key: 'dead', api: 'http://dead' }; const c0 = calls; ok('站挂了 = 不知道', [await book.ready(dead), book.isAdult(dead)], [null, false]); await book.ready(dead); ok('半小时内不再试', calls, c0 + 1);
    t += 1801e3; wait = 200; const t1 = Date.now(); await book.ready(dead); ok('半小时后后台再试,不让人等', [calls, Date.now() - t1 < 100], [c0 + 2, true]);
}

// ⑥ 接线:两个后端都先过这里;网页、电视版关掉开关时带上 nsfw=1
const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
for (const f of ['server.js', 'api/index.js']) {
    const s = read(f), sse = s.slice(s.indexOf("app.get('/api/search'"));
    ok(f + ' 搜索结果没有绕过过滤直接发的', /[^a-z]gate\.push\(site\.key/.test(sse), false);
    ok(f + ' 流式:先收尾成人过滤再收尾相关度', /const hidden = ag\.end\(\);\n\s*gate\.end\(\);/.test(sse));
    ok(f + ' 指定一个站时原样给', sse.includes('adultFilter && !siteKey ? adultFilter.filter('));
}
const web = read('public/index.html'), tv = read('public/tv/api.js');
ok('网页:搜索 / 补齐线路 / 刷新线路(2 处)都带开关', (web.match(/this\.filterNsfw \? '' : '&nsfw=1'/g) || []).length + (web.includes("if (!this.filterNsfw) url += '&nsfw=1'") ? 1 : 0), 4);
ok('电视版:两种搜法都带开关', (tv.match(/\+ nsfwQ \+ tq\(\)/g) || []).length, 2);

// 默认就是开的(用户 2026-12-25 定的,两条分支都是):没动过设置的人,网页 / 电视版 / 服务器都按「开」算
ok('网页默认开', web.includes("filterNsfw: (function () { try { return localStorage.getItem('donggua_filter_nsfw') !== 'false'; } catch (e) { return true; } })()"));
ok('电视版默认开', tv.includes("api.nsfwOn = function () { return lsRaw('donggua_filter_nsfw') !== 'false'; };"));
for (const f of ['server.js', 'api/index.js']) ok(f + ' 不带参数 = 过滤,只有 nsfw=1 才放', read(f).includes("const showAdult = req.query.nsfw === '1';"));
// 服务器自己收内容的两处也不收成人站 / 里番 / 理论片
const sv = read('server.js');
ok('刷短剧、追剧日历跳过成人站', (sv.match(/!\(adultBook && adultBook\.isAdult\(s\)\)/g) || []).length, 2);
const cal = require('../lib/update-calendar').catOf;
ok('追剧日历不收里番 / 理论片', [cal('', '里番动漫'), cal('', '理论片'), cal('', '日韩动漫'), cal('', '剧情片')], [null, null, 'anime', 'movie']);

console.log(bad ? `✗ ${bad} / ${n} 项不对` : `✓ 成人内容过滤 ${n} 项全过`);
process.exit(bad ? 1 : 0);
