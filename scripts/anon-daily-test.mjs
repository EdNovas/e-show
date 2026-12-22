// 没登录每天免费看 N 分钟(开放访问)回归:node scripts/anon-daily-test.mjs
//  ① <dg-daily-core> 纯函数(网页 / 电视版逐字同一段):按天重置、只算画面往前走的时间、5 / 1 分钟提醒只一次、用完那一集能看完、多标签页存盘不互相覆盖
//  ② 服务器 /api/config 的 anon_daily_min(ANON_DAILY_MINUTES 解析;会员 / 没账号可登的站 = 0)
//  ③ 网页 / 电视版接线(静态)
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; } else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  ->  ' + JSON.stringify(extra) : '')); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b });
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r/g, '');

const HTML = read('public/index.html');
const TVDIR = path.join(ROOT, 'public/tv');
const tvFiles = fs.readdirSync(TVDIR).filter(f => f.endsWith('.js'));
const CORE_RE = /\/\/ <dg-daily-core>\n([\s\S]*?)\/\/ <\/dg-daily-core>/;
const strip = (s) => s.split('\n').map(l => l.trim()).join('\n');

console.log('① <dg-daily-core> 纯函数');
const webCore = CORE_RE.exec(HTML);
ok(!!webCore, '网页 index.html 里找得到 <dg-daily-core>');
const tvHit = tvFiles.map(f => ({ f, m: CORE_RE.exec(read('public/tv/' + f)) })).filter(x => x.m);
ok(tvHit.length === 1, '电视版正好一个文件里有 <dg-daily-core>', tvHit.map(x => x.f));
if (webCore && tvHit[0]) ok(strip(webCore[1]) === strip(tvHit[0].m[1]), '网页和电视版逐字一样(只差缩进)');
const D = webCore ? new Function(webCore[1] + '\nreturn DgDaily;')() : null;
if (D) {
    const T0 = new Date(2026, 11, 7, 20, 0, 0).getTime();
    const LIM = 3600;
    // read / 按天
    eq(D.read(null, T0), { d: '2026-12-07', used: 0, grace: '', w5: 0, w1: 0 }, '没有记录 → 今天 0 秒');
    eq(D.read('{bad', T0).used, 0, '写坏了 → 0');
    const raw = JSON.stringify({ d: '2026-12-07', used: 1234.5, grace: 'A|1', w5: 1, w1: 0 });
    eq(D.read(raw, T0), { d: '2026-12-07', used: 1234.5, grace: 'A|1', w5: 1, w1: 0 }, '今天的记录原样读出');
    eq(D.read(raw, new Date(2026, 11, 8, 0, 0, 1).getTime()).used, 0, '过了本地午夜 → 新的一天从 0 开始');
    eq(D.read(JSON.stringify({ d: '2026-12-07', used: -5 }), T0).used, 0, '负数 → 0');
    eq(D.read(JSON.stringify({ d: '2026-12-07', used: 'x' }), T0).used, 0, '不是数字 → 0');
    // step
    eq(D.step(1, 1000, 1), 1, '正常播放 1 秒 → 1 秒');
    eq(D.step(0, 1000, 1), 0, '暂停 / 缓冲(画面没动)→ 0');
    eq(D.step(-30, 1000, 1), 0, '往回拖 → 0');
    eq(D.step(300, 1000, 1), 1.2, '一下往前跳 300 秒(拖进度条)→ 最多算 1.2 秒');
    eq(D.step(2, 1000, 2), 2, '2 倍速 1 秒画面走 2 秒 → 2 秒');
    eq(D.step(500, 600000, 1), 70.2, '后台标签页 10 分钟才跑一拍 → 最多按 70 秒算');
    eq(D.step(1, 0, 1), 0, '流逝 0 毫秒 → 0');
    // add:提醒
    let st = D.read(null, T0);
    eq(D.add(st, 3000, LIM, 'A|1'), [], '50 分钟:没提醒');
    eq(D.add(st, 300, LIM, 'A|1'), ['w5'], '跨过剩 5 分钟 → w5');
    eq(D.add(st, 10, LIM, 'A|1'), [], 'w5 只提醒一次');
    eq(D.add(st, 240, LIM, 'A|1'), ['w1'], '跨过剩 1 分钟 → w1');
    ok(D.canStart(st, LIM, 'B|1'), '还剩一点 → 别的集照样能开播');
    eq(D.add(st, 60, LIM, 'A|1'), ['over'], '用完 → over');
    eq(st.grace, 'A|1', '用完时在看的那一集记成 grace');
    eq(D.add(st, 600, LIM, 'A|1'), [], '用完之后接着看这一集 → 不再出提醒');
    ok(D.canStart(st, LIM, 'A|1'), '同一集(重开 / 换线路 / 刷新)→ 能接着看完');
    ok(!D.canStart(st, LIM, 'A|2'), '下一集 → 要登录');
    ok(!D.canStart(st, LIM, 'B|1'), '别的剧 → 要登录');
    ok(D.canStart(st, 0, 'B|1'), '没限(0)→ 都能看');
    eq(D.left(st, LIM), 0, '用完 → 剩 0');
    // 一下跨过好几档:只出最后一档
    st = D.read(null, T0);
    eq(D.add(st, 3590, LIM, 'C|1'), ['w1'], '一下跨过剩 5 分钟和剩 1 分钟 → 只出 w1');
    st = D.read(null, T0);
    eq(D.add(st, 3700, LIM, 'C|1'), ['over'], '一下用完 → 只出 over');
    // 很短的上限:不出没意义的提醒
    st = D.read(null, T0);
    eq(D.add(st, 290, 300, 'C|1'), ['w1'], '上限 5 分钟:不出 w5,剩 1 分钟照出 w1');
    st = D.read(null, T0);
    eq(D.add(st, 100, 120, 'C|1'), [], '上限 2 分钟:两档提醒都不出');
    // commit:多标签页
    const other = JSON.stringify({ d: '2026-12-07', used: 1000, grace: '', w5: 0, w1: 0 });
    const mine = { d: '2026-12-07', used: 900, grace: '', w5: 1, w1: 0 };
    const c = D.commit(other, T0, 30, mine);
    eq([c.used, c.w5, c.w1], [1030, 1, 0], '存盘:别的标签页记到 1000 秒,自己新看 30 秒 → 1030,提醒标记取并集');
    eq(D.commit(other, new Date(2026, 11, 8, 0, 0, 5).getTime(), 30, mine).used, 0, '存盘时已经过了午夜:昨天的那点不算到今天');
    eq(D.commit(null, T0, 12, mine).used, 12, '本机没记录:从自己的 pending 开始');
    eq(D.commit(other, T0, -3, mine).used, 1000, 'pending 负数 → 不减');
    // 文案
    eq(D.fmtLeft(3600), '1 小时', '60 分钟 → 1 小时');
    eq(D.fmtLeft(5400), '1 小时 30 分钟', '90 分钟');
    eq(D.fmtLeft(299), '5 分钟', '4 分 59 秒 → 5 分钟(向上取整)');
    eq(D.fmtLeft(0), '0 分钟', '0');
    eq([D.clock(2533), D.clock(3600), D.clock(5399.2), D.clock(0.4), D.clock(-3)], ['42:13', '60:00', '90:00', '0:01', '0:00'], '倒计时 42:13(分钟可以过 60,不足 1 秒按 1 秒)');
    // epKey:网页和电视版、换线路后集名写法不同也认成同一集
    const K = (n, single) => D.epKey(' 庆余年 第二季 ', n, single);
    ok(K('第05集') === K('第5集') && K('5') === K('05') && K('EP5') === K('第5集'), '第05集 / 第5集 / 05 / EP5 是同一集', [K('第05集'), K('05'), K('EP5')]);
    ok(K('第5集') !== K('第6集'), '第5集 ≠ 第6集');
    ok(K('第5集上') !== K('第5集下') && K('第5集上') !== K('第5集'), '上 / 下 / 正片分开');
    ok(K('20261205期') === K('2026-12-05'), '日期式按日期');
    eq(K('正片', true), '庆余年 第二季|*', '只有一集的(电影)按剧算,集名不管');
    ok(K('HD中字', true) === K('正片', true), '电影换线路集名不同 → 同一部');
    ok(D.epKey('A', '第1集') !== D.epKey('B', '第1集'), '别的剧同一集号 → 不一样');
    ok(K('花絮') !== K('预告'), '没集号的按原名');
    const webMatch = /_epMatchKey\(name\) \{\n([\s\S]*?)\n                \},/.exec(HTML);
    ok(!!webMatch, '网页 _epMatchKey 还在(epKey 照它的规则写)');
    if (webMatch) {
        const M = new Function('name', webMatch[1]);
        const names = ['第05集', '第5集上', 'EP12', '12', '2026-12-05', '20261205期', '第3期加更', '花絮', '大结局'];
        const same = (fa, fb) => names.every(a => names.every(b => (fa(a) === fa(b)) === (fb(a) === fb(b))));
        ok(same(M, n => K(n)), '分不分得开同一集:和网页 _epMatchKey 一致');
    }
}

