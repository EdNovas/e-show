// 没登录每天免费看 N 分钟(开放访问)回归:node scripts/anon-daily-test.mjs
//  ① <dg-daily-core> 纯函数(网页 / 电视版逐字同一段):按天重置、只算画面往前走的时间、5 / 1 分钟提醒只一次、用完那一集能看完、多标签页存盘不互相覆盖
//  ② 服务器 /api/config 的 anon_daily_min(ANON_DAILY_MINUTES 解析;会员 / 没账号可登的站 = 0)
//  ③ 网页 / 电视版接线(静态)
//  ④ 网页的计时代码真的跑一遍:时间到了剩不到 30 分钟的看完、更多的停下来,登录 / 加时长 / 刷新后从那里接着放,加的时长到账后足足多看那么久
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
    eq(D.read(null, T0), { d: '2026-12-07', used: 0, grace: '', w5: 0, w1: 0, stop: '', at: null }, '没有记录 → 今天 0 秒');
    eq(D.read('{bad', T0).used, 0, '写坏了 → 0');
    const raw = JSON.stringify({ d: '2026-12-07', used: 1234.5, grace: 'A|1', w5: 1, w1: 0 });
    eq(D.read(raw, T0), { d: '2026-12-07', used: 1234.5, grace: 'A|1', w5: 1, w1: 0, stop: '', at: null }, '今天的记录原样读出(旧版没有 stop / at)');
    eq(D.read(JSON.stringify({ d: '2026-12-07', used: 1800, stop: 'M|*', at: { t: 1802.5, c: 1780, s: 'ry' } }), T0), { d: '2026-12-07', used: 1800, grace: '', w5: 0, w1: 0, stop: 'M|*', at: { t: 1802.5, c: 1780, s: 'ry' } }, '停在半路的那一集和位置也读得出');
    ok([1, 'x', {}, { t: 'x', c: 1 }, { t: -1, c: 1 }, { t: 5 }].every(p => D.read(JSON.stringify({ d: '2026-12-07', used: 9, at: p }), T0).at === null), '位置写坏了 → 当没有');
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
    eq(st.used, LIM, '…多看的那段不记');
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
    // 时间到时这一集还剩多少
    const over = (remain) => { const x = D.read(null, T0); return [D.add(x, 3700, LIM, 'M|*', remain), x.grace, D.canStart(x, LIM, 'M|*')]; };
    eq(over(1800), [['over'], 'M|*', true], '剩正好 30 分钟 → 可以看完');
    eq(over(1801), [['stop'], '', false], '剩得更多 → 停');
    eq([over(NaN), over(undefined), over(Infinity)], [[['over'], 'M|*', true], [['over'], 'M|*', true], [['over'], 'M|*', true]], '不知道剩多少 → 可以看完');
    st = D.read(null, T0); D.add(st, 3700, LIM, 'M|*', 5000);
    eq([D.add(st, 1, LIM, 'M|*', 4999), D.add(st, 1, LIM, 'M|*', 1700), st.used], [['stop'], ['over'], LIM], '停的那条每次都返回;其实剩不到 30 分钟(换线路刚接上)→ 改成可以看完');
    eq([D.add(st, 1, LIM, 'M|*', 2100), D.add(st, 1, LIM, 'M|*', 2101), D.add(st, 1, LIM, 'M|*', 9000)], [[], ['back'], ['back']], '可以看完的那一段:往回拖多给 5 分钟,再往前 → back');
    eq([D.add(st, 100, 7200, 'M|*', 1000), st.used, D.add(st, 100, 7200, 'M|*', 5000), st.used], [[], LIM, [], LIM + 100], '加了时长:那一段照旧不算,拖回前面看的照算');
    // 剩 5 分钟 / 1 分钟时要不要说「到时会暂停」
    st = D.read(null, T0); st.used = LIM - 300;
    eq([D.willStop(st, LIM, 'M|*', 2101), D.willStop(st, LIM, 'M|*', 2100), D.willStop(st, LIM, 'M|*', NaN)], [true, false, false], '剩 5 分钟:这一集还有 35 分钟以上才会被停');
    st.grace = 'M|*'; ok(!D.willStop(st, LIM, 'M|*', 9000), '已经准看完的 → 不说');
    // 从哪接着放
    st = D.read(null, T0); st.stop = 'M|*'; st.at = { t: 9, c: 9, s: '' };
    eq([D.spot(st, 'M|*'), D.spot(st, 'B|1'), D.spot(st, '')], [{ t: 9, c: 9, s: '' }, null, null], '位置只给那一集用');
    // commit:多标签页
    const other = JSON.stringify({ d: '2026-12-07', used: 1000, grace: '', w5: 0, w1: 0 });
    const mine = { d: '2026-12-07', used: 900, grace: '', w5: 1, w1: 0 };
    const c = D.commit(other, T0, 30, mine);
    eq([c.used, c.w5, c.w1], [1030, 1, 0], '存盘:别的标签页记到 1000 秒,自己新看 30 秒 → 1030,提醒标记取并集');
    eq(D.commit(other, new Date(2026, 11, 8, 0, 0, 5).getTime(), 30, mine).used, 0, '存盘时已经过了午夜:昨天的那点不算到今天');
    eq(D.commit(null, T0, 12, mine).used, 12, '本机没记录:从自己的 pending 开始');
    eq(D.commit(other, T0, -3, mine).used, 1000, 'pending 负数 → 不减');
    const both = (raw0, m) => { const x = D.commit(JSON.stringify(Object.assign({ d: '2026-12-07', used: 9 }, raw0)), T0, 0, Object.assign(D.read(null, T0), m)); return [x.grace, x.stop, x.at && x.at.t]; };
    const P = (t) => ({ t, c: t, s: '' });
    eq([both({ grace: 'A|1', at: P(5) }, { stop: 'M|*', at: P(7) }), both({ grace: 'A|1', at: P(5) }, {})], [['', 'M|*', 7], ['A|1', '', 5]], '存盘:哪一集、位置三样一起以自己的为准;自己没有就留着别的标签页的');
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
    eq([P(undefined), P(''), P('  '), P('90'), P('0'), P('off'), P('OFF'), P('abc'), P('-5'), P('99999'), P('30.4')], [30, 30, 30, 90, 0, 0, 0, 0, 0, 1440, 30], 'ANON_DAILY_MINUTES:默认 30(2026-12-21 从 60 改的;2026-12-08 试过 120 又改回),0 / off / 乱写 = 不限,封顶一天');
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
ok(/this\._stallResumeTake\(this\.currentUrl\);[\s\S]{0,900}?if \(this\.dgAnon\) \{[\s\S]{0,200}?const at = this\._dailySpot\(\);[\s\S]{0,260}?return;/.test(HTML) &&
    /this\._stallResumeTake\(url, true\);\n[^\n]*\n\s*if \(this\.dgAnon\) return this\._dailySpot\(true\);/.test(HTML) && /if \(this\.dgAnon\) this\._dailySpot\(\);/.test(HTML), '网页:新建 / 复用播放器两处,没登录的先看换线的位置,再看停在半路的那一集(放起来了才用掉)');
{
    // 弹窗:写明原因 + 两个办法(邀请朋友 / 注册送会员),登录缩成最下面一行
    const box = (/<div v-if="showDetail && daily\.blocked && daily\.ask && !\(daily\.left > 0\)" class="daily-mask"[\s\S]*?<\/teleport>/.exec(HTML) || [''])[0];
    ok(/<h2 class="daily-title" id="daily-title">今天的免费时间用完了<\/h2>/.test(box), '弹窗:最上面写明为什么停了');
    ok(/v-if="inviteCan"[\s\S]*:value="shareUrl"[\s\S]*@click="dailyCopy"/.test(box), '弹窗:邀请朋友 = 自己的链接 + 复制');
    ok(/href="https:\/\/domain\.ednovas\.me\/#\/register"[^>]*data-buy="daily"/.test(box) && /signupDays/.test(box), '弹窗:注册送会员,点了记成「免费时间用完」');
    ok((box.match(/@click="promptLogin"/g) || []).length === 2 && box.indexOf('已有账号？') > box.indexOf('daily-opts'), '弹窗:登录在两个办法下面');
    const S = (n, to) => { const i = HTML.indexOf(n); return HTML.slice(i, HTML.indexOf(to, i)); };
    ok(['                playEp(url) {', '                pickSourceManual(source) {'].every(f => /if \(this\.daily\.blocked && !this\.isTVMode\) this\._dailyAsk\(\);/.test(S(f, '\n                },'))), '用完以后点选集 / 点线路:弹窗再出来,不像点了没反应');
    ok(/daily\.blocked \? '先不登录' : '先不登录，继续看'/.test(HTML), '登录框:用完以后不写「继续看」');
    ok(/if \(this\.daily\.blocked\) o\.gate = 'daily';/.test(HTML) && /\bgate: 20\b/.test(SJ) && /s\(c\.gate\) === 'daily'/.test(read('public/admin.html')), '反馈里带上「免费时间用完」,服务器收、后台显示');
}
ok(/class="trial-bar daily-bar"/.test(HTML) && /class="dg-daily-left"/.test(HTML), '网页:播放页标题下面的倒计时条');

console.log('④ 网页的计时真的跑一遍:时间到了是看完还是停下来、从哪接着放、加的时长足足多看那么久');
{
    const T0 = new Date(2026, 11, 7, 10, 0, 0).getTime();
    const cut = (a, b) => { const i = HTML.indexOf(a), j = HTML.indexOf(b, i); if (i < 0 || j < 0) throw new Error('index.html 里找不到:' + (i < 0 ? a : b)); return HTML.slice(i, j); };
    const src = cut('                _dailyInit(min) {', '                // ========== 🎁 邀请加时长');
    const EPS = { one: [{ url: 'm1', name: '正片' }], two: [{ url: 'u1', name: '第1集' }, { url: 'u2', name: '第2集' }] };
    const mk = (kind, mins, saved) => {
        const store = saved ? { [D.KEY]: JSON.stringify(saved) } : {}, clock = { t: T0 }, urls = [];
        const video = { currentTime: 0, duration: mins * 60, paused: false, ended: false, readyState: 4, playbackRate: 1, currentSrc: 'blob:1' };
        const dp = { video, pause() { video.paused = true; }, play() { video.paused = false; }, seek(t) { video.currentTime = t; } };
        const env = { DgDaily: D, dp, setInterval: () => 1, Date: { now: () => clock.t }, window: { addEventListener() { } }, document: { hidden: false, addEventListener() { }, querySelectorAll: () => [] },
            history: { state: null, replaceState: (a, b, u) => urls.push(decodeURIComponent(u)) }, localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } } };
        // 打开一次页面(同一台设备:本机记录留着;新页面里播放器还没有片子)
        const open = (min) => {
            const vm = Object.assign(new Function(...Object.keys(env), 'return {\n' + src + '\n};')(...Object.values(env)), { daily: { on: false }, tips: [], login: 0, plays: [], showDetail: true, currentGroup: { name: 'A剧' }, episodeList: EPS[kind], currentUrl: '', _invLeft: 0,
                _inviteTick() { }, _dailyTip(k, g, soon) { this.tips.push(k + (soon ? '!' : '')); }, _dgNeedLogin() { this.login++; return true; }, isTVMode: false, dgNlClose() { }, $refs: {}, $nextTick() { }, _posNow: (t) => ({ t, c: t, s: 'x' }), _posToPlay: (p) => p.t,
                play(url) { this.plays.push(url); if (this._dailyGate(url)) return; this.currentUrl = url; video.currentTime = 0; video.paused = false; video.ended = false; video.currentSrc = 'blob:' + url + this.plays.length; this._dailyTick(); const at = this._dailySpot(); if (at != null) dp.seek(at); } });
            video.currentTime = 0; video.paused = true;
            vm._dailyInit(min);
            return vm;
        };
        const watch = (vm, min) => { for (let i = 0; i < Math.round(min * 60); i++) { clock.t += 1000; if (!video.paused && video.currentTime < video.duration) video.currentTime += 1; vm._dailyTick(); } vm._dailySave(); };
        return { open, watch, video, dp, urls, left: (vm) => Math.round(D.left(vm._dailySt, vm._dailyLim) / 60 * 10) / 10, saved: () => JSON.parse(store[D.KEY]), at: () => Math.round(video.currentTime / 60 * 10) / 10 };
    };
    // 50 分钟的一集:时间到时还剩 20 分钟 → 看完,那一段不算时长
    let S = mk('two', 50), vm = S.open(30);
    vm.play('u1'); S.watch(vm, 45);
    eq([vm.tips, S.left(vm), vm.daily.over, vm.daily.tail, vm.daily.blocked, S.video.paused], [['w5', 'w1', 'over'], 0, true, true, false, false], '时间到时这一集还剩 20 分钟:提示一次「剩下的可以看完」,不打断');
    ok(S.saved().used === 1800, '…本机只记 30 分钟', S.saved());
    eq(S.left(S.open(90)), 60, '…关了页面以后才到账:再打开还剩 60 分钟');
    S.video.currentTime = 45 * 60; S.video.paused = false; vm._dailyTick();
    vm._dailySetLimit(90);
    eq([S.left(vm), vm.daily.over], [60, false], '…页面开着时到账:当场还剩 60 分钟');
    S.watch(vm, 4);
    eq([S.left(vm), S.at()], [60, 49], '…到账以后把这一集剩下的看完:照旧不算时长');
    S.video.ended = true; ok(vm._dailyEnded() === false && S.saved().grace === '', '…放完了:还有时间,不拦下一集');
    vm.play('u2'); S.watch(vm, 5);
    eq(S.left(vm), 55, '…下一集开始接着倒数');
    // 时间到、下一集
    S = mk('two', 50); vm = S.open(30); vm.play('u1'); S.watch(vm, 49);
    S.video.ended = true; ok(vm._dailyEnded() === true, '看完了那一集:今天到头了');
    vm.play('u2');
    ok(vm.daily.blocked && !vm.daily.mid && S.urls.pop() === '/?play=A剧&ep=第2集', '…下一集:拦下,登录后从头放', S.urls);
    // 2 小时的电影:时间到时还剩 90 分钟 → 当场停
    S = mk('one', 120); vm = S.open(30);
    vm.play('m1'); S.watch(vm, 40);
    eq([vm.tips, vm.daily.blocked, vm.daily.mid, S.video.paused, vm.daily.ask, vm.login], [['w5!', 'w1!'], true, true, true, true, 0], '电影时间到时还剩 90 分钟:提前说「到时会暂停」,到了就停、盖小卡片、出弹窗(不是登录框)');
    ok(S.video.currentTime >= 1800 && S.video.currentTime <= 1804, '…停在 30 分钟处(3 秒内)', S.video.currentTime);
    const url = S.urls[S.urls.length - 1], t = +(/&t=(\d+)$/.exec(url) || [])[1];
    ok(/^\/\?play=A剧&t=/.test(url) && t >= 1800 && t <= 1804, '…地址栏带着停下的秒数(登录后刷新从那里接着放)', url);
    S.video.paused = false; S.watch(vm, 0.1);
    ok(S.video.paused && S.video.currentTime < 1810, '…盖着卡片又被播起来:按住');
    vm.daily.ask = false; vm.play('m1');
    ok(vm.daily.blocked && !vm.daily.ask, '…关了弹窗以后自动选线又调了一次 play:弹窗不再冒出来');
    vm.showRequestModal = true; vm.dailyOpen();
    ok(vm.daily.ask && !vm.showRequestModal, '…点小卡片上的「接着看」/ 反馈里的「怎么接着看」:弹窗再打开');
    vm._dailySetLimit(90);
    ok(vm.daily.blocked && S.left(vm) === 60, '…盖着卡片时到账:还剩 60 分钟,等人点', S.left(vm));
    const n = vm.plays.length; vm.dailyResume(); S.watch(vm, 5);
    ok(vm.plays.length === n && !vm.daily.blocked && Math.abs(S.at() - 35.1) < 0.1 && S.left(vm) === 55 && S.saved().stop === '', '…点「接着看」:就地接着放,接着倒数', [S.at(), S.left(vm), S.saved()]);
    vm.tips.length = 0; S.watch(vm, 60);
    eq([vm.tips, vm.daily.blocked, S.left(vm)], [['w5', 'w1', 'over'], false, 0], '…又看了 55 分钟,这回剩不到 30 分钟:可以看完');
    // 停下以后刷新页面
    S = mk('one', 120); vm = S.open(30); vm.play('m1'); S.watch(vm, 31);
    vm = S.open(30); vm.play('m1');
    ok(vm.daily.blocked && vm.daily.mid && /&t=180\d$/.test(S.urls[S.urls.length - 1]), '停下以后刷新:还是停着的,位置没丢', S.urls);
    vm._dailySetLimit(90); vm.dailyResume();
    ok(vm.plays.length === 2 && Math.abs(S.at() - 30) < 0.1, '…加了时长再点「接着看」:重新打开,从停下的地方放', [vm.plays, S.at()]);
    // TV 模式:遥控器复制不了链接,照旧直接出登录框(扫码)
    S = mk('one', 120); vm = S.open(30); vm.isTVMode = true; vm.play('m1'); S.watch(vm, 31);
    eq([vm.daily.blocked, vm.daily.ask, vm.login], [true, false, 1], 'TV 模式:出登录框,不出弹窗');
    // 可以看完的那一段:小幅倒回去没事,拖回前面 / 重开从头放 → 回到刚才的地方
    S = mk('one', 55); vm = S.open(30); vm.play('m1'); S.watch(vm, 32);
    vm.tips.length = 0; S.video.currentTime -= 270; S.watch(vm, 0.5);
    ok(!vm.tips.length && S.at() < 29, '可以看完的那一段往回拖 4 分半:照放', [vm.tips, S.at()]);
    S.video.currentTime = 0; vm._dailyTick(); S.watch(vm, 0.03);
    ok(S.video.currentTime < 5 && !vm.tips.length, '…从 0 秒放了 2 秒:先不动(换线路刚接上时会这样)', S.video.currentTime);
    S.watch(vm, 0.05);
    ok(vm.tips[0] === 'back' && !vm.daily.blocked && Math.abs(S.at() - 28) < 0.2, '…连着 3 秒都在前面:跳回刚才的地方,不拦', [vm.tips, S.at()]);
    S.watch(vm, 5); vm = S.open(30); vm.play('m1');
    ok(!vm.daily.blocked && Math.abs(S.at() - 33) < 0.2, '…刷新后重开:从刚才的地方接着放', S.at());
    // 不知道时长:照旧可以看完
    S = mk('one', NaN); vm = S.open(30); vm.play('m1'); S.video.duration = NaN; for (let i = 0; i < 1900; i++) { S.video.currentTime += 1; S.watch(vm, 1 / 60); }
    ok(!vm.daily.blocked && vm.tips.includes('over'), '不知道这一集多长:可以看完', vm.tips);
    // 没用完时到账 / 旧记录
    S = mk('two', 50); vm = S.open(30); vm.play('u1');
    S.watch(vm, 10); vm._dailySetLimit(90);
    ok(Math.abs(S.left(vm) - 80) < 0.2, '没用完时到账:剩的 20 分钟 + 1 小时', S.left(vm));
    S = mk('two', 50, { d: D.day(T0), used: 5400, grace: '', w5: 1, w1: 1 }); vm = S.open(30);
    ok(S.left(vm) === 0 && S.saved().used === 1800, '以前记了 90 分钟(旧版会一直往上记):打开时按用完 30 分钟算', S.saved());
    vm._dailySetLimit(90);
    eq(S.left(vm), 60, '…到账后照样还剩 60 分钟');
    S = mk('one', 120, { d: D.day(T0), used: 1800, grace: D.epKey('A剧', '', true), w5: 1, w1: 1 }); vm = S.open(30); vm.play('m1'); S.watch(vm, 0.1);
    ok(vm.daily.blocked, '旧版准看完的电影(没记位置)还剩 2 小时:停', S.saved());
}
const TVP = read('public/tv/player.js');
ok(/var ev = DgDaily\.add\(dSt, sec, dLim, k, remain\);\n\s*dPend \+= dSt\.used - u0;/.test(TVP) && /if \(dSt\.used > dLim\) \{[^\n]*\n\s*dSt\.used = dLim;/.test(TVP), '电视版:多看的不记,旧记录按上限算');
ok(/function gotoEp\(i, at\) \{\n[^\n]*\n\s*if \(dGate\(i, at\)\) return true;/.test(TVP), '电视版:换集先问 dGate');
ok(/if \(dGate\(epIdx, params\.at \|\| 0\)\)[^\n]*\n\s*else start\(params\.at \|\| dSpot\(epIdx\), params\.ads\);/.test(TVP), '电视版:打开播放页先问 dGate');
ok(/save\(true\); if \(dEnded\(\)\) return; askNext\(\);/.test(TVP), '电视版:一集放完用完了 → 不出「即将播放」');
ok(/<div class="ply-daily"><\/div>/.test(TVP), '电视版:信息栏里的剩余时间');

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
