'use strict';
// 🔔 IndexNow:落地页 / 季页 / 分集页新出了、变了(或下架成 410)→ 几分钟内告诉必应(一次 POST 同时通知 Yandex、Naver、Seznam、Yep;
//   Google 不参加 IndexNow,它只认站点地图)。只交「变了的」,老的一律靠站点地图(IndexNow 明确说不要拿它补交存量)。
//
//   · 密钥:环境变量 INDEXNOW_KEY(8~128 个 字母 / 数字 / -)优先;没设就第一次用时生成 32 位十六进制,存 site_settings 的 indexnow_key
//     (没 sqlite 只在内存,重启会换一个 —— 每次提交都带 keyLocation,换了必应照样去核对)。/<key>.txt 回这串(路由在 server.js)
//   · 只在 SITE_URL 是公网域名时提交,host = SITE_URL 的域名(e.show)。没设 SITE_URL(不知道规范域名)、localhost / IP / 带端口、
//     .test .example .invalid .local .localhost 这类保留域名(自建测试站、回归测试)一律不交
//   · 地址从 add(urls) / addPaths(paths) 进队列:去重,只收 SITE_URL 那个域名的 http(s) 绝对地址,最多 queueMax 条(超了丢最早的 —— 站点地图兜底)
//   · 最多每 5 分钟 POST 一次、一次最多 10000 条、北京时间每天最多 10000 条(只算交成功的)
//     200 / 202 → 成功;429 / 5xx / 网络错 → 这批放回队列,退避(10 分钟起翻倍,最多 1 小时)再交;
//     403(密钥没核对上:密钥文件还访问不到 / 被防火墙挡了)→ 放回去,1 小时后再试;400 / 422 / 其它 4xx → 这批丢掉(格式 / 域名不对,再交也一样)
//   · 排队的地址同时写进 cache.db 的 indexnow_queue(传了 db 才有):交成功(或确定不交了)才删,重启后接着交。
//     以前只在内存里,重启一次丢一次(三周重启了四十多次)—— 必应提示「新发布的页面没通过 IndexNow 提交」(2026-12-21)
//   · 启动 2 分钟后才开始交;之后每分钟看一次。列表页(首页 / 今日更新 / 分类 / 有更新的榜单和地区页)每天交一次(它们每天都在变)
//   · 状态(今天交了多少、最近一次提交的时间 / 结果、下次最早什么时候交)存 site_settings 的 indexnow_state(重启后照样守 5 分钟间隔),
//     站长后台「开放 / SEO」页看 status()
//   · 绝不请求资源站;对外只有这一个 POST
//
// createIndexNow({ settings, db, envKey, siteUrl, post, disabled, hubs, log, now, randomBytes, opts })
//   settings     lib/site-settings 实例或 null(null = 密钥 / 状态只在内存)
//   db           () → better-sqlite3 连接或 null(排队的地址存这里;null / 不传 = 只在内存)
//   envKey       环境变量 INDEXNOW_KEY 的原文(没设 = '')
//   siteUrl      () → SITE_URL 原文(没设 = '')
//   post         async (url, body, { timeout }) → { status }(HTTP 错误也回 status,不要抛;抛了按网络错处理)
//   disabled     '' | 'env'(INDEXNOW_DISABLE=1)| 'vercel' —— 关着也有密钥、/<key>.txt 照回,只是不收不交
//   hubs         () → 列表页路径数组(['/', '/today', '/category/tv', …]);不传 = 首页 + 今日更新 + 四个分类;
//                回 null = 名单还没整理好(刚重启),下一分钟再问,不算今天交过了
// → { key(), keyFile(), add(urls) → 收下几条, addPaths(paths), tick() → Promise<交了没有>, start(), stop(), status() }
const crypto = require('crypto');

const DEF = Object.freeze({
    endpoint: 'https://api.indexnow.org/indexnow',
    minGapMs: 5 * 60e3, batchMax: 10000, dailyMax: 10000, queueMax: 20000,
    firstDelayMs: 2 * 60e3, tickMs: 60e3, timeoutMs: 20e3,
    backoffMinMs: 10 * 60e3, backoffMaxMs: 3600e3, keyBadMs: 3600e3,
});
const KEY_RE = /^[A-Za-z0-9-]{8,128}$/;
// RFC 2606 / 6761 / 6762 的保留名字 + 常见内网后缀:这些站交了也没用(必应拿不到密钥文件)
const LOCAL_HOST_RE = /(^|\.)(localhost|test|example|invalid|local|internal|lan|intranet|corp|home\.arpa)$/i;
const DEFAULT_HUBS = ['/', '/today', '/category/tv', '/category/movie', '/category/anime', '/category/variety'];
const ST_KEY = 'indexnow_state';
const cnDay = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);

