'use strict';
// 🐢 搜索别被慢站拖住(server.js / api/index.js 共用)
//   一次搜索同时问几十个站,绝大多数 3 秒内就回了,总有一两个要等满 8 秒超时、甚至 30 秒。以前要等到最后一个站才算搜完:页面一直转着
//   「正在搜索」,没搜到的也要等到最后才说,「刷新线路」(前端最多等 20 秒)干脆失败。现在:
//   ① 四分之三的站回来了、再多等 3 秒,就当搜得差不多了(most):页面不再转圈。一条都还没搜到的多等一会儿,最多 12 秒。
//      剩下的慢站照样在问,晚到的线路照样发 —— 福盈的 4K 线路平时就要 8~10 秒,不能一刀切掉
//   ② 连着失败 3 次的站不再等它,但每次搜还是问一下,它一好就自动恢复
//   改了必跑 scripts/search-patience-test.mjs

const FAILS = 3;
const CACHED_MS = 20;   // 这么快就回来的是缓存,说明不了那个站现在是好的
const STREAM = { part: 0.75, graceMs: 3000, maxMs: 12000 };   // 流式搜索
const JSON_ALL = { maxMs: 15000 };                            // 一次给全的(刷新线路):晚到的补不了,多等一会儿

// 福盈的几条线路是同一个上游,好坏一起算
const groupOf = (key) => (/^kz_fy/.test(key) ? 'kz_fy' : String(key));

function createBook(o = {}) {
    const now = o.now || Date.now, setT = o.setTimeout || setTimeout, clearT = o.clearTimeout || clearTimeout;
    const log = o.log || (() => { });
    const fails = new Map();   // 站(福盈几条线路算一个)→ 连着失败了几次
    const isBad = (key) => (fails.get(groupOf(key)) || 0) >= FAILS;

    // 一次搜索。ask(site, fn) 问一个站;most = 该等的都回来了 / 只剩个别慢站 / 等到头了
    function watch(sites, opt = {}) {
        const bad = sites.filter((s) => isBad(s.key));
        // 一大半都不行:多半是自己的网络刚断过,不是那些站的问题 → 照常等
        const noWait = new Set(bad.length * 2 > sites.length ? [] : bad);
        const told = new Set();
        let left = sites.length - noWait.size, graceOver = false, over = false, graceT = null, fire;
        const few = opt.part ? Math.floor(left * (1 - opt.part)) : -1;
        const most = new Promise((r) => { fire = r; });
        const maxT = opt.maxMs ? setT(() => finish(), opt.maxMs) : null;
        function finish() {
            if (over) return;
            over = true;
            clearT(graceT); clearT(maxT);
            fire();
        }
        function check() { if (!left || (graceOver && (!opt.ready || opt.ready()))) finish(); }
        function back(site) {
            if (noWait.has(site)) return;
            left--;
            if (!graceT && left <= few) graceT = setT(() => { graceOver = true; check(); }, opt.graceMs);
            check();
        }
        // fn(tell):tell(true) = 真问到了(搜到 0 条也算)、tell(false) = 出错。不会抛:most 之后没人再等它,抛出去就是没人接的 rejection
        async function ask(site, fn) {
            const t0 = now(), g = groupOf(site.key);
            const tell = (ok) => {
                if (ok) {
                    if (now() - t0 < CACHED_MS) return;
                    if (isBad(site.key)) log(`${site.name} 恢复了`);
                    fails.delete(g);
                } else if (!told.has(g)) {   // 同一次搜索里同一个上游只记一次
                    told.add(g);
                    fails.set(g, (fails.get(g) || 0) + 1);
                    if (fails.get(g) === FAILS) log(`${site.name} 连着失败 ${FAILS} 次,先不等它(每次搜还会问,好了自动恢复)`);
                }
            };
            try { return await fn(tell); } catch (e) { log(`${site.name} 出错:${e && e.message}`); return []; } finally { back(site); }
        }
        check();
        return { ask, most };
    }
    return { watch, isBad };
}

module.exports = { createBook, groupOf, STREAM, JSON_ALL };
