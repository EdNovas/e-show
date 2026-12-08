#!/usr/bin/env node
// 🔓 开放访问下弹幕只给登录的人:node scripts/danmaku-gate-test.mjs
//  ① 服务器闸门(两个后端的 dmOpenGate / danmakuLoginOk 在沙箱里真跑):开放访问关着一律放行;开着且有账号可登 → 要有效、没被封的令牌
//     (原型键 / 非字符串都不算);开着却没账号可登 → 放行;运行时开关 openAccessOn 有就听它的
//  ② 接线:两个后端的闸门都在读缓存 / 回源配额 / 回源之前
//  ③ 端到端(假 danmu_api,零外网):没登录回 needLogin + 空列表 + no-store、一次都不回源;登录令牌照常拿到;缓存里有了也不漏给没登录的;
//     开放访问关着(含整站登录墙、分享试看)跟以前一样不要令牌;api/index.js 同口径
//  ④ 前端:_dmBackend.read 带上令牌(没令牌地址不变;日期式集名的 d: 也照拼)、needLogin 隔 5 秒重要最多 3 次后说"登录状态还没确认";
//     _buildDanmakuOption 没登录不挂弹幕;_dgNeedLogin('danmaku') 的文案;弹幕设置按钮 / 手机齿轮菜单换成「登录后看弹幕」
// 改弹幕端点、开放访问开关、_dmBackend、弹幕入口后必跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const norm = (t) => t.split('\r\n').join('\n');
const SJ = norm(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'));
const AJ = norm(fs.readFileSync(path.join(ROOT, 'api/index.js'), 'utf8'));
const HTML = norm(fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const one = (src, re) => { const m = re.exec(src); return m ? m[0] : ''; };
const block = (src, head) => { const i = src.indexOf(head); if (i < 0) return ''; const j = src.indexOf('\n});', i); return j < 0 ? '' : src.slice(i, j + 4); };
const ROUTE = "app.get('/api/danmaku/v3/', async (req, res) => {";
const GATE_LINE = 'if (!danmakuLoginOk(req)) return res.json(Object.assign({}, empty, { needLogin: true }));';

console.log('① 服务器闸门(沙箱)');
const S = { gate: one(SJ, /function dmOpenGate\(\) \{[^\n]*\}/), ok: one(SJ, /function danmakuLoginOk\(req\) \{[\s\S]*?\n\}/), own: one(SJ, /const ownToken = (?:\(token\) => \{\n[\s\S]*?\n\};|[^\n]*;)/) };
const A = { gate: one(AJ, /function dmOpenGate\(\) \{[^\n]*\}/), ok: one(AJ, /function danmakuLoginOk\(req\) \{[\s\S]*?\n\}/) };
ok(S.gate && S.ok && S.own && A.gate && A.ok, '两个后端都找得到 dmOpenGate / danmakuLoginOk(server.js 还有 ownToken)', Object.keys(S).filter(k => !S[k]).concat(Object.keys(A).filter(k => !A[k]).map(k => 'api:' + k)));
const ALICE = sha('alice'), BANNED = sha('banned');
const mkMap = () => { const m = Object.create(null); m[ALICE] = { index: 1 }; m[BANNED] = { index: 2 }; return m; };
// o: { open, acc, rt(运行时开关,undefined = 没有 openAccessOn), accThrows }
const serverGate = (o) => {
    const ctx = { PASSWORD_HASH_MAP: mkMap(), isBanned: t => t === BANNED, accountsExist: () => { if (o.accThrows) throw new Error('x'); return !!o.acc; } };
    // server.js 现在一定有运行时开关 openAccessOn(后台可改);没给 rt 就按 open 当它的值
    ctx.openAccessOn = () => (o.rt !== undefined ? o.rt : !!o.open);
    return vm.runInNewContext(S.own + '\n' + S.gate + '\n' + S.ok + '\n;danmakuLoginOk', ctx);
};
const apiGate = (o) => {
    const ctx = { PASSWORD_HASH_MAP: mkMap(), accountsExist: () => !!o.acc };
    if (o.open !== undefined) ctx.OPEN_ACCESS = o.open;
    if (o.rt !== undefined) ctx.openAccessOn = () => o.rt;
    return vm.runInNewContext(A.gate + '\n' + A.ok + '\n;danmakuLoginOk', ctx);
};
const q = (token) => ({ query: token === undefined ? {} : { token } });
if (S.ok && A.ok) {
    for (const [name, G, banned] of [['server.js', serverGate, true], ['api/index.js', apiGate, false]]) {
        const off = G({ open: false, acc: true });
        ok(off(q()) && off(q('')) && off(q('constructor')), name + ':开放访问关着 → 一律放行(老行为;整站登录墙另管)');
        const noAcc = G({ open: true, acc: false });
        ok(noAcc(q()), name + ':开着但没账号可登 → 放行(没人能登录,不能把弹幕全关了)');
        const on = G({ open: true, acc: true });
        ok(!on(q()) && !on(q('')) && !on(q('nope')), name + ':开着 + 有账号可登:没令牌 / 无效令牌 → 不给');
        ok(!on(q('constructor')) && !on(q('__proto__')) && !on(q('toString')) && !on(q('hasOwnProperty')), name + ':原型键不算令牌');
        ok(!on(q([ALICE])) && !on(q({ x: 1 })), name + ':?token[]= 这种非字符串不算');
        ok(on(q(ALICE)), name + ':有效令牌放行');
        if (banned) ok(!on(q(BANNED)), name + ':被封的令牌不给');
        ok(G({ open: false, rt: true, acc: true })(q()) === false && G({ open: true, rt: false, acc: true })(q()) === true, name + ':有运行时开关 openAccessOn 就听它的(常量不算数)');
        ok(G({ rt: true, acc: true })(q()) === false && G({ acc: true })(q()) === true, name + ':OPEN_ACCESS 常量没了也不抛(没有运行时开关时当关着)');
    }
    ok(serverGate({ open: true, accThrows: true })(q()) === true, 'server.js:判断抛错 → 照老样子放行(不能因为这道门整站没弹幕)');
}

console.log('② 接线');
for (const [name, src, reads] of [['server.js', SJ, ['danmakuStore.get(', 'danmakuCache.get(', 'danmakuBudgetOk(req)', 'fetchDanmakuFresh(']], ['api/index.js', AJ, ['danmakuCache.get(', 'danmakuBudgetOk(req)', 'fetchDanmakuFromInstance(']]]) {
    const r = block(src, ROUTE);
    const g = r.indexOf(GATE_LINE);
    ok(r && g > 0, name + ':弹幕端点里有闸门');
    ok(reads.every(k => r.indexOf(k) > g), name + ':闸门在读缓存 / 回源配额 / 回源之前', reads.filter(k => !(r.indexOf(k) > g)));
    ok(r.indexOf("res.set('Cache-Control', 'no-store');") >= 0 && r.indexOf("res.set('Cache-Control', 'no-store');") < g, name + ':needLogin 回包是 no-store(先设了 no-store 才判)');
    ok(src.indexOf('function danmakuLoginOk(req)') < src.indexOf(ROUTE), name + ':闸门函数定义在路由前');
}

console.log('③ 端到端');
{
    const calls = { n: 0 };
    const upstream = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        res.setHeader('Content-Type', 'application/json');
        if (u.pathname === '/tk/api/v2/search/episodes') {
            const anime = u.searchParams.get('anime') || '';
            return res.end(JSON.stringify({ animes: [{ animeTitle: anime + '(2026)【国产剧】from youku', episodes: [1, 2, 3].map(n => ({ episodeId: 9000 + n, episodeTitle: '【youku】 第' + n + '集', url: 'https://v.youku.com/v_show/id_' + encodeURIComponent(anime) + '_' + n + '.html' })) }] }));
        }
        if (u.pathname === '/tk/api/v2/comment') {
            calls.n++;
            return res.end(JSON.stringify({ count: 80, comments: Array.from({ length: 80 }, (_, i) => ({ p: `${i},1,16777215,[youku]`, m: 'dm' + i })) }));
        }
        res.statusCode = 404; res.end('{}');
    });
    await new Promise(r => upstream.listen(0, '127.0.0.1', r));
    const upPort = upstream.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-gate-'));
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'api'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'api/index.js'), path.join(tmp, 'api/index.js'));
    for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
    fs.mkdirSync(path.join(tmp, 'public'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'public/index.html'));
    fs.writeFileSync(path.join(tmp, 'db.json'), JSON.stringify({ sites: [] }));
    const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
    const BASE_ENV = {
        NODE_PATH, DANMU_API_URL: 'http://127.0.0.1:' + upPort, DANMU_API_TOKEN: 'tk', ACCESS_PASSWORD: '', OPEN_ACCESS: '', ADMIN_TOKEN: '', SHARE_TRIAL_MINUTES: '',
        LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', CORS_PROXY_URL: '', REMOTE_DB_URL: '', DANMU_API_SINGLE_INSTANCE: '', VERCEL: '', TMDB_API_KEY: '', SITE_URL: '',
        FAV_CHECK_DISABLE: '1', CF_AI_ACCOUNT_ID: '', CF_AI_TOKEN: '', CACHE_TYPE: 'memory'
    };
    let srv = null, port = 0, log = '';
    const start = async (args, env, probe) => {
        port = 20000 + Math.floor(Math.random() * 20000);
        srv = spawn(process.execPath, args(port), { cwd: tmp, env: Object.assign({}, process.env, BASE_ENV, { PORT: String(port) }, env || {}), stdio: ['ignore', 'pipe', 'pipe'] });
        log = '';
        srv.stdout.on('data', d => { log += d; });
        srv.stderr.on('data', d => { log += d; });
        for (let i = 0; i < 150; i++) {
            await sleep(100);
            try { const r = await fetch(`http://127.0.0.1:${port}${probe}`); if (r.status < 500) return; } catch (e) { }
        }
        throw new Error('后端没起来:\n' + log.slice(-1500));
    };
    const stop = async () => { if (!srv) return; const p = new Promise(r => srv.once('exit', r)); srv.kill(); await p; srv = null; };
    const get = async (id, token) => {
        const r = await fetch(`http://127.0.0.1:${port}/api/danmaku/v3/?id=${encodeURIComponent(id)}` + (token === undefined ? '' : '&token=' + encodeURIComponent(token)));
        const j = await r.json();
        return { j, n: (j.data || []).length, cc: r.headers.get('cache-control') || '' };
    };
    const brief = (a) => ({ n: a.n, needLogin: a.j.needLogin, why: a.j.why, pending: a.j.pending, cc: a.cc, calls: calls.n });
    const SERVER = () => ['server.js'], API = (p) => ['-e', `require('./api/index.js').listen(${p})`];
    let k = 0;
    const nid = () => '闸门测试' + (++k) + '|第01集|v5|k:tv|y:2026|n:3';
    try {
        await start(SERVER, { OPEN_ACCESS: '1', ACCESS_PASSWORD: 'mainpw,alice' }, '/api/debug');
        const ID = nid();
        let a = await get(ID);
        ok(a.j.code === 0 && a.n === 0 && a.j.needLogin === true && /no-store/.test(a.cc) && calls.n === 0, 'server.js 开放访问 + 配了密码:没登录 → needLogin + 空列表 + no-store,不回源', brief(a));
        a = await get(ID, 'constructor');
        ok(a.n === 0 && a.j.needLogin === true && calls.n === 0, '…原型键令牌一样不给');
        a = await get(ID, ALICE);
        ok(a.n === 80 && !a.j.needLogin && calls.n === 1, '…登录令牌照常拿到弹幕(回源一次)', { n: a.n, calls: calls.n });
        a = await get(ID);
        ok(a.n === 0 && a.j.needLogin === true && /no-store/.test(a.cc) && calls.n === 1, '…服务器缓存里有了也不漏给没登录的', { n: a.n, cc: a.cc });
        a = await get(ID, sha('mainpw'));
        ok(a.n === 80 && calls.n === 1, '…主密码令牌命中缓存,不再回源', { n: a.n, calls: calls.n });
        await stop();

        await start(SERVER, { OPEN_ACCESS: '1', ACCESS_PASSWORD: '' }, '/api/debug');
        const c0 = calls.n;
        a = await get(nid());
        ok(a.n === 0 && a.j.needLogin === true && calls.n === c0, 'server.js 开放访问 + 只有 VPN 账号:没登录 → needLogin,不回源', brief(a));
        a = await get(nid(), 'v2board_' + sha('nobody@example.com'));
        ok(a.n === 0 && a.j.needLogin === true && calls.n === c0, '…没登记过的机场令牌不给');
        await stop();

        for (const [label, env] of [['关着 + 配了密码(整站登录墙、分享试看)', { ACCESS_PASSWORD: 'mainpw', OPEN_ACCESS: '' }], ['关着(OPEN_ACCESS=0)+ 没密码', { ACCESS_PASSWORD: '', OPEN_ACCESS: '0' }]]) {
            await start(SERVER, env, '/api/debug');
            a = await get(nid());
            ok(a.n === 80 && !('needLogin' in a.j), 'server.js 开放访问' + label + ':不带令牌照旧有弹幕(老行为)', brief(a));
            a = await get(nid(), 'garbage');
            ok(a.n === 80, '…带个无效令牌也照旧');
            await stop();
        }

        await start(API, { OPEN_ACCESS: '1', ACCESS_PASSWORD: 'alice' }, '/api/debug');
        const c1 = calls.n, AID = nid();
        a = await get(AID);
        ok(a.n === 0 && a.j.needLogin === true && /no-store/.test(a.cc) && calls.n === c1, 'api/index.js 开放访问 + 配了密码:没登录 → needLogin,不回源', brief(a));
        a = await get(AID, ALICE);
        ok(a.n === 80 && !a.j.needLogin, '…登录令牌照常拿到', { n: a.n });
        a = await get(AID);
        ok(a.n === 0 && a.j.needLogin === true, '…缓存里有了也不漏给没登录的');
        await stop();
        await start(API, { OPEN_ACCESS: '1', ACCESS_PASSWORD: '' }, '/api/debug');
        a = await get(nid());
        ok(a.n === 80 && !a.j.needLogin, 'api/index.js 开了却没配密码(没账号可登):照旧有弹幕', { n: a.n });
        await stop();
        await start(API, { OPEN_ACCESS: '', ACCESS_PASSWORD: 'alice' }, '/api/debug');
        a = await get(nid());
        ok(a.n === 80 && !a.j.needLogin, 'api/index.js 开放访问关着:不带令牌照旧有弹幕', { n: a.n });
        await stop();
    } catch (e) {
        fail++; console.log('  ✗ 异常: ' + (e && e.stack || e) + '\n' + log.slice(-1500));
    } finally {
        await stop();
        upstream.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
    }
}

