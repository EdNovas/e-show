'use strict';
// 👣 没登录访客的逐次访问记录(站长后台「访客」页):一次访问(会话)一行 —— IP / 国家·地区·城市 / 设备 / 哪个域名 / 从哪来
//   (搜索引擎、社交、别的网站、utm、分享链接、App、直接打开;引荐地址带了搜索词就记下)/ 落地页 / 看了哪些页、点开了哪些剧、
//   哪集真播了多久 / 在站上待了多久(页面在前台的时间)/ 弹没弹登录框、为什么弹 / 点没点「开通 VPN · 送影视会员」/ 后来登录没有、登的谁。
//   登录了的人不记(只记"这次没登录的访问后来登录了"那一下)。
//   · 前端 = lib/visitor-log/client.js(SEO 落地页 / 首页 / 电视版共用一份),每次发整份快照到 POST /api/stats/visit(sendBeacon,text/plain)。
//     服务器按 max / 并集合并 —— 丢了、重发了都没关系(幂等)。客户端时间戳一律换成"会话开始后第几秒"再存;started / last 用服务器时间
//   · 表 visitor_sessions(cache.db,sid 主键);IP 原文存(站长要的),最后活动超过 visitor_log_days 天(默认 30,1~180)的每小时删一次
//   · 站点设置 visitor_log = '0' 关掉(不再记,已记的照样能看);没有 sqlite(CACHE_TYPE=json / memory)= 什么都不记,后台接口回 dbOk:false
//   · 防刷:body ≤ 16KB;每 IP 每钟点最多 40 个新会话、全站每天(北京时间)最多 30000 个新会话;列表 / 字符串按合约截断;爬虫 / 没 UA 不记;
//     同一个 sid 换了 vid 的快照不收(别人的会话不让改)
//   · 登录转化:快照带 lg:{ token, type } → deps.loginOf(token, type) 认得(现有、没被封)才记,只记到已经有的行上、只记一次
//   公开的方法都不抛错(统计绝不能影响页面)。
const DAY = 86400e3, HOUR = 3600e3;
const DEF = {
    bodyMax: 16 * 1024, perIpHour: 40, ipCap: 100000, dayMax: 30000,
    days: 30, daysMin: 1, daysMax: 180, sweepMs: HOUR, firstSweepMs: 60e3,
    pv: 30, op: 40, pl: 40, pr: 20, scanItems: 200,     // 各列表上限;快照里每个列表最多看前 200 项(多的是伪造的)
    slack: 300,                                          // 时长上限 = 服务器上这次会话已过的秒数 + 300
    titleScan: 20000, pageDef: 30, pageMax: 100, sameMax: 20, cacheMs: 15e3, stmtMax: 200
};
const ID_RE = /^[a-z0-9]{16}$/;
const SRCS = ['seo', 'spa', 'tv'];
const APPS = ['app', 'pwa', 'tv'];
const SEARCH = ['Google', 'Bing', '百度', '搜狗', '360搜索', '神马', 'DuckDuckGo', 'Yandex', 'Yahoo', 'Naver', 'Ecosia', 'Brave'];
const SOCIAL = ['X', 'Facebook', 'Instagram', 'Telegram', 'Reddit', 'YouTube', '微博', '微信', 'QQ'];
// 引荐主机(小写)→ 名字,按顺序认第一个;android-app://com.google.android.googlequicksearchbox/ 这种 App 引荐也认。微信要排在 QQ 前面
const HOSTS = [
    [/(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$|googlequicksearchbox/, 'Google'],
    [/(^|\.)bing\.com$/, 'Bing'],
    [/(^|\.)baidu\.com$/, '百度'],
    [/(^|\.)sogou\.com$/, '搜狗'],
    [/(^|\.)so\.com$/, '360搜索'],
    [/(^|\.)sm\.cn$/, '神马'],
    [/(^|\.)duckduckgo\.com$/, 'DuckDuckGo'],
    [/(^|\.)yandex\.[a-z]{2,3}(\.[a-z]{2})?$|(^|\.)ya\.ru$/, 'Yandex'],
    [/(^|\.)yahoo\.[a-z]{2,3}(\.[a-z]{2})?$/, 'Yahoo'],
    [/(^|\.)naver\.com$/, 'Naver'],
    [/(^|\.)ecosia\.org$/, 'Ecosia'],
    [/(^|\.)brave\.com$/, 'Brave'],
    [/^t\.co$|(^|\.)x\.com$|(^|\.)twitter\.com$/, 'X'],
    [/(^|\.)facebook\.com$|(^|\.)fb\.com$|^fb\.me$/, 'Facebook'],
    [/(^|\.)instagram\.com$/, 'Instagram'],
    [/^t\.me$|(^|\.)telegram\.(org|me)$|^org\.telegram\./, 'Telegram'],
    [/(^|\.)reddit\.com$|^redd\.it$/, 'Reddit'],
    [/(^|\.)youtube\.com$|^youtu\.be$/, 'YouTube'],
    [/(^|\.)weibo\.(com|cn)$|^t\.cn$/, '微博'],
    [/(^|\.)(weixin|wx)\.qq\.com$|^com\.tencent\.mm$/, '微信'],
    [/(^|\.)qq\.com$/, 'QQ']
];
const KW_KEYS = ['q', 'wd', 'word', 'query', 'p', 'text'];
const COLS = ['sid', 'vid', 'started', 'last', 'host', 'ip', 'country', 'region', 'city', 'ua', 'device', 'app', 'source', 'ref', 'kw', 'land', 'land_title',
    'entry', 'pages', 'dwell', 'watch', 'opens', 'page_views', 'plays', 'buy', 'buy_at', 'buy_where', 'prompts', 'prompt_n',
    'login_kind', 'login_label', 'login_at', 'screen', 'tz', 'lang'];
const SCHEMA = `CREATE TABLE IF NOT EXISTS visitor_sessions (
    sid TEXT PRIMARY KEY, vid TEXT NOT NULL, started INTEGER NOT NULL, last INTEGER NOT NULL,
    host TEXT, ip TEXT, country TEXT, region TEXT, city TEXT, ua TEXT, device TEXT, app TEXT, source TEXT, ref TEXT, kw TEXT,
    land TEXT, land_title TEXT, entry TEXT, pages INTEGER NOT NULL DEFAULT 0, dwell INTEGER NOT NULL DEFAULT 0, watch INTEGER NOT NULL DEFAULT 0,
    opens TEXT, page_views TEXT, plays TEXT, buy INTEGER NOT NULL DEFAULT 0, buy_at INTEGER, buy_where TEXT, prompts TEXT, prompt_n INTEGER NOT NULL DEFAULT 0,
    login_kind TEXT, login_label TEXT, login_at INTEGER, screen TEXT, tz TEXT, lang TEXT
);
CREATE INDEX IF NOT EXISTS idx_vs_started ON visitor_sessions(started);
CREATE INDEX IF NOT EXISTS idx_vs_last ON visitor_sessions(last);
CREATE INDEX IF NOT EXISTS idx_vs_vid ON visitor_sessions(vid);
CREATE INDEX IF NOT EXISTS idx_vs_ip ON visitor_sessions(ip);`;
const UPSERT = `INSERT INTO visitor_sessions (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(', ')})
    ON CONFLICT(sid) DO UPDATE SET ${COLS.slice(1).map(c => c + ' = excluded.' + c).join(', ')}`;
const LITE = 'sid, started, source, land, land_title, dwell, watch, buy, login_at, device, ip';

const CTRL = /[\x00-\x1f\x7f]+/g;
// 字符串:去控制字符、去头尾空白、截断;数字当字符串收(集数 3);别的类型 = ''
function str(v, n) {
    if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
    if (typeof v !== 'string') return '';
    return v.replace(CTRL, ' ').trim().slice(0, n);
}
// 非负整数,封顶 max;不是数 / 负数 = 0
function int(v, max) {
    const x = Math.floor(Number(v));
    return Number.isFinite(x) && x > 0 ? Math.min(x, max) : 0;
}
// Cloudflare 的地区 / 城市头:非 ASCII 的城市名按 UTF-8 字节发来,Node 当 latin1 读 → 还原(还原不了就保持原样)
const BAD = String.fromCharCode(0xfffd);
function hdrText(v, n) {
    let s = Array.isArray(v) ? v[0] : v;
    if (typeof s !== 'string') return '';
    if (/[\x80-\xff]/.test(s) && !/[^\x00-\xff]/.test(s)) {
        const u = Buffer.from(s, 'latin1').toString('utf8');
        if (u.indexOf(BAD) < 0) s = u;
    }
    return str(s, n);
}
function pj(s, def) {
    if (typeof s !== 'string' || !s) return def;
    try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : def; } catch (e) { return def; }
}
const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
const cnDay = (ms) => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
const cnDayStart = (ms) => Date.parse(cnDay(ms) + 'T00:00:00+08:00');

