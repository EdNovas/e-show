'use strict';
// 🔎 SEO 片名 → TMDB 的纯函数(lib/seo 用;单独一个文件方便测):归一化、拆季号、严格匹配规则、分类。
//
// 严格匹配(宁可认不出,不能认错 —— 认错了落地页就是别的片):
//   · 片名归一化后必须和 TMDB 的中文名或原名完全相等(资源站片名先去掉「国语版 / 第二季」这类尾巴)
//   · 知道年份(追剧日历的 vod_year):第一季 / 电影 年份差 ≤ 1;第 N 季(N ≥ 2)只要求首播年 ≤ 资源站年份 + 1
//   · 不知道年份(片名索引只有片名):同名的只能有一部(任何类型),有两部以上就算「分不清」不认
//   · 同名不同作品都在年份范围里:先按分类要的类型(剧 / 电影),再按年份最近,再按热度,只留一部(知道资源站地区的,先挑产地对得上的)
//   · splitName 认不出时再用 splitWide 多切一层尾巴(片名尾年份、不带括号的「粤语」、4K、剧场版、尾数字季),见 splitWide
const BLOCK_RE = /伦理|三级|写真|两性|擦边|福利|情色|成人|体育|赛事|篮球|足球|台球|斯诺克|网球|排球|NBA|CBA|F1|预告|花絮|解说|演唱会|有声|课堂|学习/i;
const NSFW_RE = /玉蒲团|蜜桃成熟|色欲|淫|情色|艳情|春宫|三级|性爱|乱伦|走肾|裸|小姨子|嫂子的|继母的|av女优|成人/i;
const CATS = ['tv', 'movie', 'anime', 'variety'];

let calCatOf = null;
try { calCatOf = require('../update-calendar').catOf; } catch (e) { calCatOf = null; }
// 资源站分类名 → tv / movie / anime / variety(追剧日历同一套规则;纪录片 / 短剧 / 伦理 / 体育不要)
function catOfType(tname) {
    const t = String(tname || '');
    if (BLOCK_RE.test(t)) return null;
    const c = calCatOf ? calCatOf('', t) : (/动漫|动画|番剧/.test(t) ? 'anime' : /综艺|真人秀/.test(t) ? 'variety' : /剧$|电视剧|连续剧/.test(t) ? 'tv' : /电影|片$/.test(t) ? 'movie' : null);
    return CATS.indexOf(c) >= 0 ? c : null;
}

// 片名归一化:全半角统一、小写、去空白和标点符号(与 lib/title-index、lib/update-calendar 的 nk 一致)
function norm(s) {
    return String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 120);
}
const hasHan = (s) => /\p{Script=Han}/u.test(String(s || ''));

// 中文数字(季号用,1~99)
const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnInt(s) {
    const t = String(s || '').trim();
    if (/^\d+$/.test(t)) return parseInt(t, 10);
    if (!t || !/^[零一二两三四五六七八九十]+$/.test(t)) return 0;
    const i = t.indexOf('十');
    if (i < 0) return t.length === 1 ? CN_DIGIT[t] : 0;
    const hi = i === 0 ? 1 : CN_DIGIT[t.slice(0, i)];
    const lo = i === t.length - 1 ? 0 : CN_DIGIT[t.slice(i + 1)];
    if (hi === undefined || lo === undefined || t.slice(0, i).length > 1 || t.slice(i + 1).length > 1) return 0;
    return hi * 10 + lo;
}
// 数字 → 中文数字(季号显示用:2 → 二、10 → 十、21 → 二十一);0 和 100 以上照旧写阿拉伯数字
const CN_NUM = '零一二三四五六七八九';
function cnNum(n) {
    const v = Math.floor(Number(n));
    if (!(v >= 1 && v <= 99)) return String(Number.isFinite(v) ? v : '');
    if (v < 10) return CN_NUM[v];
    const hi = Math.floor(v / 10), lo = v % 10;
    return (hi === 1 ? '' : CN_NUM[hi]) + '十' + (lo ? CN_NUM[lo] : '');
}

// 资源站片名尾巴:语言版本 / 删减版(要么带括号,要么带「版」字,要么前面有空格 —— 免得把片名本身的字切掉)
const LANG_TAIL = /(?:[(（[【]\s*(?:国语|粤语|普通话|国粤双语|日语|韩语|英语|原声|中字|双语|台配|国配|粤配|未删减|无删减|完整|加长)版?\s*[)）\]】]|\s*(?:国语|粤语|普通话|日语|韩语|英语|原声|双语|台配|国配|粤配|未删减|无删减|完整|加长)版|\s+(?:国语|粤语|普通话|日语|原声|双语))\s*$/;
const SEASON_TAIL = /^(.+?)[\s:：·._-]*(?:第\s*([0-9一二三四五六七八九十两]{1,4})\s*季|season\s*(\d{1,2})|[\s._-]s(\d{1,2}))\s*$/i;
// 「庆余年第二季(国语版)」→ { base: '庆余年', baseNk: '庆余年', season: 2 };没有季号 season = 0
function splitName(raw) {
    // 零宽字符(资源站片名「她主规则」后面偶尔夹着一个 U+200B)先去掉,不然和 TMDB 片名永远对不上
    let s = String(raw == null ? '' : raw).normalize('NFKC').replace(/\p{Cf}+/gu, '').trim().slice(0, 120);
    for (let i = 0; i < 2; i++) s = s.replace(LANG_TAIL, '').trim();
    let base = s, season = 0;
    const m = SEASON_TAIL.exec(s);
    if (m) {
        const n = m[2] ? cnInt(m[2]) : parseInt(m[3] || m[4], 10);
        if (n >= 1 && n <= 60 && m[1].trim()) { season = n; base = m[1].trim(); }
    }
    return { base, baseNk: norm(base), season };
}

