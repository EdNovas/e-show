'use strict';
// 🗨️ 弹幕按片段对齐,服务器这一半(前端那一半见 index.html <dg-dm-cut-core>;只有 server.js 用,Vercel 上没有)。
//   弹幕按平台的时间走,平台和资源站的剪辑却常不是同一个:爱奇艺的《生活大爆炸》是删减版,资源站多是完整版 ——
//   开头弹幕快 2 秒,后面每删一段再多快几秒,第 1 季第 1 集到结尾快 26 秒,一个固定的偏移修不了。
//   前端拿「和平台一样长的那条线路」当参考,边看边对声音。这里只管两样:
//   ① 平台这一集的官方时长(前端靠它认哪条线路和平台是同一个剪辑),再给一集相邻的,让前端多核一次,免得碰巧一样长;
//   ② 量好的结果存一份(哪一集的弹幕 + 线路总长),后面看同一个剪辑的人直接用,不用再量;
//   ③ 平台自己标的片头到几秒结束(这一集和前后各一集):所有线路都录进了片头后面的冠名广告(《小城良方》每集 30~42 秒)、
//      没有哪条线路和平台一样长时,前端靠它知道广告插在哪。
//   服务器自己不碰视频。目前只会查爱奇艺的单集。
//
// createDmCut({ get(url) → Promise<JSON>, kv: { get(key), set(key, value, 秒) }, log?, now? })
//   → { official(url), openings(url), known(key), note(key, info), setEps(key, eps), read(key, len), save(key, { len, ref, pts, bad, ad } | { len, none: 1 | 2 }, show), noRef(rec, len), hint(show) }
const WIN = 16;              // 和前端 DM_CUT.WIN 一致:一处量 16 秒
const LEN_TOL = 0.7;         // 总长差这么多秒以内 = 同一个剪辑(同一份片子换 CDN / 换码率差零点几秒)
const MAX_PTS = 60, MAX_CUTS = 12, MAX_H = 900;
const DAY = 86400;           // 秒
const TTL = 180 * DAY, TTL_NONE = 6 * 3600, NOREF_MS = DAY * 1000;

const r1 = (v) => Math.round(Number(v) * 10) / 10;
function iqiyiVid(url) {
    const m = /^https?:\/\/(?:www\.|m\.)?iqiyi\.com\/v_([a-z0-9]{4,40})\.html(?:\?|$)/i.exec(String(url || ''));
    return m ? m[1].toLowerCase() : '';
}
// "19:21" / "1:02:03" / 1161 → 秒
function toSec(v) {
    if (typeof v === 'number') return v > 0 ? Math.round(v) : 0;
    const p = String(v || '').trim().split(':').map(Number);
    return p.length && p.length <= 3 && p.every(Number.isFinite) ? p.reduce((a, x) => a * 60 + x, 0) : 0;
}

// 前端交上来的结果:[[线路时间, 偏移]…]。时间要落在线路里、换算出来要落在平台这一集里,平台时间不能倒着走
function cleanPts(raw, len, dur) {
    if (!Array.isArray(raw) || !raw.length || raw.length > MAX_PTS) return null;
    const out = [];
    for (const p of raw) {
        if (!Array.isArray(p)) return null;
        const x = r1(p[0]), h = r1(p[1]);
        if (!(x >= 0 && x + WIN <= len + 1) || !(Math.abs(h) <= MAX_H)) return null;
        if (x + h < -1 || x + h + WIN > dur + 3) return null;
        out.push([x, h]);
    }
    out.sort((a, b) => a[0] - b[0]);
    return ordered(out) ? out : null;
}
const ordered = (pts) => pts.every((p, i) => !i || p[0] + p[1] >= pts[i - 1][0] + pts[i - 1][1] - 0.5);
// 先来的留着,只补没量过的地方;合起来对不上(时间倒着走)就还用原来的
function mergePts(old, add) {
    const out = old.slice();
    for (const p of add) if (!out.some(q => Math.abs(q[0] - p[0]) < WIN / 2)) out.push(p);
    out.sort((a, b) => a[0] - b[0]);
    return out.length <= MAX_PTS && ordered(out) ? out : old;
}

