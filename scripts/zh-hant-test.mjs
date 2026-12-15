// 简体 / 繁體:node scripts/zh-hant-test.mjs(不联网)
//   ① 网页的简 → 繁(public/libs/js/zh-hant.js):常见词换得对、换第二遍不变、没有汉字的原样
//   ② 搜索的繁 → 简(lib/title-fix/hans.js):繁体片名换成简体,简体词 / 简体也用的字(著 / 乾)一个字都不动
//   ③ 接线:<head> 的 dgZh 加载器、偏好设置「文字」、event: hans 前后端都接上
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (c, m, x) => { if (c) pass++; else { fail++; console.log('  ✗', m, x === undefined ? '' : JSON.stringify(x)); } };

console.log('① 简 → 繁(网页)');
const H = require('../public/libs/js/zh-hant.js');
const S2T = [
    ['头发', '頭髮'], ['发现', '發現'], ['里面', '裡面'], ['以后', '以後'], ['皇后', '皇后'], ['干净', '乾淨'], ['干部', '幹部'],
    ['视频', '視頻'], ['线路', '線路'], ['庆余年', '慶餘年'], ['后宫·甄嬛传', '後宮·甄嬛傳'], ['鱿鱼游戏', '魷魚遊戲'],
    ['面条', '麵條'], ['台风', '颱風'], ['只有一只猫', '只有一隻貓'], ['联系', '聯繫'], ['制作', '製作'], ['准备', '準備'],
    ['放松', '放鬆'], ['冲突', '衝突'], ['斗争', '鬥爭'], ['历史', '歷史'], ['日历', '日曆'], ['乾隆', '乾隆'],
    ['偏好设置', '偏好設置'], ['继续观看', '繼續觀看'], ['下一集', '下一集'], ['弹幕', '彈幕'], ['暂无数据，请稍后再试', '暫無數據，請稍後再試'],
    ['防止透视干扰', '防止透視干擾'], ['着急', '著急'], ['E视界 第1集 1080P', 'E視界 第1集 1080P']
];
for (const [s, t] of S2T) ok(H.conv(s) === t, `${s} → ${t}`, H.conv(s));
ok(H.conv('Hello 123 :)') === 'Hello 123 :)', '没有汉字的原样');
ok(H.conv('') === '' && H.conv(null) === null, '空的 / 不是字符串的原样');
const ui = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').match(/[一-鿿，。、]+/g) || [];
let unstable = 0;
for (const s of ui) { const a = H.conv(s); if (H.conv(a) !== a) { if (unstable < 3) console.log('    换第二遍会变:', s, a, H.conv(a)); unstable++; } }
ok(ui.length > 10000 && unstable === 0, `网页里 ${ui.length} 段字换第二遍都不变(轮播复制的卡片、读出来再写回去的字不会越换越错)`, unstable);
const rt = fs.readFileSync(path.join(ROOT, 'public/libs/js/zh-hant.js'), 'utf8');
const ch = JSON.parse(rt.match(/var CH = (".*");/)[1]), ph = JSON.parse(rt.match(/var PH = (".*");/)[1]);
ok(ch.length > 4000 && ph.split('|').length > 5000, '转换表是生成好的(scripts/gen-zh-hant-data.mjs)', [ch.length, ph.split('|').length]);
ok(!/=>|\blet\b|\bconst\b|`/.test(rt.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), 'zh-hant.js 只用 ES5(老手机 / 电视 WebView)');
ok(/indexOf\('\{\{'\) >= 0\) return/.test(rt), 'Vue 还没编译的模板({{ }})不换');

console.log('② 繁 → 简(搜索)');
const { toHans } = require('../lib/title-fix/hans');
const T2S = [
    ['慶餘年', '庆余年'], ['慶餘年 第二季', '庆余年 第二季'], ['甄嬛傳', '甄嬛传'], ['魷魚遊戲', '鱿鱼游戏'], ['咒術迴戰', '咒术回战'],
    ['我們與惡的距離', '我们与恶的距离'], ['後宮·甄嬛傳', '后宫·甄嬛传'], ['華燈初上', '华灯初上'], ['你好，李煥英', '你好，李焕英'],
    ['顯著', '显著'], ['幹部', '干部'], ['哪吒之魔童鬧海', '哪吒之魔童闹海']
];
for (const [s, t] of T2S) ok(toHans(s) === t, `${s} → ${t}`, toHans(s));
for (const s of ['庆余年', '名著', '乾隆王朝', '活著', '繁花', 'Friends', '海贼王 第1000集', '']) ok(toHans(s) === s, `「${s}」不动`, toHans(s));

console.log('③ 接线');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const head = html.slice(0, html.indexOf('</head>'));
ok(/window\.dgZh = \{/.test(head) && /'donggua_zh'/.test(head), '<head> 里有 dgZh(Vue 挂载前就定好简繁)');
ok(/s\.src = 'libs\/js\/zh-hant\.js\?v=\d+'/.test(head), 'dgZh 按需插 zh-hant.js(带 ?v=)');
ok(/\/\^zh-\(tw\|hk\|mo\|hant\)\//.test(head), '没选过按浏览器语言:台湾 / 香港 / 澳门 / Hant 默认繁体');
ok(!/zh-hant\.js/.test(fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8')), '不进 SW 预缓存(简体用户不下载;繁体用户走网络优先 + 缓存兜底)');
ok(/@click="setZhMode\('hans'\)"/.test(html) && /@click="setZhMode\('hant'\)"/.test(html), '偏好设置有「简体 / 繁體」两个按钮');
ok(/setZhMode\(v\) \{ this\.zhMode = window\.dgZh \? window\.dgZh\.set\(v\)/.test(html), 'setZhMode 走 dgZh.set');
ok(/zhMode: \(window\.dgZh && window\.dgZh\.get\(\)\) \|\| 'hans'/.test(html), 'zhMode 初值读 dgZh');
ok(/addEventListener\('hans'/.test(html) && /const qs = \[this\.searchedKw, this\.searchHans,/.test(html), '搜索收 event: hans,排序按换过的简体词认');
ok(/this\.searchHans = '';\s*\n\s*this\._evtSource = new EventSource/.test(html.replace(/\r/g, '')), '每次搜索先清掉上次的 searchHans');
ok(/\/当前速度\|當前速度\/\.test\(item\.textContent\)/.test(html), '右键菜单「当前速度」繁体时也认得');
const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
ok(/const keyword = req\.query\.site_key \? rawKeyword : toHans\(rawKeyword\);/.test(srv), 'server.js:繁体词换成简体搜(指定站的不换)');
ok(/event: hans\\ndata:/.test(srv) && /if \(keyword !== rawKeyword && smartSearch && !lite(?: && !searchKeywords\.includes\(rawKeyword\))?\) searchKeywords\.push\(rawKeyword\);/.test(srv), 'server.js:发 event: hans,登录了原词也搜');
const vc = fs.readFileSync(path.join(ROOT, 'api/index.js'), 'utf8');
ok(/toHans\(rawKeyword\)/.test(vc) && /event: hans\\ndata:/.test(vc), 'api/index.js(Vercel)也换');

console.log(`\n${pass} 通过,${fail} 失败`);
process.exit(fail ? 1 : 0);
