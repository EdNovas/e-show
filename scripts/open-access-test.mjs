#!/usr/bin/env node
// 🔓 开放访问(OPEN_ACCESS)服务器侧回归:node scripts/open-access-test.mjs
//  ① 开关与两个判断:OPEN_ACCESS 用 envFlag 解析、定义在 envFlag 之后;accountsExist(站上有账号可登)/ wallOn(整站登录墙)在各种配置下的值
//  ② 接线:大家都在看 / 收藏 / 片单 / 评论的 authRequired 走 wallOn();扫码登录、片头标记两个闸门走 accountsExist()
//  ③ /api/auth/check(两个后端):开放访问关着 → 回包与老版逐字节一致;开着 → requirePassword:false + openAccess / loginAvailable、不试看
//  ④ aiCaller:有账号可登就要令牌(开放访问也一样;原型键不算令牌);没账号可登的站照旧放行
//  ⑤ /api/auth/verify(两个后端):绝不回不带 passwordHash 的 success:true;没配访问密码 → 失败
//  ⑥ 真服务器端到端(机场面板用进程内 axios 桩答,不碰外网):四种配置下的 /api/auth/check、扫码登录开没开、片头标记要不要令牌、
//     大家都在看要不要令牌、没配密码的站有人登过 VPN 账号后片头标记不再突然要令牌
//  ⑦ 后台随时开关(site_settings.open_access 盖过环境变量,不用重启)+ /api/auth/check 记访客、/api/auth/verify 只在真登录时记登录
// 改 OPEN_ACCESS / openAccessOn、/api/auth/*、aiCaller、各模块的 authRequired 后必跑。后台「开放 / SEO」页本身见 scripts/growth-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SJ = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').split('\r\n').join('\n');
const AJ = fs.readFileSync(path.join(ROOT, 'api/index.js'), 'utf8').split('\r\n').join('\n');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const v2t = email => 'v2board_' + sha(email.toLowerCase());

// 一段路由:从 app.get/post('...') 那一行到第一个顶格的 "});"
function block(src, head) {
    const i = src.indexOf(head);
    if (i < 0) return '';
    const j = src.indexOf('\n});', i);
    return j < 0 ? '' : src.slice(i, j + 4);
}
const one = (src, re) => { const m = re.exec(src); return m ? m[0] : ''; };
const mkRes = () => ({ code: 200, body: undefined, text: '', status(c) { this.code = c; return this; }, set() { return this; }, json(o) { this.body = o; this.text = JSON.stringify(o); return this; } });
const call = (h, req) => { const r = mkRes(); h(Object.assign({ body: {}, query: {}, headers: {} }, req), r); return r; };
const ENV_ON = ['1', 'true', 'TRUE', ' yes ', 'on', 'On'];
const ENV_OFF = [undefined, '', ' ', '0', ' 0 ', 'false', 'FALSE', 'no', 'off'];

