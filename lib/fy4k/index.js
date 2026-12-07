'use strict';
// 📺 腾讯 4K 线路(福盈解析 jx4k.fuyingapi.top):目录走福盈的采集接口(只取腾讯视频那组选集),
//   选集 = /api/kz/ep/kz_fy4k/<tok>,点到哪一集才去解析(按次计费,一天 1000 次)。
//   解析出来的是腾讯 CDN 的 4K HEVC 清单(apd-vlive.apdcdn.tc.qq.com),**每个分片都按访问者 IP 认地区:海外 418、国内 200**,
//   所以服务器(海外)一个字节媒体都不碰、也不能套 CF worker:清单地址原样交给浏览器直连,只有国内用户放得了。
//   前端负责:探一下本机是不是国内 + 能不能解 HEVC,两样都行才显示这条线路;这条线路永不自动选(按次扣额度)。
//   挂在 lib/kazumi 的规则站框架下(site.kazumi === true,站点键 kz_fy4k),搜索 / 详情 / 测速由 kazumi 门面转到这里。
//   环境变量:FY4K_PARSE_KEY(解析密钥)+ FY4K_CJ_KEY(采集密钥)两个都填才启用;FY4K_DISABLE=1 关;
//   FY4K_DAILY 全站每天解析上限(默认 900,福盈套餐 1000)、FY4K_USER_DAILY 每人每天(默认 60)。密钥绝不进日志 / 响应。
const T = require('../kazumi/titlematch');

const SITE_KEY = 'kz_fy4k';
const SITE_NAME = '腾讯4K';
const DEFAULT_BASE = 'https://jx4k.fuyingapi.top';
const HOUR = 3600 * 1000;
const PARSE_TTL = 15 * 60 * 1000;      // 实测解析出的地址 21 分钟还能用、54 分钟已 403 → 缓存 15 分钟,同一集多人看只扣一次
const FRESH_GAP = 60 * 1000;           // 同一集 ?fresh=1 最多每分钟真重解析一次(防刷额度)
// 选集令牌 → 只能拼回 v.qq.com 的地址(服务器自己拼,用户绝不能让我们拿额度去解析任意网址)
//   <cid>.<vid> = /x/cover/<cid>/<vid>.html · p.<vid> = /x/page/<vid>.html · <cid>._ = /x/cover/<cid>.html
const TOK_RE = /^([a-z0-9]{4,40})\.([a-z0-9]{4,40}|_)$/i;

function envFlag(name, env) {
    const e = env || process.env;
    const v = String(e[name] == null ? '' : e[name]).trim().toLowerCase();
    return v !== '' && v !== '0' && v !== 'false' && v !== 'no' && v !== 'off';
}
function intEnv(v, def) { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : def; }
function cfg(env) {
    const e = env || process.env;
    return {
        parseKey: String(e.FY4K_PARSE_KEY || '').trim(),
        cjKey: String(e.FY4K_CJ_KEY || '').trim(),
        base: String(e.FY4K_BASE || DEFAULT_BASE).trim().replace(/\/+$/, ''),
        daily: intEnv(e.FY4K_DAILY, 900),
        userDaily: intEnv(e.FY4K_USER_DAILY, 60),
    };
}
function enabled(env) {
    if (envFlag('FY4K_DISABLE', env)) return false;
    const c = cfg(env);
    return !!(c.parseKey && c.cjKey && /^https:\/\//i.test(c.base));
}
function getSites(opts) {
    if (!enabled(opts && opts.env)) return [];
    return [{ key: SITE_KEY, name: SITE_NAME, kazumi: true, fy4k: true, active: true, api: '' }];
}
function isFy4kKey(k) { return k === SITE_KEY; }

// ---------- 小工具 ----------
function ttlCache(max) {
    const m = new Map();
    return {
        get(k) { const e = m.get(k); if (!e) return undefined; if (e.exp <= Date.now()) { m.delete(k); return undefined; } return e.v; },
        set(k, v, ttl) { m.delete(k); if (!(ttl > 0)) return; m.set(k, { v, exp: Date.now() + ttl }); while (m.size > max) m.delete(m.keys().next().value); },
        delete(k) { m.delete(k); },
        clear() { m.clear(); },
    };
}
const searchCache = ttlCache(500);
const detailCache = ttlCache(500);
const parseCache = ttlCache(2000);
const inflight = new Map();
function dedupe(key, fn) {
    if (inflight.has(key)) return inflight.get(key);
    const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
}
// 报错只带泛化文案:上游地址里有密钥,原始 URL 绝不能进日志 / 响应
function upErr(msg, code) { return Object.assign(new Error(msg), { code: code || 'EFY4K' }); }

async function getJson(url, timeoutMs) {
    let r;
    try { r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } }); }
    catch (e) { throw upErr(e && e.name === 'TimeoutError' ? 'upstream timeout' : 'upstream unreachable'); }
    const text = await r.text().catch(() => '');
    let j = null;
    try { j = JSON.parse(text); } catch (e) { }
    if (!j || typeof j !== 'object') throw upErr('upstream bad response (HTTP ' + r.status + ')');
    return j;
}

