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
//   find(kw, forms, full, suggest, twins) → null | { how, quiet?, list: [{ name, via? }] }   合起来:又名 → 打错字(core.js 的 suggest)→ 相近的;
//       搜得到的词也看有没有读音一样的另一部(core.js 的 twins,how = twin):正在更新的 / 原词没几个站有的才告诉用户,别的 quiet(只是一起搜,排后面)
//   aliases, docs }
const { prep, simpleNorm, stripNoise, fuzzySyl, soundStep, readings } = require('./core');

const CJK = /\p{Script=Han}/u;
const LETTER = /[\p{L}\p{N}]/u;
// 又名里的占位词,不是片名
const JUNK = /^(?:无|暂无|未知|内详|不详|更新中|完结|全集|正片|高清|国语|粤语|中字|英文|中文|其他|其它|未录入)$/;
const OPT = Object.freeze({ maxShare: 6, minScore: 0.7, limit: 3, recall: 500, enough: 4, hot: 3, aliasOnly: false });   // enough:几个站有才算「到处都有」;hot:最近几个站更新过才算「正在播」;aliasOnly:只认又名,不建找相近的倒排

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
    const hot = o.base.hot || [], skip = o.base.skip || [];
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
    if (!opt.aliasOnly) for (let i = 0; i < T; i++) if (CJK.test(deep[i]) && !skip[i]) { text.push(deep[i]); owner.push(i); via.push(null); }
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
    // 两个字有多像:一样 1、同音 0.75(有一边是不常用的读音 0.65)、前后鼻音 / 平翘舌 0.5、别的近音(n-l / f-h / r-l)0.35、不像 0。数字只认一样的(第一季 ≠ 第三季)
    const memoS = new Map();
    const like = (a, b) => {
        if (a === b) return 1;
        if (/\d/.test(a) || /\d/.test(b)) return 0;
        const k = a + b;
        let v = memoS.get(k);
        if (v !== undefined) return v;
        const ra = read.get(a), rb = read.get(b);
        v = !ra || !rb ? 0 : ra[0] === rb[0] ? 0.75 : ra.includes(rb[0]) || rb.includes(ra[0]) ? 0.65 : soundStep(ra[0], rb[0]) !== 1 ? 0 : ra[0][0] === rb[0][0] ? 0.5 : 0.35;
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
                    const g = s * Math.min(wq[i], (wq[i] + wt[j]) / 2);   // 只是同音的,片名那个字再少见也不加分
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
        let fill = Math.min(1, best / sumT);            // 片名里有多少是词里也有的
        if (best > sumQ - 0.13) fill = Math.max(fill, m / n);   // 打的字一个不少(后会期):多出来的那个字少不少见不影响(后会无期 / 后会友期一样像)
        return cover * (0.72 + 0.28 * fill);
    }
    // 不管字少不少见,打的字里有几成按顺序对得上(同音的算 0.75;n-l / f-h 这种不算):太低的说不清哪里像
    const near = (a, b) => { const v = like(a, b); return v < 0.5 ? 0 : v; };
    function plain(q, t) {
        let H = new Float64Array(t.length + 1);
        for (const c of q) {
            const H2 = new Float64Array(t.length + 1);
            for (let j = 0; j < t.length; j++) H2[j + 1] = Math.max(H2[j], H[j + 1], H[j] + near(c, t[j]));
            H = H2;
        }
        return H[t.length] / q.length;
    }
    // 打的最后几个字对不上,片名那边后面剩的字比它还多 = 从那里起是另一部(欢迎来到龙 ≠ 欢迎来到地狱;被遗忘的女儿 ~ 被遗忘的女童)
    function forks(q, t) {
        for (let x = q.length - 1; x >= 0; x--) for (let j = t.length - 1; j >= 0; j--) if (near(q[x], t[j])) return x < q.length - 1 && t.length - j > q.length - x;
        return true;
    }

    // 资源站按原文搜就搜得到(辛普森一家第三十 → 第三十八季)
    const direct = (kw) => { const d = simpleNorm(kw); return d.length >= 2 && !!o.base.raw && o.base.raw.includes(d); };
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
    // 片名就叫这个 / 以它开头 / 有一整段是它的,最近最多有几个站更新过(= 有没有正在播的);只是凑巧含着这几个字的不算
    function fresh(kw) {
        const d = prep(kw).s;
        let pos = d.length < 2 ? -1 : joined.indexOf(d), best = 0, seen = 0;
        while (pos >= 0 && seen < 300) { const i = titleAt(pos); if (hot[i] > best && (pos === off[i] || prep(names[i]).gap.has(pos - off[i]))) best = hot[i]; pos = joined.indexOf(d, off[i] + deep[i].length); seen++; }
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
            out.push({ name: /\d/.test(d) ? names[i] : baseName(i), n: pop[i], via: x.raw });   // 又名没写第几季的,片名也不带季数(机器猫 → 哆啦A梦)
        }
        return out.slice(0, opt.limit);
    }

    function begins(qs, t, i) {
        const extra = qs.length - t.length;
        return extra > 0 && extra < t.length && qs.startsWith(t) && !/[的之了]$/.test(t) && (t.length >= 4 || (t.length === 3 && (extra === 1 || !CJK.test(qs.slice(3)))))
            && (hot[i] >= opt.hot || support(names[i]) >= opt.enough);
    }
    // a 的字是不是按顺序都在 b 里
    function inOrder(a, b) { let k = 0; for (let x = 0; x < b.length && k < a.length; x++) if (b[x] === a[k]) k++; return k === a.length; }
    // 拿去搜的名字:去掉季数的那截(喜人奇妙夜3 → 喜人奇妙夜,三季都搜得到)
    function baseName(i) {
        const w = workOf(deep[i]);
        if (w.length < 3 || w.length >= deep[i].length || !deep[i].startsWith(w)) return names[i];
        return names[i].slice(0, prep(names[i]).end[w.length - 1]).trim();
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
            const total = s + 0.015 * Math.log(1 + pop[i]) + 0.02 * Math.log(1 + (hot[i] || 0)) - (v ? 0.06 : 0);   // 片名自己就像的排在靠又名像的前面
            if (skip[i]) return;
            const cur = by.get(w);
            if (!cur || total > cur.total) by.set(w, { i, score: s, total, via: v });
        };
        // 词越短越容易碰巧像:五个字起 0.7,四个字 0.8,三个字 0.82。靠又名像的,片名本身看不出关系,要更像才给:又名里原样有这个词,或者六个字起 0.75、五个字 0.8、再短 0.84
        const need = han >= 5 ? opt.minScore : han === 4 ? 0.8 : 0.82, needVia = han >= 6 ? 0.75 : han === 5 ? 0.8 : 0.84;
        const qs = q.join('');
        for (const [, k] of cand) {
            const t = text[k], v = via[k], i0 = v ? owner[k][0] : owner[k];
            let s = score(q, wq, sumQ, t);
            // 打的就是片名 / 又名,后面多打了几个字(漂流少年少年、什么意思夫妇去你的、雅典娜娜):片名占一大半才算,只有三个字的只许多一个字(出租车女孩 ≠ 出租车)
            const extra = q.length - t.length;
            // 一个字不多不少、每个字都同音(相逢周瑜中 = 相逢骤雨中)
            if (!extra && han >= 4 && q.every((c, x) => like(c, t[x]) >= 0.65)) s = Math.max(s, 0.84);
            // 片名的字一个不少、按顺序都在,只是中间多打了一个(换身遇着爱 → 换身遇爱)
            if (extra === 1 && t.length >= 4 && inOrder(t, qs)) s = Math.max(s, 0.8);
            if (begins(qs, t, i0) || (!v && begins(qs, workOf(t), i0))) s = Math.max(s, 0.84);
            else {
                // 正在播的放宽一点(你却爱着另一个 → 你却爱着一个他)
                if (s < need - (han >= 5 && hot[i0] >= opt.hot ? 0.02 : 0) || (v && s < needVia && !t.includes(qs))) continue;
                // 对得上的字不到七成的、第一个字就对不上又不够像的(继母的愿望 ≠ 父母的愿望)都不要;三个字的有一个字只是同音,就得是一整个片名(天少女 ≠ 甜橙少女;写真集 ≠ 又名「写珍集」的《千面珍宝金》)
                const p = plain(q, t);
                if (p < 0.7 || (s < 0.8 && !Array.from(t).some((c) => like(q[0], c) >= 0.65)) || (han === 3 && p < 1 && (v ? !deep[i0].includes(t) : t.length > 3))) continue;
                if (p < 0.85 && forks(q, t)) continue;   // 前面一大串都一样的不管(爱情与信仰之虐 → 爱情与信仰之第三者)
            }
            if (v) for (const i of owner[k]) put(i, s, v); else put(owner[k], s, null);
        }
        const list = [...by.values()].sort((a, b) => b.total - a.total), out = [], got = [];
        for (const x of list) {
            // 明显更像的那部在,差一截的就不凑数了;搜前面那个就会带出来的(相遇骤雨中：温柔的细雨)也不用再占一个
            if (x.total < list[0].total - 0.08 || out.length >= (limit || opt.limit)) break;
            const name = baseName(x.i), d = prep(name).s;
            if (got.some((g) => d.includes(g))) continue;
            const r = Object.assign({ name, n: pop[x.i], score: Math.round(x.score * 100) / 100 }, x.via && prep(x.via).s !== d ? { via: x.via } : {});
            const k = got.findIndex((g, y) => g.includes(d) && out[y].score <= r.score);   // 一样像的里短的那个更全(警是个大佬 / 警是个大佬(粤))
            if (k >= 0) { got[k] = d; out[k] = r; continue; }
            got.push(d);
            out.push(r);
        }
        return out;
    }

    // 搜得到的词,读音一样的另一部:「后会有期」有好几部老片,多半是想找正在播的《后会友期》
    //   告诉用户(排在一起)= 那部正在更新而搜的词不是,或者搜的词没几个站有、那部到处都有;
    //   别的只差一个字的(异人之下 → 一人之下、胜者为王 → 剩者为王)quiet:一起搜了排在后面,不提示;搜的词自己就正在播(后会友期)= 没打错,不加。
    //   只是近音的(前后鼻音 / 平翘舌)、三个字的、差两个字的(复仇者联盟 → 父愁者联盟),够不上「告诉用户」就不要
    function twin(f, twins) {
        const a = twins ? twins(f).filter((x) => x.n >= opt.enough || x.h >= opt.hot) : [];
        if (!a.length) return null;
        const n = support(f), h = fresh(f), short = prep(f).s.length <= 3;
        const tell = a.filter((x) => (x.h >= opt.hot && h < opt.hot) || (n < opt.enough && x.n >= opt.enough));
        if (tell.length) return { how: 'twin', list: tell.slice(0, 2) };
        const rest = short || h >= opt.hot ? [] : a.filter((x) => !x.near && x.diff === 1);
        return rest.length ? { how: 'twin', quiet: true, list: rest.slice(0, 2) } : null;
    }

    // 一次搜索该再搜哪些名字。forms = 服务器本来就会一起搜的写法(去掉季数 / 冒号前半截 / 原名…);full = 相近的也要(没登录的只给又名)
    //   · 原词在资源站里搜得到(≥4 个站有;索引的站少时按比例,见 worker.js 的 enough)→ 只看有没有读音一样的另一部:「活着」是好几部片的又名,加又名只会添乱
    //   · 只有零星几个站有 → 又名(「我们的蓝调时光」1 个站有,别的站都叫「我们的蓝调」)→ 读音一样的另一部
    //   · 一个站都没有 → 又名 → 打错字 → 相近的
    function find(kw, forms, full, suggest, twins) {
        const r = look(kw, forms, full, suggest, twins);
        // 片名最后的句号 / 冒号去掉再拿去搜:有的站没写(无声的回响.)
        if (r) for (const x of r.list) x.name = x.name.replace(/[\s.。·,，、:：]+$/, '') || x.name;
        return r;
    }
    function look(kw, forms, full, suggest, twins) {
        const more = (Array.isArray(forms) ? forms : []).filter((f) => f && f !== kw);
        const known = [kw, ...more].find((f) => support(f) > 0 || direct(f));
        if (support(kw) >= opt.enough) return full ? twin(kw, twins) : null;
        let a = alias(kw);
        if (!a.length && !known) for (const f of more) { const d = prep(f).s; if (d.length >= (CJK.test(d) ? 4 : 6)) { a = alias(f); if (a.length) break; } }
        if (a.length) return { how: 'alias', list: a };
        if (!full) return null;
        if (known) return twin(known, twins);
        const fix = suggest ? suggest(kw, more) : null, near = similar(kw);
        if (fix && fix.to) {
            const list = [fix.to, ...(fix.more || [])].map((name) => ({ name })), q = prep(kw).s, to = prep(fix.to).s;
            // 纠错和「又名」各有一个说法 → 两个都给:又名里原样有这个词的排前面(她的私心 → 又名「她的私心交易」的《攻略我的女上司》,纠错说是「她的私信」);
            // 又名只是比纠出来的词多几个字(权力的游戏前传剧)就不用了
            const x = near.find((y) => y.via && y.score >= 0.85);
            if (x && fix.cost > 0.2 && !prep(x.name).s.includes(to)) {
                const v = prep(x.via).s;
                if (v.includes(q)) return { how: 'similar', list: [x, ...list].slice(0, opt.limit) };
                if (!v.includes(to)) return { how: 'similar', list: [...list, x].slice(0, opt.limit) };
            }
            // 去掉「综艺 / 网络大电影」这些杂词就搜得到的:读音一样、正在更新的那部也带上
            const t = fix.how === 'noise' || fix.how === 'same' ? twin(fix.to, twins) : null;
            if (t && !t.quiet) list.push(...t.list);
            return { how: fix.how, list: list.slice(0, opt.limit), title: fix.title };
        }
        return near.length ? { how: 'similar', list: near } : null;
    }

    return { support, alias, similar, find, aliases: own.size, docs: N, _score: (a, b) => { const q = Array.from(prep(a).s), w = q.map(weight); return score(q, w, w.reduce((x, y) => x + y, 0), prep(b).s); }, _weight: weight };
}

module.exports = { createSimilar, splitAlias, simpleNorm };
