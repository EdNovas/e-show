'use strict';
// 🕘 一部剧「更新到哪、最新一集什么时候更的、下一集大概什么时候更」的推断(纯函数,不碰数据库和网络;lib/update-calendar 的 show() 用它)。
//   播放页片名下面那行「更新到 第20270101期 · 昨天 21:31 更新 | 下一期 今天 21:40 左右 · 每周四、五」就是从这里来的。
//
// 手上有两样:
//   · 更新记录:日历每 30 分钟从几个大资源站记下来的「哪天几点更到第几集」(cal_items)→ 看得出每周几更、一般几点更
//   · TMDB 排期:只有日期,没有几点;日期比规律准(元旦停一周这种只有它知道)→ 日期用它的,几点按平时的更新时刻
// 说得多肯定看证据:有排期 / 总集数还没到 → 「下一集 周二 10:20 左右」;只有规律 → 「预计」;看不出播没播完的(集数正好到头)→
//   只说「平时每周二更新」;该更的那天过了还没更 → 「这次还没更」,不再往后预告(多半是播完了资源站没写完结)。
//   2026-12 拿线上 5 周的真实记录回测过:还在播的剧,下一次更新是哪天猜中 93%,时刻一半差在 20 分钟内;错的大头就是「其实播完了」。
//
// 时间一律是毫秒;「更新日」d = 北京时间的天序号,以这部剧平时的更新时刻 c 为中心(±12 小时都算这一天),
//   所以总在零点前后更的剧不会一会儿算周三、一会儿算周四。给人看的星期几 / 几点由浏览器按当地时间换算。
const DAY = 864e5, H = 3600e3, BJ = 8 * H;
const DEF = Object.freeze({
    ruleDays: 35,        // 看最近多少天的更新
    clockWin: 75,        // 更新时刻:前后 75 分钟内算同一个点
    clockShare: 0.6,     // 六成以上落在同一个点附近才报几点,不然只报哪天
    share: 0.75, cover: 0.75,   // 说「每周三」:这段时间的周三至少更了 75%,报的几天至少盖住 75% 的更新
    graceMs: 12 * H,     // 过了平时的时刻 12 小时还没更 = 这次没更
    schedLateMs: 36 * H, // TMDB 排了的那天,再多等一会儿(资源站慢)才翻到下一次
    sameMs: 10 * H,      // 比排期早 10 小时以内更的,就算是排期的这一次
    run: 4,              // 新剧:开播以来连着 4 天都更 → 当每天更
    staleMs: 45 * DAY,   // 一个半月没动静的不说了
});

const FULL_RE = /完结|大结局|全\s*\d+\s*[集话話期]|\d+\s*[集话話期]\s*全\s*$|全集/;   // 「第6期全纪实」不是全集
// 资源站备注 → 是哪一集正片。sc:d = 日期(第20270101期)/ q = 第 N 期(上中下)/ j = 第 N 集。
//   带别的字的(超前营业第12期、第4期纯享版、抢鲜版)不是正片 → null
const PART = { 上: 1, 中: 2, 下: 3 };
function parseEp(remarks) {
    const s = String(remarks || '').normalize('NFKC').trim().replace(/^[-\s]+/, '').replace(/^(?:更新至|更新到|更至|连载至)\s*/, '')
        .replace(/\s*(?:[\s.·]|已?完结|大结局|全)+$/, '').trim();
    let m;
    if ((m = /^第?((?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))期?$/.exec(s))) return { sc: 'd', n: +m[1], p: 0 };
    if ((m = /^第\s*0*(\d{1,4})\s*期\s*(上|中|下)?$/.exec(s))) return { sc: 'q', n: +m[1], p: m[2] ? PART[m[2]] : 0 };
    if ((m = /^(?:第|全)?\s*(?:\d{1,4}\s*-\s*)?0*(\d{1,4})\s*[集话話]$/.exec(s))) return { sc: 'j', n: +m[1], p: 0 };
    return null;
}
const ordOf = (e) => e.n * 4 + e.p;

// 一个片名的记录(按时间先后)→ 真出了新集的那几次(集数比以前都大才算;同一集第二天在另一个站又更新一遍的不算)
function eventsOf(rows) {
    const top = {}, out = [];
    for (const r of rows) {
        const e = parseEp(r.remarks);
        if (!e || (top[e.sc] !== undefined && ordOf(e) <= top[e.sc])) continue;
        top[e.sc] = ordOf(e);
        out.push({ t: r.at, e });
    }
    return out;
}

