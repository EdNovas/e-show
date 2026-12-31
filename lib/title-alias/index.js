'use strict';
// 🏷️ 又名库:把资源站详情里自带的「又名」(vod_sub)收进本地片库,搜索时按别名也找得到。
//   同一部剧各处叫法不一样(首页 TMDB 叫《亲爱的占卜师》,资源站叫《我的魔法预言》),资源站的搜索只比片名 → 按首页的名字搜什么都没有。
//   又名只有详情接口(ac=detail)才给,所以挑几个又名写得最全的站,把它们的列表翻一遍存下来;查找在 lib/title-fix 的线程里做。
//
// createTitleAlias({ dbFile, sites, prepare?, httpGet, enabled?, log?, now?, onUpdate?, opts? })
//   dbFile   和片名索引同一个库(title-index.db):表 ta_alias(站 / id / 片名 / 又名原文)、ta_state(进度)
//   sites    () → [{ key, name, api }]  只给 maccms 站
//   httpGet  async (url, timeoutMs) → 响应体(字符串或对象)。只直连
//   onUpdate () => {}   新收的又名攒够一批(或一个站翻完)时叫一下,让查找线程重读
// → { start(), stop(), tick(), status() }
//
// 规则:
//   · 挑站(sitesMax = 3 个):先用 PREFER 里的 —— 2026-12 拿 10 天真实搜索词比过:资源站里搜不到的 726 个词,非凡 + 魔都 + 如意的又名
//     (加上纠错和找相近的)能救 215 个,再加暴风、电影天堂各多救 1 个。如意收的叫法最多(《亲爱的占卜师》只有它写全)。站点表里没有它们时才自己挑:每个站抽 2 页(第 2 页和正中间那页,每页要 100 部)看有中文又名的占多少,按「占比 × 总数」取多的,
//     一页给不到 50 部的不要(要翻六七千次),总数一模一样的是同一家的镜像只留一个。选中的站一直用到它从站点表里消失;ALIAS_SITES 可以指定。
//   · 全量:ac=detail&pagesize=100&pg=1→N 翻一遍(一个站约 1000 页、传输 60~130 MB,三个站约 1 小时),断点存 full_pg;之后每 6 小时用 h= 收新片(翻到哪记在内存里,重启就从头)。
//   · 礼貌:同一站两页间隔 ≥1 秒;失败退避 2 / 10 / 60 分钟,同一页连着失败 3 次就跳过它。
//   · 没翻到头突然说「没有了 / 一共 1 页」不算翻完(2026-12-22 上线当天,如意在 927 页里的第 165、902 页各回过一次这个):当这一页失败,过会儿再试。
const { splitAlias } = require('../title-fix/similar');

const PREFER = [/ffzy/i, /mdzy|moduapi|moduzy/i, /rycj/i, /czzy/i];
const WIPE_ROWS = 2000;

const DEF = Object.freeze({
    tickMs: 60e3, firstDelayMs: 150e3, pageGapMs: 1000, pagesPerTick: 45, probesPerTick: 6, sitesMax: 3, perPage: 100, minPerPage: 50, minAliases: 3000,
    probeTtlMs: 30 * 24 * 3600e3, probeRetryMs: 12 * 3600e3, incEveryMs: 6 * 3600e3, maxIncHours: 24 * 20, backoffMs: [2 * 60e3, 10 * 60e3, 3600e3],
    timeoutMs: 25000, goneDeleteMs: 7 * 24 * 3600e3, updateRows: 3000, updateGapMs: 15 * 60e3,
});
const SCHEMA = `
CREATE TABLE IF NOT EXISTS ta_alias (
    site   TEXT NOT NULL,
    vod_id TEXT NOT NULL,
    name   TEXT NOT NULL,
    sub    TEXT NOT NULL,
    PRIMARY KEY (site, vod_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ta_state (
    site       TEXT PRIMARY KEY,
    api        TEXT NOT NULL DEFAULT '',
    probed_at  INTEGER NOT NULL DEFAULT 0,
    per        INTEGER NOT NULL DEFAULT 0,
    total      INTEGER NOT NULL DEFAULT 0,
    est        INTEGER NOT NULL DEFAULT 0,
    use_it     INTEGER NOT NULL DEFAULT 0,
    n          INTEGER NOT NULL DEFAULT 0,
    full_pg    INTEGER NOT NULL DEFAULT 0,
    pagecount  INTEGER NOT NULL DEFAULT 0,
    full_start INTEGER NOT NULL DEFAULT 0,
    full_done  INTEGER NOT NULL DEFAULT 0,
    inc_at     INTEGER NOT NULL DEFAULT 0,
    fails      INTEGER NOT NULL DEFAULT 0,
    next_at    INTEGER NOT NULL DEFAULT 0,
    last_err   TEXT NOT NULL DEFAULT '',
    gone_at    INTEGER NOT NULL DEFAULT 0
);`;

