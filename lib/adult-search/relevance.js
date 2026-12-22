'use strict';
// [adult] 搜索相关性打分、同音/模糊相似度与流式相关性闸门(零 IO，供 catalog snapshot 与 adult-gate 共用)。
//
// 设计目标:
//   1. 同音/近音感知的窗口相似度 homophoneSimilar: 「三上悠雅」↔「三上悠亚」得分 ~0.94，远高于只撞前两字的无关片名(~0.50);
//   2. 本地目录排序 scoreCatalogRow: 精确片名 > 前缀 > 连续子串 > 多词全命中 > 纠错词命中 > 模糊/同音命中 > 线路数与时效兜底;
//   3. 实时流式相关性闸门 createLiveGate (改编自 main:lib/search-relevance):
//      - ignoresKeyword 自动识别"无视 ?wd= 每次吐最新 20 条"的站并整批丢弃;
//      - 分档放行: 3 档(精确片名/多词全命中/纠错词命中)立即出; 2 档(同音/错字/多词部分命中)在强命中不足 3 站或 2.5s 超时后放行;
//        1 档(仅简介命中)仅在完全无结果且 5s/结束时兜底; 0 档丢弃。

const RAW = require('../title-fix/data');

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HAN_RE = /\p{Script=Han}/u;
const DIGIT_RE = /^\d$/;

let _py = null;
function pyData() {
    if (_py) return _py;
    const readings = new Map();
    for (const part of RAW.PY.split(';')) {
        const i = part.indexOf(':');
        const syl = part.slice(0, i);
        for (const c of part.slice(i + 1)) {
            const a = readings.get(c);
            if (a) a.push(syl); else readings.set(c, [syl]);
        }
    }
    const t2s = new Map();
    const t = Array.from(RAW.T2S);
    for (let i = 0; i + 1 < t.length; i += 2) t2s.set(t[i], t[i + 1]);
    _py = { readings, t2s };
    return _py;
}

const fuzzySyl = (s) => s.replace(/^([zcs])h/, '$1').replace(/^[nr](?=[aeiouv])/, 'l').replace(/^f/, 'h').replace(/ng$/, 'n');

