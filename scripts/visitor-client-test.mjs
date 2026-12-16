#!/usr/bin/env node
// 👣 没登录访客的来访记录 —— 前端脚本 lib/visitor-log/client.js 回归(离线、零网络):
//   node scripts/visitor-client-test.mjs
//  在 node:vm 里假一套 window / document / localStorage / sessionStorage / navigator(截下 sendBeacon)/ screen / 计时器(手动时钟),
//  一个「标签页」= 共用的 storage + 时钟,每次 open() 是这个标签页里新打开的一个页面。
//  ① 匿名起步:vid / sid、整份快照的字段;<head> 里跑时等 DOMContentLoaded 再发、补 title
//  ② 已登录起步 → 不建状态、不发、方法全是空操作;登录过期照常记
//  ③ 来源:同站 referrer 不算、外站留下;同会话第二页 pg+1、pv 追加、ref / land 不变;闲置 31 分钟 → 新 sid 同 vid
//  ④ tick 按片名+集累加(只认 0<sec≤3)、满 40 个不收新的但老的照加;open 去重 + 上限;prompt 计数 + 上限;buy 马上发;点开通链接自动算
//  ⑤ 登录转化只报一次就停;起步时发现刚登录也报;退出后再来是新会话;webdriver / 爬虫不记;src 认页面;storage 抛错不崩
//  ⑥ 前台时间(后台不算、闲置 30 分钟后不算)、60 秒一发、边播边存(≤5 秒)、往返缓存回来重读会话、App / PWA、重复引入
//  ⑦ 静态:ES5(同 tv-compat-test 的规则 + 更多 ES6 API)、没有 </script / <!--;sync 脚本的替换逻辑;index.html / tv 副本是否同步
//  ⑧ SEO 外壳(render.js / hubs-render.js)内联的精简版照样能跑
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { clientSource, applyTo, isCrlf, TARGETS, START, END } from './sync-visit-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const FILE = path.join(ROOT, 'lib/visitor-log/client.js');
const RAW = fs.readFileSync(FILE, 'utf8');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const ID = /^[a-z0-9]{16}$/;
const HOST = 'e.show';
const UA_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const KEYS = 'v,sid,vid,src,t0,ref,land,lt,pg,ms,pv,op,pl,bu,bw,pr,app,sw,sh,tz,lang';

function store() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, _m: m };
}
class FakeBlob { constructor(parts, o) { this.parts = parts; this.type = o && o.type; } }

// 一个标签页:共用 storage / 时钟 / 收到的 beacon
function tab() {
    const B = { ls: store(), ss: store(), clk: { t: 1764400000000 }, beacons: [], bad: [] };
    B.login = (type, expiry) => { B.ls.setItem('emax_auth_hash', 'tok123'); B.ls.setItem('emax_auth_expiry', String(expiry || B.clk.t + 86400000)); B.ls.setItem('emax_auth_type', type || 'v2board'); };
    B.logout = () => { ['emax_auth_hash', 'emax_auth_expiry', 'emax_auth_type'].forEach((k) => B.ls.removeItem(k)); };
    B.state = () => JSON.parse(B.ss.getItem('donggua_vs') || 'null');
    B.last = () => B.beacons[B.beacons.length - 1];
    return B;
}

