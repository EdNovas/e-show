'use strict';
// 🗨️ 福盈弹幕(jx4k.fuyingapi.top/api/dm/?key=&url=<官方视频页>):按视频地址直接给这一集的弹幕,按次扣弹幕套餐。
//   只换 /api/danmaku 里"按地址取弹幕"这一步 —— 认哪部剧、哪一集还是 danmu_api 的搜索 + 本站规则,拿到地址后先问福盈,
//   取不到(没配 / 平台不支持 / 出错 / 今天的次数用完)再照旧问 danmu_api。
//   实测(2026-12-07,同一集对比):腾讯 5.4 万条 1.5 秒(danmu_api 4.2 万 3.9 秒)、优酷 8.6 千条 1 秒(danmu_api 1.66 万 28 秒)、
//   B站 3601 条(danmu_api 取不到)、芒果 / 爱奇艺 0.2~0.3 秒。
//   环境变量:FY4K_DM_KEY(弹幕密钥,和解析 / 采集不是同一把);FY4K_DM_DAILY 每天最多问几次(默认 3000,北京时间零点清零);
//   FY4K_DISABLE=1 或 FY4K_DM_DISABLE=1 关掉。密钥绝不进日志 / 响应。
const DEFAULT_BASE = 'https://jx4k.fuyingapi.top';
const HOUR = 3600 * 1000;