const cut = (s, n) => { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n) : t; };
const nfkc = (s) => { const t = String(s == null ? '' : s); try { return t.normalize('NFKC'); } catch (e) { return t; } };
function toSimple(s) {
    const { t2s } = pyData();
    let out = '';
    for (const ch of nfkc(s)) out += t2s.get(ch) || ch;
    return out;
}
function norm(s) {
    return toSimple(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
const words = (s) => toSimple(s).toLowerCase().match(/[a-z0-9]+/g) || [];
const people = (s) => toSimple(s).split(/[,，、\/&|;；]+/).map(norm).filter(Boolean);

// 两字符相似度: 相同 1.0、同音 0.78、近音 0.55、不同数字 0、其余 0
const _simMemo = new Map();
const _fzMemo = new Map();
function charSim(a, b) {
    if (a === b) return 1;
    if (DIGIT_RE.test(a) && DIGIT_RE.test(b)) return 0;
    const k = a + b;
    let v = _simMemo.get(k);
    if (v !== undefined) return v;
    v = 0;
    if (HAN_RE.test(a) && HAN_RE.test(b)) {
        const { readings } = pyData();
        const ra = readings.get(a), rb = readings.get(b);
        if (ra && rb) {
            if (ra.some((x) => rb.includes(x))) v = 0.78;
            else {
                let fa = _fzMemo.get(a);
                if (!fa) { fa = ra.map(fuzzySyl); _fzMemo.set(a, fa); }
                let fb = _fzMemo.get(b);
                if (!fb) { fb = rb.map(fuzzySyl); _fzMemo.set(b, fb); }
                if (fa.some((x) => fb.includes(x))) v = 0.55;
            }
        }
    }
    if (_simMemo.size > 150000) _simMemo.clear();
    _simMemo.set(k, v);
    return v;
}

// 滑动窗口最长公共子序列(纯字符版,用于拉丁/通用)
function similar(n, text) {
    const L = n.length;
    if (L < 3 || text.length < 2) return 0;
    const q = L > 24 ? n.slice(0, 24) : n;
    const t = text.length > 120 ? text.slice(0, 120) : text;
    const ql = q.length;
    let best = 0;
    const W = ql + 2;
    const steps = Math.max(1, t.length - W + 1);
    for (let i = 0; i < steps; i++) {
        const w = t.slice(i, i + W);
        let prev = new Array(w.length + 1).fill(0);
        for (let a = 0; a < ql; a++) {
            const row = [0];
            for (let b = 0; b < w.length; b++) row.push(q[a] === w[b] ? prev[b] + 1 : Math.max(prev[b + 1], row[b]));
            prev = row;
        }
        if (prev[w.length] > best) {
            best = prev[w.length];
            if (best >= ql) return 1;
        }
    }
    return best / ql;
}

// 同音/近音感知的滑动窗口相似度(0..1):
//   - 精确包含直接返回 1;
//   - 要求至少有一半字符(或 2 字词至少 1 字)精确相同,防止毫无关系的同音串误匹配;
//   - 对拉丁词额外支持词序互换(yui hatano ↔ hatano yui)。
function homophoneSimilar(qNorm, textNorm, qRaw, textRaw) {
    if (!qNorm || !textNorm) return 0;
    if (textNorm.includes(qNorm)) return 1;
    const hasCjk = CJK_RE.test(qNorm);
    if (!hasCjk) {
        if (qRaw && textRaw) {
            const qw = words(qRaw), tw = new Set(words(textRaw));
            if (qw.length >= 2 && qw.every((w) => w.length >= 2 && tw.has(w))) return 0.96;
        }
        return qNorm.length >= 4 ? similar(qNorm, textNorm) : 0;
    }
    const q = [...qNorm].slice(0, 20);
    const t = [...textNorm].slice(0, 100);
    const ql = q.length;
    if (ql < 2 || t.length < 2) return 0;
    const W = ql + 2;
    const steps = Math.max(1, t.length - W + 1);
    let best = 0;
    for (let i = 0; i < steps; i++) {
        const wl = Math.min(W, t.length - i);
        const prevS = new Float64Array(wl + 1);
        const prevE = new Uint8Array(wl + 1);
        for (let a = 0; a < ql; a++) {
            const qa = q[a];
            const curS = new Float64Array(wl + 1);
            const curE = new Uint8Array(wl + 1);
            for (let b = 0; b < wl; b++) {
                const cs = charSim(qa, t[i + b]);
                const diagS = prevS[b] + cs;
                const diagE = prevE[b] + (cs === 1 ? 1 : 0);
                let s = prevS[b + 1], e = prevE[b + 1];
                if (curS[b] > s) { s = curS[b]; e = curE[b]; }
                if (diagS > s) { s = diagS; e = diagE; }
                curS[b + 1] = s;
                curE[b + 1] = e;
            }
            prevS.set(curS);
            prevE.set(curE);
        }
        const needExact = ql <= 2 ? 1 : Math.ceil(ql * 0.5);
        if (prevE[wl] >= needExact) {
            const sc = prevS[wl] / ql;
            if (sc > best) {
                best = sc;
                if (best >= 0.99) return 1;
            }
        }
    }
    return Math.round(best * 1000) / 1000;
}

// 本地目录卡片相关性打分(高分在前):
//   qCtx = { raw, rawNorm, terms: [{ k, al }], fixNorm?, fixTerms? }
//   row  = { name, clean?, code?, bucket?, stags?, tags?, n_sites?, first_seen? }
function scoreCatalogRow(qCtx, row) {
    const name = String(row && row.name || '');
    const clean = String(row && row.clean || name);
    const nameNorm = norm(name);
    const cleanNorm = clean === name ? nameNorm : norm(clean);
    const rn = qCtx.rawNorm;
    const fn = qCtx.fixNorm || '';
    const stags = String((row && (row.stags != null ? row.stags : row.tags)) || '');
    const bucket = String(row && row.bucket || '');
    const hasTag = (id) => id && (stags.indexOf(',' + id + ',') >= 0 || stags === id || stags.startsWith(id + ',') || stags.endsWith(',' + id));

    let rel = 0;
    const rnLatin = !!rn && !CJK_RE.test(rn) && /^[a-z]+$/.test(rn);
    if (rn) {
        if (cleanNorm === rn || nameNorm === rn) rel = 1200;
        else if (rnLatin) {
            const ws = words(name);
            if (ws.includes(rn)) rel = 820;
            else if (ws.some((w) => w.startsWith(rn) && w.length <= rn.length + 3)) rel = 680;
            else if (nameNorm.includes(rn)) rel = 140;   // 英文词嵌在长词中间(如 heisi 在 SaiminSheisidou 中)降权让位给纠错词
        } else if (cleanNorm.startsWith(rn) || nameNorm.startsWith(rn)) rel = 920;
        else {
            const idx = cleanNorm.indexOf(rn);
            const idx2 = idx >= 0 ? idx : nameNorm.indexOf(rn);
            if (idx2 >= 0) rel = 720 + Math.max(0, 60 - Math.min(60, idx2));
        }
    }
    // 多词命中评分
    if (rel === 0 && Array.isArray(qCtx.terms) && qCtx.terms.length >= 2) {
        let hit = 0, titleHit = 0;
        for (const x of qCtx.terms) {
            if (nameNorm.includes(x.k)) { hit++; titleHit++; }
            else if (x.al && ((x.al.tag && hasTag(x.al.tag)) || (x.al.b && bucket === x.al.b))) hit++;
        }
        const ratio = hit / qCtx.terms.length;
        if (hit === qCtx.terms.length) rel = 660 + Math.round((titleHit / qCtx.terms.length) * 60);
        else if (ratio >= 0.6) rel = 220 + Math.round(ratio * 200) + Math.round((titleHit / qCtx.terms.length) * 40);
    }
    // 纠错词命中(高于嵌在长英文词中间的弱命中)
    if (rel < 500 && fn && fn !== rn) {
        let fRel = 0;
        if (cleanNorm === fn || nameNorm === fn) fRel = 740;
        else if (cleanNorm.startsWith(fn) || nameNorm.startsWith(fn)) fRel = 640;
        else if (nameNorm.includes(fn)) fRel = 560;
        else if (Array.isArray(qCtx.fixTerms) && qCtx.fixTerms.length >= 2) {
            let hit = 0;
            for (const x of qCtx.fixTerms) {
                if (nameNorm.includes(x.k) || (x.al && ((x.al.tag && hasTag(x.al.tag)) || (x.al.b && bucket === x.al.b)))) hit++;
            }
            if (hit === qCtx.fixTerms.length) fRel = 520;
        }
        if (fRel > rel) rel = fRel;
    }
    // 同音/模糊相似度兜底
    if (rel === 0 && rn) {
        const sim = homophoneSimilar(rn, nameNorm, qCtx.raw, name);
        const minSim = CJK_RE.test(rn) ? (rn.length <= 2 ? 0.85 : 0.72) : 0.80;
        if (sim >= minSim) rel = 240 + Math.round(sim * 260);
    }
    if (rel <= 0) return 0;
    const ns = Math.max(0, Number(row && row.n_sites) || 0);
    const fs = Number(row && row.first_seen) || 0;
    const siteBoost = Math.min(75, Math.round(Math.log1p(ns) * 24));
    const recBoost = fs > 1700000000000 ? Math.min(20, Math.floor((fs - 1700000000000) / (86400e3 * 30))) : 0;
    return rel + siteBoost + recBoost;
}

// 供模糊召回筛选的阈值(去掉无关噪声)
function fuzzyThreshold(qNorm) {
    if (!qNorm) return 1;
    if (!CJK_RE.test(qNorm)) return 0.80;
    const len = [...qNorm].length;
    if (len <= 2) return 0.85;
    if (len === 3) return 0.75;
    return 0.72;
}

// ---------- 实时搜索相关性闸门 ----------
function extra(it) {
    const x = {};
    if (it.vod_sub) x.s = cut(it.vod_sub, 160);
    if (it.vod_actor) x.a = cut(it.vod_actor, 200);
    if (it.vod_class) x.c = cut(it.vod_class, 120);
    if (it.vod_tag) x.g = cut(it.vod_tag, 120);
    if (it.vod_en) x.e = cut(it.vod_en, 80);
    return x;
}
function strip(it) {
    if (!it || it._x === undefined) return it;
    const o = Object.assign({}, it);
    delete o._x;
    return o;
}

// 构建搜索目标词列表 K: 第一个是用户输入,后续可追加纠错词(fix.to)或简繁变体
function keywords(kw, ...more) {
    const out = [], seen = new Set();
    const add = (w, opts) => {
        const raw = nfkc(w).trim();
        const n = norm(raw);
        if (!n || seen.has(n)) return;
        const cjk = CJK_RE.test(n);
        const main = !!(opts && opts.main);
        const isFix = !!(opts && opts.isFix);
        if (!main && !isFix && n.length < (cjk ? 2 : 3)) return;
        const toks = raw.split(/\s+/).map(norm).filter(Boolean).slice(0, 5);
        seen.add(n);
        out.push({ raw, n, cjk, toks, main, isFix });
    };
    add(kw, { main: true });
    for (const m of more) {
        if (!m) continue;
        if (typeof m === 'object' && !Array.isArray(m) && typeof m.to === 'string') {
            add(m.to, { isFix: true });
        } else {
            for (const w of Array.isArray(m) ? m : [m]) add(w, {});
        }
    }
    return out;
}

function levelOf(it, k) {
    const name = norm(it.vod_name);
    if (!name) return 0;
    const x = it._x || {};
    const sub = x.s != null ? x.s : it.vod_sub;
    const actor = x.a != null ? x.a : it.vod_actor;
    const cls = x.c != null ? x.c : it.vod_class;
    const tag = x.g != null ? x.g : it.vod_tag;
    const en = x.e != null ? x.e : it.vod_en;
    const wideFields = [it.vod_name, sub, actor, it.type_name, cls, tag].filter((f) => f != null && f !== '');
    const wideHay = wideFields.map(norm).join('|');
    const n = k.n;

    // 多词查询(如「黑丝 女同」「三上悠亚 中字」)
    if (k.toks.length >= 2) {
        let hit = 0;
        for (const t of k.toks) {
            if (!t) continue;
            if (!CJK_RE.test(t) && t.length <= 3) {
                if (wideFields.some((f) => words(f).includes(t))) hit++;
            } else if (wideHay.includes(t)) {
                hit++;
            }
        }
        if (hit === k.toks.length) return 3;
        if (hit >= Math.ceil(k.toks.length * 0.6)) return 2;
        if (it.vod_content) {
            const fullHay = wideHay + '|' + norm(cut(it.vod_content, 1500));
            let ch = 0;
            for (const t of k.toks) if (fullHay.includes(t)) ch++;
            if (ch === k.toks.length) return 1;
        }
        return 0;
    }

    // 单词查询
    if (!k.cjk && n.length <= 3) {
        return wideFields.some((f) => words(f).includes(n)) ? 3 : 0;
    }
    if (name.includes(n)) return 3;
    if (sub && norm(sub).includes(n)) return 3;
    if (!k.cjk && en && norm(en).includes(n)) return 3;
    if (it.type_name && norm(it.type_name) === n) return 3;
    if (tag && norm(tag).includes(n)) return 3;
    if (cls && norm(cls).includes(n)) return 3;
    if (actor && n.length >= 2) {
        const ps = people(actor);
        if (ps.some((p) => p === n || (k.cjk && n.length >= 2 && p.includes(n)))) return 3;
    }
    // 2 档: 同音 / 错字 / 拉丁词序互换
    const sim = homophoneSimilar(n, name, k.raw, it.vod_name);
    if (sim >= fuzzyThreshold(n)) return 2;
    if (n.includes(name) && name.length >= (k.cjk ? 3 : 5) && name.length * 2 >= n.length) return 2;
    // 1 档: 仅简介命中
    if ((k.cjk || n.length >= 4) && it.vod_content && norm(cut(it.vod_content, 1500)).includes(n)) return 1;
    return 0;
}

function levels(items, K) {
    return items.map((it) => {
        let best = 0;
        for (const k of K) {
            const l = levelOf(it, k);
            if (l > best) best = l;
            if (best === 3) break;
        }
        return best;
    });
}

// 搜什么都回同一批最新片的站(无视 ?wd=): 整批都是 0 档且和上次不同关键词结果重合 ≥80% → 丢弃
const lastZero = new Map();
function ignoresKeyword(siteKey, q, items) {
    if (!items || items.length < 10) return false;
    const ids = new Set(items.map((i) => String(i && i.vod_id)));
    const prev = lastZero.get(siteKey);
    if (!prev || prev.q !== q) lastZero.set(siteKey, { q, ids, was: prev && prev.ids });
    if (lastZero.size > 500) lastZero.delete(lastZero.keys().next().value);
    const cmp = prev ? (prev.q !== q ? prev.ids : prev.was) : null;
    if (!cmp) return false;
    let same = 0;
    for (const id of ids) if (cmp.has(id)) same++;
    return same >= ids.size * 0.8;
}

const ENOUGH = 3;

function createLiveGate(o) {
    const K = o.K || [], send = o.send;
    const setT = o.setTimeout || setTimeout, clearT = o.clearTimeout || clearTimeout;
    const held = { 2: [], 1: [] };
    const names = new Set(), strongSites = new Set();
    let sent = 0, open = 3, done = false;
    const out = (items) => {
        if (!items.length) return;
        sent += items.length;
        send(items.map(strip));
    };
    const flush = (lv) => { const a = held[lv]; held[lv] = []; out(a); return a.length; };
    const timers = [
        setT(() => { if (!done && !sent && K.length) { open = 2; flush(2); } }, o.similarAfterMs || 2500),
        setT(() => { if (!done && !sent && K.length) { open = 1; flush(2); flush(1); } }, o.mentionAfterMs || 5000),
    ];
    timers.forEach((t) => { if (t && t.unref) t.unref(); });

    function push(siteKey, items) {
        if (done || !items || !items.length) return;
        if (!K.length) return out(items);
        const lv = levels(items, K), now = [];
        const dead = lv.every((l) => l === 0) && ignoresKeyword(siteKey, K[0].n, items);
        if (dead) return;
        items.forEach((it, i) => {
            const l = lv[i];
            if (l === 0) return;
            const tagged = Object.assign({}, it, { _rel: l });
            const nm = norm(it.vod_name);
            if (l === 3) {
                names.add(nm);
                strongSites.add(siteKey);
                if (open < 3) open = 3;
                now.push(tagged);
            } else if (l >= open || names.has(nm)) {
                now.push(tagged);
            } else {
                held[l].push(tagged);
            }
        });
        out(now);
    }

    function end() {
        if (done) return;
        done = true;
        timers.forEach((t) => clearT(t));
        for (const l of [2, 1]) {
            const a = held[l].filter((it) => names.has(norm(it.vod_name)));
            if (a.length) { held[l] = held[l].filter((it) => !names.has(norm(it.vod_name))); out(a); }
        }
        if (strongSites.size < ENOUGH) flush(2);
        if (!sent) flush(1);
    }
    return { push, end };
}

function filterLive(list, K) {
    const by = new Map(), out = [];
    for (const it of list || []) {
        const sk = it && it.site_key || '';
        if (!by.has(sk)) by.set(sk, []);
        by.get(sk).push(it);
    }
    const g = createLiveGate({ K, send: (a) => { out.push(...a); }, setTimeout: () => null, clearTimeout: () => { } });
    for (const [k, a] of by) g.push(k, a);
    g.end();
    return out;
}

module.exports = {
    pyData, fuzzySyl, toSimple, norm, words, charSim, similar, homophoneSimilar,
    scoreCatalogRow, fuzzyThreshold, extra, strip, keywords, levelOf, levels,
    ignoresKeyword, createLiveGate, filterLive, _reset: () => lastZero.clear(),
};