// 来源:先看引荐地址(搜索引擎 / 社交 / 别的网站),没有再看落地页(utm_source → 'utm:值';?s= 分享码 → 分享链接),
//   都没有:本站 App 壳 → 'App',否则 '直接打开'。kw = 引荐地址里的搜索词(q / wd / word / query / p / text,很少有)
function classifySource(ref, land, app) {
    let refHost = '', kw = '', source = '';
    const r = typeof ref === 'string' ? ref.trim() : '';
    if (r) {
        let u = null;
        try { u = new URL(r); } catch (e) { u = null; }
        refHost = u ? String(u.hostname || u.host || '').toLowerCase().replace(/\.$/, '') : '';
        if (u) {
            for (const k of KW_KEYS) {
                const v = str(u.searchParams.get(k), 100);
                if (v) { kw = v; break; }
            }
        }
        if (refHost) {
            for (const [re, name] of HOSTS) if (re.test(refHost)) { source = name; break; }
            if (!source) source = '其它网站';
        }
    }
    if (!source) {
        let u = null;
        try { u = new URL(typeof land === 'string' && land ? land : '/', 'http://x.invalid'); } catch (e) { u = null; }
        const utm = u ? str(u.searchParams.get('utm_source'), 30) : '';
        if (utm) source = 'utm:' + utm;
        else if (u && str(u.searchParams.get('s'), 64)) source = '分享链接';
        else if (app === 'app') source = 'App';
        else source = '直接打开';
    }
    return { source, kw, refHost };
}

