// iPhone 网页全屏 + 竖屏自动 CSS 90° 旋转横屏（保弹幕）回归测试：node scripts/ios-fullscreen-test.mjs
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
const SP = fs.readFileSync(path.join(ROOT, 'public/libs/js/seek-preview.js'), 'utf8').replace(/\r\n/g, '\n');
const SW = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const ok = (cond, msg, detail) => {
    if (cond) pass++;
    else { fail++; console.log('  ✗ ' + msg, detail !== undefined ? detail : ''); }
};

// 提取 <dg-ios-fs-core>
const coreM = /\/\/ <dg-ios-fs-core>([\s\S]*?)\/\/ <\/dg-ios-fs-core>/.exec(HTML);
ok(!!coreM, '找得到 <dg-ios-fs-core> 代码块');
const core = vm.runInNewContext(
    coreM[1] + '\n;({ dgIosNoElFs, dgIosIsStandalone, dgIosNeedsWebFs, dgIosIsPortrait, dgTouchLocal, dgBarRatio, dgPatchDanmakuRot, dgBindRotBar, dgIosFs });',
    { Math, Set, Object, Array, Number, String, parseFloat, setTimeout, clearTimeout }
);

function makeClassList(init = []) {
    const set = new Set(init);
    return {
        add: (...a) => a.forEach(x => set.add(x)),
        remove: (...a) => a.forEach(x => set.delete(x)),
        contains: (x) => set.has(x),
        toggle: (x, force) => {
            const on = force === undefined ? !set.has(x) : !!force;
            if (on) set.add(x); else set.delete(x);
            return on;
        },
        _set: set
    };
}

function makeTarget() {
    const map = new Map();
    return {
        addEventListener(type, fn, opt) {
            const cap = typeof opt === 'boolean' ? opt : !!(opt && opt.capture);
            const k = type + ':' + (cap ? 1 : 0);
            if (!map.has(k)) map.set(k, []);
            map.get(k).push(fn);
        },
        removeEventListener(type, fn, opt) {
            const cap = typeof opt === 'boolean' ? opt : !!(opt && opt.capture);
            const k = type + ':' + (cap ? 1 : 0);
            const arr = map.get(k);
            if (!arr) return;
            const i = arr.indexOf(fn);
            if (i >= 0) arr.splice(i, 1);
        },
        dispatch(type, ev, cap = false) {
            const k = type + ':' + (cap ? 1 : 0);
            const arr = (map.get(k) || []).slice();
            for (const fn of arr) fn(ev);
        },
        listenerCount(type, cap = false) {
            return (map.get(type + ':' + (cap ? 1 : 0)) || []).length;
        }
    };
}

// ① 设备能力探测
console.log('① 能力探测 dgIosNoElFs / dgIosIsStandalone / dgIosNeedsWebFs / dgIosIsPortrait');
{
    const { dgIosNoElFs, dgIosIsStandalone, dgIosNeedsWebFs, dgIosIsPortrait } = core;
    const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
    const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
    const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36';
    const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15';
    const pwaWin = { navigator: { standalone: true } };
    const pwaMqWin = { navigator: {}, matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }) };
    const tabWin = { navigator: { standalone: false }, matchMedia: () => ({ matches: false }) };

    ok(dgIosNoElFs(IPHONE_UA, {}) === true, 'iPhone 无 requestFullscreen → dgIosNoElFs=true');
    ok(dgIosNoElFs(IPHONE_UA, { requestFullscreen() { } }) === false, '若未来 iOS 放开容器 requestFullscreen → 不拦截');
    ok(dgIosNoElFs(IPAD_UA, { webkitRequestFullscreen() { } }) === false, 'iPadOS 有 webkitRequestFullscreen → 保持原样不拦截');
    ok(dgIosNoElFs(ANDROID_UA, {}) === false, 'Android 不走 iPhone 路由');
    ok(dgIosNoElFs(MAC_UA, {}) === false, 'Mac/桌面不走 iPhone 路由');

    ok(dgIosIsStandalone(pwaWin) === true && dgIosIsStandalone(pwaMqWin) === true && dgIosIsStandalone(tabWin) === false, '准确识别 iOS PWA standalone vs 普通浏览器标签页');
    ok(dgIosNeedsWebFs(IPHONE_UA, {}, pwaWin) === true && dgIosNeedsWebFs(IPHONE_UA, {}, tabWin) === false, '仅 iPhone PWA 默认优先网页全屏，普通标签页默认原生全屏');

    ok(dgIosIsPortrait({ innerWidth: 390, innerHeight: 844 }) === true, '竖屏尺寸识别为 portrait');
    ok(dgIosIsPortrait({ innerWidth: 844, innerHeight: 390 }) === false, '横屏尺寸识别为 landscape');
    ok(dgIosIsPortrait({ innerWidth: 390, innerHeight: 350, matchMedia: () => ({ matches: true }) }) === true,
        '软键盘弹出导致 innerHeight 缩小时，仍以 matchMedia(orientation: portrait) 为准');
}

