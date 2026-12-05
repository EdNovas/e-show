#!/usr/bin/env node
// 👣 没登录访客逐次记录(lib/visitor-log + server.js 接线)回归:node scripts/visitor-log-test.mjs
//  ① classifySource:搜索引擎 12 家 / 社交 / 别的网站 / App 引荐(android-app://)/ 没引荐时 utm / 分享链接 / App / 直接打开;搜索词;像而不是的主机
//  ② createVisitorLog(内存 better-sqlite3 + 假时钟):表结构;合并幂等、max / 并集(旧偏移不变)、晚到的旧快照不回退、客户端时钟偏了不影响偏移;
//     时长封顶(服务器上已过的秒数 + 300);新会话额度(每 IP 每钟点 40、全站每天 N,重启后从库里数、北京零点重算);列表 / 字符串上限、控制字符;
//     16KB;爬虫 / 坏 sid / 坏 vid / 换 vid / v≠1 / 关掉都不收;乱七八糟的输入不抛错;超期清理 + 改保留天数立刻清;设置校验;
//     登录转化(认得的令牌才算、只一次、只记到已有的行、loginOf 抛错不影响);列表筛选(来源 / f / q / 分页 / 范围)、汇总各数、详情同访客 / 同 IP;
//     汇总缓存;清空;没库 / 库坏了不抛错、回 dbOk:false
//  ③ server.js 接线(静态):上报接口在全局 JSON 解析 / 通用限流前面、IP 和限次怎么取;模块在 REQ_DB_OK 之后创建;四个后台接口先验令牌;
//     登录转化的令牌闸门、密码原文不进库
//  ④ 真服务器端到端(CACHE_TYPE=sqlite):text/plain / application/json / 写坏了 / 超 16KB / 爬虫 / 超频都 204;服务器侧事实(IP / 国家 / 城市 / 域名 / 设备);
//     后台要令牌、回包形状;登录转化(独立密码、VPN 账号、认不得的令牌);设置开关 / 保留天数;清空;没 sqlite 时后台回 dbOk:false
// 改 lib/visitor-log/index.js、server.js 的 /api/stats/visit 或「访客」后台接口后必跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const SJ = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').split('\r\n').join('\n');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 700))); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortedEntries = (o) => JSON.stringify(Object.entries(o || {}).sort((x, y) => (x[0] < y[0] ? -1 : 1)));
let Database = null;
try { Database = require('better-sqlite3'); new Database(':memory:').close(); } catch (e) { Database = null; }
const VL = require(path.join(ROOT, 'lib/visitor-log/index.js'));
const { createVisitorLog, classifySource, mergeRow, DEF, SEARCH } = VL;

const UA1 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA2 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const GBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const HEADLESS = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36';
const DAY = 86400e3, HOUR = 3600e3;
const LIST_KEYS = ['dbOk', 'enabled', 'days', 'range', 'total', 'page', 'size', 'summary', 'rows'];
const SUMMARY_KEYS = ['sessions', 'visitors', 'search', 'watched', 'buy', 'login', 'prompted', 'avgDwell', 'avgWatch', 'sources', 'countries', 'titles', 'landings'];
const ROW_KEYS = ['sid', 'vid', 'started', 'last', 'host', 'ip', 'country', 'region', 'city', 'device', 'app', 'source', 'ref', 'kw', 'land', 'landTitle', 'entry',
    'pages', 'dwell', 'watch', 'opens', 'pageViews', 'plays', 'buy', 'buyAt', 'buyWhere', 'prompts', 'promptN', 'loginKind', 'loginLabel', 'loginAt', 'visits'];
const DETAIL_ROW_KEYS = ROW_KEYS.concat(['ua', 'screen', 'tz', 'lang']);
const LITE_KEYS = ['sid', 'started', 'source', 'land', 'landTitle', 'dwell', 'watch', 'buy', 'loginAt', 'device', 'ip'];
const COLS = ['sid', 'vid', 'started', 'last', 'host', 'ip', 'country', 'region', 'city', 'ua', 'device', 'app', 'source', 'ref', 'kw', 'land', 'land_title', 'entry',
    'pages', 'dwell', 'watch', 'opens', 'page_views', 'plays', 'buy', 'buy_at', 'buy_where', 'prompts', 'prompt_n', 'login_kind', 'login_label', 'login_at', 'screen', 'tz', 'lang'];
// 16 位 [a-z0-9] 的 sid / vid:前缀 + 补零的序号
const id = (p, n) => p + String(n || 0).padStart(16 - p.length, '0');
const PWD = sha('alice'), V2T = 'v2board_' + sha('a@b.c');
const KNOWN = { [PWD]: { kind: 'pwd', label: '独立密码 #1' }, [V2T]: { kind: 'v2b', label: 'a@b.c' } };
const F = (ip, o) => Object.assign({ ip, key: ip, country: 'US', region: 'California', city: 'San Jose', ua: UA1, host: 'e.show' }, o || {});
function snap(o) {
    o = o || {};
    const t0 = o.t0 !== undefined ? o.t0 : Date.parse('2026-11-28T04:00:00Z');
    return Object.assign({ v: 1, sid: id('s', 1), vid: id('v', 1), src: 'seo', t0, ref: '', land: '/tv/1', lt: '剧', pg: 1, ms: 0, pv: [['/tv/1', '剧', t0]], op: [], pl: [],
        bu: 0, bw: '', pr: {}, app: '', sw: 1920, sh: 1080, tz: 'Asia/Shanghai', lang: 'zh-CN', anon: 1, lg: undefined }, o);
}

console.log('① classifySource');
{
    const T = [
        ['https://www.google.com/', '/', '', 'Google', ''],
        ['https://www.google.com.hk/search?q=庆余年', '/', '', 'Google', '庆余年'],
        ['https://www.google.co.jp/', '/', '', 'Google', ''],
        ['android-app://com.google.android.googlequicksearchbox/', '/', '', 'Google', ''],
        ['https://cn.bing.com/search?q=e%E8%A7%86%E7%95%8C', '/', '', 'Bing', 'e视界'],
        ['https://www.baidu.com/s?wd=电视剧', '/', '', '百度', '电视剧'],
        ['https://m.baidu.com/from=844b/s?word=繁花', '/', '', '百度', '繁花'],
        ['https://www.sogou.com/web?query=abc', '/', '', '搜狗', 'abc'],
        ['https://www.so.com/s?q=360', '/', '', '360搜索', '360'],
        ['https://m.sm.cn/s?q=sm', '/', '', '神马', 'sm'],
        ['https://duckduckgo.com/', '/', '', 'DuckDuckGo', ''],
        ['https://yandex.ru/search/?text=kino', '/', '', 'Yandex', 'kino'],
        ['https://search.yahoo.co.jp/search?p=drama', '/', '', 'Yahoo', 'drama'],
        ['https://search.naver.com/search.naver?query=k', '/', '', 'Naver', 'k'],
        ['https://www.ecosia.org/', '/', '', 'Ecosia', ''],
        ['https://search.brave.com/', '/', '', 'Brave', ''],
        ['https://t.co/AbC', '/', '', 'X', ''],
        ['https://x.com/someone', '/', '', 'X', ''],
        ['https://twitter.com/', '/', '', 'X', ''],
        ['https://l.facebook.com/l.php', '/', '', 'Facebook', ''],
        ['https://l.instagram.com/', '/', '', 'Instagram', ''],
        ['https://t.me/somechannel', '/', '', 'Telegram', ''],
        ['https://web.telegram.org/', '/', '', 'Telegram', ''],
        ['https://www.reddit.com/r/x', '/', '', 'Reddit', ''],
        ['https://www.youtube.com/', '/', '', 'YouTube', ''],
        ['https://weibo.com/', '/', '', '微博', ''],
        ['https://mp.weixin.qq.com/s/x', '/', '', '微信', ''],
        ['https://mail.qq.com/', '/', '', 'QQ', ''],
        ['https://forum.example.org/t/1', '/', '', '其它网站', ''],
        ['https://notso.com/', '/', '', '其它网站', ''],
        ['https://googlefake.net/', '/', '', '其它网站', ''],
        ['https://bing.com.evil.net/', '/', '', '其它网站', ''],
        ['https://www.google.com/', '/tv/1?utm_source=newsletter', '', 'Google', ''],
        ['', '/tv/1?utm_source=newsletter&utm_medium=mail', '', 'utm:newsletter', ''],
        ['', '/?play=tv-1&s=abc123', '', '分享链接', ''],
        ['', '/', 'app', 'App', ''],
        ['', '/tv/1', 'pwa', '直接打开', ''],
        ['', '/', '', '直接打开', ''],
        ['garbage', '/', '', '直接打开', ''],
        ['', '', '', '直接打开', '']
    ];
    const bad = T.map(([ref, land, app, src, kw]) => [ref, classifySource(ref, land, app), src, kw]).filter(([, r, src, kw]) => r.source !== src || r.kw !== kw);
    ok(!bad.length, '来源表 ' + T.length + ' 项全对', bad.map(([ref, r, src]) => [ref, r.source, src]));
    ok(classifySource('https://forum.example.org/t/1', '/', '').refHost === 'forum.example.org', '别的网站:留引荐主机');
    ok(classifySource('', '/?utm_source=' + 'x'.repeat(60), '').source === 'utm:' + 'x'.repeat(30), 'utm 值最多 30 个字');
    ok(classifySource('https://www.google.com/search?q=' + 'k'.repeat(300), '/', '').kw.length === 100, '搜索词最多 100 个字');
    ok(SEARCH.length === 12 && same(SEARCH, ['Google', 'Bing', '百度', '搜狗', '360搜索', '神马', 'DuckDuckGo', 'Yandex', 'Yahoo', 'Naver', 'Ecosia', 'Brave']), '「搜索」筛选 = 这 12 家');
}

