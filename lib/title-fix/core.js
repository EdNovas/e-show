'use strict';
// 🔤 搜索纠错核心(纯计算,不碰数据库 / 网络):拿片名库(片名 + 几个站有)找「用户其实想搜的那部」。
//
// 为什么要它:资源站的搜索是 LIKE '%词%',差一个字就什么都搜不到。2026-12 线上搜不到的 334 个词里,能救的主要是:
//   同音字(后会友期 / 海贼玩 / 东城猎凶)、繁体(綜藝玩很大)、数字写法(妖神记第1季 / 斗罗大陆Ⅱ / 辛普森37)、
//   多打或少打字(完美骗子 / 我家那闺女吧 / 汪汪队 恐龙岛)、片名后面带的杂词(再婚皇后韩剧 / 女犯罪史[影视解说|剧情解说|电影解说] / 我们这一家国语)、
//   打的拼音(xihongshi / fenqichanlin / bowugua / 我的有罪zhi)。
//   别的译名(药师少女的独语 → 药屋少女的呢喃)这里不猜,又名库里有的由 similar.js 认,再没有就交给「让 AI 找找」。
//
// createFixer(rows, o?) → { suggest(kw, variants, again?) → null | { to, title, how, cost, more }, twins(kw) → [{ name, n, h, near, diff }], initials(kw) → [片名], standing(kw) → { n, h, mid }, size, tables }
//   rows: [{ name, n, h, t }]   n = 几个站有这个片名(越多越像大家要找的那部),h = 最近 45 天几个站更新过(正在播 / 刚上的),t = 分类
//   suggest 默认只在「这个词在片名库里一部都对不上」时才给;again = 对上的只是别的片名中间的几个字(见 standing),照样找。to = 片名库里原样的写法(拿去资源站搜),title = 那部片的全名,
//     more = 差不多一样像的另外几部(最多 2 个),weak = 只差一处但不是同音的(oneOff),由 similar.js 和相近的片名放在一起给
//   twins = 搜得到的词,读音一样的另一部片(后会有期 → 正在播的《后会友期》);给不给、要不要提示由 similar.js 定
//   initials = 打的是首字母(hhyq → 后会有期、后会友期):别的路都找不到时才用
//   how: 'same'(繁简 / 数字 / 标点写法不同)、'noise'(去掉后面的杂词)、'fuzzy'(同音字 / 多字少字)、'sound'(整个词读音一样 / 近音)、'pinyin'(打的拼音)
//
// 规则要点(改之前先跑 scripts/title-fix-test.mjs):
//   · 比较前两边都做一样的归一:全角半角 / 大小写 / 繁转简 / 罗马数字 / 「第三季」→「第3季」/「三十七」→「37」,去掉空白标点和零宽字符
//   · 逐字比:同一个字 0,数字写法 0.05,同音 0.3(有一边是不常用的读音 0.4),近音 0.6(前后鼻音 / 平翘舌 / n-l / f-h / r-l,只许差一处),别的字 1(两头的字不许);数字对不上不许(第一季 ≠ 第三季);
//     漏打片名里的字 0.65 起(连着漏 0.15 一个),挨着数字的第 / 季 / 部 0.1;查询里多打的字只认语气字 / 重复的字 / 挨着数字的第季部;
//     用户自己打了空格 / 标点的地方,片名中间可以跳过任意多字(汪汪队 恐龙岛 → 汪汪队立大功大电影3：勇闯恐龙岛)
//   · 收不收:总分 ≤ 0.15×字数+0.2,至少一半的字一模一样;整字换掉 8 个字起才许一个(天高利益 ≠ 最高利益),再短的走 oneOff(首字母要对得上,或者那部到处都有 / 正在播);
//     短词只许错一处;3 个字的只认片名开头;从片名中间开始对的第一个字得一模一样
//   · 另一条路「整词同音」(soundAlike):每个字都同音 / 近音、字数一样,同音字再多也收(花椒西施 → 花轿喜事);
//     5 个字以内要对上整个片名或标点隔开的一整段(我的世界 ≠ 我的师姐是大佬)。两条路取差得少的
//   · 首字母(byInitials):打的是字母 → 首字母正好是它的整个片名(xzjcf → 现在就出发),四个字母起可以只打了片名开头(hlbt → 哈利·波特);
//     打的是汉字 → 只许一个字光是首字母一样(oneOff:莲花路 → 莲花楼),只看首字母的话 高圆圆 = 光与影、周星驰 = 甄嬛传
//   · 同样像的几段取站多的、在片名开头的、最近还在更新的;返回片名里对上的那一段(天才眼睛 → 天才眼镜,资源站搜它能出天才眼镜狗)
//   · 宁可不给也别给不沾边的(2026-12-25 用户:「过分纠错了」「不需要匹配乱七八糟的」):球赛 / 写真番号 / 预告片不当候选;
//     只有一个音的拼音(xiong)不拆;两个字的同音只认正在播的或到处都有的整个片名(狂标 → 狂飙),两个字的近音不认(僵视 ≠ 监视)

const RAW = require('./data');

// ---------- 读音表 / 繁简表 ----------
let _py = null;
function pyData() {
    if (_py) return _py;
    const readings = new Map();   // 字 → [读音]
    for (const part of RAW.PY.split(';')) {
        const i = part.indexOf(':');
        const syl = part.slice(0, i);
        for (const c of part.slice(i + 1)) {
            const a = readings.get(c);
            if (a) a.push(syl); else readings.set(c, [syl]);
        }
    }
    // 多音字:最常用的读音放最前(readings.get(c)[0]),别的是「不常用的读音」
    for (const part of String(RAW.MAIN || '').split(';')) {
        const i = part.indexOf(':');
        if (i < 0) continue;
        const syl = part.slice(0, i);
        for (const c of part.slice(i + 1)) { const a = readings.get(c), k = a ? a.indexOf(syl) : -1; if (k > 0) { a.splice(k, 1); a.unshift(syl); } }
    }
    const t2s = new Map();
    const t = Array.from(RAW.T2S);
    for (let i = 0; i + 1 < t.length; i += 2) t2s.set(t[i], t[i + 1]);
    _py = { readings, t2s };
    return _py;
}

let _syls = null;
const SYLS = () => _syls || (_syls = RAW.PY.split(';').map((p) => p.slice(0, p.indexOf(':'))));
// 近音(和输入法的模糊音一样):zh/ch/sh → z/c/s,n / r → l,f → h,ang/eng/ing/ong → an/en/in/on
const fuzzySyl = (s) => s.replace(/^([zcs])h/, '$1').replace(/^[nr](?=[aeiouv])/, 'l').replace(/^f/, 'h').replace(/ng$/, 'n');
// 两个读音差几处容易混的地方:声母(平翘舌 / n-l / f-h / r-l)算一处,前后鼻音算一处;别的地方不一样 = 9
function soundStep(x, y) {
    if (x === y) return 0;
    if (fuzzySyl(x) !== fuzzySyl(y)) return 9;
    const ini = (s) => (/^(?:[zcs]h|[b-df-hj-np-tv-z])?/.exec(s) || [''])[0];
    return (ini(x) !== ini(y) ? 1 : 0) + (/ng$/.test(x) !== /ng$/.test(y) ? 1 : 0);
}