// ② 旋转坐标换算
console.log('② 旋转坐标换算 dgTouchLocal / dgBarRatio');
{
    const { dgTouchLocal, dgBarRatio } = core;
    const rect = { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 };

    // 非旋转
    const n = dgTouchLocal({ left: 10, top: 20, right: 810, bottom: 470, width: 800, height: 450 }, 210, 120, false);
    ok(n.x === 200 && n.y === 100 && n.w === 800 && n.h === 450, '非旋转坐标原样返回', n);

    // 顺时针 90° 旋转（390x844 竖屏）：
    //   视觉左 = 屏顶 (clientY=0)，视觉右 = 屏底 (clientY=844)
    //   视觉顶 = 屏右 (clientX=390)，视觉底 = 屏左 (clientX=0)
    const leftTap = dgTouchLocal(rect, 195, 100, true);
    ok(leftTap.x === 100 && leftTap.w === 844 && leftTap.x < leftTap.w * 0.35, '旋转态屏顶 1/3 映射为视频左侧（双击快退 / 亮度区）', leftTap);

    const rightTap = dgTouchLocal(rect, 195, 740, true);
    ok(rightTap.x === 740 && rightTap.x > rightTap.w * 0.65, '旋转态屏底 1/3 映射为视频右侧（双击快进）', rightTap);

    // 亮度上滑 = 旋转态下手指在竖屏向右滑（clientX 增大 → local y 减小 → -dy > 0 变亮）
    const s0 = dgTouchLocal(rect, 150, 120, true);
    const s1 = dgTouchLocal(rect, 270, 120, true);
    ok(s1.y - s0.y === -120 && s1.x - s0.x === 0 && s0.h === 390, '旋转态向右滑映射为视频内向上滑（dy = -120 → 调亮）', { s0, s1 });

    // 进度条比例
    const barRect = { left: 12, top: 44, right: 20, bottom: 804, width: 8, height: 760 };
    ok(Math.abs(dgBarRatio(barRect, 15, 424, true) - 0.5) < 1e-6, '旋转态进度条中点 clientY 映射为 50%');
    ok(dgBarRatio(barRect, 15, 0, true) === 0 && dgBarRatio(barRect, 15, 999, true) === 1, '旋转态进度条越界夹紧到 [0, 1]');
    ok(Math.abs(dgBarRatio({ left: 20, top: 300, width: 400, height: 10 }, 220, 305, false) - 0.5) < 1e-6, '非旋转进度条中点 clientX 映射为 50%');
}

// ③ 弹幕碰撞 rect 映射
console.log('③ 旋转态弹幕碰撞检测 dgPatchDanmakuRot');
{
    const { dgPatchDanmakuRot } = core;
    const container = { classList: makeClassList([]) };
    const dmBox = { getBoundingClientRect: () => ({ left: 0, right: 390, top: 0, bottom: 844, width: 390, height: 844 }) };
    const activeItem = { getBoundingClientRect: () => ({ left: 360, right: 390, top: 600, bottom: 720, width: 30, height: 120 }) };
    let measuredGap = null;
    const dm = {
        container: dmBox,
        danTunnel: { right: { '0': [activeItem] } },
        draw() {
            measuredGap = this.container.getBoundingClientRect().right - activeItem.getBoundingClientRect().right;
            return 'drawn';
        }
    };
    const origBoxRect = dmBox.getBoundingClientRect;
    const origItemRect = activeItem.getBoundingClientRect;

    ok(dgPatchDanmakuRot({ danmaku: dm }, container) === true && dgPatchDanmakuRot({ danmaku: dm }, container) === false, '弹幕旋转补丁幂等安装');

    // 未旋转时走原值（right: 390 - 390 = 0）
    dm.draw();
    ok(measuredGap === 0, '非旋转时保留原生 rect.right');

    // 旋转后 right 映射为 bottom：844 - 720 = 124px（真实滚动出右缘距离）
    container.classList.add('dg-ios-rot');
    ok(dm.draw() === 'drawn' && measuredGap === 124, '旋转态下弹幕右缘间距改为 bottom 差值（844 - 720 = 124）', measuredGap);
    ok(dmBox.getBoundingClientRect === origBoxRect && activeItem.getBoundingClientRect === origItemRect, 'draw 结束后原样恢复 getBoundingClientRect');
}

