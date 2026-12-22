'use strict';
// 🧲 按别名 / 按相似度找片名(纯计算,在 worker.js 的线程里跑)
//
//   资源站的搜索是 LIKE '%词%':名字不一样、少一个「的」、错一两个字,就什么都没有。这里不靠一条条规则,靠两样东西:
//   ① 别名:资源站详情里自带的「又名」(lib/title-alias 收进片库)。搜的词就是某部片的又名 → 直接知道资源站管它叫什么;
//   ② 相似度:把词和片名都看成「一串带权重的字 + 读音」来比 —— 越少见的字越重(「占卜」重、「的」轻),所以少打一个「的」几乎不扣分,
//      打成同音字扣一点,打错一个字扣掉那个字的分量。先用倒排表召回最像的几百个,再逐个对齐算 0~1 的分,够像的按分数给出来。
//
// createSimilar({ base: createFixer(rows).tables, aliases: [{ name, sub }] }) → {
//   support(kw)          → 片名里含这个词的,最多有几个站有(0 = 片库里没有)
//   alias(kw)            → [{ name, n, via }]            又名就是这个词的片(站多的在前,最多 3 部);片名 / 又名只差一个「的」的也算
//   similar(kw, limit?)  → [{ name, n, score, via? }]    相近的片名(via = 是靠哪个又名像的)
//   find(kw, forms, full, suggest) → null | { how, list: [{ name, via? }] }   三样合起来:又名 → 打错字(core.js 的 suggest)→ 相近的
//   aliases, docs }
const { prep, simpleNorm, stripNoise, fuzzySyl, readings } = require('./core');

const CJK = /\p{Script=Han}/u;
const LETTER = /[\p{L}\p{N}]/u;
// 又名里的占位词,不是片名
const JUNK = /^(?:无|暂无|未知|内详|不详|更新中|完结|全集|正片|高清|国语|粤语|中字|英文|中文|其他|其它|未录入)$/;
const OPT = Object.freeze({ maxShare: 6, minScore: 0.7, limit: 3, recall: 500, enough: 4, aliasOnly: false });   // aliasOnly:只认又名,不建找相近的倒排

// 名字后面注明是哪里的叫法:爱在黎明破晓时(台)、XX（港/台）
const PLACE = /\s*[（(](?:中国)?(?:台湾|香港|澳门|大陆|内地|台|港|澳|陆|新加坡|马来西亚|豆友译名|央视译名|译名)(?:\s*[\/、]\s*(?:台湾|香港|台|港|澳|陆|新|马))*[)）]/g;
// 「又名」整串 → 一个个名字。/ | ; 换行一定是隔开的;逗号、顿号可能是片名自己的(你好，李焕英)→ 整段和拆开的都留
function splitAlias(sub) {
    const out = new Set();
    for (const part of String(sub == null ? '' : sub).replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(PLACE, '/').split(/[\/|;；\r\n\t]+|\s{2,}/)) {
        const p = part.replace(/^(?:又名|别名|原名|外文名|英文名)\s*[:：]\s*/, '').trim();
        if (!p) continue;
        out.add(p);
        if (/[,，、]/.test(p)) for (const q of p.split(/[,，、]+/)) if (q.trim()) out.add(q.trim());
    }
    return [...out].filter((a) => a.length <= 60 && !JUNK.test(a));
}

// 「的 / 之 / 了」多一个少一个还是同一个名字(疯狂石头 = 《疯狂的石头》,亲爱的占卜师 = 又名「亲爱占卜师」);去掉以后太短的不算
function loose(d) { const x = d.replace(/[的之了の]/g, ''); return x.length >= 4 ? x : d; }

// 一部片去掉季数 / 语言这些尾巴:同一部的第一季、第二季、国语只算一个结果
function workOf(deep) {
    return stripNoise(deep.replace(/第?\d+[季部集期]?$/, '')).replace(/第?\d+[季部集期]$/, '') || deep;
}

