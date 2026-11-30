#!/usr/bin/env node
// 电视版真机冒烟测试:adb 连电视盒子 / Google TV,装着「E视界 调试」(debug 包,包名 com.ednovas.donguatv.debug,WebView 可远程调试)。
// 按真遥控器键(adb input keyevent)走一遍:开 App → 首页方向键 → 搜索 → 结果 → 详情 → 播放(画面时间真在走)→ 控制栏 → 下一集
// → 主页键(退到桌面声音要停)→ 回到 App → 一路按返回直到退出。每一步截屏,出错的那步停下。
//
//   node scripts/tv-device-test.mjs --serial 192.168.4.26:38885
//   可选:--pkg 包名(默认 com.ednovas.donguatv.debug)  --q 搜索首字母(默认 QYN)  --out 截图目录  --url 换成别的地址(比如局域网里的开发服务器)
//
// 打 debug 包:见 android-build-ci 记的本机打包流程,gradlew assembleDebug;android/app/build.gradle 的 debug 加了 .debug 后缀,能和正式版并存。
// 电视上第一次连:设置 → 系统 → 关于 → 连按「Android TV OS 版本」7 次 → 开发者选项 → 打开 USB 调试 / 无线调试。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i++) { const a = process.argv[i]; if (a.startsWith('--')) { const v = process.argv[i + 1]; if (v && !v.startsWith('--')) { args[a.slice(2)] = v; i++; } else args[a.slice(2)] = true; } }
const SERIAL = args.serial || process.env.TV_SERIAL || '';
const PKG = args.pkg || 'com.ednovas.donguatv.debug';
const ACT = PKG + '/com.ednovas.donguatv.MainActivity';
const Q = String(args.q || 'QYN').toUpperCase();
const PORT = +(args.port || 9334);
const OUT = args.out || path.join(os.tmpdir(), 'tv-device-test', new Date().toISOString().replace(/[:.]/g, '-'));
const ADB = process.env.ADB || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'Android/Sdk/platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
fs.mkdirSync(OUT, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const adb = (...a) => execFileSync(ADB, (SERIAL ? ['-s', SERIAL] : []).concat(a), { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60000 }).trim();
const KEY = { up: 19, down: 20, left: 21, right: 22, ok: 23, back: 4, home: 3, menu: 82 };
async function key(name, n = 1) { for (let i = 0; i < n; i++) { adb('shell', 'input', 'keyevent', String(KEY[name])); await sleep(350); } }
let shotN = 0;
function shot(name) {
    const f = path.join(OUT, String(++shotN).padStart(2, '0') + '-' + name + '.png');
    try { fs.writeFileSync(f, execFileSync(ADB, (SERIAL ? ['-s', SERIAL] : []).concat(['exec-out', 'screencap', '-p']), { maxBuffer: 64 << 20, timeout: 30000 })); } catch (e) { return '(截屏失败 ' + e.message + ')'; }
    return f;
}
function resumedActivity() {
    const s = adb('shell', 'dumpsys', 'activity', 'activities');
    const m = s.match(/(?:topResumedActivity|mResumedActivity|ResumedActivity)[:=]\s*ActivityRecord\{[^}]*?\s(\S+\/\S+)/);
    return m ? m[1] : '';
}

// ---------- CDP(连 App 里 WebView 的 DevTools)----------
const errors = [];
let ws = null, wsUrl = '', cid = 0;
const pending = new Map();
async function connect() {
    for (let i = 0; i < 60; i++) {
        try {
            const list = await (await fetch('http://127.0.0.1:' + PORT + '/json')).json();
            const page = list.find(p => p.type === 'page' && /\/tv\//.test(p.url)) || list.find(p => p.type === 'page');
            if (page) {
                if (ws && wsUrl === page.webSocketDebuggerUrl && ws.readyState === 1) return;
                if (ws) try { ws.close(); } catch (e) { }
                wsUrl = page.webSocketDebuggerUrl;
                ws = new WebSocket(wsUrl);
                await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
                ws.onmessage = ev => {
                    const m = JSON.parse(ev.data);
                    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
                    if (m.method === 'Runtime.exceptionThrown') errors.push('[异常] ' + ((m.params.exceptionDetails.exception || {}).description || m.params.exceptionDetails.text).split('\n')[0]);
                    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('[console.error] ' + m.params.args.map(a => a.value != null ? a.value : a.description || '').join(' ').slice(0, 200));
                };
                ws.onclose = () => { ws = null; };
                await send('Runtime.enable');
                return;
            }
        } catch (e) { }
        await sleep(500);
    }
    throw new Error('连不上 WebView 的 DevTools(App 是 debug 包吗?)');
}
function send(method, params) { return new Promise((r, j) => { const i = ++cid; const t = setTimeout(() => { pending.delete(i); j(new Error('CDP 超时 ' + method)); }, 20000); pending.set(i, m => { clearTimeout(t); r(m); }); ws.send(JSON.stringify({ id: i, method, params })); }); }
async function js(expr) {
    for (let k = 0; k < 3; k++) {
        try {
            if (!ws || ws.readyState !== 1) await connect();
            const res = await send('Runtime.evaluate', { expression: '(function(){' + expr + '})()', returnByValue: true });
            if (res.result && res.result.exceptionDetails) return { __err: res.result.exceptionDetails.exception ? res.result.exceptionDetails.exception.description : res.result.exceptionDetails.text };
            return res.result && res.result.result ? res.result.result.value : undefined;
        } catch (e) { ws = null; await sleep(800); }
    }
    return { __err: 'evaluate 失败' };
}
async function waitFor(expr, ms, label) {
    const end = Date.now() + ms; let last;
    while (Date.now() < end) { last = await js(expr); if (last && !last.__err) return last; await sleep(700); }
    throw new Error('等不到:' + label + (last && last.__err ? '(' + last.__err + ')' : ''));
}
// 当前屏幕 / 焦点 / 焦点在不在画面里
const STATE = `var s=TV.current(),f=TV.focused(),r=f&&f.getBoundingClientRect();
return {scr:s&&s.name,stack:TV.stack().map(function(x){return x.name}),
 focus:f?(f.className+' '+(f.textContent||'').replace(/\\s+/g,' ').slice(0,30)):null,
 inView:!!(r&&r.width>0&&r.left>=-2&&r.top>=-2&&r.right<=innerWidth+2&&r.bottom<=innerHeight+2)};`;
const state = () => js(STATE);
// 模拟器(ro.kernel.qemu=1):安卓 7.1 电视镜像的 audioserver 一放声音就崩(AudioTrackShared Assertion failed),播放时钟走不动 ——
// 那里只能查「解码帧数在涨、没报错」,真机上查 currentTime 真在走
let EMU = false;
const PROG = 'var v=TV.$(".ply-v");return v?{t:v.currentTime,d:v.webkitDecodedFrameCount||0,p:v.paused,e:v.error&&v.error.code,w:v.videoWidth,h:v.videoHeight}:null';
async function waitPlaying(ms, label) {
    if (!EMU) return waitFor('var v=TV.$(".ply-v");return v&&v.currentTime>1&&!v.paused', ms, label);
    const d0 = (await js(PROG) || {}).d || 0;   // 换集时新的媒体管线会从 0 重新数
    return waitFor('var v=TV.$(".ply-v"),d=v&&(v.webkitDecodedFrameCount||0);return v&&!v.error&&(' + d0 + '>d?d>30:d>' + (d0 + 30) + ')', ms, label + '(模拟器:再解出 30 帧)');
}
const moved = (a, b) => EMU ? b.d - a.d : b.t - a.t;   // 真机:秒;模拟器:帧

// ---------- 步骤 ----------
const results = [];
let stepName = '';
async function step(name, fn) {
    stepName = name;
    const t0 = Date.now(), e0 = errors.length;
    try {
        const note = await fn();
        const f = shot(name.replace(/[\\/:*?"<>|\s]+/g, '_'));
        results.push({ name, ok: true, ms: Date.now() - t0, note: note || '', shot: f, errs: errors.slice(e0) });
        console.log('  ✓ ' + name + (note ? '  — ' + note : '') + '  (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)');
        return true;
    } catch (e) {
        const f = shot('FAIL-' + name.replace(/[\\/:*?"<>|\s]+/g, '_'));
        const st = await state().catch(() => null);
        results.push({ name, ok: false, ms: Date.now() - t0, note: e.message, shot: f, state: st, errs: errors.slice(e0) });
        console.log('  ✗ ' + name + '  — ' + e.message + '\n    状态:' + JSON.stringify(st) + '\n    截图:' + f);
        return false;
    }
}
const expectScr = async (name, ms = 8000) => waitFor('var s=TV.current();return s&&s.name===' + JSON.stringify(name) + '&&s.name', ms, '屏幕变成 ' + name);

async function main() {
    if (SERIAL && SERIAL.indexOf(':') > 0) { try { execFileSync(ADB, ['connect', SERIAL], { encoding: 'utf8', timeout: 15000 }); } catch (e) { } }
    console.log('设备:' + adb('shell', 'getprop', 'ro.product.model') + ' · Android ' + adb('shell', 'getprop', 'ro.build.version.release'));
    const wv = (adb('shell', 'dumpsys', 'webviewupdate').match(/Current WebView package \(name, version\): \(([^)]+)\)/) || [])[1];
    try { EMU = adb('shell', 'getprop', 'ro.kernel.qemu') === '1'; } catch (e) { }
    console.log('WebView:' + (wv || '?(安卓 7 读不到,看「启动 App」那行)') + ' · 包:' + PKG + ' · 截图:' + OUT + '\n');

    let ok = await step('启动 App', async () => {
        adb('shell', 'am', 'force-stop', PKG);
        adb('shell', 'am', 'start', '-n', ACT);
        let pid = '';
        for (let i = 0; i < 40 && !pid; i++) { await sleep(500); try { pid = adb('shell', 'pidof', PKG); } catch (e) { } }
        if (!pid) throw new Error('App 没起来');
        execFileSync(ADB, (SERIAL ? ['-s', SERIAL] : []).concat(['forward', 'tcp:' + PORT, 'localabstract:webview_devtools_remote_' + pid.split(/\s+/)[0]]));
        await connect();
        if (args.url) { await js('location.href=' + JSON.stringify(args.url) + ';return 1'); await sleep(1500); ws = null; await connect(); }
        const v = await waitFor('return window.TV&&TV.current()&&TV.current().name', 30000, '电视版启动(TV.current())');
        const app = await js('return {dgApp:!!window.DgApp,ver:window.DgApp&&DgApp.version&&DgApp.version(),noBackKey:TV.noBackKey,url:location.href,chrome:(navigator.userAgent.match(RegExp("Chrome.[0-9.]+"))||[""])[0]}');
        if (v !== 'home') throw new Error('起来的是「' + v + '」不是首页' + (v === 'login' ? '(要先在电视上登录调试版)' : ''));
        return 'App ' + app.ver + ' · WebView ' + app.chrome + ' · ' + app.url;
    });
    if (!ok) return;

    await step('首页:海报出来', async () => {
        const n = await waitFor('var n=TV.$$(\'[data-scr="home"] .card\').length;return n>=6&&n', 30000, '首页至少 6 张海报');
        return n + ' 张';
    });

    await step('首页:方向键走海报,焦点一直在画面里', async () => {
        const seen = [];
        for (const k of ['down', 'right', 'right', 'down', 'down', 'left', 'up', 'up', 'up']) {
            await key(k); await sleep(250);
            const s = await state();
            if (!s.focus) throw new Error('按 ' + k + ' 后没有焦点');
            if (!s.inView) throw new Error('按 ' + k + ' 后焦点跑出画面:' + s.focus);
            seen.push(s.focus.split(' ').slice(0, 2).join(' '));
        }
        const s = await state();
        if (!/\btab\b/.test(s.focus)) throw new Error('上到顶没回到顶栏:' + s.focus);
        return '';
    });

    ok = await step('进搜索(顶栏「搜索」+ OK)', async () => {
        await js('var t=TV.$(\'.tab[data-tab="search"]\');TV.focus(t);return 1');
        await key('ok');
        await expectScr('search');
    });
    if (!ok) return;

    await step('搜索:打首字母 ' + Q + ' 出联想', async () => {
        adb('shell', 'input', 'text', Q);
        const n = await waitFor('var a=TV.$$(\'[data-scr="search"] .sug-wait .sl-i\');return a.length&&a.map(function(x){return x.getAttribute("data-w")}).slice(0,3).join(" / ")', 20000, '联想列表');
        return n;
    });

    ok = await step('搜索:选第一个联想,出结果', async () => {
        await js('var a=TV.$(\'[data-scr="search"] .sug-wait .sl-i\')||TV.$(\'[data-scr="search"] .sl-go\');TV.focus(a);return 1');
        await key('ok');
        const n = await waitFor('var t=TV.$(\'[data-scr="search"] .sres-t .dim\');return t&&/共/.test(t.textContent)&&t.textContent', 60000, '搜索结果(「共 N 部」)');
        return n;
    });
    if (!ok) return;

    ok = await step('结果第一部 → 详情有线路', async () => {
        await js('TV.focus(TV.$(\'[data-scr="search"] .card\'));return 1');
        await key('ok');
        await expectScr('detail');
        const r = await waitFor('var e=TV.$(\'[data-scr="detail"]\'),w=TV.$(".dt-warn",e),p=TV.$(\'[data-act="play"]\',e);return w?{warn:w.textContent}:p?{play:p.textContent,eps:TV.$$(".ep",e).length}:null', 30000, '播放按钮或提示');
        if (r.warn) throw new Error('详情页说:' + r.warn);
        return r.play + (r.eps ? ' · ' + r.eps + ' 集' : '');
    });
    if (!ok) return;

    ok = await step('播放:画面时间在走', async () => {
        await js('TV.focus(TV.$(\'[data-scr="detail"] [data-act="play"]\'));return 1');
        await key('ok');
        await expectScr('player', 15000);
        await waitPlaying(60000, '开始播放(currentTime>1)');
        const a = await js(PROG);
        await sleep(8000);
        const b = await js(PROG), ttl = await js('return TV.$(".ply-ttl").textContent');
        if (b.e) throw new Error('video.error = ' + b.e);
        if (EMU ? moved(a, b) < 40 : moved(a, b) < 5) throw new Error('8 秒只走了 ' + moved(a, b).toFixed(1) + (EMU ? ' 帧' : ' 秒') + '(卡住了?)');
        if (!b.w) throw new Error('没有画面(videoWidth=0)');
        return ttl + ' · ' + b.w + 'x' + b.h + ' · 8 秒' + (EMU ? '解码 ' + moved(a, b) + ' 帧(模拟器只查解码)' : '走了 ' + moved(a, b).toFixed(1) + ' 秒');
    });
    if (!ok) return;

    await step('控制栏:↓ 打开', async () => {
        await key('down');
        await waitFor('return TV.$(".ply").classList.contains("pnl-on")&&TV.focused()&&TV.focused().textContent', 4000, '控制栏');
        return (await js('return TV.$$(".pnl-tab").map(function(x){return x.textContent}).join(" · ")'));
    });

    const hasNext = await js('return !!TV.$(\'.pnl-tab[data-t="next"]\')');
    if (hasNext) {
        await step('控制栏:下一集', async () => {
            const t0 = await js('return TV.$(".ply-ttl").textContent');
            await js('TV.focus(TV.$(\'.pnl-tab[data-t="next"]\'));return 1');
            await key('ok');
            await waitFor('return TV.$(".ply-ttl").textContent!==' + JSON.stringify(t0) + '&&TV.$(".ply-ttl").textContent', 10000, '标题换到下一集');
            await waitPlaying(60000, '下一集开始播放');
            return t0 + ' → ' + (await js('return TV.$(".ply-ttl").textContent'));
        });
    } else {
        await step('控制栏:返回键收起', async () => {
            await key('back');
            await waitFor('return !TV.$(".ply").classList.contains("pnl-on")&&TV.current().name==="player"', 4000, '控制栏收起、还在播放页');
        });
    }

    await step('主页键:退到桌面,声音停', async () => {
        await key('home'); await sleep(3000);
        const act = resumedActivity();
        if (act.indexOf(PKG + '/') === 0) throw new Error('按主页键后前台还是 App:' + act);
        const a = await js(PROG);
        await sleep(4000);
        const b = await js(PROG);
        if (a && b && !b.p && moved(a, b) > (EMU ? 20 : 2)) throw new Error('退到桌面后视频还在播(4 秒走了 ' + moved(a, b).toFixed(1) + (EMU ? ' 帧' : ' 秒') + ',声音会继续)');
        return '前台:' + act + ' · paused=' + (b && b.p);
    });

    await step('回到 App:还在播放页', async () => {
        adb('shell', 'am', 'start', '-n', ACT); await sleep(2500);
        const act = resumedActivity();
        if (act.indexOf(PKG + '/') !== 0) throw new Error('App 没回到前台:' + act);
        const s = await state();
        if (s.scr !== 'player') throw new Error('回来不是播放页:' + JSON.stringify(s.stack));
        return s.stack.join(' > ');
    });

    await step('返回:播放 → 详情', async () => {
        await key('back');
        let s = await state();
        if (s.scr === 'player') { await key('back'); s = await state(); }   // 第一下可能是收起控制栏
        await expectScr('detail', 5000);
        return (await state()).stack.join(' > ');
    });
    await step('返回:详情 → 搜索结果', async () => {
        await key('back'); await expectScr('search', 5000);
        if (!(await js('return !!TV.$(\'[data-scr="search"] .card\')'))) throw new Error('搜索结果没了');
    });
    await step('返回:搜索结果 → 联想', async () => {
        await key('back'); await sleep(800);
        const r = await js('return {scr:TV.current().name,cards:!!TV.$(\'[data-scr="search"] .card\')}');
        if (r.scr !== 'search' || r.cards) throw new Error(JSON.stringify(r));
    });
    await step('返回:搜索 → 首页', async () => { await key('back'); await expectScr('home', 5000); });
    // 首页:焦点不在顶栏先回顶栏;在顶栏按一下 = 提示「再按一次返回键退出」,2.5 秒内再按 = 退出(像人一样连按,别隔太久)
    await step('返回:首页 → 提示再按一次 → 退出 App', async () => {
        await js('var t=TV.$(\'[data-scr="home"] .tab.on\');TV.focus(t);return 1');
        await key('back');
        const toast = await waitFor('var t=TV.$(".toast.show");return t&&t.textContent', 2000, '「再按一次返回键退出」提示');
        await key('back'); await sleep(2000);
        const act = resumedActivity();
        if (act.indexOf(PKG + '/') === 0) throw new Error('提示「' + toast + '」后再按返回还在 App 里');
        return toast + ' → 前台:' + act;
    });
}

main().catch(e => { console.log('脚本出错(' + stepName + '):' + e.stack); results.push({ name: stepName, ok: false, note: e.message }); }).finally(() => {
    const bad = results.filter(r => !r.ok);
    const allErrs = [...new Set(errors)];
    if (allErrs.length) console.log('\n页面报错 ' + allErrs.length + ' 条:\n' + allErrs.slice(0, 15).map(e => '  ' + e).join('\n'));
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ serial: SERIAL, pkg: PKG, results, errors: allErrs }, null, 2));
    console.log((bad.length ? '\nFAILED: ' : '\nALL PASSED: ') + (results.length - bad.length) + ' passed, ' + bad.length + ' failed · 截图和 report.json 在 ' + OUT);
    try { ws && ws.close(); } catch (e) { }
    process.exit(bad.length ? 1 : 0);
});