// ④ 旋转态进度条拖动与 seek
console.log('④ 旋转态进度条拖动 dgBindRotBar');
{
    const { dgBindRotBar } = core;
    const container = { classList: makeClassList(['dplayer-fulled', 'dg-ios-rot']) };
    const wrapT = makeTarget();
    const docT = makeTarget();
    const barSetCalls = [];
    const seekCalls = [];
    const barTime = { innerText: '', style: { left: '' }, classList: makeClassList(['hidden']) };
    const ptime = { innerHTML: '' };
    const wrap = Object.assign(wrapT, {
        offsetWidth: 760,
        getBoundingClientRect: () => ({ left: 10, top: 40, right: 20, bottom: 800, width: 10, height: 760 })
    });
    const player = {
        video: { duration: 1000 },
        bar: { set: (k, v, u) => barSetCalls.push({ k, v, u }) },
        seek: (t) => seekCalls.push(t),
        on: () => { },
        template: { playedBarWrap: wrap, ptime, playedBarTime: barTime }
    };
    ok(dgBindRotBar(player, container, docT) === true, '装上旋转进度条拦截');

    let pd = 0, sp = 0;
    const mkEv = (y) => ({
        cancelable: true,
        touches: [{ clientX: 15, clientY: y }],
        changedTouches: [{ clientX: 15, clientY: y }],
        preventDefault() { pd++; },
        stopImmediatePropagation() { sp++; }
    });
    wrap.dispatch('touchstart', mkEv(230), true);   // (230 - 40) / 760 = 0.25 → 250s (04:10)
    ok(pd === 1 && sp === 1 && Math.abs(barSetCalls[0].v - 0.25) < 1e-6 && ptime.innerHTML === '04:10' && !barTime.classList.contains('hidden'),
        'touchstart 拦截并按 clientY 定位 25% (04:10)', { pd, sp, barSetCalls, ptime: ptime.innerHTML });

    docT.dispatch('touchmove', mkEv(420), true);    // (420 - 40) / 760 = 0.50 → 500s (08:20)
    ok(Math.abs(barSetCalls[barSetCalls.length - 1].v - 0.5) < 1e-6 && ptime.innerHTML === '08:20', 'touchmove 跟随 clientY 到 50% (08:20)');

    docT.dispatch('touchend', mkEv(610), true);     // (610 - 40) / 760 = 0.75 → 750s
    ok(seekCalls.length === 1 && Math.abs(seekCalls[0] - 750) < 1e-6 && barTime.classList.contains('hidden'),
        'touchend 精确 seek 到 750s 并隐藏悬浮时间', seekCalls);
    ok(docT.listenerCount('touchmove', true) === 0 && docT.listenerCount('touchend', true) === 0, '松手后清理 document 临时监听');

    // 非旋转时不拦截
    container.classList.remove('dg-ios-rot');
    const prevPd = pd;
    wrap.dispatch('touchstart', mkEv(230), true);
    ok(pd === prevPd, '非旋转时放行给 DPlayer 原生进度条');
}

