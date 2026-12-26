#!/usr/bin/env node
// 🌐 站长后台「开放 / SEO」页服务器侧回归:node scripts/growth-test.mjs
//  ① lib/site-settings:只在内存 / 写进 sqlite 再读回(重启)/ 库晚就绪(内存改过的以内存为准、库里的读进来并补写)/ 库坏了不抛错 /
//     键名校验、值长度、onChange 只在真变了时叫、表结构 = site_settings(k, v, t)
//  ② lib/traffic-stats:访客按 (IP, UA) 每天去重、北京时间零点换盐、爬虫不算、每天上限;匿名播放每 IP 每钟点 120 次;三种登录;
//     写库是"加"(重启前后接着累计)、写库前后报表一样;库里没有 IP / UA;报表形状(最近 30 天,今天在最前)
//  ③ server.js 接线(静态):两个后台接口先验 ADMIN_TOKEN;访客 / 三处登录 / 匿名播放接上;验证码变了作废首页缓存
//  ④ 真服务器端到端(CACHE_TYPE=sqlite):后台要令牌、回包形状逐项对合约;后台开关不重启就改 /api/auth/check;验证码校验(有一项错就一项都不改)、
//     改了首页立刻换(预压的 br / gzip 也作废);匿名播放计数 + 每 IP 上限;访客去重;机场 / 密码 / 扫码登录各记一次、会话恢复不算;
//     重启后设置还在(非 Windows 再验:退出时计数写进库)
//  ⑤ 真服务器端到端(没 sqlite):设置只在内存、照样能开关,重启回到环境变量;没配 ADMIN_TOKEN 后台一律 403
//  ⑥ lib/seo-indexnow(离线,假时钟 + 假 POST):只给公网域名交、密钥(INDEXNOW_KEY / 自动生成存 site_settings)、收地址(只收本站、去重、上限)、
//     每 5 分钟最多一次 / 一次 ≤ batchMax / 每天 ≤ dailyMax、列表页每天一次、429 / 5xx / 网络错退避重交、403 一小时后重交、400 / 422 丢掉、
//     状态存 site_settings(重启后接着守间隔)、关着(INDEXNOW_DISABLE / Vercel)不收不交、status() 形状
//  ⑦ 下架接口端到端(lib/seo 换成按合约写的假模块):要令牌、网址 / tv/123 / movie:456 / TMDB 网址 / 分集页网址都认、认不出 400、
//     传给 seo.block / unblock 的参数、GET 原样回 seo.blocked()、模块抛错 500、首页整页缓存作废、服务器订阅了 seo.onUrls;IndexNow 密钥文件路由
// 改 lib/site-settings、lib/traffic-stats、lib/seo-indexnow、server.js 的「开放 / SEO」一节 / 下架接口 / openAccessOn / 访客和登录计数后必跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const LF = s => s.split('\r\n').join('\n');
const SJ = LF(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'));
const AJ = LF(fs.readFileSync(path.join(ROOT, 'api/index.js'), 'utf8'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 600))); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let Database = null;
try { Database = require('better-sqlite3'); new Database(':memory:').close(); } catch (e) { Database = null; }

const UA1 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA2 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const GBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const DAY_KEYS = ['day', 'visitors', 'anonPlays', 'logins', 'loginsV2b', 'loginsPwd', 'loginsQr'];
const DAY = 86400e3;
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const cnToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
// 报表形状:{ today, days: [n 天,今天在最前、逐天往前] },每天正好 DAY_KEYS、都是非负整数、logins = 三种加起来
function reportOk(r, n, today) {
    if (!r || !same(Object.keys(r), ['today', 'days']) || !Array.isArray(r.days) || r.days.length !== n) return 'top';
    for (let i = 0; i < n; i++) {
        const d = r.days[i];
        if (!same(Object.keys(d), DAY_KEYS)) return 'keys@' + i;
        if (d.day !== addDays(today, -i)) return 'day@' + i;
        if (!DAY_KEYS.slice(1).every(k => Number.isInteger(d[k]) && d[k] >= 0)) return 'num@' + i;
        if (d.logins !== d.loginsV2b + d.loginsPwd + d.loginsQr) return 'sum@' + i;
    }
    return same(r.today, r.days[0]) ? '' : 'today';
}

console.log('① lib/site-settings');
{
    const { createSiteSettings } = require(path.join(ROOT, 'lib/site-settings/index.js'));
    const m = createSiteSettings({ db: () => null });
    ok(m.get('open_access') === null && m.stored() === false, '只在内存:一开始什么都没有,stored() = false(重启会丢)');
    const ev = [];
    const off = m.onChange((k, v, p) => ev.push([k, v, p]));
    m.onChange(() => { throw new Error('回调出错不影响别人'); });
    m.set('open_access', '1'); m.set('open_access', '1'); m.set('verify_google', 'abc'); m.set('open_access', null); m.set('open_access', null);
    ok(m.get('open_access') === null && m.get('verify_google') === 'abc', 'set / get / set(null) 删除');
    ok(same(ev, [['open_access', '1', null], ['verify_google', 'abc', null], ['open_access', null, '1']]), 'onChange 只在值真变了时叫(重复设同一个值不叫;回调抛错不影响)', ev);
    off(); m.set('verify_bing', 'x');
    ok(ev.length === 3, '退订之后不再叫');
    const all = m.all();
    ok(Object.getPrototypeOf(all) === null && all.verify_google === 'abc' && all.verify_bing === 'x' && !('open_access' in all), 'all():无原型对象,删掉的不在');
    let threw = 0;
    for (const k of ['__proto__', 'Open', '', 'a-b', 'x'.repeat(65), '1a', 1, null, undefined]) { try { m.set(k, 'v'); } catch (e) { threw++; } }
    ok(threw === 9, '键名不对(__proto__ / 大写 / 横杠 / 太长 / 数字开头 / 不是字符串)抛错', threw);
    ok(m.get('__proto__') === null && m.get('toString') === null && m.get('constructor') === null && m.get(1) === null, '原型上的名字读出来都是 null');
    let long = false; try { m.set('verify_baidu', 'x'.repeat(4001)); } catch (e) { long = true; }
    ok(long && m.get('verify_baidu') === null, '值超过 4000 字抛错、不改');

    if (!Database) ok(false, '装不上 better-sqlite3,sqlite 那几项没跑');
    else {
        const d = new Database(':memory:');
        const a = createSiteSettings({ db: () => d });
        a.set('open_access', '0'); a.set('verify_bing', 'B1');
        const cols = d.prepare('PRAGMA table_info(site_settings)').all().map(c => [c.name, c.type, c.notnull, c.pk]);
        ok(same(cols, [['k', 'TEXT', 0, 1], ['v', 'TEXT', 1, 0], ['t', 'INTEGER', 1, 0]]), '表 site_settings(k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)', cols);
        const rows = d.prepare('SELECT k, v, t FROM site_settings ORDER BY k').all();
        ok(rows.length === 2 && rows[0].k === 'open_access' && rows[0].v === '0' && rows[0].t > 0 && rows[1].v === 'B1', '写进库(write-through)', rows);
        const b = createSiteSettings({ db: () => d });
        ok(b.get('open_access') === '0' && b.get('verify_bing') === 'B1' && b.stored() === true, '"重启"(新实例同一个库)读得回来');
        b.set('verify_bing', null);
        ok(!d.prepare("SELECT 1 FROM site_settings WHERE k = 'verify_bing'").get() && createSiteSettings({ db: () => d }).get('verify_bing') === null, 'set(null) 从库里删掉');

        // 库晚就绪:就绪前改的以内存为准(并补写进库),库里别的键读进来(算一次变化)
        const d2 = new Database(':memory:');
        d2.exec('CREATE TABLE site_settings (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)');
        d2.prepare('INSERT INTO site_settings VALUES (?, ?, ?)').run('open_access', '1', 1);
        d2.prepare('INSERT INTO site_settings VALUES (?, ?, ?)').run('verify_google', 'old', 1);
        let ready = null;
        const L = createSiteSettings({ db: () => ready });
        const ev2 = [];
        L.onChange((k, v, p) => ev2.push([k, v, p]));
        L.set('verify_google', 'mem1');
        ok(L.get('open_access') === null && L.stored() === false, '库没就绪:先只在内存');
        ready = d2;
        ok(L.get('open_access') === '1' && L.get('verify_google') === 'mem1', '库就绪了:库里的读进来,就绪前改过的以内存为准');
        ok(d2.prepare("SELECT v FROM site_settings WHERE k = 'verify_google'").get().v === 'mem1' && L.stored() === true, '…并补写进库');
        ok(same(ev2, [['verify_google', 'mem1', null], ['open_access', '1', null]]), '…从库里读进来的也叫 onChange(首页缓存靠它作废)', ev2);

        // 库坏了:不抛错,照样在内存里生效;日志不刷屏(30 秒内不再试)
        let logs = 0, T = 1e12;
        const broken = { exec() { throw new Error('disk I/O error'); }, prepare() { throw new Error('disk I/O error'); } };
        const B = createSiteSettings({ db: () => broken, log: () => logs++, now: () => T });
        let err = null;
        try { B.set('open_access', '1'); for (let i = 0; i < 100; i++) B.get('open_access'); } catch (e) { err = e; }
        ok(!err && B.get('open_access') === '1' && logs >= 1 && logs <= 2, '库坏了:不抛错、内存里照样生效、日志不刷屏', { err: err && err.message, logs });
        T += 31e3; B.get('open_access');
        ok(logs <= 3, '…30 秒后才再试一次', logs);
    }
}

