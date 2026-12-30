#!/usr/bin/env node
// 🔓 开放访问(OPEN_ACCESS)没登录:倍速 / 投屏是登录后的功能 —— 回归(离线、零网络):node scripts/speed-cast-gate-test.mjs
//  ① 文案 / 接线(静态):_dgNeedLogin 文案表有 speed / cast;竖屏刷倍速按钮走 rateMenu()、播放器页提示看 $root.dgAnon;
//     「一键投屏」按钮照样露着;DPlayer 的「速度」类名和库里一致;网页 TV 模式倍速钮、<video> 的系统投屏入口都看 dgAnon
//  ② 沙箱里真跑(主应用):_dgNeedLogin('speed' / 'cast')、castVideo、ensurePlaybackSpeed、播放器新建时的 ratechange 守卫、齿轮「速度」捕获拦截
//  ③ 沙箱里真跑(竖屏刷 DgShorts):setRate / rateMenu / 按住两侧(_holdStart / _holdMove / _holdEnd)/ 本会话只提示一次 / 全屏时用自己的提示条
//  ④ 沙箱里真跑(电视版 player.js):控制栏【倍速】没登录 = 「登录后可用」+ TV.confirm「去登录」→ TV.openLogin;倍速档不生效;ratechange 拉回 1
// 登录用户 / 关闭模式:每一处都原样放行(各节都有对照)。改倍速 / 投屏 / _dgNeedLogin / 竖屏刷倍速 / 电视版控制栏后必跑。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const PLAYER = fs.readFileSync(path.join(ROOT, 'public/tv/player.js'), 'utf8').split('\r\n').join('\n');
const DPLAYER = fs.readFileSync(path.join(ROOT, 'public/libs/js/DPlayer.min.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };

// 按大括号配对(跳过字符串 / 模板 / 行注释)
function matchBrace(s, open) {
    let d = 0, q = null;
    for (let i = open; i < s.length; i++) {
        const c = s[i];
        if (q) { if (c === '\\') { i++; continue; } if (c === q) q = null; continue; }
        if (c === '"' || c === "'" || c === '`') { q = c; continue; }
        if (c === '/' && s[i + 1] === '/') { i = s.indexOf('\n', i); continue; }
        if (c === '{') d++;
        else if (c === '}') { d--; if (!d) return i; }
    }
    throw new Error('unbalanced');
}
// 对象成员(方法):name(params) { … } → { params, body };from = 从这段文字之后找
function member(name, from, src = HTML) {
    const re = new RegExp('\\n\\s+(?:async\\s+)?' + name.replace(/\$/g, '\\$') + '\\(([^)]*)\\)\\s*\\{');
    const at = from ? src.indexOf(from) : 0;
    if (at < 0) throw new Error('anchor not found: ' + from);
    const m = re.exec(src.slice(at));
    if (!m) throw new Error('member not found: ' + name);
    const open = at + m.index + m[0].length - 1;
    return { params: m[1], body: src.slice(open, matchBrace(src, open) + 1) };
}
// 从 head(含它的 '{')起到配对的 '}' 为止
function blockAt(head, from = 0, src = HTML) {
    const i = src.indexOf(head, from);
    if (i < 0) throw new Error('block head not found: ' + head);
    const open = i + head.length - 1;
    const end = matchBrace(src, open);
    return { start: i, open, end, body: src.slice(open, end + 1), after: src.slice(end + 1, end + 12) };
}
const mkCls = () => { const s = new Set(); return { add: (...a) => a.forEach(x => s.add(x)), remove: (...a) => a.forEach(x => s.delete(x)), toggle: (x, on) => { if (on === undefined ? !s.has(x) : on) s.add(x); else s.delete(x); return s.has(x); }, contains: x => s.has(x), _s: s }; };
const mkStore = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), _m: m }; };

const MAIN_AT = HTML.indexOf('createApp({');
const SHORTS_AT = HTML.indexOf('window.DgShorts = {');