// 把一份快照合进旧行(没有旧行 = 新会话)→ 新行(库里的列名,JSON 列是字符串)。
//   pages / dwell / 每集秒数 / 购买点击 / 每种登录框次数 = 取大;点开的剧 / 看过的页 = 并集(旧的偏移不变);
//   ref / land / lt / kw / 设备这些 = 第一次有的为准。时长都封顶在"服务器上这次会话已过的秒数 + 300"(客户端时钟 / 伪造的大数不作数)
//   登录字段原样留着(record() 单独处理)
function mergeRow(old, b, now, facts, opts, deviceOf) {
    const o = Object.assign({}, DEF, opts || {});
    b = b && typeof b === 'object' ? b : {};
    facts = facts || {};
    const dev = typeof deviceOf === 'function' ? deviceOf : require('../user-stats').deviceOf;
    const started = old ? Number(old.started) || now : now;
    const maxSec = Math.max(0, Math.floor((now - started) / 1000)) + o.slack;
    const t0 = Number(b.t0);
    const off = (ts) => {
        const t = Number(ts);
        if (!Number.isFinite(t) || !Number.isFinite(t0)) return 0;
        return Math.max(0, Math.min(maxSec, Math.round((t - t0) / 1000)));
    };
    const keep = (k, v) => (old && old[k] ? old[k] : v);

    // 点开的剧:[[片名, 第几秒]],按片名去重、旧的为准
    const opens = old ? arr(pj(old.opens, []), o.op) : [];
    const seenOp = new Set(opens.map(x => x && x[0]));
    for (const it of arr(b.op, o.scanItems)) {
        if (opens.length >= o.op) break;
        const title = Array.isArray(it) ? str(it[0], 80) : '';
        if (!title || seenOp.has(title)) continue;
        seenOp.add(title);
        opens.push([title, off(it[1])]);
    }
    opens.sort((x, y) => x[1] - y[1]);
    // 看过的页:[[路径, 标题, 第几秒]],一次页面加载一项(路径 + 时间去重)
    const pvs = old ? arr(pj(old.page_views, []), o.pv) : [];
    const seenPv = new Set(pvs.map(x => x && (x[0] + '\n' + x[2])));
    for (const it of arr(b.pv, o.scanItems)) {
        if (pvs.length >= o.pv) break;
        if (!Array.isArray(it)) continue;
        const p = str(it[0], 200);
        if (!p) continue;
        const at = off(it[2]), k = p + '\n' + at;
        if (seenPv.has(k)) continue;
        seenPv.add(k);
        pvs.push([p, str(it[1], 80), at]);
    }
    pvs.sort((x, y) => x[2] - y[2]);
    // 真播了多久:[[片名, 集, 秒, 直播 0|1]],(片名, 集)去重取大;满了新的不收、旧的照样涨
    const plays = new Map();
    for (const x of (old ? arr(pj(old.plays, []), o.pl) : [])) {
        if (Array.isArray(x)) plays.set(x[0] + '\n' + x[1], [String(x[0]), String(x[1]), int(x[2], maxSec), x[3] ? 1 : 0]);
    }
    for (const it of arr(b.pl, o.scanItems)) {
        if (!Array.isArray(it)) continue;
        const title = str(it[0], 80);
        if (!title) continue;
        const ep = str(it[1], 40), k = title + '\n' + ep, sec = int(it[2], maxSec), live = it[3] ? 1 : 0;
        const cur = plays.get(k);
        if (cur) { cur[2] = Math.max(cur[2], sec); cur[3] = Math.max(cur[3], live); }
        else if (plays.size < o.pl) plays.set(k, [title, ep, sec, live]);
    }
    const playList = Array.from(plays.values());
    const watch = Math.min(maxSec, playList.reduce((s, x) => s + x[2], 0));
    // 登录框:{ 原因: 次数 },每种取大,最多 20 种
    const pr = new Map(Object.entries(old ? pj(old.prompts, {}) : {}).slice(0, o.pr).map(([k, v]) => [k, int(v, 1000)]));
    const bp = b.pr && typeof b.pr === 'object' && !Array.isArray(b.pr) ? b.pr : {};
    for (const k0 of Object.keys(bp).slice(0, o.scanItems)) {
        const k = str(k0, 20);
        if (!k) continue;
        const n = int(bp[k0], 1000);
        if (pr.has(k)) pr.set(k, Math.max(pr.get(k), n));
        else if (pr.size < o.pr) pr.set(k, n);
    }
    let promptN = 0;
    for (const n of pr.values()) promptN += n;

    const bu = int(b.bu, 1000), buy = Math.max(old ? int(old.buy, 1000) : 0, bu);
    const ref = keep('ref', str(b.ref, 500)), land = keep('land', str(b.land, 500));
    const app = keep('app', APPS.includes(b.app) ? b.app : '');
    const cls = classifySource(ref, land, app);
    const ua = keep('ua', str(facts.ua, 512));
    const sw = int(b.sw, 100000), sh = int(b.sh, 100000);
    return {
        sid: old ? old.sid : str(b.sid, 16),
        vid: keep('vid', str(b.vid, 16)),
        started,
        last: Math.max(old ? Number(old.last) || 0 : 0, now),
        host: keep('host', str(String(facts.host == null ? '' : facts.host).split(',')[0], 100).toLowerCase()),
        ip: keep('ip', str(facts.ip, 64)),
        country: keep('country', hdrText(facts.country, 8).toUpperCase()),
        region: keep('region', hdrText(facts.region, 64)),
        city: keep('city', hdrText(facts.city, 64)),
        ua,
        device: keep('device', ua ? String(dev(ua) || '') : ''),
        app,
        source: cls.source,
        ref,
        kw: keep('kw', cls.kw),
        land,
        land_title: keep('land_title', str(b.lt, 120)),
        entry: keep('entry', SRCS.includes(b.src) ? b.src : ''),
        pages: Math.max(old ? int(old.pages, 100000) : 0, int(b.pg, 100000)),
        dwell: Math.min(maxSec, Math.max(old ? int(old.dwell, 1e9) : 0, Math.floor(int(b.ms, 1e13) / 1000))),
        watch: Math.max(old ? Math.min(int(old.watch, 1e9), maxSec) : 0, watch),
        opens: JSON.stringify(opens),
        page_views: JSON.stringify(pvs),
        plays: JSON.stringify(playList),
        buy,
        buy_at: old && old.buy_at ? old.buy_at : (buy > 0 ? now : null),
        buy_where: keep('buy_where', bu > 0 ? str(b.bw, 20) : ''),
        prompts: JSON.stringify(Object.fromEntries(pr)),
        prompt_n: promptN,
        login_kind: old ? old.login_kind || null : null,
        login_label: old ? old.login_label || null : null,
        login_at: old ? old.login_at || null : null,
        screen: keep('screen', sw && sh ? sw + 'x' + sh : ''),
        tz: keep('tz', str(b.tz, 64)),
        lang: keep('lang', str(b.lang, 35))
    };
}