// SITE_URL → { ok: true, site: 'https://e.show', host: 'e.show', reason: '' };
//   不能交的:ok false、reason 'nosite'(没设 / 不是 http(s) 网址)| 'host'(本机 / IP / 带端口 / 保留域名),site 能解析出来就照样给(后台显示密钥文件地址用)
function parseSite(raw) {
    const s = String(raw == null ? '' : raw).trim();
    const no = { ok: false, site: '', host: '', reason: 'nosite' };
    if (!s) return no;
    let u;
    try { u = new URL(s); } catch (e) { return no; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return no;
    const host = u.hostname.toLowerCase();
    if (u.port || u.username || u.password || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /^[\d.]+$/.test(host) || LOCAL_HOST_RE.test(host)) {
        return { ok: false, site: u.username || u.password ? '' : u.origin, host: u.host.toLowerCase(), reason: 'host' };
    }
    return { ok: true, site: u.origin, host, reason: '' };
}

function createIndexNow(deps) {
    deps = deps || {};
    const settings = deps.settings || null;
    const siteRaw = typeof deps.siteUrl === 'function' ? deps.siteUrl : () => '';
    const post = typeof deps.post === 'function' ? deps.post : null;
    const log = typeof deps.log === 'function' ? deps.log : () => { };
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    const rand = typeof deps.randomBytes === 'function' ? deps.randomBytes : crypto.randomBytes;
    const hubsOf = typeof deps.hubs === 'function' ? deps.hubs : () => DEFAULT_HUBS;
    const off = deps.disabled === 'env' || deps.disabled === 'vercel' ? deps.disabled : '';
    const opts = Object.assign({}, DEF, deps.opts || {});
    const queue = new Set();
    const getDb = typeof deps.db === 'function' ? deps.db : () => null;
    let store = null, storeErrs = 0;   // 存排队地址的库(第一次拿得到时接上);读写出错满 5 次就只用内存
    const createdAt = now();
    let K = '', keySrc = '', busy = false, timer = null, first = null, stopped = false, startedAt = 0, warnedKey = false;

    // ---------- 密钥 ----------
    function sget(k) { try { return settings ? settings.get(k) : null; } catch (e) { return null; } }
    function sset(k, v) { try { if (settings) { settings.set(k, v); return true; } } catch (e) { log('写 site_settings 失败:', e && e.message ? e.message : e); } return false; }
    function key() {
        if (K) return K;
        const env = String(deps.envKey == null ? '' : deps.envKey).trim();
        if (env && KEY_RE.test(env)) { K = env; keySrc = 'env'; return K; }
        if (env && !warnedKey) { warnedKey = true; log('INDEXNOW_KEY 格式不对(要 8~128 个字母 / 数字 / -),改用自动生成的密钥'); }
        const s = sget('indexnow_key');
        const kept = () => settings && typeof settings.stored === 'function' && settings.stored();   // 真存进库了(没 sqlite = 只在内存)
        if (typeof s === 'string' && KEY_RE.test(s)) { K = s; keySrc = kept() ? 'settings' : 'memory'; return K; }
        const g = Buffer.from(rand(16)).toString('hex');
        K = g;
        keySrc = sset('indexnow_key', g) && kept() ? 'settings' : 'memory';
        return K;
    }

    // ---------- 状态(存 site_settings,重启后接着守间隔 / 每天的上限) ----------
    let st = { day: '', sent: 0, total: 0, dropped: 0, lastAt: 0, lastStatus: 0, lastN: 0, lastMsg: '', lastOkAt: 0, nextAt: 0, backoff: 0, hubsDay: '' };
    try {
        const j = JSON.parse(sget(ST_KEY) || 'null');
        if (j && typeof j === 'object') {
            for (const k of Object.keys(st)) {
                if (typeof st[k] === 'number' && typeof j[k] === 'number' && Number.isFinite(j[k]) && j[k] >= 0) st[k] = Math.floor(j[k]);
                else if (typeof st[k] === 'string' && typeof j[k] === 'string') st[k] = j[k].slice(0, 200);
            }
        }
    } catch (e) { /* 坏了就从头记 */ }
    // 时钟往回拨过:下次时间不能比现在晚太多(最多一个退避上限)
    if (st.nextAt > createdAt + Math.max(opts.backoffMaxMs, opts.keyBadMs)) st.nextAt = createdAt + opts.minGapMs;
    function save() { sset(ST_KEY, JSON.stringify(st)); }
    function rollDay(t) { const d = cnDay(t); if (st.day !== d) { st.day = d; st.sent = 0; } }

    function conf() {
        let p;
        try { p = parseSite(siteRaw()); } catch (e) { p = parseSite(''); }
        if (off) return { on: false, reason: off, site: p.site, host: p.host };
        if (!p.ok) return { on: false, reason: p.reason, site: p.site, host: p.host };
        if (!post) return { on: false, reason: 'nopost', site: p.site, host: p.host };
        return { on: true, reason: '', site: p.site, host: p.host };
    }

    // ---------- 排队的地址存库(n 递增 = 先来后到) ----------
    // 偶尔写不进去(库正忙)不要紧:没存上的还在内存里,没删掉的顶多重启后重交一次
    function storeFail(e) {
        if (++storeErrs >= 5) store = null;
        if (storeErrs === 1 || storeErrs === 5) log('排队的地址存库出错' + (storeErrs === 5 ? '满 5 次,以后只放内存' : ',这次只放内存') + ':', e && e.message ? e.message : e);
    }
    // 第一次拿得到库时:建表、把上次没交完的排到最前面,内存里已经有的补写进去
    function openStore() {
        if (store || storeErrs >= 5) return store;
        let d = null;
        try { d = getDb(); } catch (e) { d = null; }
        if (!d) return null;
        try {
            d.exec('CREATE TABLE IF NOT EXISTS indexnow_queue (n INTEGER PRIMARY KEY, u TEXT NOT NULL UNIQUE)');
            const kept = d.prepare('SELECT u FROM indexnow_queue ORDER BY n LIMIT ?').all(opts.queueMax).map((r) => r.u);
            store = { db: d, ins: d.prepare('INSERT OR IGNORE INTO indexnow_queue (u) VALUES (?)'), del: d.prepare('DELETE FROM indexnow_queue WHERE u = ?') };
            const mem = Array.from(queue);
            queue.clear();
            for (const u of kept.concat(mem)) queue.add(u);
            if (kept.length) log('接着交上次没交完的 ' + kept.length + ' 条');
            storeRun('ins', mem);
            trim();
        } catch (e) { storeFail(e); }
        return store;
    }
    function storeRun(op, urls) {
        if (!store || !urls.length) return;
        try { store.db.transaction(() => { for (const u of urls) store[op].run(u); })(); } catch (e) { storeFail(e); }
    }
    // 交完的从库里删:一次最多上万条,分小批、中间让路(better-sqlite3 是同步的)
    async function forget(urls) {
        for (let i = 0; i < urls.length; i += 1000) {
            storeRun('del', urls.slice(i, i + 1000));
            if (urls.length > i + 1000) await new Promise((r) => setTimeout(r, 5));
        }
    }

    // ---------- 收地址 ----------
    // 超过上限:丢最早的
    function trim() {
        const drop = [];
        for (const u of queue) { if (queue.size - drop.length <= opts.queueMax) break; drop.push(u); }
        for (const u of drop) queue.delete(u);
        storeRun('del', drop);
    }
    function add(urls) {
        const c = conf();
        if (!c.on) return 0;
        openStore();
        const fresh = [];
        for (const raw of Array.isArray(urls) ? urls.slice(0, 50000) : []) {
            if (typeof raw !== 'string' || raw.length > 2000) continue;
            let u;
            try { u = new URL(raw); } catch (e) { continue; }
            if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.hostname.toLowerCase() !== c.host || u.username || u.password) continue;
            u.hash = '';
            const s = u.href;
            if (queue.has(s)) continue;   // 已经在排队:位置不动
            queue.add(s);
            fresh.push(s);
        }
        storeRun('ins', fresh);
        trim();
        return fresh.length;
    }
    function addPaths(paths) {
        const c = conf();
        if (!c.on) return 0;
        return add((Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p.charAt(0) === '/' && p.charAt(1) !== '/').map((p) => c.site + p));
    }
    function take(n) {
        const out = [];
        for (const u of queue) { if (out.length >= n) break; out.push(u); }
        for (const u of out) queue.delete(u);
        return out;
    }
    // 交失败的放回队首(比后来的先交);超了上限丢最早的
    function requeue(batch) {
        const rest = Array.from(queue);
        queue.clear();
        for (const u of batch.concat(rest)) queue.add(u);
        trim();
    }

    // ---------- 提交 ----------
    async function send(c, batch) {
        const k = key();
        const body = { host: c.host, key: k, keyLocation: c.site + '/' + k + '.txt', urlList: batch };
        let status = 0, msg = '';
        try {
            const r = await post(opts.endpoint, body, { timeout: opts.timeoutMs });
            status = Number(r && r.status) || 0;
        } catch (e) {
            status = Number(e && e.response && e.response.status) || 0;
            msg = String(e && e.message ? e.message : e).slice(0, 200);
        }
        const t = now();
        rollDay(t);
        st.lastAt = t; st.lastStatus = status; st.lastN = batch.length; st.lastMsg = msg;
        let back = false;   // 这批放回队列了(下次再交)
        if (status === 200 || status === 202) {
            st.sent += batch.length; st.total += batch.length; st.lastOkAt = t; st.backoff = 0; st.nextAt = t + opts.minGapMs;
            log('交了 ' + batch.length + ' 条 → ' + status + (status === 202 ? '(密钥等核对)' : ''));
        } else if (status === 429 || status >= 500 || status === 0) {
            requeue(batch); back = true;
            st.backoff = Math.min(opts.backoffMaxMs, st.backoff ? st.backoff * 2 : opts.backoffMinMs);
            st.nextAt = t + Math.max(opts.minGapMs, st.backoff);
            log((status ? 'HTTP ' + status : '连不上' + (msg ? '(' + msg + ')' : '')) + ',' + batch.length + ' 条 ' + Math.round(st.backoff / 60e3) + ' 分钟后再交');
        } else if (status === 403) {
            requeue(batch); back = true;
            st.nextAt = t + opts.keyBadMs;
            log('HTTP 403:密钥没核对上(' + c.site + '/' + k + '.txt 访问得到吗?),1 小时后再交');
        } else {
            st.dropped += batch.length; st.backoff = 0; st.nextAt = t + opts.minGapMs;
            log('HTTP ' + status + ':这 ' + batch.length + ' 条不交了(' + (status === 422 ? '网址和域名 / 密钥对不上' : '格式不对') + ')');
        }
        save();
        // 交上了 / 确定不交了的才从库里删(删到一半重启,顶多重交一次);提交的这几秒里又变了的已经重新在排队,留着
        if (!back) await forget(batch.filter((u) => !queue.has(u)));
        return status === 200 || status === 202;
    }
    function tick() {
        if (stopped || busy) return Promise.resolve(false);
        const c = conf();
        if (!c.on) return Promise.resolve(false);
        openStore();
        const t = now();
        rollDay(t);
        if (st.hubsDay !== st.day) {
            let hubs = [];
            try { hubs = hubsOf(); } catch (e) { hubs = DEFAULT_HUBS; }
            if (hubs !== null) {   // null = 名单还没整理好,下一分钟再问
                addPaths(hubs || []);
                st.hubsDay = st.day;
                save();
            }
        }
        if (!queue.size || t < st.nextAt) return Promise.resolve(false);
        const room = Math.min(opts.batchMax, opts.dailyMax - st.sent);
        if (room <= 0) return Promise.resolve(false);
        const batch = take(room);
        busy = true;
        return send(c, batch).catch((e) => { log('提交出错:', e && e.message ? e.message : e); requeue(batch); return false; })
            .finally(() => { busy = false; });
    }
    function start() {
        if (timer || stopped) return;
        startedAt = now();
        first = setTimeout(() => { tick(); }, opts.firstDelayMs);
        if (first.unref) first.unref();
        timer = setInterval(() => { if (now() - startedAt >= opts.firstDelayMs) tick(); }, opts.tickMs);
        if (timer.unref) timer.unref();
    }
    function stop() { stopped = true; clearInterval(timer); clearTimeout(first); timer = null; first = null; }

    function keyFile() {
        const c = conf();
        return (c.site || '') + '/' + key() + '.txt';
    }
    function status() {
        const c = conf();
        rollDay(now());
        return {
            enabled: c.on, reason: c.reason, host: c.host || '',
            key: key(), keySource: keySrc, keyFile: keyFile(), endpoint: opts.endpoint,
            queued: queue.size, today: { day: st.day, sent: st.sent, max: opts.dailyMax }, total: st.total, dropped: st.dropped,
            last: st.lastAt ? { at: st.lastAt, status: st.lastStatus, n: st.lastN, ok: st.lastStatus === 200 || st.lastStatus === 202, msg: st.lastMsg } : null,
            lastOkAt: st.lastOkAt || 0, nextAt: st.nextAt || 0, hubsDay: st.hubsDay || '', started: !!startedAt && !stopped,
        };
    }

    key();
    return { key, keyFile, add, addPaths, tick, start, stop, status };
}

module.exports = { createIndexNow, parseSite, DEF, KEY_RE };