// ---------- server.js 的几段 ----------
const S = {
    envFlag: one(SJ, /const envFlag = [^\n]*;/),
    open: one(SJ, /const OPEN_ACCESS_ENV = envFlag\('OPEN_ACCESS'\);/),
    openFn: one(SJ, /function openAccessOn\(\) \{[\s\S]*?\n\}/),
    v2b: one(SJ, /const V2BOARD_LOGIN = (?:true|false);/),
    acc: one(SJ, /function accountsExist\(\) \{[^\n]*\}/),
    wall: one(SJ, /function wallOn\(\) \{[^\n]*\}/),
    own: one(SJ, /const ownToken = (?:\(token\) => \{\n[\s\S]*?\n\};|[^\n]*;)/),
    ai: one(SJ, /function aiCaller\(req\) \{[\s\S]*?\n\}/),
    check: block(SJ, "app.get('/api/auth/check', (req, res) => {"),
    verify: block(SJ, "app.post('/api/auth/verify', (req, res) => {"),
};
// ---------- api/index.js(Vercel)的几段 ----------
const A = {
    open: one(AJ, /const OPEN_ACCESS = [^\n]*;/),
    acc: one(AJ, /const accountsExist = [^\n]*;/),
    check: block(AJ, "app.get('/api/auth/check', (req, res) => {"),
    verify: block(AJ, "app.post('/api/auth/verify', (req, res) => {"),
};
{
    const miss = Object.keys(S).filter(k => !S[k]).map(k => 'server.js:' + k).concat(Object.keys(A).filter(k => !A[k]).map(k => 'api/index.js:' + k));
    if (miss.length) {
        console.log('  ✗ 找不到要测的代码段(开放访问没接上?): ' + miss.join(', '));
        console.log(`\nFAILED: 0 passed, 1 failed`);
        process.exit(1);
    }
}
const BANNED = v2t('banned@example.com');
function serverPieces(env, passwords, opt) {
    opt = opt || {};
    const MAP = Object.create(null);
    passwords.forEach((p, index) => { MAP[sha(p)] = { index, syncEnabled: index > 0 }; });
    for (const t of opt.dyn || []) MAP[t] = { index: -1, syncEnabled: true };
    const code = [S.envFlag, S.open, S.openFn, S.v2b, S.acc, S.wall, S.own, S.ai,
        "const routes = Object.create(null); const app = { get: (p, h) => { routes['GET ' + p] = h; }, post: (p, h) => { routes['POST ' + p] = h; } };",
        S.check, S.verify, ';({ OPEN_ACCESS: OPEN_ACCESS_ENV, openAccessOn, accountsExist, wallOn, aiCaller, routes })'].join('\n');
    return vm.runInNewContext(code, {
        process: { env: env || {} }, ACCESS_PASSWORDS: passwords, PASSWORD_HASH_MAP: MAP,
        siteSettings: opt.settings === undefined ? null : opt.settings, trafficStats: opt.traffic === undefined ? null : opt.traffic,
        getClientIP: (req) => (req && req.ip) || '203.0.113.9',
        SHARE_TRIAL_SEC: opt.trial === undefined ? 300 : opt.trial, qrLogin: opt.qr === undefined ? {} : opt.qr,
        isBanned: t => t === BANNED, crypto, touchUser: () => { }, userStats: null, console, signupDays: () => 7
    });
}
// 老版 /api/auth/check 的回包(开放访问关着时必须逐字节一样)
const legacyCheck = (P, trial, qr) => JSON.stringify({ requirePassword: P.length > 0, multiUserMode: P.length > 1, v2boardEnabled: true, shareTrial: trial, qrLogin: !!qr && P.length > 0 });
const openCheck = (P, qr) => JSON.stringify({ requirePassword: false, multiUserMode: P.length > 1, v2boardEnabled: true, shareTrial: 0, qrLogin: !!qr, openAccess: true, loginAvailable: true, passwordLogin: P.length > 0, signupDays: 7 });