const wdOf = (d) => ((d % 7) + 10) % 7 + 1;   // 天序号 → 周几(1 = 周一 … 7 = 周日)
const circ = (a, b) => { const x = Math.abs(a - b) % 1440; return Math.min(x, 1440 - x); };
// 平时几点更:落在同一个点附近(±win 分钟)的最多的那一堆,取中位。c = 北京时间的分钟数,share = 这一堆占几成
function clockOf(ts, win) {
    const ms = ts.map((t) => Math.floor((((t + BJ) % DAY) + DAY) % DAY / 6e4));
    let best = null;
    for (const a of ms) {
        const near = ms.filter((m) => circ(m, a) <= win), sum = near.reduce((s, m) => s + circ(m, a), 0);
        if (!best || near.length > best.near.length || (near.length === best.near.length && sum < best.sum)) best = { a, near, sum };
    }
    const rel = best.near.map((m) => { const x = (m - best.a + 1440) % 1440; return x > 720 ? x - 1440 : x; }).sort((x, y) => x - y);
    return { c: (best.a + rel[(rel.length - 1) >> 1] + 1440) % 1440, share: rel.length / ms.length, k: rel.length };
}

// 更新规律。→ { c, clock:几点说不说得准, last:最近一次的更新日, at(d), dayOf(t), ok(d):这天该不该更 | null, days:[周几] | null, every }
function ruleOf(events, now, o) {
    const E = events.filter((x) => x.t > now - o.ruleDays * DAY && x.t <= now + H);
    if (!E.length) return null;
    const k = clockOf(E.slice(-12).map((x) => x.t), o.clockWin), cMs = k.c * 6e4;
    const dayOf = (t) => Math.round((t + BJ - cMs) / DAY), at = (d) => d * DAY - BJ + cMs;
    const D = [...new Set(E.map((x) => dayOf(x.t)))].sort((a, b) => a - b), last = D[D.length - 1];
    const r = { c: k.c, clock: k.k >= 2 && k.share >= o.clockShare, n: D.length, last, at, dayOf, days: null, every: 0, ok: null };
    const gaps = [];
    for (let i = D.length - 1; i > 0; i--) gaps.push(D[i] - D[i - 1]);
    // 每周哪几天:这段时间里的这个星期几,该更的都更了(跟踪不到两周时要一次不落)
    const due = Math.floor((now - o.graceMs + BJ - cMs) / DAY), span = due - D[0];
    if (D.length >= 3 && span >= 7) {
        const long = span >= 14, seen = {}, hit = {};
        for (let d = D[0]; d <= Math.max(last, due); d++) seen[wdOf(d)] = (seen[wdOf(d)] || 0) + 1;
        for (const d of D) hit[wdOf(d)] = (hit[wdOf(d)] || 0) + 1;
        const wk = [1, 2, 3, 4, 5, 6, 7].filter((w) => hit[w] >= (long ? 2 : 1) && hit[w] >= seen[w] * (long ? o.share : 1) - 1e-9);
        if (wk.length && wk.reduce((s, w) => s + hit[w], 0) >= D.length * (long ? o.cover : 1) - 1e-9) r.days = wk;
    }
    // 隔一天 / 隔几天更一次(每周哪几天对不上,但间隔一直一样)
    if (!r.days && gaps.length >= 3 && gaps[0] > 1 && gaps[0] < 7 && gaps.slice(0, 5).every((g) => g === gaps[0])) r.every = gaps[0];
    // 才更过两三次:正好都隔 7 天 → 每周这天
    if (!r.days && !r.every && gaps.length && gaps.every((g) => g === 7)) r.days = [wdOf(last)];
    // 新剧:开播以来天天更
    if (!r.days && !r.every && D.length >= o.run && gaps.every((g) => g === 1)) r.days = [1, 2, 3, 4, 5, 6, 7];
    if (r.every) r.ok = (d) => (d - last) % r.every === 0;
    else if (r.days) r.ok = (d) => r.days.indexOf(wdOf(d)) >= 0;
    return r;
}