// 量不出来的位置(没声音、音乐太平):一起存着,后面的人不用再试
function cleanBad(raw, len, had) {
    const out = (had || []).slice();
    for (const v of Array.isArray(raw) ? raw.slice(0, MAX_PTS) : []) { const x = r1(v); if (x >= 0 && x <= len && out.length < MAX_PTS && !out.some(y => Math.abs(y - x) < 2)) out.push(x); }
    return out;
}

function createDmCut(o) {
    const now = o.now || (() => Date.now()), log = o.log || (() => { });
    const get = (u) => o.get(u).catch(() => o.get(u));      // 爱奇艺接口偶尔连不上,再试一次
    const albums = new Map();      // 爱奇艺专辑 id → { eps: Map(vid → { dur, order }), exp };一部剧拉一次,各集共用
    const flying = new Map();      // vid → 正在查的 Promise
    const hints = new Map();       // 剧 → 上次好用的参考线路
    const skips = new Map();       // 爱奇艺视频号 → { op, exp }:它自己的片头到几秒结束,0 = 没标

    const inAlbum = (vid) => { for (const a of albums.values()) if (a.exp > now() && a.eps.has(vid)) return a; return null; };
    const pick = (a, vid) => {
        const me = a.eps.get(vid);
        let alt = null;
        for (const e of a.eps.values()) if (e.order > 0 && (e.order === me.order + 1 || (!alt && e.order === me.order - 1))) alt = { n: e.order, dur: e.dur };
        return { dur: me.dur, n: me.order || 0, alt };
    };
    async function lookup(vid) {
        const d = await get(`https://pcw-api.iq.com/api/decode/${vid}?platformId=3&modeCode=intl&langCode=sg`);
        const tv = String((d && d.data) || '');
        if (!/^\d{4,20}$/.test(tv)) return null;
        const b = ((await get(`https://pcw-api.iqiyi.com/video/video/baseinfo/${tv}`)) || {}).data;
        if (!b || !(b.durationSec > 0)) return null;
        const own = { dur: Math.round(b.durationSec), n: 0, alt: null };
        if (!b.albumId || String(b.albumId) === tv) return own;     // 电影
        try {
            const l = ((await get(`https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=${b.albumId}&page=1&size=300`)) || {}).data;
            const eps = new Map();
            for (const e of (l && l.epsodelist) || []) {
                const v = iqiyiVid(e && e.playUrl), dur = toSec(e && e.duration);
                if (v && dur && !(e.contentType != null && Number(e.contentType) !== 1)) eps.set(v, { dur, order: Number(e.order) || 0, tv: String(e.tvId || '') });
            }
            if (!eps.has(vid)) return own;
            if (albums.size >= 100) albums.delete(albums.keys().next().value);
            const a = { eps, exp: now() + DAY * 1000 };
            albums.set(String(b.albumId), a);
            return pick(a, vid);
        } catch (e) { return own; }
    }
    // 这一集的官方时长:{ dur, n, alt: { n, dur } | null };不是爱奇艺单集 / 查不到 → null;网络出错会抛
    async function official(url) {
        const vid = iqiyiVid(url);
        if (!vid) return null;
        const a = inAlbum(vid);
        if (a) return pick(a, vid);
        let p = flying.get(vid);
        if (!p) { p = lookup(vid).finally(() => flying.delete(vid)); flying.set(vid, p); }
        return p;
    }

    async function opening(tv) {
        if (!/^\d{4,20}$/.test(tv)) return 0;
        const c = skips.get(tv);
        if (c && c.exp > now()) return c.op;
        const b = ((await get(`https://pcw-api.iqiyi.com/video/video/baseinfo/${tv}`)) || {}).data, op = b && b.startTime > 0 && b.startTime < 1500 ? Math.round(b.startTime) : 0;
        if (skips.size >= 2000) skips.delete(skips.keys().next().value);
        skips.set(tv, { op, exp: now() + DAY * 1000 });
        return op;
    }
    // 这一集和前后各一集的片头结束点:[{ n, dur, op }],op: 0 = 没有片头 / 平台没标;不是剧集 → []
    async function openings(url) {
        const vid = iqiyiVid(url);
        if (!vid || !(await official(url))) return [];
        const a = inAlbum(vid), me = a && a.eps.get(vid);
        if (!me || !me.order) return [];
        return Promise.all([...a.eps.values()].filter(e => e.order > 0 && Math.abs(e.order - me.order) <= 1).map(async e => ({ n: e.order, dur: e.dur, op: await opening(e.tv) })));
    }

    // 存法:一集弹幕一条 { dur, n, alt, eps, cuts: [{ len, ref, pts, bad, ad, at }], none, mute };dur: 0 = 查过,没有;
    //   eps 见 openings;ad = 这份结果是「片头后面录进了广告」,两处就是全部,不用再量;
    //   none = 有人找遍了同集线路,没有和平台一样长的;mute = [[总长, 时刻]…] 这个剪辑怎么都对不上(别的配音 / 广告不在片头后面)。都只记一天
    const known = (key) => o.kv.get(key) || null;
    function note(key, info) {
        const old = known(key);
        const rec = info && info.dur > 0 ? { dur: info.dur, n: info.n || 0, alt: info.alt || null, cuts: (old && old.dur === info.dur && old.cuts) || [] } : { dur: 0 };
        o.kv.set(key, rec, rec.dur ? TTL : TTL_NONE);
        return rec;
    }
    function setEps(key, eps) {
        const rec = known(key);
        if (!rec || !rec.dur) return null;
        rec.eps = eps;
        o.kv.set(key, rec, TTL);
        return rec;
    }
    const nearest = (rec, len) => ((rec && rec.cuts) || []).filter(c => Math.abs(c.len - len) <= LEN_TOL).sort((a, b) => Math.abs(a.len - len) - Math.abs(b.len - len))[0] || null;
    const read = (key, len) => nearest(known(key), len);
    function save(key, b, show) {
        const rec = known(key), len = r1(b && b.len);
        if (!rec || !rec.dur) return { error: 'unknown episode' };
        if (!(len >= 180 && len <= 6 * 3600)) return { error: 'bad len' };
        if (b.none === 1 || b.none === 2) {
            if (b.none === 1) rec.none = now();
            else rec.mute = (rec.mute || []).filter(m => now() - m[1] < NOREF_MS && Math.abs(m[0] - len) > LEN_TOL).slice(-MAX_CUTS).concat([[len, now()]]);
            o.kv.set(key, rec, TTL);
            return { ok: true, n: 0 };
        }
        const pts = cleanPts(b.pts, len, rec.dur);
        if (!pts) return { error: 'bad points' };
        const ref = /^[\w-]{1,40}$/.test(String(b.ref || '')) ? String(b.ref) : '';
        const had = nearest(rec, len), ad = b.ad === 1;
        if (ad && pts.length !== 2) return { error: 'bad points' };
        if (had && ad) return { ok: true, n: had.pts.length };           // 已经有结果了,对着参考线路量的比它准
        if (had && had.ad) { had.pts = pts; had.bad = cleanBad(b.bad, len); had.ref = ref; had.at = now(); delete had.ad; }
        else if (had) { had.pts = mergePts(had.pts, pts); had.bad = cleanBad(b.bad, len, had.bad); had.at = now(); if (ref) had.ref = ref; }
        else {
            rec.cuts.push(Object.assign({ len, ref, pts, bad: cleanBad(b.bad, len), at: now() }, ad ? { ad: 1 } : null));
            if (rec.cuts.length > MAX_CUTS) rec.cuts.sort((x, y) => y.at - x.at).length = MAX_CUTS;
            log(`新的一份 ${key}:线路 ${len} 秒,平台 ${rec.dur} 秒,${ad ? '片头后面录进了广告' : '参考 ' + (ref || '?')}`);
        }
        o.kv.set(key, rec, TTL);
        if (ref && show) { if (hints.size >= 500) hints.delete(hints.keys().next().value); hints.set(show, ref); }
        return { ok: true, n: (had || rec.cuts[rec.cuts.length - 1]).pts.length };
    }
    // 0 = 没人试过;1 = 没有和平台一样长的线路(还可以看看是不是录进了广告);2 = 这个剪辑怎么都对不上
    const noRef = (rec, len) => (!rec ? 0 : (rec.mute || []).some(m => Math.abs(m[0] - len) <= LEN_TOL && now() - m[1] < NOREF_MS) ? 2 : rec.none && now() - rec.none < NOREF_MS ? 1 : 0);
    return { official, openings, known, note, setEps, read, save, noRef, hint: (show) => hints.get(show) || '' };
}

module.exports = { createDmCut, _internal: { iqiyiVid, toSec, cleanPts, mergePts, WIN, LEN_TOL } };
