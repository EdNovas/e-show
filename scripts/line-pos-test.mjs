#!/usr/bin/env node
// 换线路 / 续看接着放的位置(网页 _posNow / _posToPlay / _posLeft / 进度记忆 / 历史同步)。
//   插播是各线路自己加的,长短、位置都不一样:「如意」10 分钟处有 20 秒插播,剪掉以后放到正片 14:40,原时间轴是 15:00 ——
//   以前把 15:00 直接拿到没有插播的线路上放,就多跳 20 秒(反过来从干净的线路换到如意会倒回 20 秒)。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const DIR = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(DIR, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
const C = createRequire(import.meta.url)(path.join(ROOT, 'public/libs/js/ad-clip-core.js'));
let pass = 0, fail = 0;
const eq = (a, b, name) => { const x = JSON.stringify(a), y = JSON.stringify(b); if (x === y) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + '\n      得到 ' + x + '\n      应为 ' + y); } };
const ok = (v, name, info) => { if (v) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (info !== undefined ? '\n      ' + JSON.stringify(info) : '')); } };
// 取一个 Vue 方法(缩进 16 格,到同缩进的 },)
const meth = (name) => { const a = HTML.indexOf('\n                ' + name + '('); if (a < 0) return ''; const one = HTML.slice(a + 1, HTML.indexOf('\n', a + 1)); if (/\},\s*$/.test(one)) return one.trim().replace(/,$/, ''); const b = HTML.indexOf('\n                },', a); return HTML.slice(a + 1, b) + '\n                }'; };
const piece = (a, b) => { const i = HTML.indexOf(a), j = HTML.indexOf(b, i); if (i < 0 || j < 0) throw new Error('找不到 ' + a); return HTML.slice(i, j); };
const NAMES = ['_posNow', '_posOther', '_posToPlay', '_posLeft', '_playToMain', '_cutValid', '_hlsNow', '_cutToBase', '_cutToPlay', '_cutBaseDur'];
ok(NAMES.every(n => meth(n).trim().startsWith(n + '(')), '抽得出 ' + NAMES.join(' / '), NAMES.filter(n => !meth(n)));

// 一条线路:cuts = 播放前剪掉的插播(原时间轴);groups = 边放边跳认出来的(还留在清单里)
const CLOCK = piece('const dgHlsCur', '// </dg-hls-clock-core>'), DM = piece('const DM_OFF_MAX', 'const dmOffClamp');
const world = () => {
    const box = { AdClipCore: C, console: { log() { } } }; box.window = box; box.dp = null;
    const P = vm.runInNewContext(CLOCK + '\n' + DM + '\n({' + NAMES.map(meth).join(',\n') + '})', box);
    const app = Object.create(P);
    const on = (site, o = {}) => {   // 现在放的是哪条线路
        const hls = {}; box.dp = { video: { currentTime: 0, duration: o.dur || 2700, readyState: 4 }, plugins: { hls } };
        app._activeSite = site; app.currentSource = { site_key: site }; app._playToken = (app._playToken || 0) + 1;
        app._activeCut = o.cuts ? { owner: hls, cuts: o.cuts.map(([s, e]) => ({ start: s, end: e, dur: e - s })) } : null;
        const st = o.ads ? { live: false, multi: false, tok: app._playToken, groups: o.ads, res: o.res || {}, off: {}, skipped: o.skipped || {}, overrides: {} } : null;
        box.adClipSkip = { OPT: null, enabled: () => o.filter !== false, _cur: () => st };
    };
    return { app, on, box };
};
const RY = { cuts: [[600, 620]] };                    // 如意:10 分钟处 20 秒插播,播放前剪掉了
const near = (a, b) => Math.abs(a - b) < 0.01;

console.log('① 换线路');
{
    const { app, on } = world();
    on('rycj', RY); let p = app._posNow(880);          // 剪后 880 秒 = 正片 14:40
    eq([p.t, p.c, p.s], [900, 880, 'rycj'], '如意放到正片 880 秒:原时间轴 900、正片 880');
    on('zuid'); ok(near(app._posToPlay(p), 880), '换到没有插播的线路 → 接着 880 秒放,不再多跳 20 秒', app._posToPlay(p));
    on('suonizy', { cuts: [[600, 620]] }); ok(near(app._posToPlay(p), 880), '换到有同样插播、也剪掉了的线路 → 880', app._posToPlay(p));
    on('other', { cuts: [[300, 345]] }); ok(near(app._posToPlay(p), 880), '换到插播长短 / 位置都不一样、也剪掉了的线路 → 还是 880', app._posToPlay(p));
    on('zuid'); p = app._posNow(880); eq([p.t, p.c], [880, 880], '没有插播的线路:两个时间一样');
    on('rycj', RY); ok(near(app._posToPlay(p), 880), '从没有插播的线路换到如意 → 880(以前倒回 860)', app._posToPlay(p));
    on('rycj', RY); p = app._posNow(300); on('zuid'); ok(near(app._posToPlay(p), 300), '插播还没到:前后都一样');
}
{   // 同一条线路:按原时间轴
    const { app, on } = world();
    on('rycj', RY); const p = app._posNow(880);
    on('rycj', RY); ok(near(app._posToPlay(p), 880), '同一条线路重新起播 → 原位置');
    on('rycj'); ok(near(app._posToPlay(p), 900), '同一条线路、这次没剪成(插播还在清单里)→ 原时间轴 900,画面是同一处');
}
{   // 边放边跳的线路:插播还在清单里,跳过去的也要扣
    const { app, on } = world();
    const ads = [{ cc: 0, start: 0, end: 600 }, { cc: 1, start: 600, end: 620 }, { cc: 2, start: 620, end: 2700 }];
    on('rycj', { ads, skipped: { 1: ['1'] } }); const p = app._posNow(900);
    eq([p.t, p.c], [900, 880], '边放边跳(没预先剪):清单 900 秒 = 正片 880');
    on('zuid'); ok(near(app._posToPlay(p), 880), '…换到没有插播的线路 → 880');
    on('rycj', { ads, skipped: { 1: ['1'] }, filter: false }); eq(app._posNow(900).c, 900, '去广告关着:不知道有没有插播,不扣');
}