// ---------- 归一 ----------
const ROMAN = { 'Ⅰ': '1', 'Ⅱ': '2', 'Ⅲ': '3', 'Ⅳ': '4', 'Ⅴ': '5', 'Ⅵ': '6', 'Ⅶ': '7', 'Ⅷ': '8', 'Ⅸ': '9', 'Ⅹ': '10', 'Ⅺ': '11', 'Ⅻ': '12' };
const CN_DIGIT = { '零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
const NUM_EQ = { '零': '0', '〇': '0', '一': '1', '二': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9', '两': '2' };
// 「三十七」「十二」「一百零五」→ 数字;认不出就原样
function cnNumber(s) {
    let total = 0, cur = 0, seen = false;
    for (const c of s) {
        if (c in CN_DIGIT) { cur = CN_DIGIT[c]; seen = true; }
        else if (c === '十') { total += (cur || 1) * 10; cur = 0; seen = true; }
        else if (c === '百') { total += (cur || 1) * 100; cur = 0; seen = true; }
        else return null;
    }
    return seen ? String(total + cur) : null;
}
const KEEP = /[\p{L}\p{N}]/u;
// 返回 { s: 归一后的字串, at: [每个字在原文里的起点], end: [终点], gap: Set(这个位置前面原文有空白 / 标点) }
// 夹在汉字中间的 ASCII 罗马数字(斗罗大陆II绝世唐门)
const ASCII_ROMAN = { I: '1', II: '2', III: '3', IV: '4', V: '5', VI: '6', VII: '7', VIII: '8', IX: '9', X: '10' };
// plain = true:数字不换算(按首字母找时用:「十二封信」是 sefx,不是 12fx)
function prep(raw, plain) {
    const py = pyData();
    const src = String(raw == null ? '' : raw).replace(/(?<=\p{Script=Han})(VIII|VII|VI|IV|IX|III|II|I|V|X)(?=\p{Script=Han}|[\s:：·]|$)/giu, (m) => ASCII_ROMAN[m.toUpperCase()]);
    const chars = [];   // { c, a, b }
    let gapNext = false;
    const gapAt = [];
    for (let i = 0; i < src.length;) {
        const cp = src.codePointAt(i), w = cp > 0xffff ? 2 : 1;
        let piece = src.slice(i, i + w);
        if (ROMAN[piece]) piece = ROMAN[piece];
        else if (cp >= 0x2170 && cp <= 0x217b) piece = ROMAN[String.fromCodePoint(cp - 0x10)];
        let n = piece;
        try { n = piece.normalize('NFKC'); } catch (e) { /* 原样 */ }
        for (const ch0 of n) {
            const ch = (py.t2s.get(ch0) || ch0).toLowerCase();
            if (!KEEP.test(ch)) { gapNext = true; continue; }
            if (gapNext && chars.length) gapAt.push(chars.length);
            gapNext = false;
            chars.push({ c: ch, a: i, b: i + w });
        }
        i += w;
    }
    // 中文数字:带十 / 百的一串(三十七 / 十二)整串换成数字;「第三季 / 第二部」里的单个数字也换
    const out = [], gapSet = new Set();
    const gapIdx = new Set(gapAt);
    for (let k = 0; k < chars.length;) {
        if (gapIdx.has(k)) gapSet.add(out.length);
        const c = chars[k].c;
        if (!plain && (c in CN_DIGIT || c === '十' || c === '百')) {
            let e = k;
            while (e < chars.length && (chars[e].c in CN_DIGIT || chars[e].c === '十' || chars[e].c === '百') && !(e > k && gapIdx.has(e))) e++;
            const run = chars.slice(k, e).map((x) => x.c).join('');
            const prev = k > 0 ? chars[k - 1].c : '', next = e < chars.length ? chars[e].c : '';
            // 「第四」在词尾 / 空格前也当季数(神探狄仁杰第四)
            const season = prev === '第' && (/^[季部集期章]$/.test(next) || e === chars.length || gapIdx.has(e));
            const val = (run.length >= 2 && /[十百]/.test(run)) || season ? cnNumber(run) : null;
            if (val != null) {
                for (const d of val) out.push({ c: d, a: chars[k].a, b: chars[e - 1].b });
                k = e;
                continue;
            }
        }
        out.push(chars[k]);
        k++;
    }
    return { s: out.map((x) => x.c).join(''), at: out.map((x) => x.a), end: out.map((x) => x.b), gap: gapSet };
}
// 片名索引(lib/title-index)那套简单归一:资源站按原文 LIKE 搜,这一层对得上 = 原词本来就搜得到
const simpleNorm = (s) => { let t = String(s == null ? '' : s); try { t = t.normalize('NFKC'); } catch (e) { /* 原样 */ } return t.toLowerCase().replace(/[\s\p{P}\p{S}\p{Cf}]+/gu, ''); };

// ---------- 逐字比 ----------
const CJK = /\p{Script=Han}/u;
function makeCharCost() {
    const { readings } = pyData();
    const memo = new Map();
    // 阿拉伯数字也按读音算同音(星辰变第嗣季 → 第4季)
    const DIGIT_PY = { 0: ['ling'], 1: ['yi'], 2: ['er', 'liang'], 3: ['san'], 4: ['si'], 5: ['wu'], 6: ['liu'], 7: ['qi'], 8: ['ba'], 9: ['jiu'] };
    const readOf = (c) => readings.get(c) || DIGIT_PY[c];
    const isNum = (c) => /\d/.test(c) || c in NUM_EQ;
    return function cost(q, t) {
        if (q === t) return 0;
        if (NUM_EQ[q] === t || NUM_EQ[t] === q) return 0.05;
        // 数字对不上 = 不是这一季 / 这一部:不许换(皇家律师 第一季 ≠ 第三季)
        if (isNum(q) && isNum(t)) return Infinity;
        const k = q + t;
        let v = memo.get(k);
        if (v !== undefined) return v;
        v = 1;
        const rq = readOf(q), rt = readOf(t);
        if (rq && rt) {
            if (rq[0] === rt[0]) v = 0.3;                                      // 同音
            else if (rq.includes(rt[0]) || rt.includes(rq[0])) v = 0.4;        // 有一边是不常用的读音(古月 → 古乐);两边都不常用的不算(传奇 ≠ 专辑)
            else if (soundStep(rq[0], rt[0]) === 1) v = 0.6;                   // 只有一处容易混:前后鼻音 / 平翘舌 / n-l / f-h / r-l
        }
        if (memo.size > 200000) memo.clear();
        memo.set(k, v);
        return v;
    };
}

// ---------- 首字母 ----------
// 一个字的首字母按常用读音算;两种读法都常见的字两个都认(重生 cs / 重案 za、降妖 xy / 降落 jl)
const TWO_WAYS = new Set('重长行乐传朝曾调弹降率藏');
const _ini = new Map();
function initialsOf(c) {
    let v = _ini.get(c);
    if (v === undefined) {
        const r = pyData().readings.get(c);
        v = r ? [...new Set((TWO_WAYS.has(c) ? r : r.slice(0, 1)).map((s) => s[0]))] : /[a-z\d]/.test(c) ? [c] : [];
        _ini.set(c, v);
    }
    return v;
}
// 几个字 → 首字母串(有两种读法的字会有好几串,最多 6 串);有认不出读音的字 → []
function initialsOfAll(cs) {
    let out = [''];
    for (const c of cs) { const o = initialsOf(c); if (!o.length) return []; out = out.flatMap((k) => o.map((x) => k + x)).slice(0, 6); }
    return out;
}

// ---------- 拼音:一段字母能不能拼成片名里从 j 开始的几个字 ----------
// 前后鼻音 / 平翘舌打反(fen = feng、zi = zhi,反过来也行)每处 0.2,n / l 打反 0.3;最后一个字可以只打一半(saibopengk;线上没打完就搜的比打反的多)。
// 返回 [{ e: 结束位置, c: 差多少 }]。打了一半的那截自己就是一个完整的音(yueyu 的 yu)→ 多半就是打完了,当「一半」要多扣(粤语 / 越狱排在「乐园」前面)
const _forms = new Map();
function pyForms(r) {
    let out = _forms.get(r);
    if (out) return out;
    const heads = [[r, 0]], h = r.replace(/^([zcs])(h?)/, (m, a, b) => (b ? a : a + 'h'));
    if (h !== r) heads.push([h, 0.2]);
    if (/^[nl]/.test(r)) heads.push([(r[0] === 'n' ? 'l' : 'n') + r.slice(1), 0.3]);
    out = [];
    for (const [x, c] of heads) {
        out.push([x, c]);
        const g = /ng$/.test(x) ? x.slice(0, -1) : /n$/.test(x) ? x + 'g' : null;   // zhonguo = zhongguo 也在这里
        if (g) out.push([g, c + 0.2]);
    }
    _forms.set(r, out);
    return out;
}
let _isSyl = null;
const isSyl = (s) => (_isSyl || (_isSyl = new Set(SYLS()))).has(s);
function pinyinEnds(run, title, j, last) {
    const { readings } = pyData();
    const best = new Map();   // 结束位置 → 差得最少的
    let steps = 0;
    (function go(off, k, c) {
        if (off === run.length) { if (k > j && !(best.get(k) <= c)) best.set(k, c); return; }
        if (k >= title.length || ++steps > 400) return;
        const rs = readings.get(title[k]);
        if (!rs) return;
        for (let x = 0; x < rs.length; x++) {
            for (const [form, fc] of pyForms(rs[x])) {
                const c2 = c + fc + (x ? 0.1 : 0);   // 不常用的读音排后面
                if (run.startsWith(form, off)) go(off + form.length, k + 1, c2);
                else if (last && form.length > run.length - off && form.startsWith(run.slice(off))) go(run.length, k + 1, c2 + (isSyl(run.slice(off)) ? 0.15 : 0.05));
            }
        }
    })(0, j, 0);
    return [...best].map(([e, c]) => ({ e, c }));
}

// ---------- 对齐:查询词整段对上片名里的一段(片名前后多出来的不算) ----------
// units: [{ c } | { p: 拼音串, last }],gap: Set(这个单元前面用户打了空格 / 标点 → 片名可以跳过任意多字)
// 返回 { cost, a, b, strong, subs, ins } 或 null
//   · 查询词里多打的字只认:语气字(吧 / 的 / 之…,5 个字起)、和前一个字重复(库洛米米)、挨着数字的第 / 季 / 部 —— 别的字不许当多打的扔掉,
//     否则「满星之日」会被改成「满之日」、「韩国限制」改成「韩国制」
//   · 第一个和最后一个字不许整字换掉(两头都对不上的不算像)
const SOUND_Q = /^[\p{Script=Han}\d]+$/u;   // 整词同音只认汉字(和数字)
const GAP_OPEN = 0.5, GAP_EXT = 0.15, SEASON_CH = /^[第季部]$/, DIGIT = /^\d$/, FILLER = /^[的之了吧啊呢呀哦嘛么]$/, VERB = /^[到着过]$/;   // 到 / 着 / 过 也可以多打(欢迎来到龙 → 欢迎来龙餐馆),但算错两处:别的地方就不许再错了
function align(units, gap, title, cc, limit) {
    const m = units.length, n = title.length;
    const INF = 1e9;
    const z = { strong: 0, subs: 0, ins: 0, del: 0, dev: 0 };
    const row = () => ({ v: new Array(n + 1).fill(INF), s: new Array(n + 1).fill(0), t: new Array(n + 1).fill(null) });
    // 状态:M = 这一步对上(或换字 / 拼音),D = 这一步是多打的字
    let M = row(), D = row();
    for (let j = 0; j <= n; j++) { M.v[j] = 0; M.s[j] = j; M.t[j] = z; }   // 片名前面多出来的不算
    for (let i = 0; i < m; i++) {
        const u = units[i], edge = i === 0 || i === m - 1;
        // 上一个单元结束在 j 的最好状态
        const B = row();
        for (let j = 0; j <= n; j++) {
            if (M.v[j] <= D.v[j]) { B.v[j] = M.v[j]; B.s[j] = M.s[j]; B.t[j] = M.t[j]; }
            else { B.v[j] = D.v[j]; B.s[j] = D.s[j]; B.t[j] = D.t[j]; }
        }
        if (i > 0) {
            if (gap.has(i)) {
                // 用户打了空格的地方:片名中间随便跳
                for (let j = 1; j <= n; j++) if (B.v[j - 1] < B.v[j]) { B.v[j] = B.v[j - 1]; B.s[j] = B.s[j - 1]; B.t[j] = B.t[j - 1]; }
            } else {
                // 漏打片名里的字:开一段 0.5+0.15,接着漏每字 0.15;第 / 季 / 部 / 集 每个 0.1 且不算一次漏打
                let gv = INF, gs = 0, gt = null;
                for (let j = 1; j <= n; j++) {
                    // 第 / 季 / 部 只在挨着数字时算季数(次第花开的「第」不是)
                    const sea = SEASON_CH.test(title[j - 1]) && (DIGIT.test(title[j] || '') || DIGIT.test(title[j - 2] || ''));
                    const open = B.v[j - 1] + (sea ? 0.1 : GAP_OPEN + GAP_EXT);
                    const ext = gv + (sea ? 0.1 : GAP_EXT);
                    if (open <= ext) { gv = open; gs = B.s[j - 1]; const t = B.t[j - 1] || z; gt = sea ? t : { strong: t.strong, subs: t.subs, ins: t.ins + 1, del: t.del, dev: t.dev + 1 }; }
                    else gv = ext;
                    if (gv < B.v[j]) { B.v[j] = gv; B.s[j] = gs; B.t[j] = gt; }
                }
            }
        }
        const nM = row(), nD = row();
        if (u.p != null) {
            for (let j = 0; j < n; j++) {
                if (B.v[j] >= INF) continue;
                for (const r of pinyinEnds(u.p, title, j, u.last)) {
                    const v = B.v[j] + r.c;
                    if (v < nM.v[r.e]) { const t = B.t[j] || z; nM.v[r.e] = v; nM.s[r.e] = i === 0 ? j : B.s[j]; nM.t[r.e] = { strong: t.strong + (r.e - j), subs: t.subs, ins: t.ins, del: t.del, dev: t.dev + (r.c >= 0.15 ? 1 : 0) }; }
                }
            }
        } else {
            for (let j = 1; j <= n; j++) {
                if (B.v[j - 1] >= INF) continue;
                const c = cc(u.c, title[j - 1]);
                if (c >= 1 && edge) continue;
                if (i === 0 && j > 1 && c > 0.05) continue;   // 从片名中间开始对的:第一个字得一模一样(仔仔历险记 ≠ 青蛙王子历险记)
                const v = B.v[j - 1] + c;
                if (v < nM.v[j]) { const t = B.t[j - 1] || z; nM.v[j] = v; nM.s[j] = i === 0 ? j - 1 : B.s[j - 1]; nM.t[j] = { strong: t.strong + (c <= 0.05 ? 1 : 0), subs: t.subs + (c >= 1 ? 1 : 0), ins: t.ins, del: t.del, dev: t.dev + (c > 0.05 ? 1 : 0) }; }
            }
            // 多打的字(不是第一个字)
            const sea = SEASON_CH.test(u.c) && ((units[i + 1] && DIGIT.test(units[i + 1].c || '')) || (units[i - 1] && DIGIT.test(units[i - 1].c || '')));
            const extra = i === 0 ? null : sea ? 0.1 : (m >= 5 && (FILLER.test(u.c) || VERB.test(u.c) || u.c === (units[i - 1] && units[i - 1].c))) ? 0.5 : null;
            if (extra != null) {
                for (let j = 0; j <= n; j++) {
                    if (B.v[j] >= INF) continue;
                    const v = B.v[j] + extra;
                    if (v < nD.v[j]) { const t = B.t[j] || z; nD.v[j] = v; nD.s[j] = B.s[j]; nD.t[j] = extra < 0.5 ? t : { strong: t.strong, subs: t.subs, ins: t.ins, del: t.del + 1, dev: t.dev + (VERB.test(u.c) ? 2 : 1) }; }
                }
            }
        }
        M = nM; D = nD;
        let lo = INF;
        for (let j = 0; j <= n; j++) { if (M.v[j] < lo) lo = M.v[j]; if (D.v[j] < lo) lo = D.v[j]; }
        if (lo > limit) return null;
    }
    let bc = INF, bj = -1, src = 0, st = null;
    for (let j = 1; j <= n; j++) {
        if (M.v[j] < bc) { bc = M.v[j]; bj = j; src = M.s[j]; st = M.t[j]; }
        if (D.v[j] < bc) { bc = D.v[j]; bj = j; src = D.s[j]; st = D.t[j]; }
    }
    if (bj < 0 || bc > limit || src >= bj || !st) return null;
    return { cost: Math.round(bc * 100) / 100, a: src, b: bj, strong: st.strong, subs: st.subs, ins: st.ins, del: st.del, dev: st.dev };
}

// 片名后面常带的杂词(用户从别处复制来的 / 自己加的):去掉以后再找
const NOISE_TAIL = /(?:(?:19|20)\d\d|影视解说|剧情解说|电影解说|解说|预告片?|花絮|加更版|加长版|沉浸版|纯享版|[未无]删减版?|完整版|ai版|tv版|动态漫画?|国语版?|粤语版?|日语版?|英语版?|韩语版?|泰语版?|普通话版?|国粤双语|中字|中文字幕|字幕|高清|蓝光|1080p|4k|hd|韩剧|日剧|美剧|泰剧|英剧|港剧|台剧|国产剧|网络剧|网剧|短剧|电视剧|网络大?电影|大电影|电影|综艺|真人秀|动画片|动漫|(?:在线|免费)(?:观看|看)|全[\d一二三四五六七八九十]+[集季]|全集)$/i;
const NOISE_KIND = /剧$|^.{0,2}剧|电影|综艺|真人秀|动画片|动漫|观看|在线看|免费看/;   // 类别词:去掉以后只剩两个字的,得有一部片就叫这个(猎物韩剧 → 猎物;色情短剧 ≠ 色情);语言 / 版本词不用(神雕粤语)
const NOISE_HEAD = /^(?:动态漫画?|版本(?:日常)?|网络大?电影|电影|电视剧|(?:[韩日美泰英港台]|国产|短)剧|综艺|动漫|[国日]漫|动画片|番剧|纪录片)/;
// 球赛 / 写真番号 / 预告:片名照样算「搜得到」,但不拿来当纠错、相近的结果(搜「dong teng」给过一场丹东腾跃的中甲)
const JUNK_T = /足球|篮球|斯诺克|网球|体育|赛事|写真|预告/;
const JUNK_N = /预告片|[[【(（]预告|\d月\d{1,2}日.*vs|赛季.*(?:第\d+轮|vs)|(?:常规|季后|小组|淘汰|热身)赛|全场(?:回放|录像|集锦)|^[a-z]{2,6}-\d{2,5}(?!\d)/i;
function stripNoise(s) {
    let t = s, prev;
    do { prev = t; t = t.replace(NOISE_TAIL, ''); } while (t !== prev && t.length >= 2);
    t = t.replace(NOISE_HEAD, '');
    return t;
}

// o.light:只要片名表(给 similar.js 认又名用),不建纠错的倒排 —— 这时别用 suggest
// o.enough / o.hot:几个站有才算「到处都有」、最近几个站更新过才算「正在播」(索引的站少时按比例,见 worker.js)
function createFixer(rows, o) {
    const py = pyData(), ENOUGH = (o && o.enough) || 4, HOT = (o && o.hot) || 3;
    const names = [], deep = [], pop = [], hot = [], skip = [];   // hot = 最近 45 天有几个站更新过(正在播 / 刚上的);skip = 球赛这类,不当候选
    const seenDeep = new Map();
    for (const r of rows || []) {
        const name = String(r && r.name || '').trim();
        if (!name || name.length > 80) continue;
        if (/解说/.test(name) || /解说/.test(String(r.t || ''))) continue;   // 「XX【影视解说】」是解说视频,不是那部片
        const d = prep(name).s;
        if (d.length < 2) continue;
        const n = Math.max(1, Math.min(60, Number(r.n) || 1)), h = Math.max(0, Math.min(60, Number(r.h) || 0));
        const k = seenDeep.get(d);
        if (k != null) { if (h > hot[k]) hot[k] = h; if (n > pop[k]) { pop[k] = n; names[k] = name; } continue; }
        seenDeep.set(d, names.length);
        names.push(name); deep.push(d); pop.push(n); hot.push(h); skip.push(JUNK_T.test(String(r.t || '')) || JUNK_N.test(name));
    }
    const N = names.length;
    // 一整串查子串:'\n' 隔开
    const simpleJoined = '\n' + names.map(simpleNorm).join('\n') + '\n';
    const deepJoined = '\n' + deep.join('\n') + '\n';
    const deepOff = new Uint32Array(N + 1);
    { let o = 1; for (let i = 0; i < N; i++) { deepOff[i] = o; o += deep[i].length + 1; } deepOff[N] = o; }
    const titleAt = (pos) => { let lo = 0, hi = N - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (deepOff[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
    const M = o && o.light ? 0 : N;
    // 倒排:字 → 片名下标(Int32Array 省内存)
    const post = new Map();
    {
        const tmp = new Map();
        for (let i = 0; i < M; i++) if (!skip[i]) for (const ch of new Set(deep[i])) { const x = tmp.get(ch); if (x) x.push(i); else tmp.set(ch, [i]); }
        for (const [ch, x] of tmp) post.set(ch, Int32Array.from(x));
    }
    // 拼音入口:读音(近音形式) → 片名下标 * 128 + 位置(只给打拼音的词用)
    const pyPost = new Map();
    {
        const tmp = new Map();
        for (let i = 0; i < M; i++) {
            if (skip[i]) continue;
            const t = deep[i];
            for (let j = 0; j < t.length && j < 127; j++) {
                const rs = py.readings.get(t[j]);
                if (!rs) continue;
                for (const syl of new Set(rs.map(fuzzySyl))) { const x = tmp.get(syl); if (x) x.push(i * 128 + j); else tmp.set(syl, [i * 128 + j]); }
            }
        }
        for (const [k, x] of tmp) pyPost.set(k, Int32Array.from(x));
    }
    const cc = makeCharCost();
    // 首字母表:每部片名开头 12 个字的首字母,一行一部('\n' 隔开一整串查),iniOwner = 那一行是哪部
    const iniOwner = [], iniOff = [];
    let iniJoined = '';
    {
        const parts = [];
        let o = 1;
        for (let i = 0; i < M; i++) {
            if (skip[i] || !CJK.test(deep[i])) continue;
            const cs = [];
            for (const c of prep(names[i], true).s) { if (cs.length >= 12 || !initialsOf(c).length) break; cs.push(c); }
            if (cs.length < 3) continue;
            for (const k of initialsOfAll(cs)) { parts.push(k); iniOwner.push(i); iniOff.push(o); o += k.length + 1; }
        }
        iniJoined = '\n' + parts.join('\n') + '\n';
    }
    const lineAt = (pos) => { let lo = 0, hi = iniOff.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (iniOff[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };

    // 第 i 部片名、归一后 [a, b) 那一段对应的原文
    function rawSpan(i, a, b) {
        const p = prep(names[i]);
        if (!p.s.length) return names[i];
        // 停在「第37」上的,把后面的「季 / 部」带上(辛普森37 → 辛普森一家 第三十七季)
        if (b < p.s.length && /\d/.test(p.s[b - 1] || '') && /[季部]/.test(p.s[b])) b++;
        const ra = p.at[Math.max(0, Math.min(a, p.at.length - 1))], rb = p.end[Math.max(0, Math.min(b - 1, p.end.length - 1))];
        return names[i].slice(ra, rb).trim();
    }
    // 含这个归一串的片名里,站最多的那部(一样多取短的)
    function bestContaining(d) {
        let pos = deepJoined.indexOf(d), best = -1, seen = 0;
        while (pos >= 0 && seen < 400) {
            const i = titleAt(pos);
            if (best < 0 || (skip[best] && !skip[i]) || (skip[best] === skip[i] && (pop[i] > pop[best] || (pop[i] === pop[best] && deep[i].length < deep[best].length)))) best = i;
            pos = deepJoined.indexOf(d, deepOff[i] + deep[i].length);
            seen++;
        }
        return best < 0 ? null : { i: best, a: deepJoined.indexOf(d, deepOff[best]) - deepOff[best] };
    }
    // 片名里有这一段的:一共几个站(sum)、开头就是它的几个站(head)、开头就是它的最近几个站更新过(hot)、拿哪部的原文去搜(rep:站多的,中间没有标点隔开的优先)
    function supportOf(d) {
        let pos = deepJoined.indexOf(d), sum = 0, head = 0, h = 0, seen = 0, rep = null;
        while (pos >= 0 && seen < 200) {
            const i = titleAt(pos), a = pos - deepOff[i];
            sum += pop[i];
            if (!a) { head += pop[i]; if (hot[i] > h) h = hot[i]; }
            if (!skip[i] && (!rep || pop[i] > pop[rep.i] || rep.split)) {
                let split = false;
                if (!rep || rep.split || pop[i] > pop[rep.i]) { const g = prep(names[i]).gap; for (let x = a + 1; x < a + d.length; x++) if (g.has(x)) { split = true; break; } }
                if (!rep || (rep.split && !split) || (rep.split === split && pop[i] > pop[rep.i])) rep = { i, a, b: a + d.length, split };
            }
            pos = deepJoined.indexOf(d, deepOff[i] + deep[i].length); seen++;
        }
        return { sum, head, hot: h, rep };
    }
    const limitOf = (m) => (m < 3 ? -1 : Math.min(2.2, 0.15 * m + 0.2));
    // 同样像的几段:站多的、在片名开头的、最近还在更新的优先
    //   分数 = 差多少 − 0.12 × ln(1 + 站数) − 0.12 × ln(1 + 开头就是它的片名的站数) − 0.1 × ln(1 + 最近几个站更新过)
    //   站数最多算 45:几百部短剧片名里都有的词(暮色、苏小姐)不该压过一部真叫这个的片;正好是一整个片名的再减 0.2(yueyu → 越狱,不是「月与…」)
    const TOP = 45;
    function rank(bySpan) {
        let a = [...bySpan.values()];
        if (a.length > 60) a = a.sort((x, y) => (x.cost - 0.12 * Math.log(1 + pop[x.i])) - (y.cost - 0.12 * Math.log(1 + pop[y.i]))).slice(0, 60);
        for (const v of a) {
            v.sup = supportOf(v.span);
            v.score = v.cost - 0.12 * Math.log(1 + Math.min(TOP, v.sup.sum)) - 0.12 * Math.log(1 + Math.min(TOP, v.sup.head)) - 0.1 * Math.log(1 + v.sup.hot) - (pop[seenDeep.get(v.span)] >= ENOUGH ? 0.2 : 0);
        }
        return a.sort((x, y) => x.score - y.score);
    }
    // 第一名 + 差不多一样像的另外几部(以他之名 → 以她之名、以他人之名);另外几部要是一整个片名,而且到处都有或正在更新
    function answer(list, how) {
        if (!list.length) return null;
        const best = list[0];
        const raw = (v) => {
            const r = v.sup.rep || v;
            if (how === 'pinyin' && r.split) {   // 拼音的不跨标点(nezal → 哪吒,不是「哪吒：灵」)
                const g = [...prep(names[r.i]).gap].filter((x) => x > r.a && x < r.b), cuts = [r.a, ...g, r.b];
                let k = 0;
                for (let x = 1; x + 1 < cuts.length; x++) if (cuts[x + 1] - cuts[x] > cuts[k + 1] - cuts[k]) k = x;
                if (cuts[k + 1] - cuts[k] >= 2) return rawSpan(r.i, cuts[k], cuts[k + 1]);
            }
            return rawSpan(r.i, r.a, r.b);
        };
        const more = [];
        for (const v of list.slice(1, 12)) {
            if (more.length >= 2) break;
            if (v.cost > best.cost + 0.4 || v.score > best.score + 0.6) continue;
            if (v.span.includes(best.span) || best.span.includes(v.span)) continue;
            // 要一整个片名,而且到处都有或正在更新;拼音的要正在更新,三个字起可以只是前几个字(guyuef → 古乐风(华录))
            const seg = wholeSegment(v.i, v.a, v.b);
            // 或者拼出来一模一样、本身就是一部片(houhuiyouqi → 后会友期、后会有期)
            if (how === 'pinyin' ? !(seg && v.cost <= best.cost + 0.01 && pop[v.i] >= (v.span.length < 3 ? 2 : 1) * ENOUGH) && (v.sup.hot < HOT || (v.span.length < 3 && !seg)) : v.span.length < 3 || !(v.sup.hot >= HOT || pop[v.i] >= ENOUGH) || !seg) continue;
            more.push(raw(v));
        }
        const r = best.sup.rep || best;
        return { to: raw(best), title: names[r.i], how, cost: Math.round(best.cost * 100) / 100, more };
    }

    // 纯拼音(xihongshi / fenqichanlin / bowugua):片名里任意位置开始、连着几个字拼得出来
    function pinyinOnly(run) {
        if (isSyl(run)) return null;   // 只有一个音(xiong / shuang / liang):对得上的太多,别拆成「雄狗」「双轨」
        const keys = new Set();
        for (const syl of SYLS()) if (pyForms(syl).some(([x]) => run.startsWith(x))) keys.add(fuzzySyl(syl));
        const bySpan = new Map();
        for (const k of keys) {
            const x = pyPost.get(k);
            if (!x) continue;
            for (const v of x) {
                const i = v >> 7, j = v & 127, t = deep[i];
                for (const r of pinyinEnds(run, t, j, true)) {
                    if (r.e - j < 2) continue;
                    const span = t.slice(j, r.e), cost = Math.round(r.c * 100) / 100;
                    // 差两三处以内;平翘舌 / 前后鼻音习惯性不分的(zonguo → 中国)处处都差,得是一整个片名、到处都有
                    if (cost > (r.e - j === 2 ? 0.2 : 0.5) && !(r.e - j > 2 && cost <= 0.3 * (r.e - j) && popular(i) && wholeSegment(i, j, r.e))) continue;
                    if (!CJK.test(span)) continue;
                    const cur = bySpan.get(span);
                    if (!cur || cost < cur.cost || (cost === cur.cost && pop[i] > pop[cur.i])) bySpan.set(span, { cost, i, a: j, b: r.e, span });
                }
            }
        }
        // 两个字、又没有哪部片名以它开头的:多半是把别的词拦腰截断了(丹东腾跃 → 东腾、摇滚收音机 → 滚收)
        //   而且只能一点不差,或者差一处、正好有正在播的以它开头(mushe → 牧神(记);lunli ≠ 轮流)
        const a = rank(bySpan).filter((v) => v.span.length > 2 || (v.sup.head > 0 && (v.cost <= 0.1 || (v.cost <= 0.2 && v.sup.hot >= HOT))));
        // 一个音不差、中间没有标点隔开的先给(shuxia → 树下,不是「苏小」;wudong → 武动,不是「舞：动」)
        const good = (v) => v.cost <= 0.1 && v.sup.head >= ENOUGH && !(v.sup.rep && v.sup.rep.split);
        return answer([...a.filter(good), ...a.filter((v) => !good(v))], 'pinyin') || pinyinTypo(run);
    }
    // 全拼里有一个字母打错 / 漏打 / 多打,或者相邻两个打反了(zhizhuxio → 蜘蛛侠):得是一整个片名,到处都有或正在更新。6 个字母起,两个字的 8 个字母起
    let spelled = null;   // [去掉季数的片名, 第几部];头一次用到时才列
    function pinyinTypo(run) {
        const L = run.length, by = new Map();
        if (L < 6) return null;
        if (!spelled) { spelled = []; for (let i = 0; i < N; i++) if (popular(i)) { const t = stripNoise(deep[i].replace(/第?\d+[季部集期]?$/, '')); if (t.length >= 2 && t.length <= 12 && /^\p{Script=Han}+$/u.test(t)) spelled.push([t, i]); } }
        const say = (c) => (py.readings.get(c) || ['?'])[0];
        for (const [t, i] of spelled) {
            // 从头、从尾各对上几个字,中间最多剩一个字没对上
            let k = 0, a = 0, j = t.length - 1, b = L;
            for (; k <= j; k++) { const s = say(t[k]); if (!run.startsWith(s, a)) break; a += s.length; }
            for (; j >= k; j--) { const s = say(t[j]), o = b - s.length; if (o < a || !run.startsWith(s, o)) break; b = o; }
            if (j > k || (t.length < 3 && L < 8)) continue;
            const x = run.slice(a, b), s = j === k ? say(t[k]) : '';
            if (x === s || !oneLetter(x, s)) continue;
            const cur = by.get(t);
            if (!cur || pop[i] > pop[cur.i]) by.set(t, { cost: 0.5, i, a: 0, b: t.length, span: t });
        }
        return answer(rank(by), 'pinyin');
    }
    // 两串字母是不是只差一处:错一个、多一个、少一个、相邻两个反了
    function oneLetter(x, y) {
        const m = x.length, n = y.length;
        if (Math.abs(m - n) > 1) return false;
        let a = 0, b = 0;
        while (a < m && a < n && x[a] === y[a]) a++;
        while (b < m - a && b < n - a && x[m - 1 - b] === y[n - 1 - b]) b++;
        const p = x.slice(a, m - b), q = y.slice(a, n - b);
        return (p.length <= 1 && q.length <= 1) || (p.length === 2 && q.length === 2 && p[0] === q[1] && p[1] === q[0]);
    }

    // 返回 Map(片名里的那一段 → { cost, i, a, b, span })
    function fuzzy(qs, gap) {
        const bySpan = new Map();
        // 单元:连续的拉丁字母 = 一段拼音,其余一个字一个单元
        const units = [], ugap = new Set();
        let cjk = 0;
        const cuts = [0, ...[...gap].sort((a, b) => a - b), qs.length], lone = (k) => { const x = cuts.indexOf(k); return x > 0 && [qs.slice(cuts[x - 1], k), qs.slice(k, cuts[x + 1])].some((s) => s.length < 2 && !/\d/.test(s)); };   // 隔开的那截只有一个字的,不许跳着对(爱，爱你 ≠ 爱…我爱你)
        for (let k = 0; k < qs.length;) {
            if (gap.has(k) && units.length && !lone(k)) ugap.add(units.length);
            if (/[a-z]/.test(qs[k])) {
                let e = k;
                while (e < qs.length && /[a-z]/.test(qs[e]) && !(e > k && gap.has(e))) e++;
                units.push({ p: qs.slice(k, e) });
                k = e;
            } else { units.push({ c: qs[k] }); if (CJK.test(qs[k])) cjk++; k++; }
        }
        if (!units.length) return bySpan;
        units[units.length - 1].last = units[units.length - 1].p != null;
        const pyUnits = units.filter((u) => u.p != null);
        if (pyUnits.length === units.length) return bySpan;   // 纯拼音另走 pinyinOnly
        if (cjk < 2 || pyUnits.some((u) => u.p.length < 2)) return bySpan;
        // 长度按字算;拼音段按 3 个字母一个字估
        const m = units.reduce((sum, u) => sum + (u.p != null ? Math.max(1, Math.round(u.p.length / 3)) : 1), 0);
        const limit = limitOf(m);
        if (limit < 0) return bySpan;
        const qc = units.filter((u) => u.c != null).map((u) => u.c);
        const chars = [...new Set(qc)];
        const need = Math.max(1, Math.ceil(chars.length / 2));
        const cnt = new Uint8Array(N), cand = [];
        for (const ch of chars) { const x = post.get(ch); if (!x) continue; for (const i of x) { if (++cnt[i] === need) cand.push(i); } }
        const tailC = units[units.length - 1].c;
        for (const i of cand) {
            const t = deep[i];
            const r = align(units, ugap, t, cc, limit);
            if (!r) continue;
            if (r.strong < Math.ceil(qc.length / 2)) continue;
            if (r.subs > (m <= 7 ? 0 : m <= 10 ? 1 : 2)) continue;   // 整字换掉:8 个字起才许一个(大梁第一纨绔 ≠ 大明第一纨绔)
            if (r.ins > (m < 6 ? 1 : 2) || r.del > (m < 8 ? 1 : 2)) continue;
            if (r.dev > (m <= 4 ? 1 : m <= 6 ? 2 : 3)) continue;     // 短词只许错一处(比赛开始 ≠ 逼我退赛开始)
            if (m === 3 && r.a !== 0) continue;   // 三个字的:只认片名开头(海贼玩 → 海贼王)
            // 三个字、又不是正好同音的:还得是一整个片名(夏日如 ≠ 夏日女孩),或者只是读音不常用、那部正在播(古月风 → 古乐风华录)
            if (m === 3 && r.cost > 0.35 && !(r.cost <= 0.45 && hot[i] >= HOT) && !wholeSegment(i, r.a, r.b)) continue;
            // 最后一个字只是近音、片名又没在那里断开的:多半是另一个词没打完(欢迎来到龙 ≠ 欢迎来到农场)
            if (tailC && cc(tailC, t[r.b - 1]) >= 0.6 && !wholeSegment(i, r.a, r.b)) continue;
            const span = t.slice(r.a, r.b);
            if (span === qs) continue;   // 就是原词自己
            const cur = bySpan.get(span);
            if (!cur || r.cost < cur.cost || (r.cost === cur.cost && pop[i] > pop[cur.i])) bySpan.set(span, { cost: r.cost, i, a: r.a, b: r.b, span });
        }
        return bySpan;
    }

    // 整词同音(花椒西施 → 花轿喜事、华娇喜事 → 花轿喜事):每个字都和片名里连着的那几个字同音 / 近音,一个字都没换掉、没多没少。
    //   逐字比那条路把每个同音字算「错一处」(短词只许错一处、一半的字要一模一样),三个同音字就不收了 —— 整词读音一样是很强的信号,单独认
    //   · 近音(zh/z、n/l、an/ang…)4 个字以内最多 1 个、再长最多 2 个;至少一个字一模一样,总分 ≤ 0.3 ×(字数 − 1)
    //     没有一个字一样也行,但要每个字正好同音、是一整个片名、到处都有或正在播(庆鱼念 → 庆余年)
    //   · 数字只认一模一样(鲨人警儿 ≠ 杀人鲸2);从片名中间开始的要 4 个字起、第一个字一模一样(地心世界 ≠ 外婆的新世界)
    //   · 5 个字以内的要对上整个片名或片名里用标点隔开的一整段(后面只许跟季数 / 年份 / 国语这种杂词):
    //     常见词同音的太多(我的世界 ≠ 我的师姐是大佬、两界倒爷 ≠ 两届倒爷我靠吞噬成武圣)
    //     正在更新的可以只打了前几个字(古月风花 → 古乐风华录)
    //   · 两个字的(狂标 → 狂飙、剑莱 → 剑来):一个字一模一样,正好是一整个片名,而且正在更新或者到处都有
    function soundAlike(qs) {
        const m = qs.length, maxFz = m <= 4 ? 1 : 2;
        if (m === 2) return soundScan(qs, (v) => v.exact === 1 && !v.off && (hot[v.i] >= HOT || pop[v.i] >= 2 * ENOUGH) && wholeSegment(v.i, v.a, v.a + m));
        return soundScan(qs, (v) => (v.off <= maxFz && v.exact >= 1 && v.cost <= 0.3 * (m - 1) + 1e-9 && (m > 5 || (m > 3 && v.a === 0 && hot[v.i] >= HOT) || wholeSegment(v.i, v.a, v.a + m)))
            || (v.off <= (m > 5 ? 1 : 0) && (pop[v.i] >= ENOUGH || hot[v.i] >= HOT) && wholeSegment(v.i, v.a, v.a + m)));
    }
    // 搜得到的词,读音一样的另一部片(搜「后会有期」有好几部老片,其实想找正在播的《后会友期》):
    //   得是一整个片名(正在更新的可以只打了前几个字:后会有 → 后会友期),一半以上的字一模一样;只差前后鼻音 / 平翘舌这种的,只许差这一个字;三个字的只许一个字同音;两个字的同音太多,不找
    // 返回 [{ name, n: 几个站有, h: 最近几个站更新过, near: 是不是只是近音, diff: 几个字不一样 }],正在更新的在前
    function twins(kw) {
        const qs = stripNoise(prep(kw).s), m = qs.length;
        if (m < 3) return [];
        const by = soundScan(qs, (v) => (m === 3 ? v.exact === 2 && !v.off : v.exact * 2 >= m && (!v.off || (v.exact === m - 1 && v.cost <= 0.6))) && (wholeSegment(v.i, v.a, v.a + m) || (v.a === 0 && !v.off && hot[v.i] >= HOT)));
        // 只打了前几个字的给整个片名(后会有 → 后会友期,不是「后会友」)
        const nameOf = (r) => (r.a === 0 && !wholeSegment(r.i, r.a, r.b) ? names[r.i] : rawSpan(r.i, r.a, r.b));
        const own = (v) => { const i = seenDeep.get(v.span); return i == null || skip[i] ? nameOf(v.sup.rep) : names[i]; };   // 真有一部就叫这个的给它(一人之下,不是「一人之下天尊归来」)
        return rank(by).filter((v) => v.sup.rep).map((v) => ({ name: own(v), n: pop[v.i], h: v.sup.hot, near: v.off > 0, diff: m - v.exact }))
            .sort((x, y) => (y.h >= HOT) - (x.h >= HOT) || x.diff - y.diff || y.n - x.n);
    }
    // 这个词自己在片库里算什么 → { n, h, mid }:有片名(或片名里标点隔开的一段)以它开头的,最多 n 个站有、最近 h 个站更新过;mid = 只夹在别的片名中间的,最多几个站
    //   「片库里含着这几个字」不等于「搜得到」:毛血旺 只出现在《一盆毛血旺，砸出个老公》中间,ypt 只出现在 Egypt 中间 → n = 0,照样往下找
    function standing(kw) {
        const d = prep(kw).s;
        let n = 0, h = 0, mid = 0;
        if (d.length < 2) return { n, h, mid };
        for (let pos = deepJoined.indexOf('\n' + d), seen = 0; pos >= 0 && seen < 400; pos = deepJoined.indexOf('\n' + d, pos + 1), seen++) { const i = titleAt(pos + 1); if (pop[i] > n) n = pop[i]; if (hot[i] > h) h = hot[i]; }
        for (let pos = deepJoined.indexOf(d), seen = 0; pos >= 0 && seen < 300 && n < ENOUGH; seen++) {
            const i = titleAt(pos), a = pos - deepOff[i];
            if (a && prep(names[i]).gap.has(a)) { if (pop[i] > n) n = pop[i]; if (hot[i] > h) h = hot[i]; } else if (a && pop[i] > mid) mid = pop[i];
            pos = deepJoined.indexOf(d, deepOff[i] + deep[i].length);
        }
        return { n, h, mid };
    }
    // 只差一处、又不是同音的(都要一整个片名):一起排,差得少的、站多的、正在播的在前
    //   ① 相邻两个字打反了(后有会期、余庆年) ② 一个字光是首字母一样(好会有期 → 后会有期、莲花路 → 莲花楼;7 个字起许两个),别的都一样或同音、一半以上一模一样;
    //      三个字的不能是第一个字(鬼医生 ≠ 顾医生) ③ 错一个字、读音不沾边:正在播的四个字起(后会友谊 → 后会友期);别的热门片五个字起,而且不是第一个字(飞天少女警 → 飞天小女警;继母的愿望 ≠ 父母的愿望)
    const airing = [];
    for (let i = 0; i < M; i++) if (hot[i] >= HOT && !skip[i]) { const p = prep(names[i]), cut = [...p.gap].sort((a, b) => a - b).find((x) => x >= 4), s = p.s.slice(0, cut || p.s.length).replace(/第?\d+[季部]?$/, ''); if (s.length >= 4 && CJK.test(s)) airing.push([s, i]); }
    const popular = (i) => !skip[i] && (pop[i] >= ENOUGH || hot[i] >= HOT);
    function oneOff(qs) {
        const by = new Map(), m = qs.length;
        const put = (cost, i, a, s) => { const v = by.get(s); if (s !== qs && (!v || cost < v.cost || (cost === v.cost && pop[i] > pop[v.i]))) by.set(s, { cost, i, a, b: a + m, span: s }); };
        if (m < 3 || m > 20) return by;
        for (let k = 0; k + 1 < m; k++) {
            if (qs[k] === qs[k + 1] || (/\d/.test(qs[k]) && /\d/.test(qs[k + 1]))) continue;
            const s = qs.slice(0, k) + qs[k + 1] + qs[k] + qs.slice(k + 2);
            for (let pos = deepJoined.indexOf(s), seen = 0; pos >= 0 && seen < 60; seen++) { const i = titleAt(pos), a = pos - deepOff[i]; if (popular(i) && wholeSegment(i, a, a + m)) put(0.8, i, a, s); pos = deepJoined.indexOf(s, deepOff[i] + deep[i].length); }
        }
        if (SOUND_Q.test(qs)) byLetters(qs, (i, span) => {
            let cost = 0, exact = 0, only = 0, off = 0;
            for (let x = 0; x < m; x++) {
                const c = cc(qs[x], span[x]);
                if (c <= 0.05) exact++;
                else if (c > 0.6) { if ((!x && m === 3) || mainIni(qs[x]) !== mainIni(span[x])) return; only++; } else if (c > 0.3) off++;
                cost += c > 0.6 ? 0.9 : c;
            }
            if (only && only <= (m < 7 ? 1 : 2) && exact * 2 >= m && (m > 3 || exact === 2) && (m > 5 || !off) && popular(i) && wholeSegment(i, 0, m)) put(Math.round(cost * 100) / 100, i, 0, span);
        });
        if (m > 3) for (const [s, i] of airing) {
            if (s.length !== m) continue;
            let bad = 0;
            for (let x = 0; x < m && bad < 2; x++) if (s[x] !== qs[x]) bad += /\d/.test(s[x] + qs[x]) ? 2 : 1;
            if (bad === 1) put(1, i, 0, s);
        }
        if (m > 4 && SOUND_Q.test(qs)) {
            // 只错一个字 → 最少见的两个字里至少有一个是对的:从这两个字的倒排里找
            const two = [...new Set(qs)].map((c) => post.get(c) || []).sort((x, y) => x.length - y.length).slice(0, 2);
            for (const x of two) for (const i of x) {
                const t = deep[i];
                if (t[0] !== qs[0] || t.length < m || pop[i] < 2 * ENOUGH) continue;
                let bad = 0;
                for (let k = 1; k < m && bad < 2; k++) if (t[k] !== qs[k]) bad += /\d/.test(t[k] + qs[k]) ? 2 : 1;
                if (bad === 1 && wholeSegment(i, 0, m)) put(1, i, 0, t.slice(0, m));
            }
        }
        return by;
    }
    const mainIni = (c) => (py.readings.get(c) || [c])[0][0];
    // 首字母表里以这串首字母开头的片名:hit(第几部, 归一后的前 m 个字)
    function byLetters(qs, hit) {
        for (const key of initialsOfAll(qs)) for (let pos = iniJoined.indexOf('\n' + key), seen = 0; pos >= 0 && seen < 3000; pos = iniJoined.indexOf('\n' + key, pos + 1), seen++) { const i = iniOwner[lineAt(pos + 1)]; hit(i, deep[i].slice(0, qs.length)); }
    }
    // 打的是首字母(hhyq → 后会友期、后会有期;混着汉字也行:广州f'y → 广州风云):只看片名开头,返回最多 3 个拿去搜的名字
    //   · 整个片名(后面只跟季数 / 年份 / 国语)正好是它的优先;没有的话四个字母起,可以是片名的开头几个字 ——
    //     好几部片都这么开头的给那几个字(哈利·波特),只有一两部的给片名
    //   · 片名要到处都有或者正在更新;能当拼音拼出来的(shen、neza)、一串一样的字母(www)不算
    const PINYIN_LIKE = new RegExp('^(?:' + SYLS().slice().sort((a, b) => b.length - a.length).join('|') + ')+(?:[zcs]?h?|[bpmfdtnlgkjqxryw])$');
    function byInitials(kw) {
        const p = prep(kw, true), cs = Array.from(p.s), m = cs.length;
        const az = cs.filter((c) => /[a-z]/.test(c)).length, han = cs.filter((c) => CJK.test(c)).length;
        if (!az || m < 3 || m > 12 || az + han < 3 || (!han && (PINYIN_LIKE.test(p.s) || new Set(cs).size < 2))) return [];
        const by = new Map();
        for (const key of initialsOfAll(cs)) for (let pos = iniJoined.indexOf('\n' + key), seen = 0; pos >= 0 && seen < 3000; pos = iniJoined.indexOf('\n' + key, pos + 1), seen++) {
            const i = iniOwner[lineAt(pos + 1)], t = prep(names[i], true), span = t.s.slice(0, m);
            if (!popular(i) || cs.some((c, x) => !/[a-z]/.test(c) && cc(c, span[x]) > 0.3)) continue;
            const rest = t.s.slice(m), whole = !rest || t.gap.has(m) || /^(?:第?[\d一二三四五六七八九十]+[季部]?)$/.test(rest) || stripNoise(rest) === '';
            if (!whole && (m < 4 || [...t.gap].some((g) => g < m && names[i][t.at[g] - 1] !== '·'))) continue;
            const v = by.get(span);
            if (!v) by.set(span, { i, whole, n: pop[i], h: hot[i], works: 1 });
            else { v.works++; if (whole > v.whole || (whole === v.whole && pop[i] > v.n)) v.i = i; v.n = Math.max(v.n, pop[i]); v.h = Math.max(v.h, hot[i]); v.whole = v.whole || whole; }
        }
        let a = [...by.values()];
        if (a.some((v) => v.whole)) a = a.filter((v) => v.whole);
        const score = (v) => Math.log(1 + v.n) + 1.2 * Math.log(1 + v.h) + 0.8 * Math.log(v.works);
        return a.sort((x, y) => score(y) - score(x)).slice(0, 3).map((v) => (v.whole || v.works >= 3 ? names[v.i].slice(0, prep(names[v.i], true).end[m - 1]).trim() : names[v.i]));
    }
    // 片名里连着 m 个字、每个字都和 qs 同音 / 近音的地方 → 按那一段归到一起(差得最少的)。ok(v) 决定要不要:exact 几个字一模一样,off 几个字不是正好同音
    function soundScan(qs, ok) {
        const m = qs.length, bySpan = new Map();
        if (m < 2 || m > 40 || !SOUND_Q.test(qs)) return bySpan;
        // 入口:读音最少见的那个汉字(拼音倒排里位置最少),只看它对得上的位置
        let k0 = -1, list = null, size = Infinity;
        for (let k = 0; k < m; k++) {
            const rs = py.readings.get(qs[k]);
            if (!rs) continue;
            const ls = [...new Set(rs.map(fuzzySyl))].map((s) => pyPost.get(s)).filter(Boolean);
            const n = ls.reduce((sum, x) => sum + x.length, 0);
            if (n < size) { size = n; k0 = k; list = ls; }
        }
        if (k0 < 0) return bySpan;
        const seen = new Set();
        for (const x of list) {
            for (const v of x) {
                const i = v >> 7, a = (v & 127) - k0;
                if (a < 0 || (a > 0 && m < 4)) continue;
                const t = deep[i];
                if (a + m > t.length) continue;
                const key = i * 128 + a;
                if (seen.has(key)) continue;
                seen.add(key);
                let cost = 0, exact = 0, off = 0, fits = true;
                for (let p = 0; p < m; p++) {
                    const c = cc(qs[p], t[a + p]);
                    if (c > 0.6 || (c > 0.05 && (DIGIT.test(qs[p]) || DIGIT.test(t[a + p])))) { fits = false; break; }
                    if (c <= 0.05) exact++;
                    else if (p === 0 && a > 0) { fits = false; break; }
                    else if (c > 0.3) off++;
                    cost += c;
                }
                if (!fits || exact === m) continue;
                cost = Math.round(cost * 100) / 100;
                const span = t.slice(a, a + m), cur = bySpan.get(span);
                if (cur && (cost > cur.cost || (cost === cur.cost && pop[i] <= pop[cur.i]))) continue;
                const r = { cost, exact, off, i, a, b: a + m, span };
                if (ok(r)) bySpan.set(span, r);
            }
        }
        return bySpan;
    }
    // 归一后 [a, b) 是不是整个片名、或者片名里用标点 / 空格隔开的一整段(后面只跟季数 / 年份 / 国语这种杂词也算)
    function wholeSegment(i, a, b) {
        const p = prep(names[i]);
        if (a > 0 && !p.gap.has(a)) return false;
        if (b >= p.s.length || p.gap.has(b)) return true;
        const rest = p.s.slice(b);
        return /^(?:第?\d+[季部]?)$/.test(rest) || stripNoise(rest) === '';
    }
    // 逐字比 / 整词同音 两条路找来的放在一起排(狼牙榜 → 琅琊榜、狼牙棒)
    function fuzzyOrSound(qs, gap) {
        const all = fuzzy(qs, gap), n = all.size;
        for (const [k, v] of soundAlike(qs)) { const cur = all.get(k); if (!cur || v.cost < cur.cost) all.set(k, v); }
        return answer(rank(all), n ? 'fuzzy' : 'sound');
    }

    // 一个写法:① 换个写法就对上 ② 去掉杂词对上 ③ 同音 / 多字少字 / 拼音 ④ 只差一处但不是同音的(oneOff)
    //   again = 原词资源站搜得到,但只夹在别的片名中间(见 standing):跳过 ①,照样往下找
    function one(raw, again) {
        const q = prep(raw);
        if (q.s.length < 2) return null;
        if (!again && deepJoined.includes(q.s)) {
            const b = bestContaining(q.s);
            if (b) return { to: rawSpan(b.i, b.a, b.a + q.s.length), title: names[b.i], how: 'same', cost: 0, more: [] };
        }
        let sq = stripNoise(q.s);
        // 季数没打完、又没有那一季的(诱惑岛 第二):按没有季数的找,不然会给成别的季;片名里不带「第」的(神探狄仁杰第四 → 神探狄仁杰4)照样
        const cut = /^(.{2,})第(\d*)$/.exec(sq);
        if (cut) { if (cut[2] && deepJoined.includes(cut[1] + cut[2])) sq = cut[1] + cut[2]; else if (deepJoined.includes(cut[1] + '第')) sq = cut[1]; }
        const kind = NOISE_KIND.test(q.s.replace(sq, '')), whole = seenDeep.get(sq);
        let noise = null;
        if (sq !== q.s && sq.length >= 2 && (sq.length >= 3 || (CJK.test(sq) && (!kind || (whole != null && pop[whole] >= ENOUGH)))) && deepJoined.includes(sq)) {
            const b = bestContaining(sq);
            if (b) noise = { to: rawSpan(b.i, b.a, b.a + sq.length), title: names[b.i], how: 'noise', cost: 0.2, more: [] };
            if (noise && (standing(sq).n || sq.length < 3)) return noise;   // 去掉杂词以后也只夹在别的片名中间(毛血旺综艺):接着往下找
        }
        if (/^[a-z]+$/.test(q.s)) {
            // 纯拼音:至少 5 个字母。四个字母的(guyu → 谷雨)、原文全大写的(SILO)容易是别的意思:得一点不差地拼出一整个片名,到处都有或正在播
            if (q.s.length < 4) return null;
            const r = pinyinOnly(q.s);
            if (r && (q.s.length < 5 || /[A-Z]{2}/.test(raw))) { const i = seenDeep.get(prep(r.to).s); if (r.cost > 0.01 || i == null || !(pop[i] >= 2 * ENOUGH || hot[i] >= HOT)) return null; }
            return r;
        }
        let r = noise ? null : fuzzyOrSound(q.s, q.gap);
        // 只剩两个字的,类别词和它之间得有空格(电视剧 狂标 → 狂飙)
        if (!r && sq !== q.s && (sq.length >= 3 || q.gap.has(q.s.length - sq.length))) { r = fuzzyOrSound(sq, new Set([...q.gap].filter((x) => x < sq.length))); if (r) r.cost += 0.2; }
        if (!r && q.gap.size >= 1 && q.gap.size <= 2) {
            // 两三个词换了顺序(恐龙 汪汪队)
            const cuts = [0, ...[...q.gap].sort((x, y) => x - y), q.s.length];
            const parts = [];
            for (let k = 0; k + 1 < cuts.length; k++) parts.push(q.s.slice(cuts[k], cuts[k + 1]));
            const perms = parts.length === 2 ? [[parts[1], parts[0]]]
                : [[parts[0], parts[2], parts[1]], [parts[1], parts[0], parts[2]], [parts[1], parts[2], parts[0]], [parts[2], parts[0], parts[1]], [parts[2], parts[1], parts[0]]];
            for (const p of perms) {
                const g = new Set();
                let o = 0;
                for (let k = 0; k < p.length - 1; k++) { o += p[k].length; g.add(o); }
                r = answer(rank(fuzzy(p.join(''), g)), 'fuzzy');
                if (r) { r.cost += 0.1; break; }
            }
        }
        if (!r) { r = answer(rank(oneOff(sq)), 'fuzzy'); if (r) r.weak = true; }   // 弱线索:similar.js 会和相近的片名放在一起给
        return r || noise;
    }

    // suggest(kw, variants):variants = 服务器本来就会一起搜的写法(去掉季数 / 冒号前半截 / 括号…)
    //   任何一个写法在片名库里对得上 → 不纠(本来就搜得到;again = 对上的只是别的片名中间的几个字,照样找);否则每个写法都试,取差得最少的
    function suggest(kw, variants, again) {
        const raw = String(kw == null ? '' : kw).trim().replace(/^#+/, '');
        if (!raw || raw.length > 60 || !N) return null;
        const forms = [];
        for (const f of [raw].concat(Array.isArray(variants) ? variants : [])) {
            const t = String(f == null ? '' : f).trim().replace(/^#+/, '');
            if (t && t.length <= 60 && !forms.includes(t)) forms.push(t);
        }
        if (!again) for (const f of forms) { const sn = simpleNorm(f); if (sn.length >= 2 && simpleJoined.includes(sn)) return null; }
        // 拿来纠的:原词 + 和原词差不多长的变体(去掉末尾数字 / 季数;冒号前半截这种太短的不纠,「诸天万界游」会纠成别的剧)
        const L0 = simpleNorm(raw.replace(/第[一二三四五六七八九十\d]+[季部期集]$/, '')).length;
        const tries = forms.filter((f, k) => k === 0 || simpleNorm(f).length >= 0.6 * L0);
        let part = null;
        // 中英混在一起(世界上最糟糕的人 Verdens verste menneske / 我的有罪zhi):再试一下只留中文那段
        if (/[a-z]{3,}/i.test(raw) && CJK.test(raw)) {
            const seg = (raw.match(/[\p{Script=Han}\d：:·！!？?，,]+/gu) || []).sort((x, y) => y.length - x.length)[0];
            if (seg && simpleNorm(seg).length >= 4 && !tries.includes(seg)) { tries.push(seg); part = seg; }
        }
        let best = null, low = Infinity;
        tries.forEach((f, k) => {
            const r = one(f, again);
            if (!r || !r.to) return;
            if (k > 0) r.cost = Math.round((r.cost + 0.05) * 100) / 100;
            const v = r.cost + (f === part ? 0.5 : 0);   // 字母那截能拼上的优先(欢迎来到long'can'guan → 欢迎来龙餐馆,不是「欢迎来到」)
            if (v < low) { low = v; best = r; }
        });
        if (!best || forms.some((f) => simpleNorm(f) === simpleNorm(best.to))) return null;
        return best;
    }
    // tables:同一份片名表给 similar.js 用(别名 / 相似度),不再另存一份
    return { suggest, twins, initials: byInitials, standing, size: N, tables: { names, deep, pop, hot, skip, at: seenDeep, joined: deepJoined, off: deepOff, titleAt, raw: simpleJoined } };
}

module.exports = { createFixer, prep, simpleNorm, stripNoise, fuzzySyl, soundStep, readings: () => pyData().readings };