// ---------- 采集(目录) ----------
function cjUrl(params) {
    const c = cfg();
    const q = new URLSearchParams(Object.assign({ key: c.cjKey, id: 'fy' }, params));
    return c.base + '/api/cj/?' + q.toString();
}
async function cj(params) {
    // 福盈采集偶尔回 "上游接口无响应":重试一次
    let last;
    for (let i = 0; i < 2; i++) {
        try {
            const j = await getJson(cjUrl(params), 15000);
            if (Array.isArray(j.list)) return j;
            last = upErr('cj: ' + String(j.msg || 'no list').slice(0, 60));
        } catch (e) { last = e; }
    }
    throw last;
}

/** v.qq.com 选集地址 → 令牌;认不出的(别的平台 / 奇怪格式)返回 null */
function tokOfQqUrl(u) {
    const s = String(u || '').trim();
    let m = /^https?:\/\/v\.qq\.com\/x\/cover\/([a-z0-9]{4,40})\/([a-z0-9]{4,40})\.html(?:[?#].*)?$/i.exec(s);
    if (m) return m[1] + '.' + m[2];
    m = /^https?:\/\/v\.qq\.com\/x\/page\/([a-z0-9]{4,40})\.html(?:[?#].*)?$/i.exec(s);
    if (m) return 'p.' + m[1];
    m = /^https?:\/\/v\.qq\.com\/x\/cover\/([a-z0-9]{4,40})\.html(?:[?#].*)?$/i.exec(s);
    if (m) return m[1] + '._';
    return null;
}
function qqUrlOfTok(tok) {
    const m = TOK_RE.exec(String(tok || ''));
    if (!m) return null;
    return m[2] === '_' ? `https://v.qq.com/x/cover/${m[1]}.html` : `https://v.qq.com/x/cover/${m[1]}/${m[2]}.html`;
}
function urlOfTok(tok) {
    const s = String(tok || '');
    const p = /^p\.([a-z0-9]{4,40})$/i.exec(s);
    if (p) return `https://v.qq.com/x/page/${p[1]}.html`;
    return qqUrlOfTok(s);
}
function validTok(tok) { return !!urlOfTok(tok); }

/** 只留腾讯那组选集:[{name, tok}];一集都认不出返回 [] */
function qqEpisodes(v) {
    const froms = String(v.vod_play_from || '').split('$$$');
    const urls = String(v.vod_play_url || '').split('$$$');
    const i = froms.findIndex((f) => f.trim().toLowerCase() === 'qq');
    if (i < 0) return [];
    const out = [];
    String(urls[i] || '').split('#').forEach((seg, n) => {
        const k = seg.lastIndexOf('$');
        const name = (k >= 0 ? seg.slice(0, k) : '').replace(/[$#]/g, '').trim() || ('第' + (n + 1) + '集');
        const tok = tokOfQqUrl(k >= 0 ? seg.slice(k + 1) : seg);
        if (tok) out.push({ name, tok });
    });
    return out;
}
function decodeEntities(s) {
    return String(s || '').replace(/&amp;/g, '&').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}
function https(u) { const s = String(u || '').trim(); return /^https?:\/\//i.test(s) ? s.replace(/^http:\/\//i, 'https://') : ''; }

function toSearchItem(v) {
    const vod_name = String(v.vod_name || '').trim();
    const p = T.parseTitle(vod_name, { remarks: v.vod_remarks, type: v.type_name });
    return {
        vod_id: String(v.vod_id), vod_name, vod_pic: https(v.vod_pic), vod_remarks: String(v.vod_remarks || ''),
        vod_year: String(v.vod_year || ''), type_name: String(v.type_name || ''),
        vod_content: '', vod_play_from: '', vod_play_url: '',
        _kz: 1, _fy4k: 1, _gk: p.key, _season: p.season, _kind: p.kind,
    };
}
function toDetailItem(v, eps) {
    return {
        vod_id: String(v.vod_id), vod_name: String(v.vod_name || '').trim(), vod_pic: https(v.vod_pic),
        vod_content: decodeEntities(v.vod_content || v.vod_blurb || '').replace(/<[^>]+>/g, '').trim(),
        vod_remarks: String(v.vod_remarks || ''), vod_year: String(v.vod_year || ''), type_name: String(v.type_name || ''),
        vod_actor: String(v.vod_actor || ''), vod_director: String(v.vod_director || ''), vod_area: String(v.vod_area || ''),
        vod_play_from: SITE_NAME,
        // 相对地址(多域名部署下历史记录跨域同步也不失效),与 Kazumi 规则站同形
        vod_play_url: eps.map((e) => `${e.name}$/api/kz/ep/${SITE_KEY}/${e.tok}`).join('#'),
        _kz: 1, _fy4k: 1,
    };
}

async function searchOnce(kw) {
    const hit = searchCache.get(kw);
    if (hit) return hit;
    return dedupe('s|' + kw, async () => {
        const j = await cj({ ac: 'detail', wd: kw });
        const list = [];
        (j.list || []).forEach((v) => {
            if (!v || v.vod_id == null || !v.vod_name) return;
            const eps = qqEpisodes(v);
            if (!eps.length) return;   // 没有腾讯那组 = 这条线路放不了
            detailCache.set(String(v.vod_id), { v, eps }, HOUR);   // 搜索结果本身就是详情,点开不用再打上游
            list.push(toSearchItem(v));
        });
        searchCache.set(kw, list, list.length ? HOUR : 10 * 60 * 1000);
        return list;
    });
}
async function search(keyword, original) {
    if (!enabled()) return { list: [] };
    const kw0 = String(keyword == null ? '' : keyword).trim();
    if (!kw0) return { list: [] };
    const core = T.coreKeyword(kw0) || kw0;
    let list = await searchOnce(core);
    if (!list.length && original && String(original).trim()) {
        const o = T.coreKeyword(String(original).trim()) || '';
        if (o && o !== core) list = await searchOnce(o);
    }
    return { list: list.map((x) => Object.assign({}, x)) };
}

async function detail(vid, opts) {
    if (!enabled()) throw upErr('fy4k disabled');
    vid = String(vid == null ? '' : vid).trim();
    if (!/^\d{1,12}$/.test(vid)) throw upErr('bad vid');
    const fresh = !!(opts && opts.fresh);
    let d = fresh ? undefined : detailCache.get(vid);
    if (!d) {
        d = await dedupe('d|' + vid, async () => {
            const j = await cj({ ac: 'detail', ids: vid });
            const v = (j.list || []).find((x) => x && String(x.vod_id) === vid);
            const r = v ? { v, eps: qqEpisodes(v) } : null;
            if (r) detailCache.set(vid, r, r.eps.length ? HOUR : 10 * 60 * 1000);
            return r;
        });
    }
    if (!d || !d.eps.length) return { list: [] };
    return { list: [toDetailItem(d.v, d.eps)] };
}

// 不打上游:福盈采集 / 解析接口都有白名单和额度,测速没意义也不该花额度。前端另行探"本机在不在国内 + 能不能解 HEVC"
async function check() { return { latency: enabled() ? 800 : 9999 }; }

// ---------- 解析(计费) ----------
let day = '', dayCount = 0;
const userCount = new Map();
function today() { return new Date(Date.now() + 8 * HOUR).toISOString().slice(0, 10); }   // 福盈按北京时间零点重置
function rollDay() { const d = today(); if (d !== day) { day = d; dayCount = 0; userCount.clear(); } }
const lastFresh = new Map();

async function parseTok(tok, userKey, fresh) {
    const c = cfg();
    const src = urlOfTok(tok);
    if (!src) throw upErr('bad tok', 'EFY4KBAD');
    const hit = parseCache.get(tok);
    let useCache = !!hit;
    if (hit && fresh) {
        const t = lastFresh.get(tok);
        if (!t || Date.now() - t >= FRESH_GAP) { useCache = false; lastFresh.set(tok, Date.now()); while (lastFresh.size > 2000) lastFresh.delete(lastFresh.keys().next().value); }
    }
    if (useCache) return hit;
    return dedupe('p|' + tok, async () => {
        rollDay();
        if (dayCount >= c.daily) throw upErr('daily quota used up', 'EFY4KQUOTA');
        const uk = userKey || '-';
        const un = userCount.get(uk) || 0;
        if (un >= c.userDaily) throw upErr('user daily quota used up', 'EFY4KUSER');
        dayCount++; userCount.set(uk, un + 1);
        const j = await getJson(c.base + '/api/?' + new URLSearchParams({ key: c.parseKey, url: src }).toString(), 25000);
        const url = String(j.url || '');
        if (Number(j.code) !== 200 || !/^https:\/\/[^/]*\.qq\.com\//i.test(url)) {
            // 解析失败也算福盈的一次调用;只留泛化原因
            throw upErr('parse failed: ' + String(j.msg || j.code || '').slice(0, 40));
        }
        const r = {
            type: 'hls', url, road: String(j.quality || '腾讯').slice(0, 40),
            expiresAt: Date.now() + PARSE_TTL,
        };
        parseCache.set(tok, r, PARSE_TTL);
        return r;
    });
}

function stats() { rollDay(); const c = cfg(); return { day, used: dayCount, daily: c.daily, users: userCount.size }; }

// ---------- 路由 ----------
// 必须在 kazumi.registerRoutes 之前注册:这里精确匹配 /api/kz/ep/kz_fy4k/:tok,其余 kz 站仍走 kazumi 的通配路由
function registerRoutes(app, opts) {
    const allow = (opts && typeof opts.allow === 'function') ? opts.allow : () => false;
    const userKeyOf = (opts && typeof opts.userKey === 'function') ? opts.userKey : () => '';
    app.get('/api/kz/ep/' + SITE_KEY + '/:tok', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!enabled()) return res.status(404).json({ error: 'line disabled' });
        const tok = String(req.params.tok || '');
        if (!validTok(tok)) return res.status(404).json({ error: 'bad tok' });
        let ok = false;
        try { ok = !!allow(req); } catch (e) { ok = false; }
        if (!ok) return res.status(403).json({ error: 'need login', needLogin: true });
        try {
            const r = await parseTok(tok, userKeyOf(req), req.query.fresh === '1');
            res.json({ type: r.type, url: r.url, road: r.road, expiresAt: r.expiresAt, fy4k: 1 });
        } catch (e) {
            const code = e && e.code;
            if (code === 'EFY4KQUOTA' || code === 'EFY4KUSER') return res.status(429).json({ error: code === 'EFY4KUSER' ? '今天这条线路看得太多了，明天再来' : '腾讯4K 今天的解析次数用完了', quota: 1 });
            console.warn('[腾讯4K] 解析失败:', (e && e.message) || e);
            res.status(502).json({ error: 'upstream resolve failed' });
        }
    });
}

module.exports = {
    SITE_KEY, getSites, isFy4kKey, enabled, search, detail, check, registerRoutes, stats,
    _internal: { tokOfQqUrl, urlOfTok, validTok, qqEpisodes, toSearchItem, toDetailItem, parseTok, cfg, caches: { searchCache, detailCache, parseCache } },
};