console.log('① 文案 / 接线');
{
    const nl = member('_dgNeedLogin', 'createApp({').body;
    ok(/\bspeed: '登录后可以倍速播放',/.test(nl), "_dgNeedLogin 文案表:speed = 「登录后可以倍速播放」");
    ok(/\bcast: '登录后一键投屏到电视',/.test(nl), "_dgNeedLogin 文案表:cast = 「登录后一键投屏到电视」");
    const tplAt = HTML.indexOf('<template id="dg-shorts-tpl">'), tpl = HTML.slice(tplAt, HTML.indexOf(String.fromCharCode(10) + '    </template>', tplAt));
    ok(/class="sh-dk-btn sh-dk-rate"[^>]*@click\.stop="rateMenu\(\)"/.test(tpl) && !/rateOpen = !rateOpen/.test(tpl), '竖屏刷桌面倍速按钮走 rateMenu()(不再直接开菜单)');
    ok(/class="sh-pm-tip">[^<]*\$root\.dgAnon \?/.test(tpl), '竖屏刷播放器页底部提示:没登录不说「按住两侧 = 2 倍速」');
    ok((tpl.match(/@click\.stop="setRate\(r\)/g) || []).length === 2, '两处倍速档(桌面菜单 / 播放器页)都走 setRate(r)');
    ok(!/@click[^"]*="[^"]*\b_anonRate/.test(tpl), '模板不直接调下划线方法');
    const castBtn = /<button([^>]*)@click="castVideo"[^>]*>\s*<i class="fas fa-tv"><\/i> 一键投屏/.exec(HTML);
    ok(!!castBtn && !/dgAnon/.test(castBtn[1]), '「一键投屏」按钮照样露着(没登录也显示,点了出登录提示)');
    ok(DPLAYER.includes('querySelector(".dplayer-setting-speed")') && DPLAYER.includes('class="dplayer-setting-speed-item"'), 'DPlayer 库的「速度」入口 / 速度档类名和拦截用的一致');
    const sb = blockAt("speedBtn.onclick = () => {", MAIN_AT).body;
    ok(/^\{\s*if \(this\.dgAnon\) \{ this\._dgNeedLogin\('speed'\); return; \}/.test(sb), '网页 TV 模式底栏倍速钮:没登录第一句就出提示返回');
    const bind = blockAt('window._bindOverlayVideoEvents = () => {', MAIN_AT).body;
    ok(/if \(this\.dgAnon\) \{[^\n]*'x-webkit-airplay', 'deny'[^\n]*setAttribute\('disableremoteplayback', ''\)/.test(bind), '没登录:<video> 关掉系统 AirPlay / 远程播放入口');
    ok(/else \{[^\n]*'x-webkit-airplay', 'allow'[^\n]*removeAttribute\('disableRemotePlayback'\)/.test(bind), '登录用户:照旧允许 AirPlay / 远程播放');
    // 恢复倍速 / 记倍速的监听不能先于守卫:守卫挂在播放器新建那一刻,_rateChangeHandler 在 100ms 后的换集分支里
    const guardAt = HTML.indexOf("dp.video.addEventListener('ratechange', () => {", MAIN_AT), rch = HTML.indexOf("dp.video.addEventListener('ratechange', _rateChangeHandler)", MAIN_AT);
    ok(guardAt > 0 && rch > guardAt, 'ratechange 守卫挂在播放器新建时(早于换集分支的 _rateChangeHandler)');
    const capAt = HTML.indexOf("if (!t || !t.closest || !t.closest('.dplayer-setting-speed, .dplayer-setting-speed-item')) return;", MAIN_AT);
    const saveAt = HTML.indexOf("const item = e.target.closest('.dplayer-setting-speed-item');", MAIN_AT);
    ok(capAt > 0 && saveAt > capAt, '齿轮「速度」捕获拦截在「记住手动选的倍率」监听之前');
}

console.log('② 主应用沙箱');
{
    // ---- _dgNeedLogin ----
    const nl = member('_dgNeedLogin', 'createApp({');
    const mkVm = (o = {}) => {
        const notices = [], opened = [], exits = [];
        const doc = { getElementById: () => null, fullscreenElement: o.fs ? {} : null, webkitFullscreenElement: null, hidden: false, exitFullscreen: () => { exits.push(1); } };
        const win = { dgOpenLoginFor: (k) => opened.push(k) };
        const ctx = vm.createContext({ document: doc, window: win, sessionStorage: mkStore(), setTimeout: () => 0, clearTimeout: () => { }, dp: { notice: (m) => notices.push(m) }, Object });
        const fn = vm.runInContext('(function (' + nl.params + ') ' + nl.body + ')', ctx);
        const self = { dgAnon: o.anon !== false, dgNl: { show: false, kind: '', msg: '' }, isTVMode: !!o.tv, toasts: [], logins: 0, dgNlClose() { this.dgNl = { show: false }; } };
        self.showMiniToast = (m) => self.toasts.push(m); self.promptLogin = () => { self.logins++; };
        return { call: (k) => fn.call(self, k), self, notices, opened, exits };
    };
    let w = mkVm();
    ok(w.call('speed') === true && w.opened[0] === 'speed' && !w.self.dgNl.show, "_dgNeedLogin('speed'):直接出登录框(高亮「弹幕 · 倍速 · 投屏」),不再是底部小提示", w.opened);
    w = mkVm();
    ok(w.call('cast') === true && w.opened.indexOf('cast') >= 0, "_dgNeedLogin('cast'):直接出登录框", w.opened);
    w = mkVm(); w.call('speed'); ok(w.call('speed') === true && w.opened.length === 2, 'speed 是用户点的:每次都出登录框(不是本会话一次)');
    w = mkVm({ fs: true }); ok(w.call('speed') === true && w.exits.length === 1 && w.opened[0] === 'speed', '浏览器全屏:先退出全屏再出登录框(不然被视频盖住)');
    w = mkVm({ tv: true }); ok(w.call('cast') === true && w.self.toasts[0] === '登录后一键投屏到电视' && w.opened[0] === 'cast', '网页 TV 模式:toast + 直接出登录框');
    w = mkVm({ anon: false }); ok(w.call('speed') === false && !w.self.dgNl.show, '登录用户 / 关闭模式:什么都不做');

    // ---- castVideo ----
    const cv = member('castVideo', 'createApp({');
    const runCast = async (anon) => {
        const W = { alerts: [], nl: [] };
        const ctx = vm.createContext({ document: { querySelector: () => null }, window: {}, alert: (m) => W.alerts.push(m), navigator: { userAgent: '' }, console });
        const fn = vm.runInContext('(async function (' + cv.params + ') ' + cv.body + ')', ctx);
        const self = { dgAnon: anon, _dgNeedLogin: (k) => { W.nl.push(k); return true; }, requestWakeLock() { W.wake = true; } };
        await fn.call(self);
        W.win = ctx.window;
        return W;
    };
    let c = await runCast(true);
    ok(c.nl.join() === 'cast' && !c.alerts.length && c.win._castGuardUntil === undefined && !c.wake, '没登录点「一键投屏」:只出登录提示,不进投屏保护窗口、不呼出投屏', c);
    c = await runCast(false);
    ok(!c.nl.length && c.alerts[0] === '请先播放视频', '登录用户:照旧走投屏流程(这里没视频 → 「请先播放视频」)', c);

    // ---- ensurePlaybackSpeed ----
    const eps = blockAt('function ensurePlaybackSpeed(player) {');
    const runEnsure = (anon) => {
        const ls = mkStore(); ls.setItem('dplayer_speed', '2');
        const ctx = vm.createContext({ window: { vueApp: { dgAnon: anon } }, localStorage: ls, setTimeout: () => 0, parseFloat, isNaN, Math });
        vm.runInContext('function ensurePlaybackSpeed(player) ' + eps.body, ctx);
        const calls = [];
        const player = { video: { playbackRate: 1, addEventListener() { } }, speed(x) { calls.push(x); this.video.playbackRate = x; } };
        ctx.ensurePlaybackSpeed(player);
        return calls;
    };
    ok(runEnsure(true).length === 0, '没登录:不恢复记住的倍速(本机留着 dplayer_speed=2 也不管)');
    ok(runEnsure(false).join() === '2', '登录用户:照旧恢复 2x');
    // 正卡着的时候 canplay 几秒来一次,每次都在 1.5 秒里反复补旧倍速:这时自己调回 1 倍,不能又被补回 2 倍(2026-12-31 实测碰到)
    const runPick = (pick) => {
        const ls = mkStore(), timers = [], on = {}; ls.setItem('dplayer_speed', '2');
        const ctx = vm.createContext({ localStorage: ls, setTimeout: (f) => { timers.push(f); return 1; }, parseFloat, isNaN, Math }); ctx.window = ctx; ctx.vueApp = { dgAnon: false };
        vm.runInContext('function dgPickSpeed(sp) ' + blockAt('function dgPickSpeed(sp) {').body + '\nfunction ensurePlaybackSpeed(player) ' + eps.body, ctx);
        const player = { video: { playbackRate: 1, addEventListener(e, f) { on[e] = f; }, removeEventListener() { } }, speed(x) { this.video.playbackRate = x; } };
        ctx.ensurePlaybackSpeed(player);
        if (pick) ctx.dgPickSpeed(1);
        player.video.playbackRate = 1;
        timers.forEach(f => f()); on.playing();
        return [player.video.playbackRate, ls.getItem('dplayer_speed')].join();
    };
    ok(runPick(true) === '1,1', '卡着的时候自己调回 1 倍:记成 1 倍,不再被补回 2 倍', runPick(true));
    ok(runPick(false) === '2,2', '换线 / 换集把倍速重置成 1 的:照旧补回 2 倍', runPick(false));
    ok(/if \(!isNaN\(sp\)\) dgPickSpeed\(sp\);/.test(HTML) && /dgPickSpeed\(to\); dp\.speed\(to\);/.test(HTML), '齿轮菜单、「网速跟不上」提示的按钮都走 dgPickSpeed');

    // ---- 播放器新建时的 ratechange 守卫 ----
    const rc = blockAt("dp.video.addEventListener('ratechange', () => {", MAIN_AT);
    const runRate = (anon, rate) => {
        const ls = mkStore(), W = { nl: [] };
        const dp = { video: { playbackRate: rate, defaultPlaybackRate: rate } };
        const ctx = vm.createContext({ dp, localStorage: ls, clearTimeout: () => { }, setTimeout: () => 0, parseFloat, Math, document: { getElementById: () => ({ querySelectorAll: () => [], querySelector: () => null }) } });
        const mk = vm.runInContext('(function () { return () => ' + rc.body + '; })', ctx);
        const self = { dgAnon: anon, _dgNeedLogin: (k) => { W.nl.push(k); return true; } };
        mk.call(self)();
        W.rate = dp.video.playbackRate; W.def = dp.video.defaultPlaybackRate; W.saved = ls.getItem('dplayer_speed');
        return W;
    };
    let r = runRate(true, 2);
    ok(r.rate === 1 && r.def === 1 && r.nl.join() === 'speed' && r.saved === null, '没登录被改成 2x(原生控件等):拉回 1x、出登录提示、不记 dplayer_speed', r);
    r = runRate(true, 1);
    ok(r.rate === 1 && !r.nl.length && r.saved === null, '没登录、拉回 1x 后那次 ratechange:不再提示、不记', r);
    r = runRate(false, 2);
    ok(r.rate === 2 && !r.nl.length && r.saved === '2', '登录用户:2x 不动,照旧记住', r);

    // ---- 齿轮「速度」捕获拦截 ----
    const capHead = "settingBox.addEventListener('click', (e) => {\n                                    if (!this.dgAnon) return;";
    const ci = HTML.indexOf(capHead, MAIN_AT);
    ok(ci > 0, '找到齿轮「速度」拦截监听');
    if (ci > 0) {
        const cap = blockAt("settingBox.addEventListener('click', (e) => {", ci);
        ok(/^\s*,\s*true\)/.test(cap.after), '…挂在捕获阶段(先于 DPlayer 绑在「速度」上的监听)', cap.after);
        const runCap = (anon, sel) => {
            const W = { nl: [], stop: 0, prevent: 0, hide: 0 };
            const settingBox = { classList: mkCls() }; settingBox.classList.add('dplayer-setting-box-open');
            const ctx = vm.createContext({ dp: { setting: { hide() { W.hide++; } } }, settingBox });
            const mk = vm.runInContext('(function () { return (e) => ' + cap.body + '; })', ctx);
            const self = { dgAnon: anon, _dgNeedLogin: (k) => { W.nl.push(k); return true; } };
            const target = { closest: (q) => (q.split(',').map(s => s.trim()).includes(sel) ? {} : null) };
            mk.call(self)({ target, preventDefault() { W.prevent++; }, stopPropagation() { W.stop++; } });
            return W;
        };
        let k = runCap(true, '.dplayer-setting-speed');
        ok(k.stop === 1 && k.prevent === 1 && k.hide === 1 && k.nl.join() === 'speed', '没登录点「速度」:拦下(不打开速度档)、收起菜单、出登录提示', k);
        k = runCap(true, '.dplayer-setting-speed-item');
        ok(k.stop === 1 && k.nl.join() === 'speed', '没登录点到速度档:同样拦下', k);
        k = runCap(true, '.dplayer-setting-loop');
        ok(k.stop === 0 && !k.nl.length && k.hide === 0, '没登录点齿轮里别的项(洗脑循环等):放行', k);
        k = runCap(false, '.dplayer-setting-speed');
        ok(k.stop === 0 && !k.nl.length && k.hide === 0, '登录用户点「速度」:放行', k);
    }
}

console.log('③ 竖屏刷 DgShorts 沙箱');
{
    const names = ['setRate', 'rateMenu', '_anonRate', '_holdStart', '_holdMove', '_holdEnd', '_applyRate', 'unlockRate'];
    const src = names.map(n => { const m = member(n, 'window.DgShorts = {'); return n + '(' + m.params + ') ' + m.body; }).join(',\n');
    const mkShorts = (o = {}) => {
        const doc = { fullscreenElement: o.fs ? {} : null, webkitFullscreenElement: null };
        const ss = o.ss || mkStore();
        const ctx = vm.createContext({ document: doc, sessionStorage: ss, DG_SHORTS_RATES: [1.5, 2, 3], Math });
        const M = vm.runInContext('({' + src + '})', ctx);
        const W = { nl: [] };
        const v = { playbackRate: 1, defaultPlaybackRate: 1, paused: false };
        const self = Object.assign({
            $root: { dgAnon: o.anon !== false, _dgNeedLogin: (k) => { W.nl.push(k); return o.nlFails ? false : true; } },
            $refs: { v, page: { setPointerCapture() { } } },
            _s: { drag: null, cur: { started: true }, anim: false }, drawer: false,
            lockRate: 0, holdRate: 0, holdLocked: false, rateOpen: false, note: '',
        }, M);
        return { self, W, v, ss };
    };
    const hold = (w, dx) => {
        w.self._s.drag = { id: 7, moved: false, cx: 100, cy: 300 };
        w.self._holdStart(7);
        const d = w.self._s.drag;
        if (dx && d.hold) { d.cx = 100 + dx; w.self._holdMove(d); }
        return d;
    };
    let w = mkShorts();
    w.self.setRate(2);
    ok(w.v.playbackRate === 1 && w.self.lockRate === 0 && w.W.nl.join() === 'speed', '没登录点倍速档 2×:倍速不变、出登录提示', { rate: w.v.playbackRate, nl: w.W.nl });
    w.self.setRate(1.5);
    ok(w.W.nl.length === 2, '…点按钮的每次都提示');
    w = mkShorts(); w.self.rateMenu();
    ok(w.self.rateOpen === false && w.W.nl.join() === 'speed', '没登录点桌面倍速按钮:不开菜单、出登录提示');
    w = mkShorts();
    let d = hold(w, 90);
    ok(d.hold && d.hold.anon && w.self.holdRate === 0 && w.v.playbackRate === 1 && w.W.nl.join() === 'speed', '没登录按住两侧(再往右滑):不加速,出一次提示;仍算「按住」(松手不暂停)', { hold: d.hold, rate: w.v.playbackRate, nl: w.W.nl });
    w.self._holdEnd();
    ok(w.v.playbackRate === 1 && w.self.lockRate === 0, '…松手后还是 1×');
    hold(w, 0);
    ok(w.W.nl.length === 1, '第二次按住:不再提示(同一个组件)');
    const w2 = mkShorts({ ss: w.ss }); hold(w2, 0);
    ok(w2.W.nl.length === 0 && w2.v.playbackRate === 1, '关掉竖屏刷再打开(同一会话):按住也不再提示');
    w = mkShorts({ fs: true }); w.self.setRate(2);
    ok(w.W.nl.length === 0 && w.self.note === '登录后可以倍速播放', '浏览器全屏中:用竖屏刷自己的提示条(根应用那条会去找播放页的 dp.notice)');
    w = mkShorts({ nlFails: true }); w.self.setRate(2);
    ok(w.self.note === '登录后可以倍速播放', '根应用没出提示(登录框已开着等):竖屏刷自己说一句');
    // 登录用户对照
    w = mkShorts({ anon: false });
    w.self.setRate(2);
    ok(w.v.playbackRate === 2 && w.self.lockRate === 2 && !w.W.nl.length, '登录用户:倍速档照旧生效');
    w.self.rateMenu(); ok(w.self.rateOpen === true, '登录用户:倍速按钮照旧开菜单');
    w = mkShorts({ anon: false });
    d = hold(w, 90);
    ok(!d.hold.anon && w.self.holdRate === 3 && w.v.playbackRate === 3, '登录用户:按住 2×、右滑 3×', { hold: w.self.holdRate, rate: w.v.playbackRate });
    w.self._holdEnd();
    ok(w.v.playbackRate === 1 && w.self.holdRate === 0, '登录用户:松手回 1×(没锁定)');
}

console.log('④ 电视版 player.js 沙箱');
{
    const mkEl = (attrs) => {
        const e = {
            attrs: Object.assign({}, attrs || {}), classList: mkCls(), style: {}, textContent: '', innerHTML: '', _q: Object.create(null), _ls: Object.create(null),
            getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
            hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
        };
        return e;
    };
    const run = (guest) => {
        const W = { confirms: [], logins: [], closed: 0, focus: [], els: [] };
        const video = Object.assign(mkEl(), { playbackRate: 1, paused: false, currentTime: 0, duration: 600, readyState: 4, buffered: { length: 0 }, plays: 0, play() { this.plays++; this.paused = false; }, pause() { this.paused = true; } });
        const TV = {
            api: { isGuest: () => W.guest, markWatching() { }, getResume: () => 0, resumeOn: () => ({ at: 0, ads: 0 }), saveProgress() { }, flushHistory() { }, adNeedsLogin: () => false, loadEps: () => ({ then() { } }), matchEp: () => 0 },
            play: { open: () => ({ destroy() { }, seek() { }, time: () => 0 }) },
            store: { get: (k, d) => d, set() { } },
            screen(name, f) { if (name === 'player') W.factory = f; },
            el() { const e = mkEl(); W.els.push(e); return e; },
            $(sel, root) {
                if (sel === '.ply-v') return video;
                if (sel === '.chip.on' || sel === '.chip') return null;
                const m = /^\[data-t="([^"]+)"\]$/.exec(sel);
                if (m) return mkEl({ 'data-t': m[1] });
                return root._q[sel] || (root._q[sel] = mkEl());
            },
            on(el, ev, fn) { const ls = el._ls || (el._ls = Object.create(null)); (ls[ev] = ls[ev] || []).push(fn); },
            each(a, fn) { for (let i = 0; i < (a ? a.length : 0); i++) fn(a[i], i); },
            esc: (s) => String(s), pad2: (n) => (n < 10 ? '0' : '') + Math.floor(n), fmtTime: (s) => String(Math.floor(s)), now: () => 0,
            layer(el, opt) { const L = { el, close() { W.closed++; if (opt && opt.onClose) opt.onClose(); } }; W.layer = L; return L; },
            confirm(title, text, okLabel, cb) { W.confirms.push({ title, text, okLabel, cb }); return {}; },
            openLogin(after) { W.logins.push(after); },
            focus(x) { W.focus.push(x); }, reveal() { }, log() { }, menu() { }, back() { }, whenSettled(fn) { fn(); },
        };
        const ctx = vm.createContext({ window: { TV }, document: { addEventListener() { }, removeEventListener() { }, hidden: false }, setTimeout: () => 0, clearTimeout() { }, setInterval: () => 0, clearInterval() { }, Date, Math, isFinite });
        vm.runInContext(PLAYER, ctx, { filename: 'player.js' });
        W.guest = guest;
        const api = W.factory({ work: { title: '某剧', lines: [{ name: 'L1', key: 'a', eps: [{ name: '第1集' }, { name: '第2集' }] }] }, line: 0, ep: 0 });
        api.onKey({ name: 'down' });   // 打开控制栏
        const p = W.layer.el, body = p._q['.pnl-body'];
        const fire = (ev, attrs) => (p._ls[ev] || []).forEach(fn => fn({ target: mkEl(attrs) }));
        return { W, video, p, body, fire, api, msgEl: W.els[0]._q['.ply-msg'] };
    };
    // 没登录
    let t = run(true);
    t.fire('tvfocus', { 'data-t': 'speed' });
    ok(/data-ratelogin="1"/.test(t.body.innerHTML) && !/data-rate="/.test(t.body.innerHTML), '没登录:【倍速】下面只有「倍速播放:登录后可用」', t.body.innerHTML);
    t.fire('tvok', { 'data-t': 'speed' });
    const cf = t.W.confirms[0];
    ok(cf && cf.title === '登录后可以倍速播放' && cf.okLabel === '去登录' && t.W.closed === 1, '没登录在【倍速】上按 OK:收起控制栏,TV.confirm「登录后可以倍速播放」+「去登录」', cf && { title: cf.title, ok: cf.okLabel });
    if (cf) {
        cf.cb();
        ok(t.W.logins.length === 1, '…选「去登录」走 TV.openLogin');
        t.video.paused = true; t.W.logins[0]();
        ok(t.video.plays === 1 && /倍速/.test(t.msgEl.textContent), '…登录完回到播放器接着放,提示可以调倍速了', t.msgEl.textContent);
    }
    t = run(true);
    t.fire('tvok', { 'data-ratelogin': '1' });
    ok(t.W.confirms.length === 1 && t.video.playbackRate === 1, '没登录在「登录后可用」上按 OK:同样问要不要登录');
    t = run(true);
    t.fire('tvok', { 'data-rate': '2' });
    ok(t.W.confirms.length === 1 && t.video.playbackRate === 1, '没登录(哪怕还挂着旧的倍速档)按 2x:不生效,问要不要登录');
    t.video.playbackRate = 1.5; (t.video._ls.ratechange || []).forEach(fn => fn());
    ok(t.video.playbackRate === 1, '没登录:别的路子改了倍速 → ratechange 拉回 1');
    // 登录用户对照
    t = run(false);
    t.fire('tvfocus', { 'data-t': 'speed' });
    ok(/data-rate="2"/.test(t.body.innerHTML) && !/data-ratelogin/.test(t.body.innerHTML), '登录用户:【倍速】照旧列 0.75x ~ 2x');
    t.fire('tvok', { 'data-rate': '2' });
    ok(t.video.playbackRate === 2 && !t.W.confirms.length, '登录用户:按 2x 生效、不问登录');
    (t.video._ls.ratechange || []).forEach(fn => fn());
    ok(t.video.playbackRate === 2, '登录用户:ratechange 守卫不动倍速');
    t.fire('tvok', { 'data-t': 'speed' });
    ok(!t.W.confirms.length, '登录用户在【倍速】上按 OK:照旧把焦点放进倍速档');
}

// ⑤ 片头标记 / 片头特征上传:开放访问没登录不传(服务器只收登录用户的,传了只会 401;2026-12-01 线上实测每集好几个 401)
console.log('⑤ 片头上传:没登录不传');
{
    const iu = member('_introUpload'), eu = member('_envUpload');
    const mk = (m) => vm.runInNewContext('(function(' + m.params + ') {' + m.body + '})', {
        localStorage: { getItem: () => 'tok' }, JSON, isFinite, Math, Number, Object,
        fetch: (u, o) => { calls.push(u); return { catch() { } }; },
    });
    let calls = [];
    const intro = mk(iu), env = mk(eu);
    const vueThis = (anon) => ({ dgAnon: anon, currentGroup: { name: '剧' }, _introChannel: () => 'w', _cutBaseDur: d => d });
    calls = []; intro.call(vueThis(true), '剧', 'wsyzy', 3, 5, 85);
    ok(calls.length === 0, '没登录:片头标记不传(不再 POST /api/intro/mark → 401)', calls);
    calls = []; intro.call(vueThis(false), '剧', 'wsyzy', 3, 5, 85);
    ok(calls.length === 1 && calls[0] === '/api/intro/mark', '登录了:片头标记照常传', calls);
    const envThis = () => ({ _st: {}, _envJson: r => JSON.stringify(r) });
    calls = []; env.call(envThis(), { vue: { dgAnon: true, currentGroup: { name: '剧' } }, title: '剧', site: 'wsyzy' }, { a: 1 });
    ok(calls.length === 0, '没登录:片头特征不传(不再 POST /api/intro/env → 401)', calls);
    calls = []; env.call(envThis(), { vue: { dgAnon: false, currentGroup: { name: '剧' } }, title: '剧', site: 'wsyzy' }, { a: 1 });
    ok(calls.length === 1 && calls[0] === '/api/intro/env', '登录了:片头特征照常传', calls);
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