// TMDB 只给播出地的日期:[播出地比 UTC 快几小时, 当地几点播](和 index.js 的 AIR 是同一份)
const AIR = { CN: [8, 20], HK: [8, 21], TW: [8, 21], KR: [9, 22], JP: [9, 23], US: [-5, 21], CA: [-5, 21], GB: [0, 21], AU: [10, 20] };
const airT = (day, oc) => { const a = AIR[oc] || AIR.CN; return Date.parse(day + 'T00:00:00Z') + (a[1] - a[0]) * H; };
// 排期的日期 + 平时的更新时刻 → 大概什么时候能看到:播出地那天零点以后、平时会更的那个星期几(资源站晚一两天的也对得上);
//   没有规律 / 对不上(停了几个月换了播出日)→ 离「当地黄金档」最近的那个时刻;连平时几点都不知道 → 只有日期(clock: false)
function slotOf(day, oc, rule) {
    const t0 = airT(day, oc);
    if (!rule) return { t: t0, d: null, clock: false };
    const lb = Date.parse(day + 'T00:00:00Z') - (AIR[oc] || AIR.CN)[0] * H;
    let d = rule.dayOf(t0);
    if (rule.ok) {
        const first = Math.ceil((lb + BJ - rule.c * 6e4) / DAY);
        for (let k = 0; k < 3; k++) if (rule.ok(first + k)) { d = first + k; break; }
    }
    return { t: rule.at(d), d, clock: rule.clock };
}

// 日本动画一季的集数正好到头,TMDB 又查不到 → 多半播完了
const COUR = [12, 13, 24, 25, 26, 50, 51, 52];

