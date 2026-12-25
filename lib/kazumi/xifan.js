// 稀饭动漫(next.xifanacg.com):借规则站的壳,站点键 kz_xifan。老站(键 kz_xfdm)2026-12 已经没人管、连不上了,规则已删。
//
// 它按 IP 限流(连着领十几次地址就拦),而且我们是整站共用一个出口 IP,所以和别的规则站不一样 —— 能不问就不问:
//   搜索         只查存在自己这边的片名表(片名 / 原名 / 别名 / 年份 / 封面 / 更新到几集),一次都不问它
//   打开一部剧   线路照样列出来(条目带 _lazy:1),网页和电视版不给它测速、不取选集、不自动选它(别的线路全不行才轮到)
//   点了这条线路 取一次选集页(连载的存 1 小时,完结的存一天,大家共用)
//   真的放那一集 领一次地址(整集 MP4,约 5 小时有效;备用线是 m3u8 清单,1 小时;同一集大家共用同一个地址,快过期才再领)
// 片名表:有人搜索了才开始在后台慢慢取(一页 60 部,全部约 57 页,隔 2.5 秒一页),单独存一个文件(cache_xifan.json,约 900 KB,
//   丢了会自己再取一遍);以后有人搜索时每 8 小时看一眼新上的和还在更新的。
// 被限流就按它说的时间停手:不换 IP、不硬试。
//
// 它自己有几条线(国内 CDN / 海外 / 备用),同一集在每条线上是同一个编号:按看的人在不在国内排先后(orderOf),
//   这条打不开时前端带 ?alt=1、2… 换它的下一条,都不行再换别的资源站。
//
// createXifan(deps):deps = { file: 片名表存哪, log?, 下面几个给测试用:http?, store?, now?, sleep? }
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const R = require('./resolvers');
const T = require('./titlematch');

const KEY = 'kz_xifan', NAME = '稀饭动漫';
const PAGE = 'https://next.xifanacg.com';
const KEY_PAGE = '/anime/26';                 // 从这一页引用的脚本里找接口用的公开密钥(哪一页都行,挑个一直在的)
const PER_PAGE = 60;                          // 列表接口一次最多给 60 部,要得再多也是 60
const FIELDS = 'id,title,title_original,aliases,release_year,format,total_episodes,current_episodes,is_finished,cover_url,total_count';
const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const PAGE_GAP = 2500;                        // 后台取片名表:一页之后歇多久
const LIST_REFRESH = 8 * HOUR, LIST_REBUILD = 30 * DAY;
const KEEP_LEFT = 2.5 * HOUR;                 // 开播时地址至少还剩这么久才用现成的(一部电影看完 + 中途暂停)
const ISSUE_PER_MIN = 12;                     // 领地址 + 取选集页,整站每分钟最多这么多次
const TOK_RE = /^(\d{1,9})-(\d{1,4})-(\d{1,12})$/;
// 几条线各在哪:4 = 国内 CDN(海外慢);1、5 = 海外机器(国内能连,但阿里 / 腾讯的 DNS 解不出它的域名);2 = 备用(Cloudflare,国内慢;
//   给的是 m3u8 清单,允许网页跨域读)。老番只有 5 和 2
const ORDER_CN = [4, 1, 5, 2], ORDER_WORLD = [1, 5, 2, 4];

const err = (msg, code, extra) => Object.assign(new Error(msg), { code }, extra || {});
const str = (s) => String(s == null ? '' : s);
const HAN = /[㐀-鿿]/, KANA = /[぀-ヿ]/;