console.log('② lib/traffic-stats');
{
    const { createTrafficStats, emptyReport, isBot, cnDay, DEF } = require(path.join(ROOT, 'lib/traffic-stats/index.js'));
    ok(DEF.flushMs === 60e3 && DEF.anonPerHour === 120 && DEF.uniqueCap === 300000, '默认:最多每 60 秒写库、每 IP 每钟点 120 次播放、每天去重集合 30 万');
    ok([GBOT, 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
        'Mozilla/5.0 (compatible; YandexBot/3.0)', 'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36', 'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)',
        'curl/8.4.0', 'python-requests/2.31', '', undefined].every(isBot), '爬虫 / 脚本 / 没 UA 算 bot');
    ok(![UA1, UA2, 'Mozilla/5.0 (Linux; Android 10; CUBOT X30 Build/QP1A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
        'Mozilla/5.0 (Linux; Android 12; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36 MicroMessenger/8.0.42',
        'Mozilla/5.0 (Linux; Android 7.1.2; T1 Build/NHG47L; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/52.0.2743.100 Safari/537.36'].some(isBot), '真人浏览器 / 微信 / 电视盒子 WebView / Cubot 手机不算 bot');

    let T = Date.parse('2026-11-28T15:59:00Z');   // 北京时间 23:59
    const salts = [];
    const t = createTrafficStats({ db: () => null, now: () => T, randomBytes: (n) => { const b = crypto.randomBytes(n); salts.push(b); return b; } });
    ok(t.visit('1.2.3.4', UA1) === true && t.visit('1.2.3.4', UA1) === false, '同一天同一个 IP + UA 只算一次');
    ok(t.visit('1.2.3.4', UA2) === true && t.visit('5.6.7.8', UA1) === true, '换 UA / 换 IP 各算一个');
    ok(t.visit('1.2.3.4', GBOT) === false && t.visit('9.9.9.9', '') === false && t.visit('9.9.9.9') === false, '爬虫 / 空 UA 不算');
    let r = t.report(30);
    ok(r.today.day === '2026-11-28' && r.today.visitors === 3 && cnDay(T) === '2026-11-28', '北京时间的天', r.today);
    T += 2 * 60e3;   // 北京时间 00:01
    ok(t.visit('1.2.3.4', UA1) === true, '过了北京时间零点:同一个人算新一天的访客');
    r = t.report(30);
    ok(r.days[0].day === '2026-11-29' && r.days[0].visitors === 1 && r.days[1].day === '2026-11-28' && r.days[1].visitors === 3, '…昨天的数留着', r.days.slice(0, 2));
    ok(salts.length === 2 && salts[0].length === 32 && !salts[0].equals(salts[1]), '每天一个新的随机盐(32 字节)');
    ok(!reportOk(r, 30, '2026-11-29'), '报表形状:最近 30 天、今天在最前、每天 7 个字段', reportOk(r, 30, '2026-11-29'));
    ok(t.report(7).days.length === 7 && t.report(0).days.length === 30 && t.report('abc').days.length === 30 && t.report(1e6).days.length === DEF.keepDays, 'report(days):默认 30、最多 keepDays');

    const t3 = createTrafficStats({ db: () => null, now: () => T, opts: { uniqueCap: 5 } });
    for (let i = 0; i < 20; i++) t3.visit('10.0.0.' + i, UA1);
    ok(t3.report(1).today.visitors === 5 && t3._uniq() === 5, '去重集合满了(uniqueCap)当天不再加:内存有上限');

    const t4 = createTrafficStats({ db: () => null, now: () => T });
    let n = 0;
    for (let i = 0; i < 130; i++) if (t4.anonPlay('1.1.1.1', UA1)) n++;
    ok(n === 120 && t4.report(1).today.anonPlays === 120, '匿名播放:同一 IP 每个钟点最多算 120 次', n);
    ok(t4.anonPlay('2.2.2.2', UA1) === true && t4.anonPlay('3.3.3.3', GBOT) === false && t4.anonPlay('3.3.3.3', '') === false && t4.anonPlay('3.3.3.3') === true,
        '…别的 IP 照算;爬虫 / 空 UA 不算;不给 UA 只按 IP 限');
    T = (Math.floor(T / 3600e3) + 1) * 3600e3 + 1000;
    ok(t4.anonPlay('1.1.1.1', UA1) === true, '…下个钟点重新算');
    const t5 = createTrafficStats({ db: () => null, now: () => T, opts: { ipCap: 2, anonPerHour: 1 } });
    ok(t5.anonPlay('a') && !t5.anonPlay('a') && t5.anonPlay('b') && t5.anonPlay('c') && t5.anonPlay('c'), '…这个钟点 IP 太多(ipCap):新来的不再单独记(照算),内存有上限');
    for (const k of ['v2b', 'pwd', 'pwd', 'qr', 'x', '__proto__', 'toString', null, 7]) t4.login(k);
    const lt = t4.report(1).today;
    ok(lt.loginsV2b === 1 && lt.loginsPwd === 2 && lt.loginsQr === 1 && lt.logins === 4, '登录:v2b / pwd / qr 分开记,别的不算', lt);
    const e0 = emptyReport(30);
    ok(!reportOk(e0, 30, cnToday()) && e0.days.every(d => d.visitors === 0 && d.logins === 0), 'emptyReport:同样的形状、全是 0');

    if (Database) {
        const d = new Database(':memory:');
        const a = createTrafficStats({ db: () => d, now: () => T });
        const today = cnDay(T);
        a.visit('1.2.3.4', UA1); a.visit('4.3.2.1', UA2); a.anonPlay('1.2.3.4', UA1); a.anonPlay('1.2.3.4', UA1); a.anonPlay('4.3.2.1', UA2); a.login('v2b');
        const before = a.report(30);
        ok(before.today.visitors === 2 && before.today.anonPlays === 3 && before.today.loginsV2b === 1 && a._pending() === 1, '写库前:报表里有还没写进去的');
        ok(a.flush() === true && a._pending() === 0, 'flush 写进去');
        const cols = d.prepare('PRAGMA table_info(traffic_daily)').all().map(c => c.name);
        ok(same(cols, ['day', 'visitors', 'anon_plays', 'logins_v2b', 'logins_pwd', 'logins_qr']), '表 traffic_daily 的列', cols);
        const row = d.prepare('SELECT * FROM traffic_daily WHERE day = ?').get(today);
        ok(row && row.visitors === 2 && row.anon_plays === 3 && row.logins_v2b === 1 && row.logins_pwd === 0 && row.logins_qr === 0, '库里一天一行', row);
        ok(same(a.report(30), before), '写库前后报表一样(不重复算)');
        ok(a.flush() === true && d.prepare('SELECT visitors FROM traffic_daily WHERE day = ?').get(today).visitors === 2, '没新数时 flush 不改库');
        const b = createTrafficStats({ db: () => d, now: () => T });
        ok(b.visit('1.2.3.4', UA1) === true, '"重启"后盐换了:同一天的老访客再算一次(已知的,文档里写了)');
        b.login('pwd'); b.flush();
        const row2 = d.prepare('SELECT * FROM traffic_daily WHERE day = ?').get(today);
        ok(row2.visitors === 3 && row2.logins_pwd === 1 && row2.logins_v2b === 1 && row2.anon_plays === 3, '写库是"加":重启前后同一天接着累计', row2);
        ok(b.report(1).today.visitors === 3 && b.report(1).today.logins === 2, '新实例的报表 = 库里的 + 没写的');
        d.prepare('INSERT INTO traffic_daily (day, visitors) VALUES (?, ?)').run(addDays(today, -29), 7);
        d.prepare('INSERT INTO traffic_daily (day, visitors) VALUES (?, ?)').run(addDays(today, -30), 9);
        const r30 = b.report(30);
        ok(r30.days[29].visitors === 7 && !r30.days.some(x => x.visitors === 9) && !reportOk(r30, 30, today), '只报最近 30 天(含今天)');
        const dump = JSON.stringify(d.prepare('SELECT * FROM traffic_daily').all()) + JSON.stringify(d.prepare('SELECT * FROM sqlite_master').all());
        ok(!/1\.2\.3\.4|4\.3\.2\.1|Mozilla|Chrome|iPhone/.test(dump), '库里没有 IP / UA');
        // 库晚就绪
        let ready = null;
        const c = createTrafficStats({ db: () => ready, now: () => T });
        c.login('qr');
        ok(c.flush() === false && c._pending() === 1, '库没就绪:先攒着');
        const d3 = new Database(':memory:');
        ready = d3;
        ok(c.flush() === true && d3.prepare('SELECT logins_qr FROM traffic_daily').get().logins_qr === 1, '…就绪了补写');
        // 库坏了
        const broken = { exec() { throw new Error('disk I/O error'); }, prepare() { throw new Error('disk I/O error'); } };
        let logs = 0;
        const e = createTrafficStats({ db: () => broken, now: () => T, log: () => logs++ });
        let err = null;
        try { e.login('v2b'); e.visit('1.1.1.1', UA1); } catch (x) { err = x; }
        ok(!err && e.flush() === false && e.report(1).today.loginsV2b === 1 && e.report(1).today.visitors === 1 && logs <= 1, '库坏了:不抛错、留着下次、报表报内存里的、日志一分钟最多一条', { logs });

        // start() 的退出钩子(子进程里真跑):process.exit / 收到 SIGTERM、SIGINT(用 process.emit 模拟,各平台都能测)都先写库再退;
        //   别人先接了信号 → 我们不插手怎么退(只靠 exit 钩子写库)
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-traffic-exit-'));
        const child = path.join(dir, 'child.cjs');
        fs.writeFileSync(child, String.raw`
const Database = require('better-sqlite3');
const { createTrafficStats } = require(process.argv[2]);
const d = new Database(process.argv[3]);
const mode = process.argv[4];
if (mode === 'mine') process.on('SIGTERM', () => process.exit(5));
const t = createTrafficStats({ db: () => d });
t.start();
t.login('pwd'); t.login('qr'); t.visit('1.2.3.4', 'Mozilla/5.0 Chrome/120');
if (mode === 'exit') process.exit(0);
process.emit(mode === 'mine' ? 'SIGTERM' : mode);
setTimeout(() => { console.log('still alive'); process.exit(3); }, 3000);
`);
        const NP = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
        for (const mode of ['exit', 'SIGTERM', 'SIGINT', 'mine']) {
            const f = path.join(dir, mode + '.db');
            const r = spawnSync(process.execPath, [child, path.join(ROOT, 'lib/traffic-stats/index.js'), f, mode], { env: Object.assign({}, process.env, { NODE_PATH: NP }), encoding: 'utf8', timeout: 15000 });
            let row = null;
            try { const db = new Database(f, { readonly: true }); row = db.prepare('SELECT * FROM traffic_daily').get(); db.close(); } catch (x) { row = String(x.message); }
            const exitOk = mode === 'exit' ? r.status === 0 : mode === 'mine' ? r.status === 5 : r.status !== 3 && !/still alive/.test(r.stdout || '');
            ok(exitOk && row && row.logins_pwd === 1 && row.logins_qr === 1 && row.visitors === 1,
                '退出钩子(' + mode + '):' + (mode === 'mine' ? '别人接了 SIGTERM → 由他们退,exit 钩子照样写库' : mode === 'exit' ? 'process.exit 前写库' : '收到信号先写库,再照默认结束进程'),
                { status: r.status, signal: r.signal, out: (r.stdout || '') + (r.stderr || ''), row });
        }
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (x) { }
    } else ok(false, '装不上 better-sqlite3,写库那几项没跑');
}