console.log('① 开关与两个判断');
{
    ok(Object.values(S).every(Boolean), 'server.js 里找得到 envFlag / OPEN_ACCESS_ENV / openAccessOn / V2BOARD_LOGIN / accountsExist / wallOn / ownToken / aiCaller / 两个认证路由',
        Object.keys(S).filter(k => !S[k]));
    ok(SJ.indexOf('const envFlag = ') >= 0 && SJ.indexOf('const envFlag = ') < SJ.indexOf("const OPEN_ACCESS_ENV = envFlag('OPEN_ACCESS');"), 'OPEN_ACCESS_ENV 定义在 envFlag 之后(envFlag 是 const,早了会 TDZ 起不来)');
    ok(SJ.split(/const OPEN_ACCESS\w*\s*=/).length === 2 && SJ.split('function openAccessOn(').length === 2, 'OPEN_ACCESS_ENV / openAccessOn 各只定义一次');
    ok(SJ.indexOf('let siteSettings = null;') >= 0 && SJ.indexOf('let siteSettings = null;') < SJ.indexOf("require('./lib/site-settings')")
        && SJ.indexOf('let trafficStats = null;') >= 0 && SJ.indexOf('let trafficStats = null;') < SJ.indexOf("require('./lib/traffic-stats')"),
        'siteSettings / trafficStats 先声明(let,早于创建),请求时现取不会 TDZ');
    const bare = SJ.split('\n').map(l => l.replace(/'[^']*'|`[^`]*`|"[^"]*"/g, '""').replace(/\/\/.*$/, '')).filter(l => /\bOPEN_ACCESS\b/.test(l));
    ok(bare.length === 0, '代码里不再直接读 OPEN_ACCESS 常量(一律 openAccessOn() 现取)', bare);
    ok(/const V2BOARD_LOGIN = true;/.test(SJ), '[v2board 分支] 机场登录一直开着');
    ok(ENV_ON.every(v => serverPieces({ OPEN_ACCESS: v }, []).OPEN_ACCESS === true), 'OPEN_ACCESS=1/true/yes/on(不分大小写、去空格)= 开');
    ok(ENV_OFF.every(v => serverPieces(v === undefined ? {} : { OPEN_ACCESS: v }, []).OPEN_ACCESS === false), '没填 / 空 / 0 / false / no / off = 关(和其它布尔开关一样走 envFlag)');
    const T = (P, on) => { const x = serverPieces(on ? { OPEN_ACCESS: '1' } : {}, P); return [x.accountsExist(), x.wallOn()]; };
    ok(JSON.stringify(T([], false)) === '[false,false]', '没密码、没开:没账号可登、没墙(前端不出登录页,VPN 账号也不算)', T([], false));
    ok(JSON.stringify(T(['a'], false)) === '[true,true]' && JSON.stringify(T(['a', 'b'], false)) === '[true,true]', '配了密码、没开:有账号、有墙(老行为)');
    ok(JSON.stringify(T([], true)) === '[true,false]', '没密码、开了:VPN 账号可登、没墙', T([], true));
    ok(JSON.stringify(T(['a', 'b'], true)) === '[true,false]', '配了密码、开了:有账号、没墙', T(['a', 'b'], true));
    ok([[], ['a'], ['a', 'b', 'c']].every(P => serverPieces({}, P).accountsExist() === P.length > 0 && serverPieces({ OPEN_ACCESS: '0' }, P).wallOn() === P.length > 0),
        '开放访问关着:accountsExist / wallOn 都正好等于"配了访问密码"(和改之前的判断一样)');
}

console.log('② 接线');
{
    ok(SJ.split('authRequired: () => wallOn(),').length - 1 === 5, '大家都在看 / 收藏 / 片单 / 热门片单 / 评论 五处 authRequired 都走 wallOn()');
    ok(!/authRequired: \(\) => ACCESS_PASSWORDS/.test(SJ), '没有还按 ACCESS_PASSWORDS 判的 authRequired');
    ok(/createQrLogin\(\{\s*enabled: \(\) => accountsExist\(\),\s*checkAuth: qrLoginAuth,/.test(SJ), '扫码登录:有账号可登就开(开放访问下 VPN 账号也能扫)');
    const i0 = SJ.indexOf('// ========== ⏭️ 跳过片头 API'), i1 = SJ.indexOf('// ========== 求片 API');
    const intro = i0 >= 0 && i1 > i0 ? SJ.slice(i0, i1) : '';
    ok(!!intro && !/Object\.keys\(PASSWORD_HASH_MAP\)\.length/.test(intro), '片头标记 / 包络上传不再看 PASSWORD_HASH_MAP 有没有条目(重启后谁登过会让它变)');
    ok(intro.split('if (accountsExist()) {').length - 1 === 2, '…两个写接口都改成有账号可登就要令牌');
    ok(/if \(ACCESS_PASSWORDS\.length && !Object\.prototype\.hasOwnProperty\.call\(PASSWORD_HASH_MAP, token\)\) return \{ status: 401/.test(S.ai)
        && /if \(accountsExist\(\) && !ownToken\(token\)\) return \{ status: 401/.test(S.ai), 'aiCaller:配了密码的那条原样留着,再加一条开放访问的');
    ok(/shareTrial: SHARE_TRIAL_SEC/.test(S.check) && /qrLogin: !!qrLogin && ACCESS_PASSWORDS\.length > 0/.test(S.check), '/api/auth/check 老回包那段原样留着');
}

console.log('③ /api/auth/check');
{
    let bad = [];
    for (const P of [[], ['a'], ['a', 'b']]) for (const trial of [0, 300, 7200]) for (const qr of [null, {}]) for (const v of ENV_OFF) {
        const x = serverPieces(v === undefined ? {} : { OPEN_ACCESS: v }, P, { trial, qr });
        const r = call(x.routes['GET /api/auth/check']);
        if (r.text !== legacyCheck(P, trial, qr)) bad.push({ P, trial, qr: !!qr, v, got: r.text });
    }
    ok(bad.length === 0, 'server.js 开放访问关着:回包与老版逐字节一致(各种密码数 / 试看 / 扫码模块在不在)', bad.slice(0, 3));
    bad = [];
    for (const P of [[], ['a'], ['a', 'b']]) for (const trial of [0, 300]) for (const qr of [null, {}]) for (const v of ENV_ON) {
        const x = serverPieces({ OPEN_ACCESS: v }, P, { trial, qr });
        const r = call(x.routes['GET /api/auth/check']);
        if (r.text !== openCheck(P, qr)) bad.push({ P, trial, qr: !!qr, v, got: r.text });
    }
    ok(bad.length === 0, 'server.js 开放访问开着:requirePassword:false、openAccess/loginAvailable:true、不试看、扫码登录看模块、passwordLogin 看有没有密码', bad.slice(0, 3));
    const r = call(serverPieces({ OPEN_ACCESS: '1' }, []).routes['GET /api/auth/check']);
    ok(r.body.requirePassword === false && r.body.v2boardEnabled === true && r.body.qrLogin === true && r.body.passwordLogin === false, '只有 VPN 账号的开放站:出机场登录 + 扫码,不出密码登录', r.body);
}

function apiPieces(env, passwords, trial) {
    const MAP = Object.create(null);
    passwords.forEach((p, index) => { MAP[sha(p)] = { index, syncEnabled: index > 0 }; });
    const code = [A.open, A.acc,
        "const routes = Object.create(null); const app = { get: (p, h) => { routes['GET ' + p] = h; }, post: (p, h) => { routes['POST ' + p] = h; } };",
        A.check, A.verify, ';({ OPEN_ACCESS, accountsExist, routes })'].join('\n');
    return vm.runInNewContext(code, { process: { env: env || {} }, ACCESS_PASSWORDS: passwords, PASSWORD_HASH_MAP: MAP, SHARE_TRIAL_SEC: trial === undefined ? 300 : trial, crypto });
}
{
    const sFlag = v => serverPieces(v === undefined ? {} : { OPEN_ACCESS: v }, []).OPEN_ACCESS;
    const aFlag = v => apiPieces(v === undefined ? {} : { OPEN_ACCESS: v }, []).OPEN_ACCESS;
    const vals = ENV_ON.concat(ENV_OFF, ['abc', 'nope', '2']);
    ok(vals.every(v => sFlag(v) === aFlag(v)), 'api/index.js 解析 OPEN_ACCESS 跟 server.js 的 envFlag 一样', vals.map(v => [v, sFlag(v), aFlag(v)]).filter(x => x[1] !== x[2]));
    ok(!/qr-login|\/api\/auth\/qr|qrLogin/.test(AJ) && !/v2board/i.test(A.check), 'Vercel 那份没有扫码 / 机场登录字段');
    const legacyApi = (P, t) => JSON.stringify({ requirePassword: P.length > 0, multiUserMode: P.length > 1, shareTrial: t });
    let bad = [];
    for (const P of [[], ['a'], ['a', 'b']]) for (const t of [0, 300]) for (const v of ENV_OFF) {
        const r = call(apiPieces(v === undefined ? {} : { OPEN_ACCESS: v }, P, t).routes['GET /api/auth/check']);
        if (r.text !== legacyApi(P, t)) bad.push({ P, t, v, got: r.text });
    }
    ok(bad.length === 0, 'api/index.js 开放访问关着:回包与老版逐字节一致', bad.slice(0, 3));
    bad = [];
    for (const P of [['a'], ['a', 'b']]) for (const v of ENV_ON) {
        const r = call(apiPieces({ OPEN_ACCESS: v }, P, 300).routes['GET /api/auth/check']);
        const want = JSON.stringify({ requirePassword: false, multiUserMode: P.length > 1, shareTrial: 0, openAccess: true, loginAvailable: true, passwordLogin: true });
        if (r.text !== want) bad.push({ P, v, got: r.text });
    }
    ok(bad.length === 0, 'api/index.js 开放访问开着(配了密码):不要求登录、可选登录、不试看', bad.slice(0, 3));
    const r0 = call(apiPieces({ OPEN_ACCESS: '1' }, [], 300).routes['GET /api/auth/check']);
    ok(r0.text === legacyApi([], 300), 'api/index.js 开了却没配密码(没账号可登):跟没开一样', r0.text);
}

console.log('④ aiCaller');
{
    const V = v2t('alice@example.com');
    const AI = (env, P, token, dyn) => serverPieces(env, P, { dyn }).aiCaller({ body: token === undefined ? {} : { token } });
    const st = x => (x ? x.status : 0);
    ok(st(AI({}, [])) === 0 && st(AI({}, [], 'whatever')) === 0, '没账号可登的站(没密码、没开):照旧谁都能用');
    ok(st(AI({}, [], BANNED)) === 403, '…被封的令牌照旧 403');
    ok(st(AI({}, ['a'])) === 401 && st(AI({}, ['a'], 'constructor')) === 401 && st(AI({}, ['a'], '__proto__')) === 401 && st(AI({}, ['a'], sha('a'))) === 0,
        '配了密码、没开:没令牌 / 原型键 401,有效令牌放行(老行为)');
    ok(st(AI({ OPEN_ACCESS: '1' }, [])) === 401 && st(AI({ OPEN_ACCESS: '1' }, [], 'constructor')) === 401 && st(AI({ OPEN_ACCESS: '1' }, [], 123)) === 401,
        '只有 VPN 账号的开放站:没登录 / 原型键 / 令牌不是字符串都 401(AI 是登录才有的)');
    ok(st(AI({ OPEN_ACCESS: '1' }, [], V, [V])) === 0 && st(AI({ OPEN_ACCESS: '1' }, [], V)) === 401, '…VPN 账号登记过的令牌放行,没登记的不认');
    ok(st(AI({ OPEN_ACCESS: '1' }, [], BANNED, [BANNED])) === 403, '…被封的 403');
    ok(st(AI({ OPEN_ACCESS: 'true' }, ['a', 'b'])) === 401 && st(AI({ OPEN_ACCESS: 'true' }, ['a', 'b'], sha('b'))) === 0, '配了密码的开放站:照样要登录');
}

console.log('⑤ /api/auth/verify');
{
    const V = v2t('alice@example.com');
    const bodies = [{}, { password: 'x' }, { password: '' }, { passwordHash: 'abc' }, { passwordHash: V }, { passwordHash: sha('x') }, { password: 'x', passwordHash: sha('x') }];
    const never = (r) => !(r.body && r.body.success === true && !(typeof r.body.passwordHash === 'string' && r.body.passwordHash));
    let bad = [];
    for (const env of [{}, { OPEN_ACCESS: '1' }]) for (const b of bodies) {
        const r = call(serverPieces(env, [], { dyn: [V] }).routes['POST /api/auth/verify'], { body: b });
        if (!(r.body && r.body.success === false && typeof r.body.message === 'string' && never(r))) bad.push({ env, b, got: r.body });
    }
    ok(bad.length === 0, 'server.js 没配访问密码:一律失败(带说明),不再回不带 passwordHash 的 success:true', bad.slice(0, 3));
    const pv = (env, b) => call(serverPieces(env, ['mainpw', 'alice'], { dyn: [V] }).routes['POST /api/auth/verify'], { body: b }).body;
    for (const env of [{}, { OPEN_ACCESS: '1' }]) {
        const a = pv(env, { password: 'alice' }), m = pv(env, { passwordHash: sha('mainpw') });
        ok(a.success === true && a.passwordHash === sha('alice') && a.syncEnabled === true && a.userIndex === 1
            && m.success === true && m.passwordHash === sha('mainpw') && m.syncEnabled === false && m.userIndex === 0,
            'server.js 配了密码' + (env.OPEN_ACCESS ? '(开放访问)' : '') + ':照旧能登,回 passwordHash', [a, m]);
        ok(pv(env, { passwordHash: 'constructor' }).success === false && pv(env, { password: 'nope' }).success === false && pv(env, {}).success === false,
            '…原型键 / 错密码 / 什么都没带:失败');
    }
    bad = [];
    for (const env of [{}, { OPEN_ACCESS: '1' }]) for (const b of bodies) {
        const r = call(apiPieces(env, [], 300).routes['POST /api/auth/verify'], { body: b });
        if (!(r.body && r.body.success === false && never(r))) bad.push({ env, b, got: r.body });
    }
    ok(bad.length === 0, 'api/index.js 没配访问密码:一律失败', bad.slice(0, 3));
    const av = call(apiPieces({}, ['mainpw', 'alice'], 300).routes['POST /api/auth/verify'], { body: { password: 'alice' } }).body;
    ok(av.success === true && av.passwordHash === sha('alice') && av.syncEnabled === true, 'api/index.js 配了密码:照旧能登', av);
}

console.log('⑥ 真服务器端到端');
{
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-open-'));
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
    fs.mkdirSync(path.join(tmp, 'public'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'public/index.html'));
    fs.writeFileSync(path.join(tmp, 'db.json'), JSON.stringify({ sites: [] }));
    // 机场面板桩:域名表 → 一个假面板;alice@example.com / pw 能登,getSubscribe 回不限时套餐
    fs.writeFileSync(path.join(tmp, 'v2b-stub.cjs'), String.raw`
const axios = require('axios');
const PANEL = 'https://panel.open-access.test';
const USERS = { 'tok-alice': 'alice@example.com' };
const og = axios.get.bind(axios), op = axios.post.bind(axios);
axios.get = async (url, cfg) => {
    url = String(url);
    if (/\/domains\.json$/.test(url)) return { data: [PANEL] };
    if (url.startsWith(PANEL + '/api/v1/user/getSubscribe')) {
        const email = USERS[(cfg && cfg.headers && cfg.headers.Authorization) || ''];
        if (!email) { const e = new Error('Request failed with status code 403'); e.response = { status: 403, data: { message: 'expired' }, headers: {} }; throw e; }
        return { data: { data: { plan_id: 1, expired_at: 0, u: 0, d: 0, transfer_enable: 0, email, plan: { name: 'test' } } } };
    }
    if (url.startsWith(PANEL + '/')) throw new Error('unexpected panel GET ' + url);
    return og(url, cfg);
};
axios.post = async (url, body, cfg) => {
    url = String(url);
    if (url === PANEL + '/api/v1/passport/auth/login') {
        if (body && body.email === 'alice@example.com' && body.password === 'pw') return { data: { data: { auth_data: 'tok-alice' } } };
        return { data: { data: null } };
    }
    if (url.startsWith(PANEL + '/')) throw new Error('unexpected panel POST ' + url);
    return op(url, body, cfg);
};
`);
    const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
    const start = async (env) => {
        const port = 20000 + Math.floor(Math.random() * 20000);
        const srv = spawn(process.execPath, ['-r', './v2b-stub.cjs', 'server.js'], {
            cwd: tmp,
            env: Object.assign({}, process.env, {
                NODE_PATH, PORT: String(port), CACHE_TYPE: 'memory', ACCESS_PASSWORD: '', OPEN_ACCESS: '', SHARE_TRIAL_MINUTES: '', ADMIN_TOKEN: '',
                LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', CORS_PROXY_URL: '', REMOTE_DB_URL: '', TMDB_API_KEY: '', DANMU_API_URL: '', SITE_URL: '',
                STATS_DISABLE: '', FAV_CHECK_DISABLE: '1', CF_AI_ACCOUNT_ID: '', CF_AI_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', VAPID_SUBJECT: ''
            }, env),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let log = '';
        srv.stdout.on('data', d => { log += d; });
        srv.stderr.on('data', d => { log += d; });
        const base = `http://127.0.0.1:${port}`;
        for (let i = 0; i < 150; i++) {
            await sleep(100);
            try { const r = await fetch(base + '/api/debug'); if (r.ok) return { srv, base, log: () => log }; } catch (e) { }
        }
        srv.kill();
        throw new Error('server did not start:\n' + log.slice(-1500));
    };
    const stop = async (X) => { const p = new Promise(r => X.srv.once('exit', r)); X.srv.kill(); await p; };
    const req = async (X, method, p, body) => {
        const r = await fetch(X.base + p, method === 'GET' ? undefined : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
        const text = await r.text();
        let j = null; try { j = JSON.parse(text); } catch (e) { }
        return { status: r.status, text, j };
    };
    let n = 0;
    const mark = (X, token) => req(X, 'POST', '/api/intro/mark', Object.assign({ title: '开放访问测试' + (++n), site: 's1', ep: 1, ch: 'r', op_start: 50, op_end: 150 }, token ? { token } : {}));
    const run = async (env, fn) => { const X = await start(env); try { await fn(X); } finally { await stop(X); } };
    try {
        await run({ ACCESS_PASSWORD: 'mainpw,alice' }, async (X) => {
            const c = await req(X, 'GET', '/api/auth/check');
            ok(c.text === '{"requirePassword":true,"multiUserMode":true,"v2boardEnabled":true,"shareTrial":300,"qrLogin":true}', '关着 + 配了密码:/api/auth/check 跟老版逐字节一样', c.text);
            const v = await req(X, 'POST', '/api/auth/verify', { password: 'alice' });
            ok(v.j && v.j.success === true && v.j.passwordHash === sha('alice'), '…密码照常能登', v.j);
            ok((await mark(X)).status === 401 && (await mark(X, sha('alice'))).status === 200, '…片头标记:没令牌 401,有令牌照收');
            ok((await req(X, 'GET', '/api/popular')).status === 401, '…大家都在看要令牌(整站登录墙)');
            ok((await req(X, 'POST', '/api/auth/qr/new')).status === 200, '…扫码登录开着');
            ok(/开放访问\(OPEN_ACCESS\): 关/.test(X.log()), '…启动日志写明开放访问关着');
        });
        await run({ ACCESS_PASSWORD: '', OPEN_ACCESS: '0' }, async (X) => {
            const c = await req(X, 'GET', '/api/auth/check');
            ok(c.text === '{"requirePassword":false,"multiUserMode":false,"v2boardEnabled":true,"shareTrial":300,"qrLogin":false}', '关着(OPEN_ACCESS=0)+ 没密码:/api/auth/check 跟老版逐字节一样', c.text);
            const v = await req(X, 'POST', '/api/auth/verify', { password: 'x' });
            ok(v.j && v.j.success === false && !('passwordHash' in v.j), '…/api/auth/verify 不再回不带 passwordHash 的 success:true', v.j);
            ok((await req(X, 'POST', '/api/auth/qr/new')).status === 404, '…扫码登录不开');
            ok((await mark(X)).status === 200, '…片头标记不要令牌(没账号可登的站,老行为)');
            const l = await req(X, 'POST', '/api/auth/v2board', { email: 'alice@example.com', password: 'pw' });
            ok(l.j && l.j.success === true && l.j.userToken === v2t('alice@example.com'), '…(有人直接调了机场登录接口)', l.j);
            ok((await mark(X)).status === 200, '…之后片头标记照样不要令牌(以前 PASSWORD_HASH_MAP 一有条目就全站突然要令牌)');
            ok((await req(X, 'GET', '/api/popular')).status === 200, '…大家都在看不要令牌');
        });
        await run({ ACCESS_PASSWORD: '', OPEN_ACCESS: '1' }, async (X) => {
            const c = await req(X, 'GET', '/api/auth/check');
            ok(c.text === '{"requirePassword":false,"multiUserMode":false,"v2boardEnabled":true,"shareTrial":0,"qrLogin":true,"openAccess":true,"loginAvailable":true,"passwordLogin":false,"signupDays":7}',
                '开着 + 只有 VPN 账号:不要求登录、可选登录、扫码开着、没有密码登录、不试看', c.text);
            ok((await req(X, 'POST', '/api/auth/qr/new')).status === 200, '…扫码登录开着(VPN 账号能扫)');
            ok((await mark(X)).status === 401, '…片头标记(自动跳过片头是登录才有的):没登录 401');
            const l = await req(X, 'POST', '/api/auth/v2board', { email: 'alice@example.com', password: 'pw' });
            const tk = l.j && l.j.userToken;
            ok(l.j && l.j.success === true && tk === v2t('alice@example.com'), '…VPN 账号登录照常', l.j);
            ok((await mark(X, tk)).status === 200, '…登录后片头标记照收');
            ok((await req(X, 'POST', '/api/auth/v2board', { email: 'alice@example.com', password: 'bad' })).j.success === false, '…机场密码错照样登不上');
            const v = await req(X, 'POST', '/api/auth/verify', { password: 'x' });
            ok(v.j && v.j.success === false && !('passwordHash' in v.j), '…没配访问密码:/api/auth/verify 失败', v.j);
            ok((await req(X, 'GET', '/api/popular')).status === 200, '…大家都在看不要令牌');
            ok(/开放访问\(OPEN_ACCESS\): ✓ 开启/.test(X.log()), '…启动日志写明开放访问开着');
        });
        await run({ ACCESS_PASSWORD: 'mainpw,alice', OPEN_ACCESS: 'true', SHARE_TRIAL_MINUTES: '3' }, async (X) => {
            const c = await req(X, 'GET', '/api/auth/check');
            ok(c.text === '{"requirePassword":false,"multiUserMode":true,"v2boardEnabled":true,"shareTrial":0,"qrLogin":true,"openAccess":true,"loginAvailable":true,"passwordLogin":true,"signupDays":7}',
                '开着 + 配了密码:不要求登录、可选登录(密码 + 机场)、不试看', c.text);
            const v = await req(X, 'POST', '/api/auth/verify', { password: 'alice' });
            ok(v.j && v.j.success === true && v.j.passwordHash === sha('alice'), '…独立密码照常能登', v.j);
            ok((await mark(X)).status === 401 && (await mark(X, sha('alice'))).status === 200, '…片头标记:没登录 401,登录后照收');
            ok((await req(X, 'GET', '/api/popular')).status === 200, '…大家都在看不要令牌(没有整站登录墙了)');
        });
    } catch (e) {
        ok(false, '端到端跑不起来: ' + (e && e.message || e).slice(0, 800));
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
}

console.log('⑦ 后台随时开关 + 计数接线');
{
    // 后台设置(site_settings.open_access)盖过环境变量:'1' 开 / '0' 关 / 没有、空、乱值 = 跟环境变量;读设置抛错也按环境变量
    let cur = null;
    const stub = { get: (k) => (k === 'open_access' ? cur : null) };
    const bad = [];
    for (const P of [[], ['a'], ['a', 'b']]) for (const env of [{}, { OPEN_ACCESS: '1' }]) {
        const x = serverPieces(env, P, { settings: stub });
        for (const [o, want] of [['1', true], ['0', false], [null, !!env.OPEN_ACCESS], ['', !!env.OPEN_ACCESS], ['true', !!env.OPEN_ACCESS], ['x', !!env.OPEN_ACCESS]]) {
            cur = o;   // 同一份代码、不重建:模拟站长在后台点了开关
            const got = [x.openAccessOn(), x.accountsExist(), x.wallOn(), call(x.routes['GET /api/auth/check']).text];
            const exp = [want, want || P.length > 0, !want && P.length > 0, want ? openCheck(P, {}) : legacyCheck(P, 300, {})];
            if (JSON.stringify(got) !== JSON.stringify(exp)) bad.push({ P, env, o, got });
        }
    }
    ok(bad.length === 0, '后台开 / 关立刻生效(accountsExist / wallOn / /api/auth/check 全跟着变),没设就跟环境变量', bad.slice(0, 3));
    const boom = serverPieces({ OPEN_ACCESS: '1' }, [], { settings: { get: () => { throw new Error('db'); } } });
    ok(boom.openAccessOn() === true && serverPieces({}, ['a'], { settings: { get: () => { throw new Error('db'); } } }).wallOn() === true, '读设置出错 → 按环境变量');
    ok(serverPieces({ OPEN_ACCESS: '1' }, []).openAccessOn() === true && serverPieces({}, []).openAccessOn() === false, '设置模块没有(null)→ 按环境变量');

    // 计数接线:/api/auth/check 每次记一次访客(IP 用 getClientIP、UA 原样交给模块);/api/auth/verify 只有输了密码的真登录记一次 'pwd'
    const calls = [];
    const traffic = { visit: (ip, ua) => calls.push(['visit', ip, ua]), login: (k) => calls.push(['login', k]), anonPlay: () => calls.push(['anon']) };
    for (const env of [{}, { OPEN_ACCESS: '1' }]) {
        calls.length = 0;
        const x = serverPieces(env, ['mainpw', 'alice'], { traffic });
        call(x.routes['GET /api/auth/check'], { ip: '198.51.100.7', headers: { 'user-agent': 'UA-1' } });
        ok(JSON.stringify(calls) === JSON.stringify([['visit', '198.51.100.7', 'UA-1']]), '/api/auth/check 记一次访客' + (env.OPEN_ACCESS ? '(开放访问)' : ''), calls);
        calls.length = 0;
        const a = call(x.routes['POST /api/auth/verify'], { body: { password: 'alice' } }).body;
        ok(a.success === true && JSON.stringify(calls) === JSON.stringify([['login', 'pwd']]), '…输密码登录成功 → 记一次密码登录', calls);
        calls.length = 0;
        call(x.routes['POST /api/auth/verify'], { body: { passwordHash: sha('alice') } });
        call(x.routes['POST /api/auth/verify'], { body: { password: 'nope' } });
        call(x.routes['POST /api/auth/verify'], { body: { passwordHash: 'constructor' } });
        ok(calls.length === 0, '…会话恢复(passwordHash)/ 密码错 / 原型键都不算登录', calls);
    }
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