console.log('② createVisitorLog(内存 sqlite + 假时钟)');
if (!Database) ok(false, '装不上 better-sqlite3,② 没跑');
else {
    const { createSiteSettings } = require(path.join(ROOT, 'lib/site-settings/index.js'));
    const mk = (o) => {
        const d = new Database(':memory:');
        const clock = { t: Date.parse('2026-11-28T04:00:00Z') };
        const S = createSiteSettings({ db: () => d });
        const V = createVisitorLog(Object.assign({ db: () => d, settings: S, now: () => clock.t, loginOf: (tk) => KNOWN[tk] || null, opts: { cacheMs: 0 } }, o || {}));
        const raw = (sid) => { try { return d.prepare('SELECT * FROM visitor_sessions WHERE sid = ?').get(sid) || null; } catch (e) { return null; } };   // 还没建表 = 没有
        return { d, clock, S, V, raw, row: (sid) => V.detail(sid).row };
    };
    ok(DEF.bodyMax === 16384 && DEF.perIpHour === 40 && DEF.dayMax === 30000 && DEF.days === 30 && DEF.daysMax === 180 && DEF.pv === 30 && DEF.op === 40 && DEF.pl === 40 && DEF.pr === 20 && DEF.titleScan === 20000,
        '默认:16KB / 每 IP 每钟点 40 / 每天 30000 / 留 30 天(最多 180)/ 列表 30·40·40·20 / 汇总最多扫 2 万行');
    ok(same(Object.keys(mergeRow(null, snap(), Date.now(), F('1.1.1.1'))), COLS), 'mergeRow 出来的行 = 表的列');

    // 字段 / 幂等 / max·并集 / 封顶
    {
        const A = mk();
        const cols = A.d.prepare('PRAGMA table_info(visitor_sessions)').all();
        A.V.list({});
        const cols2 = A.d.prepare('PRAGMA table_info(visitor_sessions)').all().map(c => c.name);
        const idx = A.d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'visitor_sessions' AND name LIKE 'idx_vs_%' ORDER BY name").all().map(r => r.name);
        ok(cols.length === 0 && same(cols2, COLS) && A.d.prepare('PRAGMA table_info(visitor_sessions)').all()[0].pk === 1 && same(idx, ['idx_vs_ip', 'idx_vs_last', 'idx_vs_started', 'idx_vs_vid']),
            '表用到时才建:visitor_sessions(sid 主键 + 合约里的列)+ started / last / vid / ip 索引', { cols2, idx });
        const t0 = A.clock.t + HOUR;      // 客户端时钟快一小时:偏移只看相对 t0
        const s1 = snap({ sid: id('a', 1), vid: id('va'), t0, ref: 'https://www.google.com/search?q=庆余年', land: '/tv/123?x=1', lt: '庆余年 - E视界', ms: 4000, pv: [['/tv/123', '庆余年', t0 + 1000]] });
        const start = A.clock.t;
        ok(A.V.record(F('203.0.113.1'), s1) === true, '收第一份快照');
        const r = A.row(id('a', 1));
        ok(!!r && same(Object.keys(r), DETAIL_ROW_KEYS), '详情行的字段 = 合约', r && Object.keys(r));
        ok(r && r.started === start && r.last === start && r.source === 'Google' && r.kw === '庆余年' && r.ref === s1.ref && r.ip === '203.0.113.1' && r.country === 'US' && r.region === 'California'
            && r.city === 'San Jose' && r.host === 'e.show' && r.device === 'Windows · Chrome' && r.entry === 'seo' && r.app === '' && r.land === '/tv/123?x=1' && r.landTitle === '庆余年 - E视界'
            && r.pages === 1 && r.dwell === 4 && r.watch === 0 && same(r.pageViews, [['/tv/123', '庆余年', 1]]) && r.screen === '1920x1080' && r.tz === 'Asia/Shanghai' && r.lang === 'zh-CN'
            && r.ua === UA1 && r.visits === 1 && r.buy === 0 && r.buyAt === null && r.loginAt === null && r.promptN === 0, '…各字段(时间 = 服务器时间、偏移 = 相对 t0 的秒数)', r);
        const raw1 = A.raw(id('a', 1));
        ok(A.V.record(F('203.0.113.1'), s1) === true && same(A.raw(id('a', 1)), raw1), '同一份快照再收一次 = 同一行(幂等)');
        A.clock.t += 120e3;
        const s2 = snap(Object.assign({}, s1, { pg: 3, ms: 90000, pv: s1.pv.concat([['/', '首页', t0 + 30000], ['/tv/9', '繁花', t0 + 60000]]), op: [['庆余年', t0 + 40000]],
            pl: [['庆余年', '第1集', 50, 0]], pr: { nav: 1 }, bu: 1, bw: 'nav' }));
        A.V.record(F('198.51.100.9', { country: 'JP', city: 'Tokyo', ua: UA2, host: 'ednovas.video' }), s2);   // 换了 IP / UA / 域名:第一次的为准
        A.clock.t += 60e3;
        A.V.record(F('203.0.113.1'), s1);   // 晚到的旧快照:什么都不往回退
        const s3 = snap(Object.assign({}, s2, { op: [['庆余年', t0 + 70000], ['繁花', t0 + 80000]], pl: [['庆余年', '第1集', 45, 0], ['庆余年', '第2集', 20, 0]], pr: { nav: 1, ads: 2 }, bu: 2, bw: 'ads' }));
        A.V.record(F('203.0.113.1'), s3);
        const m = A.row(id('a', 1));
        ok(m.pages === 3 && m.dwell === 90 && same(m.pageViews.map(x => x[2]), [1, 30, 60]) && same(m.opens, [['庆余年', 40], ['繁花', 80]]), 'pages / dwell 取大;看过的页 / 点开的剧取并集(旧的偏移不变)', m);
        ok(same(m.plays, [['庆余年', '第1集', 50, 0], ['庆余年', '第2集', 20, 0]]) && m.watch === 70, '每集秒数取大(晚到的小值不回退)、watch = 各集相加', m.plays);
        ok(m.buy === 2 && m.buyAt === start + 120e3 && m.buyWhere === 'nav' && same(m.prompts, { nav: 1, ads: 2 }) && m.promptN === 3, '购买点击取大、buyAt = 第一次有点击那份到的服务器时间、buyWhere 第一次的;登录框每种取大', m);
        ok(m.ip === '203.0.113.1' && m.country === 'US' && m.city === 'San Jose' && m.device === 'Windows · Chrome' && m.host === 'e.show' && m.started === start && m.last === A.clock.t,
            'IP / 地区 / 设备 / 域名第一次的为准;last = 最近一份到的时间');
        const s4 = Object.assign({}, s3, { ms: 1e9, pl: [['庆余年', '第1集', 1e7, 0], ['大片', '', 1e7, 1]], pv: s3.pv.concat([['/x', 'x', t0 + 1e12], ['/y', 'y', t0 - 5000]]) });
        A.V.record(F('203.0.113.1'), s4);
        const cap = Math.floor((A.clock.t - start) / 1000) + 300;
        const c = A.row(id('a', 1));
        ok(cap === 480 && c.dwell === cap && c.watch === cap && c.plays.every(x => x[2] <= cap) && c.plays.find(x => x[0] === '大片')[3] === 1
            && c.pageViews.some(x => x[0] === '/x' && x[2] === cap) && c.pageViews[0][0] === '/y' && c.pageViews[0][2] === 0,
            '时长封顶 = 服务器上已过的秒数 + 300(dwell / 每集 / watch 总数 / 偏移都封);偏移不为负;直播标 1', { cap, c });
    }

    // 新会话额度
    {
        const B = mk();
        let n = 0;
        for (let i = 0; i < 45; i++) if (B.V.record(F('10.9.9.9'), snap({ sid: id('b', i), vid: id('vb', i) }))) n++;
        ok(n === 40, '同一 IP 每个钟点最多 40 个新会话', n);
        ok(B.V.record(F('10.9.9.9'), snap({ sid: id('b', 0), vid: id('vb', 0), pg: 2 })) === true && B.row(id('b', 0)).pages === 2, '…已有的会话照样更新');
        ok(B.V.record(F('10.9.9.8'), snap({ sid: id('bx'), vid: id('vbx') })) === true, '…别的 IP 不受影响');
        B.clock.t += HOUR;
        ok(B.V.record(F('10.9.9.9'), snap({ sid: id('by'), vid: id('vby') })) === true, '…下个钟点重新算');

        const C = mk({ opts: { cacheMs: 0, dayMax: 3 } });
        C.clock.t = Date.parse('2026-11-28T15:00:00Z');   // 北京时间 23:00
        const got = [1, 2, 3, 4].map(i => C.V.record(F('10.1.0.' + i), snap({ sid: id('c', i), vid: id('w', i) })));
        ok(same(got, [true, true, true, false]), '全站每天最多 dayMax 个新会话', got);
        ok(C.V.record(F('10.1.0.1'), snap({ sid: id('c', 1), vid: id('w', 1), pg: 5 })) === true, '…满了已有的照样更新');
        const C2 = createVisitorLog({ db: () => C.d, now: () => C.clock.t, opts: { dayMax: 3 } });
        ok(C2.record(F('10.1.0.9'), snap({ sid: id('c', 9), vid: id('w', 9) })) === false, '…"重启"后先从库里数今天已有的,照样满');
        C.clock.t = Date.parse('2026-11-28T16:00:00Z');   // 北京时间第二天 0 点
        ok(C2.record(F('10.1.0.9'), snap({ sid: id('c', 9), vid: id('w', 9) })) === true, '…北京时间过了零点重新算');
    }

    // 列表 / 字符串上限、16KB、不收的情况、坏输入
    {
        const D = mk();
        const t0 = D.clock.t;
        const big = snap({ sid: id('d'), vid: id('vd'), t0,
            pv: Array.from({ length: 50 }, (_, i) => ['/p' + i, 'P' + i, t0 + i * 1000]),
            op: Array.from({ length: 60 }, (_, i) => ['剧' + i, t0 + i * 1000]),
            pl: Array.from({ length: 60 }, (_, i) => ['剧' + i, '第1集', 2, 0]),
            pr: Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['k' + i, 1])) });
        ok(D.V.record(F('10.2.0.1'), big) === true, '大快照照收');
        let r = D.row(id('d'));
        ok(r.pageViews.length === 30 && r.opens.length === 40 && r.plays.length === 40 && Object.keys(r.prompts).length === 20 && r.watch === 80, '看过的页 ≤ 30、点开的剧 ≤ 40、播放 ≤ 40 项、登录框原因 ≤ 20 种',
            [r.pageViews.length, r.opens.length, r.plays.length, Object.keys(r.prompts).length, r.watch]);
        D.V.record(F('10.2.0.1'), Object.assign({}, big, { pl: [['剧0', '第1集', 9, 0], ['新剧', '第1集', 9, 0]], pr: { k0: 5, znew: 1 } }));
        r = D.row(id('d'));
        ok(r.plays.length === 40 && r.plays[0][2] === 9 && !r.plays.some(x => x[0] === '新剧') && r.prompts.k0 === 5 && !('znew' in r.prompts), '…满了:新的不收、已有的照样涨');
        const L = (n) => 'a'.repeat(n), NUL = String.fromCharCode(0);
        D.V.record(F('10.2.0.2'), snap({ sid: id('e'), vid: id('ve'), t0, ref: 'https://example.org/' + L(1000), land: '/' + L(800), lt: 'A' + NUL + 'B\nC' + L(300), pv: [['/' + L(300), L(200), t0]],
            op: [[L(200), t0]], pl: [[L(200), L(100), 5, 0]], bu: 1, bw: L(50), pr: { [L(50)]: 1 }, tz: L(100), lang: L(100) }));
        const e = D.row(id('e'));
        ok(e && e.ref.length === 500 && e.land.length === 500 && e.landTitle.length === 120 && e.landTitle.startsWith('A B C') && e.pageViews[0][0].length === 200 && e.pageViews[0][1].length === 80
            && e.opens[0][0].length === 80 && e.plays[0][0].length === 80 && e.plays[0][1].length === 40 && e.buyWhere.length === 20 && Object.keys(e.prompts)[0].length === 20
            && e.tz.length === 64 && e.lang.length === 35 && e.source === '其它网站', '字符串截断(ref / land 500、标题 120 / 80、路径 200、集 40、bw / 原因 20)、控制字符换成空格', e);
        const fat = JSON.stringify(snap({ sid: id('f'), vid: id('vf'), pad: L(16 * 1024) }));
        ok(D.V.record(F('10.2.0.3'), fat) === false && !D.raw(id('f')), '超过 16KB 的文本 body 不收');
        ok(D.V.record(F('10.2.0.3'), JSON.stringify(snap({ sid: id('f'), vid: id('vf') }))) === true && !!D.raw(id('f')), '文本 body(sendBeacon)JSON.parse 后照收');
        ok(D.V.record(F('10.2.0.3'), snap({ sid: id('g'), vid: id('vg'), pad: L(17000) })) === false && !D.raw(id('g')), '对象 body 超过 16KB 也不收');
        let threw = null;
        try {
            for (const b of [null, undefined, '', 'not json', '[]', '"x"', '123', 123, [], true, { sid: 1 }, Buffer.from('{')]) D.V.record(F('10.2.0.4'), b);
            D.V.record(null, snap()); D.V.record(undefined, undefined); D.V.record('x', 'y');
            D.V.record(F('10.2.0.4'), snap({ sid: id('h'), vid: id('vh'), t0: 'x', pv: 'x', op: {}, pl: [[null], 'x', [{}, 1, 2]], pr: [1], sw: 'x', ms: -5, pg: 'NaN', bu: {}, app: 'evil', src: 'evil' }));
        } catch (x) { threw = x; }
        const h = D.row(id('h'));
        ok(!threw && !!h && h.screen === '' && h.dwell === 0 && h.pages === 0 && h.buy === 0 && h.app === '' && h.entry === '' && same(h.plays, []) && same(h.prompts, {}), '乱七八糟的 body / facts / 字段:不抛错,能收的照收、不对的当没有', threw ? String(threw) : h);
        const one = (facts, body) => D.V.record(facts, body);
        ok(!one(F('10.2.0.5', { ua: GBOT }), snap({ sid: id('i'), vid: id('vi') })) && !one(F('10.2.0.5', { ua: HEADLESS }), snap({ sid: id('i'), vid: id('vi') }))
            && !one(F('10.2.0.5', { ua: '' }), snap({ sid: id('i'), vid: id('vi') })) && !one(F('10.2.0.5', { ua: undefined }), snap({ sid: id('i'), vid: id('vi') })) && !D.raw(id('i')), '爬虫 / 无头浏览器 / 没 UA 不收');
        const badSid = ['ABCDEFGHIJKLMNOP', 'abc', 'a'.repeat(17), 'abcdefgh-ijklmno', 'abcdefghijklmn o', 1234567890123456, null];
        ok(badSid.every(s => one(F('10.2.0.6'), snap({ sid: s, vid: id('vj') })) === false), 'sid 不是 16 位 [a-z0-9] 不收');
        ok(!one(F('10.2.0.6'), snap({ sid: id('j'), vid: 'X' })) && !one(F('10.2.0.6'), snap({ sid: id('j'), vid: undefined })) && !D.raw(id('j')), 'vid 不对不收');
        ok(!one(F('10.2.0.6'), snap({ sid: id('d'), vid: id('other'), pg: 99 })) && D.row(id('d')).pages !== 99, '同一个 sid 换了 vid:不收(别人的会话不让改)');
        ok(!one(F('10.2.0.6'), snap({ sid: id('k'), vid: id('vk'), v: 2 })) && !D.raw(id('k')), 'v 不是 1 不收');
    }

    // 开关 / 超期清理 / 设置
    {
        const E = mk();
        ok(same(E.V.settings(), { enabled: true, days: 30 }), '默认:开着、留 30 天');
        ok(same(E.V.saveSettings({ enabled: false }), { enabled: false, days: 30 }) && E.S.get('visitor_log') === '0', '关掉 → site_settings.visitor_log = 0');
        ok(E.V.record(F('10.3.0.1'), snap({ sid: id('e', 1), vid: id('ve') })) === false && !E.raw(id('e', 1)), '关着不收');
        const l0 = E.V.list({});
        ok(l0.enabled === false && l0.dbOk === true, '…后台照样能看(enabled:false)');
        E.V.saveSettings({ enabled: true });
        ok(E.S.get('visitor_log') === '1' && E.V.record(F('10.3.0.1'), snap({ sid: id('e', 1), vid: id('ve') })) === true, '再打开就收');
        const base = E.clock.t;
        E.clock.t = base - 40 * DAY; E.V.record(F('10.3.0.2'), snap({ sid: id('e', 2), vid: id('ve2') }));
        E.clock.t = base - 10 * DAY; E.V.record(F('10.3.0.3'), snap({ sid: id('e', 3), vid: id('ve3') }));
        E.clock.t = base;
        ok(E.V.sweep() === 1 && !E.raw(id('e', 2)) && !!E.raw(id('e', 3)) && E.V.sweep() === 0, '清理:最后活动超过 30 天的删掉');
        ok(same(E.V.saveSettings({ days: 7 }), { enabled: true, days: 7 }) && E.S.get('visitor_log_days') === '7' && !E.raw(id('e', 3)) && !!E.raw(id('e', 1)), '改成留 7 天:立刻删掉超期的');
        const bad = [{ days: 0 }, { days: 181 }, { days: 7.5 }, { days: 'abc' }, { days: null }, { enabled: 'yes' }, { enabled: 1 }, { enabled: false, days: 999 }];
        ok(bad.every(b => typeof E.V.saveSettings(b).error === 'string') && same(E.V.settings(), { enabled: true, days: 7 }), '参数不对 → error、一项都不改');
        ok(same(E.V.saveSettings({ days: '90' }), { enabled: true, days: 90 }) && same(E.V.saveSettings({}), { enabled: true, days: 90 }) && same(E.V.saveSettings(null), { enabled: true, days: 90 }), 'days 可以是数字字符串;空的 = 只回现状');
        E.S.set('visitor_log_days', '999');
        ok(E.V.settings().days === 30, '库里的天数不对 → 当默认 30');
        let threw = null;
        try { E.V.start(); E.V.start(); E.V.stop(); E.V.stop(); } catch (x) { threw = x; }
        ok(!threw, 'start() / stop() 可重复调');
        const M = createVisitorLog({ db: () => E.d, now: () => E.clock.t });
        ok(same(M.saveSettings({ enabled: false, days: 3 }), { enabled: false, days: 3 }) && same(M.settings(), { enabled: false, days: 3 }) && M.record(F('10.3.0.9'), snap({ sid: id('e', 9), vid: id('ve9') })) === false,
            '没有设置模块:设置只在内存,照样生效');
    }

    // 登录转化
    {
        const G = mk();
        G.V.record(F('10.4.0.1'), snap({ sid: id('g', 9), vid: id('vg9'), lg: { token: PWD, type: 'password' } }));
        ok(!!G.row(id('g', 9)) && G.row(id('g', 9)).loginAt === null, '登录那份落在还没有的会话上:照常建行,不算登录');
        G.V.record(F('10.4.0.1'), snap({ sid: id('g', 1), vid: id('vg') }));
        G.clock.t += 60e3;
        G.V.record(F('10.4.0.1'), snap({ sid: id('g', 1), vid: id('vg'), lg: { token: 'f'.repeat(64), type: 'password' } }));
        G.V.record(F('10.4.0.1'), snap({ sid: id('g', 1), vid: id('vg'), lg: { token: PWD + 'x'.repeat(200), type: 'password' } }));
        G.V.record(F('10.4.0.1'), snap({ sid: id('g', 1), vid: id('vg'), lg: 'x' }));
        ok(G.row(id('g', 1)).loginAt === null, '认不得的令牌 / 太长 / 格式不对:不算');
        G.clock.t += 60e3;
        const at = G.clock.t;
        G.V.record(F('10.4.0.1'), snap({ sid: id('g', 1), vid: id('vg'), lg: { token: PWD, type: 'password' } }));
        let r = G.row(id('g', 1));
        ok(r.loginAt === at && r.loginKind === 'pwd' && r.loginLabel === '独立密码 #1', '认得的令牌:记登录时间(服务器)/ 方式 / 是谁', r);
        G.clock.t += 60e3;
        G.V.record(F('10.4.0.1'), snap({ sid: id('g', 1), vid: id('vg'), lg: { token: V2T, type: 'v2board' } }));
        r = G.row(id('g', 1));
        ok(r.loginAt === at && r.loginKind === 'pwd' && r.loginLabel === '独立密码 #1', '只记一次(后来的不覆盖)');
        G.V.record(F('10.4.0.2'), snap({ sid: id('g', 2), vid: id('vg2') }));
        G.V.record(F('10.4.0.2'), snap({ sid: id('g', 2), vid: id('vg2'), lg: { token: V2T, type: 'v2board' } }));
        r = G.row(id('g', 2));
        ok(r.loginKind === 'v2b' && r.loginLabel === 'a@b.c', 'VPN 账号:v2b + 邮箱');
        const G2 = createVisitorLog({ db: () => G.d, now: () => G.clock.t, loginOf: (tk) => { if (tk === 'boom') throw new Error('x'); return tk === 'xyz' ? { label: 'L' } : null; } });
        G2.record(F('10.4.0.3'), snap({ sid: id('g', 3), vid: id('vg3') }));
        let threw = null;
        try { G2.record(F('10.4.0.3'), snap({ sid: id('g', 3), vid: id('vg3'), pg: 2, lg: { token: 'boom', type: 'v2board' } })); } catch (x) { threw = x; }
        ok(!threw && G.row(id('g', 3)).loginAt === null && G.row(id('g', 3)).pages === 2, 'loginOf 抛错:不抛出来、不算登录、快照照收');
        G2.record(F('10.4.0.3'), snap({ sid: id('g', 3), vid: id('vg3'), lg: { token: 'xyz', type: 'v2board' } }));
        ok(G.row(id('g', 3)).loginKind === 'v2b' && G.row(id('g', 3)).loginLabel === 'L', 'loginOf 没给方式:按 type 认(v2board → v2b)');
        const G3 = createVisitorLog({ db: () => G.d, now: () => G.clock.t });
        G3.record(F('10.4.0.4'), snap({ sid: id('g', 4), vid: id('vg4') }));
        G3.record(F('10.4.0.4'), snap({ sid: id('g', 4), vid: id('vg4'), lg: { token: PWD, type: 'password' } }));
        ok(G.row(id('g', 4)).loginAt === null, '没给 loginOf:谁都不认');
    }

    // 落地页的名字 = 这个网址下最常见的标题(以前 MAX 按字排序,「/」整行显示成少数几次的「E视界 电视版」)
    {
        const H = mk(), B0 = H.clock.t;
        const one = (n, at, lt) => { H.clock.t = at; H.V.record(F('10.9.0.' + n), snap({ sid: id('w', n), vid: id('vw' + n), t0: at, land: '/', lt, src: 'spa' })); };
        one(1, B0 - 4 * HOUR, 'E视界 - 电影电视剧在线观看');
        one(2, B0 - 3 * HOUR, 'E视界 - 电影电视剧在线观看');
        one(3, B0 - 2 * HOUR, 'E视界 - 电影电视剧在线观看');
        one(4, B0 - HOUR, 'E视界 电视版');
        H.clock.t = B0;
        const L = H.V.list({}).summary.landings;
        ok(L.length === 1 && same(L[0], ['/', 'E视界 - 电影电视剧在线观看', 4]), '落地页:同一网址取最常见的标题、次数算全部', L);
    }

    // 列表筛选 / 汇总 / 详情 / 汇总缓存 / 清空
    {
        const H = mk();
        const B0 = H.clock.t;
        // 一次访问:开始一份、20 分钟后一份完整的
        const visit = (at, facts, body) => {
            H.clock.t = at;
            H.V.record(facts, snap({ sid: body.sid, vid: body.vid, t0: at, ref: body.ref || '', land: body.land, lt: body.lt, app: body.app || '', src: body.src || 'seo' }));
            H.clock.t = at + 20 * 60e3;
            H.V.record(facts, snap(Object.assign({ t0: at }, body)));
        };
        const h = (n) => id('h', n);
        visit(B0 - HOUR, F('10.0.0.1'), { sid: h(1), vid: id('va'), ref: 'https://www.google.com/', land: '/tv/100', lt: '庆余年 - E视界', ms: 300e3, op: [['庆余年', B0 - HOUR + 5000]], pl: [['庆余年', '第1集', 120, 0]] });
        visit(B0 - 2 * HOUR, F('10.0.0.1'), { sid: h(2), vid: id('va'), ref: 'https://cn.bing.com/', land: '/movie/5', lt: '流浪地球', ms: 60e3, bu: 1, bw: 'nav' });
        visit(B0 - 3 * HOUR, F('10.0.0.1', { country: 'JP' }), { sid: h(3), vid: id('vc'), land: '/', lt: 'E视界', ms: 0, pv: [], pr: { wall: 2 }, src: 'spa' });
        H.clock.t = B0 - 3 * HOUR + 21 * 60e3;
        H.V.record(F('10.0.0.1', { country: 'JP' }), snap({ sid: h(3), vid: id('vc'), t0: B0 - 3 * HOUR, pv: [], lg: { token: PWD, type: 'password' } }));
        visit(B0 - 4 * HOUR, F('192.168.5.5', { country: '' }), { sid: h(4), vid: id('vd'), land: '/?utm_source=news', lt: 'E视界', ms: 30e3, pl: [['繁花', '第2集', 20, 0]] });
        visit(B0 - 2 * DAY, F('172.16.0.9'), { sid: h(5), vid: id('ve'), ref: 'https://t.co/x', land: '/tv/100', lt: '庆余年 - E视界', ms: 700e3, pl: [['CCTV5', '', 600, 1], ['庆余年', '第2集', 100, 0]] });
        visit(B0 - 10 * DAY, F('8.8.8.8'), { sid: h(6), vid: id('vf'), ref: 'https://forum.example.net/t/1', land: '/tv/7', lt: 'X' });
        H.clock.t = B0;
        const sids = (l) => l.rows.map(r => r.sid);
        const l1 = H.V.list({});
        ok(same(Object.keys(l1), LIST_KEYS) && l1.dbOk === true && l1.enabled === true && l1.days === 30 && l1.range === 1 && l1.page === 1 && l1.size === 30, '列表回包形状 + 默认 range 1 / 第 1 页 / 每页 30');
        ok(l1.total === 4 && same(sids(l1), [h(1), h(2), h(3), h(4)]) && l1.rows.every(r => same(Object.keys(r), ROW_KEYS)), 'range=1:最近一天 4 次,按开始时间从新到旧;行字段 = 合约', sids(l1));
        ok(l1.rows[0].visits === 2 && l1.rows[1].visits === 2 && l1.rows[2].visits === 1, 'visits = 同一访客(vid)还留着的访问次数');
        const s1 = l1.summary;
        ok(same(Object.keys(s1), SUMMARY_KEYS) && s1.sessions === 4 && s1.visitors === 3 && s1.search === 2 && s1.watched === 1 && s1.buy === 1 && s1.login === 1 && s1.prompted === 1,
            '汇总:会话 / 访客 / 搜索来的 / 看了 ≥30 秒 / 点了购买 / 登录了 / 弹过登录框', s1);
        ok(s1.avgDwell === 130 && s1.avgWatch === 120, '…平均停留(只算 >0 的)/ 平均观看(只算看了的)', [s1.avgDwell, s1.avgWatch]);
        ok(sortedEntries(s1.sources) === sortedEntries({ Google: 1, Bing: 1, '直接打开': 1, 'utm:news': 1 }) && sortedEntries(s1.countries) === sortedEntries({ US: 2, JP: 1, XX: 1 }), '…来源 / 国家(没有 = XX)', [s1.sources, s1.countries]);
        ok(same(s1.titles, [['庆余年', 1, 120], ['繁花', 1, 20]]) && s1.landings.length === 4 && same(s1.landings[0], ['/tv/100', '庆余年 - E视界', 1]), '…看得最多的剧 [片名, 会话数, 总秒数] / 落地页 [地址, 标题, 次数]', [s1.titles, s1.landings]);
        const l7 = H.V.list({ range: '7' }), l30 = H.V.list({ range: 30 });
        ok(l7.total === 5 && l30.total === 6 && l7.range === 7 && l30.summary.sources['其它网站'] === 1, 'range 7 / 30 是滚动天数');
        ok(same(l7.summary.titles, [['庆余年', 2, 220], ['CCTV5', 1, 600], ['繁花', 1, 20]]) && l7.summary.watched === 2 && l7.summary.avgWatch === 410, '…汇总跟着范围走(剧按会话数、再按总秒数排)', l7.summary.titles);
        const L = (p) => sids(H.V.list(p));
        ok(same(L({ source: 'search' }), [h(1), h(2)]) && same(L({ source: 'Google' }), [h(1)]) && same(L({ source: 'utm' }), [h(4)]) && same(L({ source: 'social', range: 7 }), [h(5)])
            && same(L({ source: '直接打开' }), [h(3)]) && same(L({ source: 'all' }), [h(1), h(2), h(3), h(4)]) && same(L({ source: 'Nope' }), []), '来源筛选:search / 名字 / utm / social / all');
        ok(same(L({ f: 'watched' }), [h(1)]) && same(L({ f: 'watched', range: 7 }), [h(1), h(5)]) && same(L({ f: 'buy' }), [h(2)]) && same(L({ f: 'login' }), [h(3)]) && same(L({ f: 'prompt' }), [h(3)])
            && same(L({ f: 'watched,buy' }), []) && same(L({ f: 'login,prompt' }), [h(3)]) && same(L({ f: ['login', 'prompt'] }), [h(3)]) && same(L({ f: 'bogus' }), [h(1), h(2), h(3), h(4)]), 'f 筛选(逗号隔开 = 都要满足;认不得的忽略)');
        ok(same(L({ q: '10.0.0' }), [h(1), h(2), h(3)]) && same(L({ q: '192.168' }), [h(4)]) && same(L({ q: '繁花' }), [h(4)]) && same(L({ q: '流浪' }), [h(2)]) && same(L({ q: '/movie/5' }), [h(2)])
            && same(L({ q: 'bing' }), [h(2)]) && same(L({ q: '庆余', range: 7 }), [h(1), h(5)]) && same(L({ q: '_' }), [h(4)]) && same(L({ q: '%' }), []), 'q:IP 前缀 / 播放的剧 / 落地页标题 / 落地页 / 引荐;% _ 按字面', [L({ q: '_' }), L({ q: '%' })]);
        ok(same(L({ q: '10.0.0', f: 'buy', source: 'search' }), [h(2)]), '筛选可以叠加');
        const p1 = H.V.list({ size: 2 }), p2 = H.V.list({ size: '2', page: '2' }), p9 = H.V.list({ size: 2, page: 9 });
        ok(same(sids(p1), [h(1), h(2)]) && same(sids(p2), [h(3), h(4)]) && p2.total === 4 && p2.page === 2 && same(p9.rows, []) && H.V.list({ size: 500 }).size === 100 && H.V.list({ page: 0, size: -1 }).page === 1 && H.V.list({ size: 'x' }).size === 30, '分页(每页最多 100)');
        ok(p1.summary.sessions === 4 && H.V.list({ source: 'Google' }).summary.sessions === 4, '汇总只按 range 算,不跟着筛选变');
        const d1 = H.V.detail(h(1));
        ok(same(Object.keys(d1), ['dbOk', 'row', 'sameVid', 'sameIp']) && d1.dbOk && same(Object.keys(d1.row), DETAIL_ROW_KEYS) && d1.row.ua === UA1 && d1.row.screen === '1920x1080' && d1.row.tz === 'Asia/Shanghai' && d1.row.lang === 'zh-CN',
            '详情:行 + UA / 屏幕 / 时区 / 语言');
        ok(same(d1.sameVid.map(r => r.sid), [h(2)]) && same(d1.sameIp.map(r => r.sid), [h(3)]) && d1.sameVid.concat(d1.sameIp).every(r => same(Object.keys(r), LITE_KEYS)), '…同一访客的别的访问 / 同一 IP 的别的访客(字段 = 合约的简版)', d1);
        const d3 = H.V.detail(h(3));
        ok(same(d3.sameVid, []) && same(d3.sameIp.map(r => r.sid), [h(1), h(2)]) && d3.row.loginLabel === '独立密码 #1' && d3.row.entry === 'spa' && d3.row.promptN === 2, '…从新到旧;登录 / 入口 / 登录框都在');
        ok(same(H.V.detail(id('zz')), { dbOk: true, row: null, sameVid: [], sameIp: [] }) && same(H.V.detail('bad'), { dbOk: true, row: null, sameVid: [], sameIp: [] }) && H.V.detail(undefined).row === null, '没有 / 不合法的 sid → row:null');
        const HC = createVisitorLog({ db: () => H.d, now: () => H.clock.t });   // 默认 15 秒汇总缓存
        const c1 = HC.list({}).summary.sessions;
        H.clock.t = B0 + 1000;
        H.V.record(F('10.0.0.7'), snap({ sid: h(7), vid: id('vh7'), t0: H.clock.t }));
        const c2 = HC.list({});
        H.clock.t = B0 + 17000;
        const c3 = HC.list({});
        ok(c1 === 4 && c2.summary.sessions === 4 && c2.total === 5 && c3.summary.sessions === 5, '汇总缓存 15 秒(列表本身不缓存)', [c1, c2.summary.sessions, c2.total, c3.summary.sessions]);
        ok(same(H.V.clear(), { ok: true, deleted: 7 }) && H.V.list({ range: 30 }).total === 0 && H.V.list({}).summary.sessions === 0, '清空 → { ok, deleted }');
    }

    // 没库 / 库坏了
    {
        const N = createVisitorLog({ db: () => null });
        ok(N.record(F('1.1.1.1'), snap()) === false, '没库:不收');
        const l = N.list({ range: '7', page: '2', size: '10' });
        ok(same(Object.keys(l), LIST_KEYS) && l.dbOk === false && l.enabled === true && l.range === 7 && l.page === 2 && l.size === 10 && l.total === 0 && same(l.rows, []) && same(Object.keys(l.summary), SUMMARY_KEYS) && l.summary.sessions === 0,
            '没库:列表回 dbOk:false + 空数据(形状不变)', l);
        ok(same(N.detail(id('x')), { dbOk: false, row: null, sameVid: [], sameIp: [] }) && N.clear().ok === false && N.clear().deleted === 0 && N.sweep() === 0, '没库:详情 / 清空 / 清理都是空的');
        ok(same(VL.emptyList({ range: 7 }).summary, VL.emptySummary()) && VL.emptyList({}).dbOk === false && VL.emptyList({}).enabled === false, 'emptyList(模块没加载时 server.js 用)');
        let logs = 0, threw = null;
        const broken = { exec() { throw new Error('disk I/O error'); }, prepare() { throw new Error('disk I/O error'); } };
        const K = createVisitorLog({ db: () => broken, log: () => logs++ });
        try {
            for (let i = 0; i < 50; i++) K.record(F('1.1.1.1'), snap());
            const kl = K.list({}), kd = K.detail(id('x')), kc = K.clear();
            ok(kl.dbOk === false && kd.dbOk === false && kc.ok === false && K.sweep() === 0 && same(K.saveSettings({ days: 5 }), { enabled: true, days: 5 }), '库坏了:都回空的 / false');
        } catch (x) { threw = x; }
        ok(!threw && logs >= 1 && logs <= 2, '库坏了:不抛错、日志一分钟最多一次', { threw: threw && String(threw), logs });
        const Z = createVisitorLog({ db: () => { throw new Error('no db'); } });
        ok(Z.record(F('1.1.1.1'), snap()) === false && Z.list({}).dbOk === false, 'db() 本身抛错也不抛出来');
    }
}