const CJK = /\p{Script=Han}/u;
const flat = (s) => { let t = String(s == null ? '' : s); try { t = t.normalize('NFKC'); } catch (e) { /* 原样 */ } return t.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ended = (d, pg) => !d.list.length || pg >= (Number(d.pagecount) || 0);   // 这一页说后面没有了
function parseBody(body) {
    if (body && typeof body === 'object') return body;
    const s = String(body == null ? '' : body).replace(/^\uFEFF/, '').trim();
    if (s[0] === '{') { try { return JSON.parse(s); } catch (e) { /* 当文字 */ } }
    return s;
}
// 这部片的又名里有没有和片名不一样的
function realAlias(v) {
    const n = flat(v && v.vod_name);
    if (!n) return [];
    return splitAlias(v.vod_sub).filter((a) => { const x = flat(a); return x.length > 1 && x !== n; });
}

function createTitleAlias(o) {
    const opts = Object.assign({}, DEF, o.opts || {});
    const log = o.log || (() => { }), now = o.now || Date.now, enabled = o.enabled || (() => true), prepare = o.prepare || (async () => true);
    const only = (o.only || []).map(String).filter(Boolean);   // ALIAS_SITES 指定的站
    let db = null, q = null, timer = null, first = null, running = false, stopped = false, fresh = 0, toldAt = 0;
    const inc = new Map();   // 站 → 这一趟收新片 { pg 翻到第几页, t0 什么时候开始的, h 收几小时内的 }

    function open() {
        if (db) return;
        const Database = require('better-sqlite3');
        db = new Database(o.dbFile);
        try { db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL'); } catch (e) { /* 只是优化 */ }
        db.exec(SCHEMA);
        if (o.onOpen) { try { o.onOpen(db); } catch (e) { /* 落盘照旧由这个连接自己做 */ } }   // 落盘交给后台线程(lib/db-checkpoint)
        q = {
            all: db.prepare('SELECT * FROM ta_state'), one: db.prepare('SELECT * FROM ta_state WHERE site = ?'),
            add: db.prepare('INSERT INTO ta_state (site, api) VALUES (?, ?) ON CONFLICT(site) DO NOTHING'),
            put: db.prepare('INSERT INTO ta_alias (site, vod_id, name, sub) VALUES (?, ?, ?, ?) ON CONFLICT(site, vod_id) DO UPDATE SET name = excluded.name, sub = excluded.sub'),
            has: db.prepare('SELECT 1 AS x FROM ta_alias WHERE site = ? AND vod_id = ?'),
            wipe: db.prepare(`DELETE FROM ta_alias WHERE site = ? AND vod_id IN (SELECT vod_id FROM ta_alias WHERE site = ? LIMIT ${WIPE_ROWS})`), drop: db.prepare('DELETE FROM ta_state WHERE site = ?'),
        };
    }
    // 整站删掉:一次 2000 行、中间歇一下,不一口气占住主线程
    async function forget(site) {
        inc.delete(site);
        while (!stopped && q.wipe.run(site, site).changes >= WIPE_ROWS) await sleep(15);
        if (!stopped) q.drop.run(site);
    }
    function set(site, f) {
        const k = Object.keys(f);
        db.prepare(`UPDATE ta_state SET ${k.map((x) => x + ' = ?').join(', ')} WHERE site = ?`).run(...k.map((x) => f[x]), site);
    }
    const url = (site, rest) => site.api + (site.api.indexOf('?') >= 0 ? '&' : '?') + 'ac=detail&pagesize=' + opts.perPage + rest;
    async function page(site, rest) {
        const d = parseBody(await o.httpGet(url(site, rest), opts.timeoutMs));
        if (!d || typeof d !== 'object' || !Array.isArray(d.list)) throw new Error('不是 maccms 列表: ' + String(d).slice(0, 40));
        return d;
    }

    // ---------- 挑站 ----------
    async function probe(site) {
        const at = now();
        try {
            const a = await page(site, '&pg=2');
            const pc = Number(a.pagecount) || 1, total = Number(a.total) || 0, per = a.list.length;
            const list = a.list.concat(per >= opts.minPerPage && pc > 4 ? (await page(site, '&pg=' + Math.floor(pc / 2))).list : []);
            const good = list.filter((v) => realAlias(v).some((x) => CJK.test(x))).length;
            set(site.key, { probed_at: at, per, total, est: list.length ? Math.round(good / list.length * total) : 0 });
        } catch (e) { set(site.key, { probed_at: at - opts.probeTtlMs + opts.probeRetryMs, last_err: String(e && e.message || e).slice(0, 160) }); }
    }
    async function choose(sites) {
        const read = () => new Map(q.all.all().map((x) => [x.site, x]));
        let st = read(), want;
        if (only.length) want = sites.filter((s) => only.includes(s.key)).map((s) => s.key);
        else {
            want = sites.filter((s) => st.get(s.key).use_it).map((s) => s.key);
            for (const re of PREFER) {
                const L = sites.filter((s) => re.test(s.key + ' ' + s.api));
                if (L.length && want.length < opts.sitesMax && !L.some((s) => want.includes(s.key))) want.push(L[0].key);
            }
            if (want.length < opts.sitesMax) {
                const t = now();
                await Promise.all(sites.filter((s) => t - st.get(s.key).probed_at > opts.probeTtlMs).slice(0, opts.probesPerTick).map(probe));   // 已经选上的也看:要知道它的总数才认得出镜像
                if (stopped) return [];
                st = read();
                const totals = new Set(want.map((k) => st.get(k).total).filter(Boolean));
                // 还有没看过的站就先等等:别急着把名额给了先看到的
                if (sites.every((s) => want.includes(s.key) || st.get(s.key).probed_at)) {
                    for (const s of sites.slice().sort((a, b) => st.get(b.key).est - st.get(a.key).est)) {
                        const x = st.get(s.key);
                        if (want.length >= opts.sitesMax) break;
                        if (want.includes(s.key) || x.per < opts.minPerPage || x.est < opts.minAliases || totals.has(x.total)) continue;
                        totals.add(x.total); want.push(s.key);
                    }
                }
            }
        }
        for (const s of sites) if (!!st.get(s.key).use_it !== want.includes(s.key)) set(s.key, { use_it: want.includes(s.key) ? 1 : 0 });
        return sites.filter((s) => want.includes(s.key));
    }

    // ---------- 翻 ----------
    function save(siteKey, list) {
        let added = 0;
        db.transaction(() => {
            for (const v of list) {
                if (!v || v.vod_id == null || !v.vod_name || !realAlias(v).length) continue;
                const id = String(v.vod_id);
                if (!q.has.get(siteKey, id)) added++;
                q.put.run(siteKey, id, String(v.vod_name).slice(0, 200), String(v.vod_sub).slice(0, 300));
            }
        })();
        fresh += added;
        return added;
    }
    function failed(site, e, pg) {
        const st = q.one.get(site.key), fails = st.fails + 1;
        const f = { fails, next_at: now() + opts.backoffMs[Math.min(fails - 1, opts.backoffMs.length - 1)], last_err: String(e && e.message || e).slice(0, 160) };
        if (fails >= opts.backoffMs.length) {   // 这一页怎么都拿不到 → 下次从它后面那页接着翻
            f.fails = 0;
            if (!st.full_done) f.full_pg = pg + 2; else if (inc.has(site.key)) inc.get(site.key).pg = pg + 1;
        }
        set(site.key, f);
    }
    async function crawl(site) {
        let st = q.one.get(site.key);
        const t0 = now();
        if (st.full_done && Math.ceil((t0 - st.inc_at) / 3600e3) + 3 > opts.maxIncHours) { set(site.key, { full_done: 0, full_pg: 1, full_start: t0, pagecount: 0 }); st = q.one.get(site.key); }   // 停太久了,重新翻一遍
        const full = !st.full_done;
        if (!full && t0 - st.inc_at <= opts.incEveryMs) return;
        if (full && !st.full_start) set(site.key, { full_start: t0, full_pg: 1 });
        if (!full && !inc.has(site.key)) inc.set(site.key, { pg: 1, t0, h: Math.ceil((t0 - st.inc_at) / 3600e3) + 3 });
        const run = full ? null : inc.get(site.key), from = full ? st.full_pg || 1 : run.pg, rest = full ? '' : '&h=' + run.h;
        let pg = full ? Math.max(1, from - 1) : from, n = st.n;   // 全量从上次那页的前一页接着翻(新片会把旧片往后挤)
        let most = (full ? st.pagecount : run.most) || 0;         // 它说过的总页数
        for (let i = 0; i < opts.pagesPerTick && !stopped; i++, pg++) {
            let d;
            try {
                d = await page(site, rest + '&pg=' + pg);
                // 前面说有 900 多页,翻到 165 页突然说没有了(或者第 1 页就是空的):多半是对方一时出错。连着第 3 次还这样,再问一遍第 1 页,它也说只有这么点
                // (或者它说的最后一页也是空的,总页数是虚的)才是真的翻完了。只差一两页的不问:翻的这一个小时里删掉几部很正常
                if (ended(d, pg) && ((pg === 1 && !d.list.length) || pg < Math.max(most * 0.9, most - 2))) {
                    let a = null;
                    if (pg > 1 && q.one.get(site.key).fails >= opts.backoffMs.length - 1) {
                        await sleep(opts.pageGapMs); a = await page(site, rest + '&pg=1');
                        if (!ended(a, pg)) { await sleep(opts.pageGapMs); const z = await page(site, rest + '&pg=' + most); if (!z.list.length) a = z; }
                    }
                    if (!a || !ended(a, pg)) throw new Error(`第 ${pg} 页说后面没有了,之前说有 ${most} 页`);
                    most = 0;
                }
            } catch (e) { if (stopped) return; if (run) run.pg = pg; failed(site, e, pg); return; }
            if (stopped) return;
            n += save(site.key, d.list);
            const last = ended(d, pg);
            most = Math.max(most, Number(d.pagecount) || 0); if (run) run.most = most;
            if (full) set(site.key, Object.assign({ full_pg: last ? pg : pg + 1, pagecount: most, n }, last ? { full_done: now(), inc_at: q.one.get(site.key).full_start || t0 } : null,
                pg >= from ? { fails: 0, last_err: '' } : null));   // 重翻的那一页不算有进展:坏页要连着记满 3 次
            else { run.pg = pg + 1; set(site.key, { n, fails: 0, last_err: '' }); }
            if (last) {
                if (full) { log(`${site.key} 又名收完:${n} 部有别的名字`); tell(true); }
                else { set(site.key, { inc_at: run.t0 }); inc.delete(site.key); }
                return;
            }
            await sleep(opts.pageGapMs);
        }
    }
    function tell(force) {
        if (!fresh || (!force && (fresh < opts.updateRows || now() - toldAt < opts.updateGapMs))) return;
        fresh = 0; toldAt = now();
        try { if (o.onUpdate) o.onUpdate(); } catch (e) { /* 忽略 */ }
    }

    async function tick() {
        if (running || stopped || !enabled()) return;
        running = true;
        try {
            open();
            if (!(await prepare())) return;
            const sites = (o.sites() || []).filter((s) => s && s.key && /^https?:\/\//i.test(String(s.api || '')));
            const t = now(), by = new Map(sites.map((s) => [s.key, s]));
            for (const s of sites) {
                q.add.run(s.key, s.api);
                const st = q.one.get(s.key);
                if (st.api !== s.api) { await forget(s.key); if (stopped) return; q.add.run(s.key, s.api); }   // 换了接口地址 = 换了片库
                else if (st.gone_at) set(s.key, { gone_at: 0 });
            }
            for (const st of q.all.all()) {
                if (by.has(st.site)) continue;
                if (!st.gone_at) set(st.site, { gone_at: t });
                else if (t - st.gone_at > opts.goneDeleteMs) { await forget(st.site); if (stopped) return; }
            }
            const work = (await choose(sites)).filter((s) => q.one.get(s.key).next_at <= t);
            if (stopped) return;
            await Promise.all(work.map((s) => crawl(s).catch((e) => log(`${s.key} 出错:`, e.message))));
            tell(false);
        } catch (e) { log('本轮出错:', e && e.message ? e.message : e); }
        finally { running = false; }
    }

    function status() {
        open();
        const L = q.all.all().filter((s) => s.use_it), names = new Map((o.sites() || []).map((s) => [s.key, s.name]));
        return { enabled: !!enabled(), n: L.reduce((a, s) => a + s.n, 0), sites: L.map((s) => ({ key: s.site, name: names.get(s.site) || s.site, n: s.n, pg: s.full_pg, pages: s.pagecount, done: s.full_done, inc_at: s.inc_at, err: s.last_err || undefined })) };
    }
    function start() {
        if (timer || stopped) return;
        first = setTimeout(tick, opts.firstDelayMs); if (first.unref) first.unref();
        timer = setInterval(tick, opts.tickMs); if (timer.unref) timer.unref();
    }
    function stop() {
        stopped = true; clearInterval(timer); clearTimeout(first); timer = null;
        if (db) { try { db.close(); } catch (e) { /* 忽略 */ } db = null; }
    }
    return { start, stop, tick, status };
}

module.exports = { createTitleAlias, realAlias, PREFER };
