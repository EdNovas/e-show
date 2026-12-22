'use strict';
// [adult] TG 帖子"是不是同一部片"的纯函数(无 IO,writer.js 用,scripts/tg-test.mjs 单测)。
//
//   1) 同一个文件(nearFile):
//      · 字节数 + 时长(秒)完全一样(转发 / 原样重发);
//      · 或时长完全一样、分辨率一致且字节数只差 ≤256 字节(搬运去重微改文件尾 / 元数据,如防 MD5)。
//      同频道重发的 → 只留消息号最小的那条;别的频道里的 → 并进同一部作品,多一条线路。
//   2) 片名很像(similarTitle):
//      · 同频道(非同一相册)时长差 ≤10 秒 → 认作重发,只留最早一条;
//      · 不同频道时长差 ≤5 秒 → 并进同一部作品,多一条线路。
//      · 双方片名去掉消息号 / "标题:" / 标点之后,短的那个 ≥7 段(约 8 个字),且 ≥80% 片段出现在长的里;
//      · 剥掉"预览剪辑 / 最新视频 / 完整版 / 已上传会员频道"这类模板话术后,剩下的核心片名也必须有实词且 ≥70% 重合
//        (防纯引流片名如"全部完整版已上传会员频道"或同模板不同博主误并);
//      · 数字 / 末尾集号 / 上下集 / 第几部对不上不并;纯 #标签 帖子不参与(调用方先验 captionOk)。
//   3) 同频道裁剪重封装 + AI 改写配文(sameRepost,如 gcrywn 隔几天剪掉几秒、换封面帧并改写文案重发):
//      · 同频道、非同一相册、时长差 ≤10 秒、分辨率完全一致、平均码率(fsz/dur)差 ≤0.5%;
//      · 双方都有长描述性正文(≥22 个中日韩字,排除模板预告 / 编号或分集冲突);
//      · 命中任一确认:完全相同的 #标签 集合(≥2 个标签)+ 正文双字重合 ≥11% 且字集 Jaccard ≥28%;
//        或正文双字重合 ≥30% 且字集 Jaccard ≥42%(不依赖标签完全一致)。

const NEAR_FSZ_DIFF = 256;
const SAME_DUR_DIFF = 10;
const CROSS_DUR_DIFF = 5;
const BITRATE_DIFF = 0.005;

