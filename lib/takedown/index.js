'use strict';
// 🚫 按版权方要求下架的片子:搜不到、详情打不开、/?play=片名 回 410(server.js / api/index.js 共用)。
// 站长后台「增长 → 下架(版权投诉)」只管给搜索引擎看的落地页(/movie/123),管不到搜索和播放,所以另有这一份。
//
// 名单在 list.json,一部一条。以后再有要下架的:加一条,重启就生效(写坏了启动时直接报错,不会悄悄不挡)。
//   names  资源站上的片名。去掉标点空格、画质 / 语言 / 年份尾巴以后【正好】是它才算:「墨」挡《墨》《墨2026》,不碰《墨攻》《墨雨云间》
//   aka    重名多的别名(Ink 还有一部 2009 年的):知道年份、而且年份对得上才算
//   years  年份(资源站常差一年,前后各多写一年)。条目带着别的年份 = 同名的另一部,不挡
//   tmdb   movie/123 或 tv/123:启动时顺便交给 lib/seo 的下架表,落地页也回 410、站点地图里拿掉
//
// hit(片名, 年份)  → 名单里的那一条 / null
// items(list)      → 去掉下架的(看 vod_name / vod_year)
// play(?play= 的值) → 这个播放页是不是下架的
// syncSeo(seo)     → 带 tmdb 的交给 lib/seo
const LIST = require('./list.json');

const norm = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}\p{Cf}]+/gu, '').slice(0, 120);
const yearOf = (v) => { const m = /(?:19|20)\d\d/.exec(String(v == null ? '' : v)); return m ? Number(m[0]) : 0; };
const TAIL = /[\s(（[【._-]*((?:19|20)\d\d|4k|8k|2160p|1080p|720p|hd|bd|蓝光|超清|高清|抢先版|正式版|未删减版?|完整版|加长版|(?:国语|粤语|英语|原声|中字|双语)版?)[)）\]】\s]*$/i;
// 「墨 2026 4K」→ { nk: '墨', year: 2026 }
function bare(name) {
    let s = String(name == null ? '' : name).normalize('NFKC').replace(/\p{Cf}+/gu, '').trim().slice(0, 120), year = 0;
    for (let i = 0; i < 5; i++) {
        const m = TAIL.exec(s);
        if (!m || !norm(s.slice(0, m.index))) break;   // 整个片名就是「2012」「高清」:不切
        year = year || yearOf(m[1]);
        s = s.slice(0, m.index);
    }
    return { nk: norm(s), year };
}

function createTakedown(list) {
    const rows = list.map((e, i) => {
        if (!e || !Array.isArray(e.names) || !e.names.length || !Array.isArray(e.years) || !e.years.every(Number.isInteger)) throw new Error(`lib/takedown/list.json 第 ${i + 1} 条写得不对:要有 names 和 years`);
        if (e.tmdb && !/^(?:movie|tv)\/\d+$/.test(e.tmdb)) throw new Error(`lib/takedown/list.json 第 ${i + 1} 条的 tmdb 要写成 movie/123 或 tv/123`);
        return { e, names: new Set(e.names.map(norm)), aka: new Set((e.aka || []).map(norm)) };
    });
    function hit(name, year) {
        const b = bare(name);
        if (!b.nk) return null;
        const ys = [yearOf(year), b.year].filter(Boolean);
        for (const r of rows) {
            const named = r.names.has(b.nk);
            if (!named && !r.aka.has(b.nk)) continue;
            if (ys.length ? ys.some((y) => r.e.years.includes(y)) : named) return r.e;
        }
        return null;
    }
    const items = (l) => (Array.isArray(l) && l.some((it) => it && hit(it.vod_name, it.vod_year)) ? l.filter((it) => !(it && hit(it.vod_name, it.vod_year))) : l);
    const play = (v) => { const s = Array.isArray(v) ? v[0] : v; return typeof s === 'string' && !!hit(s.slice(0, 200)); };
    function syncSeo(seo) {
        if (!seo || typeof seo.block !== 'function' || typeof seo.blocked !== 'function') return 0;
        const has = new Set(seo.blocked().map((x) => x.type + '/' + x.id));
        const todo = rows.filter((r) => r.e.tmdb && !has.has(r.e.tmdb));
        for (const { e } of todo) { const [type, id] = e.tmdb.split('/'); seo.block({ type, id: Number(id), reason: e.reason || '' }); }
        return todo.length;
    }
    return { hit, items, play, syncSeo };
}

const PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>这部片子已下架</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:light-dark(#fff,#181818);color:light-dark(#1f1f1f,#ececec)}
main{padding:24px;text-align:center}
h1{font-size:24px;line-height:32px;margin:0 0 12px}
p{margin:0 0 24px}
a{color:inherit}
</style>
</head>
<body>
<main>
<h1>这部片子已下架</h1>
<p>按版权方的要求，本站不再提供这部片子。</p>
<a href="/">回到首页</a>
</main>
</body>
</html>
`;
// 下架的播放页:410(永久拿掉了),不让任何缓存留着
const sendGone = (res) => res.status(410).set('Cache-Control', 'no-store').type('html').send(PAGE);
const GONE = { error: '这部片子已按版权方要求下架', gone: true, list: [] };   // 详情接口回的

module.exports = { ...createTakedown(LIST), createTakedown, sendGone, GONE };
