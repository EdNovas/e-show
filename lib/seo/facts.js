'use strict';
// 🧾 SEO 页面上的「事实」(lib/seo 用;纯函数,单独一个文件方便测):
//   · TMDB 没翻译的类型(「Sci-Fi & Fantasy」)→ 中文;只有英文 / 拼音的角色名不显示(「(voice)」→「配音」)
//   · 产地 + 类型 + 年份 → 一句话的说法(「2019年国产悬疑剧」「2023年美国科幻片」「日本动漫」)
//   · 资源站备注整理(第03集 → 第3集;第20261128期 → 2026年11月28日)、备注里的第几季
//   · 剧集状态(更新至第N集 / 全N集 / 第二季全36集):标题、副标题、信息行、简介、问答都用同一个,集数前后对得上
//   · 标题按字数从几种写法里挑第一个放得下的;又名去重;最近几周的更新日(「每周一、周三」)
//   · 网页描述:开头 + 简介 + 这一页自己的事实,补到 DESC_MAX 字以内(descText / listDesc)
//   绝不编数据:拿不到就不写这一项
const { norm, hasHan, cnNum } = require('./match');

const AREA = { CN: '中国大陆', HK: '中国香港', TW: '中国台湾', MO: '中国澳门', KR: '韩国', JP: '日本', US: '美国', GB: '英国', TH: '泰国', IN: '印度', FR: '法国',
    DE: '德国', CA: '加拿大', AU: '澳大利亚', ES: '西班牙', IT: '意大利', SG: '新加坡', MY: '马来西亚', RU: '俄罗斯', NZ: '新西兰', IE: '爱尔兰', SE: '瑞典', DK: '丹麦', BR: '巴西', MX: '墨西哥', TR: '土耳其', PH: '菲律宾', VN: '越南', ID: '印度尼西亚' };
// 产地 → 「国产 / 香港 / 台湾」这种前缀(别的直接用国名:韩国 / 日本 / 美国…)、剧集的简称(「韩剧」「美剧」)
const ADJ = { CN: '国产', HK: '香港', TW: '台湾', MO: '澳门' };
const TV_SHORT = { CN: '国产剧', KR: '韩剧', US: '美剧', JP: '日剧', HK: '港剧', TW: '台剧', GB: '英剧', TH: '泰剧' };
// TMDB 剧集专有的组合类型(zh-CN 也常常没翻译)按 id 认;其余按英文名
const GENRE_ID = { 10759: '动作冒险', 10762: '儿童', 10763: '新闻', 10764: '真人秀', 10765: '科幻奇幻', 10766: '肥皂剧', 10767: '脱口秀', 10768: '战争政治' };
const GENRE_EN = {
    'action & adventure': '动作冒险', 'sci-fi & fantasy': '科幻奇幻', 'war & politics': '战争政治', kids: '儿童', news: '新闻', reality: '真人秀', soap: '肥皂剧', talk: '脱口秀',
    action: '动作', adventure: '冒险', animation: '动画', comedy: '喜剧', crime: '犯罪', documentary: '纪录', drama: '剧情', family: '家庭', fantasy: '奇幻', history: '历史',
    horror: '恐怖', music: '音乐', mystery: '悬疑', romance: '爱情', 'science fiction': '科幻', thriller: '惊悚', war: '战争', western: '西部', 'tv movie': '电视电影',
};
// 拼「X剧」时能用的类型(「新闻剧」「纪录剧」「音乐剧」意思不对,不拼)
const TV_KIND = new Set(['悬疑', '犯罪', '爱情', '喜剧', '家庭', '历史', '战争', '科幻', '奇幻', '动作', '冒险', '动作冒险', '科幻奇幻', '战争政治', '惊悚', '恐怖', '西部', '儿童', '肥皂剧']);
const MOVIE_KIND = new Set(['剧情', '悬疑', '犯罪', '爱情', '喜剧', '家庭', '历史', '战争', '科幻', '奇幻', '动作', '冒险', '惊悚', '恐怖', '西部', '音乐', '纪录']);
const WEEK = '日一二三四五六';