// 在标签页 B 里打开一个页面(跑一遍脚本)
function open(B, o = {}) {
    const listeners = { doc: {}, win: {} };
    const intervals = [];
    let nid = 1;
    const add = (box) => (n, f) => { (box[n] = box[n] || []).push(f); };
    const doc = { title: o.title === undefined ? '页面' : o.title, referrer: o.ref || '', visibilityState: 'visible', readyState: o.ready || 'complete', addEventListener: add(listeners.doc) };
    const nav = {
        userAgent: o.ua || UA_CHROME, language: 'zh-CN', webdriver: !!o.webdriver,
        sendBeacon: o.noBeacon ? undefined : (u, b) => {
            if (u !== '/api/stats/visit' || !(b instanceof FakeBlob) || b.type !== 'text/plain;charset=UTF-8') B.bad.push([u, b && b.type]);
            B.beacons.push(JSON.parse(b.parts.join(''))); return true;
        },
    };
    function XHR() { this.h = {}; }
    XHR.prototype.open = function (m, u, a) { this.m = m; this.u = u; this.a = a; };
    XHR.prototype.setRequestHeader = function (k, v) { this.h[k] = v; };
    XHR.prototype.send = function (j) { if (this.m !== 'POST' || this.u !== '/api/stats/visit' || this.a !== true) B.bad.push(['xhr', this.m, this.u]); B.beacons.push(JSON.parse(j)); };
    const win = {
        document: doc, navigator: nav, screen: { width: 1920, height: 1080 },
        location: { pathname: o.path || '/', search: o.search || '', host: o.host || HOST },
        Blob: FakeBlob, XMLHttpRequest: XHR, __clk: B.clk, console,
        setInterval: (f, ms) => { const id = nid++; intervals.push({ id, f, ms, next: B.clk.t + ms }); return id; },
        clearInterval: (id) => { const i = intervals.findIndex((x) => x.id === id); if (i >= 0) intervals.splice(i, 1); },
        addEventListener: add(listeners.win),
        matchMedia: (q) => ({ matches: !!o.standalone && q === '(display-mode: standalone)' }),
    };
    if (o.capacitor) win.Capacitor = { isNativePlatform: () => true };
    if (o.badStorage) {
        Object.defineProperty(win, 'localStorage', { get() { throw new Error('SecurityError'); } });
        Object.defineProperty(win, 'sessionStorage', { get() { throw new Error('SecurityError'); } });
    } else { win.localStorage = B.ls; win.sessionStorage = B.ss; }
    win.window = win;
    const ctx = vm.createContext(win);
    vm.runInContext('Date.now = function () { return __clk.t; };', ctx);
    let err = null;
    try { vm.runInContext(o.code || RAW, ctx, { filename: 'client.js' }); if (o.twice) vm.runInContext(o.code || RAW, ctx); } catch (e) { err = e; }
    const fire = (where, n, ev) => { for (const f of (listeners[where][n] || []).slice()) f(ev || {}); };
    const P = {
        win, doc, err, listeners, intervals,
        get dg() { return win.dgVisit; },
        fire,
        act: () => fire('doc', 'mousemove', {}),
        hide: () => { doc.visibilityState = 'hidden'; fire('doc', 'visibilitychange'); },
        show: () => { doc.visibilityState = 'visible'; fire('doc', 'visibilitychange'); },
        // 时间往前走 ms(按 1 秒一步跑计时器);every = 每隔多少毫秒有一次操作(鼠标动一下)
        advance(ms, every) {
            const end = B.clk.t + ms;
            let k = 0;
            while (B.clk.t < end) {
                B.clk.t = Math.min(end, B.clk.t + 1000); k += 1000;
                if (every && k % every === 0) P.act();
                for (const it of intervals.slice()) while (intervals.includes(it) && it.next <= B.clk.t) { it.next += it.ms; it.f(); }
            }
        },
        click: (el) => fire('doc', 'click', { target: el }),
    };
    return P;
}
const a = (href, inner) => { const u = new URL(href); const el = { nodeName: 'A', href, hostname: u.hostname, parentNode: { nodeName: 'DIV', parentNode: null } }; return inner ? { nodeName: 'SPAN', parentNode: el } : el; };

// ---------------------------------------------------------------- ①
console.log('① 匿名起步');
{
    const B = tab();
    const p = open(B, { path: '/', title: 'E视界 - 在线观看', ref: 'https://www.google.com/' });
    ok(!p.err, '脚本跑起来不报错', p.err && p.err.message);
    ok(B.beacons.length === 1 && !B.bad.length, '起步发一次(sendBeacon,text/plain;charset=UTF-8,/api/stats/visit)', [B.beacons.length, B.bad]);
    const b = B.beacons[0] || {};
    ok(Object.keys(b).join(',') === KEYS, '快照字段和约定一致', Object.keys(b).join(','));
    ok(ID.test(b.sid) && ID.test(b.vid) && b.vid === B.ls.getItem('donggua_vid') && b.sid !== b.vid, 'vid 进 localStorage、sid 16 位');
    ok(b.v === 1 && b.src === 'spa' && b.t0 === B.clk.t && b.pg === 1 && b.ms === 0 && b.bu === 0 && b.bw === '' && b.app === '', '起步的数值');
    ok(JSON.stringify(b.pv) === JSON.stringify([['/', 'E视界 - 在线观看', B.clk.t]]) && b.op.length === 0 && b.pl.length === 0 && JSON.stringify(b.pr) === '{}', 'pv 一条 [路径, 标题, 时间]', b.pv);
    ok(b.ref === 'https://www.google.com/' && b.land === '/' && b.lt === 'E视界 - 在线观看', 'ref / land / lt');
    ok(b.sw === 1920 && b.sh === 1080 && typeof b.tz === 'string' && b.lang === 'zh-CN' && !('lg' in b), 'sw / sh / tz / lang,没有 lg');
    const s = B.state();
    ok(s && s.v === 1 && s.sid === b.sid && s.vid === b.vid && s.anon === 1 && s.lg === 0 && s.la === B.clk.t && s.t0 === B.clk.t, 'sessionStorage donggua_vs', s);
    ok(p.dg.active() === true && typeof p.dg.open === 'function' && typeof p.dg.flush === 'function', 'dgVisit.active() = true');
}
{
    const B = tab();
    const p = open(B, { path: '/', search: '?play=%E7%B9%81%E8%8A%B1', title: '', ready: 'loading' });
    ok(B.beacons.length === 0, '<head> 里跑(还在 loading):先不发');
    p.doc.title = '繁花 - E视界';
    p.fire('doc', 'DOMContentLoaded');
    const b = B.last() || {};
    ok(B.beacons.length === 1 && b.pv[0][1] === '繁花 - E视界' && b.lt === '繁花 - E视界' && b.land === '/?play=%E7%B9%81%E8%8A%B1' && b.pv[0][0] === '/?play=%E7%B9%81%E8%8A%B1', 'DOMContentLoaded 后发,补上 title', b);
}