console.log('④ 前端');
{
    // _dmBackend.read 真跑(同 danmaku-load-test 的沙箱)
    const a = HTML.indexOf('        const _dmDatedRe =');
    const b0 = HTML.indexOf('        const _dmBackend = {', a);
    const b = HTML.indexOf('\n        };', b0);
    ok(a > 0 && b0 > a && b > b0, '找到 _dmDatedRe … _dmBackend');
    const code = HTML.slice(a, b + '\n        };'.length);
    let clock = 1e12;
    const timers = [], fetches = [], notices = [];
    let replies = [];
    const win = { vueApp: { syncToken: '' } };
    const ls = { v: null, getItem: () => ls.v };
    const dp = { danmaku: { showing: true }, notice: (t) => notices.push(t) };
    let videoDur = NaN;
    const ctx = vm.createContext({
        console, dp, window: win, localStorage: ls, dmAutoSrcOf: (d) => d.src || '', dmAlignAfterLoad: () => { }, dmAuto: { wake() { } },
        document: { querySelector: () => ({ duration: videoDur }) },
        Date: class extends Date { static now() { return clock; } },
        setTimeout: (f, ms) => { timers.push({ f, at: clock + ms }); return timers.length; },
        fetch: (url) => { fetches.push(url); const r = replies.shift() || { code: 0, data: [] }; return Promise.resolve({ ok: true, json: () => Promise.resolve(r) }); },
        decodeURIComponent, encodeURIComponent, isFinite,
    });
    vm.runInContext(code + "\n;globalThis.__B = _dmBackend; globalThis.__G = typeof dmLoginGate === 'function' ? dmLoginGate : () => 'missing';", ctx);
    const B = ctx.__B, G = ctx.__G;
    const flush = () => new Promise(r => setImmediate(r));
    const runTimers = async (adv) => { clock += adv; const due = timers.splice(0).filter(t => { if (t.at <= clock) return true; timers.push(t); return false; }); for (const t of due) t.f(); await flush(); await flush(); };
    const read = (id) => { const got = { ok: [], err: [] }; B.want = id; B.read({ url: '/api/danmaku/v3/?id=' + id, success: (l) => got.ok.push(l), error: (m) => got.err.push(m) }); return got; };
    const reset = () => { fetches.length = 0; timers.length = 0; notices.length = 0; };

    // 没令牌:地址跟以前一模一样
    reset(); replies = [{ code: 0, data: [[1, 0, 1, 'u', 'x']] }];
    let g = read('A%7C1');
    await flush(); await flush();
    ok(fetches[0] === '/api/danmaku/v3/?id=A%7C1' && g.ok.length === 1, '没登录(没令牌):请求地址不变', fetches);
    // 同步令牌
    win.vueApp.syncToken = 'tok&=1';
    reset(); replies = [{ code: 0, data: [[1, 0, 1, 'u', 'x']] }];
    g = read('A%7C2');
    await flush(); await flush();
    ok(fetches[0] === '/api/danmaku/v3/?id=A%7C2&token=tok%26%3D1' && g.ok.length === 1, '登录了:带上 &token=(转义过)', fetches);
    // 启动早期 syncToken 还空着:用本机存的登录令牌
    win.vueApp.syncToken = ''; ls.v = 'LS';
    reset(); replies = [{ code: 0, data: [] }];
    read('A%7C3');
    await flush(); await flush();
    ok(fetches[0] === '/api/danmaku/v3/?id=A%7C3&token=LS', 'syncToken 还没读进来:用本机存的 emax_auth_hash', fetches);
    ls.v = null; win.vueApp.syncToken = 'T';
    // 日期式集名:等时长后带 d: 再带令牌
    reset(); videoDur = 3600; replies = [{ code: 0, data: [] }];
    read(encodeURIComponent('综艺|第20261010期|v5'));
    await runTimers(200);
    ok(fetches.length === 1 && /%7Cd%3A3600&token=T$/.test(fetches[0]), '日期式集名:d:时长 照拼,令牌在最后', fetches);
    videoDur = NaN;
    // needLogin:隔 5 秒重要,最多 3 次,还不行就收尾 + 提示
    reset(); replies = [1, 2, 3, 4].map(() => ({ code: 0, version: 3, data: [], msg: '', needLogin: true }));
    g = read('N%7C1');
    await flush(); await flush();
    ok(fetches.length === 1 && !g.ok.length && timers.length === 1, 'needLogin:先不回调,等着重要');
    await runTimers(4999);
    ok(fetches.length === 1, '不到 5 秒不再要');
    await runTimers(1); await runTimers(5000); await runTimers(5000);
    ok(fetches.length === 4 && g.ok.length === 1 && g.ok[0].length === 0, '一共要 4 次(重要 3 次)就收尾:回调空列表', { f: fetches.length, ok: g.ok.length });
    ok(notices[0] === '登录状态还没确认，稍后重开本集再试', '…左上角说登录状态还没确认', notices);
    await runTimers(60000);
    ok(fetches.length === 4, '之后不再要');
    // needLogin 一次后令牌被认了 → 正常拿到
    reset(); replies = [{ code: 0, data: [], needLogin: true }, { code: 0, data: [[1, 0, 1, 'u', 'ok']] }];
    g = read('N%7C2');
    await flush(); await flush();
    await runTimers(5000);
    ok(fetches.length === 2 && g.ok.length === 1 && g.ok[0][0].text === 'ok' && !notices.length, '重要一次拿到弹幕:正常显示、不提示', { f: fetches.length, notices });
    // 本机根本没令牌:重要也没用,直接收尾
    win.vueApp.syncToken = '';
    reset(); replies = [{ code: 0, data: [], needLogin: true }];
    g = read('N%7C4');
    await flush(); await flush();
    await runTimers(20000);
    ok(fetches.length === 1 && g.ok.length === 1 && g.ok[0].length === 0, '本机没令牌:needLogin 不重要,直接回调空列表', { f: fetches.length, ok: g.ok.length });
    win.vueApp.syncToken = 'T';
    // 等着重要时换了集:不再要
    reset(); replies = [{ code: 0, data: [], needLogin: true }];
    g = read('N%7C3');
    await flush(); await flush();
    B.want = 'other';
    await runTimers(5000);
    ok(fetches.length === 1 && !g.ok.length, '等着重要时换了集:不再要、不回调');

    // dmLoginGate
    win.vueApp = { dgAnon: true, danmakuEnabled: true };
    ok(G() === true, 'dmLoginGate:开放访问没登录 + 站上开着弹幕 → 换成「登录后看弹幕」');
    win.vueApp = { dgAnon: false, danmakuEnabled: true };
    ok(G() === false, '…登录了 / 关闭模式 → 不换');
    win.vueApp = { dgAnon: true, danmakuEnabled: false };
    ok(G() === false, '…站上根本没弹幕 → 不换(不说"登录后看弹幕")');
    win.vueApp = null;
    ok(G() === false, '…页面还没就绪 → 不换');

    // _buildDanmakuOption
    const mb = (name) => { const i = HTML.indexOf('                ' + name + ' {'); if (i < 0) return null; const j = HTML.indexOf('\n                },', i); return HTML.slice(HTML.indexOf('{', i) + 1, j); };
    const bodyB = mb('_buildDanmakuOption()');
    ok(!!bodyB, '找到 _buildDanmakuOption');
    if (bodyB) {
        const fn = vm.runInNewContext('(function () {' + bodyB + '\n})', { encodeURIComponent });
        const me = (anon) => ({ _liveActive: false, danmakuEnabled: true, dgAnon: anon, currentGroup: { name: '剧' }, episodeList: [{ url: 'u', name: '第1集' }], currentUrl: 'u', _danmakuHints: () => '', _dmPickNow: () => null, commentsEnabled: true, ucWorkSig: () => '', syncToken: 'T' });
        ok(fn.call(me(true)) === null, '_buildDanmakuOption:开放访问没登录 → null(DPlayer 不挂弹幕,平台 / 用户弹幕都不要)');
        const opt = fn.call(me(false));
        ok(opt && opt.api === '/api/danmaku/' && /^%E5%89%A7%7C/.test(opt.id) && Array.isArray(opt.addition), '…登录了照常:api / id / 用户弹幕都在', opt);
        ok(bodyB.indexOf('if (this.dgAnon) return null;') > bodyB.indexOf('if (this._liveActive) return null;'), '…直播 / 没开弹幕的判断照旧在前');
    }
    // _dgNeedLogin('danmaku')
    const bodyN = mb('_dgNeedLogin(kind)');
    ok(!!bodyN, '找到 _dgNeedLogin');
    if (bodyN) {
        const ss = {}, opened = [];
        const fn = vm.runInNewContext('(function (kind) {' + bodyN + '\n})', {
            window: { dgOpenLoginFor: (k) => opened.push(k) },
            document: { getElementById: () => null, fullscreenElement: null, webkitFullscreenElement: null, hidden: false },
            sessionStorage: { getItem: k => ss[k] || null, setItem: (k, v) => { ss[k] = v; } }, setTimeout: () => 1, clearTimeout: () => { }, dp: null
        });
        const me = (anon) => ({ dgAnon: anon, dgNl: { show: false, kind: '', msg: '' }, isTVMode: false, dgNlClose() { }, showMiniToast() { }, promptLogin() { } });
        const x = me(true);
        ok(fn.call(x, 'danmaku') === true && opened[0] === 'danmaku' && /danmaku: '登录后看弹幕，和大家一起追剧'/.test(bodyN), "_dgNeedLogin('danmaku'):直接出登录框(高亮「弹幕 · 倍速 · 投屏」),文案表里有「登录后看弹幕，和大家一起追剧」", opened);
        const y = me(true);
        fn.call(y, 'danmaku');
        ok(fn.call(y, 'danmaku') === true && opened.length === 3, '…是用户点的那种:每次点都出登录框(不按会话只出一次)');
        ok(fn.call(me(false), 'danmaku') === false, '…登录了什么都不做');
    }
    // 入口:桌面弹幕设置按钮 / 手机齿轮菜单
    ok(/<div class="dplayer-icon dplayer-dmset-icon" data-balloon="\$\{dmLoginGate\(\) \? '登录后看弹幕' : '弹幕设置'\}"/.test(HTML), '桌面:弹幕设置按钮没登录时提示「登录后看弹幕」');
    ok(/if \(btn\) btn\.addEventListener\('click', \(e\) => \{\s*e\.stopPropagation\(\);[\s\S]{0,200}if \(dmLoginGate\(\)\) \{ panel\.style\.display = 'none'; try \{ window\.vueApp\._dgNeedLogin\('danmaku'\); \} catch \(err\) \{ \} return; \}\s*const willOpen/.test(HTML),
        '…点了出登录提示,不开面板(在判开关面板之前)');
    ok(/if \(hasDm\) \{[\s\S]{0,900}\}\s*if \(!hasDm && dmLoginGate\(\)\) html \+= row\('dmlogin', '登录后看弹幕'/.test(HTML), '手机齿轮菜单:没有弹幕模块且没登录 → 一行「登录后看弹幕」');
    ok(/\} else if \(key === 'dmlogin'\) \{\s*this\._dgNeedLogin\('danmaku'\);\s*\} else if \(key === 'frame'\)/.test(HTML), '…点了(关菜单后)出登录提示');
    ok(/closeGear\(\);\s*if \(key === 'dmsend'\)/.test(HTML), '…dmlogin 走在 closeGear() 之后的分支里');
    ok((HTML.match(/(?:this|window\.vueApp)\._dgNeedLogin\('danmaku'\)/g) || []).length === 2, "_dgNeedLogin('danmaku') 只在这两个入口调");
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