// ⑤ 全屏路由与横竖屏切换（PWA vs 普通浏览器标签页）
console.log('⑤ iPhone PWA 与普通浏览器分流及横竖屏自动切换');
{
    const { dgIosFs } = core;
    const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
    const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';

    const makeMockPlayer = (container) => {
        const evs = new Map();
        const st = { nativeEntered: 0, nativeExited: 0, resizes: 0 };
        const player = {
            _st: st,
            video: {
                duration: 100,
                webkitDisplayingFullscreen: false,
                webkitEnterFullscreen() { st.nativeEntered++; this.webkitDisplayingFullscreen = true; },
                webkitExitFullscreen() { st.nativeExited++; this.webkitDisplayingFullscreen = false; }
            },
            resize() { st.resizes++; },
            on(ev, fn) { if (!evs.has(ev)) evs.set(ev, []); evs.get(ev).push(fn); },
            emit(ev) { for (const f of (evs.get(ev) || [])) f(); },
            fullScreen: {
                isFullScreen(t = 'browser') { return t === 'web' ? container.classList.contains('dplayer-fulled') : false; },
                request(t = 'browser') {
                    const other = t === 'browser' ? 'web' : 'browser';
                    const hadOther = this.isFullScreen(other);
                    if (t === 'web') { container.classList.add('dplayer-fulled'); player.emit('webfullscreen'); }
                    else player.video.webkitEnterFullscreen();
                    if (hadOther) this.cancel(other);
                },
                cancel(t = 'browser') {
                    if (t === 'web') { container.classList.remove('dplayer-fulled'); player.emit('webfullscreen_cancel'); }
                },
                toggle(t = 'browser') { this.isFullScreen(t) ? this.cancel(t) : this.request(t); }
            }
        };
        return player;
    };

    // 5a) iPhone PWA (standalone): 默认全屏走网页全屏 + 自动 90° 旋转，物理横屏自动撤旋转，齿轮保留原生兜底
    {
        let portrait = true;
        const win = Object.assign(makeTarget(), {
            navigator: { userAgent: IPHONE_UA, standalone: true },
            matchMedia: (q) => ({ matches: q === '(orientation: portrait)' ? portrait : q === '(display-mode: standalone)' }),
            innerWidth: 390, innerHeight: 844
        });
        const doc = Object.assign(makeTarget(), { documentElement: {} });
        const container = { classList: makeClassList([]) };
        const player = makeMockPlayer(container);

        ok(dgIosFs.install(player, container, win, doc) === true && player.fullScreen._dgIosMode === 'pwa-web', 'iPhone PWA 装上 pwa-web 全屏路由');
        player.fullScreen.toggle('browser');
        ok(container.classList.contains('dplayer-fulled') && container.classList.contains('dg-ios-rot') && player._st.nativeEntered === 0,
            'PWA 竖屏点全屏 → 进网页全屏 + 挂 dg-ios-rot，不拉起原生播放器');
        ok(player.fullScreen.isFullScreen('browser') === true && player.fullScreen.isFullScreen('web') === true, 'PWA 全屏状态读写一致');

        player.fullScreen.request('web');
        ok(container.classList.contains('dplayer-fulled') && container.classList.contains('dg-ios-rot'), 'PWA 重复 request 幂等不反转');

        portrait = false;
        win.dispatch('orientationchange', {});
        ok(container.classList.contains('dplayer-fulled') && !container.classList.contains('dg-ios-rot'), '手机物理横屏后自动撤掉 CSS 90° 旋转');

        portrait = true;
        win.dispatch('resize', {});
        ok(container.classList.contains('dplayer-fulled') && container.classList.contains('dg-ios-rot'), '转回竖屏自动恢复 CSS 90° 旋转');

        player.fullScreen.toggle('browser');
        ok(!container.classList.contains('dplayer-fulled') && !container.classList.contains('dg-ios-rot'), '再次点击退出网页全屏并移除 dg-ios-rot');

        player.fullScreen.request('browser');
        player.fullScreen.requestNative();
        ok(!container.classList.contains('dplayer-fulled') && !container.classList.contains('dg-ios-rot') && player._st.nativeEntered === 1,
            'PWA 齿轮 requestNative 先退网页全屏再拉起 iOS 原生全屏');
        player.fullScreen.cancel('browser');
        ok(player._st.nativeExited === 1, 'cancel 同时退出系统原生全屏');

        player.emit('destroy');
        ok(win.listenerCount('resize') === 0 && win.listenerCount('orientationchange') === 0, 'destroy 清理 resize/orientationchange 监听');
    }

    // 5b) iPhone 普通 Chrome / Safari 标签页：默认全屏走系统原生全屏，齿轮进「弹幕横屏全屏」带自动 90° 旋转，再点全屏钮直接退出
    {
        let portrait = true;
        const win = Object.assign(makeTarget(), {
            navigator: { userAgent: IPHONE_UA, standalone: false },
            matchMedia: (q) => ({ matches: q === '(orientation: portrait)' ? portrait : false }),
            innerWidth: 390, innerHeight: 844
        });
        const doc = Object.assign(makeTarget(), { documentElement: {} });
        const container = { classList: makeClassList([]) };
        const player = makeMockPlayer(container);

        ok(dgIosFs.install(player, container, win, doc) === true && player.fullScreen._dgIosMode === 'browser-native',
            'iPhone 普通浏览器装上 browser-native 分流模式');
        // 点右下角全屏钮 → 直接走苹果系统原生全屏（彻底藏顶栏）
        player.fullScreen.toggle('browser');
        ok(player._st.nativeEntered === 1 && !container.classList.contains('dplayer-fulled'),
            '普通标签页点全屏钮 → 走系统原生全屏（不进网页全屏）');
        player.fullScreen.cancel('browser');
        ok(player._st.nativeExited === 1, '可正常退出原生全屏');

        // 齿轮里点「弹幕横屏全屏」(request('web')) → 进网页全屏 + 自动 CSS 90° 横屏
        player.fullScreen.request('web');
        ok(container.classList.contains('dplayer-fulled') && container.classList.contains('dg-ios-rot') && player._st.nativeEntered === 1,
            '普通标签页齿轮点「弹幕横屏全屏」→ 进网页全屏 + 挂 dg-ios-rot');
        // 物理横屏同样自动取消旋转
        portrait = false;
        win.dispatch('orientationchange', {});
        ok(container.classList.contains('dplayer-fulled') && !container.classList.contains('dg-ios-rot'), '普通标签页弹幕全屏物理横屏自动取消旋转');
        portrait = true;
        win.dispatch('resize', {});
        ok(container.classList.contains('dg-ios-rot'), '转回竖屏恢复旋转');
        // 在弹幕横屏全屏下点右下角全屏钮 → 直接退出弹幕全屏，不意外拉起原生播放器！
        player.fullScreen.toggle('browser');
        ok(!container.classList.contains('dplayer-fulled') && !container.classList.contains('dg-ios-rot') && player._st.nativeEntered === 1,
            '弹幕横屏全屏下点右下角全屏钮直接退出，不跳进原生播放器');

        player.emit('destroy');
        ok(win.listenerCount('resize') === 0 && win.listenerCount('orientationchange') === 0, '普通标签页 destroy 清理监听');
    }

    // 5c) iPadOS 有 webkitRequestFullscreen → 不改 fullScreen
    const ipadFs = { request() { }, cancel() { }, toggle() { }, isFullScreen() { return false; } };
    const origIpadToggle = ipadFs.toggle;
    const ipadRes = dgIosFs.install(
        { fullScreen: ipadFs, on() { } },
        { classList: makeClassList([]) },
        { navigator: { userAgent: IPAD_UA } },
        { documentElement: { webkitRequestFullscreen() { } } }
    );
    ok(ipadRes === false && ipadFs.toggle === origIpadToggle, 'iPadOS 不修改 fullScreen，保持原样');
}