// ---------------------------------------------------------------- ②
console.log('② 已登录');
{
    const B = tab();
    B.login();
    const p = open(B);
    ok(!p.err && B.beacons.length === 0 && B.state() === null && B.ls.getItem('donggua_vid') === null, '登录了起步:不建状态、不发');
    ok(p.dg && p.dg.active() === false, 'dgVisit 照样有,active() = false');
    p.dg.open('繁花'); p.dg.tick('繁花', '第1集', 1, 0); p.dg.prompt('nav'); p.dg.buy('nav'); p.dg.flush();
    p.click(a('https://ednovas.me/#/register'));
    p.advance(120000, 5000); p.hide(); p.fire('win', 'pagehide');
    ok(B.beacons.length === 0 && B.state() === null, '方法全是空操作');
}
{
    const B = tab();
    B.login('v2board', B.clk.t - 1000);
    open(B);
    ok(B.beacons.length === 1 && !B.beacons[0].lg, '登录过期了算没登录,照常记');
}

// ---------------------------------------------------------------- ③
console.log('③ 来源 / 多页 / 闲置');
{
    let B = tab(); open(B, { ref: 'https://e.show/tv/1' });
    ok(B.last().ref === '', '同站 referrer 不算来源');
    B = tab(); open(B, { ref: 'https://E.SHOW/x' });
    ok(B.last().ref === '', '主机名大小写不敏感');
    B = tab(); open(B, { ref: 'https://www.bing.com/search?q=%E7%B9%81%E8%8A%B1' });
    ok(B.last().ref === 'https://www.bing.com/search?q=%E7%B9%81%E8%8A%B1', '外站 referrer 留下');
    B = tab(); open(B, { ref: 'https://ednovas.video/' });
    ok(B.last().ref === 'https://ednovas.video/', '另一个自家域名也算外站(主机不同)');
    B = tab(); open(B, { ref: 'https://x.com/' + 'a'.repeat(800), path: '/' + 'p'.repeat(700), title: '长'.repeat(200) });
    const b = B.last();
    ok(b.ref.length === 500 && b.land.length === 500 && b.lt.length === 120 && b.pv[0][0].length === 200 && b.pv[0][1].length === 80, '长度截断 ref 500 / land 500 / lt 120 / pv 路径 200 / 标题 80');
}
{
    const B = tab();
    const p1 = open(B, { path: '/tv/101', title: '繁花 | E视界', ref: 'https://www.google.com/' });
    const b1 = B.last();
    p1.advance(60000, 5000); p1.hide(); p1.fire('win', 'pagehide', { persisted: false });
    const t2 = B.clk.t;
    open(B, { path: '/', search: '?play=%E7%B9%81%E8%8A%B1', title: 'E视界', ref: 'https://e.show/tv/101' });
    const b2 = B.last();
    ok(b1.src === 'seo' && b2.src === 'spa' && b2.sid === b1.sid && b2.vid === b1.vid && b2.t0 === b1.t0, '同会话第二页:同 sid / vid / t0');
    ok(b2.pg === 2 && b2.pv.length === 2 && b2.pv[1][0] === '/?play=%E7%B9%81%E8%8A%B1' && b2.pv[1][2] === t2, 'pg + 1,pv 追加', b2.pv);
    ok(b2.ref === 'https://www.google.com/' && b2.land === '/tv/101' && b2.lt === '繁花 | E视界', 'ref / land / lt 还是第一页的');
    ok(b2.ms >= 59000 && b2.ms <= 61000, '第一页的前台时间带过来', b2.ms);
    open(B, { path: '/today', ref: 'https://www.baidu.com/s?wd=x' });
    ok(B.last().sid === b1.sid && B.last().ref === 'https://www.google.com/' && B.last().pg === 3, '会话中途来的外站 referrer 不改来源');
    // 闲置 31 分钟
    const p3 = open(B, { path: '/x' });
    p3.hide(); p3.advance(31 * 60000); p3.fire('win', 'pagehide');
    open(B, { path: '/movie/201', ref: 'https://www.google.com/' });
    const b4 = B.last();
    ok(b4.sid !== b1.sid && ID.test(b4.sid) && b4.vid === b1.vid && b4.pg === 1 && b4.land === '/movie/201' && b4.ms === 0 && b4.ref === 'https://www.google.com/', '闲置 31 分钟:新 sid、同 vid、重新计', b4);
    // 30 分钟以内还是同一个
    const p5 = open(B, { path: '/y' }); p5.hide(); p5.advance(29 * 60000);
    open(B, { path: '/z' });
    ok(B.last().sid === b4.sid && B.last().pg === 3, '29 分钟内回来:还是同一个会话');
}
{
    const B = tab();
    open(B);
    const s = B.state(); s.pv = 'x'; s.pr = [1]; B.ss.setItem('donggua_vs', JSON.stringify(s));
    open(B, { path: '/a' });
    ok(B.last().sid === s.sid && Array.isArray(B.last().pv) && B.last().pv.length === 1 && JSON.stringify(B.last().pr) === '{}', '状态被改坏的字段:补成空的,会话不丢');
    B.ss.setItem('donggua_vs', '{bad json');
    open(B, { path: '/b' });
    ok(B.last().sid !== s.sid && B.last().pg === 1 && B.last().vid === s.vid, '状态读不出来:新会话、同 vid');
}

