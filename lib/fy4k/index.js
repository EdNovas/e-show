'use strict';
// 📺 福盈 4K 官方线路(福盈解析 jx4k.fuyingapi.top):目录走福盈采集接口(fy 源,每部剧按平台分组给官方播放页),
//   每个平台一条线路,选集 = /api/kz/ep/<线路键>/<令牌>,点到哪一集才去解析(按次计费,一天 1000 次,几条线路共用)。
//   挂在 lib/kazumi 的规则站框架下(site.kazumi === true),搜索 / 详情 / 测速由 kazumi 门面转到这里。
//
//   kz_fy4k 腾讯4K:腾讯 CDN 4K HEVC 清单,**每个分片都按访问者 IP 认地区(海外 418)**→ 地址原样交给浏览器直连,只有国内用户放得了;
//            前端探本机在不在国内 + 能不能解 HEVC,两样都行才显示。HEVC 在 TS 里,前端用 hls.js 1.7(hls17 标记)。
//            海外会员:后台「4K 中转」配了国内 SOCKS5 就经服务器中转(?via=cn,lib/fy4k/cn-relay),同时人数有上限 —— 这是唯一碰媒体的地方。
//   kz_fyrr 人人视频:人人视频 MP4(有的剧 3840×2160 H.264,有的只有 1080P —— 所以不叫 4K;约 4 小时有效),全球可达、带 CORS → 浏览器直连原生 <video>。
//   kz_fymg 芒果4K:芒果 HLS;PC 地址清单和分片都只放 iPad UA、带 Referer 也 403,浏览器改不了 UA →
//            经 fy 中转 worker(cloudflare-fy-relay.js,补 iPad UA)。**默认关**(FY_LINES 写了 mgtv 才开):
//            实测福盈给的是 4K 50 帧 H.264 约 20 Mbps,芒果 CDN 在国内,海外机房只拉得到 ~11 Mbps、本机 ~2 Mbps → 经中转播不动。
//   kz_fybl B站4K:福盈缓存的 DASH mpd(一路 4K 视频 + 一路音频,SegmentBase 按字节取);bilivideo 原始分片不回 CORS,
//            镜像回 CORS 但要 B 站 Referer(浏览器伪造不了)→ 同样经中转 worker,前端用 dash.js。没配中转就不出现。
//   服务器只拉目录 JSON、调解析接口、签中转地址,**一个字节媒体都不碰**。这几条线路都永不自动选(按次扣额度)。
//
//   环境变量:FY4K_PARSE_KEY(解析密钥)+ FY4K_CJ_KEY(采集密钥)两个都填才启用;FY4K_DISABLE=1 全关;
//   FY_LINES 只开哪几条(逗号分隔 qq,rrmj,mgtv,bilibili;默认 qq,rrmj,bilibili,芒果要写明才开);FY_RELAY_URL + FY_RELAY_SECRET 中转 worker(芒果 / B站要);
//   FY4K_DAILY 全站每天解析上限(默认 900,福盈套餐 1000)、FY4K_USER_DAILY 每人每天(默认 60)。密钥绝不进日志 / 响应。
const crypto = require('crypto');
const T = require('../kazumi/titlematch');

const DEFAULT_BASE = 'https://jx4k.fuyingapi.top';
const HOUR = 3600 * 1000;
const PARSE_TTL = 15 * 60 * 1000;      // 腾讯实测 21 分钟还能用、54 分钟已 403 → 缓存 15 分钟,同一集多人看只扣一次
const FRESH_GAP = 60 * 1000;           // 同一集 ?fresh=1 最多每分钟真重解析一次(防刷额度)
const RELAY_TTL = 6 * HOUR;            // 中转签名有效期(盖过一集的播放时长;上游地址本身过期了重解析会换新签名)

