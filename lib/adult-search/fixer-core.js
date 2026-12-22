'use strict';
// [adult] 成人站本地错字 / 同音 / 拼音 / 女优名纠错核心(纯计算，零 IO，可跑在 worker 或 inline 测试)。
//
// 复用 main:lib/title-fix/core.js 的中文同音/模糊音/多字少字/拼音引擎，并针对成人搜索补强:
//   1. 严格内容安全(fail-closed): 任何被 policy.checkQuery 拦截的输入直接返回 null;
//      词典构建与输出都过 policy.checkQuery + policy.checkItem，绝不把违禁词纠错/泄露给用户;
//   2. 番号保护: 番号查询(SSIS-001 / FC2-123456 / MD-0315)不做错字替换，绝不把 SSIS-001 改成 SSIS-002;
//   3. 4 字母起的安全标签/分类拼音直达(wuma→无码、juru→巨乳、siwa→丝袜、heisi→黑丝、renqi→人妻、weiniang→伪娘、nvtong→女同…)，
//      避开所有英文成人词与厂牌前缀(milf/bdsm/anal/ssis/abp…);
//   4. 2 字标签/分类高频同音错字兜底(黑思→黑丝、无马→无码、人其→人妻、巨如→巨乳、微娘→伪娘…)，仅当原词在片库 0 命中时触发;
//   5. 罗马字女优名拼写纠错(Yui Hatno → Yui Hatano、Mikam Yua → Yua Mikami)，优先于纯拼音避免日文罗马字被误拆成中文;
//   6. 多词组合局部纠错(「三上悠雅 无码」→「三上悠亚 无码」、「黑思 伪娘」→「黑丝 伪娘」)。

const { createFixer, prep, simpleNorm, fuzzySyl } = require('../title-fix/core');
const REL = require('./relevance');

const CJK_RE = /\p{Script=Han}/u;
const HAN2_RE = /^\p{Script=Han}{2}$/u;
const LATIN_ONLY_RE = /^[a-z]+(?:\s+[a-z]+)*$/i;

// 绝不当成汉语拼音纠错的常见英文/成人/厂牌词(全小写)
const EN_GUARD = new Set([
    'milf', 'bdsm', 'anal', 'oral', 'porn', 'teen', 'asia', 'live', 'solo', 'vlog', 'swag', 'asmr',
    'java', 'hentai', 'lesbian', 'trans', 'cosplay', 'creampie', 'blowjob', 'massage', 'teacher',
    'student', 'school', 'office', 'nurse', 'maid', 'wife', 'mature', 'amateur', 'chinese', 'japan',
    'japanese', 'korean', 'western', 'uncensored', 'censored', 'leaked', 'subbed', 'anime', 'drama',
    'short', 'vertical', 'cumshot', 'facial', 'threesome', 'gangbang', 'public', 'uniform', 'stocking',
    'lingerie', 'fetish', 'bondage', 'femdom', 'footjob', 'handjob', 'titjob', 'deepthroat', 'squirt',
    'squirting', 'orgasm', 'pov', 'vr', 'uhd', 'hd', 'fhd', 'full', 'free', 'new', 'hot', 'best', 'top',
    'girl', 'girls', 'lady', 'woman', 'women', 'babe', 'model', 'idol', 'star', 'show', 'video', 'movie',
    'clip', 'clips', 'home', 'real', 'true', 'hard', 'soft', 'dark', 'deep', 'long', 'fast', 'slow',
    'sexy', 'cute', 'pretty', 'sweet', 'wild', 'crazy', 'dirty', 'naughty', 'secret', 'love', 'lust',
    'brazzers', 'naughtyamerica', 'blacked', 'tushy', 'vixen', 'realitykings', 'bangbros', 'mofos',
    'onlyfans', 'myfans', 'fansly', 'pornhub', 'xvideos', 'missav', 'javhd', 'carib', 'pondo', 'heyzo',
    's1', 'moodyz', 'ideapocket', 'prestige', 'madonna', 'attackers', 'fitch', 'kawaii', 'premium', 'wanz',
    'honnaka', 'faleno', 'dahlia', 'hunter', 'venus', 'oppai', 'sod', 'dmm', 'fc2', 'kbj',
]);

// 2~4 字高频中文词的拼音展开(每个字取首选/常见读音,最多产出 8 条组合防止多音字爆炸)
function pinyinStringsOf(hanWord) {
    const { readings } = REL.pyData();
    const chars = [...hanWord];
    if (chars.length < 2 || chars.length > 5 || !chars.every((c) => CJK_RE.test(c))) return [];
    let acc = [''];
    for (const c of chars) {
        const rs = readings.get(c);
        if (!rs || !rs.length) return [];
        const next = [];
        for (const pre of acc) {
            for (const r of rs.slice(0, 2)) {
                next.push(pre + r);
                if (next.length >= 12) break;
            }
            if (next.length >= 12) break;
        }
        acc = next;
    }
    return acc;
}

