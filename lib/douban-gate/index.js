'use strict';
// 🚦 问豆瓣的唯一出口:「相关推荐」(lib/related)和「首页用豆瓣」(lib/home-douban)共用一个。
//   豆瓣按 IP 限速(2026-12-03 实测一分钟 10 来次就回 403),各排各的队加起来就超了 → 一个接一个问,平均每 gapMs 一次,
//   最多攒 2 次;被拒绝了就全停 pauseMs。按片名搜的接口管得更严(问多了回「要登录」,别的接口照常)→ 单独停 searchPauseMs。
//   不重试、不绕。
//
// createDoubanGate({ httpGet, log?, now?, sleep?, opts? })
//   httpGet(url, { headers, timeout }) → { status, data }     出错可以抛
// → { get(path) → 数据,
//     ready(n, isSearch) → 没人排队、没在歇着、现在就能连着问 n 次 }
//   出错抛 Error(code):refused 被拒 / paused 正歇着 / busy 排不上 / notfound 没有 / net 连不上

const DEF = Object.freeze({ gapMs: 10e3, queueMax: 40, queueWaitMs: 10 * 60e3, pauseMs: 5 * 60e3, searchPauseMs: 30 * 60e3, timeoutMs: 6000 });
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const API = 'https://m.douban.com/rexxar/api/v2/', REFERER = 'https://m.douban.com/';

function createDoubanGate(o) {
    const opts = Object.assign({}, DEF, (o && o.opts) || {});
    const log = o.log || (() => { });
    const now = o.now || Date.now;
    const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const fail = (code) => { const e = new Error(code); e.code = code; return e; };

    let pausedUntil = 0, searchPausedUntil = 0, waiting = 0, chain = Promise.resolve(), tokens = 2, tokAt = now();
    const refill = () => { tokens = Math.min(2, tokens + (now() - tokAt) / opts.gapMs); tokAt = now(); return tokens; };
    const paused = (isSearch) => now() < pausedUntil || (!!isSearch && now() < searchPausedUntil);

    function get(path) {
        const isSearch = path.startsWith('search/');
        const refuse = (what) => {
            if (isSearch) searchPausedUntil = now() + opts.searchPauseMs; else pausedUntil = now() + opts.pauseMs;
            log('豆瓣' + (isSearch ? '搜索' : '') + '回 ' + what + ',歇一会儿');
            return fail('refused');
        };
        if (paused(isSearch)) return Promise.reject(fail('paused'));
        if (waiting >= opts.queueMax) return Promise.reject(fail('busy'));
        waiting++;
        const queued = now();
        const run = chain.then(async () => {
            try {
                if (paused(isSearch)) throw fail('paused');
                if (now() - queued > opts.queueWaitMs) throw fail('busy');
                if (refill() < 1) { await sleep(Math.ceil((1 - tokens) * opts.gapMs)); refill(); }
                tokens = Math.max(0, tokens - 1);
                let r;
                try {
                    r = await o.httpGet(API + path, { headers: { 'User-Agent': UA, Referer: REFERER, Accept: 'application/json' }, timeout: opts.timeoutMs });
                } catch (e) {
                    const st = e && e.response && e.response.status;
                    if (st === 404) throw fail('notfound');
                    if (st) throw refuse(st);
                    throw fail('net');
                }
                if (r.status === 404) throw fail('notfound');
                if (r.status !== 200 || !r.data || typeof r.data !== 'object') throw refuse(r.status + '(不是数据)');
                return r.data;
            } finally { waiting--; }
        });
        chain = run.catch(() => { });
        return run;
    }
    return { get, ready: (n, isSearch) => !waiting && !paused(isSearch) && refill() >= n };
}

module.exports = { createDoubanGate, UA, REFERER };