console.log('② 服务器 anon_daily_min');
const SJ = read('server.js');
const parse = /const ANON_DAILY_MIN = \(\(\) => \{[\s\S]*?\n\}\)\(\);/.exec(SJ);
ok(!!parse, 'server.js 有 ANON_DAILY_MIN');
if (parse) {
    const P = (v) => { const env = v === undefined ? {} : { ANON_DAILY_MINUTES: v }; return new Function('process', parse[0] + '\nreturn ANON_DAILY_MIN;')({ env }); };
    eq([P(undefined), P(''), P('  '), P('90'), P('0'), P('off'), P('OFF'), P('abc'), P('-5'), P('99999'), P('30.4')], [60, 60, 60, 90, 0, 0, 0, 0, 0, 1440, 30], 'ANON_DAILY_MINUTES:默认 60(2026-12-08 试过 120 又改回),0 / off / 乱写 = 不限,封顶一天');
}
ok(/anon_daily_min: member \? 0 : inv \? inv\.min : ANON_DAILY_MIN,/.test(SJ), '/api/config:会员(含没账号可登的站)= 0,其余 = ANON_DAILY_MIN(有邀请加时的加上,见 invite-test)');

console.log('③ 接线(静态)');
ok(/anon_daily_min/.test(HTML), '网页读 /api/config 的 anon_daily_min');
ok(tvFiles.some(f => /anon_daily_min/.test(read('public/tv/' + f))), '电视版读 anon_daily_min');
ok(/this\._dailyInit\(this\.dgAnon \? \+config\.anon_daily_min \|\| 0 : 0\);/.test(HTML), '网页:只有开放访问没登录的才开计时');
ok(/this\._libWaitTok = \(this\._libWaitTok \|\| 0\) \+ 1;[^\n]*\n[^\n]*\n\s*if \(this\.daily\.on && this\._dailyGate\(url\)\) return;/.test(HTML), '网页:play() 一开头(库到齐以后)就拦');
ok(/if \(this\.dgAnon && !this\._dailyEnded\(\)\) this\._dgNeedLogin\('ended'\);/.test(HTML), '网页:看完一集时用完了 → 盖登录卡,不出「看完一集」那条');
ok((HTML.match(/if \(window\.dgOpenAccess === true\) \{ dgReloadAfterLogin\(\); return/g) || []).length === 3, '网页:三处登录成功刷新前都记下位置(?play=&ep=&t=)');
ok(/daily: '[^']+'/.test(HTML), '网页:登录提示有 daily 这一条');
ok(/class="trial-bar daily-bar"/.test(HTML) && /class="dg-daily-left"/.test(HTML), '网页:播放页标题下面的倒计时条');
const TVP = read('public/tv/player.js');
ok(/function gotoEp\(i, at\) \{\n[^\n]*\n\s*if \(dGate\(i, at\)\) return true;/.test(TVP), '电视版:换集先问 dGate');
ok(/if \(dGate\(epIdx, params\.at \|\| 0\)\)[^\n]*\n\s*else start\(params\.at \|\| 0, params\.ads\);/.test(TVP), '电视版:打开播放页先问 dGate');
ok(/save\(true\); if \(dEnded\(\)\) return; askNext\(\);/.test(TVP), '电视版:一集放完用完了 → 不出「即将播放」');
ok(/<div class="ply-daily"><\/div>/.test(TVP), '电视版:信息栏里的剩余时间');

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