// ---------------------------------------------------------------- ④
console.log('④ tick / open / prompt / buy');
{
    const B = tab();
    const p = open(B, { path: '/' });
    for (let i = 0; i < 5; i++) p.dg.tick('繁花', '第1集', 1, 0);
    for (let i = 0; i < 3; i++) p.dg.tick('繁花', '第1集', 0.5, 0);
    for (const bad of [0, -1, 3.01, 4, NaN, Infinity, 'x', null, undefined]) p.dg.tick('繁花', '第1集', bad, 0);
    p.dg.tick('繁花', '第1集', '2', 0);
    p.dg.tick('', '第1集', 1, 0);
    p.dg.tick('繁花', '第2集', 3, 0);
    p.dg.tick('CCTV-5', '', 1, 1);
    p.dg.tick('流浪地球2', undefined, 2.5, 0);
    p.dg.flush();
    const pl = B.last().pl;
    ok(JSON.stringify(pl[0]) === JSON.stringify(['繁花', '第1集', 8, 0]), 'tick 按片名+集累加(5×1 + 3×0.5 + "2" = 8.5 → 存整数 8);0 / 负数 / >3 / 非数字不算', pl[0]);
    ok(pl.length === 4 && pl[1][0] === '繁花' && pl[1][1] === '第2集' && pl[1][2] === 3 && JSON.stringify(pl[2]) === JSON.stringify(['CCTV-5', '', 1, 1]) && JSON.stringify(pl[3]) === JSON.stringify(['流浪地球2', '', 2, 0]), '不同集分开、直播标 live、没片名的不收', pl);
    p.dg.tick('繁花', '第1集', 0.5, 0); p.dg.flush();
    ok(B.last().pl[0][2] === 9, '零头留着,凑满一秒再加', B.last().pl[0]);
    for (let i = 0; i < 45; i++) p.dg.tick('剧' + i, '第1集', 1, 0);
    p.dg.tick('繁花', '第1集', 2, 0);
    p.dg.tick('新来的', '第1集', 2, 0);
    p.dg.flush();
    const pl2 = B.last().pl;
    ok(pl2.length === 40 && pl2[0][2] === 11 && !pl2.some((x) => x[0] === '新来的' || x[0] === '剧40'), '满 40 个:不收新的,老的照加', [pl2.length, pl2[0]]);
    p.dg.tick('长'.repeat(100), '集'.repeat(60), 1, 0);
    ok(true, '超长片名不崩');
}
{
    const B = tab();
    const p = open(B);
    p.dg.open('繁花'); B.clk.t += 1000; p.dg.open('庆余年'); p.dg.open('繁花'); p.dg.open(''); p.dg.open(null);
    p.dg.flush();
    const op = B.last().op;
    ok(op.length === 2 && op[0][0] === '繁花' && op[1][0] === '庆余年' && op[1][1] === op[0][1] + 1000, 'open 按片名去重、留第一次的时间', op);
    for (let i = 0; i < 50; i++) p.dg.open('片' + i);
    p.dg.flush();
    ok(B.last().op.length === 40, 'open 最多 40 个');
    p.dg.prompt('nav'); p.dg.prompt('nav'); p.dg.prompt('ads'); p.dg.prompt(''); p.dg.prompt('__proto__');
    p.dg.flush();
    ok(JSON.stringify(B.last().pr) === JSON.stringify({ nav: 2, ads: 1, other: 1 }) && ({}).polluted === undefined, 'prompt 按原因计数(空的记 other,__proto__ 不收)', B.last().pr);
    for (let i = 0; i < 30; i++) p.dg.prompt('k' + i);
    p.dg.prompt('nav');
    p.dg.prompt('x'.repeat(40));
    p.dg.flush();
    const pr = B.last().pr;
    ok(Object.keys(pr).length === 20 && pr.nav === 3 && !pr.k30, 'prompt 最多 20 种,已有的照加', pr);
}
{
    const B = tab();
    const p = open(B);
    const n = B.beacons.length;
    p.dg.buy('nav');
    ok(B.beacons.length === n + 1 && B.last().bu === 1 && B.last().bw === 'nav', 'buy 马上发一次', B.last());
    B.clk.t += 3000; p.dg.buy('footer');
    ok(B.beacons.length === n + 2 && B.last().bu === 2 && B.last().bw === 'nav', '第二次:bu = 2,bw 还是第一次的');
    ok(B.state().bu === 2, 'buy 也存进会话');
}
{
    const B = tab();
    const p = open(B);
    const n = B.beacons.length;
    p.click(a('https://ednovas.me/#/register', true));
    ok(B.beacons.length === n + 1 && B.last().bu === 1 && B.last().bw === 'link', '点 ednovas.me 的链接(点在里面的 span 上)自动算一次 buy(link)');
    p.dg.buy('ads');
    ok(B.last().bu === 1 && B.last().bw === 'ads', '同一下点击调用方再报 buy(ads):不重复计,位置换成调用方的', [B.last().bu, B.last().bw]);
    B.clk.t += 3000; p.click(a('https://my.ednovas.me/plan'));
    B.clk.t += 3000; p.click(a('https://domain.ednovas.xyz/renew'));
    ok(B.last().bu === 3 && B.last().bw === 'ads', '*.ednovas.me / domain.ednovas.xyz 也算');
    const m = B.beacons.length;
    for (const h of ['https://ednovas.xyz/', 'https://notednovas.me/', 'https://ednovas.me.evil.com/', 'https://e.show/tv/1']) { B.clk.t += 3000; p.click(a(h)); }
    B.clk.t += 3000; p.click({ nodeName: 'DIV', parentNode: { nodeName: 'BODY', parentNode: null } });
    B.clk.t += 3000; p.click({ nodeName: 'A', href: '', parentNode: null });
    B.clk.t += 3000; p.click(null);
    ok(B.beacons.length === m && B.state().bu === 3, '别的链接 / 不是链接 / 没 href 的 <a> 不算');
}
{
    // 链接上写了 data-buy(播放页卡顿提示的「开通 VPN」是 stall):自动识别在捕获阶段最先跑、服务器只认第一次报的位置,所以要在这里就记对
    const B = tab();
    const p = open(B);
    const n = B.beacons.length;
    const tagged = (href, buy, inner) => { const u = new URL(href); const el = { nodeName: 'A', href, hostname: u.hostname, getAttribute: k => (k === 'data-buy' ? buy : null), parentNode: { nodeName: 'DIV', parentNode: null } }; return inner ? { nodeName: 'SPAN', parentNode: el } : el; };
    p.click(tagged('https://domain.ednovas.me/#/register', 'stall', true));
    ok(B.beacons.length === n + 1 && B.last().bu === 1 && B.last().bw === 'stall', '带 data-buy 的链接(点在里面的 span 上):算一次 buy,位置记成 data-buy 的值', [B.last().bu, B.last().bw]);
    B.clk.t += 3000; p.click(tagged('https://domain.ednovas.me/#/register', '', false));
    ok(B.last().bu === 2 && B.last().bw === 'stall', 'data-buy 是空的照旧当 link;位置仍是本会话第一次的', [B.last().bu, B.last().bw]);
}