console.log('③ server.js 接线(静态)');
{
    const iVisit = SJ.indexOf("app.post('/api/stats/visit'"), iJson = SJ.indexOf('app.use(bodyParser.json('), iLim = SJ.indexOf('app.use(apiLimiter);');
    ok(iVisit > 0 && iVisit < iJson && iVisit < iLim && SJ.split("'/api/stats/visit'").length === 2, '上报接口注册在全局 JSON 解析和通用限流前面(写坏了 / 超频也是 204),只注册一次', [iVisit, iJson, iLim]);
    const vb = SJ.slice(SJ.lastIndexOf('\n', SJ.indexOf('const visitBeaconLimiter')), SJ.indexOf('\n});', iVisit) + 4);
    ok(/max: 120,/.test(vb) && /keyGenerator: \(req\) => ipKey\(req\)/.test(vb) && /handler: \(req, res\) => \{ res\.set\('Cache-Control', 'no-store'\); res\.status\(204\)\.end\(\); \}/.test(vb), '每 IP(ipKey)每分钟 120 次,超了也 204');
    ok(/express\.text\(\{ type: \(\) => true, limit: '16kb' \}\)/.test(vb) && /\(err\) => \{ if \(err\) req\.body = null; next\(\); \}/.test(vb), 'body 一律按文本读、≤ 16KB,读失败当没有');
    ok(/ip: getClientIP\(req\), key: ipKey\(req\), country: h\['cf-ipcountry'\], region: h\['cf-region'\], city: h\['cf-ipcity'\], ua: h\['user-agent'\], host: h\['x-forwarded-host'\] \|\| h\.host/.test(vb)
        && /res\.status\(204\)\.end\(\);\n\}\);$/.test(vb) && /if \(visitorLog\) \{/.test(vb), '服务器侧事实:IP = getClientIP、限次 = ipKey、地区 = Cloudflare 头、域名;永远 204');
    ok(/^let visitorLog = null;/m.test(SJ) && SJ.indexOf('let visitorLog = null;') < iVisit, 'visitorLog 在上面先声明(上报接口用的时候现取)');
    const iReq = SJ.indexOf("require('./lib/visitor-log')");
    ok(iReq > SJ.indexOf('const REQ_DB_OK = ') && iReq > SJ.indexOf('siteSettings = require('), '模块在 REQ_DB_OK、站点设置之后创建');
    const mod = SJ.slice(iReq - 200, SJ.indexOf('\n} catch (e) {', iReq) + 120);
    ok(/db: \(\) => REQ_DB_OK\(\) \? cacheManager\.db : null,/.test(mod) && /settings: siteSettings,/.test(mod) && /isBot: require\('\.\/lib\/traffic-stats'\)\.isBot,/.test(mod) && /deviceOf: require\('\.\/lib\/user-stats'\)\.deviceOf,/.test(mod)
        && /loginOf: visitorLoginOf/.test(mod) && /if \(!process\.env\.VERCEL\) visitorLog\.start\(\);/.test(mod) && /visitorLog = null; \}/.test(mod), '依赖都是现取的闭包;Vercel 不起定时清理;加载失败 = null');
    const fnStart = SJ.indexOf('function visitorAdmin(fn) {'), fn = SJ.slice(fnStart, SJ.indexOf('\n}', fnStart) + 2);
    const guard = "if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });";
    ok(fnStart > 0 && fn.indexOf(guard) > 0 && fn.indexOf(guard) < fn.indexOf('fn(req, res)') && fn.indexOf("res.set('Cache-Control', 'no-store');") > 0, '后台接口:先 no-store、再验 ADMIN_TOKEN,才做事');
    ok(["app.get('/api/admin/visitors', visitorAdmin(", "app.get('/api/admin/visitor', visitorAdmin(", "app.post('/api/admin/visitors/settings', visitorAdmin(", "app.post('/api/admin/visitors/clear', visitorAdmin("].every(s => SJ.split(s).length === 2), '四个后台接口都包在 visitorAdmin 里');
    const lgStart = SJ.indexOf('function visitorLoginOf(token) {'), lg = SJ.slice(lgStart, SJ.indexOf('\n}', lgStart) + 2);
    ok(lgStart > 0 && /isBanned\(token\)/.test(lg) && /ownToken\(token\)/.test(lg) && /V2B_TOKEN_RE\.test\(token\) && row && \(row\.last_login != null \|\| label\)/.test(lg) && !/HASH_TO_PASSWORD/.test(lg)
        && (lg.match(/userIdentity\(/g) || []).length === 1 && /if \(token\.startsWith\('v2board_'\)\) return \{ kind: 'v2b', label: userIdentity\(token, label\) \};/.test(lg), '登录转化令牌:没被封 + (认得 / 重启后 user_stats 里登录过的机场令牌);密码原文不进库');
}

