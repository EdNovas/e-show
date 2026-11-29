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
// 改 lib/site-settings、lib/traffic-stats、server.js 的「开放 / SEO」一节 / openAccessOn / 访客和登录计数后必跑。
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
    ok(/touchUser\(v2boardUserToken, \{ label: email, login: true \}\);\n\s*if \(trafficStats\) trafficStats\.login\('v2b'\);/.test(SJ) && SJ.split("trafficStats.login('v2b')").length === 2, 'VPN 账号登录成功记一次(免密续期 /check 不记)');
    ok(/if \(password && !passwordHash\) \{\n\s*touchUser\(inputHash, \{ login: true \}\);\n\s*if \(trafficStats\) trafficStats\.login\('pwd'\);/.test(SJ) && SJ.split("trafficStats.login('pwd')").length === 2, '独立密码:只有输了密码的真登录记一次');
    const qa = SJ.indexOf("app.post('/api/auth/qr/approve', (req, res, next) => {"), qr = SJ.indexOf('qrLogin.registerRoutes(app);');
    ok(qa > 0 && qa < qr && /if \(o && o\.ok === true && trafficStats\) trafficStats\.login\('qr'\);/.test(SJ.slice(qa, qr)), '扫码登录:挂在模块的 /approve 前面,回 ok:true 才记');
    ok(/siteSettings\.onChange\(\(k\) => \{ if \(\/\^verify_\/\.test\(k\)\) _spaCache\.hosts\.clear\(\); \}\);/.test(SJ) && /_spaBuild\(_spaCache\.tpl, siteUrl, foot, seoVerifyCodes\(\)\)/.test(SJ), '首页整页缓存按生效的验证码做,验证码一变就作废');
    ok(SJ.indexOf("require('./lib/site-settings')") > SJ.indexOf('const REQ_DB_OK = ') && SJ.indexOf("require('./lib/traffic-stats')") > SJ.indexOf('const REQ_DB_OK = '), '两个模块在 REQ_DB_OK 定义之后创建(构造时就能读库)');
    ok(!/site-settings|traffic-stats|\/api\/admin\/growth|anon-play/.test(AJ), 'Vercel 那份(api/index.js)没有这些(开放访问在那边只看环境变量)');
}

console.log('④ 真服务器端到端(sqlite)');
const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
function mkTmp() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-growth-'));
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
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
function stateShapeOk(s) {
    if (!s || !same(Object.keys(s), ['openAccess', 'verify', 'siteUrl', 'seo', 'traffic'])) return 'top';
    if (!same(Object.keys(s.openAccess), ['effective', 'env', 'override', 'accounts']) || !['effective', 'env', 'accounts'].every(k => typeof s.openAccess[k] === 'boolean')
        || !(s.openAccess.override === null || typeof s.openAccess.override === 'boolean')) return 'openAccess';
    if (!same(Object.keys(s.verify), ['google', 'bing', 'baidu', 'fromEnv']) || !['google', 'bing', 'baidu'].every(k => typeof s.verify[k] === 'string')
        || !same(Object.keys(s.verify.fromEnv), ['google', 'bing', 'baidu']) || !Object.values(s.verify.fromEnv).every(v => typeof v === 'boolean')) return 'verify';
    if (typeof s.siteUrl !== 'string' || /\/$/.test(s.siteUrl)) return 'siteUrl';
    if (!(s.seo === null || (typeof s.seo === 'object' && !Array.isArray(s.seo)))) return 'seo';
    return reportOk(s.traffic, 30, cnToday()) ? 'traffic:' + reportOk(s.traffic, 30, cnToday()) : '';
}
const OPEN_PW = '{"requirePassword":false,"multiUserMode":true,"v2boardEnabled":true,"shareTrial":0,"qrLogin":true,"openAccess":true,"loginAvailable":true,"passwordLogin":true}';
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
        ok((await req(X, 'POST', '/api/stats/anon-play', {})).status === 204, '匿名播放接口照样 204');
        await stop(X); X = null;
    } catch (e) {
        ok(false, '端到端跑不起来: ' + String(e && e.stack || e).slice(0, 1200));
        if (X) { try { await stop(X); } catch (e2) { } }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