// [{id, name}] → 中文类型名(去重;翻不出来的不要)
function genreNames(list) {
    const out = [];
    for (const g of Array.isArray(list) ? list : []) {
        if (!g) continue;
        const raw = String(g.name || '').trim();
        const v = GENRE_ID[Number(g.id)] || (hasHan(raw) ? raw : GENRE_EN[raw.toLowerCase()] || '');
        if (v && out.indexOf(v) < 0) out.push(v);
    }
    return out;
}
// 角色名:有中文才显示「饰 X」;只有英文 / 拼音的不显示,配音的写「配音」;「Self / Himself / Host」这种不写
function roleText(role) {
    const r0 = String(role || '').trim();
    if (!r0) return '';
    const voice = /\((?:voice|配音)\)/i.test(r0);
    const r = r0.replace(/\s*\((?:voice|配音|uncredited|archive footage|singing voice)\)\s*/gi, ' ').replace(/\s+/g, ' ').trim();
    if (r && hasHan(r)) return '饰 ' + r;
    return voice ? '配音' : '';
}
const seasonLabel = (n) => '第' + cnNum(n) + '季';
// 「2019年国产悬疑剧」「2023年美国科幻片」「日本动漫」「国产综艺」(没有的部分就不写)
function kindPhrase(o) {
    const y = o.year > 0 ? o.year + '年' : '';
    const cc = (o.countries || [])[0] || '';
    const area = AREA[cc] || '';
    const adj = ADJ[cc] || area;
    const gs = Array.isArray(o.genres) ? o.genres : [];
    if (o.cat === 'anime') return y + adj + (o.type === 'movie' ? '动画电影' : '动漫');
    if (o.cat === 'variety') return y + adj + '综艺';
    if (o.type === 'movie') { const g = gs.find((x) => MOVIE_KIND.has(x)); return y + adj + (g ? g + '片' : '电影'); }
    const g = gs.find((x) => TV_KIND.has(x));
    if (g) return y + adj + g + (/剧$/.test(g) ? '' : '剧');
    return y + (TV_SHORT[cc] || (area ? area + '电视剧' : '电视剧'));
}
// 主演那半句:剧 / 电影「A、B主演」,动漫「A、B配音」,综艺「A、B等出演」
function castPhrase(names, cat) {
    const n = (names || []).filter(Boolean).slice(0, 2);
    if (!n.length) return '';
    return n.join('、') + (cat === 'anime' ? '配音' : cat === 'variety' ? '等出演' : '主演');
}
// 资源站备注:第03集 → 第3集;第20261128期 / 20261128期 → 2026年11月28日(不是真日期的不动)
function normRemarks(s) {
    let t = String(s || '').replace(/\s+/g, ' ').trim();
    t = t.replace(/第\s*0+(?=\d)/g, '第');
    t = t.replace(/第?\s*(20\d{2})[-./]?(0[1-9]|1[0-2])[-./]?(0[1-9]|[12]\d|3[01])\s*期/g, (m, y, mo, d) => y + '年' + (+mo) + '月' + (+d) + '日');
    return t;
}
// 备注里写的第几季(「第11季 更新至第03集」→ 11);没写 → 0
function seasonFromRemarks(s) {
    const m = /第\s*([0-9]{1,2}|[一二三四五六七八九十两]{1,3})\s*季/.exec(String(s || ''));
    if (!m) return 0;
    const t = m[1];
    if (/^\d+$/.test(t)) return parseInt(t, 10);
    const D = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    const i = t.indexOf('十');
    if (i < 0) return t.length === 1 ? D[t] || 0 : 0;
    const hi = i === 0 ? 1 : D[t.slice(0, i)] || 0, lo = i === t.length - 1 ? 0 : D[t.slice(i + 1)] || 0;
    return hi ? hi * 10 + lo : 0;
}
// 剧集状态:标题 / 副标题 / 信息行 / 简介 / 问答共用(集数前后一致)。
//   latest = 追剧日历(资源站)的 {ep, done, season} 或 null;d = TMDB 详情(可以是 null);multi = 有好几季
//   → { text: '更新至第12集' | '全30集' | '第二季全36集' | '全10季' | '', ep, season, done, fresh, total }
//   total = 信息行 / JSON-LD 的总集数:资源站已经比 TMDB 的集数多了就不用 TMDB 的(「702 集」配「更新至第713集」对不上)
function statusOf(type, cat, d, latest, multi) {
    const out = { text: '', ep: 0, season: 0, done: false, fresh: false, total: 0 };
    if (type === 'movie') return out;
    if (cat === 'variety') { out.fresh = !!latest; return out; }
    d = d || {};
    const lep = latest && latest.ep > 0 && latest.ep < 10000 ? latest.ep : 0;
    if (lep) {
        out.ep = lep; out.done = !!latest.done; out.season = latest.season || 0;
    } else if (/^(?:ended|canceled|cancelled)$/i.test(String(d.status || ''))) {
        out.done = true;
        if (!multi && d.nEpisodes > 0) out.ep = d.nEpisodes;
    } else if (d.last && d.last.e > 0 && d.last.e < 10000) {
        out.ep = d.last.e; out.season = d.last.s || 0;
    }
    if (out.ep) out.text = (out.season > 1 ? seasonLabel(out.season) : '') + (out.done ? '全' + out.ep + '集' : '更新至第' + out.ep + '集');
    else if (out.done && multi && d.nSeasons > 1) out.text = '全' + d.nSeasons + '季';
    const nEp = Number(d.nEpisodes) || 0;
    if (multi) out.total = nEp;
    else if (out.done && out.ep) out.total = out.ep;
    else out.total = out.ep > nEp ? 0 : nEp;
    return out;
}
// 几种写法里挑第一个不超过 max 个字的(按码点算);都放不下就用最后一个
function fit(cands, max) {
    for (const s of cands) if (Array.from(s).length <= max) return s;
    return cands[cands.length - 1];
}
// 标题后半截的类型(「瑞典剧情片」「韩剧」);只有「电影 / 电视剧」这种没内容的 → ''
const PLAIN_KIND = new Set(['电影', '电视剧', '动漫', '综艺', '动画电影']);
function kindShort(o) { const k = kindPhrase(Object.assign({}, o, { year: 0 })); return PLAIN_KIND.has(k) ? '' : k; }