console.log('③ server.js 接线');
{
    const route = (head) => { const i = SJ.indexOf(head); if (i < 0) return ''; const j = SJ.indexOf('\n});', i); return j < 0 ? '' : SJ.slice(i, j + 4); };
    const g = route("app.get('/api/admin/growth', (req, res) => {"), p = route("app.post('/api/admin/growth/settings', (req, res) => {"), a = route("app.post('/api/stats/anon-play', (req, res) => {");
    ok(!!g && !!p && !!a, '三个接口都在');
    const guard = "if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });";
    ok(g.indexOf(guard) > 0 && g.indexOf(guard) < g.indexOf('growthState') && p.indexOf(guard) > 0 && p.indexOf(guard) < p.indexOf('siteSettings.set'), '两个后台接口先验 ADMIN_TOKEN,再做事');
    ok(/if \(trafficStats && openAccessOn\(\)\) trafficStats\.anonPlay\(ipKey\(req\), String\(req\.headers\['user-agent'\] \|\| ''\)\);/.test(a) && /res\.status\(204\)\.end\(\);/.test(a), '匿名播放:开放访问开着才算、按 ipKey 限次、永远 204');
    const check = route("app.get('/api/auth/check', (req, res) => {");
    ok(/if \(trafficStats\) trafficStats\.visit\(getClientIP\(req\), req\.headers\['user-agent'\]\);/.test(check) && /if \(openAccessOn\(\) && accountsExist\(\)\) \{/.test(check), '/api/auth/check:记访客、开关现取');
    ok(/touchUser\(v2boardUserToken, \{ label: email, login: true \}\);\n\s*if \(trafficStats\) trafficStats\.login\('v2b'\);/.test(SJ) && SJ.split("trafficStats.login('v2b')").length === 3
        && /if \(!o\.check && trafficStats\) trafficStats\.login\('v2b'\);/.test(SJ), 'VPN 账号登录成功记一次(正常套餐 / 注册送的会员各一处;免密续期 /check 不记)');
    ok(/if \(password && !passwordHash\) \{\n\s*touchUser\(inputHash, \{ login: true \}\);\n\s*if \(trafficStats\) trafficStats\.login\('pwd'\);/.test(SJ) && SJ.split("trafficStats.login('pwd')").length === 2, '独立密码:只有输了密码的真登录记一次');
    const qa = SJ.indexOf("app.post('/api/auth/qr/approve', (req, res, next) => {"), qr = SJ.indexOf('qrLogin.registerRoutes(app);');
    ok(qa > 0 && qa < qr && /if \(o && o\.ok === true && trafficStats\) trafficStats\.login\('qr'\);/.test(SJ.slice(qa, qr)), '扫码登录:挂在模块的 /approve 前面,回 ok:true 才记');
    ok(/siteSettings\.onChange\(\(k\) => \{ if \(\/\^verify_\/\.test\(k\)\) _spaCache\.hosts\.clear\(\); \}\);/.test(SJ) && /_spaBuild\(_spaCache\.tpl, siteUrl, foot, seoVerifyCodes\(\)\)/.test(SJ), '首页整页缓存按生效的验证码做,验证码一变就作废');
    ok(SJ.indexOf("require('./lib/site-settings')") > SJ.indexOf('const REQ_DB_OK = ') && SJ.indexOf("require('./lib/traffic-stats')") > SJ.indexOf('const REQ_DB_OK = '), '两个模块在 REQ_DB_OK 定义之后创建(构造时就能读库)');
    ok(!/site-settings|traffic-stats|\/api\/admin\/growth|anon-play/.test(AJ), 'Vercel 那份(api/index.js)没有这些(开放访问在那边只看环境变量)');
    // 🚫 下架接口 / 🔔 IndexNow
    const bg = route("app.get('/api/admin/seo/block', (req, res) => {"), bp = route("app.post('/api/admin/seo/block', async (req, res) => {");
    ok(!!bg && !!bp && bg.indexOf(guard) > 0 && bg.indexOf(guard) < bg.indexOf('seo.blocked()') && bp.indexOf(guard) > 0 && bp.indexOf(guard) < bp.indexOf('seo.block('), '下架两个接口都先验 ADMIN_TOKEN');
    ok(/_spaCache\.hosts\.clear\(\);/.test(bp) && /indexNow\.addPaths\(\['\/' \+ t\.type \+ '\/' \+ t\.id\]\)/.test(bp), '下架 / 恢复后:首页整页缓存作废、落地页交给 IndexNow');
    const iIn = SJ.indexOf("require('./lib/seo-indexnow')"), iSeo = SJ.indexOf("require('./lib/seo')"), iKey = SJ.indexOf("app.get(/^\\/([A-Za-z0-9-]{8,128})\\.txt$/"), iStatic = SJ.indexOf("app.use(express.static('public', {");
    ok(iIn > iSeo && iSeo > 0 && iKey > 0 && iKey < iStatic, 'IndexNow 在 lib/seo 之后创建(要订阅 onUrls);密钥文件路由在静态文件前面', [iSeo, iIn, iKey, iStatic]);
    const inSec = SJ.slice(iIn - 400, SJ.indexOf('\n} catch (e) {', iIn) + 120);
    ok(/disabled: envFlag\('INDEXNOW_DISABLE'\) \? 'env' : process\.env\.VERCEL \? 'vercel' : ''/.test(inSec) && /if \(!process\.env\.VERCEL\) indexNow\.start\(\);/.test(inSec)
        && /seo\.onUrls\(\(urls\) => \{ if \(indexNow\) indexNow\.add\(urls\); \}\)/.test(inSec) && /indexNow = null; \}/.test(inSec) && /validateStatus: \(\) => true/.test(inSec), 'IndexNow:INDEXNOW_DISABLE(envFlag)/ Vercel 关、包在 try 里、订阅 seo.onUrls、HTTP 错误不抛', inSec.slice(0, 300));
    ok(!/seo-indexnow|indexnow/i.test(AJ), 'Vercel 那份没有 IndexNow');
    ok(/db: \(\) => REQ_DB_OK\(\) \? cacheManager\.db : null,/.test(inSec), 'IndexNow 接上 cache.db(排队的地址重启不丢)');
    // 每天交的列表页:把 _indexNowHubs 单独拿出来跑
    const hi = SJ.indexOf('function _indexNowHubs() {'), hubFn = (seo, up) => new Function('seo', 'process', SJ.slice(hi, SJ.indexOf('\n}', hi) + 2) + '\nreturn _indexNowHubs();')(seo, { uptime: () => up });
    const seoOf = (lists) => ({ hubPaths: () => lists, status: () => ({ titles: [{ cat: 'tv', n: 3 }] }) });
    ok(hi > 0 && same(hubFn(seoOf(['/top', '/list/kr-tv']), 60), ['/', '/today', '/category/tv', '/top', '/list/kr-tv']), '列表页:首页 / 今日更新 / 有片子的分类 + 有更新的榜单、地区页');
    ok(hubFn(seoOf(null), 60) === null && same(hubFn(seoOf(null), 3600), ['/', '/today', '/category/tv']) && same(hubFn(null, 60), ['/', '/today', '/category/tv', '/category/movie', '/category/anime', '/category/variety'])
        && hubFn({ hubPaths: () => { throw new Error('boom'); } }, 60).length === 6, '刚重启、入口页没整理完 → null(下一分钟再问);半小时还没好 / 没有 lib/seo / 出错 → 照交前面那几个');
}

console.log('④ 真服务器端到端(sqlite)');
const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
// seoStub:给了就把 lib/seo 换成这段源码(⑦ 用按合约写的假模块验下架接口)
function mkTmp(seoStub) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-growth-'));
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'lib/takedown/list.json'), '[]');   // 下面按「下架列表一开始是空的」数;自带的名单由 takedown-test 测
    if (seoStub) {
        fs.rmSync(path.join(tmp, 'lib', 'seo'), { recursive: true, force: true });
        fs.mkdirSync(path.join(tmp, 'lib', 'seo'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'lib', 'seo', 'index.js'), seoStub);
    }
    for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
    fs.mkdirSync(path.join(tmp, 'public', 'tv'), { recursive: true });
    for (const f of ['index.html', 'tv/index.html', 'robots.txt']) if (fs.existsSync(path.join(ROOT, 'public', f))) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(tmp, 'public', f));
    fs.writeFileSync(path.join(tmp, 'db.json'), JSON.stringify({ sites: [] }));
    // 机场面板桩(同 open-access-test):alice@example.com / pw 能登,令牌 tok-alice
    fs.writeFileSync(path.join(tmp, 'v2b-stub.cjs'), String.raw`
const axios = require('axios');
const PANEL = 'https://panel.growth.test';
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
    return tmp;
}
async function start(tmp, env) {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const srv = spawn(process.execPath, ['-r', './v2b-stub.cjs', 'server.js'], {
        cwd: tmp,
        env: Object.assign({}, process.env, {
            NODE_PATH, PORT: String(port), CACHE_TYPE: 'sqlite', ACCESS_PASSWORD: '', OPEN_ACCESS: '', SHARE_TRIAL_MINUTES: '', ADMIN_TOKEN: '',
            LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', TITLE_INDEX_DISABLE: '1', CALENDAR_DISABLE: '1', SHORTS_DISABLE: '1', CORS_PROXY_URL: '', REMOTE_DB_URL: '',
            TMDB_API_KEY: '', DANMU_API_URL: '', SITE_URL: '', FAV_CHECK_DISABLE: '1', CF_AI_ACCOUNT_ID: '', CF_AI_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', VAPID_SUBJECT: '',
            GOOGLE_SITE_VERIFICATION: '', BING_SITE_VERIFICATION: '', BAIDU_SITE_VERIFICATION: '', STATS_DISABLE: ''
        }, env),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    srv.stdout.on('data', d => { log += d; });
    srv.stderr.on('data', d => { log += d; });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 200; i++) {
        await sleep(100);
        try { const r = await fetch(base + '/api/debug'); if (r.ok) return { srv, base, port, log: () => log }; } catch (e) { }
    }
    srv.kill();
    throw new Error('server did not start:\n' + log.slice(-1500));
}
async function stop(X) {
    const p = new Promise(r => X.srv.once('exit', r));
    X.srv.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
    await p;
}
async function req(X, method, p, body, headers) {
    const h = Object.assign({ 'user-agent': UA1 }, headers || {});
    if (method !== 'GET') h['content-type'] = 'application/json';
    const r = await fetch(X.base + p, { method, headers: h, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch (e) { }
    return { status: r.status, text, j, headers: r.headers };
}
const ADM = 'adm-growth-secret';
const admGet = (X) => req(X, 'GET', '/api/admin/growth', null, { 'x-admin-token': ADM });
const admSet = (X, body) => req(X, 'POST', '/api/admin/growth/settings', body, { 'x-admin-token': ADM });
const today = async (X) => (await admGet(X)).j.traffic.today;
const as = (ip, ua) => ({ 'x-real-ip': ip, 'user-agent': ua || UA1 });
// 合约里回包的形状(值另外验)
const IN_KEYS = ['enabled', 'reason', 'host', 'key', 'keySource', 'keyFile', 'endpoint', 'queued', 'today', 'total', 'dropped', 'last', 'lastOkAt', 'nextAt', 'hubsDay', 'started'];
// IndexNow 的 status() 形状(lib/seo-indexnow;后台「开放 / SEO」页读)
function inShapeOk(n) {
    if (!n || !same(Object.keys(n), IN_KEYS)) return 'keys';
    if (typeof n.enabled !== 'boolean' || typeof n.started !== 'boolean' || !['', 'env', 'vercel', 'nosite', 'host', 'nopost'].includes(n.reason)) return 'flags';
    if (!/^[A-Za-z0-9-]{8,128}$/.test(n.key) || !['env', 'settings', 'memory'].includes(n.keySource) || !n.keyFile.endsWith('/' + n.key + '.txt')) return 'key';
    if (!same(Object.keys(n.today), ['day', 'sent', 'max']) || !['queued', 'total', 'dropped', 'lastOkAt', 'nextAt'].every(k => Number.isInteger(n[k]) && n[k] >= 0)) return 'nums';
    if (n.last !== null && !same(Object.keys(n.last), ['at', 'status', 'n', 'ok', 'msg'])) return 'last';
    return '';
}
function stateShapeOk(s) {
    if (!s || !same(Object.keys(s), ['openAccess', 'verify', 'siteUrl', 'seo', 'traffic', 'indexnow', 'signup', 'invite'])) return 'top';
    if (!same(Object.keys(s.invite), ['per', 'd30', 'all']) || !['d30', 'all'].every(k => same(Object.keys(s.invite[k]), ['opened', 'shared', 'friends', 'done', 'member']))) return 'invite';
    if (!same(Object.keys(s.signup), ['days', 'd30', 'all']) || !['d30', 'all'].every(k => same(Object.keys(s.signup[k]), ['used', 'paid']))) return 'signup';
    if (s.indexnow !== null && inShapeOk(s.indexnow)) return 'indexnow:' + inShapeOk(s.indexnow);
    if (!same(Object.keys(s.openAccess), ['effective', 'env', 'override', 'accounts']) || !['effective', 'env', 'accounts'].every(k => typeof s.openAccess[k] === 'boolean')
        || !(s.openAccess.override === null || typeof s.openAccess.override === 'boolean')) return 'openAccess';
    if (!same(Object.keys(s.verify), ['google', 'bing', 'baidu', 'fromEnv']) || !['google', 'bing', 'baidu'].every(k => typeof s.verify[k] === 'string')
        || !same(Object.keys(s.verify.fromEnv), ['google', 'bing', 'baidu']) || !Object.values(s.verify.fromEnv).every(v => typeof v === 'boolean')) return 'verify';
    if (typeof s.siteUrl !== 'string' || /\/$/.test(s.siteUrl)) return 'siteUrl';
    if (!(s.seo === null || (typeof s.seo === 'object' && !Array.isArray(s.seo)))) return 'seo';
    return reportOk(s.traffic, 30, cnToday()) ? 'traffic:' + reportOk(s.traffic, 30, cnToday()) : '';
}
const OPEN_PW = '{"requirePassword":false,"multiUserMode":true,"v2boardEnabled":true,"shareTrial":0,"qrLogin":true,"openAccess":true,"loginAvailable":true,"passwordLogin":true,"signupDays":7}';
const CLOSED_PW = '{"requirePassword":true,"multiUserMode":true,"v2boardEnabled":true,"shareTrial":300,"qrLogin":true}';

if (!Database) ok(false, '装不上 better-sqlite3,端到端没跑');
else {
    const tmp = mkTmp();
    const ENV = { ACCESS_PASSWORD: 'mainpw,alice', ADMIN_TOKEN: ADM, SITE_URL: 'https://growth.example.test/', BING_SITE_VERIFICATION: 'bing-env' };
    let X = null;
    try {
        X = await start(tmp, ENV);
        // 后台要令牌
        const n0 = await req(X, 'GET', '/api/admin/growth'), n1 = await req(X, 'GET', '/api/admin/growth', null, { 'x-admin-token': 'wrong' });
        const n2 = await req(X, 'POST', '/api/admin/growth/settings', { openAccess: true }), n3 = await req(X, 'POST', '/api/admin/growth/settings', { openAccess: true, admin: 'wrong' });
        ok([n0, n1, n2, n3].every(r => r.status === 403 && r.text === '{"error":"Forbidden"}'), '没令牌 / 令牌不对:两个后台接口都 403 {error:Forbidden}', [n0, n1, n2, n3].map(r => r.status));
        const s0 = (await admGet(X)).j;
        ok(!stateShapeOk(s0), '回包形状逐项对合约', stateShapeOk(s0));
        ok(same(s0.openAccess, { effective: false, env: false, override: null, accounts: true }), '没开:effective / env false、没有后台设置、有账号可登', s0.openAccess);
        ok(same(s0.verify, { google: '', bing: 'bing-env', baidu: '', fromEnv: { google: false, bing: true, baidu: false } }), '验证码:没填后台就是环境变量的(fromEnv)', s0.verify);
        ok(s0.siteUrl === 'https://growth.example.test', 'siteUrl = SITE_URL 去掉结尾斜杠', s0.siteUrl);
        ok(s0.seo && typeof s0.seo.enabled === 'boolean', 'seo = lib/seo 的 status() 原样', s0.seo);
        // 🔔 IndexNow:SITE_URL 是 .test 保留域名 → 不提交,但密钥照样生成、存进库、/<key>.txt 照回
        const in0 = s0.indexnow;
        ok(in0 && !inShapeOk(in0) && in0.enabled === false && in0.reason === 'host' && in0.host === 'growth.example.test' && /^[0-9a-f]{32}$/.test(in0.key) && in0.keySource === 'settings'
            && in0.keyFile === 'https://growth.example.test/' + in0.key + '.txt' && in0.queued === 0 && in0.last === null, 'IndexNow:保留域名不提交;自动生成 32 位密钥存进库;密钥文件地址在 SITE_URL 上', in0);
        const kf = await req(X, 'GET', '/' + (in0 && in0.key) + '.txt');
        ok(kf.status === 200 && kf.text === in0.key && /^text\/plain/.test(kf.headers.get('content-type') || '') && /utf-8/i.test(kf.headers.get('content-type') || ''), '/<key>.txt 回密钥本身(text/plain; utf-8)', [kf.status, kf.text, kf.headers.get('content-type')]);
        const kf2 = await req(X, 'GET', '/' + (in0 && in0.key.replace(/^./, c => c === 'a' ? 'b' : 'a')) + '.txt'), rb = await req(X, 'GET', '/robots.txt');
        ok(kf2.status === 404 && rb.status === 200 && /Sitemap:/.test(rb.text), '…别的 .txt 照常(不是密钥 → 404,robots.txt 不受影响)', [kf2.status, rb.status]);
        ok(/\[IndexNow\] 不提交\(SITE_URL 不是公网域名\),密钥文件 https:\/\/growth\.example\.test\/[0-9a-f]{32}\.txt/.test(X.log()), '…启动日志写明不提交的原因', X.log().slice(-1500));
        // 🚫 下架:真 lib/seo 有 block() 才做往返(没有 = 503,后台显示「用不了」)
        const g0 = await req(X, 'GET', '/api/admin/seo/block'), g1 = await req(X, 'POST', '/api/admin/seo/block', { action: 'block', url_or_id: 'tv/1399' });
        ok(g0.status === 403 && g1.status === 403, '下架接口没令牌 403', [g0.status, g1.status]);
        const gl = await req(X, 'GET', '/api/admin/seo/block', null, { 'x-admin-token': ADM });
        if (gl.status === 503) {
            ok(/SEO 模块没加载/.test(gl.j && gl.j.error), 'lib/seo 还没有 block():下架接口 503 + 说明', gl.j);
            console.log('  (这一版 lib/seo 还没有 block() / unblock() / blocked(),真模块的下架往返跳过;⑦ 用假模块验了接口)');
        } else {
            ok(gl.status === 200 && Array.isArray(gl.j), 'GET 下架列表 = 数组', gl.text.slice(0, 200));
            const b1 = await req(X, 'POST', '/api/admin/seo/block', { action: 'block', url_or_id: 'https://growth.example.test/tv/1399', reason: '测试投诉' }, { 'x-admin-token': ADM });
            ok(b1.status === 200 && b1.j.ok === true && b1.j.type === 'tv' && b1.j.id === 1399 && b1.j.items.some(x => x.type === 'tv' && +x.id === 1399 && x.reason === '测试投诉'), '真 lib/seo:下架 tv/1399 → 列表里有', b1.j);
            const lp = await req(X, 'GET', '/tv/1399');
            ok(lp.status === 410 && /noindex/.test(lp.text), '…落地页 410 + noindex', [lp.status, lp.text.slice(0, 200)]);
            const sb = (await admGet(X)).j.seo;
            ok(sb && sb.blocked === 1, '…status() 的 blocked = 1', sb);
            const b2 = await req(X, 'POST', '/api/admin/seo/block', { action: 'unblock', url_or_id: 'tv/1399' }, { 'x-admin-token': ADM });
            ok(b2.status === 200 && !b2.j.items.some(x => +x.id === 1399) && (await req(X, 'GET', '/tv/1399')).status !== 410, '…恢复后列表里没了、不再 410', b2.j);
        }
        ok(s0.traffic.days.length === 30 && s0.traffic.today.day === cnToday(), '流量:最近 30 天,今天在最前');
        ok((await admGet(X)).headers.get('cache-control') === 'no-store', '后台回包不缓存');
        ok((await req(X, 'GET', '/api/auth/check')).text === CLOSED_PW, '没开:/api/auth/check 老回包');
        ok((await req(X, 'GET', '/api/popular')).status === 401, '…大家都在看要令牌(整站登录墙)');
        const ap0 = await req(X, 'POST', '/api/stats/anon-play', {}, as('198.51.100.1'));
        ok(ap0.status === 204 && ap0.text === '' && (await today(X)).anonPlays === 0, '开放访问关着:匿名播放 204、不算');

        // 后台开开放访问:不重启就生效
        const s1 = await admSet(X, { openAccess: true });
        ok(s1.status === 200 && !stateShapeOk(s1.j) && same(s1.j.openAccess, { effective: true, env: false, override: true, accounts: true }), '后台打开:回改完的现状', s1.j && s1.j.openAccess);
        ok((await req(X, 'GET', '/api/auth/check')).text === OPEN_PW, '…/api/auth/check 立刻变成开放访问(不重启)');
        ok((await req(X, 'GET', '/api/popular')).status === 200, '…大家都在看不再要令牌(登录墙跟着撤)');
        ok(/站长改了: open_access=1/.test(X.log()), '…日志写了改了什么');

        // 匿名播放:每 IP 每钟点 120 次
        const plays = [];
        for (let i = 0; i < 125; i++) plays.push(req(X, 'POST', '/api/stats/anon-play', {}, as('198.51.100.1')));
        const pr = await Promise.all(plays);
        ok(pr.every(r => r.status === 204), '…超过上限也一律 204');
        ok((await today(X)).anonPlays === 120, '同一 IP 一个钟点最多算 120 次', (await today(X)).anonPlays);
        await req(X, 'POST', '/api/stats/anon-play', {}, as('198.51.100.2'));
        await req(X, 'POST', '/api/stats/anon-play', {}, as('198.51.100.3', GBOT));
        ok((await today(X)).anonPlays === 121, '别的 IP 照算、爬虫不算');

        // 访客:按 (IP, UA) 每天去重,爬虫不算
        const v0 = (await today(X)).visitors;
        for (const [ip, ua] of [['203.0.113.1', UA1], ['203.0.113.1', UA1], ['203.0.113.1', UA2], ['203.0.113.2', UA1], ['203.0.113.3', GBOT], ['203.0.113.1', UA2]]) await req(X, 'GET', '/api/auth/check', null, as(ip, ua));
        ok((await today(X)).visitors === v0 + 3, '访客:同一 IP + UA 一天一个,换 IP / UA 算新的,爬虫不算', [v0, (await today(X)).visitors]);
        await req(X, 'GET', '/api/config', null, as('203.0.113.9'));
        ok((await today(X)).visitors === v0 + 3, '…只在 /api/auth/check 记');

        // 登录:密码 / 机场 / 扫码
        const L = async () => { const t = await today(X); return [t.loginsPwd, t.loginsV2b, t.loginsQr, t.logins]; };
        ok(same(await L(), [0, 0, 0, 0]), '一开始没人登录');
        ok((await req(X, 'POST', '/api/auth/verify', { password: 'alice' })).j.success === true && same(await L(), [1, 0, 0, 1]), '输密码登录成功 +1 密码登录');
        await req(X, 'POST', '/api/auth/verify', { passwordHash: sha('alice') });
        await req(X, 'POST', '/api/auth/verify', { password: 'nope' });
        ok(same(await L(), [1, 0, 0, 1]), '…会话恢复(passwordHash)/ 密码错不算');
        ok((await req(X, 'POST', '/api/auth/v2board', { email: 'alice@example.com', password: 'pw' })).j.success === true && same(await L(), [1, 1, 0, 2]), 'VPN 账号登录成功 +1');
        await req(X, 'POST', '/api/auth/v2board', { email: 'alice@example.com', password: 'bad' });
        const ck = await req(X, 'POST', '/api/auth/v2board/check', { v2boardToken: 'tok-alice' });
        ok(ck.j && ck.j.success === true && same(await L(), [1, 1, 0, 2]), '…机场密码错 / 免密续期(/check)不算', ck.j);
        const q = (await req(X, 'POST', '/api/auth/qr/new')).j;
        const q1 = await req(X, 'POST', '/api/auth/qr/approve', { code: q.code, auth: { type: 'password', hash: sha('alice') } });
        ok(q1.j && q1.j.ok === true && same(await L(), [1, 1, 1, 3]), '扫码登录:手机确认成功 +1', q1.j);
        const q2 = await req(X, 'POST', '/api/auth/qr/approve', { code: q.code, auth: { type: 'password', hash: sha('alice') } });
        const qb = (await req(X, 'POST', '/api/auth/qr/new')).j;
        const q3 = await req(X, 'POST', '/api/auth/qr/approve', { code: qb.code, auth: { type: 'password', hash: 'nope' } });
        ok(q2.j.ok === false && q3.j.ok === false && same(await L(), [1, 1, 1, 3]), '…同一个码再确认 / 凭据不对:不算', [q2.j, q3.j]);
        const pl = (await req(X, 'POST', '/api/auth/qr/poll', { code: q.code, secret: q.secret })).j;
        const tv = await req(X, 'POST', '/api/auth/verify', { passwordHash: pl.auth && pl.auth.hash });
        ok(pl.status === 'approved' && tv.j.success === true && same(await L(), [1, 1, 1, 3]), '…电视拿到凭据再过 /api/auth/verify(passwordHash)不重复算');

        // 验证码:校验(有一项不对就一项都不改)
        const bads = [
            { openAccess: false, verify: { google: 'has space' } }, { verify: { google: 'x'.repeat(201) } }, { verify: { bing: '<meta name="msvalidate.01" content="ABC" />' } },
            { verify: { google: 123 } }, { verify: 'abc' }, { verify: ['x'] }, { openAccess: '1' }, { openAccess: 1 }, { verify: { baidu: 'a"b' } }, { verify: { google: 'a;b' } }
        ];
        const br = [];
        for (const b of bads) br.push(await admSet(X, b));
        ok(br.every(r => r.status === 400 && r.j && typeof r.j.error === 'string' && r.j.error.length > 0), '格式不对 → 400 {error}', br.map(r => r.status));
        ok(/content=/.test(br[2].j.error) && /200/.test(br[1].j.error), '…错误说明:贴了整段 meta 标签 / 太长', [br[1].j.error, br[2].j.error]);
        const s2 = (await admGet(X)).j;
        ok(s2.openAccess.effective === true && s2.verify.google === '' && s2.verify.bing === 'bing-env', '…一项都没改(连同一个请求里对的 openAccess:false 也没改)', s2);
        const s3 = await admSet(X, { verify: { google: ' g-tok_1,g-tok-2 ', baidu: 'codeva-XyZ=.:+/' } });
        ok(s3.status === 200 && same(s3.j.verify, { google: 'g-tok_1,g-tok-2', bing: 'bing-env', baidu: 'codeva-XyZ=.:+/', fromEnv: { google: false, bing: true, baidu: false } }), '填了 → 去掉首尾空白,生效、fromEnv false', s3.j && s3.j.verify);
        ok((await admSet(X, { verify: { google: 'g'.repeat(200) } })).status === 200 && (await admSet(X, { verify: { google: 'g-tok_1,g-tok-2' } })).status === 200, '正好 200 个字符可以');
        ok(!/g-tok_1|codeva-XyZ/.test(X.log()), '日志里不写验证码本身');
        const home = async () => (await req(X, 'GET', '/', null, { 'accept-encoding': 'br, gzip' })).text;
        let h = await home();
        ok(h.includes('<meta name="google-site-verification" content="g-tok_1">') && h.includes('<meta name="google-site-verification" content="g-tok-2">')
            && h.includes('<meta name="msvalidate.01" content="bing-env">') && h.includes('<meta name="baidu-site-verification" content="codeva-XyZ=.:+/">'), '首页 <head> 换成生效的验证码(后台填的 + 没填的用环境变量)');
        await home(); await home(); await sleep(3000); await home();   // 第二次请求起在后台预压 br / gzip
        await admSet(X, { verify: { google: 'g-new' } });
        h = await home();
        ok(h.includes('content="g-new"') && !h.includes('g-tok_1'), '改了验证码:首页立刻换(整页缓存和预压的 br / gzip 都作废)');
        await admSet(X, { verify: { google: '', bing: 'bing-admin' } });
        let s4 = (await admGet(X)).j.verify;
        h = await home();
        ok(same(s4, { google: '', bing: 'bing-admin', baidu: 'codeva-XyZ=.:+/', fromEnv: { google: false, bing: false, baidu: false } }) && !h.includes('google-site-verification') && h.includes('content="bing-admin"'),
            '清空 Google(环境变量也没有 → 不出标签);后台填的必应盖过环境变量', s4);
        await admSet(X, { verify: { bing: null } });
        s4 = (await admGet(X)).j.verify;
        ok(s4.bing === 'bing-env' && s4.fromEnv.bing === true && (await home()).includes('content="bing-env"'), 'null = 清掉后台的,回到环境变量');

        // 开关:关 / 跟环境变量
        const s5 = (await admSet(X, { openAccess: false })).j;
        ok(same(s5.openAccess, { effective: false, env: false, override: false, accounts: true }) && (await req(X, 'GET', '/api/auth/check')).text === CLOSED_PW, '后台关:立刻回到老回包');
        const s6 = (await admSet(X, { openAccess: null })).j;
        ok(same(s6.openAccess, { effective: false, env: false, override: null, accounts: true }), 'null = 跟环境变量');
        await req(X, 'POST', '/api/stats/anon-play', {}, as('198.51.100.9'));
        ok((await today(X)).anonPlays === 121, '关了以后匿名播放不再算');
        const s7 = (await admSet(X, { openAccess: true, verify: { google: 'g-keep' } })).j;
        ok(s7.openAccess.effective === true && s7.verify.google === 'g-keep', '同一个请求改两项');
        ok((await admSet(X, {})).status === 200 && (await admSet(X, { verify: {} })).status === 200 && (await admGet(X)).j.verify.google === 'g-keep', '空请求 = 什么都不改');
        const before = (await today(X));

        // 重启:设置还在
        await stop(X); X = null;
        X = await start(tmp, ENV);
        ok(/后台「开放 \/ SEO」页设成了开/.test(X.log()) && /开放访问\(OPEN_ACCESS\): 关/.test(X.log()), '重启后:启动日志写明环境变量关着、后台设成了开');
        const s8 = (await admGet(X)).j;
        ok(same(s8.openAccess, { effective: true, env: false, override: true, accounts: true }) && s8.verify.google === 'g-keep', '…设置读得回来', s8.openAccess);
        ok((await req(X, 'GET', '/api/auth/check')).text === OPEN_PW && (await home()).includes('content="g-keep"'), '…/api/auth/check 和首页验证码照后台的');
        ok(s8.indexnow && s8.indexnow.key === s0.indexnow.key && s8.indexnow.keySource === 'settings' && (await req(X, 'GET', '/' + s0.indexnow.key + '.txt')).text === s0.indexnow.key, '…IndexNow 密钥没换(存在库里)', s8.indexnow);
        if (process.platform !== 'win32') {
            const t8 = s8.traffic.today;
            ok(t8.anonPlays === before.anonPlays && t8.loginsPwd === before.loginsPwd && t8.loginsV2b === before.loginsV2b && t8.loginsQr === before.loginsQr && t8.visitors >= before.visitors,
                '…退出时把计数写进库了(SIGTERM)', [before, t8]);
        } else console.log('  (Windows 上 kill 是硬杀进程,"退出时写库"这项跳过;①② 里验了写库本身)');
        await stop(X); X = null;
    } catch (e) {
        ok(false, '端到端跑不起来: ' + String(e && e.stack || e).slice(0, 1200));
        if (X) { try { await stop(X); } catch (e2) { } }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
}

console.log('⑤ 真服务器端到端(没 sqlite / 没配 ADMIN_TOKEN)');
{
    const tmp = mkTmp();
    let X = null;
    try {
        const ENV = { CACHE_TYPE: 'memory', OPEN_ACCESS: '1', ADMIN_TOKEN: ADM };
        X = await start(tmp, ENV);
        const s0 = (await admGet(X)).j;
        ok(!stateShapeOk(s0) && same(s0.openAccess, { effective: true, env: true, override: null, accounts: true }), '没 sqlite:照样回完整现状;环境变量开着', s0 && s0.openAccess);
        ok(s0.siteUrl === X.base, 'siteUrl:没设 SITE_URL 就按请求的站点地址', s0.siteUrl);
        ok(s0.indexnow && s0.indexnow.enabled === false && s0.indexnow.reason === 'nosite' && s0.indexnow.keySource === 'memory' && s0.indexnow.keyFile === '/' + s0.indexnow.key + '.txt'
            && (await req(X, 'GET', '/' + s0.indexnow.key + '.txt')).text === s0.indexnow.key, 'IndexNow:没设 SITE_URL 不提交;没 sqlite 密钥只在内存(照样回密钥文件)', s0.indexnow);
        await req(X, 'POST', '/api/stats/anon-play', {}, as('198.51.100.1'));
        ok((await today(X)).anonPlays === 1, '开着:匿名播放算(只在内存)');
        const s1 = (await admSet(X, { openAccess: false })).j;
        ok(same(s1.openAccess, { effective: false, env: true, override: false, accounts: true }), '后台关掉(盖过环境变量)');
        ok((await req(X, 'GET', '/api/auth/check')).text === '{"requirePassword":false,"multiUserMode":false,"v2boardEnabled":true,"shareTrial":300,"qrLogin":false}', '…/api/auth/check 立刻回老回包');
        await req(X, 'POST', '/api/stats/anon-play', {}, as('198.51.100.1'));
        ok((await today(X)).anonPlays === 1, '…关了不再算');
        await stop(X); X = null;
        X = await start(tmp, ENV);
        const s2 = (await admGet(X)).j;
        ok(same(s2.openAccess, { effective: true, env: true, override: null, accounts: true }) && s2.traffic.today.anonPlays === 0, '没 sqlite:重启回到环境变量、计数清零(只在内存,文档里写了)');
        await stop(X); X = null;
        X = await start(tmp, { CACHE_TYPE: 'memory', ADMIN_TOKEN: '' });
        const a = await req(X, 'GET', '/api/admin/growth', null, { 'x-admin-token': ADM }), b = await req(X, 'POST', '/api/admin/growth/settings', { openAccess: true }, { 'x-admin-token': '' });
        ok(a.status === 403 && b.status === 403, '没配 ADMIN_TOKEN:后台一律 403');
        const c = await req(X, 'GET', '/api/admin/seo/block', null, { 'x-admin-token': ADM }), d = await req(X, 'POST', '/api/admin/seo/block', { action: 'block', url_or_id: 'tv/1' }, { 'x-admin-token': '' });
        ok(c.status === 403 && d.status === 403, '…下架接口也 403', [c.status, d.status]);
        ok((await req(X, 'POST', '/api/stats/anon-play', {})).status === 204, '匿名播放接口照样 204');
        await stop(X); X = null;
    } catch (e) {
        ok(false, '端到端跑不起来: ' + String(e && e.stack || e).slice(0, 1200));
        if (X) { try { await stop(X); } catch (e2) { } }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
}

console.log('⑥ lib/seo-indexnow(离线)');
{
    const { createIndexNow, parseSite, DEF, KEY_RE } = require(path.join(ROOT, 'lib/seo-indexnow/index.js'));
    const { createSiteSettings } = require(path.join(ROOT, 'lib/site-settings/index.js'));
    ok(DEF.endpoint === 'https://api.indexnow.org/indexnow' && DEF.minGapMs === 300e3 && DEF.batchMax === 10000 && DEF.dailyMax === 10000 && DEF.firstDelayMs === 120e3, '默认:api.indexnow.org、5 分钟一次、一次 / 每天 ≤ 10000、启动 2 分钟后');
    const ps = (s) => { const p = parseSite(s); return p.ok ? p.site + '|' + p.host : p.reason; };
    ok(ps(' https://E.Show/x ') === 'https://e.show|e.show' && ['http://localhost:3000', 'https://127.0.0.1', 'https://e.show:8443', 'https://growth.example.test', 'https://nas.local', 'https://u:p@e.show'].every(s => ps(s) === 'host')
        && ['', 'e.show', 'ftp://e.show', null].every(s => ps(s) === 'nosite'), '只替公网域名交;本机 / IP / 带端口 / 保留域名 / 带账号 = host,没设 / 不是网址 = nosite');
    // 假时钟 + 假 POST(按 replies 顺序回状态;'throw' = 网络错)
    function mk(o) {
        o = o || {};
        const X = { T: o.T || Date.parse('2026-11-28T03:00:00Z'), calls: [], replies: (o.replies || []).slice(), logs: [] };
        X.m = createIndexNow(Object.assign({
            siteUrl: () => o.site === undefined ? 'https://e.show' : o.site, now: () => X.T, log: (...a) => X.logs.push(a.join(' ')),
            post: async (url, body, opt) => { X.calls.push({ url, body: JSON.parse(JSON.stringify(body)), opt }); const r = X.replies.length ? X.replies.shift() : 200; if (r === 'throw') throw new Error('ECONNRESET'); return { status: r }; }
        }, o.deps || {}));
        return X;
    }
    const st = (X) => X.m.status();
    ok(mk({ deps: { envKey: ' my-key-1234 ' } }).m.status().keySource === 'env' && mk({ deps: { envKey: ' my-key-1234 ' } }).m.keyFile() === 'https://e.show/my-key-1234.txt', 'INDEXNOW_KEY 合格就用它');
    const e2 = mk({ deps: { envKey: 'bad key!', settings: createSiteSettings({ db: () => null }) } });
    ok(/^[0-9a-f]{32}$/.test(e2.m.key()) && st(e2).keySource === 'memory' && e2.logs.some(l => /INDEXNOW_KEY 格式不对/.test(l)) && !KEY_RE.test('a'.repeat(7)) && !KEY_RE.test('a_bcdefgh'), '不合格 → 自动生成(记日志);没 sqlite = memory');
    if (Database) {
        const d = new Database(':memory:'), s1 = createSiteSettings({ db: () => d }), kk = mk({ deps: { settings: s1 } }).m.key();
        ok(s1.get('indexnow_key') === kk && mk({ deps: { settings: createSiteSettings({ db: () => d }) } }).m.status().keySource === 'settings'
            && mk({ deps: { settings: createSiteSettings({ db: () => d }) } }).m.key() === kk, '生成的密钥存进 site_settings,"重启"读回同一个');
    }
    const A = mk({ deps: { opts: { queueMax: 4 } } });
    ok(A.m.add(['https://e.show/tv/1', 'https://e.show/tv/1#x', 'http://E.SHOW/tv/2', 'https://x.com/tv/3', 'https://sub.e.show/tv/4', 'https://u:p@e.show/tv/5', 'javascript:alert(1)', 7, null]) === 2
        && A.m.add('https://e.show/tv/9') === 0 && A.m.addPaths(['/tv/9', '//evil.com/x', 'tv/10']) === 1 && A.m.addPaths(['/a', '/b', '/c']) === 3 && st(A).queued === 4, 'add 只收本站 http(s)、去 #、去重;addPaths 只收 / 开头;队列有上限');
    // 第一次:新地址 + 今天的列表页;5 分钟内不再交;北京时间换天列表页再交一次
    const B = mk();
    B.m.add(['https://e.show/tv/1']);
    await B.m.tick();
    const c0 = B.calls[0];
    ok(c0 && c0.url === DEF.endpoint && same(Object.keys(c0.body), ['host', 'key', 'keyLocation', 'urlList']) && c0.body.host === 'e.show' && c0.body.keyLocation === 'https://e.show/' + B.m.key() + '.txt'
        && same(c0.body.urlList, ['https://e.show/tv/1', 'https://e.show/', 'https://e.show/today', 'https://e.show/category/tv', 'https://e.show/category/movie', 'https://e.show/category/anime', 'https://e.show/category/variety']),
        'POST { host, key, keyLocation, urlList }:新地址在前,当天第一次带上列表页', c0);
    ok(st(B).today.sent === 7 && st(B).last.ok && st(B).nextAt === B.T + 300e3, '成功:记今天交了几条,下次最早 5 分钟后', st(B));
    B.m.add(['https://e.show/tv/2']); B.T += 299e3;
    const g1 = await B.m.tick(); B.T += 1e3; const g2 = await B.m.tick();
    B.T = Date.parse('2026-11-28T16:00:30Z'); await B.m.tick();
    ok(!g1 && g2 && same(B.calls[1].body.urlList, ['https://e.show/tv/2']) && B.calls[2].body.urlList.length === 6 && st(B).today.day === '2026-11-29' && st(B).today.sent === 6, '5 分钟内不交;北京时间第二天列表页再交、数从 0 算');
    const C = mk({ deps: { opts: { batchMax: 3, dailyMax: 7 }, hubs: () => [] } });
    for (let i = 1; i <= 10; i++) C.m.add(['https://e.show/tv/' + i]);
    for (let i = 0; i < 4; i++) { await C.m.tick(); C.T += 300e3; }
    ok(same(C.calls.map(c => c.body.urlList.length), [3, 3, 1]) && st(C).queued === 3, '一次 ≤ batchMax、每天 ≤ dailyMax(剩下的明天交)');
    // 失败:429 / 5xx / 网络错 → 放回队首、退避 10 分钟起翻倍(≤ 1 小时),成功后归零;403 放回 1 小时后再交;422 / 400 丢掉;202 算成功
    const D = mk({ replies: [429, 503, 'throw', 'throw', 200, 403, 422, 202], deps: { hubs: () => [] } });
    D.m.add(['https://e.show/tv/1']);
    const gaps = [], codes = [];
    for (let i = 0; i < 5; i++) { await D.m.tick(); gaps.push((st(D).nextAt - D.T) / 60e3); codes.push(st(D).last.status); if (i === 0) D.m.add(['https://e.show/tv/2']); D.T = st(D).nextAt; }
    ok(same(gaps, [10, 20, 40, 60, 5]) && same(codes, [429, 503, 0, 0, 200]) && same(D.calls[1].body.urlList, ['https://e.show/tv/1', 'https://e.show/tv/2']) && D.logs.some(l => /ECONNRESET/.test(l)) && st(D).today.sent === 2 && st(D).queued === 0,
        '429 / 503 / 网络错:放回队首、退避 10→20→40→60 分钟;成功后回到 5 分钟', [gaps, codes]);
    D.m.add(['https://e.show/tv/3']); await D.m.tick();
    ok(st(D).last.status === 403 && st(D).queued === 1 && st(D).nextAt === D.T + 3600e3 && D.logs.some(l => /403/.test(l) && /\.txt/.test(l)), '403:放回去、1 小时后再交,日志提示看密钥文件');
    D.T += 3600e3; await D.m.tick();
    D.m.add(['https://e.show/tv/4']); D.T += 300e3; await D.m.tick();
    ok(st(D).dropped === 1 && st(D).last.status === 202 && st(D).last.ok && st(D).today.sent === 3, '422:这批丢掉;202 算成功', st(D));
    let release;
    const slow = createIndexNow({ siteUrl: () => 'https://e.show', hubs: () => [], post: () => new Promise(r => { release = () => r({ status: 200 }); }) });
    slow.add(['https://e.show/tv/1']);
    const p1 = slow.tick(), p2 = await slow.tick();
    release(); await p1;
    ok(p2 === false && slow.status().today.sent === 1, '提交还没回来时不并发');
    // 状态存 site_settings:重启后接着守间隔 / 今天的数;存坏了不当真
    const mem = createSiteSettings({ db: () => null });
    const G = mk({ deps: { settings: mem, hubs: () => [] } });
    G.m.add(['https://e.show/tv/1']); await G.m.tick();
    const G2 = mk({ T: G.T + 60e3, deps: { settings: mem, hubs: () => [] } });
    G2.m.add(['https://e.show/tv/2']);
    const r1 = await G2.m.tick(); G2.T += 240e3; const r2 = await G2.m.tick();
    mem.set('indexnow_state', '{"nextAt":99999999999999,"sent":"x"}');
    const G3 = mk({ T: G.T, deps: { settings: mem } });
    ok(!r1 && r2 && st(G2).today.sent === 2 && G2.m.key() === G.m.key() && st(G3).nextAt === G.T + 300e3 && st(G3).today.sent === 0, '"重启"后接着守 5 分钟、今天的数接着算、密钥不变;存的状态坏了不当真');
    // 列表页名单还没好(null):不算今天交过,好了再交;别的照常交
    let ready = null;
    const N = mk({ deps: { hubs: () => ready } });
    N.m.add(['https://e.show/tv/1']); await N.m.tick(); N.T += 60e3; await N.m.tick();
    ready = ['/', '/top']; N.T += 240e3; await N.m.tick(); N.T += 300e3; await N.m.tick();
    ok(same(N.calls.map(c => c.body.urlList), [['https://e.show/tv/1'], ['https://e.show/', 'https://e.show/top']]), '名单还没好 → 先交别的,好了当天补交、只交一次', N.calls.map(c => c.body.urlList));
    // 排队的地址存库:重启接着交;交上 / 丢掉才删,失败的留着;超过上限丢最早的
    if (Database) {
        const d = new Database(':memory:'), P = (o) => mk({ T: o && o.T, replies: o && o.replies, deps: { db: () => d, hubs: () => [], opts: { queueMax: 4, batchMax: 2 } } });
        const rows = () => d.prepare('SELECT u FROM indexnow_queue ORDER BY n').all().map(r => r.u.slice(18));
        const u = (...n) => n.map(i => 'https://e.show/tv/' + i);
        const P1 = P(); P1.m.add(u(1, 2)); P1.m.add(u(2, 3));
        const P2 = P(); P2.m.add(u(4));
        ok(same(rows(), ['1', '2', '3', '4']) && st(P2).queued === 4, '"重启"后:上次没交完的还在、排在前面', [rows(), st(P2).queued]);
        await P2.m.tick();
        ok(same(P2.calls[0].body.urlList, u(1, 2)) && same(rows(), ['3', '4']), '交上了 → 从库里删');
        const P3 = P({ T: P2.T, replies: [503, 422] });
        await P3.m.tick();
        ok(same(P3.calls[0].body.urlList, u(3, 4)) && same(rows(), ['3', '4']) && st(P3).queued === 2, '503:放回去,库里也留着');
        P3.T = st(P3).nextAt; await P3.m.tick();
        ok(rows().length === 0 && st(P3).dropped === 2 && st(P3).queued === 0, '422:丢掉,库里也删');
        P3.m.add(u(5, 6, 7, 8, 9));
        ok(same(rows(), ['6', '7', '8', '9']) && st(P3).queued === 4, '超过上限丢最早的,库里一起丢', rows());
        const Q = mk({ deps: { db: () => { throw new Error('locked'); }, hubs: () => [] } }), Z = new Database(':memory:'); Z.close();
        const Q2 = mk({ deps: { db: () => Z, hubs: () => [] } });
        for (const x of [Q, Q2]) { x.m.add(u(1)); await x.m.tick(); }
        ok(Q.calls.length === 1 && Q2.calls.length === 1 && Q2.logs.some(l => /只放内存/.test(l)), '库拿不到 / 读写出错:退回只放内存,照样交');
        // 偶尔写不进去一次:后面的照样存
        const K = new Database(':memory:'), kf = { exec: (s) => K.exec(s), prepare: (s) => K.prepare(s), n: 0, transaction: (fn) => { if (kf.n++ === 0) throw new Error('database is locked'); return K.transaction(fn); } };
        const Q3 = mk({ deps: { db: () => kf, hubs: () => [] } });
        Q3.m.add(u(1)); Q3.m.add(u(2));
        ok(same(K.prepare('SELECT u FROM indexnow_queue').all().map(r => r.u), u(2)) && st(Q3).queued === 2, '库忙了一次:那条只在内存,后面的照样存');
    }
    // 关着 / 不能交:不收不交,密钥照有
    for (const [o, why] of [[{ deps: { disabled: 'env' } }, 'env'], [{ deps: { disabled: 'vercel' } }, 'vercel'], [{ site: '' }, 'nosite'], [{ site: 'http://localhost:3000' }, 'host']]) {
        const H = mk(o);
        const n = H.m.add(['https://e.show/tv/1']) + H.m.addPaths(['/tv/2']), t = await H.m.tick();
        ok(n === 0 && !t && !H.calls.length && st(H).reason === why && !st(H).enabled && !inShapeOk(st(H)), '不提交(' + why + '):不收不交、照样有密钥', st(H));
    }
    const S = mk({ deps: { hubs: () => [] } });
    S.m.add(['https://e.show/tv/1']); S.m.start();
    const started = st(S).started && !S.calls.length;
    S.m.stop();
    ok(started && !st(S).started && await S.m.tick() === false && !inShapeOk(st(B)), 'start() 不马上交(2 分钟后);stop() 后不再交;status() 形状');
}

console.log('⑦ 下架接口端到端(假 lib/seo)');
{
    const STUB = String.raw`// 测试用假 lib/seo:按合约实现 block / unblock / blocked / homeHtml / onUrls
module.exports = function createSeo() {
    const calls = [], list = [];
    let listeners = 0, homeN = 0, fail = '';
    return {
        install(app) {
            app.get('/__stub/seo', (req, res) => res.json({ calls, listeners, homeN }));
            app.get('/__stub/fail', (req, res) => { fail = String(req.query.m || ''); res.json({}); });
        },
        canonicalForPlaySync() { return null; }, footerHtml() { return ''; }, start() { }, stop() { },
        homeHtml() { homeN++; return '<section class="dg-seo-home"><h1>E视界</h1>下架:' + list.map((b) => b.type + '/' + b.id).join(',') + '</section>'; },
        onUrls(fn) { if (typeof fn === 'function') listeners++; },
        block(o) { calls.push(['block', o]); if (fail) throw new Error(fail); if (!list.some((x) => x.type === o.type && x.id === o.id)) list.unshift({ type: o.type, id: o.id, name: '剧' + o.id, reason: o.reason, at: 1 }); return { ok: true }; },
        unblock(o) { calls.push(['unblock', o]); const i = list.findIndex((x) => x.type === o.type && x.id === o.id); if (i >= 0) list.splice(i, 1); return { ok: true }; },
        blocked() { return list.map((x) => Object.assign({}, x)); },
        status() { return { enabled: true, blocked: list.length }; }
    };
};
`;
    const tmp = mkTmp(STUB);
    let X = null;
    try {
        X = await start(tmp, { CACHE_TYPE: 'memory', ADMIN_TOKEN: ADM });
        const H = { 'x-admin-token': ADM };
        const post = (body) => req(X, 'POST', '/api/admin/seo/block', body, H);
        const stub = async () => (await req(X, 'GET', '/__stub/seo')).j;
        const n0 = await req(X, 'GET', '/api/admin/seo/block'), n1 = await req(X, 'POST', '/api/admin/seo/block', { action: 'block', url_or_id: 'tv/1' }, { 'x-admin-token': 'wrong' });
        const g0 = await req(X, 'GET', '/api/admin/seo/block', null, H);
        ok((await stub()).listeners === 1 && n0.status === 403 && n1.status === 403 && !(await stub()).calls.length && g0.status === 200 && same(g0.j, []) && g0.headers.get('cache-control') === 'no-store',
            '订阅了 seo.onUrls;没令牌 403(不调 seo);GET = seo.blocked() 原样、不缓存');
        await req(X, 'GET', '/'); await req(X, 'GET', '/');
        const homeN0 = (await stub()).homeN;
        const goods = [['https://e.show/tv/123', 'tv', 123], ['/movie/456/', 'movie', 456], ['movie:457', 'movie', 457], [' TV/77 ', 'tv', 77],
            ['https://www.themoviedb.org/tv/1399-game-of-thrones', 'tv', 1399], ['/tv/125/2/5', 'tv', 125], ['https://e.show/tv/126/season/2?x=1#y', 'tv', 126]];
        const got = [];
        for (const [u, type, id] of goods) { const r = await post({ action: 'block', url_or_id: u, reason: '  版权方\n投诉 ' }); got.push(r.status === 200 && r.j.ok === true && r.j.type === type && r.j.id === id && r.j.items.some(x => x.type === type && x.id === id)); }
        ok(got.every(Boolean) && same((await stub()).calls[0], ['block', { type: 'tv', id: 123, reason: '版权方 投诉' }]), '落地页网址 / movie/456/ / movie:457 / 大写 / TMDB 网址 / 分集页 / 季页 → 整部片下架;seo.block({ type, id, reason })', got);
        const home = (await req(X, 'GET', '/')).text;
        ok((await stub()).homeN > homeN0 && home.includes('下架:tv/126,tv/125,tv/1399'), '下架后首页整页缓存作废(马上重新问 homeHtml)');
        const br = [];
        for (const u of ['abc', 'tv/0', 'person/1', '', 'tv/1234567890', 'https://e.show/tv/12/3/4/5', 'ftp://e.show/tv/1', 123, { a: 1 }]) br.push((await post({ action: 'block', url_or_id: u })).status);
        for (const b of [{ action: 'delete', url_or_id: 'tv/1' }, { url_or_id: 'tv/1' }, { action: 'block', url_or_id: 'tv/1', reason: 5 }]) br.push((await post(b)).status);
        ok(br.every(s => s === 400) && (await stub()).calls.length === goods.length && /认不出是哪部片/.test((await post({ action: 'block', url_or_id: 'abc' })).j.error), '认不出 / action 不对 / reason 不是字符串 → 400(带说明),不调 seo', br);
        await post({ action: 'block', url_or_id: 'tv/9', reason: '长'.repeat(300) });
        const u1 = await post({ action: 'unblock', url_or_id: 'https://e.show/tv/123' });
        ok((await stub()).calls.slice(-2)[0][1].reason.length === 200 && u1.status === 200 && !u1.j.items.some(x => x.id === 123) && same((await stub()).calls.slice(-1)[0], ['unblock', { type: 'tv', id: 123 }]), 'reason ≤ 200 字;恢复 = seo.unblock({ type, id }),回恢复后的列表');
        await req(X, 'GET', '/__stub/fail?m=' + encodeURIComponent('库坏了'));
        const f1 = await post({ action: 'block', url_or_id: 'tv/5' });
        ok(f1.status === 500 && f1.j.error === '库坏了' && (await admGet(X)).j.seo.blocked === goods.length, 'seo.block 抛错 → 500 + 原因;现状里 seo.blocked 跟着 status()');
        ok(/\[SEO\] 站长下架了 tv\/123/.test(X.log()) && /\[SEO\] 站长恢复了 tv\/123/.test(X.log()) && !/版权方/.test(X.log()), '日志写下架 / 恢复了哪部(不写原因)');
        await stop(X); X = null;
    } catch (e) {
        ok(false, '端到端跑不起来: ' + String(e && e.stack || e).slice(0, 1200));
        if (X) { try { await stop(X); } catch (e2) { } }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