const emptySummary = () => ({ sessions: 0, visitors: 0, search: 0, watched: 0, buy: 0, login: 0, prompted: 0, avgDwell: 0, avgWatch: 0, sources: {}, countries: {}, titles: [], landings: [] });
const rangeOf = (v) => { const n = parseInt(v, 10); return n >= 1 && n <= DEF.daysMax ? n : 1; };
const pageOf = (v) => { const n = parseInt(v, 10); return n > 0 && n <= 100000 ? n : 1; };
const sizeOf = (v) => { const n = parseInt(v, 10); return n > 0 ? Math.min(n, DEF.pageMax) : DEF.pageDef; };
// 没库 / 模块没加载时后台列表的空回包(形状同 list())
function emptyList(p, extra) {
    p = p || {};
    return Object.assign({ dbOk: false, enabled: false, days: DEF.days, range: rangeOf(p.range), total: 0, page: pageOf(p.page), size: sizeOf(p.size), summary: emptySummary(), rows: [] }, extra || {});
}
function outRow(r, visits) {
    return {
        sid: r.sid, vid: r.vid, started: Number(r.started) || 0, last: Number(r.last) || 0,
        host: r.host || '', ip: r.ip || '', country: r.country || '', region: r.region || '', city: r.city || '',
        device: r.device || '', app: r.app || '', source: r.source || '', ref: r.ref || '', kw: r.kw || '',
        land: r.land || '', landTitle: r.land_title || '', entry: r.entry || '',
        pages: r.pages || 0, dwell: r.dwell || 0, watch: r.watch || 0,
        opens: pj(r.opens, []), pageViews: pj(r.page_views, []), plays: pj(r.plays, []),
        buy: r.buy || 0, buyAt: r.buy_at || null, buyWhere: r.buy_where || '',
        prompts: pj(r.prompts, {}), promptN: r.prompt_n || 0,
        loginKind: r.login_kind || '', loginLabel: r.login_label || '', loginAt: r.login_at || null,
        visits: visits || 1
    };
}
const liteRow = (r) => ({ sid: r.sid, started: Number(r.started) || 0, source: r.source || '', land: r.land || '', landTitle: r.land_title || '', dwell: r.dwell || 0,
    watch: r.watch || 0, buy: r.buy || 0, loginAt: r.login_at || null, device: r.device || '', ip: r.ip || '' });