// ⑥ 样式、接线与 seek-preview.js 检查
console.log('⑥ CSS / 接线 / seek-preview.js 检查');
{
    ok(HTML.includes('height: 100dvh !important;'), '网页全屏适配 100dvh（不被 iOS Safari 地址栏遮挡）');
    ok(HTML.includes('html:has(.dplayer-fulled) .player-box') && HTML.includes('body.dplayer-fullscreen-active .detail-overlay > .close-btn'),
        '修复默认主题 .player-box z-index:30 困住网页全屏及关闭钮遮挡问题');
    ok(HTML.includes('#dplayer.dplayer-fulled.dg-ios-rot') && HTML.includes('rotate(90deg) !important'), 'CSS 包含 90° 旋转全屏规则');
    ok(HTML.includes("row('nativefull', '系统原生全屏'") && HTML.includes("key === 'nativefull'") && HTML.includes("'弹幕横屏全屏'") && HTML.includes("'退出弹幕全屏'"), 'iPhone PWA 保留原生全屏，普通标签页齿轮提供「弹幕横屏全屏」');
    ok(HTML.includes('dgIosFs.install(dp, document.getElementById(\'dplayer\'), window, document)'), '播放器初始化后安装 dgIosFs');
    ok(HTML.includes('libs/js/seek-preview.js?v=2') && SW.includes("'./libs/js/seek-preview.js?v=2'"), 'seek-preview.js?v=2 与 sw.js 版本对齐');
    ok(SP.includes("classList.contains('dg-ios-rot')"), 'seek-preview.js 已适配 dg-ios-rot 旋转坐标');
}

console.log(`\n${fail ? '✗' : '✓'} ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