// Levenshtein 编辑距离(有上界提前退出,适合短罗马字女优名)
function editDist(a, b, maxD) {
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > maxD) return maxD + 1;
    let prev = new Uint16Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= la; i++) {
        const cur = new Uint16Array(lb + 1);
        cur[0] = i;
        let rowMin = cur[0];
        const ai = a.charCodeAt(i - 1);
        for (let j = 1; j <= lb; j++) {
            const cost = ai === b.charCodeAt(j - 1) ? 0 : 1;
            let v = prev[j] + 1;
            if (cur[j - 1] + 1 < v) v = cur[j - 1] + 1;
            if (prev[j - 1] + cost < v) v = prev[j - 1] + cost;
            // 相邻字符换位(Damerau-like 近似交给编辑距离 2)
            cur[j] = v;
            if (v < rowMin) rowMin = v;
        }
        if (rowMin > maxD) return maxD + 1;
        prev = cur;
    }
    return prev[lb];
}

// 构建成人站安全兜底词典 + 核心纠错器
//   opts: { rows: [{name, n}], tagTerms: [{name, n}], actresses: [{name, n}], adult }
function createAdultFixerCore(opts) {
    const o = opts || {};
    const A = o.adult || null;
    const P = A && A.policy ? A.policy : null;
    const T = A && A.title ? A.title : null;

    const termSafe = (s) => {
        if (typeof s !== 'string') return false;
        const t = s.trim();
        if (!t || t.length > 80) return false;
        if (!P) return true;
        try {
            if (P.checkQuery(t)) return false;
            if (typeof P.extraHit === 'function' && P.extraHit(t)) return false;
            return P.checkItem({ vod_name: t, type_name: '' }).ok;
        } catch (_) {
            return false;
        }
    };
    const isCodeLike = (s) => {
        if (!T || typeof T.searchVariants !== 'function') return false;
        try { return T.searchVariants(s).kind === 'code'; } catch (_) { return false; }
    };
    const isKnownLabel = (upper) => {
        if (!T) return false;
        try {
            return (typeof T.isJavLabel === 'function' && T.isJavLabel(upper)) ||
                   (typeof T.isCnPrefix === 'function' && T.isCnPrefix(upper));
        } catch (_) { return false; }
    };

    // 1. 合并安全词条喂给 core.createFixer
    const allRows = [];
    const safeTagTerms = [];
    for (const r of (o.tagTerms || [])) {
        if (!r || !termSafe(r.name)) continue;
        const name = String(r.name).trim();
        const n = Math.max(1, Math.min(60, Number(r.n) || 60));
        safeTagTerms.push({ name, s: prep(name).s, n });
        allRows.push({ name, n });
    }
    const latinActresses = [];   // 仅用于罗马字女优名拼写纠错
    const seenLatinAct = new Set();
    for (const a of (o.actresses || [])) {
        if (!a || !termSafe(a.name)) continue;
        const name = String(a.name).trim();
        const n = Math.max(1, Math.min(60, Number(a.n) || 20));
        allRows.push({ name, n });
        if (/^[A-Za-z][A-Za-z .'-]{3,40}$/.test(name)) {
            const low = name.toLowerCase().replace(/\s+/g, ' ').trim();
            const sq = low.replace(/[^a-z]/g, '');
            if (sq.length >= 5 && !seenLatinAct.has(sq)) {
                seenLatinAct.add(sq);
                latinActresses.push({ name, low, sq, words: low.split(' ').filter(Boolean), n });
            }
        }
    }
    for (const r of (o.rows || [])) {
        if (!r || typeof r.name !== 'string') continue;
        const name = r.name.trim();
        if (!name || name.length < 2 || name.length > 80) continue;
        if (!termSafe(name)) continue;
        allRows.push({ name, n: Math.max(1, Math.min(60, Number(r.n) || 1)) });
    }

    const core = createFixer(allRows);
    const exactSet = new Set();
    for (const r of allRows) {
        const sn = simpleNorm(r.name);
        if (sn.length >= 2) exactSet.add(sn);
    }
    // 2. 构建安全标签/分类拼音映射(支持 4 字母起如 wuma/juru/siwa/heisi/renqi/weiniang/nvtong)
    const tagPyMap = new Map();       // 精确拼音 → { to, n }
    const tagPyFuzzyMap = new Map();  // 模糊音拼音(如 guocan → 国产) → { to, n }
    const tag2Char = [];              // 2 字高频标签/分类 [{ name, c0, c1, n }]
    for (const t of safeTagTerms) {
        const chars = [...t.s];
        if (chars.length === 2 && HAN2_RE.test(t.s)) {
            if (!tag2Char.some((x) => x.name === t.name)) tag2Char.push({ name: t.name, c0: chars[0], c1: chars[1], n: t.n });
        }
        if (chars.length >= 2 && chars.length <= 4 && chars.every((c) => CJK_RE.test(c))) {
            for (const py of pinyinStringsOf(t.s)) {
                if (py.length < 4) continue;
                const up = py.toUpperCase();
                if (EN_GUARD.has(py) || isKnownLabel(up) || exactSet.has(py)) continue;
                const cur = tagPyMap.get(py);
                if (!cur || t.n > cur.n) tagPyMap.set(py, { to: t.name, n: t.n });
                // 单字模糊音变体(仅当长度 ≥ 5)
                if (py.length >= 5) {
                    const fz = chars.map((c) => {
                        const rs = REL.pyData().readings.get(c);
                        return rs && rs[0] ? fuzzySyl(rs[0]) : '';
                    }).join('');
                    if (fz.length >= 5 && fz !== py && !EN_GUARD.has(fz) && !isKnownLabel(fz.toUpperCase()) && !exactSet.has(fz)) {
                        const curF = tagPyFuzzyMap.get(fz);
                        if (!curF || t.n > curF.n) tagPyFuzzyMap.set(fz, { to: t.name, n: t.n });
                    }
                }
            }
        }
    }

    // 3. 罗马字女优名模糊纠错(处理 Yui Hatno → Yui Hatano, Mikam Yua → Yua Mikami 等)
    function fixLatinActress(raw) {
        const low = String(raw || '').toLowerCase().replace(/\s+/g, ' ').trim();
        const sq = low.replace(/[^a-z]/g, '');
        if (sq.length < 5 || sq.length > 36 || EN_GUARD.has(sq)) return null;
        if (seenLatinAct.has(sq)) return null;
        const qWords = low.split(' ').filter(Boolean);
        const maxD = sq.length <= 7 ? 1 : 2;
        let best = null;
        for (const a of latinActresses) {
            if (Math.abs(a.sq.length - sq.length) > maxD) continue;
            // 同词序拼写差 1-2 字母
            let d = editDist(sq, a.sq, maxD);
            // 姓/名颠倒(如 Hatno Yui ↔ Yui Hatano)
            if (d > maxD && qWords.length === 2 && a.words.length === 2) {
                const rev = qWords[1] + qWords[0];
                const d2 = editDist(rev, a.sq, maxD);
                if (d2 < d) d = d2;
            }
            if (d > 0 && d <= maxD) {
                const sim = 1 - d / Math.max(sq.length, a.sq.length);
                if (sim < 0.78) continue;
                const score = d - 0.12 * Math.log(1 + a.n);
                if (!best || score < best.score) best = { to: a.name, title: a.name, how: 'actress', cost: Math.round(d * 0.4 * 100) / 100, score };
            }
        }
        return best ? { to: best.to, title: best.title, how: best.how, cost: best.cost } : null;
    }

    // 4. 2 字高频标签/分类同音错字(黑思→黑丝、无马→无码、人其→人妻、巨如→巨乳、微娘→伪娘)
    function fixTwoCharTag(raw) {
        const p = prep(raw).s;
        if (!HAN2_RE.test(p)) return null;
        const [q0, q1] = [...p];
        let best = null;
        for (const t of tag2Char) {
            const s0 = REL.charSim(q0, t.c0), s1 = REL.charSim(q1, t.c1);
            // 要求恰好 1 字完全相同,另一字同音(0.78)或近音(0.55)
            const exact = (s0 === 1 ? 1 : 0) + (s1 === 1 ? 1 : 0);
            if (exact !== 1) continue;
            const other = s0 === 1 ? s1 : s0;
            if (other < 0.55) continue;
            const cost = other >= 0.75 ? 0.3 : 0.55;
            const score = cost - 0.05 * Math.log(1 + t.n);
            if (!best || score < best.score) best = { to: t.name, title: t.name, how: 'tag-typo', cost, score };
        }
        return best ? { to: best.to, title: best.title, how: best.how, cost: best.cost } : null;
    }

    // 5. 单词纠错入口
    function suggestOne(raw, variants) {
        const s = String(raw == null ? '' : raw).normalize('NFKC').trim();
        if (!s || s.length > 60) return null;
        if (!termSafe(s)) return null;
        if (isCodeLike(s)) return null;

        const sn = simpleNorm(s);
        if (sn.length < 2) return null;

        // 纯拉丁/拼音输入
        if (LATIN_ONLY_RE.test(s)) {
            const low = s.toLowerCase();
            const sq = low.replace(/\s+/g, '');
            if (EN_GUARD.has(sq) || isKnownLabel(sq.toUpperCase())) return null;
            // 若词库里精确存在(如已有英文名/厂牌/标签),无需纠错
            if (exactSet.has(sq)) return null;
            // (a) 优先查安全标签/分类拼音直达(支持 4 字母起: wuma / juru / siwa / heisi / weiniang / nvtong)
            const tp = tagPyMap.get(sq) || tagPyFuzzyMap.get(sq);
            if (tp && termSafe(tp.to)) {
                return { to: tp.to, title: tp.to, how: 'pinyin', cost: tagPyMap.has(sq) ? 0.1 : 0.25 };
            }
            // (b) 优先查罗马字女优名拼写纠错(避免 Yui Hatno / Mikam 被误解成中文拼音)
            const act = fixLatinActress(s);
            if (act && termSafe(act.to)) return act;
            // (c) 5 字母起走 core.js 纯拼音引擎(如 sanshangyouya → 三上悠亚, boduoyejieyi → 波多野结衣)
            if (sq.length >= 5 && !/[A-Z]{2}/.test(s)) {
                const r = core.suggest(sq, []);
                if (r && r.to && r.how === 'pinyin' && termSafe(r.to)) return r;
            }
            return null;
        }

        // 中文 / 中英混合: 先跑 core.js
        const r = core.suggest(s, variants || []);
        if (r && r.to && termSafe(r.to) && simpleNorm(r.to) !== sn) return r;

        // 2 字高频标签/分类错字兜底(仅当原词在核心词典里没有精确匹配时)
        if (HAN2_RE.test(prep(s).s) && !exactSet.has(sn)) {
            const r2 = fixTwoCharTag(s);
            if (r2 && termSafe(r2.to)) return r2;
        }
        return null;
    }

    // 6. 总入口(含多词组合局部纠错)
    function suggest(kw, variants) {
        const s = String(kw == null ? '' : kw).normalize('NFKC').replace(/\s+/g, ' ').trim();
        if (!s || s.length > 60) return null;
        if (!termSafe(s)) return null;
        if (isCodeLike(s)) return null;

        const direct = suggestOne(s, variants);
        if (direct && direct.to && termSafe(direct.to)) return direct;

        // 多词查询(2~3 词): 对未命中的单个词分别尝试纠错(如「三上悠雅 无码」→「三上悠亚 无码」、「heisi 伪娘」→「黑丝 伪娘」)
        const parts = s.split(' ').filter(Boolean);
        if (parts.length >= 2 && parts.length <= 3) {
            let changed = false, totalCost = 0, how = 'fuzzy';
            const outParts = [];
            for (const pt of parts) {
                const pSn = simpleNorm(pt);
                if (isCodeLike(pt) || (pSn.length >= 2 && exactSet.has(pSn))) {
                    outParts.push(pt);
                    continue;
                }
                const f = suggestOne(pt, []);
                if (f && f.to && simpleNorm(f.to) !== pSn) {
                    outParts.push(f.to);
                    changed = true;
                    totalCost += Number(f.cost) || 0.3;
                    if (f.how === 'pinyin') how = 'pinyin';
                } else {
                    outParts.push(pt);
                }
            }
            if (changed) {
                const joined = outParts.join(' ');
                if (simpleNorm(joined) !== simpleNorm(s) && termSafe(joined)) {
                    return { to: joined, title: joined, how, cost: Math.round(totalCost * 100) / 100 };
                }
            }
        }
        return null;
    }

    return { suggest, size: core.size, tagPySize: tagPyMap.size, actressSize: latinActresses.length };
}

// 从高频作品名中挖掘常见 2~6 字中文分段(女优名、厂牌、系列名等),作为 index-0 词条喂给 core.js
const SEG_SPLIT = /[\s【】\[\]()（）《》「」『』·•/|｜—\-:：,，。!！?？#~～+]+/u;
const SEG_HAN = /^[\p{Script=Han}]{2,6}$/u;
const SEG_STOP = new Set([
    '中文字幕', '高清完整', '完整版', '未删减', '最新流出', '独家首发', '精品推荐', '在线观看', '免费观看',
    '高清无码', '日本无码', '国产自拍', '欧美无码', '极品美女', '超清无码', '原版高清', '无码破解',
]);

function mineRecurringTerms(workRows, minCount, maxTerms) {
    const counts = new Map();
    const prefCounts = new Map();      // 开头连续汉字前缀(2~5字),挖掘无空格连写的中文女优/厂牌名(如「三上悠亚危险的…」)
    const prefNextMax = new Map();     // 每个前缀后面同一个字最多出现几次(分支多说明前缀是完整词边界)
    const prefNext = new Map();
    const mc = minCount || 12;
    for (const r of workRows || []) {
        const text = String(r && (r.clean || r.name) || '');
        if (!text) continue;
        const seen = new Set();
        const segs = text.split(SEG_SPLIT);
        for (const seg of segs) {
            if (!seg) continue;
            if (seg.length >= 2 && seg.length <= 6 && SEG_HAN.test(seg) && !SEG_STOP.has(seg) && !seen.has(seg)) {
                seen.add(seg);
                counts.set(seg, (counts.get(seg) || 0) + 1);
            }
        }
        // 扫描开头第一段长中文(如「三上悠亚危险的性交」)的 3~5 字前缀
        const lead = /^[\p{Script=Han}]{4,}/u.exec(text);
        if (lead) {
            const chars = [...lead[0]];
            for (let L = 3; L <= 5 && L < chars.length; L++) {
                const pre = chars.slice(0, L).join('');
                if (SEG_STOP.has(pre)) continue;
                prefCounts.set(pre, (prefCounts.get(pre) || 0) + 1);
                const nk = pre + '\u0000' + chars[L];
                const nv = (prefNext.get(nk) || 0) + 1;
                prefNext.set(nk, nv);
                if (nv > (prefNextMax.get(pre) || 0)) prefNextMax.set(pre, nv);
            }
        }
    }
    for (const [pre, c] of prefCounts) {
        if (c < Math.max(mc, 12)) continue;
        // 后续字符充分分叉(最常见下一字占比 ≤ 55%) → 是真正的词/人名边界而非更长词的半截
        if ((prefNextMax.get(pre) || 0) <= c * 0.55) {
            counts.set(pre, Math.max(counts.get(pre) || 0, c));
        }
    }
    const out = [];
    for (const [name, c] of counts) {
        if (c >= mc) out.push({ name, n: Math.min(58, 22 + Math.floor(Math.log2(c) * 6)) });
    }
    out.sort((a, b) => b.n - a.n);
    return out.slice(0, maxTerms || 8000);
}

// 从 adult.taxonomy / adult.tags 提取全部 featured 标签、同义词与分类名
function collectTagTerms(adult, tagsMod) {
    const out = [], seen = new Set();
    const add = (w, n) => {
        const s = String(w || '').trim();
        if (!s || s.length < 2 || s.length > 30 || seen.has(s)) return;
        seen.add(s);
        out.push({ name: s, n: n || 60 });
    };
    const manual = [
        '无码', '有码', '日本', '中字', '中文字幕', '探花', '约炮', '里番', '动漫', '欧美',
        '国产', '自拍', '传媒', '主播', '直播', '网红', '福利姬', '短视频', '竖屏', '三级',
        '伦理', '伪娘', '人妖', '女同', '男同', '同性', '人妻', '熟女', '巨乳', '制服',
        '黑丝', '白丝', '丝袜', '群交', '内射', '口交', '潮吹', '调教', '素人', '麻豆',
        '麻豆传媒', '天美传媒', '蜜桃传媒', '果冻传媒', '星空传媒', '精东影业', '糖心', '玩偶姐姐',
    ];
    for (const w of manual) add(w, 60);
    const X = adult && adult.taxonomy;
    if (X && Array.isArray(X.NAV_BUCKETS) && typeof X.bucketLabel === 'function') {
        for (const b of X.NAV_BUCKETS) {
            const lb = X.bucketLabel(b);
            if (!lb) continue;
            add(lb, 58);
            for (const part of lb.split(/[·・]/)) if ([...part].length >= 2) add(part, 58);
        }
    }
    const TG = tagsMod || (adult && adult.tags);
    if (TG && Array.isArray(TG.VOCAB)) {
        for (const t of TG.VOCAB) {
            if (!t || (typeof TG.isFeatured === 'function' ? !TG.isFeatured(t.id) : t.kind !== 'featured')) continue;
            add(t.label, 58);
            for (const sy of Array.isArray(t.syn) ? t.syn : []) add(sy, 52);
        }
    }
    return out;
}

module.exports = { createAdultFixerCore, mineRecurringTerms, collectTagTerms, EN_GUARD };