// 更宽的清洗(splitName 那一层认不出时再试一次;2026-11 抽查 40 条全对):
//   片名尾年份「黑白森林2024」(年份顺便当年份用)、不带括号的「侠医粤语 / 某剧国语」、「4K / 蓝光 / 1080P」画质尾巴、
//   「剧场版 / 电影版」(只认电影)、「真人版 / 动画版」,以及剧 / 综艺 / 动漫的尾数字季「你好，种地少年2」(digit = true:
//   认出来还要核 TMDB 这部剧至少有这么多季)。几层尾巴叠着的(「侠医粤语4K」)一层层切
//   → { base, baseNk, season, year, digit, want } (want = 'movie' 只认电影;没切出东西时 baseNk 和 splitName 的一样)
const W_YEAR = /^(.{2,}?)[\s(（[【._-]*((?:19[3-9]|20[0-3])\d)[)）\]】]?$/;
const W_LANG = /^(.{2,}?)[\s(（[【._-]*(?:国语|粤语|普通话|台语|闽南语|国粤|英语|日语|韩语|泰语)(?:版|中字|配音)?[)）\]】]?$/;
const W_QUAL = /^(.{2,}?)[\s(（[【._-]*(?:4k|8k|hd|高清|超清|蓝光|1080p|2160p|60帧|hdr|杜比视界|杜比)版?[)）\]】]?$/i;
const W_MOVIE = /^(.{2,}?)[\s:：·(（[【._-]*(?:劇場版|剧场版|电影版|大电影)[)）\]】]?$/;
const W_VER = /^(.{2,}?)[\s:：·(（[【._-]*(?:真人版|动画版|动漫版)[)）\]】]?$/;
const W_DIGIT = /^(.*\p{Script=Han}\D*?)\s*([2-9])$/u;
// 动态漫画 / 有声漫画:TMDB 本来就没有,不花搜索次数
const MOTION_RE = /动态漫画|动态漫|沙雕动画|有声漫画/;
function splitWide(raw, cat) {
    const sp = splitName(raw);
    let s = sp.base, season = sp.season, year = 0, want = '', digit = false;
    for (let i = 0; i < 5; i++) {
        let m;
        if ((m = W_YEAR.exec(s)) && hasHan(m[1])) { s = m[1].trim(); if (!year) year = +m[2]; continue; }
        if ((m = W_LANG.exec(s)) && hasHan(m[1])) { s = m[1].trim(); continue; }
        if ((m = W_QUAL.exec(s)) && hasHan(m[1])) { s = m[1].trim(); continue; }
        if ((m = W_MOVIE.exec(s)) && hasHan(m[1])) { s = m[1].trim(); want = 'movie'; continue; }
        if ((m = W_VER.exec(s)) && hasHan(m[1])) { s = m[1].trim(); continue; }
        const sp2 = splitName(s);
        if (sp2.season && sp2.base !== s) { s = sp2.base; if (!season) season = sp2.season; continue; }
        break;
    }
    if (!season && !want && cat !== 'movie') {
        const m = W_DIGIT.exec(s);
        if (m && hasHan(m[1]) && Array.from(norm(m[1])).length >= 2) { s = m[1].trim(); season = +m[2]; digit = true; }
    }
    if (want && season) want = '';   // 「第二季」+「剧场版」这种自相矛盾的不限类型
    return { base: s, baseNk: norm(s), season, year, digit, want };
}

// 资源站地区(vod_area「大陆 / 香港,台湾」)→ ISO 国家码;TMDB 原语言 → 可能的产地(搜索结果里电影只有原语言)
const AREA_CC = [[/大陆|内地|国产|^中国$|中国大陆/, 'CN'], [/香港/, 'HK'], [/台湾/, 'TW'], [/日本/, 'JP'], [/韩国|南韩/, 'KR'], [/美国/, 'US'], [/英国/, 'GB'],
    [/泰国/, 'TH'], [/印度/, 'IN'], [/法国/, 'FR'], [/德国/, 'DE'], [/西班牙/, 'ES'], [/意大利/, 'IT'], [/俄罗斯/, 'RU'], [/加拿大/, 'CA'], [/澳大利亚|澳洲/, 'AU'],
    [/新加坡/, 'SG'], [/马来西亚/, 'MY'], [/菲律宾/, 'PH'], [/越南/, 'VN'], [/印度尼西亚|印尼/, 'ID']];
