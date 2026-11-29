'use strict';
// 📈 匿名流量计数(站长后台「开放 / SEO」页:看 SEO 带没带来人、没登录的人看了多少、多少人登录)。按北京时间的天,只存计数:
//   · 访客 visit(ip, ua):同一天同一个 (IP, UA) 只算一次。去重只用 HMAC(当天随机盐, IP|UA) 的前 30 位(放进内存集合)——
//     盐每个进程每天现生成、只在内存里,北京时间零点换掉(最晚一分钟内),不落盘:过了当天 / 重启以后谁也算不回是哪个 IP。
//     IP / UA 原文不存、不进日志、不进库。集合每天最多 uniqueCap(30 万)个,满了当天就不再加(访客数 = 至少这么多)。
//     重启以后同一天的老访客会再算一次(盐换了,认不出来)
//   · 匿名播放 anonPlay(ip[, ua]):每个 IP(同样只认 HMAC)每个钟点最多算 anonPerHour(120)次,多的不算
//   · 登录 login('v2b' | 'pwd' | 'qr'):机场账号 / 独立密码 / 扫码
//   · 爬虫和脚本(UA 像 bot / spider / crawler / 无头浏览器 / curl,或者没有 UA)不算访客、不算播放
//   · 计数先攒在内存,最多每 60 秒一次「加」进 cache.db 的 traffic_daily(day, visitors, anon_plays, logins_v2b, logins_pwd, logins_qr)
//     (加,不是覆盖:重启前后同一天的数接着累计);进程退出时尽量再写一次。没有 sqlite → 只在内存(最多留 keepDays 天),重启就没了
//   · report(days = 30) → { today, days: [最近 days 天,今天在最前] },每天 { day, visitors, anonPlays, logins, loginsV2b, loginsPwd, loginsQr }
//   公开的方法都不抛错(统计失败绝不影响登录 / 页面)。
const crypto = require('crypto');

const DAY = 86400e3, HOUR = 3600e3;
const DEF = { uniqueCap: 300000, anonPerHour: 120, ipCap: 100000, flushMs: 60e3, keepDays: 400 };
const KINDS = { v2b: 'loginsV2b', pwd: 'loginsPwd', qr: 'loginsQr' };
const FIELDS = ['visitors', 'anonPlays', 'loginsV2b', 'loginsPwd', 'loginsQr'];
// 爬虫 / 脚本:Googlebot、bingbot、Baiduspider、Bytespider、YandexBot、Google-InspectionTool、HeadlessChrome、Lighthouse、curl …(Cubot 是手机牌子,不算)
const BOT_RE = /(?<!cu)bot\b|spider|crawl|slurp|headless|lighthouse|pagespeed|inspectiontool|mediapartners|preview|python|curl\/|wget|go-http-client|java\/|okhttp|axios\/|node-fetch|undici|scrapy|libwww|httpclient|phantomjs|puppeteer|playwright/i;
const isBot = (ua) => !ua || BOT_RE.test(String(ua));
const cnDay = (ms) => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const zero = () => ({ visitors: 0, anonPlays: 0, loginsV2b: 0, loginsPwd: 0, loginsQr: 0 });
const UPSERT = `INSERT INTO traffic_daily (day, visitors, anon_plays, logins_v2b, logins_pwd, logins_qr) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(day) DO UPDATE SET visitors = COALESCE(visitors, 0) + excluded.visitors, anon_plays = COALESCE(anon_plays, 0) + excluded.anon_plays,
        logins_v2b = COALESCE(logins_v2b, 0) + excluded.logins_v2b, logins_pwd = COALESCE(logins_pwd, 0) + excluded.logins_pwd,
        logins_qr = COALESCE(logins_qr, 0) + excluded.logins_qr`;