console.log('② 进度记忆 / 离结尾');
{
    const { app, on } = world();
    on('zuid');
    ok(near(app._posToPlay({ t: 900 }), 900) && near(app._posToPlay({ t: 900, c: 880 }), 900), '旧记录(没有正片时间 / 不知道是哪条线路)→ 照旧按原时间轴');
    on('rycj', RY); ok(near(app._posToPlay({ t: 900 }), 880), '…在剪过的线路上照旧换算');
    on('zuid', { dur: 2700 }); ok(near(app._posLeft({ t: 2640, c: 2620, s: 'rycj' }, 2700), 80), '离结尾按正片时间算(别的线路存的)');
    on('rycj', { cuts: [[600, 620]], dur: 2680 }); ok(near(app._posLeft({ t: 2640, c: 2620, s: 'rycj' }, 2680), 60), '同一条线路照旧按原时间轴算');
}

console.log('③ 接线');
{
    const n = (re) => (HTML.match(re) || []).length;
    const play = HTML.indexOf('this._activeSite = (_offCacheRec && _offCacheRec.siteKey) || (this.currentSource && this.currentSource.site_key)');
    ok(play > 0 && play < HTML.indexOf('this._dpSwitchHls(finalUrl,'), 'play() 换地址之前先记下在播的是哪条线路(离线副本按它下载时的线路)');
    eq([n(/const pos = \{ t: savedTime, c: savedData\.c, s: savedData\.s \}, playTime = this\._posToPlay\(pos\);/g), n(/safeSeek\(this\._posToPlay\(_sr\)\)|const t = this\._posToPlay\(_sr\);/g), n(/safeSeek\(this\._cutToPlay\(/g)], [2, 2, 0], '起播接位置的两处(新建 / 复用播放器)都按线路换算');
    ok(/time: Math\.floor\(currentTime\),\n\s*date: new Date\(\)\.toISOString\(\),\n\s*c: Math\.floor\(pos\.c\), s: pos\.s\n/.test(HTML), '存进度:原时间、正片时间、哪条线路');
    ok(/episodeName, currentTime, duration, this\.currentGroup, null, pos\.c\);/.test(HTML) && /\{ c: item\.progressMain, s: item\.lastSourceKey \}/.test(HTML), '观看历史带正片时间;别的设备拉下来写回进度记忆');
    // 换到别的线路的几条路:卡顿 / 出错 / 换到有最新一集的 / 时钟冻住重载
    eq(n(/this\._stallResume = [^\n]*this\._cutToBase\(/g), 0, '换线路时不再只带原时间轴');
    const TV = fs.readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8');
    ok(/c: Math\.floor\(main\), s: line\.key/.test(TV) && /rec\.c = item\.progressMain; rec\.s = item\.lastSourceKey;/.test(TV), '电视版存的格式一样(同一个进度键、同一份历史)');
}
{   // 历史条目真跑一遍
    const box = { console: { log() { } } }, P = vm.runInNewContext('({' + meth('addToWatchHistory') + '})', box);
    const app = Object.assign(Object.create(P), { trial: { on: false }, dgAnon: false, watchHistory: [], groupedList: [], currentSource: { site_key: 'rycj' }, _loadTombstones: () => ({}), _saveTombstones() { }, _saveHistory() { }, saveWatchHistory() { }, pushHistoryToServer() { }, _persistHistory() { } });
    box.localStorage = { setItem() { }, getItem: () => null };
    const add = (...a) => { try { app.addToWatchHistory(...a); } catch (e) { } return app.watchHistory[0] || {}; };
    let h = add('剧', '', '第1集', 900, 2720, null, null, 880); eq([h.progressTime, h.progressMain, h.lastSourceKey], [900, 880, 'rycj'], '历史条目:原时间 900、正片 880、线路');
    h = add('剧', '', '第1集', 2720, 2720, null); eq(['progressMain' in h, h.progress], [false, 100], '看完 / 不知道正片时间:不写这一项');
}
console.log('\n' + (fail ? 'FAILED: ' : 'ALL PASSED: ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
