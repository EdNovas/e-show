#!/usr/bin/env node
// 🎁 邀请加时长回归(离线、零网络):node scripts/invite-test.mjs
//  ① lib/invite + 真的 lib/visitor-log(内存 sqlite + 假时钟):朋友第一次来、看满 5 分钟 → 两边都加;老访客 / 自己的链接 / 没登记的码不算;
//     会员的分享码只给朋友加;叠加最多 3 份、到期自己没;一台设备一个邀请码
//  ② 网页那几个方法(从 public/index.html 取出来直接跑):到账当场换上限、提示只出一次、什么时候去问服务器
//  ③ 接线(静态):只有没登录的才带邀请码;奖励的字不进分享文案 / 落地页
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { createInvite, parseMinutes, codeOf } = require(path.join(ROOT, 'lib/invite'));
const { createVisitorLog } = require(path.join(ROOT, 'lib/visitor-log'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 500))); } };
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), msg, { got: a, want: b });
const HOUR = 3600e3, DAY = 24 * HOUR;
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const id = (s) => (s + '0000000000000000').slice(0, 16);

console.log('① 服务器:朋友看满 5 分钟,两边加时长');
{
    eq([undefined, '', '30', '0', 'off', 'abc', '-3', '9999'].map(parseMinutes), [60, 60, 30, 0, 0, 0, 0, 360], 'INVITE_BONUS_MINUTES:默认 60,0 / off / 看不懂 = 不开,最多 360');
    eq(['/?play=%E5%89%A7&s=AbCd123456', '/?s=AbCd12&x=1', '/?play=x&_spa=1&s=AbCd1234', '/?play=x&ss=AbCd1234', '/?s=ab', '/', null].map(codeOf), ['AbCd123456', 'AbCd12', 'AbCd1234', '', '', '', ''], '落地页里取邀请码');
    const T0 = Date.parse('2026-12-21T20:00:00+08:00');
    const mk = (o = {}) => {
        const d = new Database(':memory:'), c = { t: T0 };
        d.exec('CREATE TABLE share_links (code TEXT PRIMARY KEY)');
        const I = createInvite(Object.assign({ db: () => d, now: () => c.t, memberCode: (code) => !!d.prepare('SELECT 1 FROM share_links WHERE code = ?').get(code) }, o));
        const V = createVisitorLog({ db: () => d, now: () => c.t, loginOf: () => null, opts: { cacheMs: 0 }, onRow: I.onVisit });
        // 一次访问:sec = 这次一共真看了几秒(快照是整份的,重发一份大的就行)
        const visit = (vid, sid, land, sec) => V.record({ ip: '203.0.113.9', key: vid, ua: UA, host: 'e.show' }, JSON.stringify({ v: 1, sid: id(sid), vid: id(vid), src: 'spa', t0: c.t, land, pg: 1, ms: 1000, pl: sec ? [['剧', '第1集', sec, 0]] : [] }));
        return { d, c, I, V, visit, info: (v) => I.info(id(v)), after: (ms) => { c.t += ms; } };
    };
    const S = mk();
    S.visit('amy', 'a1', '/', 0);
    S.I.claim(id('amy'), 'AmyCode123', false);
    let a = S.info('amy');
    ok(a.code === 'AmyCode123' && a.bonus === 0 && !a.shared && a.per === 60 && a.days === 7 && a.need === 5, '登记了邀请码,还没加', a);
    S.I.claim(id('amy'), 'AmyCode123', true);
    ok(S.info('amy').shared === true, '分享过一次');
    S.visit('bob', 'b1', '/?play=%E5%89%A7&s=AmyCode123', 0);
    let b = S.info('bob');
    ok(b.mine === 'wait' && b.left === 300 && b.bonus === 0 && S.info('amy').wait === 1, '朋友第一次来:记上了,还没加', [b, S.info('amy')]);
    S.after(299e3); S.visit('bob', 'b1', '/?play=%E5%89%A7&s=AmyCode123', 298);
    ok(S.info('bob').mine === 'wait' && S.info('bob').left === 2, '差 2 秒:还没加', S.info('bob'));
    S.after(5e3); S.visit('bob', 'b1', '/?play=%E5%89%A7&s=AmyCode123', 301);
    a = S.info('amy'); b = S.info('bob');
    ok(b.mine === 'ok' && b.bonus === 60 && a.bonus === 60 && a.done === 1 && a.wait === 0, '看满 5 分钟:两边每天都多 60 分钟', [a, b]);
    ok(a.until === Date.parse('2026-12-29T00:00:00+08:00') && b.until === a.until, '今天剩下的时间 + 之后 7 整天(北京时间)', new Date(a.until).toISOString());
    S.after(60e3); S.visit('bob', 'b1', '/?play=%E5%89%A7&s=AmyCode123', 3000);
    ok(S.info('amy').done === 1 && S.info('amy').bonus === 60, '朋友接着看:只算一次');
    S.c.t = a.until - 1;
    ok(S.info('amy').bonus === 60, '最后一天还在');
    S.c.t = a.until;
    ok(S.info('amy').bonus === 0 && S.info('amy').until === 0 && S.info('bob').bonus === 0 && S.info('amy').done === 1, '第 8 天零点:没了,带来过几位还记着');

    // 分几次看也算;先点开首页、过一会儿才点朋友的链接也算第一次来
    const M = mk();
    M.I.claim(id('amy'), 'AmyCode123');
    M.visit('cat', 'c1', '/', 0); M.after(HOUR); M.visit('cat', 'c2', '/?play=x&s=AmyCode123', 100); M.after(DAY); M.visit('cat', 'c3', '/', 0); M.after(HOUR); M.visit('cat', 'c3', '/', 190);
    ok(M.info('cat').mine === 'wait', '两次一共 290 秒:还差一点', M.info('cat'));
    M.visit('cat', 'c3', '/', 200);
    ok(M.info('cat').mine === 'ok' && M.info('amy').done === 1, '第二天接着看,加起来满 5 分钟也算');
    // 不算的
    M.visit('old', 'o1', '/', 0); M.after(2 * DAY); M.visit('old', 'o2', '/?play=x&s=AmyCode123', 290); M.after(1000e3); M.visit('old', 'o2', '/?play=x&s=AmyCode123', 900);
    ok(M.info('old').mine === '' && M.info('amy').done === 1, '两天前就来过的老访客:不算');
    M.visit('amy', 'a9', '/?play=x&s=AmyCode123', 290);
    ok(M.info('amy').mine === '', '自己点自己的链接:不算');
    M.visit('dan', 'd1', '/?play=x&s=NoSuchCode', 290); M.after(1000e3); M.visit('dan', 'd1', '/?play=x&s=NoSuchCode', 900);
    ok(M.info('dan').mine === '' && M.info('dan').bonus === 0, '没登记过的码:不算');
    // 会员的分享码
    M.d.prepare('INSERT INTO share_links VALUES (?)').run('MemberCd01');
    M.visit('eve', 'e1', '/?play=x&s=MemberCd01', 290); M.after(1000e3); M.visit('eve', 'e1', '/?play=x&s=MemberCd01', 900);
    ok(M.info('eve').bonus === 60 && M.info('eve').mine === 'ok', '会员分享带来的朋友:朋友照样加');
    M.I.claim(id('fay'), 'MemberCd01');
    ok(M.info('fay').code === '', '会员的分享码不能登记成自己的邀请码');
    eq(M.I.stats().all, { opened: 1, shared: 0, friends: 2, done: 2, member: 1 }, '后台的数');

    // 叠加
    const K = mk();
    K.I.claim(id('amy'), 'AmyCode123');
    for (let i = 1; i <= 5; i++) { K.visit('k' + i, 's' + i, '/?s=AmyCode123', 290); K.after(1000e3); K.visit('k' + i, 's' + i, '/?s=AmyCode123', 700); K.after(DAY - 1000e3); }
    a = K.info('amy');
    ok(a.done === 5 && a.bonus === 180, '5 位朋友:最多同时算 3 份', a);
    ok(a.until === Date.parse('2026-12-31T00:00:00+08:00'), '「每天多 3 小时」到第 3 位(从晚往早数)那份到期为止', new Date(a.until).toISOString());
    K.c.t = a.until;
    ok(K.info('amy').bonus === 120, '到了那天少一份');

    // 邀请码
    const C = mk();
    C.I.claim(id('amy'), 'AmyCode123'); C.I.claim(id('amy'), 'OtherCode1'); C.I.claim(id('bob'), 'AmyCode123');
    ok(C.info('amy').code === 'AmyCode123' && C.info('bob').code === '', '一台设备一个,后来的不换;别人占了的登记不上');
    C.I.claim(['x'], 'AAAAAA'); C.I.claim(id('zed'), "a' OR 1=1"); C.I.claim(undefined, undefined);
    ok(C.I.stats().all.opened === 1 && C.I.info('short') === null && C.I.info({}) === null, '乱填的不收');
    // 关着
    const off = mk({ minutes: '0' });
    off.I.claim(id('amy'), 'AmyCode123'); off.visit('bob', 'b1', '/?s=AmyCode123', 200);
    ok(off.I.info(id('amy')) === null && off.d.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'invite%'").get().n === 0, 'INVITE_BONUS_MINUTES=0:什么都不做,连表都不建');
    const none = createInvite({ db: () => null });
    none.onVisit({ vid: id('a'), land: '/?s=AmyCode123', started: 0 }); none.claim(id('a'), 'AmyCode123');
    ok(none.info(id('a')) === null && none.stats().all.opened === 0, '没有 sqlite:没开');
    // 走索引,不扫表
    const plan = (sql, n) => S.d.prepare('EXPLAIN QUERY PLAN ' + sql).all(...Array(n).fill('x')).map(r => r.detail).join(' / ');
    const plans = [plan('SELECT 1 FROM visitor_sessions WHERE vid = ? AND started < ? LIMIT 1', 2), plan('SELECT SUM(watch) AS s FROM visitor_sessions WHERE vid = ?', 1), plan('SELECT COUNT(done_at) AS done, COUNT(*) AS n FROM invite_friends WHERE inviter = ?', 1),
        plan('SELECT done_at FROM invite_friends WHERE inviter = ? AND done_at >= ? ORDER BY done_at DESC LIMIT 3', 2)];
    ok(plans.every(p => /SEARCH/.test(p) && !/SCAN/.test(p)), '每份快照要查的都走索引', plans);
}

console.log('② 网页:到账、提示、什么时候问');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/\r/g, '');
const cut = (a, b) => { const i = HTML.indexOf(a), j = HTML.indexOf(b, i); if (i < 0 || j < 0) throw new Error('index.html 里找不到:' + (i < 0 ? a : b)); return HTML.slice(i, j); };
{
    const core = /\/\/ <dg-daily-core>\n([\s\S]*?)\/\/ <\/dg-daily-core>/.exec(HTML)[1];
    const DgDaily = new Function(core + '\nreturn DgDaily;')();
    const src = cut('                _dailySetLimit(min) {', '                // 播放器里的提示条') + cut('                dailyResume() {', '                // 🐢 线路区「播放卡顿？」提示的「登录」');
    const mk = (over = {}) => {
        const store = Object.assign({ donggua_vid: 'amy0000000000000' }, over.store), log = { posts: [], tips: [], plays: [], flush: 0 }, clock = { t: Date.parse('2026-12-21T20:00:00+08:00') };
        const box = (o) => ({ getItem: (k) => (k in o ? o[k] : null), setItem: (k, v) => { o[k] = String(v); }, removeItem: (k) => { delete o[k]; } });
        const doc = { hidden: false };
        const env = { DgDaily, localStorage: box(store), sessionStorage: box(over.session || {}), document: doc, window: { dgVisit: { flush: () => log.flush++ } }, Date: Object.assign(function () { }, { now: () => clock.t }),
            fetch: (u, o) => { log.posts.push([u, JSON.parse(o.body)]); return Promise.resolve({ ok: true, json: () => Promise.resolve({ invite: null }) }); }, setTimeout: (f, ms) => { log.later = [f, ms]; return 1; } };
        const m = new Function(...Object.keys(env), 'return {\n' + src + '\n};')(...Object.values(env));
        const vm = Object.assign(m, { daily: { on: true, limit: 3600, left: 0, warn: true, over: true, blocked: false }, invite: { on: false }, inviteGain: '1 小时', showDetail: true, _dailyLim: 3600, _dailySt: { d: DgDaily.day(clock.t), used: 3600, grace: 'x|1', w5: 1, w1: 1 }, currentUrl: 'u1',
            _shareNewCode: () => 'NewCode123', _dailySave() { }, _dailyShow() { this.daily.left = DgDaily.left(this._dailySt, this._dailyLim); this.daily.over = this.daily.left <= 0; }, _dailyTip: (k, t) => log.tips.push(t), play: (u) => log.plays.push(u) }, over.vm);
        return { vm, store, log, clock, doc };
    };
    const base = { per: 60, days: 7, need: 5, max: 3, code: '', bonus: 0, until: 0, shared: false, done: 0, wait: 0, mine: '', left: 0, min: 60 };
    const E = mk();
    E.vm._inviteApply(Object.assign({}, base));
    ok(E.vm.invite.on && E.vm.invite.code === 'NewCode123' && JSON.parse(E.store.donggua_invite).code === 'NewCode123' && E.log.tips.length === 0, '第一次:自己生成邀请码存本机,不出提示', E.vm.invite);
    E.vm._inviteApply(Object.assign({}, base, { code: 'SrvCode999', wait: 1 }));
    ok(E.vm.invite.code === 'SrvCode999' && JSON.parse(E.store.donggua_invite).code === 'SrvCode999', '服务器登记过的为准');
    E.vm._inviteApply(Object.assign({}, base, { code: 'SrvCode999', done: 1, bonus: 60, min: 120 }));
    ok(E.vm._dailyLim === 7200 && E.vm.daily.limit === 7200 && E.vm.daily.left === 3600 && !E.vm.daily.over, '到账:今天的上限当场变 2 小时', E.vm.daily);
    ok(E.vm._dailySt.grace === 'x|1' && E.vm._dailySt.w5 === 0 && E.vm._dailySt.w1 === 0, '剩 5 分钟 / 1 分钟的提醒重新来;正在看完的那一段照旧不算时长');
    eq(E.log.tips, ['朋友看满 5 分钟了 · 接下来 7 天每天多看 1 小时'], '提示一次');
    E.vm._inviteApply(Object.assign({}, base, { code: 'SrvCode999', done: 1, bonus: 60, min: 120 }));
    ok(E.log.tips.length === 1, '再问到同样的:不重复提示');
    E.vm._inviteApply(null);
    ok(E.vm.invite.on && E.vm._dailyLim === 7200, '没问到(限流 / 断网):保持原样');
    // 朋友这一边
    const F = mk({ store: {}, session: { donggua_share_ref: 'AmyCode123' } });
    F.store.donggua_vid = 'bob0000000000000';
    F.vm._inviteApply(Object.assign({}, base));
    ok(F.log.later && F.log.later[1] === 8000, '从朋友的链接进来、服务器还不知道 → 8 秒后再问一次');
    F.vm._inviteApply(Object.assign({}, base, { mine: 'wait', left: 300 }));
    F.clock.t += 700e3; F.vm._inviteTick(F.clock.t);
    ok(F.log.flush === 0 && F.log.posts.length === 0, '还没看满:不问');
    F.vm._invLeft = 0; F.vm._inviteTick(F.clock.t);
    ok(F.log.flush === 1 && F.log.later[1] === 1500, '看满了:先把观看记录交上去,1.5 秒后问');
    F.log.later[0]();
    eq(F.log.posts, [['/api/invite', { vid: 'bob0000000000000' }]], '…问的时候只带设备号');
    F.vm._inviteTick(F.clock.t + 5000);
    ok(F.log.flush === 1, '10 秒内不重复问');
    F.vm._inviteApply(Object.assign({}, base, { mine: 'ok', bonus: 60, min: 120 }));
    eq(F.log.tips, ['看满 5 分钟了 · 接下来 7 天每天多看 1 小时'], '朋友看满了才告诉他');
    // 邀请人等着
    const G = mk();
    G.vm._inviteApply(Object.assign({}, base, { code: 'SrvCode999' }));
    G.vm._inviteTick(G.clock.t + 120e3);
    ok(G.log.posts.length === 0, '没分享过:不问');
    G.vm._inviteApply(Object.assign({}, base, { code: 'SrvCode999', shared: true }));
    G.vm._inviteTick(G.clock.t + 50e3);
    ok(G.log.posts.length === 0, '不到一分钟:不问');
    G.doc.hidden = true; G.vm._inviteTick(G.clock.t + 70e3);
    ok(G.log.posts.length === 0, '页面在后台:不问');
    G.doc.hidden = false; G.vm._inviteTick(G.clock.t + 70e3);
    ok(G.log.posts.length === 1, '分享过、页面开着:每分钟问一次');
    // 盖着卡片的时候到账
    const B = mk({ vm: { daily: { on: true, limit: 3600, left: 0, warn: true, over: true, blocked: true }, _dailyWant: 'u2' } });
    B.vm._inviteApply(Object.assign({}, base, { code: 'SrvCode999', done: 1, bonus: 60, min: 120 }));
    ok(B.vm.daily.blocked && B.vm.daily.left === 3600 && B.log.tips.length === 0 && B.log.plays.length === 0, '盖着卡片时到账:卡片自己换成「接着看」,不自动出声', B.vm.daily);
    B.vm.dailyResume();
    ok(!B.vm.daily.blocked && B.log.plays[0] === 'u2', '点「接着看」:放刚才要开的那一集', B.log.plays);
    // 会员 / 没有每天限制
    const N = mk({ vm: { daily: { on: false } } });
    N.vm._inviteApply(Object.assign({}, base));
    ok(!N.vm.invite.on, '没在计时(会员 / 不限时的站):不开');
}

console.log('③ 接线(静态)');
{
    ok(/code: this\.invite\.on \? this\.invite\.code/.test(HTML), '没登录的分享链接带邀请码');
    ok(/'\/api\/config' \+ \(_tq \|\| \(_vid && '\?vid=' \+ _vid\)\)/.test(HTML), '取配置时没登录的带设备号,登录的带令牌');
    const share = cut('                _shareToInner(platform) {', '                // 🔗 分享链接的各段');
    ok(!/邀请|多看|小时/.test(share), '发出去的文字里没有奖励');
    const SJ = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').replace(/\r/g, '');
    const page = (/\nasync function renderSharePage\([\s\S]*?\n\}\n/.exec(SJ) || [''])[0];
    ok(page.length > 500 && !/邀请|加时长/.test(page), '微信 / QQ 里的分享卡片页没有奖励');
    ok(/function inviteOn\(\) \{ return invite\.per > 0 && ANON_DAILY_MIN > 0 && openAccessOn\(\) && accountsExist\(\) && !!visitorLog && visitorLog\.settings\(\)\.enabled; \}/.test(SJ), '开放访问、有每天限制、访客记录开着才有');
}
console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