// ---------- 解析页面 ----------
// Next.js 把页面数据切成一段段字符串放在 self.__next_f.push([1,"…"]) 里,按顺序拼起来才是完整的
function rscText(html) {
    const MARK = 'self.__next_f.push([1,"';
    let out = '', i = 0;
    for (;;) {
        const a = html.indexOf(MARK, i);
        if (a < 0) return out;
        const q = a + MARK.length - 1;
        let e = q + 1;
        while (e < html.length && html[e] !== '"') e += html[e] === '\\' ? 2 : 1;
        try { out += JSON.parse(html.slice(q, e + 1)); } catch (x) { }
        i = e + 1;
    }
}
// 从 at(一个 [ 或 {)开始取到配对的收尾
function balanced(t, at) {
    let d = 0, s = false;
    for (let i = at; i < t.length; i++) {
        const c = t[i];
        if (s) { if (c === '\\') i++; else if (c === '"') s = false; continue; }
        if (c === '"') s = true;
        else if (c === '[' || c === '{') d++;
        else if ((c === ']' || c === '}') && !--d) return t.slice(at, i + 1);
    }
    return '';
}
// 选集页 → { name, year, desc, eps:[{ id, name, srcs:[线路编号] }] };页面里没有选集 = null(改版了 / 不是片子页)
function parsePage(html, nowMs) {
    const t = rscText(str(html));
    let sources = null;
    for (let i = t.indexOf('"sources":['); i >= 0 && !sources; i = t.indexOf('"sources":[', i + 1)) {
        try {
            const v = JSON.parse(balanced(t, i + 10));
            if (Array.isArray(v) && v.some((s) => s && s.id > 0 && Array.isArray(s.episodes))) sources = v;
        } catch (e) { }
    }
    if (!sources) return null;
    const byId = new Map();
    sources.forEach((s) => (Array.isArray(s && s.episodes) ? s.episodes : []).forEach((e) => {
        if (!e || !(e.id > 0)) return;
        if (e.available_at && Date.parse(e.available_at) > nowMs) return;   // 还没放出来的
        const had = byId.get(e.id);
        if (had) { had.srcs.push(s.id); return; }
        byId.set(e.id, { id: e.id, kind: str(e.kind || 'main'), num: e.episode_number, title: str(e.title), srcs: [s.id] });
    }));
    const all = [...byId.values()], main = all.filter((e) => e.kind === 'main' && e.num != null), rest = all.filter((e) => !main.includes(e));
    main.sort((a, b) => a.num - b.num || a.id - b.id);
    const clean = (s) => s.replace(/[$#\s]+/g, ' ').trim().slice(0, 40);
    const eps = [], seen = new Set();
    main.concat(rest).forEach((e) => {
        let name = e.kind === 'main' && e.num != null ? `第${e.num}集` : rest.length === 1 && !main.length ? '正片' : clean(e.title) || `${e.kind.toUpperCase()} ${e.num == null ? '' : e.num}`.trim();
        if (seen.has(name)) { if (e.kind === 'main') return; name = `${name} ${e.id}`; }
        seen.add(name);
        eps.push({ id: e.id, name, srcs: e.srcs });
    });
    let ld = {};
    for (const m of str(html).matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
        try { const j = JSON.parse(m[1]); if (/^(TVSeries|Movie|TVEpisode)$/.test(j['@type'])) { ld = j; break; } } catch (e) { }
    }
    return { name: str(ld.name).trim(), desc: str(ld.description).trim(), pic: typeof ld.image === 'string' ? ld.image : '', eps };
}

// ---------- 片名表 ----------
// 一部存成一个数组(3300 多部,省地方):[编号, 片名, 原名, 别名[], 年份, 形式, 更新到, 共几集, 完结, 封面]
function packRow(r) {
    if (!r || !(r.id > 0) || !r.title) return null;
    const al = (Array.isArray(r.aliases) ? r.aliases : []).map((x) => str(x).trim()).filter((x) => x && x.length <= 60).slice(0, 12);
    return [r.id, str(r.title).trim(), str(r.title_original).trim(), al, r.release_year || 0, str(r.format), r.current_episodes == null ? -1 : r.current_episodes,
        r.total_episodes || 0, r.is_finished ? 1 : 0, /^https:\/\//.test(str(r.cover_url)) ? r.cover_url : ''];
}
const okRow = (r) => Array.isArray(r) && r.length === 10 && r[0] > 0 && typeof r[1] === 'string' && Array.isArray(r[3]);
// 「现有几集」它常常没填(电影、单集、老片子写 0),「一共几集」又常填错(海贼王写 1999,有的比现有的还少)
//   → 有现有的就按现有的写;没填的只认单集,别的不写
function remarksOf(r) {
    if (r[5] === 'movie') return '正片';
    if (r[6] > 0) return r[8] && r[6] >= r[7] ? `全${r[6]}集` : `更新至${r[6]}集`;
    return r[7] === 1 ? '全1集' : '';
}
// 还没开播的,列出来点了也是空的:近两年、不止一集、现有写 0。别的写 0 只是没填,照样能放(12-25 抽了 7 部对过)
const notOut = (r, year) => r[6] === 0 && r[5] !== 'movie' && r[7] !== 1 && (!r[4] || r[4] >= year - 1);

function fileStore(file) {
    return {
        read: async () => { try { return JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch (e) { return null; } },
        write: async (v) => { await fs.promises.writeFile(file + '.tmp', JSON.stringify(v)); await fs.promises.rename(file + '.tmp', file); },   // 先写旁边再换名:写到一半停机不会留下半个文件
    };
}

function createXifan(deps) {
    const o = deps || {};
    const now = o.now || Date.now, sleep = o.sleep || ((ms) => new Promise((res) => { const t = setTimeout(res, ms); if (t.unref) t.unref(); }));
    const http = o.http || ((url, x) => R.getText(url, x));
    const log = o.log || (() => { });
    const store = o.store || (o.file ? fileStore(o.file) : { read: async () => null, write: async () => { } });

    // ---------- 存着的东西:片名表 + 接口密钥 + 签名用的随机串 ----------
    let rows = new Map();              // 编号 → 一行
    let meta = { full: 0, chk: 0, next: 1 };   // full 上次整份取完 / chk 上次看更新 / next 没取完时下一页
    let key = null;                    // { k, base, at }:它的接口公开密钥
    let secret = crypto.randomBytes(24).toString('hex');
    let loading = null;
    const ready = () => loading || (loading = (async () => {
        const c = (await store.read()) || {};
        (Array.isArray(c.rows) ? c.rows : []).forEach((r) => { if (okRow(r)) rows.set(r[0], r); });
        if (rows.size) meta = { full: c.full || 0, chk: c.chk || 0, next: c.next || 1 };
        if (c.key && typeof c.key.k === 'string' && /^https:\/\/[a-z0-9.-]*xifanacg\.com$/.test(str(c.key.base))) key = c.key;
        if (typeof c.secret === 'string' && c.secret.length >= 32) secret = c.secret;
    })());
    let saving = Promise.resolve(), saveErr = '';
    function save() {
        saving = saving.then(() => store.write({ full: meta.full, chk: meta.chk, next: meta.next, key, secret, rows: [...rows.values()] }))
            .then(() => { saveErr = ''; }, (e) => { if (saveErr !== e.message) log('片名表存不下来(重启后要重新取):' + e.message); saveErr = e.message; });
        return saving;
    }

    const flying = new Map();
    const once = (k, fn) => {
        if (flying.has(k)) return flying.get(k);
        const p = Promise.resolve().then(fn).finally(() => flying.delete(k));
        flying.set(k, p);
        return p;
    };

    // ---------- 问它之前先过这里 ----------
    let holdUntil = 0;                 // 被限流了,到这个时间之前一次都不问
    const asked = [];                  // 最近一分钟用户触发的(取选集页 / 领地址)
    function hold(sec) {
        const s = Math.min(1800, Math.max(30, Number(sec) || 300));
        holdUntil = Math.max(holdUntil, now() + s * 1000);
        log(`被限流了,${s} 秒内不再问它`);
    }
    const busy = () => err('busy', 'EXFBUSY', { retry: Math.max(5, Math.ceil((holdUntil - now()) / 1000)) });
    function gate(user) {
        const t = now();
        if (t < holdUntil) throw busy();
        if (!user) return;
        while (asked.length && t - asked[0] > MIN) asked.shift();
        if (asked.length >= ISSUE_PER_MIN) throw busy();
        asked.push(t);
    }

    // ---------- 接口(公开密钥写在它页面引用的脚本里,换了就重新找) ----------
    async function findKey() {
        gate(false);
        const p = await http(PAGE + KEY_PAGE, { headers: { Referer: PAGE + '/' } });
        if (p.status === 429) { hold(); throw busy(); }
        const list = [...new Set([...str(p.text).matchAll(/\/_next\/static\/chunks\/[^"'\\<>\s]+?\.js/g)].map((m) => m[0]))].slice(0, 40);
        for (const s of list) {
            const js = await http(PAGE + s, { headers: { Referer: PAGE + '/' } });
            const m = /"(https:\/\/[a-z0-9.-]*xifanacg\.com)"\s*,\s*"(sb_publishable_[\w-]{10,120})"/.exec(str(js.text));
            if (m) {
                key = { k: m[2], base: m[1], at: now() };
                save();
                return key;
            }
            await sleep(300);
        }
        throw err('api key not found', 'EXFKEY');
    }
    async function apiKey(renew) {
        await ready();
        return !renew && key ? key : once('key', findKey);
    }
    async function api(path, body, user) {
        for (let i = 0; ; i++) {
            const k = await apiKey(i > 0);
            gate(user && !i);
            const r = await http(k.base + path, {
                method: 'POST', data: JSON.stringify(body), timeout: 15000,
                headers: { apikey: k.k, authorization: 'Bearer ' + k.k, 'content-type': 'application/json', origin: PAGE, referer: PAGE + '/' },
            });
            let j = null;
            try { j = JSON.parse(r.text); } catch (e) { }
            if (r.status === 429 || (j && j.error === 'rate_limited')) { hold(j && j.retry_after); throw busy(); }
            if (r.status === 401 && !i && now() - (k.at || 0) > HOUR) continue;   // 密钥换了:重新找一次(刚找过的还不认,就不是密钥的事)
            return { status: r.status, j };
        }
    }

    // ---------- 片名表:取、存、更新 ----------
    const idx = new Map();             // 编号 → { row, names:[{ raw, i, b, s, pt, han }] }(搜索用,跟着 row 换)
    async function listPage(n, extra) {
        const r = await api('/rest/v1/rpc/search_animes?select=' + FIELDS, Object.assign({ search_term: '', page_number: n, items_per_page: PER_PAGE }, extra || {}), false);
        if (r.status !== 200 || !Array.isArray(r.j)) throw err(`list HTTP ${r.status}`, 'EXFLIST');
        return { list: r.j.map(packRow).filter(Boolean), n: r.j.length, total: (r.j[0] && r.j[0].total_count) || 0 };
    }
    const put = (list, into) => list.forEach((r) => into.set(r[0], r));
    // 整份取一遍。第一次边取边能搜;每月重取一遍时先放一边,取完再换上(下架的才会消失)
    async function buildAll() {
        const again = !!meta.full, into = again ? new Map() : rows;
        let n = again ? 1 : meta.next, last = 0;
        for (; n <= 200; n++) {
            const p = await listPage(n);
            put(p.list, into);
            if (p.total) last = Math.ceil(p.total / PER_PAGE);
            if (p.n < PER_PAGE || (last && n >= last)) break;
            if (!again) { meta.next = n + 1; if (n % 10 === 0) save(); }
            await sleep(PAGE_GAP);
        }
        if (again) { if (into.size < rows.size * 0.8) throw err('list shrank', 'EXFLIST'); rows = into; idx.clear(); }
        meta = { full: now(), chk: now(), next: 1 };
        save();
        log(`片名表取完:${rows.size} 部`);
    }
    // 看更新:编号大的(新上的)在第一页;还在连载的「更新到几集」会变
    async function refresh() {
        const before = rows.size;
        for (let n = 1; n <= 5; n++) {
            const p = await listPage(n), fresh = p.list.filter((r) => !rows.has(r[0])).length;
            put(p.list, rows);
            await sleep(PAGE_GAP);
            if (fresh < p.n / 2 || p.n < PER_PAGE) break;
        }
        const airing = new Set();
        let whole = false;
        for (let n = 1; n <= 8; n++) {
            const p = await listPage(n, { filter_is_finished: false });
            put(p.list, rows);
            p.list.forEach((r) => airing.add(r[0]));
            if (p.n < PER_PAGE) { whole = airing.size > 0; break; }
            await sleep(PAGE_GAP);
        }
        // 不在「还在更新」里了 = 这几个小时里更完了
        if (whole) for (const r of rows.values()) if (!r[8] && !airing.has(r[0])) { const x = r.slice(); x[8] = 1; if (x[6] > 0 && x[7] > x[6]) x[6] = x[7]; rows.set(x[0], x); }
        meta.chk = now();
        save();
        if (rows.size !== before) log(`片名表 ${before} → ${rows.size} 部`);
    }
    let working = false, fails = 0, retryAt = 0;
    // 有人搜索时顺手看一眼要不要在后台取(不等它)
    function kick() {
        const t = now();
        if (working || t < retryAt || t < holdUntil) return null;
        const job = !meta.full || t - meta.full > LIST_REBUILD ? buildAll : t - meta.chk > LIST_REFRESH ? refresh : null;
        if (!job) return null;
        working = true;
        return sleep(3000).then(job).then(() => { fails = 0; }, (e) => {
            fails++;
            retryAt = Math.max(holdUntil, now() + Math.min(12 * HOUR, 10 * MIN * Math.pow(3, fails - 1)));
            if (!meta.full && rows.size) save();   // 没取完的先存着,下次接着取
            log(`取片名表没成(${e && e.message}),${Math.round((retryAt - now()) / MIN)} 分钟后再试`);
        }).then(() => { working = false; });
    }

    // ---------- 搜索(只查自己的表) ----------
    const indexAll = () => once('index', async () => {
        const all = rows;
        let n = 0;
        for (const r of all.values()) {
            const had = idx.get(r[0]);
            if (had && had.row === r) continue;
            idx.set(r[0], {
                row: r,
                names: [r[1], r[2]].concat(r[3]).filter(Boolean).map((raw, i) => { const p = T.parseTitle(raw); return { raw, i, b: p.base, s: p.season, pt: p.part, han: HAN.test(raw) && !KANA.test(raw) }; }),
            });
            if (++n % 100 === 0) await new Promise((res) => setImmediate(res));   // 别一口气占着主线程
        }
        if (all !== rows) idx.clear();   // 中途整份换新了:这次先查不到,下次搜索重新排(不然下架的会一直留着)
    });
    const LATIN = /^[a-z0-9]+$/;
    // 这个名字对不对得上:0 一模一样 / 1 开头就是 / 2 里面有 / -1 不是
    function hit(nm, q, raw) {
        if (!nm.b) return -1;
        if (nm.b === q) return 0;
        const han = HAN.test(q) || KANA.test(q);
        if (q.length < (han ? 2 : 3)) return -1;
        if (LATIN.test(q)) {   // 纯字母数字按单词认(整个词,4 个字母以上开头对上也行):搜 air 不该出 Fairy Tail
            const words = (s) => ' ' + str(s).normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
            const w = words(nm.raw) + ' ', p = words(raw);
            return w.includes(p + ' ') || (q.length >= 4 && w.includes(p)) ? 2 : -1;
        }
        return nm.b.startsWith(q) ? 1 : nm.b.includes(q) ? 2 : -1;
    }
    function find(kw) {
        const p = T.parseTitle(kw), q = p.base;
        if (!q) return [];
        const words = str(kw).split(/[\s:·,，。!！?？、~～\-—–|/]+/).map((w) => T.parseTitle(w).base).filter((w) => w.length >= 2);
        const year = new Date(now()).getUTCFullYear();
        let out = [];
        for (const it of idx.values()) {
            if (notOut(it.row, year)) continue;
            let best = null;
            for (const nm of it.names) {
                let s = hit(nm, q, kw);
                if (s < 0 && words.length > 1 && words.every((w) => nm.b.includes(w))) s = 3;
                if (s < 0) continue;
                if (!best || s < best.s) best = { s, nm };   // 片名在最前面,同样好时用片名
            }
            if (best) out.push({ it, s: best.s, nm: best.nm });
        }
        if (p.season != null) {   // 搜的就是某一季:有对得上的就只要那一季
            const same = out.filter((x) => x.it.names[0].s === p.season || x.nm.s === p.season);
            if (same.length) out = same;
        }
        return out.sort((a, b) => a.s - b.s || (a.nm.i > 0) - (b.nm.i > 0) || (a.nm.s || 1) - (b.nm.s || 1) || (b.it.row[4] - a.it.row[4]) || (b.it.row[0] - a.it.row[0])).slice(0, 40);
    }
    function toItem(x) {
        const r = x.it.row, t = x.it.names[0];
        // 只有别名对得上时用那个别名当片名(好并进别的资源站的卡片)—— 但别名不能少了季号:「XX 第二季」的别名写着「XX」,用了就并到第一季去了
        const okAlias = (n) => n.i > 0 && n.han && n.raw.length <= 40 && ((n.s === t.s && n.pt === t.pt) || (t.s == null && n.s != null));
        const useAlias = x.nm !== t && okAlias(x.nm) && hit(t, x.nm.b, x.nm.raw) < 0;
        const vod_name = (useAlias ? x.nm.raw : r[1]).replace(/\s+/g, ' ').trim(), vod_remarks = remarksOf(r), type_name = r[5] === 'movie' ? '动漫电影' : '动漫';
        const p = T.parseTitle(vod_name, { remarks: vod_remarks, type: type_name });
        const aka = [];
        x.it.names.forEach((n) => { if ((n.i === 0 || okAlias(n)) && n.raw !== vod_name && !aka.includes(n.raw) && aka.length < 6) aka.push(n.raw); });
        return {
            vod_id: String(r[0]), vod_name, vod_pic: r[9], vod_remarks, vod_year: r[4] ? String(r[4]) : '', type_name,
            vod_content: '', vod_play_from: '', vod_play_url: '',
            _kz: 1, _lazy: 1, _gk: p.key, _season: p.season, _kind: p.kind, _aka: aka,
        };
    }
    async function search(keyword, original) {
        await ready();
        kick();
        if (!rows.size) return { list: [] };
        await indexAll();
        let out = find(str(keyword).trim());
        if (!out.length && original && str(original).trim()) out = find(str(original).trim());
        return { list: out.map(toItem) };
    }

    // ---------- 选集(点了线路才取) ----------
    const pages = new Map();           // 编号 → { at, d }
    async function page(vid, fresh) {
        await ready();
        const c = pages.get(vid), age = c ? now() - c.at : Infinity;
        if (c && age < (fresh ? 10 * MIN : c.ttl)) return c.d;
        return once('p|' + vid, async () => {
            try { gate(true); } catch (e) { if (c) return c.d; throw e; }   // 现在不能问:旧的先顶着
            const r = await http(`${PAGE}/anime/${vid}`, { headers: { Referer: PAGE + '/' }, timeout: 12000 });
            if (r.status === 429) { hold(); throw busy(); }
            if (r.status === 404) return { eps: [] };
            const d = r.status === 200 ? parsePage(r.text, now()) : null;
            if (!d) { if (c) return c.d; throw err(`page HTTP ${r.status}, no episodes`, 'EXFPAGE'); }
            const row = rows.get(+vid);
            pages.delete(vid);
            pages.set(vid, { at: now(), ttl: row && row[8] ? DAY : HOUR, d });
            while (pages.size > 200) pages.delete(pages.keys().next().value);
            return d;
        });
    }
    async function detail(vid, opts) {
        vid = str(vid).trim();
        if (!/^\d{1,9}$/.test(vid)) throw err('bad vid', 'EXFBAD');
        const d = await page(vid, !!(opts && opts.fresh));
        if (!d.eps.length) return { list: [] };
        const r = rows.get(+vid);
        return {
            list: [{
                vod_id: vid, vod_name: r ? r[1] : d.name, vod_pic: r ? r[9] : d.pic, vod_content: d.desc || '',
                vod_remarks: r && r[5] === 'movie' ? '正片' : r && r[8] ? `全${d.eps.length}集` : `更新至${d.eps.length}集`, vod_year: r && r[4] ? String(r[4]) : '',
                type_name: r && r[5] === 'movie' ? '动漫电影' : '动漫', vod_play_from: NAME,
                vod_play_url: d.eps.map((e) => `${e.name}$/api/kz/ep/${KEY}/${vid}-0-${e.id}`).join('#'),
                _kz: 1, _lazy: 1,
            }],
        };
    }

    // ---------- 领地址(真的要放才领) ----------
    const addrs = new Map();           // '集|线' → { url, exp, at }
    const none = new Map();            // '集|线' → 到什么时候之前不再问(这条线没有这一集)
    function orderOf(cn, srcs) {
        const pref = cn ? ORDER_CN : ORDER_WORLD, rank = (s) => { const i = pref.indexOf(s); return i < 0 ? 9 : i; };
        return (srcs && srcs.length ? srcs.slice() : pref.slice()).sort((a, b) => rank(a) - rank(b));
    }
    async function address(ep, src, minLeft, renew) {
        const k = `${ep}|${src}`, c = addrs.get(k);
        // renew = 放到一半出错来换新的:手上这个领了还不到 10 分钟就不换(Safari 每拖一次进度条都会回来问,带着同一个 fresh=1)
        //   清单只在开头读一次,还有 5 分钟就够;别的有效期本来就短的,剩一半以上就算够(不然每次都要重新领)
        const need = c ? Math.min(c.hls ? 5 * MIN : minLeft, (c.exp - c.at) / 2) : 0;
        if (c && c.exp - now() > need && !(renew && now() - c.at > 10 * MIN)) return c;
        if ((none.get(k) || 0) > now()) throw err('not found', 'EXFNONE');
        return once('a|' + k, async () => {
            let got;
            try { got = await api('/functions/v1/issue-web-playback', { action: 'fallback', episode_id: ep, source_id: src }, true); }
            catch (e) { if (c && c.exp - now() > 10 * MIN) return c; throw e; }   // 现在问不了:手上这个还能放一阵就先用着
            const { status, j } = got;
            if (!j || j.ok !== true || !j.url) {
                if (status === 404 || (j && j.error === 'not_found')) { none.set(k, now() + 30 * MIN); if (none.size > 2000) none.clear(); throw err('not found', 'EXFNONE'); }
                throw err(`issue HTTP ${status} ${str(j && j.error).slice(0, 40)}`, 'EXFISSUE');
            }
            const url = R.assertPublicHttpUrl(str(j.url));
            const a = { url, exp: j.expires_at > 0 ? j.expires_at * 1000 : now() + HOUR, at: now(), hls: /\.m3u8$/i.test(new URL(url).pathname) };
            addrs.delete(k); addrs.set(k, a);
            while (addrs.size > 1500) addrs.delete(addrs.keys().next().value);
            return a;
        });
    }
    // 这一集给哪个地址:alt = 第几条线(0 起);那条没有这一集就顺着往下。→ { src, alt, alts, exp, hls: 清单地址 / '' }
    async function pick(vid, src, ep, x) {
        let srcs = null;
        try {
            const e = (await page(vid)).eps.find((v) => v.id === ep);
            if (!e) throw err('no such episode', 'EXFNONE');
            srcs = e.srcs;
        } catch (e) { if (e.code === 'EXFNONE' || e.code === 'EXFBUSY') throw e; }   // 选集页没取到:照编号直接问
        const order = src ? [src] : orderOf(x.cn, srcs);
        for (let i = x.alt || 0; i < order.length; i++) {
            try {
                const a = await address(ep, order[i], KEEP_LEFT, x.fresh);
                return { src: order[i], alt: i, alts: order.length, exp: a.exp, hls: a.hls ? a.url : '' };
            } catch (e) { if (e.code !== 'EXFNONE' || i + 1 >= order.length) throw e; }
        }
        throw err('no more lines', 'EXFNONE');
    }

    // 给 /api/kz/mp4 的地址签名:只有上面领地址那步给出去的才认(不能拿它绕过会员判断);随机串存着,重启后正在看的人拖进度条照样认
    const sign = (tok) => crypto.createHmac('sha256', secret).update(tok).digest('hex').slice(0, 20);

    // ---------- 路由(要在规则站的通配路由之前注册) ----------
    //   opts.allow(req):能不能领地址(v2board 版 = 会员,自建版 = 登录了;没传 = 谁都行,同别的规则站),不能时说 opts.denied。opts.country(req):Cloudflare 给的国家,没有就看前端带的 ?cn=1(时区)
    function registerRoutes(app, opts) {
        const allow = (opts && opts.allow) || (() => true), country = (opts && opts.country) || (() => ''), denied = (opts && opts.denied) || '登录后才能看';
        const fail = (res, e, where) => {
            res.set('Cache-Control', 'no-store');
            if (e && e.code === 'EXFBUSY') return res.status(503).json({ error: '稀饭动漫现在问的人多，请过一会儿再试', busy: true, retry: e.retry });
            if (e && e.code === 'EXFNONE') return res.status(404).json({ error: '稀饭动漫没有这一集' });
            console.warn(`[稀饭] ${where} 失败:`, e && e.message);
            res.status(502).json({ error: 'upstream resolve failed' });
        };
        app.get(`/api/kz/ep/${KEY}/:tok`, async (req, res) => {
            const m = TOK_RE.exec(req.params.tok);
            if (!m) return res.status(404).set('Cache-Control', 'no-store').json({ error: 'bad tok' });
            if (!allow(req)) return res.status(403).set('Cache-Control', 'no-store').json({ error: denied, needLogin: true });
            const c = str(country(req)).toUpperCase(), q = req.query || {};
            try {
                const r = await pick(m[1], +m[2], +m[3], { cn: c ? c === 'CN' : q.cn === '1', alt: Math.min(9, Math.max(0, parseInt(q.alt, 10) || 0)), fresh: q.fresh === '1' });
                const tok = `${m[1]}-${r.src}-${m[3]}`, info = { road: r.src, alt: r.alt, alts: r.alts, lazy: 1, expiresAt: r.exp };
                // 清单:浏览器直接读(它允许跨域),可能是 H.265 → 前端用 hls.js 1.7 / 系统自带的 HLS 放
                if (r.hls) await R.assertPublicDns(r.hls);
                res.set('Cache-Control', 'no-store').json(Object.assign(r.hls ? { type: 'hls', url: r.hls, hls17: 1 } : { type: 'mp4', url: `/api/kz/mp4/${KEY}/${tok}?s=${sign(tok)}` }, info));
            } catch (e) { fail(res, e, `ep ${m[0]}`); }
        });
        // 302 到它的地址(媒体由浏览器直接连它的 CDN);不带 Referer —— 带了它会 403。?fresh=1 = 放到一半出错,换个新地址
        app.get(`/api/kz/mp4/${KEY}/:tok`, async (req, res) => {
            const m = TOK_RE.exec(req.params.tok), q = req.query || {};
            await ready();
            if (!m || q.s !== sign(m[0])) return res.status(404).set('Cache-Control', 'no-store').json({ error: 'gone' });
            try {
                const a = await address(+m[3], +m[2], 5 * MIN, q.fresh === '1');
                await R.assertPublicDns(a.url);
                res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).redirect(302, a.url);
            } catch (e) { fail(res, e, `mp4 ${m[0]}`); }
        });
    }

    // 不问它:线路点了才连,测速没有意义
    const check = async () => ({ latency: 800 });
    const stats = () => ({ rows: rows.size, full: meta.full, chk: meta.chk, next: meta.next, working, hold: Math.max(0, holdUntil - now()), addrs: addrs.size });
    return { KEY, NAME, search, detail, check, registerRoutes, stats, _internal: { ready, kick, pick, address, page, orderOf, sign, rows: () => rows, saved: () => saving } };
}

module.exports = { createXifan, KEY, NAME, _parse: { rscText, balanced, parsePage, packRow, remarksOf } };
