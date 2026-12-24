'use strict';
// 🎬 问 TMDB 走哪个地址:两个官方域名(+ 站长自己配的反代)自动切换。
//
// 为什么:代码里原来写死 api.themoviedb.org,它在国内被 DNS 污染 —— 2026-12-24 从国内电信 / 联通 / 移动宽带和
//   阿里云 / 腾讯云机房各测了一批,25 个点只有 2 个连得上;TMDB 自己的另一个域名 api.tmdb.org 25 个点全通,回的数据一样。
//   所以服务器放在国内也能直接用,不用先去搭反代。
//
// 做法:先问排第一的地址;1.2 秒还没回,就同时再问下一个,谁先答用谁(连接被拒这种立刻失败的,立刻换下一个)。
//   答得上来的那个记 6 小时,这期间直接先问它;6 小时后按默认顺序再试一次 —— 官方文档只写了 api.themoviedb.org,
//   另一个哪天停了会自己换回来。
//   回 401 / 404 这类「是 TMDB 在说话,只是没有」的照原样抛出去,不换地址;回 5xx、网页、连不上才换。
//   timeout 是从头到尾一共给多久(换了地址也不重新算),到点全部掐掉。
//
// createTmdbHost({ http, key, proxyUrl?, log?, now?, opts? })
//   http(config) → { status, headers, data }          = axios 本身
//   key() / proxyUrl() → 字符串                        每次现取
// → { get(path, params, { timeout, proxyFirst }) → 数据,
//     image(size, file, { timeout }) → 流式响应(axios 的 response,data 是流) }

const DEF = Object.freeze({
    hosts: ['https://api.themoviedb.org/3', 'https://api.tmdb.org/3'], imgHost: 'https://image.tmdb.org',
    hedgeMs: 1200, imgHedgeMs: 3000, keepMs: 6 * 3600e3, timeoutMs: 8000, imgTimeoutMs: 10000,
});

const hostOf = (u) => { try { return new URL(u).host; } catch (e) { return String(u); } };
const isJson = (r) => /\bjson\b/i.test(String((r && r.headers && r.headers['content-type']) || ''));

function createTmdbHost(o) {
    const opts = Object.assign({}, DEF, (o && o.opts) || {});
    const now = o.now || Date.now;
    const log = o.log || (() => { });
    const proxy = () => String((o.proxyUrl && o.proxyUrl()) || '').trim().replace(/\/+$/, '');

    // 上次是谁答上来的:用途 → { base, until }
    const last = new Map();
    function order(kind, list) {
        const p = last.get(kind);
        if (!p) return list;
        if (now() >= p.until) { last.delete(kind); return list; }
        return list.includes(p.base) ? [p.base].concat(list.filter((b) => b !== p.base)) : list;
    }
    function won(kind, base, first) {
        if (base === first) return;   // 排第一的答的:不用记(记着的还没到期,或者本来就是默认的)
        const p = last.get(kind), same = p && p.base === base;   // 一起问的好几个都换过去了:日志只写一次
        last.set(kind, { base, until: now() + opts.keepMs });
        if (!same) log(hostOf(first) + ' 连不上或太慢,改用 ' + hostOf(base));
    }

    // 按顺序问,慢了就加问下一个,第一个答上来的赢;其余的掐掉
    //   start(base, signal) → 响应;fatal(err) = 这个错误换地址也没用,直接抛
    function race(bases, start, hedgeMs, timeoutMs, fatal) {
        return new Promise((resolve, reject) => {
            const ctls = [];
            let next = 0, live = 0, done = false, timer = null, firstErr = null;
            const settle = (fn, v, keep) => {
                if (done) return;
                done = true;
                clearTimeout(timer); clearTimeout(end);
                ctls.forEach((c, i) => { if (i !== keep) c.abort(); });
                fn(v);
            };
            const end = setTimeout(() => {
                const e = firstErr || new Error('timeout of ' + timeoutMs + 'ms exceeded');
                if (!e.code) e.code = 'ECONNABORTED';
                settle(reject, e, -1);
            }, timeoutMs);
            const launch = () => {
                clearTimeout(timer);
                if (done || next >= bases.length) return;
                const i = next++, ctl = new AbortController();
                ctls.push(ctl);
                live++;
                if (next < bases.length) timer = setTimeout(launch, hedgeMs);
                Promise.resolve().then(() => start(bases[i], ctl.signal)).then((r) => {
                    // 晚到的那份不要了;是流的话关掉,别占着连接
                    if (done) { try { if (r && r.data && r.data.destroy) r.data.destroy(); } catch (e) { /* 已经关了 */ } return; }
                    settle(resolve, { r, base: bases[i] }, i);
                }, (e) => {
                    if (done) return;
                    live--;
                    if (fatal(e)) return settle(reject, e, -1);
                    if (!firstErr || (!firstErr.response && e && e.response)) firstErr = e;
                    if (next < bases.length) launch();
                    else if (!live) settle(reject, firstErr, -1);
                });
            };
            launch();
        });
    }

    // 问 TMDB 接口。proxyFirst = 先走站长配的反代(没配就没区别);反代不通也会换到官方域名
    async function get(path, params, q) {
        const p = proxy(), proxyFirst = !!(p && q && q.proxyFirst), via = p ? [p + '/api/3'] : [];
        const list = proxyFirst ? via.concat(opts.hosts) : opts.hosts.concat(via);
        const kind = proxyFirst ? 'api+' : 'api', bases = order(kind, list);
        const timeout = (q && q.timeout) || opts.timeoutMs;
        const { r, base } = await race(bases, async (b, signal) => {
            const res = await o.http({ url: b + path, method: 'GET', params: Object.assign({}, params, { api_key: o.key() }), timeout, signal });
            if (!res.data || typeof res.data !== 'object') throw Object.assign(new Error(hostOf(b) + ' 回的不是数据'), { code: 'EBADDATA' });
            return res;
        }, opts.hedgeMs, timeout, (e) => !!(e && e.response && e.response.status < 500 && isJson(e.response)));
        won(kind, base, bases[0]);
        return r.data;
    }

    // 拉海报 / 剧照。配了反代先走反代,不通再直连;没配就直连,慢了再连一次(移动宽带上 image.tmdb.org 时通时不通,换个节点常常就通)
    async function image(size, file, q) {
        const p = proxy(), list = p ? [p, opts.imgHost] : [opts.imgHost];
        let bases = order('img', list);
        if (bases.length < 2) bases = bases.concat(bases);
        const timeout = (q && q.timeout) || opts.imgTimeoutMs;
        const { r, base } = await race(bases, (b, signal) => o.http({ url: b + '/t/p/' + size + '/' + file, method: 'GET', responseType: 'stream', timeout, signal }),
            opts.imgHedgeMs, timeout, (e) => !!(e && e.response && e.response.status === 404));
        won('img', base, bases[0]);
        return r;
    }

    return { get, image };
}

module.exports = { createTmdbHost };