// ---------------------------------------------------------------- ⑤
console.log('⑤ 登录转化 / 不记的情况 / src');
{
    const B = tab();
    const p = open(B);
    const sid = B.last().sid;
    p.advance(20000, 5000);
    B.login('v2board');
    p.advance(15000);
    const b = B.last();
    ok(b.lg && b.lg.token === 'tok123' && b.lg.type === 'v2board' && b.sid === sid && Object.keys(b).join(',') === KEYS + ',lg', '计时器发现登录了:带 lg {token, type} 报一次', b.lg);
    ok(p.dg.active() === false && B.state().lg === 1, '之后不再记,会话标 lg = 1');
    const n = B.beacons.length;
    p.advance(300000, 5000); p.dg.tick('繁花', '1', 1, 0); p.dg.buy('nav'); p.dg.flush(); p.hide(); p.fire('win', 'pagehide');
    ok(B.beacons.length === n, '报完转化就停,什么都不再发');
    open(B, { path: '/' });
    ok(B.beacons.length === n, '登录着打开下一页:不发');
    B.logout();
    open(B, { path: '/' });
    const b2 = B.last();
    ok(B.beacons.length === n + 1 && b2.sid !== sid && b2.vid === b.vid && !b2.lg && B.state().lg === 0 && b2.pg === 1, '退出登录再来:新会话、同 vid');
}
{
    const B = tab();
    const p = open(B, { path: '/tv/101' });
    const sid = B.last().sid;
    p.fire('win', 'pagehide');
    B.login('password');
    const n = B.beacons.length;
    const p2 = open(B, { path: '/' });
    ok(B.beacons.length === n + 1 && B.last().lg && B.last().lg.type === 'password' && B.last().sid === sid && B.last().pg === 1, '起步时发现这个匿名会话刚登录:报一次(不把登录后的这页算进去)', B.last());
    ok(p2.dg.active() === false && B.state().lg === 1, '报完不记');
    open(B, { path: '/' });
    ok(B.beacons.length === n + 1, '不会再报第二次');
}
{
    for (const [o, name] of [[{ webdriver: true }, 'navigator.webdriver'], [{ ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }, 'Googlebot'],
        [{ ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36' }, 'HeadlessChrome'],
        [{ ua: 'Mozilla/5.0 (Linux; Android 11; moto g power) Chrome-Lighthouse' }, 'Lighthouse'], [{ ua: 'Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)' }, 'Bytespider'],
        [{ ua: 'Mozilla/5.0 (compatible; YandexBot/3.0)' }, 'YandexBot'], [{ ua: 'facebookexternalhit/1.1 crawler' }, 'crawler']]) {
        const B = tab();
        const p = open(B, o);
        p.dg.buy('x'); p.advance(70000, 5000);
        ok(!p.err && B.beacons.length === 0 && B.state() === null && p.dg.active() === false, name + ':不记');
    }
    const B = tab();
    open(B, { ua: 'Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36' });
    ok(B.beacons.length === 1, 'CUBOT 手机不算爬虫');
}
{
    const want = [['/', 'spa'], ['/index.html', 'spa'], ['/tv', 'tv'], ['/tv/', 'tv'], ['/tv/index.html', 'tv'], ['/tv/123', 'seo'], ['/tv/123/1/2', 'seo'], ['/tv/123/season/2', 'seo'],
        ['/person/5', 'seo'], ['/movie/201', 'seo'], ['/category/tv', 'seo'], ['/today', 'seo'], ['/tvx', 'seo']];
    const got = want.map(([p]) => { const B = tab(); open(B, { path: p }); return B.last().src; });
    ok(JSON.stringify(got) === JSON.stringify(want.map((x) => x[1])), 'src 按路径认:/ → spa、/tv/ → tv、/tv/<数字>… 和别的 → seo', got);
    let B = tab(); open(B, { path: '/tv/' });
    ok(B.last().app === 'tv', '电视页 app = tv');
    B = tab(); open(B, { path: '/', capacitor: true });
    ok(B.last().app === 'app', 'Capacitor 原生壳 app = app');
    B = tab(); open(B, { path: '/tv/', capacitor: true });
    ok(B.last().app === 'app', 'App 里的电视页还是 app');
    B = tab(); open(B, { path: '/', standalone: true });
    ok(B.last().app === 'pwa', '桌面图标打开 app = pwa');
}
{
    const B = tab();
    const p = open(B, { badStorage: true });
    ok(!p.err && B.beacons.length === 1 && ID.test(B.last().sid) && ID.test(B.last().vid) && p.dg.active() === true, 'storage 一碰就抛错:不崩,只在这一页内存里记');
    p.dg.tick('繁花', '1', 1, 0); p.dg.open('繁花'); p.dg.prompt('nav'); p.dg.buy('nav'); p.advance(70000, 5000);
    ok(B.last().bu === 1 && B.last().op.length === 1 && B.last().pl.length === 1, '内存里照样累加');
    const B2 = tab();
    B2.ss.setItem = () => { throw new Error('QuotaExceededError'); };
    B2.ls.setItem = () => { throw new Error('QuotaExceededError'); };
    const p2 = open(B2);
    p2.dg.tick('繁花', '1', 1, 0); p2.advance(20000, 5000); p2.hide();
    ok(!p2.err && B2.beacons.length >= 1, '写 storage 抛错(配额满):不崩');
}
{
    const B = tab();
    const p = open(B, { noBeacon: true });
    ok(B.beacons.length === 1 && !B.bad.length, '没有 sendBeacon:退回 XHR 异步 POST');
}

// ---------------------------------------------------------------- ⑥
console.log('⑥ 前台时间 / 定时发送 / 往返缓存 / 重复引入');
{
    const B = tab();
    const p = open(B);
    p.advance(45000, 5000); p.hide();
    const ms1 = B.last().ms;
    ok(ms1 >= 44000 && ms1 <= 46000 && B.beacons.length === 2, '切到后台:马上发一次,前台 45 秒', [ms1, B.beacons.length]);
    p.advance(600000);
    p.show(); p.advance(10000, 5000); p.hide();
    const ms2 = B.last().ms;
    ok(ms2 - ms1 >= 9000 && ms2 - ms1 <= 11000, '后台的 10 分钟不算', [ms1, ms2]);
    const n = B.beacons.length;
    p.advance(300000);
    ok(B.beacons.length === n, '后台没变化:不发');
    p.fire('win', 'pagehide');
    ok(B.beacons.length === n, '隐藏时刚发过,pagehide 不重复发');
}
{
    const B = tab();
    const p = open(B);
    p.advance(59000, 5000);
    ok(B.beacons.length === 1, '前台有变化:不到 60 秒不发');
    p.advance(1000, 5000);
    ok(B.beacons.length === 2, '满 60 秒发一次');
    p.advance(120000, 5000);
    ok(B.beacons.length === 4, '之后每 60 秒一次', B.beacons.length);
}
{
    const B = tab();
    const p = open(B);
    const sid = B.last().sid;
    p.advance(40 * 60000);
    p.hide();
    const ms = B.last().ms;
    ok(ms >= 1770000 && ms <= 1800000, '前台开着但 30 分钟没操作:之后不再算', ms);
    p.show();
    ok(B.last().sid !== sid && B.last().pg === 1 && B.last().ref === '' && B.last().vid === B.beacons[0].vid, '闲置 30 分钟以上又回到页面:换新会话(来源记直接打开)', B.last());
    const B2 = tab();
    const q = open(B2);
    const sid2 = B2.last().sid;
    q.advance(35 * 60000);
    q.act();
    ok(B2.last().sid !== sid2 && B2.last().pg === 1, '前台闲置 35 分钟后动一下鼠标:也换新会话');
}
{
    const B = tab();
    const p = open(B);
    for (let i = 0; i < 6; i++) { B.clk.t += 1000; p.dg.tick('繁花', '第1集', 1, 0); }
    ok(B.state().pl.length === 1 && B.state().pl[0][2] >= 5, '边播边存:不到 15 秒的计时器,5 秒内已经写进 sessionStorage', B.state().pl);
    for (let i = 0; i < 6 * 60; i++) { p.advance(1000); p.dg.tick('繁花', '第1集', 1, 0); }
    ok(B.state().pl[0][2] >= 365 && B.last().pl[0][2] >= 300, '一直在播:持续累加、按 60 秒发', [B.state().pl[0][2], B.last().pl[0][2]]);
}
{
    const B = tab();
    const p1 = open(B, { path: '/tv/101', title: '繁花' });
    p1.advance(5000, 5000);
    p1.hide(); p1.fire('win', 'pagehide', { persisted: true });
    const p2 = open(B, { path: '/', title: 'E视界', ref: 'https://e.show/tv/101' });
    p2.dg.open('繁花'); p2.dg.tick('繁花', '第1集', 2, 0);
    p2.hide(); p2.fire('win', 'pagehide', { persisted: true });
    B.clk.t += 2000;
    p1.doc.visibilityState = 'visible';
    p1.fire('win', 'pageshow', { persisted: true });
    p1.dg.flush();
    const b = B.last();
    ok(p1.dg.active() && b.src === 'seo' && b.pg === 2 && b.op.length === 1 && b.pl.length === 1 && b.pv.length === 2, '往返缓存回来:重读会话,不把第二页记的覆盖掉', b);
    ok(p1.intervals.length === 1, '计时器重开(只有一个)', p1.intervals.length);
    const p3 = open(B, { path: '/today' });
    p3.fire('win', 'pagehide', { persisted: true });
    p3.advance(31 * 60000);
    p3.fire('win', 'pageshow', { persisted: true });
    ok(B.last().sid !== b.sid && B.last().pg === 1 && B.last().land === '/today', '往返缓存回来时已闲置 31 分钟:新会话');
    B.login();
    p1.fire('win', 'pageshow', { persisted: true });
    ok(B.last().lg && B.last().lg.token === 'tok123' && !p1.dg.active(), '往返缓存回来时已登录:报转化后停');
}
{
    const B = tab();
    const p = open(B, { twice: true });
    ok(!p.err && B.beacons.length === 1, '同一页引入两次:只记一份');
}

// ---------------------------------------------------------------- ⑦
console.log('⑦ 静态检查 / 同步');
// 把字符串 / 注释 / 正则字面量换成空白(照抄 tv-compat-test.mjs)
function stripJs(src) {
    let out = '', i = 0, prev = '';
    const blank = (s) => s.replace(/[^\n]/g, ' ');
    while (i < src.length) {
        const c = src[i], d = src[i + 1];
        if (c === '/' && d === '/') { const j = src.indexOf('\n', i); const e = j < 0 ? src.length : j; out += blank(src.slice(i, e)); i = e; continue; }
        if (c === '/' && d === '*') { const j = src.indexOf('*/', i + 2); const e = j < 0 ? src.length : j + 2; out += blank(src.slice(i, e)); i = e; continue; }
        if (c === '"' || c === "'" || c === '`') {
            let j = i + 1;
            while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; j++; }
            out += c + blank(src.slice(i + 1, j)) + (c === '`' ? '`' : c); i = j + 1; prev = 'a'; continue;
        }
        if (c === '/' && (prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || /\b(return|typeof|case|in|of|void|delete|new)\s*$/.test(out.slice(-12)))) {
            let j = i + 1, cls = false;
            while (j < src.length && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; else if (src[j] === '\n') break; j++; }
            j++; while (/[a-z]/i.test(src[j] || '')) j++;
            out += '/' + blank(src.slice(i + 1, j - 1)) + ' '; i = j; prev = 'a'; continue;
        }
        out += c; if (!/\s/.test(c)) prev = c; i++;
    }
    return out;
}
const JS_SYNTAX = [
    [/=>/, '箭头函数 =>'], [/`/, '模板字符串'], [/\blet\s/, 'let'], [/\bconst\s/, 'const'], [/\bclass\s+[A-Za-z_$]/, 'class'],
    [/\basync\b/, 'async'], [/\bawait\b/, 'await'], [/\?\./, '?. 可选链'], [/\?\?/, '?? 空值合并'], [/\.\.\./, '... 展开'],
    [/\bfor\s*\([^)]*\bof\b/, 'for...of'], [/\bfunction\s*\*/, '生成器'], [/\*\*/, '** 乘方'],
    // tv-compat-test 没有、这里多查的
    [/\bfunction\s*\w*\s*\([^)]*=/, '参数默认值'], [/\bvar\s*[[{]/, '解构'], [/^\s*[[{][^=]*\]\s*=[^=]/m, '解构赋值'],
];
const JS_API = [
    'Object.values(', 'Object.entries(', '.padStart(', '.padEnd(', '.finally(', 'AbortController', 'ResizeObserver', 'scrollIntoView({', '.flat(', '.flatMap(',
    'Object.fromEntries', 'globalThis', '.replaceAll(', '.matchAll(', 'structuredClone', '.at(', 'Object.hasOwn', '.append(', '.prepend(', '.isConnected', 'fetch(',
    '.toggleAttribute(', 'queueMicrotask', 'new URL(', 'Symbol',
    // 多查的 ES2015+ API
    '.includes(', '.find(', '.findIndex(', 'Object.assign', '.startsWith(', '.endsWith(', '.repeat(', 'Array.from', 'Array.of(', 'Promise', 'new Map', 'new Set', 'WeakMap',
    'Number.isNaN', 'Number.isFinite', 'Math.trunc', 'Math.sign', 'requestIdleCallback', '.closest(', '.remove()', 'Reflect.', 'Proxy',
];
{
    let err = null;
    try { new vm.Script(RAW, { filename: 'client.js' }); } catch (e) { err = e.message; }
    ok(!err, 'client.js 语法能解析', err);
    const lines = stripJs(RAW).split('\n');
    for (const [re, name] of JS_SYNTAX) {
        const hits = [];
        lines.forEach((l, i) => { if (re.test(l)) hits.push(i + 1); });
        ok(!hits.length, 'client.js 不用 ' + name + '(电视老内核读不懂)', hits.slice(0, 5));
    }
    for (const api of JS_API) {
        const hits = [];
        lines.forEach((l, i) => { if (l.indexOf(api) >= 0) hits.push(i + 1); });
        ok(!hits.length, 'client.js 不用 ' + api, hits.slice(0, 5));
    }
    ok(!/<\/script|<!--/i.test(RAW), '没有 </script 和 <!--(会提前闭合内联的 <script>)');
    ok(RAW.startsWith('/*dg-visit*/(function () {') && /\}\)\(\);\s*$/.test(RAW), '以 /*dg-visit*/ 开头的自启动 IIFE');
    ok(!/\\u[0-9a-fA-F]{4}/.test(RAW), '源码里没有 \\u 转义(编辑工具会把它写成字面字符)');
    const lean = RAW.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('//')).join('\n');
    console.log('  · client.js ' + Buffer.byteLength(RAW) + ' 字节;SEO 内联版(去注释 / 缩进)' + Buffer.byteLength(lean) + ' 字节');
    ok(Buffer.byteLength(lean) < 10240, 'SEO 内联版 < 10KB', Buffer.byteLength(lean));
}
{
    const js = clientSource();
    ok(js === RAW.replace(/\r\n?/g, '\n').trim(), 'clientSource() = client.js 去首尾空白');
    const lf = '<head>\n<script>' + START + END + '</script>\n</head>';
    const r1 = applyTo(lf, js);
    ok(!r1.error && !r1.inSync && r1.html === '<head>\n<script>' + START + js + END + '</script>\n</head>', 'LF 文件:标记之间换成 client.js');
    ok(applyTo(r1.html, js).inSync === true, '再跑一次:已同步');
    const crlf = '<head>\r\n<script>' + START + 'old();' + END + '</script>\r\n</head>\r\n';
    const r2 = applyTo(crlf, js);
    ok(!r2.error && r2.html === '<head>\r\n<script>' + START + js.replace(/\n/g, '\r\n') + END + '</script>\r\n</head>\r\n' && !/[^\r]\n/.test(r2.html), 'CRLF 文件:写进去的也是 CRLF');
    ok(isCrlf('a\r\nb\r\nc\n') === true && isCrlf('a\nb\nc\r\n') === false, '换行按多数认');
    ok(/缺开始标记/.test(applyTo('<head></head>', js).error || '') && /缺结束标记/.test(applyTo('<script>' + START + '</script>', js).error || '')
        && /不止一次/.test(applyTo(START + END + START + END, js).error || ''), '缺标记 / 标记重复:报错');
    ok(applyTo('<x>' + START + 'a$&b$\'' + END + '</x>', 'q$&$1').html === '<x>' + START + 'q$&$1' + END + '</x>', '替换不吃 $& 这类特殊写法');
    for (const f of TARGETS) {
        const rel = path.relative(ROOT, f).replace(/\\/g, '/');
        const html = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
        if (html.indexOf(START) < 0) { console.log('  ⚠ ' + rel + ' 里还没有 <script>' + START + END + '</script> 标记(整合时插入后跑 node scripts/sync-visit-client.mjs)'); continue; }
        const r = applyTo(html, js);
        ok(!r.error, rel + ':标记完整', r.error);
        if (r.error) continue;
        // 在内存里同步一遍(不写文件):结果里只有一段、正好是 client.js,在 <script> 里、能解析
        const m = [...r.html.matchAll(/<script>\/\*<dg-visit>\*\/([\s\S]*?)\/\*<\/dg-visit>\*\/<\/script>/g)];
        let perr = null;
        try { new vm.Script(m[0][1]); } catch (e) { perr = e.message; }
        ok(m.length === 1 && m[0][1].replace(/\r\n/g, '\n') === js && !perr && (isCrlf(html) === isCrlf(r.html)), rel + ':同步后正好一段 = client.js、能解析、换行风格不变', perr);
        if (html.indexOf(START + END) >= 0) { console.log('  ⚠ ' + rel + ' 的标记之间还是空的(整合时跑 node scripts/sync-visit-client.mjs 填进去)'); continue; }
        ok(r.inSync, rel + ' 里的副本和 client.js 一致(不一致就跑 node scripts/sync-visit-client.mjs)');
    }
}

// ---------------------------------------------------------------- ⑧
console.log('⑧ SEO 外壳内联的精简版');
{
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const R = require('../lib/seo/render.js').createRenderer({ esc });
    const H = require('../lib/seo/hubs-render.js').createHubRenderer({ esc });
    for (const [name, html] of [['render.js 404', R.notFound('https://e.show')], ['hubs-render.js 404', H.notFound([])]]) {
        const m = /<script>(\/\*dg-visit\*\/[\s\S]*?)<\/script><\/body><\/html>$/.exec(html);
        ok(!!m, name + ':</body> 前内联了访客脚本');
        if (!m) continue;
        ok(!/^\s*\/\//m.test(m[1]) && !/^\s+/m.test(m[1]), name + ':去掉了整行注释和缩进');
        const B = tab();
        const p = open(B, { path: '/tv/101', code: m[1], ref: 'https://www.google.com/search?q=x' });
        p.dg.tick('繁花', '第1集', 2, 0); p.click(a('https://ednovas.me/'));
        p.advance(61000, 5000);
        ok(!p.err && B.beacons.length >= 2 && B.last().src === 'seo' && B.last().pl[0][2] === 2 && B.last().bu === 1 && B.last().ref === 'https://www.google.com/search?q=x', name + ':精简版照样能跑', p.err && p.err.message);
    }
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