// o = { rows:{片名键 → 记录[]}(每条 { at, remarks, cat, area, total }), nk:页面上这部的片名键, now, isNew,
//       tm: { slots:[{ day, ep }] 今天前后以及以后的播出日, n:这一季一共几集(0 = 不知道), ended, oc, same:季号 / 集号对得上 } | null }
// → null(看不出它在更新)或:
//   { unit:集 / 期, last:[时刻, sc, n, p] 最近一次出新集, log:[同样四个数…] 最近更过的集(新的在前), total:一共几集(0 = 不知道),
//     fin:更完了, finT:最后一集什么时候更的, next:{ t, clock:几点说得准, sure:有排期 / 总集数没到(不然是估的) } | null, then:再下一次(0 = 不知道),
//     rule:{ days:[周几], every:每几天, clock:几点(分钟), sure } | null  —— 北京时间, missed:该更没更了几次 }
function whenOf(o, opts) {
    const c = Object.assign({}, DEF, opts || {}), now = o.now, tm = o.tm || null;
    const groups = Object.keys(o.rows).map((nk) => {
        const rows = o.rows[nk].slice().sort((a, b) => a.at - b.at), ev = eventsOf(rows);
        return { nk, rows, ev, fresh: ev.filter((x) => x.t > now - c.ruleDays * DAY).length };
    }).filter((g) => g.ev.length);
    if (!groups.length) return null;
    // 同一季在各站写法不同(喜人奇妙夜3 / 喜人奇妙夜第三季):看记录最多的那个写法;页面上这个写法自己就看得出规律的用它(各站快慢不一样)
    groups.forEach((g) => { g.rule = ruleOf(g.ev, now, c); });
    const g = groups.find((x) => x.nk === o.nk && x.rule && x.rule.ok)
        || groups.slice().sort((a, b) => (b.fresh - a.fresh) || (b.ev[b.ev.length - 1].t - a.ev[a.ev.length - 1].t))[0];
    const ev = g.ev, last = ev[ev.length - 1], r = g.rule, all = [].concat(...groups.map((x) => x.rows));
    const meta = g.rows[g.rows.length - 1];
    const slots = tm && Array.isArray(tm.slots) ? tm.slots : [];
    // 只见过一次的:老剧重新整理过一遍也会这样 → 新上的、或者 TMDB 说后面还有集的才算在更
    if (ev.length < 2 && !o.isNew && !slots.length) return null;
    if (now - last.t > c.staleMs && !slots.length) return null;
    const num = last.e.sc === 'j' ? last.e.n : 0;

    // 总集数:资源站最近一次写的(集数都超过它了的不算),没有就看 TMDB 这一季(只多一集的不信:边播边加的剧永远只多一集)
    const tr = num ? all.filter((x) => x.total >= num).sort((a, b) => b.at - a.at)[0] : null;
    const total = tr ? tr.total : num && tm && tm.same && tm.n > num + 1 ? tm.n : 0;
    // TMDB 排期:第一个还没更的播出日
    const due = slots.map((s) => Object.assign(slotOf(s.day, tm.oc, r), { ep: s.ep })).sort((a, b) => a.t - b.t);
    const want = due.find((s) => last.t < s.t - c.sameMs && s.t + c.schedLateMs >= now);
    // 播完了:备注写了完结(写着集数的得是最新这集)/ 集数够了、排期里后面也没有了 / TMDB 说完结了
    const full = all.filter((x) => {
        if (!FULL_RE.test(String(x.remarks || ''))) return false;
        const e = parseEp(x.remarks);
        return e && e.sc === last.e.sc ? ordOf(e) >= ordOf(last.e) : x.at >= last.t;
    }).sort((a, b) => a.at - b.at)[0];
    // 分两季度播的动画:资源站写「第13集完结」,TMDB 这一季是 26 集、后面还排着 → 没完
    const more = !!(num && want && tm.same && tm.n > num);
    //   TMDB 说完结:按集的得正好到它的最后一集;按期的没法对集数,再等一周没更才信
    const over = !!tm && tm.ended && !want && (num ? tm.same && num >= tm.n : now - last.t > 8 * DAY);
    const fin = (!!full && !more) || (!!total && num >= total && !want) || over;
    const out = {
        unit: last.e.sc === 'j' ? '集' : '期',
        last: [last.t, last.e.sc, last.e.n, last.e.p],
        // 更完了:finT = 最后一集是什么时候更的(资源站最后一集常常只写「已完结」、不写第几集 → 按写「已完结」那条的时刻)
        log: logOf(all), total: full && !parseEp(full.remarks) ? 0 : fin && num ? num : total, fin, finT: fin ? (full ? Math.max(full.at, last.t) : last.t) : 0, next: null, then: 0, rule: null, missed: 0,
    };
    if (fin) return out;
    const rule = r && r.ok ? { days: r.days || [], every: r.every, clock: r.c, sure: r.clock } : null;

    // ① 有 TMDB 排期
    if (want) {
        out.then = (due.find((s) => s.t > want.t + H) || { t: 0 }).t;
        out.next = { t: want.t, clock: want.clock, sure: true };
        // 「每周几」:综艺按排期说(资源站会把加更、花絮也记成一期,规律里会多出几天);剧和动漫按规律(排期表偶尔漏一天);没有的用另一个
        const ds = [...new Set(due.map((s) => s.d))].filter((d) => d !== null).sort((a, b) => a - b), wk = [...new Set(ds.map(wdOf))].sort((a, b) => a - b);
        let could = 0;
        for (let d = ds[0]; d <= ds[ds.length - 1]; d++) if (wk.indexOf(wdOf(d)) >= 0) could++;
        out.rule = num && rule ? rule : r && ds.length >= 3 && ds[ds.length - 1] - ds[0] >= 7 && ds.length >= could * c.share ? { days: wk, every: 0, clock: r.c, sure: r.clock } : rule;
        return out;
    }
    if (!rule) return out;
    out.rule = rule;
    // ② 没有排期:按规律往后推
    for (let d = r.last + 1; r.at(d) + c.graceMs < now; d++) if (r.ok(d)) out.missed++;
    if (out.missed) return out;
    // 集数正好到头、又没有证据说后面还有 → 不报日期,只说平时什么时候更
    const edge = num && !total && ((tm && tm.same && tm.n === num) || (!tm && meta.cat === 'anime' && /日本/.test(String(meta.area || '')) && COUR.indexOf(num) >= 0));
    if (edge) return out;
    let d = r.last + 1;
    while (!r.ok(d)) d++;
    out.next = { t: r.at(d), clock: r.clock, sure: !!total };
    for (d++; !r.ok(d);) d++;
    out.then = r.at(d);
    return out;
}
// 最近更新过的集和时刻,新的在前(各种写法都留着:页面拿「最新一集」来对是什么时候更的);同一集留最早的那次
function logOf(rows) {
    const by = new Map();
    for (const r of rows) {
        const e = parseEp(r.remarks);
        if (!e) continue;
        const k = e.sc + ordOf(e), old = by.get(k);
        if (!old || r.at < old[0]) by.set(k, [r.at, e.sc, e.n, e.p]);
    }
    return [...by.values()].sort((a, b) => b[0] - a[0]).slice(0, 24);
}

module.exports = { whenOf, parseEp, eventsOf, ruleOf, clockOf, slotOf, airT, AIR, wdOf, DEF };