const LABEL_RE = /^(?:标题|標題|片名|名称|名稱|视频名称|視頻名稱|title)\s*[:：]\s*/i;
const MSGNO_RE = /\s*#\d{1,12}\s*$/;
const UNTITLED_RE = /^无标题\s*#\d{1,12}(?:\s*·\s*\S+)?\s*$/;
const PART_RE = /第\s*([一二三四五六七八九十两百\d]+)\s*(?:部分|部|集|期|章|回|篇|季|弹|彈|场|場|段|话|話)|([上中下])\s*(?:部|集|篇|半段|段|卷)|[（(【\[]\s*([上中下])\s*[）)】\]]|\b(?:part|pt|ep|vol)\s*\.?\s*(\d+)/giu;
const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const BOIL_RE = /预览剪辑|最新视频|全套视频|完整版|已订阅|已上传|已更新至?|已更|会员频道|vip频道|频道|总时长超?|所有|全部/giu;
const COUNT_RE = /共?\d+(?:[vp]|min|分钟|分|部|集)/giu;
const TRAIL_EP_RE = /(?<=[^\d])(\d{1,2})$/;
const TEMPLATE_RE = /预览剪辑|已更新至\s*频道|完整版\s*[（(]\s*\d+\s*V/iu;
const CODE_TOKEN_RE = /\b[a-z]{2,6}-?\d{2,5}\b/gi;
const FOOTER_LINE_RE = /^(?:推荐指数|影片[类類][别別]|女[优優]|博主|tag|tags|简评|簡評|编[号號]|番[号號])(?:\s*[:：]|$)|各位看官|点击查看|进群|电报|机器人|客服|赞助|打赏|合集目录|目录频道/iu;

// 无标题占位片名(无标题 #1234):消息号本身就是区分标识,不能剥掉
function isUntitled(name) { return UNTITLED_RE.test(String(name == null ? '' : name).trim()); }
// 展示用:去掉片名末尾的消息号(相册 / 纯标签帖子为了不和同组别的视频并成一部才带的,观众看了没意义;「无标题 #1234」除外)
function stripMsgNo(name) {
    const s = String(name == null ? '' : name).trim();
    return UNTITLED_RE.test(s) ? s : s.replace(MSGNO_RE, '').trim();
}
// 去掉开头的"标题:"这类标签
function stripLabel(name) { return String(name == null ? '' : name).replace(LABEL_RE, '').trim(); }

function normTitle(name) {
    return stripLabel(stripMsgNo(String(name == null ? '' : name).normalize('NFKC'))).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
// 片段:中日韩字两两一段,英文 / 数字整个词一段("浴室play浴室play" 只有 {浴室, play} 两段,不算描述性片名)
function tokenSet(s) {
    const out = new Set();
    for (const m of s.match(/[a-z0-9]+|[^a-z0-9]+/g) || []) {
        if (/^[a-z0-9]/.test(m)) { out.add(m); continue; }
        const c = [...m];
        if (c.length === 1) out.add(c[0]);
        for (let i = 0; i + 1 < c.length; i++) out.add(c[i] + c[i + 1]);
    }
    return out;
}
function bigramSet(s) {
    const out = new Set();
    for (const m of s.match(/[a-z0-9]+|[^a-z0-9]+/g) || []) {
        if (/^[a-z0-9]/.test(m)) { out.add(m); continue; }
        const c = [...m];
        for (let i = 0; i + 1 < c.length; i++) out.add(c[i] + c[i + 1]);
    }
    return out;
}
const cjkCount = (s) => (String(s || '').match(/[㐀-鿿぀-ヿ가-힯]/g) || []).length;
const cjkSet = (s) => new Set(String(s || '').match(/[㐀-鿿぀-ヿ가-힯]/g) || []);
function setOverlap(a, b) {
    const m = Math.min(a.size, b.size);
    if (!m) return 0;
    let hit = 0;
    for (const x of a) if (b.has(x)) hit++;
    return hit / m;
}
function setJaccard(a, b) {
    const u = a.size + b.size;
    if (!u) return 0;
    let hit = 0;
    for (const x of a) if (b.has(x)) hit++;
    return hit / (u - hit);
}
function cnToNum(x) {
    if (/^\d+$/.test(x)) return Number(x);
    if (x.length === 1 && CN_NUM[x] != null) return CN_NUM[x];
    if (x === '十') return 10;
    const m = /^([一二三四五六七八九两])?十([一二三四五六七八九])?$/.exec(x);
    if (m) return (m[1] ? CN_NUM[m[1]] : 1) * 10 + (m[2] ? CN_NUM[m[2]] : 0);
    return x;
}
function partOf(s) {
    const out = [];
    for (const m of String(s == null ? '' : s).normalize('NFKC').matchAll(PART_RE)) {
        const u = m[2] || m[3];
        out.push(String(m[1] ? cnToNum(m[1]) : u ? ({ 上: 1, 中: 2, 下: 3 })[u] : Number(m[4])));
    }
    return out.join(',');
}
const digitsOf = (n) => (n.match(/\d+/g) || []).map((d) => String(Number(d)));
// 有正文的配文(和 lib/adult/tg.js MIN_TEXT 同口径:≥4 个中日韩字或 ≥3 个英文词)—— 只拿这种帖子做模糊匹配
function captionOk(text) {
    const s = String(text == null ? '' : text);
    return (s.match(/[㐀-鿿぀-ヿ가-힯]/g) || []).length >= 4 || (s.match(/[A-Za-z]{2,}/g) || []).length >= 3;
}
function coreTitle(name) {
    return stripLabel(stripMsgNo(String(name == null ? '' : name).normalize('NFKC')))
        .replace(BOIL_RE, ' ')
        .replace(COUNT_RE, ' ')
        .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
function coreMeaningful(c) {
    return cjkCount(c) >= 2 || /[a-z]{3,}/.test(c);
}

// 片名像不像同一部:像 → 相似度(0.8~1),不像 → 0
function similarTitle(a, b) {
    const na = normTitle(a), nb = normTitle(b);
    if (!na || !nb) return 0;
    const ta = tokenSet(na), tb = tokenSet(nb);
    const [s, l, bs, bl] = ta.size <= tb.size ? [na, nb, ta, tb] : [nb, na, tb, ta];
    if (bs.size < 7) return 0;   // 短的那个至少 7 段(约 8 个字):"伪娘户外露出"这种泛标题不参与
    // 数字:短的那个里的每个数都要在长的里出现(长的多出来的可以是博主名 / 年份)
    const dl = digitsOf(l);
    for (const d of digitsOf(s)) { const i = dl.indexOf(d); if (i < 0) return 0; dl.splice(i, 1); }
    // 末尾裸集号("...约炮" vs "...约炮3"):一个有集号一个没有、或集号不同不算同一部
    const ea = TRAIL_EP_RE.exec(na), eb = TRAIL_EP_RE.exec(nb);
    if ((ea ? ea[1] : '') !== (eb ? eb[1] : '')) return 0;
    const pa = partOf(a), pb = partOf(b);
    if (pa !== pb) return 0;
    // 去掉频道模板 / 引流套话后,剩下的核心内容必须有实词且高度重合(防"全部完整版已上传会员频道"及不同博主同模板误并)
    const ca = coreTitle(a), cb = coreTitle(b);
    if (!coreMeaningful(ca) || !coreMeaningful(cb)) return 0;
    if (setOverlap(tokenSet(ca), tokenSet(cb)) < 0.7) return 0;
    if (s === l) return 1;
    let hit = 0;
    for (const x of bs) if (bl.has(x)) hit++;
    const r = bs.size ? hit / bs.size : 0;
    return r >= 0.8 ? r : 0;
}

// 同一个文件(精确匹配,或同秒同分辨率且仅差 ≤256B 的防 MD5 微调)
function nearFile(a, b) {
    if (!a || !b || !(a.fsz > 0 && b.fsz > 0 && a.dur > 0 && a.dur === b.dur)) return false;
    if (a.fsz === b.fsz) return true;
    return Math.abs(a.fsz - b.fsz) <= NEAR_FSZ_DIFF && !!a.res && a.res === b.res;
}
// 平均码率(字节/秒)接近(≤0.5%):裁剪几秒、流拷贝重封装时分辨率与平均码率几乎不变
function bitrateClose(fszA, durA, fszB, durB) {
    if (!(fszA > 0 && durA > 0 && fszB > 0 && durB > 0)) return false;
    const brA = fszA / durA, brB = fszB / durB;
    return Math.abs(brA - brB) / Math.max(brA, brB) <= BITRATE_DIFF;
}
function descText(body, name) {
    const lines = String(body || '').normalize('NFKC').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const keep = [];
    for (const l of lines) {
        if (FOOTER_LINE_RE.test(l)) continue;
        keep.push(l);
        if (keep.join('').length >= 220) break;
    }
    return (keep.join(' ') || stripMsgNo(name)).slice(0, 220).replace(BOIL_RE, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
function normTags(t) {
    const set = new Set();
    for (const x of Array.isArray(t) ? t : String(t || '').split(',')) {
        const v = String(x || '').trim().toLowerCase();
        if (v) set.add(v);
    }
    return [...set].sort();
}
// 同频道裁剪几秒 + AI 改写文案的重发:需要同分辨率 + 码率接近 + 文本/标签双重证实
function sameRepost(a, b) {
    if (!a || !b || !(a.dur > 0 && b.dur > 0 && a.fsz > 0 && b.fsz > 0)) return false;
    if (a.gid && b.gid && a.gid === b.gid) return false;
    if (Math.abs(a.dur - b.dur) > SAME_DUR_DIFF) return false;
    if (!a.res || !b.res || a.res !== b.res) return false;
    if (!bitrateClose(a.fsz, a.dur, b.fsz, b.dur)) return false;
    if (!captionOk(a.body) || !captionOk(b.body)) return false;
    if (TEMPLATE_RE.test(a.name || '') || TEMPLATE_RE.test(b.name || '')) return false;
    const pa = partOf(a.name || ''), pb = partOf(b.name || '');
    if (pa !== pb) return false;
    const na = normTitle(a.name), nb = normTitle(b.name);
    const ea = TRAIL_EP_RE.exec(na), eb = TRAIL_EP_RE.exec(nb);
    if (ea && eb && ea[1] !== eb[1]) return false;
    const caCodes = (String(a.name || '').match(CODE_TOKEN_RE) || []).map((x) => x.toLowerCase());
    const cbCodes = (String(b.name || '').match(CODE_TOKEN_RE) || []).map((x) => x.toLowerCase());
    if (caCodes.length && cbCodes.length && !caCodes.some((c) => cbCodes.includes(c))) return false;
    const da = descText(a.body, a.name), db = descText(b.body, b.name);
    if (Math.min(cjkCount(da), cjkCount(db)) < 22) return false;
    const pOv = setOverlap(bigramSet(da), bigramSet(db));
    const pCJ = setJaccard(cjkSet(da), cjkSet(db));
    const ta = normTags(a.tags), tb = normTags(b.tags);
    const sameTags = ta.length >= 2 && ta.length === tb.length && ta.every((v, i) => v === tb[i]);
    if (sameTags && pOv >= 0.11 && pCJ >= 0.28) return true;
    return pOv >= 0.30 && pCJ >= 0.42;
}

module.exports = {
    NEAR_FSZ_DIFF, SAME_DUR_DIFF, CROSS_DUR_DIFF, BITRATE_DIFF,
    isUntitled, stripMsgNo, stripLabel, normTitle, similarTitle, captionOk, partOf,
    nearFile, bitrateClose, sameRepost,
};