function createVisitorLog(deps) {
    deps = deps || {};
    const opts = Object.assign({}, DEF, deps.opts || {});
    const dbOf = typeof deps.db === 'function' ? deps.db : () => null;
    const log = typeof deps.log === 'function' ? deps.log : () => { };
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    const isBot = typeof deps.isBot === 'function' ? deps.isBot : require('../traffic-stats').isBot;
    const deviceOf = typeof deps.deviceOf === 'function' ? deps.deviceOf : require('../user-stats').deviceOf;
    const loginOf = typeof deps.loginOf === 'function' ? deps.loginOf : () => null;
    const onRow = typeof deps.onRow === 'function' ? deps.onRow : null;   // 每存好一份快照叫一次(合并后的行;邀请加时长靠它,lib/invite)
    const memSet = new Map();      // 没有设置模块时的设置(只在内存)
    const stmts = new Map();
    const sumCache = new Map();    // 范围 → { at, data }(后台反复刷新时不每次扫全表)
    const ipNew = new Map();       // 这个钟点每个 IP 开了几个新会话
    let ipHour = -1, dayCnt = null, tableDb = null, stmtDb = null, timer = null, firstTimer = null, errAt = 0;

    function db() { try { return dbOf() || null; } catch (e) { return null; } }
    function table(d) {
        if (tableDb === d) return;
        d.exec(SCHEMA);
        tableDb = d;
    }
    function q(d, sql) {
        if (d !== stmtDb) { stmts.clear(); stmtDb = d; }
        let s = stmts.get(sql);
        if (!s) {
            s = d.prepare(sql);
            if (stmts.size >= opts.stmtMax) stmts.clear();
            stmts.set(sql, s);
        }
        return s;
    }
    function warn(what, e) {
        const t = Date.now();
        if (t - errAt < 60e3) return;   // 一分钟最多说一次
        errAt = t;
        try { log(what, e && e.message ? e.message : e); } catch (x) { }
    }
    const settingsObj = () => { try { const s = typeof deps.settings === 'function' ? deps.settings() : deps.settings; return s && typeof s.get === 'function' ? s : null; } catch (e) { return null; } };
    function getSetting(k) {
        const s = settingsObj();
        if (s) { try { return s.get(k); } catch (e) { return null; } }
        return memSet.has(k) ? memSet.get(k) : null;
    }
    function setSetting(k, v) {
        const s = settingsObj();
        if (s && typeof s.set === 'function') s.set(k, v); else memSet.set(k, v);
    }
    const enabled = () => getSetting('visitor_log') !== '0';
    function days() {
        const n = parseInt(getSetting('visitor_log_days'), 10);
        return n >= opts.daysMin && n <= opts.daysMax ? n : opts.days;
    }
    function settings() { return { enabled: enabled(), days: days() }; }

    // body:sendBeacon 的文本(≤ 16KB 再 JSON.parse)或已经解析好的对象;别的一律不收
    function parseBody(raw) {
        if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
        if (typeof raw === 'string') {
            if (raw.length > opts.bodyMax) return null;
            try { raw = JSON.parse(raw); } catch (e) { return null; }
        } else if (raw && typeof raw === 'object') {
            if (JSON.stringify(raw).length > opts.bodyMax) return null;
        }
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    }
    // 新会话的额度:全站每天(北京时间)≤ dayMax(重启后先从库里数今天已有的),每 IP(server 给 ipKey,IPv6 归到子网)每钟点 ≤ perIpHour
    function admit(d, facts, t) {
        const day = cnDay(t);
        if (!dayCnt || dayCnt.day !== day) {
            let n = 0;
            try { n = Number(q(d, 'SELECT COUNT(*) n FROM visitor_sessions WHERE started >= ?').get(cnDayStart(t)).n) || 0; } catch (e) { n = 0; }
            dayCnt = { day, n };
        }
        if (dayCnt.n >= opts.dayMax) return false;
        const hour = Math.floor(t / HOUR);
        if (hour !== ipHour) { ipHour = hour; ipNew.clear(); }
        const k = str(facts.key || facts.ip, 80) || '?';
        const n = ipNew.get(k) || 0;
        if (n >= opts.perIpHour) return false;
        if (n || ipNew.size < opts.ipCap) ipNew.set(k, n + 1);   // IP 太多:新来的不再单独记(照收,全站每天还有上限)
        dayCnt.n++;
        return true;
    }

    // 收一份快照。facts = 服务器这边的事实 { ip, key(限次用), country, region, city, ua, host };收了 → true
    function record(facts, raw) {
        try {
            if (!enabled()) return false;
            const d = db();
            if (!d) return false;
            facts = facts || {};
            const ua = str(facts.ua, 512);
            if (!ua || isBot(ua)) return false;
            const b = parseBody(raw);
            if (!b || (b.v !== undefined && Number(b.v) !== 1)) return false;
            const sid = typeof b.sid === 'string' && ID_RE.test(b.sid) ? b.sid : '';
            const vid = typeof b.vid === 'string' && ID_RE.test(b.vid) ? b.vid : '';
            if (!sid || !vid) return false;
            table(d);
            const t = now();
            const old = q(d, 'SELECT * FROM visitor_sessions WHERE sid = ?').get(sid) || null;
            if (old && old.vid && old.vid !== vid) return false;
            if (!old && !admit(d, facts, t)) return false;
            const row = mergeRow(old, b, t, Object.assign({}, facts, { ua }), opts, deviceOf);
            // 登录转化:只记到已经有的行上、只记一次;令牌要 loginOf 认得(现有、没被封)
            const lg = b.lg && typeof b.lg === 'object' && !Array.isArray(b.lg) ? b.lg : null;
            if (old && !old.login_at && lg && typeof lg.token === 'string' && lg.token && lg.token.length <= 200) {
                const type = str(lg.type, 20);
                let info = null;
                try { info = loginOf(lg.token, type) || null; } catch (e) { info = null; }
                if (info) {
                    row.login_at = t;
                    row.login_kind = str(info.kind, 10) || (type === 'v2board' ? 'v2b' : type === 'password' ? 'pwd' : str(type, 10)) || 'pwd';
                    row.login_label = str(info.label, 120);
                }
            }
            q(d, UPSERT).run(...COLS.map(c => row[c]));
            if (onRow) { try { onRow(row); } catch (e) { warn('onRow 出错:', e); } }
            return true;
        } catch (e) { warn('记访客出错:', e); return false; }
    }

    // ---------- 后台查询 ----------
    const LIKE_ESC = (s) => s.replace(/[!%_]/g, (c) => '!' + c);
    function whereOf(p, from) {
        const w = ['started >= ?'], a = [from];
        const src = str(p.source, 40);
        if (src && src !== 'all') {
            if (src === 'search') { w.push(`source IN (${SEARCH.map(() => '?').join(', ')})`); a.push(...SEARCH); }
            else if (src === 'social') { w.push(`source IN (${SOCIAL.map(() => '?').join(', ')})`); a.push(...SOCIAL); }
            else if (src === 'utm') w.push("source LIKE 'utm:%'");
            else { w.push('source = ?'); a.push(src); }
        }
        const f = new Set((Array.isArray(p.f) ? p.f.join(',') : typeof p.f === 'string' ? p.f : '').split(',').map(s => s.trim()));
        if (f.has('watched')) w.push('watch >= 30');
        if (f.has('buy')) w.push('buy > 0');
        if (f.has('login')) w.push('login_at IS NOT NULL');
        if (f.has('prompt')) w.push('prompt_n > 0');
        const qs = str(p.q, 100);
        if (qs) {
            // IP 前缀,或者落地页 / 落地页标题 / 点开的剧 / 播放记录 / 引荐地址 / 搜索词里有这段字
            const e = LIKE_ESC(qs);
            w.push("(ip LIKE ? ESCAPE '!' OR land LIKE ? ESCAPE '!' OR land_title LIKE ? ESCAPE '!' OR opens LIKE ? ESCAPE '!' OR plays LIKE ? ESCAPE '!' OR ref LIKE ? ESCAPE '!' OR kw LIKE ? ESCAPE '!')");
            a.push(e + '%');
            for (let i = 0; i < 6; i++) a.push('%' + e + '%');
        }
        return { sql: w.join(' AND '), args: a };
    }
    function visitsOf(d, vids) {
        const m = new Map();
        const list = Array.from(new Set(vids.filter(Boolean)));
        if (!list.length) return m;
        for (const r of q(d, `SELECT vid, COUNT(*) n FROM visitor_sessions WHERE vid IN (${list.map(() => '?').join(', ')}) GROUP BY vid`).all(...list)) m.set(r.vid, r.n);
        return m;
    }
    function summaryOf(d, range, t) {
        const c = sumCache.get(range);
        if (c && opts.cacheMs > 0 && t - c.at >= 0 && t - c.at < opts.cacheMs) return c.data;
        const from = t - range * DAY;
        const s = q(d, `SELECT COUNT(*) sessions, COUNT(DISTINCT vid) visitors, SUM(source IN (${SEARCH.map(() => '?').join(', ')})) search,
            SUM(watch >= 30) watched, SUM(buy > 0) buy, SUM(login_at IS NOT NULL) login, SUM(prompt_n > 0) prompted,
            AVG(CASE WHEN dwell > 0 THEN dwell END) avg_dwell, AVG(CASE WHEN watch >= 30 THEN watch END) avg_watch
            FROM visitor_sessions WHERE started >= ?`).get(...SEARCH, from) || {};
        const out = emptySummary();
        for (const k of ['sessions', 'visitors', 'search', 'watched', 'buy', 'login', 'prompted']) out[k] = Number(s[k]) || 0;
        out.avgDwell = Math.round(Number(s.avg_dwell) || 0);
        out.avgWatch = Math.round(Number(s.avg_watch) || 0);
        out.sources = Object.create(null);
        for (const r of q(d, 'SELECT source, COUNT(*) n FROM visitor_sessions WHERE started >= ? GROUP BY source ORDER BY n DESC').all(from)) out.sources[r.source || '直接打开'] = r.n;
        out.countries = Object.create(null);
        for (const r of q(d, 'SELECT country, COUNT(*) n FROM visitor_sessions WHERE started >= ? GROUP BY country ORDER BY n DESC').all(from)) {
            const k = r.country || 'XX';
            out.countries[k] = (out.countries[k] || 0) + r.n;
        }
        // 看得最多的剧:扫这个范围里最新的 titleScan(2 万)个有播放的会话的 plays(JSON),再多就不扫了(后台只要个大概,不能卡住全站)
        const tm = new Map();
        for (const r of q(d, 'SELECT plays FROM visitor_sessions WHERE started >= ? AND watch > 0 ORDER BY started DESC LIMIT ?').all(from, opts.titleScan)) {
            const seen = new Set();
            for (const x of arr(pj(r.plays, []), opts.pl)) {
                if (!Array.isArray(x) || !x[0]) continue;
                const k = String(x[0]);
                let e = tm.get(k);
                if (!e) { e = [k, 0, 0]; tm.set(k, e); }
                if (!seen.has(k)) { seen.add(k); e[1]++; }
                e[2] += int(x[2], 1e9);
            }
        }
        out.titles = Array.from(tm.values()).sort((x, y) => y[1] - x[1] || y[2] - x[2]).slice(0, 10);
        // 页面名取这个网址下最常见的标题(以前 MAX(land_title) 按字排序挑:「/」700 多次是网页版首页,
        //   电视盒子上 App 打开后转去电视版的 20 几次标题是「E视界 电视版」,字排在后面 → 整行显示成「电视版」,看着像搜索进来的都进了电视版)
        out.landings = q(d, `SELECT land, lt, n FROM (
                SELECT land, land_title lt, SUM(COUNT(*)) OVER (PARTITION BY land) n, MAX(MAX(started)) OVER (PARTITION BY land) ls,
                    ROW_NUMBER() OVER (PARTITION BY land ORDER BY COUNT(*) DESC, MAX(started) DESC) rn
                FROM visitor_sessions WHERE started >= ? GROUP BY land, land_title
            ) WHERE rn = 1 ORDER BY n DESC, ls DESC LIMIT 10`)
            .all(from).map(r => [r.land || '', r.lt || '', r.n]);
        sumCache.set(range, { at: t, data: out });
        return out;
    }
    // GET /api/admin/visitors:range 最近几天(1 / 7 / 30)、source(all / search / 名字)、f(watched,buy,login,prompt 都要满足)、q、分页;
    //   summary 只按 range 算(不跟着筛选变),rows 按开始时间从新到旧
    function list(p) {
        p = p || {};
        const range = rangeOf(p.range), page = pageOf(p.page), size = sizeOf(p.size);
        const base = emptyList(p, { enabled: enabled(), days: days() });
        const d = db();
        if (!d) return base;
        try {
            table(d);
            const t = now(), w = whereOf(p, t - range * DAY);
            const total = Number(q(d, `SELECT COUNT(*) n FROM visitor_sessions WHERE ${w.sql}`).get(...w.args).n) || 0;
            const rows = q(d, `SELECT * FROM visitor_sessions WHERE ${w.sql} ORDER BY started DESC, sid LIMIT ? OFFSET ?`).all(...w.args, size, (page - 1) * size);
            const visits = visitsOf(d, rows.map(r => r.vid));
            return Object.assign(base, { dbOk: true, range, page, size, total, summary: summaryOf(d, range, t), rows: rows.map(r => outRow(r, visits.get(r.vid))) });
        } catch (e) { warn('读访客列表失败:', e); return base; }
    }
    // GET /api/admin/visitor?sid=:一行的全部 + UA / 屏幕 / 时区 / 语言;同一个访客(vid)的别的会话、同一个 IP 的别的访客
    function detail(sid) {
        const out = { dbOk: false, row: null, sameVid: [], sameIp: [] };
        const d = db();
        if (!d) return out;
        try {
            table(d);
            out.dbOk = true;
            if (typeof sid !== 'string' || !ID_RE.test(sid)) return out;
            const r = q(d, 'SELECT * FROM visitor_sessions WHERE sid = ?').get(sid);
            if (!r) return out;
            const visits = visitsOf(d, [r.vid]);
            out.row = Object.assign(outRow(r, visits.get(r.vid)), { ua: r.ua || '', screen: r.screen || '', tz: r.tz || '', lang: r.lang || '' });
            out.sameVid = q(d, `SELECT ${LITE} FROM visitor_sessions WHERE vid = ? AND sid != ? ORDER BY started DESC LIMIT ?`).all(r.vid, r.sid, opts.sameMax).map(liteRow);
            if (r.ip) out.sameIp = q(d, `SELECT ${LITE} FROM visitor_sessions WHERE ip = ? AND vid != ? ORDER BY started DESC LIMIT ?`).all(r.ip, r.vid, opts.sameMax).map(liteRow);
            return out;
        } catch (e) { warn('读访客详情失败:', e); return out; }
    }
    // POST /api/admin/visitors/settings { enabled?: bool, days?: 1~180 } → { enabled, days };参数不对 → { error }(什么都不改)
    function saveSettings(b) {
        b = b && typeof b === 'object' && !Array.isArray(b) ? b : {};
        if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return { error: 'enabled 只能是 true(记)/ false(不记)' };
        let dd;
        if (b.days !== undefined) {
            dd = typeof b.days === 'string' && /^\d+$/.test(b.days.trim()) ? Number(b.days) : b.days;
            if (!Number.isInteger(dd) || dd < opts.daysMin || dd > opts.daysMax) return { error: '保留天数要是 ' + opts.daysMin + '~' + opts.daysMax + ' 的整数' };
        }
        try {
            if (b.enabled !== undefined) setSetting('visitor_log', b.enabled ? '1' : '0');
            if (dd !== undefined) setSetting('visitor_log_days', String(dd));
        } catch (e) { return { error: '保存设置失败:' + String(e && e.message || e).slice(0, 200) }; }
        sumCache.clear();
        if (dd !== undefined) sweep();   // 改短了立刻删掉超期的
        return settings();
    }
    function clear() {
        const d = db();
        if (!d) return { ok: false, dbOk: false, deleted: 0 };
        try {
            table(d);
            const n = q(d, 'DELETE FROM visitor_sessions').run().changes;
            sumCache.clear();
            return { ok: true, deleted: n };
        } catch (e) { warn('清空访客记录失败:', e); return { ok: false, deleted: 0, error: String(e && e.message || e).slice(0, 200) }; }
    }
    // 删掉最后活动早于 visitor_log_days 天前的会话 → 删了几行
    function sweep() {
        const d = db();
        if (!d) return 0;
        try {
            table(d);
            const n = q(d, 'DELETE FROM visitor_sessions WHERE last < ?').run(now() - days() * DAY).changes;
            if (n) sumCache.clear();
            return n;
        } catch (e) { warn('清理过期访客记录失败:', e); return 0; }
    }
    // 每小时清一次过期的(启动后一分钟先清一次);定时器 unref,不拖住进程退出。Vercel 之类的无状态环境不用调
    function start() {
        if (timer) return;
        timer = setInterval(sweep, opts.sweepMs);
        if (timer.unref) timer.unref();
        firstTimer = setTimeout(sweep, opts.firstSweepMs);
        if (firstTimer.unref) firstTimer.unref();
    }
    function stop() {
        if (timer) { clearInterval(timer); timer = null; }
        if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
    }

    return { record, list, detail, saveSettings, clear, settings, sweep, start, stop, enabled };
}

module.exports = { createVisitorLog, classifySource, mergeRow, emptyList, emptySummary, SEARCH, SOCIAL, DEF, ID_RE };