console.log('④ 真服务器端到端');
const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
function mkTmp() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-visitors-'));
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
    fs.mkdirSync(path.join(tmp, 'public', 'tv'), { recursive: true });
    for (const f of ['index.html', 'tv/index.html', 'robots.txt']) if (fs.existsSync(path.join(ROOT, 'public', f))) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(tmp, 'public', f));
    fs.writeFileSync(path.join(tmp, 'db.json'), JSON.stringify({ sites: [] }));
    // 机场面板桩(同 growth-test):alice@example.com / pw 能登
    fs.writeFileSync(path.join(tmp, 'v2b-stub.cjs'), String.raw`
const axios = require('axios');
const PANEL = 'https://panel.visitors.test';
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
            GOOGLE_SITE_VERIFICATION: '', BING_SITE_VERIFICATION: '', BAIDU_SITE_VERIFICATION: '', STATS_DISABLE: '', INDEXNOW_DISABLE: '1'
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
const ADM = 'adm-visitors-secret';
// 上报:默认 text/plain(sendBeacon 的样子),本机反代 + X-Real-IP = 访客 IP
async function beacon(X, body, o) {
    o = o || {};
    const h = Object.assign({ 'content-type': o.type || 'text/plain;charset=UTF-8', 'user-agent': o.ua || UA1, 'x-real-ip': o.ip || '203.0.113.7' }, o.headers || {});
    const r = await fetch(X.base + '/api/stats/visit', { method: 'POST', headers: h, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: r.status, text: await r.text(), cc: r.headers.get('cache-control') || '' };
}
async function call(X, method, p, body, token) {
    const h = { 'user-agent': UA1 };
    if (token) h['x-admin-token'] = token;
    if (method !== 'GET') h['content-type'] = 'application/json';
    const r = await fetch(X.base + p, { method, headers: h, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch (e) { }
    return { status: r.status, text, j, cc: r.headers.get('cache-control') || '' };
}
const list = async (X, qs) => (await call(X, 'GET', '/api/admin/visitors' + (qs || ''), null, ADM)).j;
const rowOf = async (X, sid) => (await call(X, 'GET', '/api/admin/visitor?sid=' + sid, null, ADM)).j;

if (!Database) ok(false, '装不上 better-sqlite3,端到端没跑');
else {
    const tmp = mkTmp();
    let X = null;
    try {
        X = await start(tmp, { ACCESS_PASSWORD: 'mainpw,alice', ADMIN_TOKEN: ADM });
        const t0 = Date.now();
        const e = (n) => id('e', n), ev = (n) => id('ev', n);
        const b1 = snap({ sid: e(1), vid: ev(1), t0, ref: 'https://www.google.com/', land: '/tv/100', lt: '庆余年', ms: 3000, pv: [['/tv/100', '庆余年', t0]] });
        const before = Date.now();
        const r1 = await beacon(X, b1, { headers: { 'cf-ipcountry': 'DE', 'cf-region': 'Bavaria', 'cf-ipcity': Buffer.from('München', 'utf8').toString('latin1'), 'x-forwarded-host': 'e.show' } });
        const after = Date.now();
        ok(r1.status === 204 && r1.text === '' && /no-store/.test(r1.cc), 'text/plain → 204、没内容、no-store', r1);
        const b2 = snap({ sid: e(2), vid: ev(2), t0, land: '/?s=abc' });
        const r2 = await beacon(X, b2, { type: 'application/json' });
        const r3 = await beacon(X, '{"v":1,', { type: 'application/json' }), r4 = await beacon(X, '{bad'), r4b = await beacon(X, '');
        const fat = JSON.stringify(snap({ sid: e(3), vid: ev(3), t0, pad: 'x'.repeat(17000) }));
        const r5 = await beacon(X, fat, { type: 'application/json' }), r5b = await beacon(X, fat);
        const r6 = await beacon(X, snap({ sid: e(4), vid: ev(4), t0 }), { ua: GBOT });
        const r7 = await beacon(X, snap({ sid: e(5), vid: ev(5), t0 }), { type: 'text/plain; charset=x-bogus-dg' });
        ok([r2, r3, r4, r4b, r5, r5b, r6, r7].every(r => r.status === 204 && r.text === ''), 'application/json / JSON 写坏了 / 空的 / 超过 16KB / 爬虫 / 怪字符集:一律 204', [r2, r3, r4, r4b, r5, r5b, r6, r7].map(r => r.status));
        // 后台要令牌
        const no = [await call(X, 'GET', '/api/admin/visitors'), await call(X, 'GET', '/api/admin/visitors', null, 'wrong'), await call(X, 'GET', '/api/admin/visitor?sid=' + e(1)),
            await call(X, 'POST', '/api/admin/visitors/settings', { enabled: false }), await call(X, 'POST', '/api/admin/visitors/settings', { enabled: false, admin: 'wrong' }), await call(X, 'POST', '/api/admin/visitors/clear')];
        ok(no.every(r => r.status === 403 && r.text === '{"error":"Forbidden"}' && /no-store/.test(r.cc)), '没令牌 / 令牌不对:四个后台接口都 403', no.map(r => r.status));
        const L1r = await call(X, 'GET', '/api/admin/visitors', null, ADM), L1 = L1r.j;
        ok(L1r.status === 200 && /no-store/.test(L1r.cc) && same(Object.keys(L1), LIST_KEYS) && L1.dbOk === true && L1.enabled === true && L1.days === 30 && L1.range === 1, '列表:回包形状、no-store', L1);
        const row1 = L1.rows.find(r => r.sid === e(1));
        ok(!!row1 && row1.ip === '203.0.113.7' && row1.country === 'DE' && row1.region === 'Bavaria' && row1.city === 'München' && row1.host === 'e.show' && row1.device === 'Windows · Chrome'
            && row1.source === 'Google' && row1.entry === 'seo' && row1.started >= before && row1.started <= after && row1.dwell === 3 && same(row1.pageViews, [['/tv/100', '庆余年', 0]]),
            '服务器侧事实:IP(X-Real-IP)/ 国家 / 地区 / 城市(UTF-8 还原)/ 域名 / 设备 / 来源 / 服务器时间', row1);
        ok(L1.total === 2 && L1.rows.some(r => r.sid === e(2) && r.source === '分享链接') && !L1.rows.some(r => [e(3), e(4), e(5)].includes(r.sid)), 'application/json 照收;超 16KB / 爬虫 / 读不了的字符集没收', L1.rows.map(r => r.sid));
        // 登录转化
        await beacon(X, Object.assign({}, b1, { lg: { token: 'f'.repeat(64), type: 'password' } }));
        ok((await rowOf(X, e(1))).row.loginAt === null, '认不得的令牌:不算登录');
        await beacon(X, Object.assign({}, b1, { lg: { token: sha('alice'), type: 'password' } }));
        const d1 = await rowOf(X, e(1));
        ok(d1.row.loginAt > 0 && d1.row.loginKind === 'pwd' && d1.row.loginLabel === '独立密码 #1', '独立密码令牌:pwd + 独立密码 #1(不写密码原文)', d1.row);
        ok(!JSON.stringify(d1).includes('alice'), '…回包里没有密码原文');
        const v2 = await call(X, 'POST', '/api/auth/v2board', { email: 'alice@example.com', password: 'pw' });
        await beacon(X, Object.assign({}, b2, { lg: { token: 'v2board_' + sha('alice@example.com'), type: 'v2board' } }), { type: 'application/json' });
        const d2 = await rowOf(X, e(2));
        ok(v2.j && v2.j.success === true && d2.row.loginKind === 'v2b' && d2.row.loginLabel === 'alice@example.com', 'VPN 账号登录后的令牌:v2b + 邮箱', d2.row);
        ok(same(Object.keys(d1), ['dbOk', 'row', 'sameVid', 'sameIp']) && same(Object.keys(d1.row), DETAIL_ROW_KEYS) && d1.row.ua === UA1 && d1.row.screen === '1920x1080' && d1.row.tz === 'Asia/Shanghai' && d1.row.lang === 'zh-CN'
            && same(d1.sameIp.map(r => r.sid), [e(2)]), '详情:形状 / UA / 屏幕 / 时区 / 语言 / 同 IP 的别的访客');
        const lf = await list(X, '?f=login'), ls = await list(X, '?source=search&q=203.0.113');
        ok(lf.total === 2 && ls.total === 1 && ls.rows[0].sid === e(1) && L1.summary.sessions === 2, '筛选经接口照样生效');
        // 设置
        const s0 = await call(X, 'POST', '/api/admin/visitors/settings', { enabled: false }, ADM);
        await beacon(X, snap({ sid: e(6), vid: ev(6), t0 }));
        const sBad = await call(X, 'POST', '/api/admin/visitors/settings', { days: 999 }, ADM);
        const s1 = await call(X, 'POST', '/api/admin/visitors/settings', { enabled: true, days: 7 }, ADM);
        await beacon(X, snap({ sid: e(7), vid: ev(7), t0 }));
        const L2 = await list(X);
        ok(s0.status === 200 && same(s0.j, { enabled: false, days: 30 }) && sBad.status === 400 && typeof sBad.j.error === 'string' && same(s1.j, { enabled: true, days: 7 })
            && L2.days === 7 && !L2.rows.some(r => r.sid === e(6)) && L2.rows.some(r => r.sid === e(7)), '设置:关了不收 / 天数不对 400 / 再开 + 留 7 天', [s0.j, sBad.status, s1.j]);
        // 每 IP 每分钟 120 次:超了也 204,只是不记
        const RL = '198.51.100.200', st = [];
        for (let i = 0; i < 121; i++) st.push((await beacon(X, snap({ sid: e(8), vid: ev(8), t0, pg: i + 1 }), { ip: RL })).status);
        const rl2 = await beacon(X, snap({ sid: e(9), vid: ev(9), t0 }), { ip: RL });
        const L3 = await list(X);
        const r8 = L3.rows.find(r => r.sid === e(8));
        ok(st.every(s => s === 204) && rl2.status === 204 && !!r8 && r8.pages === 120 && !L3.rows.some(r => r.sid === e(9)), '每 IP 每分钟 120 次:超了照样 204、不记', { pages: r8 && r8.pages, s: [...new Set(st)] });
        // 清空
        const total = L3.total;
        const cl = await call(X, 'POST', '/api/admin/visitors/clear', {}, ADM);
        ok(cl.status === 200 && same(cl.j, { ok: true, deleted: total }) && (await list(X)).total === 0, '清空 → { ok:true, deleted }', [cl.j, total]);
        await stop(X); X = null;

        // 没 sqlite:上报照样 204,后台回 dbOk:false
        X = await start(tmp, { CACHE_TYPE: 'memory', ADMIN_TOKEN: ADM });
        const m1 = await beacon(X, snap({ sid: e(1), vid: ev(1), t0 }));
        const ml = await list(X), md = await rowOf(X, e(1)), mc = await call(X, 'POST', '/api/admin/visitors/clear', {}, ADM);
        ok(m1.status === 204 && same(Object.keys(ml), LIST_KEYS) && ml.dbOk === false && ml.total === 0 && same(ml.rows, []) && same(Object.keys(ml.summary), SUMMARY_KEYS)
            && same(md, { dbOk: false, row: null, sameVid: [], sameIp: [] }) && mc.j && mc.j.ok === false, '没 sqlite:上报 204、后台 dbOk:false + 空数据', [ml, md, mc.j]);
        await stop(X); X = null;
    } catch (err) {
        ok(false, '端到端出错: ' + (err && err.stack || err));
        if (X) { console.log(X.log().slice(-1500)); try { await stop(X); } catch (e2) { } }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
}

console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