// ---------- 各平台:选集地址 ⇄ 令牌(服务器自己拼回官方地址,用户绝不能让我们拿额度去解析任意网址) ----------
const A = '[a-z0-9]{4,40}';
const PLAT = {
    qq: {
        key: 'kz_fy4k', name: '腾讯4K', type: 'hls', hls17: true, cnOnly: true,
        //   <cid>.<vid> = /x/cover/<cid>/<vid>.html · p.<vid> = /x/page/<vid>.html · <cid>._ = /x/cover/<cid>.html
        tokOf(u) {
            let m = new RegExp(`^https?://v\\.qq\\.com/x/cover/(${A})/(${A})\\.html(?:[?#].*)?$`, 'i').exec(u);
            if (m) return m[1] + '.' + m[2];
            m = new RegExp(`^https?://v\\.qq\\.com/x/page/(${A})\\.html(?:[?#].*)?$`, 'i').exec(u);
            if (m) return 'p.' + m[1];
            m = new RegExp(`^https?://v\\.qq\\.com/x/cover/(${A})\\.html(?:[?#].*)?$`, 'i').exec(u);
            if (m) return m[1] + '._';
            return null;
        },
        urlOf(t) {
            let m = new RegExp(`^p\\.(${A})$`, 'i').exec(t);
            if (m) return `https://v.qq.com/x/page/${m[1]}.html`;
            m = new RegExp(`^(${A})\\.(${A}|_)$`, 'i').exec(t);
            if (!m) return null;
            return m[2] === '_' ? `https://v.qq.com/x/cover/${m[1]}.html` : `https://v.qq.com/x/cover/${m[1]}/${m[2]}.html`;
        },
        okUrl: (u, ty) => /^https:\/\/[^/]*\.qq\.com\//i.test(u) && /m3u8/i.test(ty || 'm3u8'),
    },
    rrmj: {
        key: 'kz_fyrr', name: '人人视频', type: 'mp4', alias: ['renren'],
        tokOf(u) { const m = /^https?:\/\/m\.yichengwlkj\.com\/pc\/drama\/(\d{1,10})\?episodeNo=(\d{1,5})$/i.exec(u); return m ? m[1] + '-' + m[2] : null; },
        urlOf(t) { const m = /^(\d{1,10})-(\d{1,5})$/.exec(t); return m ? `https://m.yichengwlkj.com/pc/drama/${m[1]}?episodeNo=${m[2]}` : null; },
        okUrl: (u, ty) => /^https:\/\/[a-z0-9.-]+\//i.test(u) && /mp4/i.test(ty || ''),
    },
    mgtv: {
        key: 'kz_fymg', name: '芒果4K', type: 'hls', hls17: true, relay: true, optIn: true,
        tokOf(u) { const m = /^https?:\/\/www\.mgtv\.com\/b\/(\d{1,12})\/(\d{1,12})\.html(?:[?#].*)?$/i.exec(u); return m ? m[1] + '-' + m[2] : null; },
        urlOf(t) { const m = /^(\d{1,12})-(\d{1,12})$/.exec(t); return m ? `https://www.mgtv.com/b/${m[1]}/${m[2]}.html` : null; },
        okUrl: (u, ty) => /^https?:\/\/[a-z0-9.-]+\.mgtv\.com\//i.test(u) && /m3u8/i.test(ty || ''),
    },
    bilibili: {
        key: 'kz_fybl', name: 'B站4K', type: 'dash', relay: true,
        tokOf(u) {
            let m = /^https?:\/\/www\.bilibili\.com\/bangumi\/play\/ep(\d{1,12})(?:[?#].*)?$/i.exec(u);
            if (m) return 'ep' + m[1];
            m = /^https?:\/\/www\.bilibili\.com\/bangumi\/play\/ss(\d{1,12})(?:[?#].*)?$/i.exec(u);
            return m ? 'ss' + m[1] : null;
        },
        urlOf(t) {
            let m = /^ep(\d{1,12})$/.exec(t);
            if (m) return `https://www.bilibili.com/bangumi/play/ep${m[1]}`;
            m = /^ss(\d{1,12})$/.exec(t);
            return m ? `https://www.bilibili.com/bangumi/play/ss${m[1]}?theme=movie` : null;
        },
        okUrl: (u, ty) => /^https:\/\/(hc\.fuyingapi\.top|[a-z0-9.-]+\.bilivideo\.(com|cn))\//i.test(u) && /mpd/i.test(ty || ''),
    },
};
const BY_KEY = Object.create(null);
Object.keys(PLAT).forEach((p) => { PLAT[p].plat = p; BY_KEY[PLAT[p].key] = PLAT[p]; });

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
        lines: String(e.FY_LINES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
        relayUrl: String(e.FY_RELAY_URL || '').trim().replace(/\/+$/, ''),
        relaySecret: String(e.FY_RELAY_SECRET || '').trim(),
    };
}
function enabled(env) {
    if (envFlag('FY4K_DISABLE', env)) return false;
    const c = cfg(env);
    return !!(c.parseKey && c.cjKey && /^https:\/\//i.test(c.base));
}
function relayOn(c) { return /^https?:\/\//i.test(c.relayUrl) && c.relaySecret.length >= 16; }
function lineOn(p, env) {
    if (!p || !enabled(env)) return false;
    const c = cfg(env);
    if ((c.lines.length || p.optIn) && !c.lines.includes(p.plat)) return false;
    if (p.relay && !relayOn(c)) return false;
    return true;
}
function activeLines(env) { return Object.keys(PLAT).map((k) => PLAT[k]).filter((p) => lineOn(p, env)); }
function getSites(opts) {
    return activeLines(opts && opts.env).map((p) => ({ key: p.key, name: p.name, kazumi: true, fy: true, active: true, api: '' }));
}
function isFyKey(k) { return !!BY_KEY[k]; }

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
const parseCache = ttlCache(3000);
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

/** 某个平台那组选集:[{name, tok}];没有这组 / 一集都认不出返回 [] */
function platEpisodes(v, p) {
    const froms = String(v.vod_play_from || '').split('$$$').map((f) => f.trim().toLowerCase());
    const urls = String(v.vod_play_url || '').split('$$$');
    const names = [p.plat].concat(p.alias || []);
    let best = [];
    names.forEach((nm) => {
        const i = froms.indexOf(nm);
        if (i < 0) return;
        const out = [];
        String(urls[i] || '').split('#').forEach((seg, n) => {
            const k = seg.lastIndexOf('$');
            const name = (k >= 0 ? seg.slice(0, k) : '').replace(/[$#]/g, '').trim() || ('第' + (n + 1) + '集');
            const tok = p.tokOf(String(k >= 0 ? seg.slice(k + 1) : seg).trim());
            if (tok) out.push({ name, tok });
        });
        if (out.length > best.length) best = out;   // 人人视频有 rrmj / renren 两组同样的地址:取集数多的那组
    });
    return best;
}
function qqEpisodes(v) { return platEpisodes(v, PLAT.qq); }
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
        _kz: 1, _fy: 1, _gk: p.key, _season: p.season, _kind: p.kind,
    };
}
function toDetailItem(v, eps, p) {
    p = p || PLAT.qq;
    return {
        vod_id: String(v.vod_id), vod_name: String(v.vod_name || '').trim(), vod_pic: https(v.vod_pic),
        vod_content: decodeEntities(v.vod_content || v.vod_blurb || '').replace(/<[^>]+>/g, '').trim(),
        vod_remarks: String(v.vod_remarks || ''), vod_year: String(v.vod_year || ''), type_name: String(v.type_name || ''),
        vod_actor: String(v.vod_actor || ''), vod_director: String(v.vod_director || ''), vod_area: String(v.vod_area || ''),
        vod_play_from: p.name,
        // 相对地址(多域名部署下历史记录跨域同步也不失效),与 Kazumi 规则站同形
        vod_play_url: eps.map((e) => `${e.name}$/api/kz/ep/${p.key}/${e.tok}`).join('#'),
        _kz: 1, _fy: 1,
    };
}

// 一次采集查询供所有线路共用(各线路各自从同一批结果里挑自己那组)
async function searchRaw(kw) {
    const hit = searchCache.get(kw);
    if (hit) return hit;
    return dedupe('s|' + kw, async () => {
        const j = await cj({ ac: 'detail', wd: kw });
        const list = (j.list || []).filter((v) => v && v.vod_id != null && v.vod_name);
        list.forEach((v) => detailCache.set(String(v.vod_id), v, HOUR));   // 搜索结果本身就是详情,点开不用再打上游
        searchCache.set(kw, list, list.length ? HOUR : 10 * 60 * 1000);
        return list;
    });
}
async function searchLine(p, keyword, original) {
    if (!lineOn(p)) return { list: [] };
    const kw0 = String(keyword == null ? '' : keyword).trim();
    if (!kw0) return { list: [] };
    const core = T.coreKeyword(kw0) || kw0;
    const pick = (raw) => raw.filter((v) => platEpisodes(v, p).length).map(toSearchItem);
    let list = pick(await searchRaw(core));
    if (!list.length && original && String(original).trim()) {
        const o = T.coreKeyword(String(original).trim()) || '';
        if (o && o !== core) list = pick(await searchRaw(o));
    }
    return { list };
}
async function detailLine(p, vid, opts) {
    if (!lineOn(p)) throw upErr('line disabled');
    vid = String(vid == null ? '' : vid).trim();
    if (!/^\d{1,12}$/.test(vid)) throw upErr('bad vid');
    const fresh = !!(opts && opts.fresh);
    let v = fresh ? undefined : detailCache.get(vid);
    if (!v) {
        v = await dedupe('d|' + vid, async () => {
            const j = await cj({ ac: 'detail', ids: vid });
            const x = (j.list || []).find((y) => y && String(y.vod_id) === vid) || null;
            if (x) detailCache.set(vid, x, HOUR);
            return x;
        });
    }
    const eps = v ? platEpisodes(v, p) : [];
    if (!eps.length) return { list: [] };
    return { list: [toDetailItem(v, eps, p)] };
}
// kazumi 门面按站点键转过来
async function search(siteKey, keyword, original) {
    if (original === undefined && !BY_KEY[siteKey]) { original = keyword; keyword = siteKey; siteKey = PLAT.qq.key; }   // 旧签名 search(kw, original)
    return searchLine(BY_KEY[siteKey], keyword, original);
}
async function detail(siteKey, vid, opts) {
    if (!BY_KEY[siteKey]) { opts = vid; vid = siteKey; siteKey = PLAT.qq.key; }   // 旧签名 detail(vid, opts)
    return detailLine(BY_KEY[siteKey], vid, opts);
}

// 不打上游:福盈采集 / 解析接口都有白名单和额度,测速没意义也不该花额度。腾讯4K 由前端另探"本机在不在国内 + 能不能解 HEVC"
async function check(siteKey) { return { latency: lineOn(BY_KEY[siteKey] || PLAT.qq) ? 800 : 9999 }; }

// ---------- 中转签名(和 cloudflare-fy-relay.js 同一套:HMAC-SHA256(secret, `${url}|${exp}`) 的 base64url 前 32 位) ----------
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function relaySign(url, exp, secret) { return b64url(crypto.createHmac('sha256', secret).update(url + '|' + exp).digest()).slice(0, 32); }
function relayWrap(url, c, now) {
    const exp = Math.floor(((now || Date.now()) + RELAY_TTL) / 1000);
    return `${c.relayUrl}/?u=${b64url(url)}&e=${exp}&s=${relaySign(url, exp, c.relaySecret)}`;
}

// ---------- B站 mpd 新鲜度 ----------
// 福盈的 B站 mpd 按集缓存(hc.fuyingapi.top/bz/4KCache/<集的 md5>.mpd),里面 B 站分片地址带 deadline、2 小时过期,
//   过期了它还照样给 → 分片 403、整集放不了(2026-12-07 线上实锤:早上解析过的集,晚上再解析拿到的还是过期 69 分钟的)。
//   同一集地址后面带个参数再解析一次,它就会重新去 B 站取(同一个 mpd 文件被刷新,deadline 回到 +2 小时)。多扣一次额度。
//   另外有的集只给 42 秒的试看片段 → 当解析失败。mpd 只有几 KB,服务器拉一眼不算碰媒体。
const MPD_MIN_LEFT = 45 * 60;   // 分片地址至少还剩 45 分钟才用(一集看完 + 中途暂停)
const MPD_MIN_DUR = 90;         // 不到 90 秒 = 试看片段
async function mpdInfo(url) {
    try {
        const r = await fetch(String(url).replace(/^http:\/\//i, 'https://'), { signal: AbortSignal.timeout(8000) });
        if (!r || !(r.status >= 200 && r.status < 300)) return null;
        const x = await r.text();
        const ds = [...x.replace(/&amp;/g, '&').matchAll(/[?&]deadline=(\d{9,11})(?!\d)/g)].map((m) => +m[1]);
        const dm = /mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"/.exec(x);
        const dur = dm ? (+(dm[1] || 0)) * 3600 + (+(dm[2] || 0)) * 60 + parseFloat(dm[3] || 0) : null;
        return { left: ds.length ? Math.min(...ds) - Math.floor(Date.now() / 1000) : null, dur };
    } catch (e) { return null; }   // 看不了就照旧给,不因为这一步放不了
}
function mpdBad(i) { return !!i && ((i.left != null && i.left < MPD_MIN_LEFT) || (i.dur != null && i.dur < MPD_MIN_DUR)); }
// 换个写法的同一集地址(B 站自己的来源参数 + 10 分钟一档,10 分钟内重取的都落在同一个写法上)
function bustUrl(src) { return src + (src.includes('?') ? '&' : '?') + 'from_spmid=666.25.episode.0&t=' + Math.floor(Date.now() / 600000); }

// ---------- 解析(计费) ----------
let day = '', dayCount = 0;
const userCount = new Map();
function today() { return new Date(Date.now() + 8 * HOUR).toISOString().slice(0, 10); }   // 福盈按北京时间零点重置
function rollDay() { const d = today(); if (d !== day) { day = d; dayCount = 0; userCount.clear(); } }
const lastFresh = new Map();

async function parseTok(tok, userKey, fresh, siteKey) {
    const p = BY_KEY[siteKey || PLAT.qq.key];
    const c = cfg();
    const src = p && p.urlOf(String(tok || ''));
    if (!src) throw upErr('bad tok', 'EFY4KBAD');
    const ck = p.key + '|' + tok;
    const hit = parseCache.get(ck);
    let useCache = !!hit;
    if (hit && fresh) {
        const t = lastFresh.get(ck);
        if (!t || Date.now() - t >= FRESH_GAP) { useCache = false; lastFresh.set(ck, Date.now()); while (lastFresh.size > 2000) lastFresh.delete(lastFresh.keys().next().value); }
    }
    if (useCache) return hit;
    return dedupe('p|' + ck, async () => {
        const uk = userKey || '-';
        const call = async (u) => {
            rollDay();
            if (dayCount >= c.daily) throw upErr('daily quota used up', 'EFY4KQUOTA');
            const un = userCount.get(uk) || 0;
            if (un >= c.userDaily) throw upErr('user daily quota used up', 'EFY4KUSER');
            dayCount++; userCount.set(uk, un + 1);
            const jj = await getJson(c.base + '/api/?' + new URLSearchParams({ key: c.parseKey, url: u }).toString(), 25000);
            const uu = String(jj.url || '');
            if (Number(jj.code) !== 200 || !p.okUrl(uu, String(jj.type || ''))) {
                // 解析失败也算福盈的一次调用;只留泛化原因
                throw upErr('parse failed: ' + String(jj.msg || jj.code || '').slice(0, 40));
            }
            return { j: jj, url: uu };
        };
        let { j, url } = await call(src);
        // B站:福盈给的 mpd 是它按集缓存的,过期了也照样给 → 查一眼,不新鲜就让它重取(见 mpdInfo)
        if (p.plat === 'bilibili' && mpdBad(await mpdInfo(url))) {
            ({ j, url } = await call(bustUrl(src)));
            const again = await mpdInfo(url);
            if (mpdBad(again)) throw upErr(again.dur != null && again.dur < MPD_MIN_DUR ? 'preview only' : 'stale mpd');
        }
        if (p.relay) {
            if (!relayOn(c)) throw upErr('relay not configured');
            url = relayWrap(url.replace(/^http:\/\//i, 'https://'), c);
        }
        const r = {
            type: p.type, url, road: String(j.quality || p.name).slice(0, 40),
            expiresAt: Date.now() + PARSE_TTL,
            hls17: !!p.hls17, cnOnly: !!p.cnOnly,
        };
        parseCache.set(ck, r, PARSE_TTL);
        return r;
    });
}

function stats() { rollDay(); const c = cfg(); return { day, used: dayCount, daily: c.daily, users: userCount.size, lines: activeLines().map((p) => p.key) }; }

// 国内会员打开剧时自动选腾讯4K 之前问一句(GET /api/kz/fy/auto):今天全站、这个人用掉的解析次数都还没到七成才自动选,
//   剩下三成留给手点的。FY4K_NO_AUTO=1 整个关掉。只回 ok,不报具体次数
const AUTO_SHARE = 0.7;
function autoOk(userKey, env) {
    if (envFlag('FY4K_NO_AUTO', env) || !lineOn(PLAT.qq, env)) return false;
    rollDay();
    const c = cfg(env);
    return dayCount < c.daily * AUTO_SHARE && (userCount.get(userKey || '-') || 0) < c.userDaily * AUTO_SHARE;
}

// ---------- 路由 ----------
// 必须在 kazumi.registerRoutes 之前注册:这里精确匹配 /api/kz/ep/<福盈线路键>/:tok,其余 kz 站仍走 kazumi 的通配路由
// 海外会员看腾讯4K:经国内 SOCKS5 中转(lib/fy4k/cn-relay;站长后台「4K 中转」页设置,同时人数有上限)
let cnRelay = null;
function relayBusyMsg() { const n = cnRelay ? cnRelay.adminState().settings.maxUsers : 0; return '海外看腾讯4K 的人满了(同时最多 ' + n + ' 人)，正在换别的线路'; }
function registerRoutes(app, opts) {
    const allow = (opts && typeof opts.allow === 'function') ? opts.allow : () => false;
    const userKeyOf = (opts && typeof opts.userKey === 'function') ? opts.userKey : () => '';
    const adminAuthed = (opts && typeof opts.adminAuthed === 'function') ? opts.adminAuthed : () => false;
    try { cnRelay = require('./cn-relay').createCnRelay({ db: (opts && opts.db) || (() => null) }); }
    catch (e) { console.warn('[腾讯4K中转] 模块加载失败:', e.message); cnRelay = null; }
    // ok = 可以自动选腾讯4K(国内);relay = 海外的话现在能经中转看(开着、有空位或自己已经在看)
    app.get('/api/kz/fy/auto', (req, res) => {
        res.set('Cache-Control', 'no-store');
        let ok = false, relay = false;
        try {
            const member = !!allow(req), uk = userKeyOf(req) || '-';
            ok = member && autoOk(uk);
            relay = member && lineOn(PLAT.qq) && !!cnRelay && cnRelay.canOpen(uk);
        } catch (e) { ok = false; relay = false; }
        res.json({ ok, relay });
    });
    // 中转出来的清单 / 分片(会话号就是凭证:随机 128 位、只在解析那一刻发给这个会员)
    app.get('/api/kz/fy/cn/:id/index.m3u8', (req, res) => {
        if (!cnRelay || !/^[0-9a-f]{32}$/.test(req.params.id)) return res.status(404).json({ error: 'gone' });
        cnRelay.sendPlaylist(req.params.id, res);
    });
    app.get('/api/kz/fy/cn/:id/s/:file', (req, res) => {
        const m = /^(\d{1,5})\.ts$/.exec(String(req.params.file || ''));
        if (!cnRelay || !m || !/^[0-9a-f]{32}$/.test(req.params.id)) return res.status(404).json({ error: 'gone' });
        cnRelay.sendSeg(req.params.id, +m[1], req, res).catch((e) => {
            console.warn('[腾讯4K中转] 发分片出错:', e && e.message);
            if (!res.headersSent) res.status(502).json({ error: 'relay failed' }); else res.destroy();
        });
    });
    // 站长后台「4K 中转」页
    const adminGuard = (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!adminAuthed(req)) { res.status(403).json({ error: 'Forbidden' }); return false; }
        if (!cnRelay) { res.status(503).json({ error: '中转模块没加载' }); return false; }
        return true;
    };
    const adminView = (st) => Object.assign({ fyOn: lineOn(PLAT.qq) }, st);
    app.get('/api/admin/fy-relay', (req, res) => { if (adminGuard(req, res)) res.json(adminView(cnRelay.adminState())); });
    app.post('/api/admin/fy-relay/settings', (req, res) => {
        if (!adminGuard(req, res)) return;
        try { res.json(adminView(cnRelay.saveSettings(req.body || {}))); }
        catch (e) { res.status(e.status || 500).json({ error: e.message }); }
    });
    app.post('/api/admin/fy-relay/test', async (req, res) => {
        if (!adminGuard(req, res)) return;
        try { res.json(adminView(await cnRelay.test())); }
        catch (e) { res.status(500).json({ error: e.message }); }
    });
    Object.keys(PLAT).forEach((pk) => {
        const p = PLAT[pk];
        app.get('/api/kz/ep/' + p.key + '/:tok', async (req, res) => {
            res.set('Cache-Control', 'no-store');
            if (!lineOn(p)) return res.status(404).json({ error: 'line disabled' });
            const tok = String(req.params.tok || '');
            if (!p.urlOf(tok)) return res.status(404).json({ error: 'bad tok' });
            // DASH 线路要新前端(旧缓存页面只认 hls / mp4,会把 dash 结果当没解析出来反复重试)
            if (p.type === 'dash' && req.query.fyv !== '2') return res.status(409).json({ error: 'need newer page' });
            let ok = false;
            try { ok = !!allow(req); } catch (e) { ok = false; }
            if (!ok) return res.status(403).json({ error: 'need login', needLogin: true });
            // ?via=cn:人在海外(页面探到腾讯 CDN 回 418)→ 经国内中转;先看有没有空位,满了不花解析额度
            const viaCn = p.plat === 'qq' && req.query.via === 'cn';
            const uk = userKeyOf(req) || '-';
            if (viaCn) {
                if (!cnRelay || !cnRelay.on()) return res.status(409).json({ error: '海外看腾讯4K 的中转没开', noRelay: 1 });
                if (!cnRelay.canOpen(uk)) return res.status(503).json({ error: relayBusyMsg(), busy: 1 });
            }
            try {
                const r = await parseTok(tok, userKeyOf(req), req.query.fresh === '1', p.key);
                // fy4k:1 留给已上线的旧页面(它认这个标记走 hls.js 1.7、不套去广告 worker);新页面看 fy / hls17
                const out = { type: r.type, url: r.url, road: r.road, expiresAt: r.expiresAt, fy: 1, hls17: r.hls17 ? 1 : 0, cnOnly: r.cnOnly ? 1 : 0, fy4k: r.hls17 ? 1 : 0 };
                if (viaCn) {
                    try {
                        const id = await cnRelay.open({ url: r.url, uk, reparse: async () => (await parseTok(tok, uk, true, p.key)).url });
                        Object.assign(out, { url: '/api/kz/fy/cn/' + id + '/index.m3u8', relay: 1, cnOnly: 0, expiresAt: Date.now() + 4 * HOUR });
                    } catch (e) {
                        if (e && e.code === 'EBUSY') return res.status(503).json({ error: relayBusyMsg(), busy: 1 });
                        console.warn('[腾讯4K中转] 开不了:', (e && e.message) || e);
                        return res.status(502).json({ error: '海外中转暂时拉不到腾讯，正在换别的线路', relayFail: 1 });
                    }
                }
                res.json(out);
            } catch (e) {
                const code = e && e.code;
                if (code === 'EFY4KQUOTA' || code === 'EFY4KUSER') return res.status(429).json({ error: code === 'EFY4KUSER' ? '今天 4K 线路看得太多了，明天再来' : '4K 线路今天的解析次数用完了', quota: 1 });
                console.warn('[福盈4K] ' + p.name + ' 解析失败:', (e && e.message) || e);
                res.status(502).json({ error: 'upstream resolve failed' });
            }
        });
    });
}

const SITE_KEY = PLAT.qq.key;
module.exports = {
    SITE_KEY, PLAT, getSites, isFyKey, isFy4kKey: isFyKey, enabled, search, detail, check, registerRoutes, stats,
    _internal: {
        tokOfQqUrl: (u) => PLAT.qq.tokOf(String(u || '').trim()), urlOfTok: (t) => PLAT.qq.urlOf(String(t || '')), validTok: (t) => !!PLAT.qq.urlOf(String(t || '')),
        qqEpisodes, platEpisodes, toSearchItem, toDetailItem, parseTok, cfg, relaySign, relayWrap, lineOn, autoOk,
        caches: { searchCache, detailCache, parseCache },
        resetQuota() { day = ''; dayCount = 0; userCount.clear(); lastFresh.clear(); parseCache.clear(); },
    },
};