function createSimilar(o) {
    const opt = Object.assign({}, OPT, o.opts || {});
    const read = readings();
    const { names, pop, deep, at, joined, off, titleAt } = o.base;   // 片名表:和纠错共用一份
    const T = names.length;

    // ---------- 又名:名字 → 哪几部(同一个又名挂在很多部片上的是分类词 / 杂词,不要) ----------
    const own = new Map();
    for (const r of o.aliases || []) {
        const i = at.get(prep(r && r.name).s);
        if (i == null) continue;
        for (const a of splitAlias(r.sub)) {
            const d = prep(a).s;
            if (d === deep[i] || d.length < 2 || !LETTER.test(d)) continue;
            if (!CJK.test(d) && d.length < 4) continue;
            const x = own.get(d);
            if (x) { if (x.t.length <= opt.maxShare && !x.t.includes(i)) x.t.push(i); }
            else own.set(d, { t: [i], raw: a });
        }
    }
    for (const [d, x] of own) if (x.t.length > opt.maxShare) own.delete(d);
    // 去掉「的」以后的名字 → 原来那条又名 / 那部片(只记带「的」的;同名的留站最多的)
    const soft = new Map(), softT = new Map();
    for (const [d, x] of own) { const l = loose(d); if (l !== d && !own.has(l) && !soft.has(l)) soft.set(l, x); }
    for (let i = 0; i < T; i++) { const l = loose(deep[i]); if (l !== deep[i] && !(pop[softT.get(l)] >= pop[i])) softT.set(l, i); }

    // ---------- 比较对象:片名 + 又名(有汉字的才比相似度) ----------
    const text = [], owner = [], via = [];
    if (!opt.aliasOnly) for (let i = 0; i < T; i++) if (CJK.test(deep[i]) && !/预告/.test(names[i])) { text.push(deep[i]); owner.push(i); via.push(null); }
    if (!opt.aliasOnly) for (const [d, x] of own) if (CJK.test(d) && d.length >= 3 && d.length <= 40) { text.push(d); owner.push(x.t); via.push(x.raw); }
    const N = text.length;
    // 倒排:字 → 哪些文本;读音 → 哪些文本
    const build = (keysOf) => {
        const cnt = new Map();
        for (let i = 0; i < N; i++) for (const k of keysOf(text[i])) cnt.set(k, (cnt.get(k) || 0) + 1);
        const out = new Map(), pos = new Map();
        for (const [k, n] of cnt) { out.set(k, new Int32Array(n)); pos.set(k, 0); }
        for (let i = 0; i < N; i++) for (const k of keysOf(text[i])) { const p = pos.get(k); out.get(k)[p] = i; pos.set(k, p + 1); }
        return out;
    };
    const syl = (c) => { const r = read.get(c); return r ? fuzzySyl(r[0]) : null; };
    const chars = build((s) => new Set(s));
    const sounds = build((s) => { const x = new Set(); for (const c of s) { const y = syl(c); if (y) x.add(y); } return x; });
    // 字的分量:越少见越重,压到 0.25~1(「的」约 0.25,「占」「卜」接近 1)
    const LN = Math.log(N + 1);
    const memoW = new Map();
    const weight = (c) => {
        let w = memoW.get(c);
        if (w === undefined) { const x = chars.get(c); w = Math.max(0.25, Math.min(1, (LN - Math.log((x ? x.length : 0) + 1)) / (LN * 0.72) - 0.12)); memoW.set(c, w); }
        return w;
    };
    // 两个字有多像:一样 1、同音 0.75、近音 0.5、不像 0。数字只认一样的(第一季 ≠ 第三季)
    const memoS = new Map();
    const like = (a, b) => {
        if (a === b) return 1;
        if (/\d/.test(a) || /\d/.test(b)) return 0;
        const k = a + b;
        let v = memoS.get(k);
        if (v !== undefined) return v;
        const ra = read.get(a), rb = read.get(b);
        v = !ra || !rb ? 0 : ra.some((x) => rb.includes(x)) ? 0.75 : ra.some((x) => rb.some((y) => fuzzySyl(x) === fuzzySyl(y))) ? 0.5 : 0;
        if (memoS.size > 200000) memoS.clear();
        memoS.set(k, v);
        return v;
    };

    // 对齐打分:0~1。按顺序对上的字的分量 ÷ 词的总分量,中间断开、片名多出来的字各扣一点
    function score(q, wq, sumQ, t) {
        const m = q.length, n = t.length;
        const wt = new Float64Array(n);
        let sumT = 0;
        for (let j = 0; j < n; j++) { wt[j] = weight(t[j]); sumT += wt[j]; }
        // H = 到这里为止最好的分;D = 这一步对上了(连着对上不扣断开的分)
        let H = new Float64Array(n + 1), Mt = new Float64Array(n + 1);
        const GAP = 0.12;
        let best = 0;
        for (let i = 0; i < m; i++) {
            const H2 = new Float64Array(n + 1), M2 = new Float64Array(n + 1);
            for (let j = 0; j < n; j++) {
                const s = like(q[i], t[j]);
                let v = 0;
                if (s > 0) {
                    const g = s * (wq[i] + wt[j]) / 2;
                    const cont = Mt[j] > 0 ? Mt[j] + g : 0;            // 前一个字也对上了
                    const jump = H[j] + g - (H[j] > 0 ? GAP : 0);      // 中间断过
                    v = Math.max(cont, jump, g);
                }
                M2[j + 1] = v;
                H2[j + 1] = Math.max(H2[j], H[j + 1], v);
                if (H2[j + 1] > best) best = H2[j + 1];
            }
            H = H2; Mt = M2;
        }
        const cover = Math.min(1, best / sumQ);
        const fill = Math.min(1, best / sumT);          // 片名里有多少是词里也有的
        return cover * (0.72 + 0.28 * fill);
    }

    // 片名里含这个词的,最多有几个站有(到 enough 就不再数)
    function support(kw) {
        const d = prep(kw).s;
        if (d.length < 2) return 0;
        let pos = joined.indexOf(d), best = 0, seen = 0;
        while (pos >= 0 && seen < 300 && best < opt.enough) {
            const i = titleAt(pos);
            if (pop[i] > best) best = pop[i];
            pos = joined.indexOf(d, off[i] + deep[i].length);
            seen++;
        }
        return best;
    }

    function alias(kw) {
        const d = prep(kw).s;
        if (d.length < 2) return [];
        let x = own.get(d);
        if (!x) {   // 只差一个「的」:先认片名,再认又名(又名有填错的:《疯狂的麦咭》的又名里写着「疯狂的石头」)
            const l = loose(d), t = [l !== d ? at.get(l) : undefined, softT.get(l)].filter((i) => i !== undefined && !deep[i].includes(d)).sort((a, b) => pop[b] - pop[a])[0];
            if (t !== undefined) return [{ name: names[t], n: pop[t] }];
            x = own.get(l) || soft.get(l);
        }
        if (!x) return [];
        const seen = new Set(), out = [];
        for (const i of x.t.slice().sort((a, b) => pop[b] - pop[a] || deep[a].length - deep[b].length)) {
            const w = workOf(deep[i]);
            if (seen.has(w) || deep[i].includes(d)) continue;   // 片名里本来就含这个词的,原词就搜得到
            seen.add(w);
            out.push({ name: names[i], n: pop[i], via: x.raw });
        }
        return out.slice(0, opt.limit);
    }

    const acc = new Float32Array(N);
    function similar(kw, limit) {
        const q = Array.from(prep(kw).s).slice(0, 40);
        const han = q.filter((c) => CJK.test(c)).length;
        if (han < 3 || !N) return [];
        const wq = q.map(weight), sumQ = wq.reduce((a, b) => a + b, 0);
        // 召回:字一样加满分、读音一样加一半
        const touched = [];
        const add = (list, w) => { if (list) for (const i of list) { if (acc[i] === 0) touched.push(i); acc[i] += w; } };
        const doneC = new Set(), doneS = new Set();
        let max = 0;
        q.forEach((c, k) => {
            if (!doneC.has(c)) { doneC.add(c); add(chars.get(c), wq[k] * 0.6); max += wq[k] * 0.6; }
            const y = syl(c);
            if (y && !doneS.has(y)) { doneS.add(y); add(sounds.get(y), wq[k] * 0.4); max += wq[k] * 0.4; }
        });
        const floor = max * 0.38;
        let cand = [];
        for (const i of touched) { if (acc[i] >= floor) cand.push([acc[i] / (max + 0.05 * text[i].length), i]); acc[i] = 0; }
        if (cand.length > opt.recall) { cand.sort((a, b) => b[0] - a[0]); cand = cand.slice(0, opt.recall); }
        // 精排
        const by = new Map();
        const put = (i, s, v) => {
            const w = workOf(deep[i]);
            const total = s + 0.015 * Math.log(1 + pop[i]) - (v ? 0.02 : 0);
            const cur = by.get(w);
            if (!cur || total > cur.total) by.set(w, { i, score: s, total, via: v });
        };
        for (const [, k] of cand) {
            const s = score(q, wq, sumQ, text[k]);
            if (s < opt.minScore) continue;
            if (via[k]) for (const i of owner[k]) put(i, s, via[k]); else put(owner[k], s, null);
        }
        // 词越短越容易碰巧像:五个字起 0.7,四个字 0.8,三个字 0.82
        const need = han >= 5 ? 0 : han === 4 ? 0.8 : 0.82;
        const out = [...by.values()].filter((x) => x.score >= need).sort((a, b) => b.total - a.total);
        if (!out.length) return [];
        // 明显更像的那部在,差一截的就不凑数了
        return out.filter((x) => x.total >= out[0].total - 0.12).slice(0, limit || opt.limit)
            .map((x) => Object.assign({ name: names[x.i], n: pop[x.i], score: Math.round(x.score * 100) / 100 }, x.via ? { via: x.via } : {}));
    }

    // 一次搜索该再搜哪些名字。forms = 服务器本来就会一起搜的写法(去掉季数 / 冒号前半截 / 原名…);full = 相近的也要(没登录的只给又名)
    //   · 原词在资源站里搜得到(≥4 个站有;索引的站少时按比例,见 worker.js 的 enough)→ 什么都不加:「活着」是好几部片的又名,加了只会添乱
    //   · 只有零星几个站有 → 只看又名(「我们的蓝调时光」1 个站有,别的站都叫「我们的蓝调」)
    //   · 一个站都没有 → 又名 → 打错字 → 相近的
    function find(kw, forms, full, suggest) {
        const more = (Array.isArray(forms) ? forms : []).filter((f) => f && f !== kw);
        if (support(kw) >= opt.enough) return null;
        const known = [kw, ...more].some((f) => support(f) > 0);
        let a = alias(kw);
        if (!a.length && !known) for (const f of more) { const d = prep(f).s; if (d.length >= (CJK.test(d) ? 4 : 6)) { a = alias(f); if (a.length) break; } }
        if (a.length) return { how: 'alias', list: a };
        if (!full || known) return null;
        const fix = suggest ? suggest(kw, more) : null, near = similar(kw);
        if (fix && fix.to) {
            // 纠错和「又名」各有一个说法、又名那边很像(她的私心 → 又名「她的私心交易」的《攻略我的女上司》,纠错说是「她的私信」)→ 两个都给
            const x = near.find((y) => y.via && y.score >= 0.85);
            if (x && fix.cost > 0.2 && !prep(x.name).s.includes(prep(fix.to).s)) return { how: 'similar', list: [x, { name: fix.to }] };
            return { how: fix.how, list: [{ name: fix.to }], title: fix.title };
        }
        return near.length ? { how: 'similar', list: near } : null;
    }

    return { support, alias, similar, find, aliases: own.size, docs: N, _score: (a, b) => { const q = Array.from(prep(a).s), w = q.map(weight); return score(q, w, w.reduce((x, y) => x + y, 0), prep(b).s); }, _weight: weight };
}

module.exports = { createSimilar, splitAlias, simpleNorm };