function envFlag(name, env) {
    const e = env || process.env;
    const v = String(e[name] == null ? '' : e[name]).trim().toLowerCase();
    return v !== '' && v !== '0' && v !== 'false' && v !== 'no' && v !== 'off';
}
function cfg(env) {
    const e = env || process.env;
    const n = parseInt(e.FY4K_DM_DAILY, 10);
    return {
        key: String(e.FY4K_DM_KEY || '').trim(),
        base: String(e.FY4K_BASE || DEFAULT_BASE).trim().replace(/\/+$/, ''),
        daily: Number.isFinite(n) && n >= 0 ? n : 3000,
    };
}
function enabled(env) {
    if (envFlag('FY4K_DISABLE', env) || envFlag('FY4K_DM_DISABLE', env)) return false;
    const c = cfg(env);
    return !!(c.key && /^https:\/\//i.test(c.base));
}

// 只认这几家的单集页,统一成一个写法(去掉 360 / 来源参数):同一集不管从哪个候选来都是同一个键
function normUrl(u) {
    let x;
    try { x = new URL(String(u || '').trim()); } catch (e) { return ''; }
    if (!/^https?:$/.test(x.protocol)) return '';
    const h = x.hostname.toLowerCase(), path = x.pathname;
    let m;
    if (h === 'v.qq.com') {
        if ((m = /^\/x\/cover\/([a-z0-9]{4,40})\/([a-z0-9]{4,40})\.html$/i.exec(path))) return `https://v.qq.com/x/cover/${m[1]}/${m[2]}.html`;
        if ((m = /^\/x\/page\/([a-z0-9]{4,40})\.html$/i.exec(path))) return `https://v.qq.com/x/page/${m[1]}.html`;
        return '';
    }
    if (h === 'v.youku.com') {
        if ((m = /^\/v_show\/id_([A-Za-z0-9=]{6,40})\.html$/.exec(path))) return `https://v.youku.com/v_show/id_${m[1]}.html`;
        const vid = x.searchParams.get('vid');
        if (path === '/video' && vid && /^[A-Za-z0-9=]{6,40}$/.test(vid)) return `https://v.youku.com/v_show/id_${vid}.html`;
        return '';
    }
    if (h === 'www.mgtv.com' && (m = /^\/b\/(\d{1,12})\/(\d{1,12})\.html$/.exec(path))) return `https://www.mgtv.com/b/${m[1]}/${m[2]}.html`;
    if (h === 'www.iqiyi.com' && (m = /^\/v_([a-z0-9]{4,40})\.html$/i.exec(path))) return `http://www.iqiyi.com/v_${m[1]}.html`;
    if (h === 'www.bilibili.com') {
        if ((m = /^\/bangumi\/play\/(ep|ss)(\d{1,12})\/?$/.exec(path))) return `https://www.bilibili.com/bangumi/play/${m[1]}${m[2]}`;
        if ((m = /^\/video\/(BV[0-9A-Za-z]{10})\/?$/.exec(path))) return `https://www.bilibili.com/video/${m[1]}` + (/^\d{1,4}$/.test(x.searchParams.get('p') || '') ? '?p=' + x.searchParams.get('p') : '');
        return '';
    }
    return '';
}

function decodeEntities(s) {
    return String(s || '')
        .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => { const c = parseInt(h, 16); return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ''; })
        .replace(/&#(\d{1,7});/g, (_, d) => { const c = parseInt(d, 10); return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ''; })
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}
const TYPE = { right: 0, scroll: 0, top: 1, bottom: 2 };
// 福盈: [秒, 'right'|'top'|'bottom', '#RRGGBB', 用户, 文本] → DPlayer: [秒, 0滚/1顶/2底, 颜色整数, 作者, 文本]
//   开头那条"有 N 条弹幕正在赶来 / 列队来袭"是福盈自己加的,去掉;作者不显示,统一空串(和 danmu_api 那边一样)
function toDplayer(list) {
    const out = [];
    for (const it of (Array.isArray(list) ? list : [])) {
        if (!Array.isArray(it) || it.length < 5) continue;
        const t = Number(it[0]);
        if (!Number.isFinite(t) || t < 0) continue;
        const text = decodeEntities(it[4]).trim();
        if (!text) continue;
        if (t < 2 && /^有\s*\d+\s*条弹幕/.test(text) && /赶来|来袭/.test(text)) continue;
        const ty = typeof it[1] === 'number' ? (it[1] === 1 || it[1] === 2 ? it[1] : 0) : (TYPE[String(it[1] || '').toLowerCase()] || 0);
        let color = 16777215;
        if (typeof it[2] === 'number' && it[2] >= 0) color = it[2] & 0xffffff;
        else { const m = /^#?([0-9a-f]{6})$/i.exec(String(it[2] || '')); if (m) color = parseInt(m[1], 16); }
        out.push([t, ty, color, '', text.slice(0, 200)]);
    }
    return out;
}

// 次数:北京时间每天清零
let day = '', used = 0, fails = 0;
function today() { return new Date(Date.now() + 8 * HOUR).toISOString().slice(0, 10); }
function rollDay() { const d = today(); if (d !== day) { day = d; used = 0; fails = 0; } }

// 同一集同时只问一次(弹幕赛跑里几个 danmu_api 实例拿到的是同一个地址),结果只留 2 分钟、最多 20 集(几万条一集,不多存;
//   长存是 /api/danmaku 自己的 danmakuStore 的事)
const inflight = new Map();
const recent = new Map();
const RECENT_TTL = 2 * 60 * 1000, RECENT_MAX = 20;

// 返回 DPlayer 格式数组;取不到返回 null(调用方退回 danmu_api)。不抛错
async function fetchDm(url, timeoutMs) {
    if (!enabled()) return null;
    const u = normUrl(url);
    if (!u) return null;
    const r0 = recent.get(u);
    if (r0 && r0.exp > Date.now()) return r0.v;
    if (inflight.has(u)) return inflight.get(u);
    const c = cfg();
    rollDay();
    if (used >= c.daily) return null;
    used++;
    const p = (async () => {
        const t0 = Date.now();
        try {
            const r = await fetch(c.base + '/api/dm/?' + new URLSearchParams({ key: c.key, url: u }).toString(), {
                signal: AbortSignal.timeout(Math.max(3000, Math.min(timeoutMs || 15000, 20000))), headers: { Accept: 'application/json' },
            });
            const j = await r.json().catch(() => null);
            if (!j || Number(j.code) !== 23 || !Array.isArray(j.danmuku)) {
                fails++;
                // 只记泛化原因(上游地址里有密钥)
                console.warn(`[福盈弹幕] ${u} 没取到: code ${j ? String(j.code).slice(0, 8) : 'HTTP' + r.status} ${j && j.msg ? String(j.msg).slice(0, 30) : ''} (${Date.now() - t0}ms)`);
                return null;
            }
            const d = toDplayer(j.danmuku);
            console.log(`[福盈弹幕] ${u} → ${d.length} 条 (${Date.now() - t0}ms,今天第 ${used} 次)`);
            if (!d.length) return null;   // 空的让 danmu_api 再看一眼
            recent.set(u, { v: d, exp: Date.now() + RECENT_TTL });
            while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value);
            return d;
        } catch (e) {
            fails++;
            console.warn(`[福盈弹幕] ${u} 失败: ${e && e.name === 'TimeoutError' ? '超时' : '连不上'} (${Date.now() - t0}ms)`);
            return null;
        } finally { inflight.delete(u); }
    })();
    inflight.set(u, p);
    return p;
}
function stats() { rollDay(); return { day, used, fails, daily: cfg().daily, on: enabled() }; }

// 福盈有时只给一集开头几分钟的弹幕(2026-12-08 线上实测:腾讯一集 24 条只到 3.9 分钟,danmu_api 同一地址 3.3 万条到 77 分钟;
//   另一集 40 条到 9 分钟 vs 3542 条到 34 分钟;爱奇艺 81 条 vs 502 条)→ 用户看着看着弹幕就没了。
//   条数少于 FY4K_DM_TRUST(默认 3000)的不直接用:调用方再问 danmu_api,两份取条数多的(danmu_api 失败就先用福盈这份)。
//   够多的照旧直接用(腾讯 / 优酷热门一集几万条,省下 danmu_api 现抓的十几二十秒)
function thin(list) {
    const n = parseInt(process.env.FY4K_DM_TRUST, 10);
    return Array.isArray(list) && list.length < (Number.isFinite(n) && n >= 0 ? n : 3000);
}

module.exports = {
    enabled, fetch: fetchDm, stats, thin,
    _internal: { normUrl, toDplayer, decodeEntities, cfg, reset() { day = ''; used = 0; fails = 0; inflight.clear(); recent.clear(); } },
};