// 一天 → 后台要的形状(logins = 三种登录加起来)
function dayOut(day, c) {
    const n = (x) => (Number.isFinite(x) && x > 0 ? Math.floor(x) : 0);
    const v2b = n(c.loginsV2b), pwd = n(c.loginsPwd), qr = n(c.loginsQr);
    return { day, visitors: n(c.visitors), anonPlays: n(c.anonPlays), logins: v2b + pwd + qr, loginsV2b: v2b, loginsPwd: pwd, loginsQr: qr };
}
// 没有模块 / 什么都没记时的空报表(server.js 模块加载失败时也用它)
function emptyReport(days, nowMs) {
    const n = Math.max(1, Math.min(DEF.keepDays, Math.floor(Number(days)) || 30));
    const today = cnDay(nowMs === undefined ? Date.now() : nowMs);
    const out = [];
    for (let i = 0; i < n; i++) out.push(dayOut(addDays(today, -i), zero()));
    return { today: Object.assign({}, out[0]), days: out };
}

function createTrafficStats(deps) {
    deps = deps || {};
    const opts = Object.assign({}, DEF, deps.opts || {});
    const dbOf = typeof deps.db === 'function' ? deps.db : () => null;
    const log = typeof deps.log === 'function' ? deps.log : () => { };
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    const rand = typeof deps.randomBytes === 'function' ? deps.randomBytes : crypto.randomBytes;
    let cur = null;               // 当天:{ day, salt, uniq: Set<30 位数>, hour, ips: Map<30 位数, 次数> }
    const pending = new Map();    // 天 → 还没写进库的增量
    const mem = new Map();        // 天 → 这个进程记过的总数(没库时报表用)
    let tableDb = null, timer = null, hooked = false, errAt = 0;

    function db() { try { return dbOf() || null; } catch (e) { return null; } }
    function table(d) {
        if (tableDb === d) return;
        d.exec(`CREATE TABLE IF NOT EXISTS traffic_daily (day TEXT PRIMARY KEY, visitors INTEGER NOT NULL DEFAULT 0, anon_plays INTEGER NOT NULL DEFAULT 0,
            logins_v2b INTEGER NOT NULL DEFAULT 0, logins_pwd INTEGER NOT NULL DEFAULT 0, logins_qr INTEGER NOT NULL DEFAULT 0)`);
        tableDb = d;
    }
    function warn(what, e) {
        const t = now();
        if (t - errAt < 60e3) return;   // 一分钟最多说一次
        errAt = t;
        log(what, e && e.message ? e.message : e);
    }
    // 换天:新盐、清空去重集合和每 IP 计数(旧盐随旧对象一起丢掉)
    function roll() {
        const day = cnDay(now());
        if (!cur || cur.day !== day) cur = { day, salt: rand(32), uniq: new Set(), hour: -1, ips: new Map() };
        return cur;
    }
    const h30 = (salt, s) => crypto.createHmac('sha256', salt).update(s).digest().readUInt32BE(0) >>> 2;
    function bump(day, field) {
        for (const m of [pending, mem]) {
            let c = m.get(day);
            if (!c) {
                c = zero();
                m.set(day, c);
                while (m.size > opts.keepDays) m.delete(m.keys().next().value);
            }
            c[field]++;
        }
    }

    function visit(ip, ua) {
        try {
            const u = String(ua == null ? '' : ua);
            if (isBot(u)) return false;
            const c = roll();
            const k = h30(c.salt, 'v|' + String(ip == null ? '' : ip).slice(0, 64) + '|' + u.slice(0, 512));
            if (c.uniq.has(k) || c.uniq.size >= opts.uniqueCap) return false;
            c.uniq.add(k);
            bump(c.day, 'visitors');
            return true;
        } catch (e) { warn('访客计数出错:', e); return false; }
    }
    function anonPlay(ip, ua) {
        try {
            if (typeof ua === 'string' && isBot(ua)) return false;
            const c = roll();
            const hour = Math.floor(now() / HOUR);
            if (c.hour !== hour) { c.hour = hour; c.ips.clear(); }
            const k = h30(c.salt, 'p|' + String(ip == null ? '' : ip).slice(0, 64));
            const n = c.ips.get(k) || 0;
            if (n >= opts.anonPerHour) return false;
            if (n || c.ips.size < opts.ipCap) c.ips.set(k, n + 1);   // 这个钟点的 IP 太多了:新来的不再单独记(照算)
            bump(c.day, 'anonPlays');
            return true;
        } catch (e) { warn('播放计数出错:', e); return false; }
    }
    function login(kind) {
        try {
            const f = typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KINDS, kind) ? KINDS[kind] : '';
            if (!f) return false;
            bump(roll().day, f);
            return true;
        } catch (e) { warn('登录计数出错:', e); return false; }
    }

    // 把攒下的增量加进库(同步:better-sqlite3;一次事务)。没库 → false(留着下次)
    function flush() {
        try {
            if (!pending.size) return true;
            const d = db();
            if (!d) return false;
            table(d);
            const st = d.prepare(UPSERT);
            const rows = Array.from(pending.entries());
            const run = () => { for (const [day, c] of rows) st.run(day, c.visitors, c.anonPlays, c.loginsV2b, c.loginsPwd, c.loginsQr); };
            if (typeof d.transaction === 'function') d.transaction(run)(); else run();
            pending.clear();
            return true;
        } catch (e) { warn('写入 traffic_daily 失败(留到下次):', e); return false; }
    }

    function report(days) {
        const n = Math.max(1, Math.min(opts.keepDays, Math.floor(Number(days)) || 30));
        const today = cnDay(now()), from = addDays(today, -(n - 1));
        const base = new Map();
        let fromDb = false;
        const d = db();
        if (d) {
            try {
                table(d);
                const rows = d.prepare('SELECT day, visitors, anon_plays, logins_v2b, logins_pwd, logins_qr FROM traffic_daily WHERE day >= ? AND day <= ?').all(from, today);
                for (const r of rows) base.set(String(r.day), { visitors: +r.visitors || 0, anonPlays: +r.anon_plays || 0, loginsV2b: +r.logins_v2b || 0, loginsPwd: +r.logins_pwd || 0, loginsQr: +r.logins_qr || 0 });
                fromDb = true;
            } catch (e) { warn('读 traffic_daily 失败(先只报内存里的):', e); base.clear(); }
        }
        // 库里的 + 还没写进去的;读不了库就报这个进程自己记的
        const extra = fromDb ? pending : mem;
        const out = [];
        for (let i = 0; i < n; i++) {
            const day = addDays(today, -i), a = base.get(day) || zero(), b = extra.get(day) || zero();
            const c = zero();
            for (const f of FIELDS) c[f] = a[f] + b[f];
            out.push(dayOut(day, c));
        }
        return { today: Object.assign({}, out[0]), days: out };
    }

    // 定时写库(每 flushMs;顺带零点后换盐)+ 进程退出时再写一次。Vercel 之类的无状态环境不用调
    function start() {
        if (timer) return;
        timer = setInterval(() => { try { roll(); } catch (e) { } flush(); }, opts.flushMs);
        if (timer.unref) timer.unref();
        if (opts.hookExit === false || hooked) return;
        hooked = true;
        process.once('exit', () => { flush(); });
        // Ctrl+C / docker stop / pm2 stop:先写库,再照原来的样子退 —— 只有我们接了这个信号 → 摘掉自己、再给自己发一次(这回没人接,
        //   按系统默认结束进程,跟没加这段时一模一样);PID 1(docker 里直接跑 node)本来就不理这两个信号 → 也不理(照旧等 docker 超时,计数已经写了)。
        //   启动时别人已经接了这个信号 / 之后又有人接 → 只写库,怎么退由他们定
        for (const sig of ['SIGINT', 'SIGTERM']) {
            if (process.listenerCount(sig) > 0) continue;
            process.once(sig, () => {
                flush();
                if (process.listenerCount(sig) === 0 && process.pid !== 1) process.kill(process.pid, sig);
            });
        }
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } flush(); }

    return { visit, anonPlay, login, report, flush, start, stop, isBot, _pending: () => pending.size, _uniq: () => (cur ? cur.uniq.size : 0) };
}

module.exports = { createTrafficStats, emptyReport, isBot, cnDay, DEF };