function areaCc(area) {
    const out = [];
    for (const part of String(area || '').split(/[,，/、|\s]+/)) for (const [re, cc] of AREA_CC) if (part && re.test(part) && out.indexOf(cc) < 0) out.push(cc);
    return out;
}
const LANG_CC = { zh: ['CN', 'HK', 'TW', 'SG'], cn: ['CN', 'HK', 'TW', 'SG'], ja: ['JP'], ko: ['KR'], en: ['US', 'GB', 'CA', 'AU'], th: ['TH'], hi: ['IN'], fr: ['FR'], de: ['DE'], es: ['ES'], it: ['IT'], ru: ['RU'] };

const yearOf = (d) => { const m = /^(\d{4})-\d{2}-\d{2}/.exec(String(d || '')); return m ? +m[1] : 0; };

// 分类要的 TMDB 类型:写了第几季的只能是剧;电影分类只要电影;动漫两种都行;剧 / 综艺只要剧;want = 'movie'(「剧场版」)只要电影
const wantTypes = (c) => (c.want ? [c.want] : c.season > 0 ? ['tv'] : c.cat === 'movie' ? ['movie'] : c.cat === 'anime' ? ['tv', 'movie'] : ['tv']);
// 年份对不对得上(cy 资源站 / 片名里的年份,by TMDB 首播 / 上映年;任一不知道 = 不拦):第 N 季(N ≥ 2)首播年 ≤ cy + 1,其余差 ≤ 1
const yearFits = (cy, by, season) => (!cy || !by ? true : season > 1 ? by <= cy + 1 : Math.abs(cy - by) <= 1);

// TMDB /search/multi 的结果 → { hit } 或 { reason: 'none' | 'amb' }
//   c = { baseNk, season, cat, year, want?, cc? }(cc = 资源站地区的国家码,只在同名同年好几部时用来挑)
function pickMatch(results, c) {
    const list = (Array.isArray(results) ? results : []).filter((r) => r && (r.media_type === 'tv' || r.media_type === 'movie') && !r.adult && Number(r.id) > 0);
    const exact = [];
    for (const r of list) {
        const a = norm(r.name || r.title), b = norm(r.original_name || r.original_title);
        if (a !== c.baseNk && b !== c.baseNk) continue;
        exact.push({
            r, type: r.media_type, id: Number(r.id), year: yearOf(r.first_air_date || r.release_date), pop: Number(r.popularity) || 0,
            name: String(r.name || r.title || ''), orig: String(r.original_name || r.original_title || ''),
            poster: String(r.poster_path || ''), genres: Array.isArray(r.genre_ids) ? r.genre_ids.filter((x) => Number.isInteger(x)) : [],
            cc: Array.isArray(r.origin_country) && r.origin_country.length ? r.origin_country.map(String) : (LANG_CC[r.original_language] || []),
        });
    }
    if (!exact.length) return { reason: 'none' };
    const want = wantTypes(c);
    let fit = exact.filter((x) => want.indexOf(x.type) >= 0);
    if (!fit.length) return { reason: 'none' };
    if (c.year > 0) {
        fit = fit.filter((x) => x.year > 0 && (c.season > 1 ? x.year <= c.year + 1 : Math.abs(x.year - c.year) <= 1));
        if (!fit.length) return { reason: 'none' };
        // 同名同年的好几部:资源站写了地区的,先只看产地对得上的(都对不上就照旧)
        if (fit.length > 1 && Array.isArray(c.cc) && c.cc.length) { const by = fit.filter((x) => x.cc.some((k) => c.cc.indexOf(k) >= 0)); if (by.length) fit = by; }
        fit.sort((a, b) => want.indexOf(a.type) - want.indexOf(b.type)
            || (c.season > 1 ? 0 : Math.abs(a.year - c.year) - Math.abs(b.year - c.year))
            || b.pop - a.pop);
        return { hit: fit[0] };
    }
    // 不知道年份:同名的只能有这一部
    if (exact.length !== 1 || fit.length !== 1) return { reason: 'amb' };
    return { hit: fit[0] };
}

// 落地页分类:TMDB 类型 + genre(16 动画 / 10764 真人秀 / 10767 脱口秀)+ 资源站分类
function catFor(type, genreIds, candCat) {
    const g = new Set(Array.isArray(genreIds) ? genreIds : []);
    if (type === 'movie') return candCat === 'anime' || g.has(16) ? 'anime' : 'movie';
    if (g.has(16) || candCat === 'anime') return 'anime';
    if (g.has(10764) || g.has(10767) || candCat === 'variety') return 'variety';
    return 'tv';
}

module.exports = { norm, hasHan, cnInt, cnNum, splitName, splitWide, areaCc, wantTypes, yearFits, MOTION_RE, pickMatch, catFor, catOfType, yearOf, BLOCK_RE, NSFW_RE, CATS };