// ---------- 网页描述(<meta name="description">)----------
//   必应嫌很多页的描述太短(2026-12-21:列表页全在 63 字以内、没简介的片子五六十字)。开头照旧(搜索结果里看得见的就是前 80 来个字),
//   后面用这一页自己的事实补到 DESC_MAX 字以内:只写真有的数据、整句整句地补,不塞每页都一样的套话
const DESC_MAX = 155;
const BANNED = '免费|无广告|零广告|去广告';   // 简介 / 片名里带这些词的不放(「免费在线观看」只有开头那一句,站长定的)
const hasBanned = (s) => new RegExp(BANNED).test(String(s || ''));
const dropBanned = (s) => String(s || '').replace(new RegExp(BANNED, 'g'), '');
const clen = (s) => Array.from(String(s)).length;
// 截断到 n 个字(按码点算,不劈开 emoji / 生僻字)
function trunc(s, n) {
    const a = Array.from(String(s || '').replace(/\s+/g, ' ').trim());
    return a.length <= n ? a.join('') : a.slice(0, n - 1).join('') + '…';
}
// 描述里只放看得懂的名字:中文 / 拉丁字母的(TMDB 上没翻译的主创、别名常是韩文 / 假名 / 俄文);国产片的别名是拼音的也不要(「Gong He Guo Yi Zhe」)
const readable = (s) => !!s && !/\p{L}/u.test(String(s).replace(/[\p{Script=Han}\p{Script=Latin}]/gu, ''));
const PY = /(?:zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])?(?:iang|iong|uang|ang|eng|ing|ong|iao|ian|uai|uan|ai|ei|ui|ao|ou|iu|ie|ue|er|an|en|in|un|ia|ua|uo|a|o|e|i|u)r?/iy;
// 一个音节接一个音节往后认(不回头试,名字再怪也是一遍扫完)
function pinyinWord(w) {
    for (let i = 0; i < w.length; i = PY.lastIndex) { PY.lastIndex = i; if (!PY.test(w)) return false; }
    return true;
}
const isPinyin = (s) => /^[A-Za-z\s'’-]+$/.test(String(s || '')) && String(s).split(/[\s'’-]+/).filter(Boolean).every(pinyinWord);
// 英文别名里带这些词的不往描述里写(老情色片的英文名;必应 / 谷歌的安全搜索会看描述)
const RACY = /\b(?:rap(?:e|ist)|sex|porn|erotic|nude|naked|hentai|xxx|orgasm)/i;
// 后面还要接一句的:没有句末标点就补上
const ended = (s) => (!s || /[。！？!?…][”"’'』」）)]*$/.test(s) ? s : s.replace(/[，、,；;：:]$/, '') + '。');
// lead = 开头(不滤词);text = 简介(滤词,放不下就截断);more = 补充的整句(放不下的那句跳过)
function descText(lead, text, more) {
    let out = trunc(lead, DESC_MAX);
    const rest = DESC_MAX - clen(out), t = trunc(dropBanned(text), rest);
    if (t && rest > 8) out += t;
    for (const s of more || []) {
        if (!s || hasBanned(s)) continue;
        const x = ended(out) + s;
        if (clen(x) <= DESC_MAX) out = x;
    }
    return out;
}
// 片单的描述:说明 + 「最近更新的有《A》《B》《C》等。」,放得下几部写几部(最多 8 部,同名的写一次)
function listDesc(lead, head, names) {
    const all = [...new Set((names || []).map((s) => trunc(s, 40)).filter((s) => s && !hasBanned(s)))], got = [];
    const line = () => ended(lead) + head + got.map((s) => '《' + s + '》').join('') + (got.length < all.length ? '等' : '') + '。';
    for (const s of all) {
        if (got.length >= 8) break;
        got.push(s);
        if (clen(line()) > DESC_MAX) { got.pop(); break; }
    }
    return got.length ? line() : lead;
}

// 又名:原名 + TMDB 的译名 / 别名,和片名(及彼此)归一化后相同的去掉,最多 8 个;繁体原样显示(不做简繁转换)
function altNames(list, name, max) {
    const seen = new Set([norm(name)]);
    const out = [];
    for (const s of Array.isArray(list) ? list : []) {
        const v = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
        const k = norm(v);
        if (!v || !k || seen.has(k) || Array.from(v).length > 60) continue;
        seen.add(k);
        out.push(v);
        if (out.length >= (max || 8)) break;
    }
    return out;
}
// 最近几周资源站更新过的日子(北京日期)→「每周一、周三」/「每天」;太少(< 4 天)或没规律(固定的几天不到八成)→ ''
function weekdays(days) {
    const uniq = [...new Set((days || []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d))))];
    if (uniq.length < 4) return '';
    const cnt = [0, 0, 0, 0, 0, 0, 0];
    for (const d of uniq) cnt[new Date(d + 'T00:00:00Z').getUTCDay()]++;
    const ws = [1, 2, 3, 4, 5, 6, 0].filter((w) => cnt[w] >= 2);
    if (!ws.length || ws.reduce((a, w) => a + cnt[w], 0) < uniq.length * 0.8) return '';
    if (ws.length === 7) return '每天';
    return '每周' + ws.map((w, i) => (i ? '周' : '') + WEEK[w]).join('、');
}
const dayOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const dateCn = (s) => (dayOk(s) ? +s.slice(0, 4) + '年' + (+s.slice(5, 7)) + '月' + (+s.slice(8, 10)) + '日' : '');
const mdCn = (s) => (dayOk(s) ? (+s.slice(5, 7)) + '月' + (+s.slice(8, 10)) + '日' : '');
// 32 位 FNV-1a(页面内容变没变)
function hash32(s) {
    let h = 0x811c9dc5;
    const t = String(s);
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
}

module.exports = {
    AREA, ADJ, TV_SHORT, GENRE_ID, genreNames, roleText, seasonLabel, kindPhrase, castPhrase, normRemarks, seasonFromRemarks,
    statusOf, fit, kindShort, altNames, weekdays, dateCn, mdCn, hash32,
    DESC_MAX, RACY, hasBanned, dropBanned, trunc, readable, isPinyin, descText, listDesc,
};
